//! 에이전트마다 따로 쓰는 작업 폴더 — 프로젝트의 git worktree 사본.
//!
//! "작업 폴더 분리"를 켜면 에이전트마다 자기 사본에서 돌아 서로의 수정이 섞이지 않는다.
//! 사본은 `<app local data>/worktrees/<대화 키>/<에이전트 키>` 에 둔다. 같은 대화·같은 에이전트는 늘 같은
//! 경로라, 작업 폴더로 세션을 찾는 CLI(Claude Code 등)가 다음 턴에도 이어서 대화한다.
//!
//! 사용자의 인덱스와 작업 트리는 건드리지 않는다 (`workspace_apply` 만 원본 작업 트리에 쓴다). 원본의 지금
//! 상태(커밋 안 한 수정·추적 안 하는 파일 포함, 무시 파일 제외)는 임시 인덱스로 스냅숏 커밋을 만들어 옮긴다.
//! 여기서 만드는 커밋은 내부 기록용이라 앱 이름으로, 서명 없이 만든다 — 묻거나 실패하지 않게.

mod links;

use crate::i18n::{tr, trf};
use links::{link_in, recorded_links, relink, remove_tree, unlink, unlink_all, unlink_copies};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};
use tauri::{AppHandle, Manager};

/// git 실행 파일이 없을 때 오류 앞에 붙이는 표식. 프론트엔드가 화면 언어와 무관하게 알아본다.
pub const NO_GIT: &str = "[no-git]";
/// 고른 폴더가 git 작업 트리 안이 아닐 때 붙이는 표식.
pub const NOT_GIT: &str = "[not-git]";
/// 사본 폴더가 사라졌을 때 붙이는 표식.
pub const GONE: &str = "[gone]";

/// `workspace_diff` 가 돌려주는 글의 최대 크기 (바이트).
const DIFF_LIMIT: usize = 1024 * 1024;

/// 추적하지 않는 파일 중 이보다 큰 것은 사본에 넣지 않는다 (사용자 `.git/objects` 에 통째로 쌓이지 않게).
const UNTRACKED_FILE_LIMIT: u64 = 50 * 1024 * 1024;
/// 사본에 넣을 추적하지 않는 파일의 총량·개수 한도 — 넘으면 사본을 만들지 않고 알린다.
const UNTRACKED_TOTAL_LIMIT: u64 = 1024 * 1024 * 1024;
const UNTRACKED_COUNT_LIMIT: usize = 50_000;

/// `workspace_copies` 가 한 번에 받는 대화 수의 한도. 프런트(lib/bridge.ts COPIES_PER_CALL)는 이만큼씩 나눠 묻는다.
const COPIES_LIMIT: usize = 1000;

/// 기록(capture)에서 빼고 이미 알린 큰 파일 목록 (NUL 로 나눈 경로). 사본만의 git 폴더
/// (`<공용>/worktrees/<이름>`)에 둔다 — `info/exclude` 는 사용자 저장소와 함께 쓰는 공용 폴더라 쓰지 않는다.
const SKIPPED_FILE: &str = "multi-chat-skipped";
/// 사본에 만든 연결(원래 폴더의 node_modules 등을 가리키는 junction·symlink)의 저장소 안 상대 경로 목록
/// (NUL 로 나눔). `SKIPPED_FILE` 처럼 사본만의 git 폴더에 둔다 — 기록(capture)·남은 변경 확인에서 빼고, 맞추기
/// 동안 끊었다가 다시 만드는 데 쓴다.
const LINKS_FILE: &str = "multi-chat-links";

// 자물쇠는 모두 블로킹 작업(spawn_blocking) 안에서만 잡는다. 순서: 사본별 → SOURCE → REPO (거꾸로 잡지 않는다).

/// 사본 하나(경로별) — 턴 끝의 기록(capture)이 다음 턴 준비·맞추기·지우기와 겹치지 않게.
static ROOT_LOCKS: Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>> = Mutex::new(BTreeMap::new());
/// 원본 작업 트리 — 스냅숏(읽기)끼리는 함께, 적용(쓰기)은 혼자. 반쯤 적용된 원본을 찍지 않게.
static SOURCE: RwLock<()> = RwLock::new(());
/// 저장소의 사본 등록 — `git worktree add/remove/prune` 이 동시에 돌면 꼬일 수 있다.
static REPO: Mutex<()> = Mutex::new(());

fn hold<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(PoisonError::into_inner)
}

/// 자물쇠 열쇠: 있는 데까지 실제 경로로 풀고 나머지를 붙인다 (아직 없는 사본도 나중과 같은 열쇠가 되게).
fn lock_key(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut cur = path;
    loop {
        if let Ok(real) = fs::canonicalize(cur) {
            return rest.iter().rev().fold(real, |acc, name| acc.join(name));
        }
        match (cur.parent(), cur.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                cur = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

fn root_lock(root: &Path) -> Arc<Mutex<()>> {
    let mut map = hold(&ROOT_LOCKS);
    map.retain(|_, lock| Arc::strong_count(lock) > 1); // 아무도 쓰지 않는 자물쇠는 버린다
    map.entry(lock_key(root)).or_default().clone()
}

/// 내부 기록용 커밋의 작성자 — 사용자 git 설정에 이름·메일이 없어도 실패하지 않게.
const IDENTITY: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "Multi Chat"),
    ("GIT_AUTHOR_EMAIL", "multi-chat@localhost"),
    ("GIT_COMMITTER_NAME", "Multi Chat"),
    ("GIT_COMMITTER_EMAIL", "multi-chat@localhost"),
];

/// 앱을 띄운 환경에서 물려받으면 엉뚱한 저장소·인덱스를 가리키게 되는 변수, 그리고 pathspec 을 읽는 법을
/// 바꾸는 변수 (`GIT_LITERAL_PATHSPECS` 가 있으면 `:(exclude,literal)…` 이 파일 이름으로 읽혀 빼려던 것이 담긴다).
const STRIPPED_ENV: [&str; 11] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_LITERAL_PATHSPECS",
    "GIT_GLOB_PATHSPECS",
    "GIT_NOGLOB_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    /// 사본(worktree)의 맨 위 폴더.
    pub root: String,
    /// 에이전트를 띄울 폴더 — 원본 폴더가 저장소의 하위 폴더면 사본에서도 같은 하위 폴더.
    pub dir: String,
    /// 이번 턴을 시작할 때의 커밋.
    pub head: String,
    /// 이어 쓰는 사본에 기록하지 못한 변경이 남아 있다 — 지우지 않고 이번 턴의 기록에 함께 들어간다.
    /// false 면 JSON 에 넣지 않는다.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub carried: bool,
    /// 사본을 새로 만들 때 원본에서 옮기지 않은 큰 새 파일(`UNTRACKED_FILE_LIMIT` 초과). 새로 만들 때만,
    /// 있을 때만 JSON 에 넣는다.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSync {
    /// 원본에 맞춘 사본 수.
    pub synced: u32,
    /// 원본에서 옮기지 않은 큰 새 파일 — 있을 때만 JSON 에 넣는다.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    /// 이름이 바뀐 파일(R)의 옛 경로. 그 밖에는 None 이고 JSON 에 넣지 않는다.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    /// "A" | "M" | "D" | "R"
    pub status: &'static str,
    /// 더한 줄 수. 바이너리 파일이면 None.
    pub added: Option<u32>,
    /// 지운 줄 수. 바이너리 파일이면 None.
    pub removed: Option<u32>,
    /// 턴이 끝났을 때 이 파일의 `모드:blob id` — 다른 에이전트의 같은 파일과 결과가 같은지 견줄 때만 쓴다.
    /// 지운 파일이면 None 이고 JSON 에 넣지 않는다.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blob: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChange {
    pub head: String,
    pub files: Vec<FileChange>,
    /// 너무 커서(`UNTRACKED_FILE_LIMIT` 초과) 기록에서 뺀 새 파일 — 사본에만 있고 적용되지 않는다.
    /// 없으면 JSON 에 넣지 않는다 (화면이 읽지 않아도 되는 덧붙인 필드).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
}

/// `workspace_link` 의 결과.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLinks {
    /// 이번에 연결했거나 이미 연결돼 있는 경로 (원래 폴더 기준, `/` 로 이은 꼴).
    pub linked: Vec<String>,
    /// 올바르지 않아(절대 경로·저장소 밖·원래 폴더 자신이나 그 위 등) 건너뛴 항목마다 그 까닭 한 줄.
    /// 없으면 JSON 에 넣지 않는다.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiff {
    pub text: String,
    pub truncated: bool,
}

/// `workspace_compare` 의 결과 — 한 파일의 두 에이전트 결과 사이의 차이.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCompare {
    pub text: String,
    pub truncated: bool,
    /// 두 턴이 같은 내용에서 시작했는지. 아니면 차이에 이 질문 전부터 다르던 것도 들어 있다.
    pub same_base: bool,
}

struct Git {
    exe: PathBuf,
    /// `-c core.hooksPath=…` 로 넘기는 설정 — 앱이 가진 빈 폴더.
    hooks: OsString,
}

impl Git {
    /// `no_hooks`: 훅 폴더 대신 쓸 앱의 빈 폴더 (없으면 만든다).
    fn find(home: Option<&Path>, no_hooks: &Path) -> Result<Git, String> {
        let missing = || {
            format!(
                "{NO_GIT} {}",
                tr(
                    "git 을 찾지 못했습니다. git 을 설치하면 에이전트마다 작업 폴더를 따로 쓸 수 있습니다.",
                    "Couldn't find git. Install git to give each agent its own work folder."
                )
            )
        };
        let exe = crate::tools::resolve_executable("git", None, home).map_err(|_| missing())?;
        // macOS 의 /usr/bin/git 은 개발자 도구가 없으면 설치 창을 띄우는 자리표시자다.
        #[cfg(target_os = "macos")]
        if exe == Path::new("/usr/bin/git") && !xcode_tools_installed() {
            return Err(missing());
        }
        // `/dev/null` 은 Windows 에서 지금 드라이브의 `\dev\null\` 로 풀려 다른 사용자가 훅을 심을 수 있다.
        fs::create_dir_all(no_hooks).map_err(|e| {
            trf!(
                "앱 데이터 폴더를 만들 수 없습니다: {e}",
                "Couldn't create the app data folder: {e}"
            )
        })?;
        let mut hooks = OsString::from("core.hooksPath=");
        hooks.push(no_hooks);
        Ok(Git { exe, hooks })
    }

    /// `git -C dir …` (dir 이 None 이면 -C 없이). 콘솔 창 없이, 묻지 않고, 사용자 훅·fsmonitor 없이 돈다
    /// (사본을 만들 때 post-checkout 훅이 설치 명령 등을 몰래 돌리지 않게).
    fn cmd(&self, dir: Option<&Path>) -> Command {
        let mut cmd = Command::new(&self.exe);
        cmd.args([
            "-c",
            "core.longpaths=true",
            "-c",
            "core.quotepath=false",
            "-c",
            "core.fsmonitor=false",
            "-c",
        ])
        .arg(&self.hooks);
        if let Some(dir) = dir {
            cmd.arg("-C").arg(dir);
        }
        // 자격 증명 창·LFS 내려받기로 멈추지 않게 (사본에는 LFS 포인터 파일이 들어간다).
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env("GIT_LFS_SKIP_SMUDGE", "1");
        for key in STRIPPED_ENV {
            cmd.env_remove(key);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
        }
        cmd
    }

    /// `git --git-dir=<common> …` — 사본 폴더가 망가져도 원래 저장소에서 사본 등록을 지울 수 있게.
    fn with_git_dir(&self, common: &Path) -> Command {
        let mut arg = OsString::from("--git-dir=");
        arg.push(common);
        let mut cmd = self.cmd(None);
        cmd.arg(arg);
        cmd
    }
}

#[cfg(target_os = "macos")]
fn xcode_tools_installed() -> bool {
    Command::new("/usr/bin/xcode-select")
        .arg("-p")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn output(cmd: &mut Command) -> Result<Output, String> {
    cmd.output()
        .map_err(|e| trf!("git 을 실행하지 못했습니다: {e}", "Couldn't run git: {e}"))
}

/// git 오류 출력에서 뜻이 있는 첫 줄 (hint·warning 줄은 건너뛰고 "fatal:"·"error:" 머리말은 뗀다).
fn first_error(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let lines = || text.lines().map(str::trim).filter(|l| !l.is_empty());
    let line = lines()
        .find(|l| !l.starts_with("hint:") && !l.starts_with("warning:"))
        .or_else(|| lines().next())
        .unwrap_or("");
    let line = line
        .strip_prefix("fatal:")
        .or_else(|| line.strip_prefix("error:"))
        .unwrap_or(line)
        .trim();
    if line.is_empty() {
        tr("알 수 없는 오류", "unknown error").into()
    } else {
        line.to_string()
    }
}

fn failure(stderr: &[u8]) -> String {
    format!("git: {}", first_error(stderr))
}

/// 성공하면 표준 출력 그대로(-z 출력용), 실패하면 git 의 첫 오류 줄.
fn stdout_of(cmd: &mut Command) -> Result<String, String> {
    let out = output(cmd)?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(failure(&out.stderr))
    }
}

/// 성공하면 앞뒤 공백을 뗀 표준 출력.
fn text(cmd: &mut Command) -> Result<String, String> {
    stdout_of(cmd).map(|s| s.trim().to_string())
}

/// `input` 을 표준 입력으로 넣어 실행한다 (쓰기와 출력 읽기를 동시에 — 큰 패치에서 파이프 교착을 피한다).
fn piped(cmd: &mut Command, input: &[u8]) -> Result<Output, String> {
    let mut child = cmd
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| trf!("git 을 실행하지 못했습니다: {e}", "Couldn't run git: {e}"))?;
    let stdin = child.stdin.take();
    std::thread::scope(|s| {
        s.spawn(move || {
            if let Some(mut stdin) = stdin {
                let _ = stdin.write_all(input);
            }
        });
        child.wait_with_output()
    })
    .map_err(|e| trf!("git 을 실행하지 못했습니다: {e}", "Couldn't run git: {e}"))
}

/// 표준 출력을 `limit` 바이트를 넘을 때까지만 읽는다. 넘으면 (읽은 것, true) 를 돌려주고 프로세스를 끝낸다.
fn read_limited(cmd: &mut Command, limit: usize) -> Result<(Vec<u8>, bool), String> {
    let run_err =
        |e: std::io::Error| trf!("git 을 실행하지 못했습니다: {e}", "Couldn't run git: {e}");
    let mut child = cmd.spawn().map_err(run_err)?;
    let stderr = child.stderr.take();
    let err_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut s) = stderr {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });
    let mut out = Vec::new();
    let read = match child.stdout.take() {
        Some(s) => s.take(limit as u64 + 1).read_to_end(&mut out).map(|_| ()),
        None => Ok(()),
    };
    let truncated = out.len() > limit;
    if truncated {
        let _ = child.kill();
    }
    let status = child.wait();
    let stderr = err_reader.join().unwrap_or_default();
    read.map_err(run_err)?;
    let status = status.map_err(run_err)?;
    if !truncated && !status.success() {
        return Err(failure(&stderr));
    }
    Ok((out, truncated))
}

/// 여러 바이트 글자의 중간을 자르지 않고 `limit` 바이트 안으로 줄인 글.
fn cut_text(bytes: &[u8], limit: usize) -> String {
    let mut end = bytes.len().min(limit);
    // 잘린 자리가 글자 중간(이어지는 바이트)이면 그 글자 앞까지 물린다.
    while end > 0
        && end < bytes.len()
        && bytes[end] & 0xC0 == 0x80
        && bytes.len().min(limit) - end < 3
    {
        end -= 1;
    }
    let mut text = String::from_utf8_lossy(&bytes[..end]).into_owned();
    // 깨진 바이트가 대체 문자(3바이트)로 바뀌어 길어졌으면 글자 경계에서 다시 자른다.
    if text.len() > limit {
        let mut cut = limit;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
    }
    text
}

/// 대화·에이전트 id 를 폴더 이름으로: 앞 `max` 글자, 영문·숫자·하이픈 밖의 글자는 `_`.
fn key(id: &str, max: usize) -> String {
    let key: String = id
        .chars()
        .take(max)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if key.is_empty() { "_".into() } else { key }
}

/// 화면이 넘긴 커밋 id 는 16진수만 받는다 (`--output=…` 같은 옵션이 git 에 섞여 들어가지 않게).
fn check_rev(rev: &str) -> Result<(), String> {
    if (4..=64).contains(&rev.len()) && rev.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(trf!(
            "커밋 id 가 올바르지 않습니다: {rev}",
            "Invalid commit id: {rev}"
        ))
    }
}

fn gone() -> String {
    format!(
        "{GONE} {}",
        tr(
            "에이전트 작업 폴더가 없습니다 (지워졌거나 옮겨졌습니다).",
            "The agent work folder is gone (deleted or moved)."
        )
    )
}

/// 사본(linked worktree)의 `.git` 은 파일이다. 없으면 사라졌거나 망가진 사본 — 그 위 폴더의 저장소에서
/// `git add -A` 같은 것이 돌지 않게 여기서 멈춘다.
fn ensure_worktree(root: &Path) -> Result<(), String> {
    if root.join(".git").is_file() {
        Ok(())
    } else {
        Err(gone())
    }
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

fn path_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// 직속 하위 폴더들 (폴더가 없으면 빈 목록).
fn subdirs(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.path())
        .collect();
    dirs.sort();
    dirs
}

/// 임시 파일 이름 꼬리 — 동시에 여러 스냅숏을 만들어도 겹치지 않게.
fn unique_suffix() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!(
        "{}-{nanos}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

/// 원본 폴더가 속한 저장소.
struct Source {
    /// 작업 트리 맨 위 폴더.
    top: PathBuf,
    /// 원본 폴더의 저장소 안 상대 경로 ("" 또는 "a/b/").
    prefix: String,
    /// 공용 git 폴더 (사본들도 같은 것을 가리킨다).
    common: PathBuf,
}

fn source_info(git: &Git, source: &Path) -> Result<Source, String> {
    if !source.is_dir() {
        return Err(trf!(
            "원래 폴더가 없습니다: {}",
            "The original folder doesn't exist: {}",
            source.display()
        ));
    }
    let out = output(git.cmd(Some(source)).args([
        "rev-parse",
        "--is-inside-work-tree",
        "--show-toplevel",
        "--show-prefix",
        "--git-common-dir",
    ]))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let lines: Vec<&str> = stdout
        .split('\n')
        .map(|l| l.trim_end_matches('\r'))
        .collect();
    if out.status.success() && lines.len() >= 4 && lines[0] == "true" {
        return Ok(Source {
            top: PathBuf::from(lines[1]),
            prefix: lines[2].to_string(),
            // 상대 경로면 -C 로 준 폴더 기준이다.
            common: source.join(lines[3]),
        });
    }
    // 소유자가 다른 폴더라 git 이 거절한 경우(safe.directory)는 git 의 안내를 그대로 보여 준다.
    if String::from_utf8_lossy(&out.stderr).contains("safe.directory") {
        return Err(failure(&out.stderr));
    }
    Err(format!(
        "{NOT_GIT} {}",
        tr(
            "원래 폴더가 git 저장소 안에 있지 않아 에이전트 작업 폴더를 만들 수 없습니다.",
            "The original folder isn't inside a git repository, so agent work folders can't be made."
        )
    ))
}

/// 사본(linked worktree)이면 그 공용 git 폴더. 사본이 아니거나 망가졌으면 None.
/// `.git` 파일이 본 저장소의 git 폴더를 가리키게 바뀐 경우(git-dir == common-dir)도 사본으로 보지 않는다 —
/// 그러면 사본에서 하는 add·update-ref·checkout 이 사용자 저장소의 인덱스·HEAD 를 바꾸게 된다.
fn worktree_common(git: &Git, root: &Path) -> Option<PathBuf> {
    worktree_dirs(git, root).map(|(_, common)| common)
}

/// 사본이면 (그 사본만의 git 폴더, 공용 git 폴더). git 이 사본마다 만드는 `<공용>/worktrees/<이름>` 밖을
/// 가리키면 사본으로 보지 않는다 — 앱이 그 폴더에 파일(`SKIPPED_FILE`)을 쓰기 때문이다. 그 폴더의 역참조
/// (`gitdir`)도 이 사본을 가리켜야 한다 — `.git` 파일이 사용자의 다른 worktree 관리 폴더를 가리키게 바뀌면
/// 그 worktree 의 인덱스·HEAD 에 쓰게 된다.
fn worktree_dirs(git: &Git, root: &Path) -> Option<(PathBuf, PathBuf)> {
    ensure_worktree(root).ok()?;
    let out = output(git.cmd(Some(root)).args([
        "rev-parse",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
    ]))
    .ok()
    .filter(|o| o.status.success())?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut lines = stdout.lines();
    let (top, git_dir, common) = (lines.next()?, lines.next()?, lines.next()?);
    let (git_dir, common) = (root.join(git_dir), root.join(common));
    let private = match (fs::canonicalize(&git_dir), fs::canonicalize(&common)) {
        (Ok(dir), Ok(common)) => dir.parent() == Some(common.join("worktrees").as_path()),
        _ => false,
    };
    let back = match (
        back_reference(&git_dir),
        fs::canonicalize(root.join(".git")),
    ) {
        (Some(target), Ok(own)) => fs::canonicalize(target).is_ok_and(|t| t == own),
        _ => false,
    };
    (same_dir(Path::new(top), root) && private && back).then_some((git_dir, common))
}

/// worktree 관리 폴더(`<공용>/worktrees/<이름>`)의 `gitdir` — git 이 `worktree add` 때 적는, 그 worktree 의
/// `.git` 파일 경로. 상대 경로(`worktree.useRelativePaths`)면 관리 폴더 기준이다.
fn back_reference(admin: &Path) -> Option<PathBuf> {
    let body = fs::read_to_string(admin.join("gitdir")).ok()?;
    let target = body.trim_end_matches(['\r', '\n']);
    (!target.is_empty()).then(|| admin.join(target))
}

fn head_commit(git: &Git, dir: &Path) -> Option<String> {
    text(
        git.cmd(Some(dir))
            .args(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
    )
    .ok()
    .filter(|s| !s.is_empty())
}

/// 내부 기록용 커밋 (앱 이름으로, 서명 없이).
fn commit_tree(
    git: &Git,
    dir: &Path,
    tree: &str,
    parent: Option<&str>,
    message: &str,
) -> Result<String, String> {
    let mut cmd = git.cmd(Some(dir));
    cmd.args(["-c", "commit.gpgsign=false", "commit-tree", tree]);
    if let Some(parent) = parent {
        cmd.args(["-p", parent]);
    }
    cmd.args(["-m", message]).envs(IDENTITY);
    text(&mut cmd)
}

/// `git add -A` — 읽을 수 없는 파일(다른 프로그램이 잠근 파일 등)만 빼고 담는다. 그때 종료 코드는 1.
/// `pathspec` 이 있으면 그 파일(NUL 로 나눈 목록)에 적힌 경로만. 모두 담았으면 true, 못 담은 것이 있으면 false.
fn add_all(cmd: &mut Command, pathspec: Option<&Path>) -> Result<bool, String> {
    cmd.args(["add", "-A", "--ignore-errors"]);
    if let Some(spec) = pathspec {
        let mut arg = OsString::from("--pathspec-from-file=");
        arg.push(spec);
        cmd.arg(arg).arg("--pathspec-file-nul");
    }
    let out = output(cmd)?;
    match out.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(failure(&out.stderr)),
    }
}

fn copy_failed(e: String) -> String {
    trf!(
        "원래 폴더의 지금 상태를 복사하지 못했습니다: {e}",
        "Couldn't copy the original folder's current state: {e}"
    )
}

/// 담기(`git add -A`)를 못 한 까닭.
enum AddError {
    /// git 실패 (첫 오류 줄).
    Git(String),
    /// 추적하지 않는 파일이 한도를 넘었다 (개수, MB).
    TooMuch(usize, u64),
}

/// 추적하지 않는 파일(경로, 크기)들 가운데 뺄 큰 파일. 나머지가 한도를 넘으면 Err((개수, MB)).
fn untracked_to_skip(
    files: impl IntoIterator<Item = (String, u64)>,
) -> Result<Vec<String>, (usize, u64)> {
    let (mut count, mut total, mut skip) = (0usize, 0u64, Vec::new());
    for (path, size) in files {
        if size > UNTRACKED_FILE_LIMIT {
            skip.push(path);
        } else {
            count += 1;
            total += size;
        }
    }
    if count > UNTRACKED_COUNT_LIMIT || total > UNTRACKED_TOTAL_LIMIT {
        return Err((count, total / (1024 * 1024)));
    }
    Ok(skip)
}

/// 모든 것(`.`)에서 `paths` 만 빼는 pathspec — 경로는 글자 그대로.
fn all_but<'a>(paths: impl IntoIterator<Item = &'a String>) -> Vec<String> {
    std::iter::once(".".to_string())
        .chain(paths.into_iter().map(|p| format!(":(exclude,literal){p}")))
        .collect()
}

/// `dir` 에서 `git add -A` (`index` 가 있으면 그 임시 인덱스에). 추적하지 않는 파일은 git 이 전부 새로 읽어
/// 사용자 `.git/objects` 에 쌓으므로, 큰 파일(`UNTRACKED_FILE_LIMIT` 초과)은 빼고 담고 나머지가 너무 많거나
/// 크면 아예 담지 않는다. 뺀 파일의 경로를 돌려준다. `links`(사본에 만든 연결)는 보지도 담지도 않는다 —
/// Unix 의 symlink 는 `node_modules/` 같은 폴더 무시 규칙에 걸리지 않아 그대로 두면 새 파일로 잡힌다.
/// 안에 따로 만든 git 저장소(`git clone`·`git init` 한 폴더)도 뺀다 — git 은 그런 폴더를 내용 없이 커밋 id 하나로만
/// 담아, 적용하면 빈 폴더가 생긴다. 뺀 목록에는 `폴더/` 로, 읽지 못해 못 담은 파일은 그 경로로 넣는다.
fn add_within_budget(
    git: &Git,
    dir: &Path,
    index: Option<&Path>,
    links: &[String],
) -> Result<Vec<String>, AddError> {
    let cmd = || {
        let mut cmd = git.cmd(Some(dir));
        if let Some(index) = index {
            cmd.env("GIT_INDEX_FILE", index);
        }
        cmd
    };
    let mut list = cmd();
    list.args(["ls-files", "-o", "--exclude-standard", "-z"]);
    if !links.is_empty() {
        list.arg("--").args(all_but(links));
    }
    let listed = stdout_of(&mut list).map_err(AddError::Git)?;
    // `ls-files -o` 는 폴더를 풀어 파일만 적는다 — `/` 로 끝나는 것은 안에 따로 만든 저장소뿐이다.
    let (nested, files): (Vec<&str>, Vec<&str>) = listed
        .split('\0')
        .filter(|p| !p.is_empty())
        .partition(|p| p.ends_with('/'));
    let mut skip = untracked_to_skip(files.into_iter().map(|p| {
        let size = fs::symlink_metadata(dir.join(p))
            .ok()
            .filter(fs::Metadata::is_file)
            .map_or(0, |m| m.len());
        (p.to_string(), size)
    }))
    .map_err(|(count, mb)| AddError::TooMuch(count, mb))?;
    skip.extend(nested.into_iter().map(str::to_string));
    if skip.is_empty() && links.is_empty() {
        if !add_all(&mut cmd(), None).map_err(AddError::Git)? {
            skip = left_behind(cmd(), links, skip);
        }
        return Ok(skip);
    }
    // 뺄 파일이 많을 수 있어 명령줄 대신 파일로 넘긴다.
    let spec = std::env::temp_dir().join(format!("multi-chat-pathspec-{}", unique_suffix()));
    let mut body = Vec::new();
    for p in all_but(skip.iter().chain(links)) {
        // 폴더는 끝의 `/` 없이 — 붙이면 저장소인 폴더 자신과 맞지 않는다.
        body.extend_from_slice(p.trim_end_matches('/').as_bytes());
        body.push(0);
    }
    let added = fs::write(&spec, body)
        .map_err(|e| e.to_string())
        .and_then(|()| add_all(&mut cmd(), Some(&spec)));
    let _ = fs::remove_file(&spec);
    if !added.map_err(AddError::Git)? {
        skip = left_behind(cmd(), links, skip);
    }
    Ok(skip)
}

/// 담기(`add_all`)가 일부를 못 담았을 때, 이미 뺀 것(`skip`)에 담기지 않고 남은 파일(잠겼거나 읽을 수 없는 파일)을 더한다.
fn left_behind(mut list: Command, links: &[String], mut skip: Vec<String>) -> Vec<String> {
    list.args(["ls-files", "-o", "-m", "--exclude-standard", "-z"]);
    if !links.is_empty() {
        list.arg("--").args(all_but(links));
    }
    // 목록도 못 읽으면 알릴 수 있는 것만 알린다 — 담은 것까지 버리지 않는다.
    let listed = stdout_of(&mut list).unwrap_or_default();
    for p in listed.split('\0').filter(|p| !p.is_empty()) {
        if !skip.iter().any(|s| s == p) {
            skip.push(p.to_string());
        }
    }
    skip
}

/// `commit` 에 커밋 id 로만 담긴 폴더(서브모듈), `폴더/` 꼴로. 사본에서는 빈 폴더가 되고 그 안의 변경은 기록되지 않는다.
fn submodules(git: &Git, dir: &Path, commit: &str) -> Vec<String> {
    let out = stdout_of(
        git.cmd(Some(dir))
            .args(["ls-tree", "-r", "-z", "--full-tree", commit]),
    )
    .unwrap_or_default();
    out.split('\0')
        .filter(|l| l.starts_with("160000 "))
        .filter_map(|l| l.split_once('\t'))
        .map(|(_, path)| format!("{path}/"))
        .collect()
}

/// 에이전트가 git 을 돌리다 중지되면 사본의 `index.lock` 이 남아 그 뒤의 기록·맞추기가 모두 실패한다. 사본의 git 폴더는
/// 앱만 쓰므로, 막 끝나는 git 이 있을까 잠깐 기다린 뒤에도 남아 있으면 지운다. 부르는 쪽이 사본을 잡고 있어야 한다.
fn clear_index_lock(git_dir: &Path) {
    let lock = git_dir.join("index.lock");
    for _ in 0..20 {
        if !lock.exists() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    let _ = fs::remove_file(lock);
}

/// 원본 작업 트리의 지금 상태를 커밋으로 만든다. 사용자의 인덱스 대신 그 복사본(임시 인덱스)에 담는다.
/// 추적하지 않는 큰 파일(`UNTRACKED_FILE_LIMIT` 초과)은 빼고 담는다 — 사본에는 그 파일이 없다.
/// (커밋, 뺀 파일의 저장소 안 경로) 를 돌려준다.
fn snapshot(git: &Git, top: &Path) -> Result<(String, Vec<String>), String> {
    // 적용(workspace_apply)이 원본을 바꾸는 도중에는 찍지 않는다.
    let _reading = SOURCE.read().unwrap_or_else(PoisonError::into_inner);
    let index = text(
        git.cmd(Some(top))
            .args(["rev-parse", "--git-path", "index"]),
    )
    .map_err(copy_failed)?;
    let index = top.join(index);
    let temp = std::env::temp_dir().join(format!("multi-chat-index-{}", unique_suffix()));
    let result = (|| {
        // 인덱스를 복사해 쓰면 바뀌지 않은 파일은 다시 읽지 않는다 (없으면 git 이 새로 만든다).
        if index.is_file() {
            fs::copy(&index, &temp).map_err(|e| copy_failed(e.to_string()))?;
        }
        let skipped = add_within_budget(git, top, Some(&temp), &[]).map_err(|e| match e {
            AddError::Git(e) => copy_failed(e),
            AddError::TooMuch(count, mb) => trf!(
                "원래 폴더에 git 이 추적하지 않는 파일이 너무 많거나 커서({count}개, {mb} MB) 에이전트 작업 폴더를 만들지 않았습니다. 그 파일들을 .gitignore 에 넣거나 작업 폴더 분리를 끄세요.",
                "The original folder has too many or too large files that git doesn't track ({count} files, {mb} MB), so agent work folders weren't made. Add them to .gitignore or turn off separate work folders."
            ),
        })?;
        let tree = text(
            git.cmd(Some(top))
                .env("GIT_INDEX_FILE", &temp)
                .arg("write-tree"),
        )
        .map_err(copy_failed)?;
        let parent = head_commit(git, top);
        let commit = commit_tree(git, top, &tree, parent.as_deref(), "multi-chat snapshot")
            .map_err(copy_failed)?;
        Ok((commit, skipped))
    })();
    let _ = fs::remove_file(&temp);
    let mut lock = temp.into_os_string();
    lock.push(".lock");
    let _ = fs::remove_file(lock);
    result
}

/// 사본 하나를 지운다. git 이 못 지우면 폴더를 직접 지우고 등록을 정리한다. 지웠으면(원래 없었어도) true.
/// 지우기 전에 사본 안의 연결을 먼저 끊는다 — 못 끊으면 지우지 않고 false.
/// `base`: 앱의 사본 폴더 (`<app local data>/worktrees`).
fn remove_worktree(git: Option<&Git>, base: &Path, root: &Path) -> bool {
    // `git worktree remove --force` 가 Windows 에서 junction 을 폴더로 보고 그 안(원래 폴더의 node_modules)까지
    // 지우는 일이 없게, 연결부터 끊는다.
    if unlink_all(root).is_err() {
        return false;
    }
    let _repo = hold(&REPO);
    let found = git.and_then(|g| worktree_common(g, root).map(|common| (g, common)));
    if let Some((g, common)) = &found {
        let removed = output(
            g.with_git_dir(common)
                .args(["worktree", "remove", "--force"])
                .arg(root),
        )
        .is_ok_and(|o| o.status.success());
        if removed && !root.exists() {
            return true;
        }
    }
    let gone = remove_tree(root).is_ok();
    if let Some((_, common)) = &found {
        forget_stale_copies(common, base);
    }
    gone
}

/// 폴더가 사라진 앱 사본의 등록(`<공용>/worktrees/<이름>`)만 지운다. `git worktree prune` 은 지금 연결이
/// 끊긴 드라이브에 있는 사용자의 worktree 등록까지 지우므로 쓰지 않는다 — 역참조(`gitdir`)가 앱의 사본 폴더
/// 안을 가리키는 것만 본다.
fn forget_stale_copies(common: &Path, base: &Path) {
    let Ok(base) = fs::canonicalize(base) else {
        return;
    };
    for admin in subdirs(&common.join("worktrees")) {
        let Some(target) = back_reference(&admin) else {
            continue;
        };
        // 사라진 폴더라 실제 경로로 다 풀 수 없다 — 있는 데까지 풀고 나머지를 붙여 본다.
        let real = lock_key(&target);
        if real.starts_with(&base) && real != base && !target.exists() {
            let _ = fs::remove_dir_all(&admin);
        }
    }
}

/// 사본만의 git 폴더에 둔 경로 목록 (`SKIPPED_FILE`·`LINKS_FILE`, NUL 로 나눔). 없으면 빈 목록.
fn read_list(git_dir: &Path, name: &str) -> Vec<String> {
    fs::read(git_dir.join(name))
        .map(|body| {
            String::from_utf8_lossy(&body)
                .split('\0')
                .filter(|p| !p.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 목록을 `paths` 로 바꾼다 (비면 파일을 지운다). 알린 큰 파일 목록은 못 써도 다음에 한 번 더 알릴 뿐이고,
/// 연결 목록은 못 쓰면 그 연결이 기록에서 빠질 뿐(Unix 에서는 기록이 연결을 새 파일로 잡아 적용 확인이 막힌다 —
/// 연결 너머로 들어가지는 않는다)이라 멈추지 않고 로그만 남긴다.
fn write_list(git_dir: &Path, name: &str, paths: &[String]) {
    let file = git_dir.join(name);
    let result = if paths.is_empty() {
        match fs::remove_file(&file) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    } else {
        let mut body = Vec::new();
        for p in paths {
            body.extend_from_slice(p.as_bytes());
            body.push(0);
        }
        fs::write(&file, body)
    };
    if let Err(e) = result {
        eprintln!("[multi-chat] couldn't write {}: {e}", file.display());
    }
}

/// 사본에 아직 기록하지 않은 변경이 있는지. 기록(capture)이 담을 것만 본다 — 무시 파일, 기록에서 빼는
/// 큰 새 파일(`UNTRACKED_FILE_LIMIT` 초과)과 안에 따로 만든 저장소, 사본에 만든 연결(`links`)은 세지 않는다. 알 수 없으면 false.
fn has_unrecorded(git: &Git, root: &Path, links: &[String]) -> bool {
    let mut status = git.cmd(Some(root));
    status.args(["status", "--porcelain", "-z", "--untracked-files=all"]);
    if !links.is_empty() {
        status.arg("--").args(all_but(links));
    }
    let Ok(out) = stdout_of(&mut status) else {
        return false;
    };
    // "XY 경로" 가 NUL 로 나뉘어 온다 (이름 바뀐 파일은 뒤에 옛 경로가 하나 더 — 그 전에 끝난다).
    out.split('\0')
        .any(|record| match record.split_at_checked(3) {
            Some(("?? ", path)) => {
                !path.ends_with('/')
                    && fs::symlink_metadata(root.join(path))
                        .map_or(true, |m| !m.is_file() || m.len() <= UNTRACKED_FILE_LIMIT)
            }
            Some(_) => true,
            None => false,
        })
}

/// 이 대화·에이전트의 사본 자리. 그 자리에 다른 저장소의 멀쩡한 사본이 있으면(대화 도중 프로젝트 폴더를 다른 저장소로
/// 바꾼 경우) 저장소마다 정해진 다른 자리를 준다 — 앞 턴들의 아직 적용하지 않은 변경이 그 사본에만 있다.
fn copy_place(git: &Git, base: &Path, common: &Path, chat_id: &str, agent_id: &str) -> PathBuf {
    let chat = base.join(key(chat_id, 12));
    let name = key(agent_id, 40);
    let root = chat.join(&name);
    match worktree_common(git, &root) {
        Some(other) if !same_dir(&other, common) => {
            let real = fs::canonicalize(common).unwrap_or_else(|_| common.to_path_buf());
            // FNV-1a — 앱을 새로 빌드해도 같은 저장소는 같은 자리여야 한다.
            let hash = real
                .to_string_lossy()
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
                    (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
                });
            chat.join(format!("{name}-{hash:016x}"))
        }
        _ => root,
    }
}

fn prepare_in(
    git: &Git,
    base: &Path,
    source: &Path,
    chat_id: &str,
    agent_id: &str,
) -> Result<WorkspaceInfo, String> {
    let src = source_info(git, source)?;
    let root = copy_place(git, base, &src.common, chat_id, agent_id);
    // 지난 턴의 기록(capture)이 끝나기 전에 HEAD 를 읽지 않게 이 사본을 잡아 둔다.
    let lock = root_lock(&root);
    let _guard = hold(&lock);
    // 같은 저장소의 사본이 이미 있으면 그대로 이어 쓴다. 기록하지 못한 변경(앱이 턴 도중에 꺼졌을 때 등)은
    // 지우지 않고 이번 턴의 기록에 함께 들어가게 둔다.
    let reused = if root.exists() {
        worktree_dirs(git, &root)
            .filter(|(_, common)| same_dir(common, &src.common))
            .and_then(|(git_dir, _)| head_commit(git, &root).map(|head| (head, git_dir)))
    } else {
        None
    };
    let (head, carried, skipped) = match reused {
        Some((head, git_dir)) => {
            let links = recorded_links(&root, &git_dir);
            (head, has_unrecorded(git, &root, &links), Vec::new())
        }
        None => {
            // 망가진 사본은 지우고 새로 만든다 (다른 저장소의 멀쩡한 사본은 `copy_place` 가 비켜 간다). 못 지우면(Windows 에서 다른 프로그램이
            // 파일을 열고 있을 때 등) 알기 어려운 git 오류 대신 그 사실을 알린다.
            if root.exists() && !remove_worktree(Some(git), base, &root) {
                return Err(trf!(
                    "이전 에이전트 작업 폴더를 지우지 못했습니다. 다른 프로그램이 그 안의 파일을 쓰고 있을 수 있습니다: {}",
                    "Couldn't delete the previous agent work folder. Another program may be using files in it: {}",
                    root.display()
                ));
            }
            let (commit, mut skipped) = snapshot(git, &src.top)?;
            skipped.extend(submodules(git, &src.top, &commit));
            let create_err = |e: String| {
                trf!(
                    "에이전트 작업 폴더를 만들지 못했습니다: {e}",
                    "Couldn't create the agent work folder: {e}"
                )
            };
            if let Some(parent) = root.parent() {
                fs::create_dir_all(parent).map_err(|e| create_err(e.to_string()))?;
            }
            // --force: 사용자가 사본 폴더를 직접 지워 등록만 남은 경우에도 같은 경로에 다시 만든다.
            let _repo = hold(&REPO);
            text(
                git.cmd(Some(&src.top))
                    .args(["worktree", "add", "--force", "--detach"])
                    .arg(&root)
                    .arg(&commit),
            )
            .map_err(create_err)?;
            // git 이 사본 폴더 이름을 다시 쓰면 앞 사본의 목록이 남아 있을 수 있다.
            if let Some((git_dir, _)) = worktree_dirs(git, &root) {
                write_list(&git_dir, SKIPPED_FILE, &[]);
                write_list(&git_dir, LINKS_FILE, &[]);
            }
            (commit, false, skipped)
        }
    };
    let mut dir = root.clone();
    dir.extend(src.prefix.split('/').filter(|s| !s.is_empty()));
    fs::create_dir_all(&dir).map_err(|e| {
        trf!(
            "에이전트 작업 폴더를 만들지 못했습니다: {e}",
            "Couldn't create the agent work folder: {e}"
        )
    })?;
    Ok(WorkspaceInfo {
        root: path_string(&root),
        dir: path_string(&dir),
        head,
        carried,
        skipped,
    })
}

/// `diff-tree -z --name-status` 와 `--numstat` 출력을 합친다. 이름 바뀐 파일은 새 경로로 적고 옛 경로를
/// 함께 둔다 (복사로 생긴 파일은 새 파일 — 옛 경로가 없다).
fn parse_changes(name_status: &str, numstat: &str) -> Vec<FileChange> {
    let mut counts: HashMap<&str, (Option<u32>, Option<u32>)> = HashMap::new();
    let mut it = numstat.split('\0');
    while let Some(record) = it.next() {
        let mut cols = record.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        // 이름이 바뀐 파일은 "더함\t지움\t" 뒤에 옛 경로·새 경로가 따로 온다.
        let path = if path.is_empty() {
            let _old = it.next();
            it.next().unwrap_or_default()
        } else {
            path
        };
        // 바이너리 파일은 "-" — 숫자가 아니므로 None.
        counts.insert(path, (added.parse().ok(), removed.parse().ok()));
    }

    let mut files = Vec::new();
    let mut it = name_status.split('\0');
    while let Some(code) = it.next() {
        let Some(letter) = code.chars().next() else {
            continue;
        };
        let old = if matches!(letter, 'R' | 'C') {
            it.next()
        } else {
            None
        };
        let Some(path) = it.next() else {
            break;
        };
        let status = match letter {
            'A' | 'C' => "A",
            'D' => "D",
            'R' => "R",
            _ => "M", // M, T(종류 바뀜) 등
        };
        let (added, removed) = counts.get(path).copied().unwrap_or((None, None));
        files.push(FileChange {
            path: path.to_string(),
            old_path: old.filter(|_| letter == 'R').map(str::to_string),
            status,
            added,
            removed,
            blob: None,
        });
    }
    files
}

/// `diff-tree --raw -z` 출력에서 새 경로 → `모드:blob id`. 지운 파일은 넣지 않는다.
fn parse_blobs(raw: &str) -> BTreeMap<&str, String> {
    let mut blobs = BTreeMap::new();
    let mut it = raw.split('\0');
    // `:<옛 모드> <새 모드> <옛 id> <새 id> <상태>` NUL 경로 NUL (이름 바꿈·복사는 옛 경로 NUL 새 경로 NUL)
    while let Some(meta) = it.next().and_then(|m| m.strip_prefix(':')) {
        let cols: Vec<&str> = meta.split(' ').collect();
        let [_, mode, _, id, code] = cols[..] else {
            break;
        };
        if code.starts_with(['R', 'C']) {
            it.next();
        }
        let Some(path) = it.next() else {
            break;
        };
        if !code.starts_with('D') {
            blobs.insert(path, format!("{mode}:{id}"));
        }
    }
    blobs
}

fn changed_files(git: &Git, dir: &Path, base: &str, head: &str) -> Result<Vec<FileChange>, String> {
    // diff-tree(plumbing)는 사용자의 diff 설정(외부 diff·textconv 등)을 타지 않는다.
    let diff = |format: &str| {
        stdout_of(git.cmd(Some(dir)).args([
            "diff-tree",
            "-r",
            "-z",
            "-M",
            "--no-abbrev",
            format,
            base,
            head,
        ]))
    };
    let mut files = parse_changes(&diff("--name-status")?, &diff("--numstat")?);
    let raw = diff("--raw")?;
    let mut blobs = parse_blobs(&raw);
    for file in &mut files {
        file.blob = blobs.remove(file.path.as_str());
    }
    Ok(files)
}

/// `base`..`head` 에서 `paths` 만 적용할 때 쓸 pathspec (글자 그대로 — `--literal-pathspecs` 와 함께 쓴다).
/// 고른 경로는 모두 그 구간의 바뀐 파일 목록(새 경로)에 있어야 하고, 이름 바뀐 파일은 옛 경로도 넣어
/// 이름 바뀜(옛 파일 지우기 + 새 파일)으로 들어가게 한다. 그 pathspec 이 고르지 않은 변경까지 끌어들이면
/// (파일이 같은 이름의 폴더로 바뀐 경우 등) 거절한다 — 체크하지 않은 파일이 적용되지 않게.
fn selected_pathspec(
    git: &Git,
    root: &Path,
    base: &str,
    head: &str,
    paths: &[String],
) -> Result<Vec<String>, String> {
    let read_err = |e: String| {
        trf!(
            "바뀐 내용을 읽지 못했습니다: {e}",
            "Couldn't read the changes: {e}"
        )
    };
    let files = changed_files(git, root, base, head).map_err(read_err)?;
    let mut spec: Vec<String> = Vec::new();
    for path in paths {
        let file = files.iter().find(|f| &f.path == path).ok_or_else(|| {
            trf!(
                "이 턴의 바뀐 파일 목록에 없는 경로라 적용하지 않았습니다. 원래 폴더는 그대로입니다: {path}",
                "Not applied: this path isn't among the turn's changed files. The original folder is unchanged: {path}"
            )
        })?;
        for p in std::iter::once(&file.path).chain(&file.old_path) {
            if !spec.contains(p) {
                spec.push(p.clone());
            }
        }
    }
    let diff = |format: &str| {
        stdout_of(
            git.cmd(Some(root))
                .args([
                    "--literal-pathspecs",
                    "diff-tree",
                    "-r",
                    "-z",
                    "-M",
                    format,
                    base,
                    head,
                    "--",
                ])
                .args(&spec),
        )
    };
    let picked = parse_changes(&diff("--name-status").map_err(read_err)?, "");
    // UTF-8 이 아닌 이름(Linux)은 목록에 바뀐 글자로 적혀 실제 파일과 맞지 않는다 — 아무것도 하지 않고 적용했다고 하지 않게.
    if let Some(missing) = spec.iter().find(|p| {
        !picked
            .iter()
            .any(|f| &f.path == *p || f.old_path.as_ref() == Some(*p))
    }) {
        return Err(trf!(
            "이름을 읽을 수 없는 파일이라 골라서 적용할 수 없습니다. 원래 폴더는 그대로입니다: {missing}",
            "Not applied: this file's name can't be read, so it can't be applied on its own. The original folder is unchanged: {missing}"
        ));
    }
    if let Some(extra) = picked
        .iter()
        .flat_map(|f| std::iter::once(&f.path).chain(&f.old_path))
        .find(|p| !spec.contains(p))
    {
        return Err(trf!(
            "고른 파일과 함께 고르지 않은 변경까지 들어가게 되어 적용하지 않았습니다. 원래 폴더는 그대로입니다: {extra}",
            "Not applied: the selected files would bring in a change that wasn't selected. The original folder is unchanged: {extra}"
        ));
    }
    Ok(spec)
}

/// 사본에 남긴 기록 (`record_in`).
struct Recorded {
    /// 기록한 뒤의 HEAD.
    head: String,
    /// 이번에 커밋을 새로 만들었는지 (바뀐 것이 없으면 HEAD 그대로).
    made: bool,
    /// 너무 커서 기록에서 뺀 새 파일 전부 (`add_within_budget`).
    left_out: Vec<String>,
}

/// 사본(`root`)의 지금 상태를 앱의 커밋(`message`)으로 남기고 HEAD 를 그리로 옮긴다 — 다음 준비(`prepare_in`)가 읽는
/// HEAD 가 이 커밋이 된다. 턴의 기록(`capture_in`)과 테스트 뒤의 정리(`settle_in`)가 함께 쓴다. 부르는 쪽이 사본을
/// 잡고 있어야 한다. 에이전트가 만든 큰 파일은 빼고(사본에만 남는다), 너무 많거나 크면 기록하지 않는다.
///
/// 연결(`links`)은 보지도 담지도 않는다. 에이전트가 사본에서 직접 담거나(`git add -f`) 커밋한 연결 경로의 항목은
/// 기준(`base` — 턴의 base, 정리는 `HEAD`)의 항목으로 되돌린다 (`git reset <base> -- <links>`, 인덱스만 바꾸고 작업
/// 트리·연결 너머는 건드리지 않는다). 그래서 연결 경로는 어느 기록에서도 base 와 head 가 같다 — 추가도 삭제도 생기지
/// 않는다. 빼기(`rm --cached`)는 안 된다: 기록되지 않은 앞 턴의 커밋이 base 가 되어 그 안에 연결 너머의 파일이
/// 있으면 이 턴에 '삭제'가 생기고, 적용하면 원래 폴더의 그 파일이 지워진다 (Windows 에서는 junction 너머의 파일이,
/// Unix 에서는 symlink 자체가 인덱스에 담긴다).
fn record_in(
    git: &Git,
    root: &Path,
    base: &str,
    links: &[String],
    message: &str,
) -> Result<Recorded, AddError> {
    let left_out = add_within_budget(git, root, None, links)?;
    let (head, made) = (|| {
        if !links.is_empty() {
            text(
                git.cmd(Some(root))
                    .args(["--literal-pathspecs", "reset", "-q", base, "--"])
                    .args(links),
            )?;
        }
        let tree = text(git.cmd(Some(root)).arg("write-tree"))?;
        let head = text(
            git.cmd(Some(root))
                .args(["rev-parse", "--verify", "HEAD^{commit}"]),
        )?;
        let head_tree = text(
            git.cmd(Some(root))
                .args(["rev-parse", "--verify", "HEAD^{tree}"]),
        )?;
        if tree == head_tree {
            return Ok((head, false)); // 바뀐 것이 없으면 커밋을 새로 만들지 않는다
        }
        let commit = commit_tree(git, root, &tree, Some(&head), message)?;
        text(
            git.cmd(Some(root))
                .args(["update-ref", "--no-deref", "HEAD", &commit])
                .envs(IDENTITY),
        )?;
        Ok((commit, true))
    })()
    .map_err(AddError::Git)?;
    Ok(Recorded {
        head,
        made,
        left_out,
    })
}

fn capture_in(git: &Git, root: &Path, base: &str) -> Result<WorkspaceChange, String> {
    check_rev(base)?;
    let lock = root_lock(root);
    let _guard = hold(&lock);
    let (git_dir, _) = worktree_dirs(git, root).ok_or_else(gone)?;
    let wrap = |e: String| {
        trf!(
            "작업 내용을 기록하지 못했습니다: {e}",
            "Couldn't record the changes: {e}"
        )
    };
    clear_index_lock(&git_dir);
    let links = recorded_links(root, &git_dir);
    let recorded = record_in(git, root, base, &links, "multi-chat turn").map_err(|e| match e {
        AddError::Git(e) => wrap(e),
        AddError::TooMuch(count, mb) => trf!(
            "에이전트 작업 폴더에 git 이 추적하지 않는 파일이 너무 많거나 커서({count}개, {mb} MB) 이번 변경을 기록하지 않았습니다. 그 파일들(내려받은 데이터, 가상 환경 등)을 .gitignore 에 넣어 주세요.",
            "The agent work folder has too many or too large files that git doesn't track ({count} files, {mb} MB), so this turn's changes weren't recorded. Add them (downloaded data, virtual environments, etc.) to .gitignore."
        ),
    })?;
    let files = changed_files(git, root, base, &recorded.head).map_err(wrap)?;
    // 빼 둔 큰 파일은 사본에 계속 남아 턴마다 다시 빠진다 — 처음 뺀 것만 알린다.
    let reported: HashSet<String> = read_list(&git_dir, SKIPPED_FILE).into_iter().collect();
    let skipped = recorded
        .left_out
        .iter()
        .filter(|p| !reported.contains(*p))
        .cloned()
        .collect();
    write_list(&git_dir, SKIPPED_FILE, &recorded.left_out);
    Ok(WorkspaceChange {
        head: recorded.head,
        files,
        skipped,
    })
}

/// 테스트가 끝난 뒤 사본에 남은 것(테스트가 만든 스냅숏·리포트·무시하지 않는 캐시 등)을 어느 턴에도 속하지 않는 앱의
/// 커밋으로 남긴다 (`record_in`). 다음 턴은 그 위에서 시작해(base) 테스트가 남긴 파일이 그 턴의 변경으로 섞이지 않고,
/// 다음 준비가 '기록하지 못한 변경'(carried)으로 알리지도 않는다. 앞선 턴들의 base..head 는 그대로다 — 커밋을 더할
/// 뿐이다. 새로 만든 커밋, 남은 것이 없으면 None. 너무 커서 뺀 파일은 알린 것으로 적어 둔다 — 다음 턴의 기록이
/// 에이전트가 만든 것처럼 알리지 않게.
fn settle_in(git: &Git, root: &Path) -> Result<Option<String>, String> {
    let lock = root_lock(root);
    let _guard = hold(&lock);
    let (git_dir, _) = worktree_dirs(git, root).ok_or_else(gone)?;
    clear_index_lock(&git_dir);
    let links = recorded_links(root, &git_dir);
    // 턴이 아니어서 base 가 없다 — 연결 경로는 지금 HEAD 의 항목 그대로 둔다.
    let recorded = record_in(git, root, "HEAD", &links, "multi-chat test").map_err(|e| match e {
        AddError::Git(e) => trf!(
            "테스트가 남긴 파일을 기록하지 못했습니다: {e}",
            "Couldn't record the files the test left: {e}"
        ),
        AddError::TooMuch(count, mb) => trf!(
            "테스트가 남긴 파일이 너무 많거나 커서({count}개, {mb} MB) 기록하지 않았습니다. 그 파일들을 .gitignore 에 넣어 주세요.",
            "The test left too many or too large files ({count} files, {mb} MB), so they weren't recorded. Add them to .gitignore."
        ),
    })?;
    write_list(&git_dir, SKIPPED_FILE, &recorded.left_out);
    Ok(recorded.made.then_some(recorded.head))
}

fn diff_in(git: &Git, root: &Path, base: &str, head: &str) -> Result<WorkspaceDiff, String> {
    check_rev(base)?;
    check_rev(head)?;
    ensure_worktree(root)?;
    diff_text(git, root, base, head, &[])
}

/// 두 커밋의 통합 차이 글 (`DIFF_LIMIT` 까지). `paths` 가 있으면 글자 그대로 그 경로만.
fn diff_text(
    git: &Git,
    root: &Path,
    from: &str,
    to: &str,
    paths: &[String],
) -> Result<WorkspaceDiff, String> {
    // 화면은 `a/`·`b/` 머리가 붙은 꾸밈 없는 diff 를 읽는다 — 사용자의 diff 설정(noprefix·textconv·외부
    // diff·색)이 모양을 바꾸지 않게 하나하나 끈다.
    let (bytes, truncated) = read_limited(
        git.cmd(Some(root))
            .args([
                "--literal-pathspecs",
                "-c",
                "diff.noprefix=false",
                "-c",
                "diff.mnemonicPrefix=false",
                "-c",
                "color.ui=never",
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--src-prefix=a/",
                "--dst-prefix=b/",
                "-M",
                from,
                to,
                "--",
            ])
            .args(paths),
        DIFF_LIMIT,
    )
    .map_err(|e| {
        trf!(
            "바뀐 내용을 읽지 못했습니다: {e}",
            "Couldn't read the changes: {e}"
        )
    })?;
    Ok(WorkspaceDiff {
        text: cut_text(&bytes, DIFF_LIMIT),
        truncated,
    })
}

/// 한 턴이 남긴 상태 — 사본 폴더와 그 턴의 시작(base)·끝(head) 커밋.
struct TurnState<'a> {
    root: &'a Path,
    base: &'a str,
    head: &'a str,
}

/// 두 에이전트가 같은 파일을 어떻게 다르게 남겼는지: `left` 의 결과 → `right` 의 결과. 읽기만 한다.
/// 한 저장소의 사본들은 커밋을 함께 갖고 있어 한쪽에서 두 커밋을 모두 읽을 수 있다.
fn compare_in(
    git: &Git,
    left: &TurnState,
    right: &TurnState,
    path: &str,
) -> Result<WorkspaceCompare, String> {
    for rev in [left.base, left.head, right.base, right.head] {
        check_rev(rev)?;
    }
    let common = |root: &Path| worktree_common(git, root).ok_or_else(gone);
    if !same_dir(&common(left.root)?, &common(right.root)?) {
        return Err(tr(
            "두 에이전트 작업 폴더가 서로 다른 저장소의 것이라 견줄 수 없습니다",
            "These agent work folders belong to different repositories, so they can't be compared",
        )
        .into());
    }
    let tree = |rev: &str| {
        text(git.cmd(Some(left.root)).args([
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{rev}^{{tree}}"),
        ]))
        .map_err(|e| {
            trf!(
                "바뀐 내용을 읽지 못했습니다: {e}",
                "Couldn't read the changes: {e}"
            )
        })
    };
    let same_base = tree(left.base)? == tree(right.base)?;
    let diff = diff_text(git, left.root, left.head, right.head, &[path.to_string()])?;
    Ok(WorkspaceCompare {
        text: diff.text,
        truncated: diff.truncated,
        same_base,
    })
}

/// `paths` 가 있으면 그 파일(구간의 바뀐 파일 목록의 새 경로)만, 없으면 구간 전체를 적용한다.
fn apply_in(
    git: &Git,
    source: &Path,
    root: &Path,
    base: &str,
    head: &str,
    paths: Option<&[String]>,
) -> Result<(), String> {
    patch_in(git, source, &TurnState { root, base, head }, paths, false)
}

/// `apply_in` 으로 원래 폴더에 넣은 변경을 걷어낸다 — 같은 패치를 거꾸로. 적용한 뒤 같은 곳이 바뀌었으면
/// 아무것도 바꾸지 않고 거절한다 (사용자가 고친 것을 지우지 않는다). 다른 곳을 고친 것은 그대로 남는다.
fn unapply_in(
    git: &Git,
    source: &Path,
    root: &Path,
    base: &str,
    head: &str,
    paths: Option<&[String]>,
) -> Result<(), String> {
    patch_in(git, source, &TurnState { root, base, head }, paths, true)
}

fn patch_in(
    git: &Git,
    source: &Path,
    turn: &TurnState,
    paths: Option<&[String]>,
    reverse: bool,
) -> Result<(), String> {
    let TurnState { root, base, head } = *turn;
    check_rev(base)?;
    check_rev(head)?;
    if paths.is_some_and(<[String]>::is_empty) {
        return Ok(()); // 고른 파일이 없다 — pathspec 없이 돌리면 전체가 적용된다
    }
    // 이 사본의 기록(capture)·준비·맞추기와 겹치지 않게 (순서: 사본별 → SOURCE).
    let lock = root_lock(root);
    let _guard = hold(&lock);
    let common = worktree_common(git, root).ok_or_else(gone)?;
    let src = source_info(git, source)?;
    if !same_dir(&common, &src.common) {
        return Err(tr(
            "이 에이전트 작업 폴더는 원래 폴더와 다른 저장소의 것이라 적용할 수 없습니다",
            "This agent work folder belongs to a different repository than the original folder, so it can't be applied",
        )
        .into());
    }
    let spec = paths
        .map(|paths| selected_pathspec(git, root, base, head, paths))
        .transpose()?;
    // 적용하는 동안에는 다른 사본의 스냅숏이 반쯤 바뀐 원본을 찍지 않게 한다 (적용끼리도 하나씩).
    let _writing = SOURCE.write().unwrap_or_else(PoisonError::into_inner);
    // plumbing 이라 사용자의 diff 설정(noprefix·textconv 등)에 따라 패치 모양이 바뀌지 않는다.
    // 고른 경로는 글자 그대로 맞춘다 (`:(glob)` 같은 pathspec 마법을 풀지 않는다).
    let mut diff = git.cmd(Some(root));
    diff.args([
        "--literal-pathspecs",
        "diff-tree",
        "-r",
        "-p",
        "--binary",
        "--full-index",
        "-M",
        base,
        head,
    ]);
    if let Some(spec) = &spec {
        diff.arg("--").args(spec);
    }
    let patch = output(&mut diff)?;
    if !patch.status.success() {
        return Err(trf!(
            "바뀐 내용을 읽지 못했습니다: {}",
            "Couldn't read the changes: {}",
            failure(&patch.stderr)
        ));
    }
    if patch.stdout.is_empty() {
        return Ok(());
    }
    // 에이전트가 직접 커밋한 안쪽 저장소는 커밋 id 하나로만 담겨 있다 — 적용하면 빈 폴더만 생기고 성공으로 보인다.
    // 머리 줄은 늘 줄 맨 앞에 온다 (내용 줄은 `+`·`-`·공백으로 시작한다).
    if patch
        .stdout
        .split(|b| *b == b'\n')
        .any(|l| l == b"new file mode 160000")
    {
        return Err(tr(
            "에이전트가 안에 따로 만든 git 저장소는 내용이 기록되지 않아 적용할 수 없습니다. 그 폴더를 빼고 고르거나 에이전트 작업 폴더에서 직접 옮기세요. 원래 폴더는 그대로입니다.",
            "Not applied: a separate git repository the agent made inside its folder isn't recorded, so it can't be applied. Leave that folder out, or move it from the agent work folder yourself. The original folder is unchanged.",
        )
        .into());
    }
    // 원래 폴더에는 LFS 파일의 실제 내용이 있어야 한다 — 사본용 설정(포인터만 두기)을 끈다.
    let apply = || {
        let mut cmd = git.cmd(Some(&src.top));
        cmd.env_remove("GIT_LFS_SKIP_SMUDGE").arg("apply");
        if reverse {
            cmd.arg("-R");
        }
        cmd
    };
    // 인덱스는 건드리지 않는다 (--index·--3way 없이 작업 트리에만).
    let check = piped(
        apply().args(["--check", "--whitespace=nowarn", "-"]),
        &patch.stdout,
    )?;
    if reverse && !check.status.success() {
        return Err(trf!(
            "적용한 뒤 같은 곳이 바뀌었거나, 같은 파일에 다른 답의 변경을 나중에 적용했을 수 있습니다 (나중에 적용한 것부터 되돌리세요). 원래 폴더는 그대로입니다. ({})",
            "the same places may have been edited after applying, or another answer's change to the same file was applied later (undo the later one first). The original folder is unchanged. ({})",
            first_error(&check.stderr)
        ));
    }
    // 원래 폴더가 그 사이 바뀐 경우 말고도 여기서 걸린다:
    // - 같은 에이전트의 앞 턴 변경을 (일부) 적용하지 않은 채 뒤 턴의 같은 파일을 적용할 때 — 뒤 턴의 패치는 앞 턴이
    //   바꾼 내용 위에서 만든 것이다.
    // - 테스트 뒤의 정리(`settle_in`)가 기록한 파일을 이 턴이 다시 바꿨을 때 — 정리 커밋은 어느 턴도 아니라 원래 폴더에
    //   들어갈 길이 없다. 그 파일을 빼고 고르면 적용된다.
    if !check.status.success() {
        return Err(trf!(
            "적용하지 못했습니다. 에이전트 작업 폴더를 만들거나 맞춘 뒤 원래 폴더의 같은 곳이 바뀌었거나, 같은 에이전트의 앞 턴에서 바꾼 내용을 아직 적용하지 않았거나(앞 턴부터 적용해 보세요), 테스트가 남긴 파일을 이 턴이 다시 바꿨을 수 있습니다 (그 파일을 빼고 적용하세요). 원래 폴더는 그대로입니다. ({})",
            "Couldn't apply: the same places in the original folder may have changed after the agent work folder was made or synced, an earlier turn's changes from the same agent may not have been applied yet (try applying the earlier turn first), or this turn changed files a test run left (leave those files out and apply). The original folder is unchanged. ({})",
            first_error(&check.stderr)
        ));
    }
    let done = piped(apply().args(["--whitespace=nowarn", "-"]), &patch.stdout)?;
    if reverse && !done.status.success() {
        return Err(trf!(
            "원래 폴더의 파일을 쓰지 못했습니다: {}",
            "couldn't write to the original folder: {}",
            first_error(&done.stderr)
        ));
    }
    if !done.status.success() {
        return Err(trf!(
            "원래 폴더에 적용하지 못했습니다: {}",
            "Couldn't apply to the original folder: {}",
            first_error(&done.stderr)
        ));
    }
    Ok(())
}

fn sync_in(git: &Git, base: &Path, source: &Path, chat_id: &str) -> Result<WorkspaceSync, String> {
    let src = source_info(git, source)?;
    let targets: Vec<(PathBuf, PathBuf)> = subdirs(&base.join(key(chat_id, 12)))
        .into_iter()
        .filter_map(|wt| {
            worktree_dirs(git, &wt)
                .filter(|(_, common)| same_dir(common, &src.common))
                .map(|(git_dir, _)| (wt, git_dir))
        })
        .collect();
    if targets.is_empty() {
        return Ok(WorkspaceSync {
            synced: 0,
            skipped: Vec::new(),
        });
    }
    let (snapshot, skipped) = snapshot(git, &src.top)?;
    let mut synced = 0;
    let mut first = None;
    for (wt, git_dir) in targets {
        // 이 사본의 기록(capture)·준비와 겹치지 않게.
        let lock = root_lock(&wt);
        let _guard = hold(&lock);
        clear_index_lock(&git_dir);
        // 맞추는 동안 연결은 끊어 둔다 — checkout·clean 이 연결 너머(원래 폴더의 node_modules)를 건드리지
        // 않게. 못 끊으면 맞추지 않는다. 맞춘 뒤 같은 규칙으로 다시 만든다.
        let links = recorded_links(&wt, &git_dir);
        // 무시 파일(에이전트가 설치한 node_modules 등)은 남긴다 — clean 에 -x 를 주지 않는다.
        let result = unlink(&wt, &links)
            .and_then(|()| {
                text(
                    git.cmd(Some(&wt))
                        .args(["checkout", "--detach", "-f", &snapshot]),
                )
            })
            .and_then(|_| text(git.cmd(Some(&wt)).args(["clean", "-fd"])));
        let relinked = relink(git, &src.top, &wt, links);
        write_list(&git_dir, LINKS_FILE, &relinked);
        match result {
            Ok(_) => {
                synced += 1;
                // 빼 두었던 큰 새 파일도 clean 으로 지워졌다 — 다시 생기면 다시 알린다.
                write_list(&git_dir, SKIPPED_FILE, &[]);
            }
            Err(e) => {
                first.get_or_insert(e);
            }
        }
    }
    match first {
        None => Ok(WorkspaceSync { synced, skipped }),
        Some(e) => Err(trf!(
            "에이전트 작업 폴더를 원래 폴더에 맞추지 못했습니다: {e}",
            "Couldn't sync the agent work folders with the original folder: {e}"
        )),
    }
}

/// git 이 없어도 폴더는 지운다 (등록 정리만 못 한다).
fn remove_in(git: Option<&Git>, base: &Path, chat_ids: &[String]) -> Result<u32, String> {
    let mut removed = 0;
    let mut first = None;
    for id in chat_ids {
        let chat = base.join(key(id, 12));
        // 그 대화의 사본을 모두 잡은 채로 대화 폴더까지 지운다 — 사이에 그 사본의 기록·준비·테스트 뒤 정리가 끼지
        // 않게. 여러 개를 한꺼번에 잡는 곳은 여기뿐이고, 늘 같은 순서(이름 순, `subdirs`)로 잡는다.
        let copies = subdirs(&chat);
        let locks: Vec<_> = copies.iter().map(|wt| root_lock(wt)).collect();
        let _guards: Vec<_> = locks.iter().map(|lock| hold(lock)).collect();
        for wt in &copies {
            if remove_worktree(git, base, wt) {
                removed += 1;
            }
        }
        // 사본이 아닌 채 남은 폴더 안의 연결도 먼저 끊는다 (remove_tree).
        if let Err(e) = remove_tree(&chat) {
            first.get_or_insert(trf!(
                "에이전트 작업 폴더를 지우지 못했습니다: {e}",
                "Couldn't delete the agent work folders: {e}"
            ));
        }
    }
    first.map_or(Ok(removed), Err)
}

/// `chat_ids` 가운데 사본 폴더(`<base>/<대화 키>`)가 있고 그 안이 비어 있지 않은 것 (넘겨받은 순서, 겹치면 한 번).
/// 읽기만 하고 자물쇠도 잡지 않는다. 올바르지 않은 id 는 조용히 뺀다 — 폴더 이름은 prepare 와 같은 `key` 로만
/// 만들어 사본 폴더 밖을 보지 않는다.
fn copies_in(base: &Path, chat_ids: &[String]) -> Result<Vec<String>, String> {
    if chat_ids.len() > COPIES_LIMIT {
        return Err(trf!(
            "한 번에 확인할 수 있는 대화는 {COPIES_LIMIT}개까지입니다 ({}개를 받았습니다)",
            "Up to {COPIES_LIMIT} chats can be checked at once ({} were given)",
            chat_ids.len()
        ));
    }
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for id in chat_ids {
        if !crate::history::valid_id(id) || !seen.insert(id.as_str()) {
            continue;
        }
        let chat = base.join(key(id, 12));
        if fs::read_dir(&chat).is_ok_and(|mut entries| entries.next().is_some()) {
            found.push(id.clone());
        }
    }
    Ok(found)
}

/// 사본(`root`, 사본의 맨 위 폴더)이 원래 폴더(`source`)와 같은 저장소의 것이면 (그 사본만의 git 폴더, 원래
/// 폴더의 저장소). 사본이 아니거나 망가졌으면 `[gone]` 오류.
fn copy_of(git: &Git, source: &Path, root: &Path) -> Result<(PathBuf, Source), String> {
    let (git_dir, common) = worktree_dirs(git, root).ok_or_else(gone)?;
    let src = source_info(git, source)?;
    if !same_dir(&common, &src.common) {
        return Err(tr(
            "이 에이전트 작업 폴더는 원래 폴더와 다른 저장소의 것입니다",
            "This agent work folder belongs to a different repository than the original folder",
        )
        .into());
    }
    Ok((git_dir, src))
}

/// 사본을 준비하고(`prepare_in`), `link_dirs`(원래 폴더 기준)를 원래 폴더의 것으로 연결한다 (`link_in` — 건너뛴 항목은 로그만).
/// 연결은 덤이라 이번 턴을 막지 않는다 — 올바르지 않은 경로는 빼고, 못 만들어도 준비는 성공한다 (로그만 남긴다;
/// 테스트 직전의 `workspace_link` 가 오류를 화면에 알린다).
fn prepare_linked(
    git: &Git,
    base: &Path,
    source: &Path,
    chat_id: &str,
    agent_id: &str,
    link_dirs: &[String],
) -> Result<WorkspaceInfo, String> {
    let info = prepare_in(git, base, source, chat_id, agent_id)?;
    if !link_dirs.is_empty() {
        match link_in(git, source, Path::new(&info.root), link_dirs) {
            Ok(links) => {
                for why in links.skipped {
                    eprintln!("[multi-chat] skipped a folder to link: {why}");
                }
            }
            Err(e) => eprintln!("[multi-chat] couldn't link folders into {}: {e}", info.root),
        }
    }
    Ok(info)
}

/// 사본(`root`) 안에서 원래 폴더(`source`)의 자리 — `<root>/<원래 폴더의 저장소 안 경로>`. 원래 폴더가 저장소의
/// 하위 폴더(모노레포의 패키지 등)면 그 하위 폴더다. 테스트 명령이 이 폴더에서 돈다. 가는 길이 모두 사본 안의
/// 진짜 폴더여야 한다 — 연결을 따라 사본 밖(원래 폴더 등)에서 돌지 않게.
fn source_dir_in(git: &Git, source: &Path, root: &Path) -> Result<PathBuf, String> {
    let (_, src) = copy_of(git, source, root)?;
    let mut dir = root.to_path_buf();
    for part in src.prefix.split('/').filter(|p| !p.is_empty()) {
        dir.push(part);
        if !fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
            return Err(trf!(
                "에이전트 작업 폴더에 원래 폴더와 같은 자리의 폴더가 없습니다: {}",
                "The agent work folder has no folder in the original folder's place: {}",
                dir.display()
            ));
        }
    }
    Ok(dir)
}

/// 사본을 만들 수 있는 폴더인지만 본다 — prepare 가 사본을 만들기 전에 하는 검사(git·저장소) 그대로.
/// 사본·스냅숏·자물쇠는 만들지 않는다.
fn probe_in(git: &Git, source: &Path) -> Result<(), String> {
    source_info(git, source).map(|_| ())
}

/// (사본 폴더 `<app local data>/worktrees`, 훅 대신 쓰는 빈 폴더 `<app local data>/no-hooks`).
fn app_dirs(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    app.path()
        .app_local_data_dir()
        .map(|d| (d.join("worktrees"), d.join("no-hooks")))
        .map_err(|e| {
            trf!(
                "앱 데이터 폴더를 찾을 수 없습니다: {e}",
                "Couldn't find the app data folder: {e}"
            )
        })
}

/// 화면이 넘긴 사본 경로가 정말 앱의 사본 폴더 안인지 — 사용자 저장소에서 `git add -A`·커밋이 돌지 않게.
fn checked_root(worktrees: &Path, root: &str) -> Result<PathBuf, String> {
    let root = PathBuf::from(root);
    if !root.exists() {
        return Err(gone());
    }
    let inside = match (fs::canonicalize(worktrees), fs::canonicalize(&root)) {
        (Ok(base), Ok(real)) => real != base && real.starts_with(&base),
        _ => false,
    };
    if inside {
        Ok(root)
    } else {
        Err(tr(
            "앱이 만든 에이전트 작업 폴더가 아닙니다",
            "Not an agent work folder made by this app",
        )
        .into())
    }
}

/// git 은 UI 스레드 밖(블로킹 작업 풀)에서 돌린다.
async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|e| e.to_string())?
}

/// 그 폴더에서 사본을 만들 수 있는지만 본다 (git 이 있는지, 저장소 안인지). 아무것도 만들지 않는다.
/// 못 하면 prepare 와 같은 `[no-git]`·`[not-git]` 오류.
#[tauri::command]
pub async fn workspace_probe(app: AppHandle, source: String) -> Result<(), String> {
    let (_, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let git = Git::find(home.as_deref(), &no_hooks)?;
        probe_in(&git, Path::new(&source))
    })
    .await
}

/// 이번 턴에 에이전트를 띄울 사본을 준비한다 (있으면 이어 쓰고, 없으면 원본의 지금 상태로 만든다).
/// `link_dirs`(원래 폴더 기준 상대 경로)가 있으면 준비한 뒤 그 폴더들을 원래 폴더의 것으로 연결한다
/// (`workspace_link` 와 같은 규칙). 연결은 덤이라 이번 턴을 막지 않는다 (`prepare_linked`).
#[tauri::command]
pub async fn workspace_prepare(
    app: AppHandle,
    source: String,
    chat_id: String,
    agent_id: String,
    link_dirs: Option<Vec<String>>,
) -> Result<WorkspaceInfo, String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let git = Git::find(home.as_deref(), &no_hooks)?;
        prepare_linked(
            &git,
            &worktrees,
            Path::new(&source),
            &chat_id,
            &agent_id,
            &link_dirs.unwrap_or_default(),
        )
    })
    .await
}

/// 사본(`root` = `WorkspaceInfo.root`)에 원래 폴더의 무시 폴더(node_modules 등)를 연결한다 — 원래 폴더에 있고,
/// 원래 저장소에서 git 이 무시하고, 사본에 아직 없을 때만 (Windows 는 junction, 그 밖은 symlink). `link_dirs` 는
/// 원래 폴더(`source`) 기준 상대 경로이고, 사본 안의 같은 자리(`WorkspaceInfo.dir` 기준)에 연결한다. `..` 은
/// 저장소 맨 위 안에 머물고 원래 폴더 자신이나 그 위 폴더가 아닐 때만 받는다 (하위 패키지에서 `../../node_modules`).
/// 준비 때처럼 너그럽다: 올바르지 않은 항목은 건너뛰고 나머지를 연결하며, 건너뛴 까닭을 함께 돌려준다 (`skipped`).
#[tauri::command]
pub async fn workspace_link(
    app: AppHandle,
    source: String,
    root: String,
    link_dirs: Vec<String>,
) -> Result<WorkspaceLinks, String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let root = checked_root(&worktrees, &root)?;
        let git = Git::find(home.as_deref(), &no_hooks)?;
        link_in(&git, Path::new(&source), &root, &link_dirs)
    })
    .await
}

/// 앱의 사본 폴더 (`<app local data>/worktrees`).
pub(crate) fn worktrees_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app_dirs(app).map(|(worktrees, _)| worktrees)
}

/// `root` 가 `worktrees`(앱의 사본 폴더) 안의 사본 맨 위 폴더(`.git` 파일이 있는 곳)일 때만 그 경로.
/// 테스트 명령(`runner::workspace_test`)이 사용자 폴더에서 돌지 않게 한다.
pub(crate) fn copy_root(worktrees: &Path, root: &str) -> Result<PathBuf, String> {
    let root = checked_root(worktrees, root)?;
    ensure_worktree(&root)?;
    Ok(root)
}

/// 테스트 명령을 돌릴 폴더 — 사본(`root`, `copy_root` 를 거친 경로) 안에서 원래 폴더(`source`)의 자리
/// (`source_dir_in`). 원래 폴더가 저장소의 하위 폴더면 사본의 같은 하위 폴더다.
pub(crate) async fn source_dir(
    app: &AppHandle,
    source: String,
    root: PathBuf,
) -> Result<PathBuf, String> {
    let (_, no_hooks) = app_dirs(app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let git = Git::find(home.as_deref(), &no_hooks)?;
        source_dir_in(&git, Path::new(&source), &root)
    })
    .await
}

/// 앱이 정상으로 끝날 때 부른다: 모든 에이전트 작업 폴더에서 앱이 만든 연결을 끊는다 (`links::unlink_copies`).
/// Windows 제거 프로그램의 "앱 데이터 삭제"(NSIS `RMDir /r "$LOCALAPPDATA\<id>"`)는 junction 을 따라 들어가 그
/// 너머(원래 폴더의 node_modules)의 내용을 지운다 (NSIS 3.11·3.13 실측) — 앱 데이터 폴더에 연결을 남겨 두지 않는다.
/// 강제 종료 뒤처럼 연결이 남은 경우는 제거 프로그램 훅(`windows/hooks.nsh`)이 막는다. 준비·테스트가 다음에 다시 연결한다.
pub fn unlink_on_exit(app: &AppHandle) {
    if let Ok(worktrees) = worktrees_dir(app) {
        unlink_copies(&worktrees);
    }
}

/// 턴이 끝난 뒤 사본의 변경을 커밋으로 남기고, `base` 이후 바뀐 파일 목록을 돌려준다.
#[tauri::command]
pub async fn workspace_capture(
    app: AppHandle,
    root: String,
    base: String,
) -> Result<WorkspaceChange, String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let root = checked_root(&worktrees, &root)?;
        let git = Git::find(home.as_deref(), &no_hooks)?;
        capture_in(&git, &root, &base)
    })
    .await
}

/// 테스트가 끝난 뒤(시작했던 테스트만) 사본에 남은 것을 어느 턴에도 속하지 않는 커밋으로 남긴다 (`settle_in`).
/// 새로 만든 커밋 — 테스트 기록의 `head` 로 쓴다. 남은 것이 없으면 null.
#[tauri::command]
pub async fn workspace_settle(app: AppHandle, root: String) -> Result<Option<String>, String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let root = checked_root(&worktrees, &root)?;
        let git = Git::find(home.as_deref(), &no_hooks)?;
        settle_in(&git, &root)
    })
    .await
}

/// `base`..`head` 의 diff 글 (1 MiB 까지).
#[tauri::command]
pub async fn workspace_diff(
    app: AppHandle,
    root: String,
    base: String,
    head: String,
) -> Result<WorkspaceDiff, String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let root = checked_root(&worktrees, &root)?;
        let git = Git::find(home.as_deref(), &no_hooks)?;
        diff_in(&git, &root, &base, &head)
    })
    .await
}

/// 사본의 `base`..`head` 변경을 원본 폴더의 작업 트리에 적용한다 (인덱스는 그대로).
/// `paths` 가 있으면 그 파일만 (바뀐 파일 목록의 `path`; 이름 바뀐 파일은 옛 경로도 함께 처리한다).
#[tauri::command]
pub async fn workspace_apply(
    app: AppHandle,
    source: String,
    root: String,
    base: String,
    head: String,
    paths: Option<Vec<String>>,
) -> Result<(), String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let root = checked_root(&worktrees, &root)?;
        let git = Git::find(home.as_deref(), &no_hooks)?;
        apply_in(
            &git,
            Path::new(&source),
            &root,
            &base,
            &head,
            paths.as_deref(),
        )
    })
    .await
}

/// `workspace_apply` 로 적용한 변경을 원본 폴더의 작업 트리에서 걷어낸다 (인덱스·커밋은 그대로).
/// `paths` 의 뜻은 `workspace_apply` 와 같다. 하나라도 걷어낼 수 없으면 아무것도 바꾸지 않는다.
#[tauri::command]
pub async fn workspace_unapply(
    app: AppHandle,
    source: String,
    root: String,
    base: String,
    head: String,
    paths: Option<Vec<String>>,
) -> Result<(), String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let root = checked_root(&worktrees, &root)?;
        let git = Git::find(home.as_deref(), &no_hooks)?;
        unapply_in(
            &git,
            Path::new(&source),
            &root,
            &base,
            &head,
            paths.as_deref(),
        )
    })
    .await
}

/// `workspace_compare` 의 한쪽 — 한 에이전트의 한 턴.
#[derive(Debug, Deserialize)]
pub struct CompareSide {
    root: String,
    base: String,
    head: String,
}

/// 같은 파일을 두 에이전트가 어떻게 남겼는지의 차이 (`left` → `right`, 1 MiB 까지).
#[tauri::command]
pub async fn workspace_compare(
    app: AppHandle,
    left: CompareSide,
    right: CompareSide,
    path: String,
) -> Result<WorkspaceCompare, String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let left_root = checked_root(&worktrees, &left.root)?;
        let right_root = checked_root(&worktrees, &right.root)?;
        let git = Git::find(home.as_deref(), &no_hooks)?;
        let left = TurnState {
            root: &left_root,
            base: &left.base,
            head: &left.head,
        };
        let right = TurnState {
            root: &right_root,
            base: &right.base,
            head: &right.head,
        };
        compare_in(&git, &left, &right, &path)
    })
    .await
}

/// 대화의 모든 사본을 원본 폴더의 지금 상태로 되돌린다. 맞춘 사본 수와 옮기지 않은 큰 새 파일을 돌려준다.
#[tauri::command]
pub async fn workspace_sync(
    app: AppHandle,
    source: String,
    chat_id: String,
) -> Result<WorkspaceSync, String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let git = Git::find(home.as_deref(), &no_hooks)?;
        sync_in(&git, &worktrees, Path::new(&source), &chat_id)
    })
    .await
}

/// 넘겨받은 대화 가운데 에이전트 작업 폴더가 남아 있는 것 — 지우기 확인 창의 안내용. 읽기만 한다.
/// 사본 폴더가 아예 없으면 빈 목록. 1000개를 넘게 받으면 오류.
#[tauri::command]
pub async fn workspace_copies(
    app: AppHandle,
    chat_ids: Vec<String>,
) -> Result<Vec<String>, String> {
    let (worktrees, _) = app_dirs(&app)?;
    blocking(move || copies_in(&worktrees, &chat_ids)).await
}

/// 대화들의 사본을 지운다. 지운 사본 수를 돌려준다 (없는 폴더는 건너뛴다).
#[tauri::command]
pub async fn workspace_remove(app: AppHandle, chat_ids: Vec<String>) -> Result<u32, String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let git = Git::find(home.as_deref(), &no_hooks).ok();
        remove_in(git.as_ref(), &worktrees, &chat_ids)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::links::{is_link, make_link, remove_link};
    use super::*;

    /// 테스트용 빈 훅 폴더는 빌드 폴더(target/…/deps) 안에 둔다 — 임시 폴더에 남지 않게.
    fn git() -> Git {
        let exe = std::env::current_exe().unwrap();
        let no_hooks = exe.parent().unwrap().join("multi-chat-no-hooks");
        Git::find(None, &no_hooks).expect("이 테스트에는 git 이 필요하다")
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("multi-chat-ws-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 테스트용 git 실행 — 성공해야 한다.
    fn sh(dir: &Path, args: &[&str]) -> String {
        let out = git()
            .cmd(Some(dir))
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn read(p: impl AsRef<Path>) -> String {
        fs::read_to_string(p).unwrap()
    }

    /// 커밋한 파일 + 커밋 안 한 수정 + 스테이지한 새 파일 + 추적 안 하는 파일 + 무시 파일이 있는 저장소.
    /// (임시 폴더, 저장소, 사본 폴더)
    fn fixture(name: &str) -> (PathBuf, PathBuf, PathBuf) {
        let tmp = temp(name);
        let repo = tmp.join("repo");
        fs::create_dir_all(repo.join("sub")).unwrap();
        sh(&repo, &["init", "-q"]);
        sh(&repo, &["config", "core.autocrlf", "false"]);
        fs::write(repo.join(".gitignore"), "*.log\nnode_modules/\n").unwrap();
        fs::write(repo.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        fs::write(repo.join("sub/s.txt"), "in sub\n").unwrap();
        sh(&repo, &["add", "-A"]);
        sh(&repo, &["commit", "-q", "-m", "init"]);
        fs::write(repo.join("a.txt"), "one\nTWO\nthree\n").unwrap();
        fs::write(repo.join("staged.txt"), "staged\n").unwrap();
        sh(&repo, &["add", "staged.txt"]);
        fs::write(repo.join("untracked.txt"), "untracked\n").unwrap();
        fs::write(repo.join("debug.log"), "ignored\n").unwrap();
        (tmp.clone(), repo, tmp.join("worktrees"))
    }

    fn cleanup(g: &Git, base: &Path, chats: &[&str], tmp: &Path) {
        let ids: Vec<String> = chats.iter().map(|c| c.to_string()).collect();
        remove_in(Some(g), base, &ids).unwrap();
        let _ = fs::remove_dir_all(tmp);
    }

    #[test]
    fn keys_are_safe_folder_names() {
        assert_eq!(key("0123456789abcdef", 12), "0123456789ab");
        assert_eq!(key("a/b\\c..d", 40), "a_b_c__d");
        assert_eq!(key("한글-id", 12), "__-id");
        assert_eq!(key("", 12), "_");
        assert_eq!(key(&"x".repeat(50), 40).len(), 40);
    }

    #[test]
    fn only_hex_commit_ids_are_accepted() {
        assert!(check_rev("0123abcdEF").is_ok());
        assert!(check_rev(&"a".repeat(40)).is_ok());
        assert!(check_rev("abc").is_err());
        assert!(check_rev("--output=x").is_err());
        assert!(check_rev("HEAD").is_err());
        assert!(check_rev(&"a".repeat(65)).is_err());
    }

    #[test]
    fn changes_are_parsed_from_nul_separated_output() {
        let name_status = "M\0a b.txt\0R100\0old/x.txt\0new/x.txt\0A\0bin.dat\0D\0gone.txt\0T\0link\0C090\0src.txt\0copy.txt\0";
        let numstat = "1\t2\ta b.txt\0".to_string()
            + "0\t0\t\0old/x.txt\0new/x.txt\0"
            + "-\t-\tbin.dat\0"
            + "0\t3\tgone.txt\0"
            + "1\t1\tlink\0"
            + "2\t0\t\0src.txt\0copy.txt\0";
        let files = parse_changes(name_status, &numstat);
        let row = |p: &str, status: &'static str, added, removed| FileChange {
            path: p.into(),
            old_path: None,
            status,
            added,
            removed,
            blob: None,
        };
        assert_eq!(
            files,
            vec![
                row("a b.txt", "M", Some(1), Some(2)),
                FileChange {
                    old_path: Some("old/x.txt".into()),
                    ..row("new/x.txt", "R", Some(0), Some(0))
                },
                row("bin.dat", "A", None, None),
                row("gone.txt", "D", Some(0), Some(3)),
                row("link", "M", Some(1), Some(1)),
                // 복사로 생긴 파일은 새 파일 — 옛 경로를 두지 않는다
                row("copy.txt", "A", Some(2), Some(0)),
            ]
        );
        assert!(parse_changes("", "").is_empty());
    }

    #[test]
    fn text_is_cut_on_char_boundaries() {
        assert_eq!(cut_text("abc".as_bytes(), 10), "abc");
        assert_eq!(cut_text("abcdef".as_bytes(), 3), "abc");
        // "가"(3바이트) 중간에서 자르면 그 글자를 통째로 뺀다
        assert_eq!(cut_text("a가나".as_bytes(), 2), "a");
        assert_eq!(cut_text("a가나".as_bytes(), 4), "a가");
        assert_eq!(cut_text("a가나".as_bytes(), 5), "a가");
        // 깨진 바이트는 대체 문자로 바뀌어도 한도를 넘지 않는다
        assert!(cut_text(&[0xff, 0xff, 0xff, 0xff], 4).len() <= 4);
    }

    #[test]
    fn roots_must_be_inside_the_worktrees_folder() {
        let tmp = temp("checked-root");
        let base = tmp.join("worktrees");
        let inside = base.join("chat").join("agent");
        fs::create_dir_all(&inside).unwrap();
        fs::create_dir_all(tmp.join("other")).unwrap();
        assert!(checked_root(&base, inside.to_str().unwrap()).is_ok());
        let escaped = inside.join("..").join("..").join("..").join("other");
        assert!(
            !checked_root(&base, escaped.to_str().unwrap())
                .unwrap_err()
                .starts_with(GONE)
        );
        assert!(checked_root(&base, base.to_str().unwrap()).is_err());
        assert!(checked_root(&base, tmp.join("other").to_str().unwrap()).is_err());
        let missing = checked_root(&base, base.join("nope").to_str().unwrap()).unwrap_err();
        assert!(missing.starts_with(GONE), "{missing}");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn prepare_copies_the_working_state_and_leaves_the_index_alone() {
        let g = git();
        let (tmp, repo, base) = fixture("prepare");
        let status = sh(&repo, &["status", "--porcelain"]);
        let staged = sh(&repo, &["diff", "--cached", "--name-status"]);
        let head = sh(&repo, &["rev-parse", "HEAD"]);

        let info = prepare_in(&g, &base, &repo, "0123456789abcdef", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        assert_eq!(root, base.join("0123456789ab").join("claude"));
        assert_eq!(info.dir, info.root);
        assert_eq!(read(root.join("a.txt")), "one\nTWO\nthree\n");
        assert_eq!(read(root.join("staged.txt")), "staged\n");
        assert_eq!(read(root.join("untracked.txt")), "untracked\n");
        assert_eq!(read(root.join("sub/s.txt")), "in sub\n");
        assert!(
            !root.join("debug.log").exists(),
            "무시 파일은 옮기지 않는다"
        );
        // 스냅숏 커밋은 원본 HEAD 를 부모로 한다
        assert_eq!(sh(&root, &["rev-parse", "HEAD"]).trim(), info.head);
        assert_eq!(sh(&root, &["rev-parse", "HEAD^"]), head);

        // 사용자의 인덱스·작업 트리·HEAD 는 그대로
        assert_eq!(sh(&repo, &["status", "--porcelain"]), status);
        assert_eq!(sh(&repo, &["diff", "--cached", "--name-status"]), staged);
        assert_eq!(sh(&repo, &["rev-parse", "HEAD"]), head);

        // 같은 대화·에이전트는 같은 사본을 이어 쓴다 (기록하지 않은 agent.txt 는 남은 변경으로 알린다)
        fs::write(root.join("agent.txt"), "x").unwrap();
        let again = prepare_in(&g, &base, &repo, "0123456789abcdef", "claude").unwrap();
        assert_eq!(
            again,
            WorkspaceInfo {
                carried: true,
                ..info
            }
        );
        assert!(root.join("agent.txt").exists());
        cleanup(&g, &base, &["0123456789abcdef"], &tmp);
    }

    #[test]
    fn capture_diff_and_apply_round_trip() {
        let g = git();
        let (tmp, repo, base) = fixture("capture");
        let info = prepare_in(&g, &base, &repo, "chat-capture", "codex").unwrap();
        let root = PathBuf::from(&info.root);

        fs::write(root.join("a.txt"), "one\nTWO\nthree\nfour\n").unwrap();
        fs::remove_file(root.join("untracked.txt")).unwrap();
        fs::write(root.join("공백 이름.txt"), "새 파일\n").unwrap();
        fs::create_dir_all(root.join("moved")).unwrap();
        fs::rename(root.join("sub/s.txt"), root.join("moved/s.txt")).unwrap();
        fs::write(root.join("bin.dat"), [0u8, 1, 2, 0, 255]).unwrap();
        fs::write(root.join("x.log"), "ignored").unwrap();

        let change = capture_in(&g, &root, &info.head).unwrap();
        assert_ne!(change.head, info.head);
        let file = |p: &str| {
            change
                .files
                .iter()
                .find(|f| f.path == p)
                .unwrap_or_else(|| panic!("{p} 없음: {:?}", change.files))
                .clone()
        };
        assert_eq!(
            (
                file("a.txt").status,
                file("a.txt").added,
                file("a.txt").removed
            ),
            ("M", Some(1), Some(0))
        );
        let named = file("공백 이름.txt");
        assert_eq!(
            (named.status, named.added, named.removed),
            ("A", Some(1), Some(0))
        );
        let deleted = file("untracked.txt");
        assert_eq!(
            (deleted.status, deleted.added, deleted.removed),
            ("D", Some(0), Some(1))
        );
        assert_eq!(file("moved/s.txt").status, "R");
        let bin = file("bin.dat");
        assert_eq!((bin.status, bin.added, bin.removed), ("A", None, None));
        assert_eq!(
            change.files.len(),
            5,
            "무시 파일은 빠진다: {:?}",
            change.files
        );

        // 바뀐 것이 없으면 커밋을 새로 만들지 않는다
        let again = capture_in(&g, &root, &info.head).unwrap();
        assert_eq!(again, change);

        let diff = diff_in(&g, &root, &info.head, &change.head).unwrap();
        assert!(!diff.truncated);
        assert!(diff.text.contains("+four"), "{}", diff.text);
        assert!(diff.text.contains("공백 이름.txt"), "{}", diff.text);

        let staged = sh(&repo, &["diff", "--cached", "--name-status"]);
        apply_in(&g, &repo, &root, &info.head, &change.head, None).unwrap();
        assert_eq!(read(repo.join("a.txt")), "one\nTWO\nthree\nfour\n");
        assert_eq!(read(repo.join("공백 이름.txt")), "새 파일\n");
        assert!(!repo.join("untracked.txt").exists());
        assert!(!repo.join("sub/s.txt").exists());
        assert_eq!(read(repo.join("moved/s.txt")), "in sub\n");
        assert_eq!(fs::read(repo.join("bin.dat")).unwrap(), [0u8, 1, 2, 0, 255]);
        assert_eq!(read(repo.join("debug.log")), "ignored\n");
        assert_eq!(
            sh(&repo, &["diff", "--cached", "--name-status"]),
            staged,
            "인덱스는 그대로"
        );
        // 바뀐 것이 없는 구간은 그냥 성공
        apply_in(&g, &repo, &root, &change.head, &change.head, None).unwrap();
        cleanup(&g, &base, &["chat-capture"], &tmp);
    }

    /// 적용한 것을 걷어내면 수정·추가·삭제·이름 바꿈·바이너리가 모두 적용 전 그대로이고, 다시 적용할 수도 있다.
    #[test]
    fn unapply_restores_the_original_folder() {
        unapply_round_trip("unapply", false);
    }

    /// Windows 처럼 작업 트리의 줄 끝이 CRLF 인 저장소(autocrlf)에서도 줄 끝까지 그대로 돌아온다.
    #[test]
    fn unapply_restores_crlf_files() {
        unapply_round_trip("unapply-crlf", true);
    }

    fn unapply_round_trip(name: &str, crlf: bool) {
        let g = git();
        let (tmp, repo, base) = fixture(name);
        if crlf {
            sh(&repo, &["config", "core.autocrlf", "true"]);
            for f in ["a.txt", "untracked.txt", "staged.txt", "sub/s.txt"] {
                let text = read(repo.join(f)).replace('\n', "\r\n");
                fs::write(repo.join(f), text).unwrap();
            }
        }
        fs::write(repo.join("crlf.txt"), "x\r\ny\r\n").unwrap();
        fs::write(repo.join("bin.dat"), [0u8, 1, 2]).unwrap();
        let info = prepare_in(&g, &base, &repo, "chat-unapply", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join("a.txt"), "one\nTWO\nthree\nfour\n").unwrap();
        fs::write(root.join("crlf.txt"), "x\r\nz\r\n").unwrap();
        fs::write(root.join("bin.dat"), [0u8, 9, 9, 9]).unwrap();
        fs::remove_file(root.join("untracked.txt")).unwrap();
        fs::create_dir_all(root.join("새 폴더")).unwrap();
        fs::write(root.join("새 폴더/공백 이름.txt"), "새 파일\n").unwrap();
        fs::create_dir_all(root.join("moved")).unwrap();
        fs::rename(root.join("sub/s.txt"), root.join("moved/s.txt")).unwrap();
        let turn = capture_in(&g, &root, &info.head).unwrap();

        let files = [
            "a.txt",
            "crlf.txt",
            "bin.dat",
            "untracked.txt",
            "staged.txt",
            "sub/s.txt",
            "debug.log",
        ];
        let state = || files.map(|f| fs::read(repo.join(f)).unwrap());
        let before = (state(), sh(&repo, &["status", "--porcelain"]));
        for _ in 0..2 {
            apply_in(&g, &repo, &root, &info.head, &turn.head, None).unwrap();
            assert_eq!(read(repo.join("crlf.txt")), "x\r\nz\r\n");
            unapply_in(&g, &repo, &root, &info.head, &turn.head, None).unwrap();
            assert_eq!((state(), sh(&repo, &["status", "--porcelain"])), before);
            assert!(!repo.join("새 폴더").exists());
            assert!(!repo.join("moved").exists());
        }
        // 적용하지 않은 것을 걷어내려 하면 거절하고 그대로 둔다
        assert!(unapply_in(&g, &repo, &root, &info.head, &turn.head, None).is_err());
        assert_eq!(state(), before.0);
        cleanup(&g, &base, &["chat-unapply"], &tmp);
    }

    /// 적용한 뒤 사용자가 고친 것은 지우지 않는다: 다른 곳이면 남기고, 같은 곳이면 아무 파일도 바꾸지 않고 거절한다.
    #[test]
    fn unapply_keeps_what_the_user_edited() {
        let g = git();
        let (tmp, repo, base) = fixture("unapply-edited");
        let lines: Vec<String> = (1..=30).map(|n| format!("line {n}\n")).collect();
        fs::write(repo.join("long.txt"), lines.concat()).unwrap();
        let info = prepare_in(&g, &base, &repo, "chat-unapplyed", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        let agent = lines.concat().replace("line 20\n", "agent 20\n");
        fs::write(root.join("long.txt"), &agent).unwrap();
        fs::write(root.join("a.txt"), "one\nTWO\nagent\n").unwrap();
        fs::write(root.join("new.txt"), "agent\n").unwrap();
        let turn = capture_in(&g, &root, &info.head).unwrap();
        let unapply = |paths: Option<&[&str]>| {
            let paths: Option<Vec<String>> =
                paths.map(|p| p.iter().map(|p| p.to_string()).collect());
            unapply_in(&g, &repo, &root, &info.head, &turn.head, paths.as_deref())
        };
        apply_in(&g, &repo, &root, &info.head, &turn.head, None).unwrap();

        // 다른 곳(줄이 밀리게 앞에 끼워 넣음)·같은 곳·새 파일을 사용자가 고쳤다
        fs::write(repo.join("long.txt"), format!("mine\n{agent}")).unwrap();
        fs::write(repo.join("a.txt"), "one\nTWO\nmine\n").unwrap();
        fs::write(repo.join("new.txt"), "agent\nmine\n").unwrap();
        let err = unapply(None).unwrap_err();
        assert!(
            err.contains("a.txt") || err.contains("new.txt"),
            "막은 파일을 알린다: {err}"
        );
        assert!(unapply(Some(&["new.txt"])).is_err());
        assert_eq!(read(repo.join("long.txt")), format!("mine\n{agent}"));
        assert_eq!(read(repo.join("a.txt")), "one\nTWO\nmine\n");
        assert_eq!(read(repo.join("new.txt")), "agent\nmine\n");

        // 막히지 않은 파일은 골라서 되돌린다. 빈 목록은 아무것도 하지 않고, 목록에 없는 경로는 거절한다
        unapply(Some(&[])).unwrap();
        assert!(unapply(Some(&["nope.txt"])).is_err());
        unapply(Some(&["long.txt"])).unwrap();
        assert_eq!(
            read(repo.join("long.txt")),
            format!("mine\n{}", lines.concat())
        );
        assert_eq!(read(repo.join("a.txt")), "one\nTWO\nmine\n");
        cleanup(&g, &base, &["chat-unapplyed"], &tmp);
    }

    /// 두 에이전트의 결과 견주기: 같은 결과면 blob 이 같고, 차이는 고른 파일의 것만 담긴다.
    #[test]
    fn two_agents_results_are_compared() {
        let g = git();
        let (tmp, repo, base) = fixture("compare");
        let turn = |agent: &str, a: &str| {
            let info = prepare_in(&g, &base, &repo, "chat-compare", agent).unwrap();
            let root = PathBuf::from(&info.root);
            fs::write(root.join("a.txt"), a).unwrap();
            fs::write(root.join("same.txt"), "same\n").unwrap();
            fs::write(root.join("[ab].txt"), agent).unwrap();
            fs::rename(root.join("sub/s.txt"), root.join("s2.txt")).unwrap();
            let _ = fs::remove_file(root.join("untracked.txt"));
            let change = capture_in(&g, &root, &info.head).unwrap();
            (root, info.head, change)
        };
        let (lr, lb, l) = turn("claude", "one\nTWO\nleft\n");
        let (rr, rb, r) = turn("codex", "one\nTWO\nright\n");
        let blob = |c: &WorkspaceChange, p: &str| {
            c.files
                .iter()
                .find(|f| f.path == p)
                .unwrap_or_else(|| panic!("{p}: {:?}", c.files))
                .blob
                .clone()
        };
        assert!(blob(&l, "same.txt").is_some());
        assert_eq!(blob(&l, "same.txt"), blob(&r, "same.txt"));
        assert_eq!(blob(&l, "s2.txt"), blob(&r, "s2.txt"));
        assert!(blob(&l, "s2.txt").is_some(), "이름 바꾼 파일은 새 경로로");
        assert_ne!(blob(&l, "a.txt"), blob(&r, "a.txt"));
        assert_eq!(blob(&l, "untracked.txt"), None, "지운 파일");

        let state = |root, base, head| TurnState { root, base, head };
        let left = state(&lr, &lb, &l.head);
        let right = state(&rr, &rb, &r.head);
        let diff = compare_in(&g, &left, &right, "a.txt").unwrap();
        assert!(diff.same_base && !diff.truncated);
        assert!(diff.text.contains("-left\n+right\n"), "{}", diff.text);
        assert!(!diff.text.contains("[ab].txt"), "{}", diff.text);
        assert_eq!(compare_in(&g, &left, &right, "same.txt").unwrap().text, "");
        // 경로는 글자 그대로 맞춘다
        assert_eq!(compare_in(&g, &left, &right, ":(glob)*").unwrap().text, "");
        let brackets = compare_in(&g, &left, &right, "[ab].txt").unwrap().text;
        assert!(brackets.contains("+codex"), "{brackets}");
        assert!(!brackets.contains("right"), "{brackets}");

        // 한쪽만 앞 턴을 이어 간 뒤에는 시작한 내용이 다르다고 알린다
        fs::write(lr.join("a.txt"), "again\n").unwrap();
        let next = capture_in(&g, &lr, &l.head).unwrap();
        let later = state(&lr, &l.head, &next.head);
        assert!(!compare_in(&g, &later, &right, "a.txt").unwrap().same_base);
        assert!(compare_in(&g, &state(&lr, "HEAD", &l.head), &right, "a.txt").is_err());

        // 다른 저장소의 사본끼리는 견주지 않는다
        let (tmp2, repo2, base2) = fixture("compare-other");
        let other = prepare_in(&g, &base2, &repo2, "chat-other", "codex").unwrap();
        let foreign = PathBuf::from(&other.root);
        let foreign = state(&foreign, &other.head, &other.head);
        assert!(compare_in(&g, &left, &foreign, "a.txt").is_err());
        cleanup(&g, &base2, &["chat-other"], &tmp2);
        cleanup(&g, &base, &["chat-compare"], &tmp);
    }

    /// 바뀐 파일 가운데 고른 것만 원래 폴더에 들어간다 — 나머지는 나중에 따로 적용할 수 있다.
    #[test]
    fn apply_only_selected_paths() {
        let g = git();
        let (tmp, repo, base) = fixture("apply-some");
        let info = prepare_in(&g, &base, &repo, "chat-applysome", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join("a.txt"), "agent a\n").unwrap();
        fs::write(root.join("sub/s.txt"), "agent s\n").unwrap();
        fs::write(root.join(".tool-state.json"), "{}\n").unwrap();
        let change = capture_in(&g, &root, &info.head).unwrap();
        assert_eq!(change.files.len(), 3, "{:?}", change.files);
        let staged = sh(&repo, &["diff", "--cached", "--name-status"]);

        let only =
            |paths: &[&str]| -> Vec<String> { paths.iter().map(|p| p.to_string()).collect() };
        apply_in(
            &g,
            &repo,
            &root,
            &info.head,
            &change.head,
            Some(&only(&["sub/s.txt"])),
        )
        .unwrap();
        assert_eq!(read(repo.join("sub/s.txt")), "agent s\n");
        assert_eq!(
            read(repo.join("a.txt")),
            "one\nTWO\nthree\n",
            "고르지 않은 파일은 그대로"
        );
        assert!(!repo.join(".tool-state.json").exists());
        assert_eq!(
            sh(&repo, &["diff", "--cached", "--name-status"]),
            staged,
            "인덱스는 그대로"
        );
        // 남은 파일도 나중에 따로 (겹친 경로는 한 번만)
        apply_in(
            &g,
            &repo,
            &root,
            &info.head,
            &change.head,
            Some(&only(&["a.txt", "a.txt"])),
        )
        .unwrap();
        assert_eq!(read(repo.join("a.txt")), "agent a\n");
        // 빈 목록은 아무것도 적용하지 않는다 (전체 적용으로 바뀌지 않는다)
        apply_in(&g, &repo, &root, &info.head, &change.head, Some(&[])).unwrap();
        assert!(!repo.join(".tool-state.json").exists());
        cleanup(&g, &base, &["chat-applysome"], &tmp);
    }

    /// 이름 바뀐 파일을 새 경로로 고르면 이름 바뀜 그대로 들어간다 (옛 파일은 없어지고 새 파일이 생긴다).
    #[test]
    fn apply_selected_rename_keeps_rename() {
        let g = git();
        let (tmp, repo, base) = fixture("apply-rename");
        let info = prepare_in(&g, &base, &repo, "chat-applyrename", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::create_dir_all(root.join("moved")).unwrap();
        fs::rename(root.join("sub/s.txt"), root.join("moved/s.txt")).unwrap();
        fs::write(root.join("a.txt"), "agent a\n").unwrap();
        let change = capture_in(&g, &root, &info.head).unwrap();
        let moved = change
            .files
            .iter()
            .find(|f| f.path == "moved/s.txt")
            .unwrap_or_else(|| panic!("{:?}", change.files));
        assert_eq!(
            (moved.status, moved.old_path.as_deref()),
            ("R", Some("sub/s.txt"))
        );
        // 옛 경로는 이름 바뀐 파일에만 (JSON 이름 oldPath)
        let json = serde_json::to_value(&change).unwrap();
        for f in json["files"].as_array().unwrap() {
            if f["status"] == "R" {
                assert_eq!(f["oldPath"], "sub/s.txt");
            } else {
                assert!(f.get("oldPath").is_none(), "{f}");
            }
        }

        apply_in(
            &g,
            &repo,
            &root,
            &info.head,
            &change.head,
            Some(&["moved/s.txt".to_string()]),
        )
        .unwrap();
        assert!(!repo.join("sub/s.txt").exists(), "옛 파일은 없어진다");
        assert_eq!(read(repo.join("moved/s.txt")), "in sub\n");
        assert_eq!(read(repo.join("a.txt")), "one\nTWO\nthree\n");
        cleanup(&g, &base, &["chat-applyrename"], &tmp);
    }

    /// 목록에 없는 경로·pathspec 마법은 거절하고 원래 폴더는 그대로 — 하나라도 모르면 아무것도 적용하지 않는다.
    /// 경로는 글자 그대로만 맞춘다 (`[ab].txt` 가 b.txt 를 끌어들이지 않는다).
    #[test]
    fn apply_rejects_unknown_or_magic_paths() {
        let g = git();
        let (tmp, repo, base) = fixture("apply-reject");
        let info = prepare_in(&g, &base, &repo, "chat-applyreject", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join("a.txt"), "agent a\n").unwrap();
        fs::write(root.join("b.txt"), "agent b\n").unwrap();
        fs::write(root.join("[ab].txt"), "brackets\n").unwrap();
        let change = capture_in(&g, &root, &info.head).unwrap();
        assert_eq!(change.files.len(), 3, "{:?}", change.files);
        let status = sh(&repo, &["status", "--porcelain"]);
        let apply = |paths: &[&str]| {
            let paths: Vec<String> = paths.iter().map(|p| p.to_string()).collect();
            apply_in(&g, &repo, &root, &info.head, &change.head, Some(&paths))
        };
        for bad in [
            "nope.txt",
            ":(glob)*",
            ":(top)a.txt",
            ":!a.txt",
            "*",
            "*.txt",
            "./a.txt",
            "../repo/a.txt",
            "sub",
            "",
        ] {
            let err = apply(&[bad]).unwrap_err();
            assert!(!err.starts_with('['), "{bad}: {err}");
            assert!(
                err.ends_with(&format!(": {bad}")),
                "어떤 경로인지 알린다: {err}"
            );
        }
        assert!(apply(&["a.txt", ":(glob)*"]).is_err());
        assert_eq!(read(repo.join("a.txt")), "one\nTWO\nthree\n");
        assert!(!repo.join("b.txt").exists());
        assert_eq!(
            sh(&repo, &["status", "--porcelain"]),
            status,
            "원래 폴더는 그대로"
        );

        apply(&["[ab].txt"]).unwrap();
        assert_eq!(read(repo.join("[ab].txt")), "brackets\n");
        assert!(!repo.join("b.txt").exists(), "글자 그대로만 맞춘다");
        assert_eq!(read(repo.join("a.txt")), "one\nTWO\nthree\n");

        // 파일이 폴더로 바뀐 경우: 지운 파일만 고르면 같은 이름 아래 새 파일까지 끌려 들어간다 — 거절한다
        let other = prepare_in(&g, &base, &repo, "chat-applyreject", "codex").unwrap();
        let other_root = PathBuf::from(&other.root);
        fs::remove_file(other_root.join("untracked.txt")).unwrap();
        fs::create_dir_all(other_root.join("untracked.txt")).unwrap();
        fs::write(other_root.join("untracked.txt/inner.txt"), "inner\n").unwrap();
        let swapped = capture_in(&g, &other_root, &other.head).unwrap();
        let err = apply_in(
            &g,
            &repo,
            &other_root,
            &other.head,
            &swapped.head,
            Some(&["untracked.txt".to_string()]),
        )
        .unwrap_err();
        assert!(err.contains("untracked.txt/inner.txt"), "{err}");
        assert_eq!(read(repo.join("untracked.txt")), "untracked\n");
        cleanup(&g, &base, &["chat-applyreject"], &tmp);
    }

    #[test]
    fn apply_refuses_when_the_source_changed_in_the_same_place() {
        let g = git();
        let (tmp, repo, base) = fixture("conflict");
        let info = prepare_in(&g, &base, &repo, "chat-conflict", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join("a.txt"), "one\nAGENT\nthree\n").unwrap();
        fs::write(root.join("new.txt"), "agent\n").unwrap();
        let change = capture_in(&g, &root, &info.head).unwrap();

        fs::write(repo.join("a.txt"), "one\nUSER\nthree\n").unwrap();
        let err = apply_in(&g, &repo, &root, &info.head, &change.head, None).unwrap_err();
        assert!(err.contains("a.txt"), "{err}");
        // 일부만 적용되지 않는다
        assert_eq!(read(repo.join("a.txt")), "one\nUSER\nthree\n");
        assert!(!repo.join("new.txt").exists());
        cleanup(&g, &base, &["chat-conflict"], &tmp);
    }

    #[test]
    fn subdirectory_sources_run_in_the_same_subdirectory() {
        let g = git();
        let (tmp, repo, base) = fixture("subdir");
        let info = prepare_in(&g, &base, &repo.join("sub"), "chat-sub", "gemini").unwrap();
        assert_eq!(
            PathBuf::from(&info.dir),
            PathBuf::from(&info.root).join("sub")
        );
        assert_eq!(read(Path::new(&info.dir).join("s.txt")), "in sub\n");

        // 무시 파일만 든 하위 폴더도 사본에 만들어 둔다
        fs::create_dir_all(repo.join("logs")).unwrap();
        fs::write(repo.join("logs/x.log"), "x").unwrap();
        let logs = prepare_in(&g, &base, &repo.join("logs"), "chat-sub", "gemini").unwrap();
        assert_eq!(logs.root, info.root);
        assert!(Path::new(&logs.dir).is_dir());
        assert!(logs.dir.ends_with("logs"));
        cleanup(&g, &base, &["chat-sub"], &tmp);
    }

    #[test]
    fn sync_resets_to_the_source_but_keeps_ignored_files() {
        let g = git();
        let (tmp, repo, base) = fixture("sync");
        let info = prepare_in(&g, &base, &repo, "chat-sync", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join("a.txt"), "agent edit\n").unwrap();
        fs::write(root.join("agent-new.txt"), "x").unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "kept").unwrap();

        fs::write(repo.join("a.txt"), "user later\n").unwrap();
        fs::write(repo.join("later.txt"), "later\n").unwrap();
        let synced = sync_in(&g, &base, &repo, "chat-sync").unwrap();
        assert_eq!(synced.synced, 1);
        // 옮기지 않은 큰 파일이 없으면 JSON 에 skipped 가 없다
        assert_eq!(
            serde_json::to_value(&synced).unwrap(),
            serde_json::json!({ "synced": 1 })
        );
        assert_eq!(read(root.join("a.txt")), "user later\n");
        assert_eq!(read(root.join("later.txt")), "later\n");
        assert!(!root.join("agent-new.txt").exists());
        assert_eq!(read(root.join("node_modules/pkg/index.js")), "kept");

        // 다음 턴은 맞춘 상태에서 시작한다
        let next = prepare_in(&g, &base, &repo, "chat-sync", "claude").unwrap();
        assert_eq!(next.head, sh(&root, &["rev-parse", "HEAD"]).trim());
        assert_ne!(next.head, info.head);
        // 사본이 없는 대화는 0
        assert_eq!(sync_in(&g, &base, &repo, "no-such-chat").unwrap().synced, 0);
        cleanup(&g, &base, &["chat-sync"], &tmp);
    }

    #[test]
    fn remove_deletes_copies_and_their_registration() {
        let g = git();
        let (tmp, repo, base) = fixture("remove");
        let a = prepare_in(&g, &base, &repo, "chat-remove", "claude").unwrap();
        prepare_in(&g, &base, &repo, "chat-remove", "codex").unwrap();
        let worktrees = |repo: &Path| {
            sh(repo, &["worktree", "list", "--porcelain"])
                .lines()
                .filter(|l| l.starts_with("worktree "))
                .count()
        };
        assert_eq!(worktrees(&repo), 3);

        // 사용자가 사본 폴더를 직접 지워 등록만 남아도 다시 만든다
        fs::remove_dir_all(&a.root).unwrap();
        let again = prepare_in(&g, &base, &repo, "chat-remove", "claude").unwrap();
        assert_eq!(again.root, a.root);
        assert!(Path::new(&again.root).join("a.txt").is_file());

        let removed = remove_in(
            Some(&g),
            &base,
            &["chat-remove".into(), "missing-chat".into()],
        )
        .unwrap();
        assert_eq!(removed, 2);
        assert!(!base.join("chat-remove").exists());
        assert_eq!(worktrees(&repo), 1, "사본 등록도 정리된다");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn repositories_without_commits_work_too() {
        let g = git();
        let tmp = temp("unborn");
        let repo = tmp.join("repo");
        fs::create_dir_all(&repo).unwrap();
        sh(&repo, &["init", "-q"]);
        sh(&repo, &["config", "core.autocrlf", "false"]);
        fs::write(repo.join("first.txt"), "hi\n").unwrap();
        let base = tmp.join("worktrees");
        let info = prepare_in(&g, &base, &repo, "chat-unborn", "claude").unwrap();
        assert_eq!(read(Path::new(&info.root).join("first.txt")), "hi\n");
        fs::write(Path::new(&info.root).join("second.txt"), "yo\n").unwrap();
        let change = capture_in(&g, Path::new(&info.root), &info.head).unwrap();
        assert_eq!(change.files.len(), 1);
        assert_eq!(change.files[0].path, "second.txt");
        assert!(
            head_commit(&g, &repo).is_none(),
            "원본에는 여전히 커밋이 없다"
        );
        cleanup(&g, &base, &["chat-unborn"], &tmp);
    }

    #[test]
    fn errors_carry_language_independent_markers() {
        let g = git();
        let tmp = temp("plain");
        let inside_some_repo = g
            .cmd(Some(&tmp))
            .args(["rev-parse", "--git-dir"])
            .output()
            .unwrap()
            .status
            .success();
        if inside_some_repo {
            eprintln!("임시 폴더가 다른 git 저장소 안이라 [not-git] 확인은 건너뜀");
        } else {
            let err = prepare_in(&g, &tmp.join("wt"), &tmp, "c", "a").unwrap_err();
            assert!(err.starts_with(NOT_GIT), "{err}");
        }
        let err = capture_in(&g, &tmp.join("nope"), "abcd").unwrap_err();
        assert!(err.starts_with(GONE), "{err}");
        // .git 파일이 없는 폴더는 사본으로 보지 않는다 (그 위 저장소에서 git add 가 돌지 않게)
        let err = capture_in(&g, &tmp, "abcd").unwrap_err();
        assert!(err.starts_with(GONE), "{err}");
        assert!(prepare_in(&g, &tmp.join("wt"), &tmp.join("missing"), "c", "a").is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn lock_keys_do_not_change_once_the_folder_exists() {
        let tmp = temp("lock-key");
        let root = tmp.join("worktrees").join("chat").join("agent");
        let before = lock_key(&root);
        fs::create_dir_all(&root).unwrap();
        assert_eq!(lock_key(&root), before);
        assert_eq!(lock_key(&root), fs::canonicalize(&root).unwrap());
        assert!(Arc::ptr_eq(
            &root_lock(&root),
            &root_lock(&tmp.join("worktrees/chat/agent"))
        ));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn untracked_budget() {
        let mb = 1024 * 1024;
        let big = UNTRACKED_FILE_LIMIT + 1;
        // 큰 파일은 빼고, 나머지는 한도 안이면 통과
        let skip = untracked_to_skip([("a".into(), 10), ("video.mp4".into(), big)]).unwrap();
        assert_eq!(skip, ["video.mp4"]);
        // 뺀 큰 파일은 총량에 넣지 않는다
        assert!(untracked_to_skip((0..100).map(|i| (format!("v{i}"), big))).is_ok());
        // 남은 총량이 1 GiB 를 넘거나 개수가 5만 개를 넘으면 거절 (개수, MB)
        assert_eq!(
            untracked_to_skip((0..30).map(|i| (format!("f{i}"), 40 * mb))),
            Err((30, 1200))
        );
        assert!(
            untracked_to_skip((0..=UNTRACKED_COUNT_LIMIT).map(|i| (format!("f{i}"), 1))).is_err()
        );
        assert!(
            untracked_to_skip((0..UNTRACKED_COUNT_LIMIT).map(|i| (format!("f{i}"), 1))).is_ok()
        );
    }

    /// 추적하지 않는 파일이 1 GiB 를 넘게 쌓이면 원본 스냅숏도, 사본의 기록도 하지 않는다 (해시하기 전에 멈춘다).
    /// 50 MiB 파일 21개 — 하나하나는 한도 안이라 빼지 않고, 합치면 1 GiB 를 넘는다.
    #[test]
    fn too_much_untracked_data_is_refused_before_hashing() {
        let g = git();
        let (tmp, repo, base) = fixture("too-much");
        let fill = |dir: &Path| {
            fs::create_dir_all(dir).unwrap();
            for i in 0..21 {
                fs::File::create(dir.join(format!("part{i}.bin")))
                    .unwrap()
                    .set_len(UNTRACKED_FILE_LIMIT)
                    .unwrap();
            }
        };
        fill(&repo.join("data"));
        let err = prepare_in(&g, &base, &repo, "chat-much", "claude").unwrap_err();
        assert!(!err.starts_with('['), "{err}");
        assert!(err.contains(".gitignore") && err.contains("1050"), "{err}");
        fs::remove_dir_all(repo.join("data")).unwrap();

        let info = prepare_in(&g, &base, &repo, "chat-much", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fill(&root.join("data"));
        let err = capture_in(&g, &root, &info.head).unwrap_err();
        assert!(!err.starts_with('['), "{err}");
        assert!(err.contains(".gitignore") && err.contains("1050"), "{err}");
        assert_eq!(
            sh(&root, &["rev-parse", "HEAD"]).trim(),
            info.head,
            "기록하지 않았다"
        );
        fs::remove_dir_all(root.join("data")).unwrap();
        cleanup(&g, &base, &["chat-much"], &tmp);
    }

    fn big_file(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::File::create(path)
            .unwrap()
            .set_len(UNTRACKED_FILE_LIMIT + 1)
            .unwrap();
    }

    #[test]
    fn capture_leaves_out_big_new_files_and_reports_them_once() {
        let g = git();
        let (tmp, repo, base) = fixture("capture-big");
        let exclude = read(repo.join(".git/info/exclude"));
        let info = prepare_in(&g, &base, &repo, "chat-capbig", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        big_file(&root.join("out dir/model,v1.bin"));
        fs::write(root.join("small.txt"), "small\n").unwrap();

        let change = capture_in(&g, &root, &info.head).unwrap();
        assert_eq!(change.skipped, ["out dir/model,v1.bin"]);
        let paths: Vec<&str> = change.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["small.txt"]);
        let json = serde_json::to_value(&change).unwrap();
        assert_eq!(json["skipped"][0], "out dir/model,v1.bin");
        // 큰 파일은 사본에만 남고 다음 기록에서도 빠지지만, 이미 알렸으니 다시 알리지 않는다
        assert!(root.join("out dir/model,v1.bin").exists());
        let again = capture_in(&g, &root, &info.head).unwrap();
        assert_eq!(again.head, change.head);
        assert!(again.skipped.is_empty(), "{:?}", again.skipped);
        assert!(again.files.iter().all(|f| !f.path.ends_with(".bin")));
        // 새로 생긴 큰 파일만 알린다
        big_file(&root.join("second.bin"));
        let third = capture_in(&g, &root, &info.head).unwrap();
        assert_eq!(third.skipped, ["second.bin"]);

        // 알린 목록은 사본만의 git 폴더에 둔다 — 사용자 저장소와 함께 쓰는 공용 폴더는 그대로
        let (git_dir, common) = worktree_dirs(&g, &root).unwrap();
        assert!(git_dir.join(SKIPPED_FILE).is_file());
        assert!(!common.join(SKIPPED_FILE).exists());
        assert_eq!(read(common.join("info/exclude")), exclude);

        // 맞추면 큰 파일도 지워지고 목록도 비운다 — 다시 생기면 다시 알린다
        sync_in(&g, &base, &repo, "chat-capbig").unwrap();
        assert!(!root.join("second.bin").exists());
        assert!(!git_dir.join(SKIPPED_FILE).exists());
        let next = prepare_in(&g, &base, &repo, "chat-capbig", "claude").unwrap();
        big_file(&root.join("second.bin"));
        let after_sync = capture_in(&g, &root, &next.head).unwrap();
        assert_eq!(after_sync.skipped, ["second.bin"]);
        assert!(git_dir.join(SKIPPED_FILE).is_file());

        // 새로 만든 사본은 앞 사본의 목록을 물려받지 않는다 (사본 폴더를 직접 지워 등록만 남은 경우)
        fs::remove_dir_all(&root).unwrap();
        let fresh = prepare_in(&g, &base, &repo, "chat-capbig", "claude").unwrap();
        assert!(!fresh.carried);
        let (fresh_dir, _) = worktree_dirs(&g, &root).unwrap();
        assert!(!fresh_dir.join(SKIPPED_FILE).exists());
        big_file(&root.join("second.bin"));
        let first_again = capture_in(&g, &root, &fresh.head).unwrap();
        assert_eq!(first_again.skipped, ["second.bin"]);

        // 빼낸 파일이 없으면 JSON 에 skipped 가 없다
        fs::remove_file(root.join("second.bin")).unwrap();
        let clean = capture_in(&g, &root, &fresh.head).unwrap();
        assert!(clean.skipped.is_empty());
        assert!(
            serde_json::to_value(&clean)
                .unwrap()
                .get("skipped")
                .is_none()
        );
        assert!(!fresh_dir.join(SKIPPED_FILE).exists());
        cleanup(&g, &base, &["chat-capbig"], &tmp);
    }

    #[test]
    fn big_untracked_files_are_left_out_of_the_copy() {
        let g = git();
        let (tmp, repo, base) = fixture("big-untracked");
        fs::create_dir_all(repo.join("media dir")).unwrap();
        fs::File::create(repo.join("media dir/big,clip.bin"))
            .unwrap()
            .set_len(UNTRACKED_FILE_LIMIT + 1)
            .unwrap();
        let info = prepare_in(&g, &base, &repo, "chat-big", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        assert!(!root.join("media dir/big,clip.bin").exists());
        assert_eq!(read(root.join("untracked.txt")), "untracked\n");
        assert_eq!(read(root.join("a.txt")), "one\nTWO\nthree\n");
        assert!(
            repo.join("media dir/big,clip.bin").exists(),
            "원본은 그대로"
        );
        // 새로 만들 때는 옮기지 않은 파일을 알린다
        assert_eq!(info.skipped, ["media dir/big,clip.bin"]);
        let json = serde_json::to_value(&info).unwrap();
        assert_eq!(
            json["skipped"],
            serde_json::json!(["media dir/big,clip.bin"])
        );
        // 이어 쓸 때는 알리지 않는다 (JSON 에도 없다). 사본에 없는 큰 파일은 남은 변경도 아니다.
        let again = prepare_in(&g, &base, &repo, "chat-big", "claude").unwrap();
        assert!(again.skipped.is_empty() && !again.carried);
        assert!(
            serde_json::to_value(&again)
                .unwrap()
                .get("skipped")
                .is_none()
        );
        // 맞추기도 원본에서 옮기지 않은 파일을 알린다
        let synced = sync_in(&g, &base, &repo, "chat-big").unwrap();
        assert_eq!(
            serde_json::to_value(&synced).unwrap(),
            serde_json::json!({ "synced": 1, "skipped": ["media dir/big,clip.bin"] })
        );
        assert!(!root.join("media dir/big,clip.bin").exists());
        cleanup(&g, &base, &["chat-big"], &tmp);
    }

    #[test]
    fn tampered_git_files_never_reach_the_main_repository() {
        let g = git();
        let (tmp, repo, base) = fixture("tampered");
        let info = prepare_in(&g, &base, &repo, "chat-tamper", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        let status = sh(&repo, &["status", "--porcelain"]);
        let head = sh(&repo, &["rev-parse", "HEAD"]);
        // 사본의 .git 파일이 본 저장소의 git 폴더를 가리키게 바뀌었다
        let main_git = fs::canonicalize(repo.join(".git")).unwrap();
        fs::write(
            root.join(".git"),
            format!(
                "gitdir: {}\n",
                main_git.to_string_lossy().trim_start_matches(r"\\?\")
            ),
        )
        .unwrap();
        fs::write(root.join("agent.txt"), "x").unwrap();
        let err = capture_in(&g, &root, &info.head).unwrap_err();
        assert!(err.starts_with(GONE), "{err}");
        assert_eq!(sync_in(&g, &base, &repo, "chat-tamper").unwrap().synced, 0);
        assert!(apply_in(&g, &repo, &root, &info.head, &info.head, None).is_err());
        assert_eq!(sh(&repo, &["status", "--porcelain"]), status);
        assert_eq!(sh(&repo, &["rev-parse", "HEAD"]), head);
        cleanup(&g, &base, &["chat-tamper"], &tmp);
    }

    /// 사본의 `.git` 파일이 사용자의 다른 linked worktree 관리 폴더를 가리키게 바뀌어도 그 worktree 의
    /// 인덱스·HEAD 에 쓰지 않는다 (관리 폴더의 역참조 `gitdir` 가 이 사본이 아니다).
    #[test]
    fn copies_redirected_to_another_worktree_are_refused() {
        let g = git();
        let (tmp, repo, base) = fixture("redirected");
        let user_wt = tmp.join("user-wt");
        sh(
            &repo,
            &["worktree", "add", "-q", "--detach", &path_string(&user_wt)],
        );
        let admin = read(user_wt.join(".git"));
        let admin = PathBuf::from(admin.trim().strip_prefix("gitdir: ").unwrap());
        let user_head = sh(&user_wt, &["rev-parse", "HEAD"]);
        let user_status = sh(&user_wt, &["status", "--porcelain"]);
        let user_index = fs::read(admin.join("index")).unwrap();

        let info = prepare_in(&g, &base, &repo, "chat-redirect", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
        fs::write(root.join("agent.txt"), "x").unwrap();
        assert!(worktree_dirs(&g, &root).is_none());
        let err = capture_in(&g, &root, &info.head).unwrap_err();
        assert!(err.starts_with(GONE), "{err}");
        assert_eq!(
            sync_in(&g, &base, &repo, "chat-redirect").unwrap().synced,
            0
        );
        assert!(apply_in(&g, &repo, &root, &info.head, &info.head, None).is_err());
        assert_eq!(sh(&user_wt, &["rev-parse", "HEAD"]), user_head);
        assert_eq!(sh(&user_wt, &["status", "--porcelain"]), user_status);
        assert_eq!(fs::read(admin.join("index")).unwrap(), user_index);
        assert!(!admin.join(SKIPPED_FILE).exists());

        // 다음 준비는 망가진 사본을 새로 만든다 — 사용자 worktree 는 그대로
        let again = prepare_in(&g, &base, &repo, "chat-redirect", "claude").unwrap();
        assert_eq!(again.root, info.root);
        assert!(worktree_dirs(&g, &root).is_some());
        assert_eq!(sh(&user_wt, &["rev-parse", "HEAD"]), user_head);
        assert_eq!(
            read(user_wt.join(".git")).trim(),
            format!("gitdir: {}", admin.display())
        );
        cleanup(&g, &base, &["chat-redirect"], &tmp);
    }

    /// git 이 사본을 못 지워 폴더를 직접 지울 때, 등록은 그 사본(앱의 사본 폴더 안을 가리키는 것)만 정리한다 —
    /// 연결이 끊긴 드라이브에 있는 사용자 worktree 처럼 지금 폴더가 안 보이는 다른 등록은 남긴다.
    #[test]
    fn removing_a_copy_leaves_other_registrations_alone() {
        let g = git();
        let (tmp, repo, base) = fixture("scoped-prune");
        let user_wt = tmp.join("user-wt");
        sh(
            &repo,
            &["worktree", "add", "-q", "--detach", &path_string(&user_wt)],
        );
        fs::remove_dir_all(&user_wt).unwrap(); // git 이 보기에 prunable
        let info = prepare_in(&g, &base, &repo, "chat-prune", "claude").unwrap();
        let other = prepare_in(&g, &base, &repo, "chat-prune2", "claude").unwrap();
        let listed = |repo: &Path| {
            let list = sh(repo, &["worktree", "list", "--porcelain"]);
            let count = |prefix: &str| list.lines().filter(|l| l.starts_with(prefix)).count();
            (count("worktree "), count("prunable"))
        };
        assert_eq!(listed(&repo), (4, 1));

        // 잠가 두면 `worktree remove --force` 가 실패해 폴더를 직접 지우는 길로 간다
        sh(&repo, &["worktree", "lock", &info.root]);
        assert_eq!(
            remove_in(Some(&g), &base, &["chat-prune".into()]).unwrap(),
            1
        );
        assert!(!Path::new(&info.root).exists());
        assert_eq!(
            listed(&repo),
            (3, 1),
            "사용자 worktree 와 다른 사본의 등록은 남는다"
        );
        let other_root = PathBuf::from(&other.root);
        assert!(worktree_dirs(&g, &other_root).is_some());
        capture_in(&g, &other_root, &other.head).unwrap();
        cleanup(&g, &base, &["chat-prune", "chat-prune2"], &tmp);
    }

    #[test]
    fn apply_refuses_copies_of_another_repository() {
        let g = git();
        let (tmp, repo, base) = fixture("other-repo");
        let other = tmp.join("other");
        fs::create_dir_all(&other).unwrap();
        sh(&other, &["init", "-q"]);
        let info = prepare_in(&g, &base, &repo, "chat-other", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join("new.txt"), "agent\n").unwrap();
        let change = capture_in(&g, &root, &info.head).unwrap();
        let err = apply_in(&g, &other, &root, &info.head, &change.head, None).unwrap_err();
        assert!(!err.starts_with('['), "{err}");
        assert!(!other.join("new.txt").exists());
        cleanup(&g, &base, &["chat-other"], &tmp);
    }

    #[test]
    fn copies_are_listed_only_for_chats_with_a_non_empty_folder() {
        let tmp = temp("copies");
        let base = tmp.join("worktrees");
        let ids = |list: &[&str]| -> Vec<String> { list.iter().map(|s| s.to_string()).collect() };
        // 사본 폴더가 아예 없으면 빈 목록
        assert!(copies_in(&base, &ids(&["has", "none"])).unwrap().is_empty());

        // 폴더 이름은 prepare 와 같은 키 (앞 12자)
        let long = "0123456789abcdef-rest";
        for id in ["has", long] {
            fs::create_dir_all(base.join(key(id, 12)).join("claude")).unwrap();
        }
        fs::create_dir_all(base.join("empty")).unwrap(); // 빈 폴더는 사본이 없는 것
        fs::write(base.join("file"), "x").unwrap(); // 폴더가 아닌 것도
        // 키로 바꾸면 있는 폴더가 되는 잘못된 id 도 빼고, 사본 폴더 밖은 보지 않는다
        fs::create_dir_all(base.join("___evil").join("x")).unwrap();
        fs::create_dir_all(tmp.join("outside").join("x")).unwrap();
        let bad = [
            "../evil",
            "..",
            "",
            "a/b",
            "../outside",
            r"..\outside",
            "한글",
            &"x".repeat(65),
        ];
        for id in bad {
            assert!(copies_in(&base, &ids(&[id])).unwrap().is_empty(), "{id}");
        }

        assert_eq!(copies_in(&base, &ids(&["has"])).unwrap(), ["has"]);
        assert!(copies_in(&base, &ids(&["none"])).unwrap().is_empty());
        assert!(
            copies_in(&base, &ids(&["empty", "file"]))
                .unwrap()
                .is_empty()
        );
        // 섞인 목록: 넘겨받은 순서대로, 겹치면 한 번
        let mixed = ids(&[long, "none", "../evil", "has", "empty", "has", "file"]);
        assert_eq!(copies_in(&base, &mixed).unwrap(), [long, "has"]);
        assert!(copies_in(&base, &[]).unwrap().is_empty());

        // 한도: 1000개까지
        let many: Vec<String> = (0..COPIES_LIMIT).map(|i| format!("c{i}")).collect();
        assert!(copies_in(&base, &many).is_ok());
        let too_many: Vec<String> = (0..=COPIES_LIMIT).map(|i| format!("c{i}")).collect();
        assert!(copies_in(&base, &too_many).is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    /// prepare 가 만든 사본을 그대로 찾고, 지운 뒤에는 찾지 않는다.
    #[test]
    fn copies_follow_prepare_and_remove() {
        let g = git();
        let (tmp, repo, base) = fixture("copies-git");
        let chat = "0123456789ab-made-by-prepare";
        prepare_in(&g, &base, &repo, chat, "claude").unwrap();
        let asked = [chat.to_string(), "other-chat".to_string()];
        assert_eq!(copies_in(&base, &asked).unwrap(), [chat]);
        remove_in(Some(&g), &base, &[chat.to_string()]).unwrap();
        assert!(copies_in(&base, &asked).unwrap().is_empty());
        let _ = fs::remove_dir_all(&tmp);
    }

    /// 검사만 하고 사본·스냅숏 커밋·자물쇠는 만들지 않는다. 사용자 인덱스도 그대로.
    #[test]
    fn probe_checks_the_folder_without_making_a_copy() {
        let g = git();
        let (tmp, repo, base) = fixture("probe");
        let index = fs::read(repo.join(".git/index")).unwrap();
        let objects = sh(&repo, &["count-objects", "-v"]);
        let worktrees = sh(&repo, &["worktree", "list", "--porcelain"]);
        probe_in(&g, &repo).unwrap();
        probe_in(&g, &repo.join("sub")).unwrap();
        assert!(!base.exists(), "사본 폴더를 만들지 않는다");
        assert_eq!(
            sh(&repo, &["count-objects", "-v"]),
            objects,
            "스냅숏 커밋도 없다"
        );
        assert_eq!(sh(&repo, &["worktree", "list", "--porcelain"]), worktrees);
        assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
        let real_tmp = fs::canonicalize(&tmp).unwrap();
        assert!(hold(&ROOT_LOCKS).keys().all(|k| !k.starts_with(&real_tmp)));

        // 실패는 prepare 와 같은 표식으로
        let plain = tmp.join("plain");
        fs::create_dir_all(&plain).unwrap();
        let inside_some_repo = g
            .cmd(Some(&plain))
            .args(["rev-parse", "--git-dir"])
            .output()
            .unwrap()
            .status
            .success();
        if !inside_some_repo {
            let probed = probe_in(&g, &plain).unwrap_err();
            let prepared = prepare_in(&g, &base, &plain, "c", "a").unwrap_err();
            assert!(probed.starts_with(NOT_GIT), "{probed}");
            assert!(prepared.starts_with(NOT_GIT), "{prepared}");
        }
        let err = probe_in(&g, &tmp.join("missing")).unwrap_err();
        assert!(!err.starts_with('['), "{err}");
        assert!(!base.exists());
        let _ = fs::remove_dir_all(&tmp);
    }

    /// 턴 도중에 앱이 꺼져 기록하지 못한 변경은 지우지 않고, 이어 쓸 때 carried 로 알린다.
    #[test]
    fn reused_copies_report_changes_left_unrecorded() {
        let g = git();
        let (tmp, repo, base) = fixture("carried");
        let first = prepare_in(&g, &base, &repo, "chat-carried", "claude").unwrap();
        assert!(!first.carried);
        let json = serde_json::to_value(&first).unwrap();
        assert!(json.get("carried").is_none() && json.get("skipped").is_none());
        let root = PathBuf::from(&first.root);

        fs::write(root.join("left.txt"), "left\n").unwrap();
        let next = prepare_in(&g, &base, &repo, "chat-carried", "claude").unwrap();
        assert!(next.carried);
        assert_eq!(next.head, first.head);
        assert_eq!(serde_json::to_value(&next).unwrap()["carried"], true);
        assert_eq!(read(root.join("left.txt")), "left\n", "지우지 않는다");
        // 이번 턴의 기록에 함께 들어간다
        let change = capture_in(&g, &root, &next.head).unwrap();
        assert!(change.files.iter().any(|f| f.path == "left.txt"));

        // 기록한 뒤에는 남은 것이 없다. 무시 파일·기록에서 빼는 큰 새 파일은 세지 않는다.
        fs::write(root.join("debug.log"), "ignored\n").unwrap();
        big_file(&root.join("huge.bin"));
        assert!(
            !prepare_in(&g, &base, &repo, "chat-carried", "claude")
                .unwrap()
                .carried
        );
        // 추적하는 파일의 수정·삭제는 남은 변경이다
        fs::remove_file(root.join("sub/s.txt")).unwrap();
        assert!(
            prepare_in(&g, &base, &repo, "chat-carried", "claude")
                .unwrap()
                .carried
        );
        cleanup(&g, &base, &["chat-carried"], &tmp);
    }

    /// 사용자의 diff 설정(머리 없음·기억용 머리·색·textconv·외부 diff)과 상관없이 `a/`·`b/` 머리의 꾸밈 없는 diff.
    #[test]
    fn diff_ignores_the_users_diff_settings() {
        let g = git();
        let (tmp, repo, base) = fixture("diff-config");
        // textconv·외부 diff 는 실패하는 명령이라, 쓰이면 diff 가 깨진다
        for (k, v) in [
            ("diff.noprefix", "true"),
            ("diff.mnemonicPrefix", "true"),
            ("color.ui", "always"),
            ("color.diff", "always"),
            ("diff.external", "false"),
            ("diff.boom.textconv", "false"),
        ] {
            sh(&repo, &["config", k, v]);
        }
        fs::create_dir_all(repo.join(".git/info")).unwrap();
        fs::write(repo.join(".git/info/attributes"), "*.txt diff=boom\n").unwrap();
        let info = prepare_in(&g, &base, &repo, "chat-diffcfg", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join("a.txt"), "one\nTWO\nTHREE\n").unwrap();
        let change = capture_in(&g, &root, &info.head).unwrap();
        let diff = diff_in(&g, &root, &info.head, &change.head).unwrap();
        assert!(
            diff.text.contains("--- a/a.txt\n+++ b/a.txt\n"),
            "{}",
            diff.text
        );
        assert!(diff.text.contains("-three\n+THREE\n"), "{}", diff.text);
        assert!(!diff.text.contains('\u{1b}'), "색 코드가 없다");
        cleanup(&g, &base, &["chat-diffcfg"], &tmp);
    }

    /// 저장소에 심은 훅은 돌지 않는다. git 이 보는 훅 폴더는 앱의 빈 폴더다 (없으면 만든다).
    #[test]
    fn hooks_come_only_from_the_app_folder() {
        let (tmp, repo, base) = fixture("hooks");
        let hook = |dir: &Path, marker: &Path| {
            fs::create_dir_all(dir).unwrap();
            let file = dir.join("post-checkout");
            let target = marker.to_string_lossy().replace('\\', "/");
            fs::write(&file, format!("#!/bin/sh\necho ran > \"{target}\"\n")).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
            }
        };
        let (repo_marker, app_marker) = (tmp.join("repo-hook-ran"), tmp.join("app-hook-ran"));
        hook(&repo.join(".git/hooks"), &repo_marker);
        let app_hooks = tmp.join("app data/no-hooks");
        let g = Git::find(None, &app_hooks).unwrap();
        assert!(app_hooks.is_dir());
        prepare_in(&g, &base, &repo, "chat-hooks", "claude").unwrap();
        assert!(!repo_marker.exists(), "저장소의 post-checkout 훅이 돌았다");
        // 앱 폴더에 둔 훅이 돈다면 git 이 정말 그 폴더를 본다는 뜻이다 (경로가 그대로 넘어간다)
        hook(&app_hooks, &app_marker);
        prepare_in(&g, &base, &repo, "chat-hooks", "codex").unwrap();
        assert!(app_marker.exists(), "git 이 앱의 훅 폴더를 보지 않는다");
        assert!(!repo_marker.exists());
        cleanup(&g, &base, &["chat-hooks"], &tmp);
    }

    /// 적용도 사본별 자물쇠를 잡는다 — 그 사본의 기록·준비가 끝날 때까지 기다린다.
    #[test]
    fn apply_waits_while_the_copy_is_busy() {
        let g = git();
        let (tmp, repo, base) = fixture("apply-lock");
        let info = prepare_in(&g, &base, &repo, "chat-applylock", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join("new.txt"), "agent\n").unwrap();
        let change = capture_in(&g, &root, &info.head).unwrap();

        let lock = root_lock(&root);
        let busy = hold(&lock);
        let (tx, rx) = std::sync::mpsc::channel();
        let job = {
            let (repo, root, base, head) = (
                repo.clone(),
                root.clone(),
                info.head.clone(),
                change.head.clone(),
            );
            std::thread::spawn(move || {
                let _ = tx.send(apply_in(&git(), &repo, &root, &base, &head, None));
            })
        };
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(1500))
                .is_err(),
            "사본을 잡고 있는 동안 적용했다"
        );
        assert!(!repo.join("new.txt").exists());
        drop(busy);
        rx.recv().unwrap().unwrap();
        job.join().unwrap();
        assert_eq!(read(repo.join("new.txt")), "agent\n");
        cleanup(&g, &base, &["chat-applylock"], &tmp);
    }

    /// 오류 글은 화면과 같은 말을 쓴다: 진짜 폴더는 "원래 폴더"/"original folder", 사본은
    /// "에이전트 작업 폴더"/"agent work folder".
    #[test]
    fn messages_use_the_same_words_as_the_screen() {
        let literals: Vec<&str> = [
            include_str!("workspace.rs"),
            include_str!("workspace/links.rs"),
        ]
        .into_iter()
        .map(|source| &source[..source.find("#[cfg(test)]").unwrap_or(source.len())])
        .flat_map(str::lines)
        .filter(|l| !l.trim_start().starts_with("//"))
        .flat_map(|l| l.split('"').skip(1).step_by(2))
        .collect();
        for word in [
            "원래 폴더",
            "에이전트 작업 폴더",
            "original folder",
            "agent work folder",
        ] {
            assert!(literals.iter().any(|l| l.contains(word)), "{word}");
        }
        for word in ["사본", "원본", "working copy", "working copies"] {
            for l in &literals {
                assert!(!l.contains(word), "{word}: {l}");
            }
        }
    }

    /// 원래 폴더의 node_modules(무시 폴더)를 연결한 에이전트 작업 폴더. Windows 는 junction, 그 밖은 symlink 를
    /// 실제로 만든다. (임시 폴더, 저장소, 사본 폴더, 사본 정보)
    fn linked_fixture(name: &str, chat: &str) -> (PathBuf, PathBuf, PathBuf, WorkspaceInfo) {
        let g = git();
        let (tmp, repo, base) = fixture(name);
        fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
        fs::write(repo.join("node_modules/pkg/x.js"), "real\n").unwrap();
        let info = prepare_in(&g, &base, &repo, chat, "claude").unwrap();
        let root = PathBuf::from(&info.root);
        assert!(
            !root.join("node_modules").exists(),
            "무시 폴더는 옮기지 않는다"
        );
        let linked = link_in(&g, &repo, &root, &["node_modules".to_string()])
            .unwrap()
            .linked;
        assert_eq!(linked, ["node_modules"]);
        assert!(is_link(&root.join("node_modules")));
        assert_eq!(read(root.join("node_modules/pkg/x.js")), "real\n");
        (tmp, repo, base, info)
    }

    /// 연결한 사본을 어떤 길로 지워도 원래 폴더의 node_modules 는 그대로다 — 연결만 끊고 그 안으로 들어가지 않는다.
    #[test]
    fn linked_node_modules_survive_copy_removal() {
        let g = git();
        let chat = "chat-linkrm";
        let (tmp, repo, base, info) = linked_fixture("link-remove", chat);
        let real = repo.join("node_modules/pkg/x.js");
        let relink = |agent: &str| {
            let info = prepare_in(&g, &base, &repo, chat, agent).unwrap();
            let root = PathBuf::from(&info.root);
            assert_eq!(
                link_in(&g, &repo, &root, &["node_modules".to_string()])
                    .unwrap()
                    .linked,
                ["node_modules"]
            );
            root
        };

        // 대화 삭제 (git worktree remove)
        assert_eq!(remove_in(Some(&g), &base, &[chat.into()]).unwrap(), 1);
        assert!(!Path::new(&info.root).exists());
        assert_eq!(read(&real), "real\n");

        // git 이 못 지워 폴더를 직접 지우는 길 (잠근 사본)
        let root = relink("claude");
        sh(&repo, &["worktree", "lock", &path_string(&root)]);
        assert_eq!(remove_in(Some(&g), &base, &[chat.into()]).unwrap(), 1);
        assert!(!root.exists());
        assert_eq!(read(&real), "real\n");

        // git 없이 지울 때
        let root = relink("claude");
        assert_eq!(remove_in(None, &base, &[chat.into()]).unwrap(), 1);
        assert!(!root.exists());
        assert_eq!(read(&real), "real\n");
        sh(&repo, &["worktree", "prune"]);

        // 망가진 사본을 준비가 지우고 새로 만들 때
        let root = relink("claude");
        fs::write(root.join(".git"), "gitdir: nowhere\n").unwrap();
        prepare_in(&g, &base, &repo, chat, "claude").unwrap();
        assert!(!is_link(&root.join("node_modules")));
        assert_eq!(read(&real), "real\n");

        // 대화 폴더에 남은, 사본이 아닌 폴더 안의 연결도
        let stray = base.join(key(chat, 12)).join("stray");
        fs::create_dir_all(&stray).unwrap();
        make_link(&repo.join("node_modules"), &stray.join("node_modules")).unwrap();
        remove_in(Some(&g), &base, &[chat.into()]).unwrap();
        assert!(!stray.exists());
        assert_eq!(read(&real), "real\n");
        assert_eq!(
            read(repo.join("node_modules/pkg/x.js")),
            "real\n",
            "원래 폴더의 node_modules 는 그대로"
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    /// 맞추기 뒤에도 연결은 남고 원래 내용도 그대로다. 연결은 남은 변경도 아니다.
    #[test]
    fn linked_node_modules_survive_sync() {
        let g = git();
        let chat = "chat-linksync";
        let (tmp, repo, base, info) = linked_fixture("link-sync", chat);
        let root = PathBuf::from(&info.root);
        fs::write(root.join("a.txt"), "agent edit\n").unwrap();
        fs::write(root.join("agent-new.txt"), "x").unwrap();

        assert_eq!(sync_in(&g, &base, &repo, chat).unwrap().synced, 1);
        assert_eq!(read(root.join("a.txt")), "one\nTWO\nthree\n");
        assert!(!root.join("agent-new.txt").exists());
        assert!(is_link(&root.join("node_modules")), "연결은 남는다");
        assert_eq!(read(root.join("node_modules/pkg/x.js")), "real\n");
        assert_eq!(read(repo.join("node_modules/pkg/x.js")), "real\n");
        assert!(
            !prepare_in(&g, &base, &repo, chat, "claude")
                .unwrap()
                .carried
        );
        // 연결이 없어진 원래 폴더면 맞춘 뒤 다시 만들지 않는다
        fs::rename(repo.join("node_modules"), repo.join("moved_modules")).unwrap();
        assert_eq!(sync_in(&g, &base, &repo, chat).unwrap().synced, 1);
        assert!(!root.join("node_modules").exists());
        assert_eq!(read(repo.join("moved_modules/pkg/x.js")), "real\n");
        cleanup(&g, &base, &[chat], &tmp);
    }

    /// 연결은 원래 폴더에 있고, git 이 무시하고, 사본에 없는 저장소 안 상대 경로만 — 나머지는 건너뛰거나 거절한다.
    #[test]
    fn link_only_ignored_existing_relative_dirs() {
        let g = git();
        let (tmp, repo, base) = fixture("link-rules");
        for dir in [
            "node_modules/pkg",
            "sub/node_modules/dep",
            "not-ignored",
            "logs",
        ] {
            fs::create_dir_all(repo.join(dir)).unwrap();
        }
        fs::write(repo.join("node_modules/pkg/x.js"), "real\n").unwrap();
        fs::write(repo.join("sub/node_modules/dep/y.js"), "dep\n").unwrap();
        fs::write(repo.join("logs/run.log"), "only ignored files inside\n").unwrap();
        let info = prepare_in(&g, &base, &repo, "chat-linkrules", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        let link = |dirs: &[&str]| {
            let dirs: Vec<String> = dirs.iter().map(|d| d.to_string()).collect();
            link_in(&g, &repo, &root, &dirs)
        };

        // 무시하지 않는 폴더(빈 폴더·무시 파일만 든 폴더)와 없는 폴더는 말없이 건너뛴다
        let first = link(&["not-ignored", "logs", "missing", "node_modules"]).unwrap();
        assert_eq!(first.linked, ["node_modules"]);
        assert!(first.skipped.is_empty(), "{:?}", first.skipped);
        for skipped in ["not-ignored", "logs", "missing"] {
            assert!(!root.join(skipped).exists(), "{skipped}");
        }
        // 이미 연결돼 있으면 그대로 알린다 (구분자는 / 로)
        let nested = if cfg!(windows) {
            r"sub\node_modules"
        } else {
            "sub/node_modules"
        };
        assert_eq!(
            link(&["node_modules", nested]).unwrap().linked,
            ["node_modules", "sub/node_modules"]
        );
        // 연결 너머(원래 폴더 안)에 폴더를 만들지 않는다
        assert!(link(&["node_modules/pkg"]).unwrap().linked.is_empty());

        // 사본에 진짜 폴더가 있으면(에이전트가 따로 설치) 건드리지 않는다
        let (tmp2, repo2, base2) = fixture("link-real");
        fs::create_dir_all(repo2.join("node_modules/pkg")).unwrap();
        let own = prepare_in(&g, &base2, &repo2, "chat-linkreal", "claude").unwrap();
        let own_root = PathBuf::from(&own.root);
        fs::create_dir_all(own_root.join("node_modules/own")).unwrap();
        fs::write(own_root.join("node_modules/own/z.js"), "own\n").unwrap();
        assert!(
            link_in(&g, &repo2, &own_root, &["node_modules".to_string()])
                .unwrap()
                .linked
                .is_empty()
        );
        assert!(!is_link(&own_root.join("node_modules")));
        assert_eq!(read(own_root.join("node_modules/own/z.js")), "own\n");
        cleanup(&g, &base2, &["chat-linkreal"], &tmp2);

        // 상대 경로가 아니거나 저장소 밖·저장소 맨 위 자체·git 폴더를 가리키면 그 항목만 건너뛰고 까닭을 알린다 —
        // 함께 넘긴 올바른 경로는 그대로 연결한다 (테스트 직전의 연결이 항목 하나 때문에 통째로 빠지지 않게)
        let absolute = path_string(&repo.join("node_modules"));
        for bad in [
            "../node_modules",
            "..",
            "sub/..",
            "sub/../../node_modules",
            "./node_modules",
            "sub/./node_modules",
            "...",
            "/node_modules",
            r"\node_modules",
            "C:/node_modules",
            "C:node_modules",
            r"\\server\share",
            "node_modules:stream",
            ".git",
            "sub/.GIT",
            "",
            "/",
            absolute.as_str(),
        ] {
            let r = link(&[bad, "logs", "node_modules"]).unwrap();
            assert_eq!(r.linked, ["node_modules"], "{bad}");
            assert_eq!(r.skipped.len(), 1, "{bad}: {:?}", r.skipped);
            assert!(!r.skipped[0].starts_with('['), "{bad}: {:?}", r.skipped);
        }
        assert!(!root.join("logs").exists());
        // 저장소 안에 머무는 `..` 은 받는다 — 같은 폴더면 한 번
        assert_eq!(
            link(&["sub/../node_modules", "node_modules"])
                .unwrap()
                .linked,
            ["sub/../node_modules"]
        );
        // 앱이 만든 사본이 아닌 폴더(원래 폴더)에는 연결하지 않는다
        let err = link_in(&g, &repo, &repo, &["node_modules".to_string()]).unwrap_err();
        assert!(err.starts_with(GONE), "{err}");
        cleanup(&g, &base, &["chat-linkrules"], &tmp);
    }

    /// 연결이 있는 사본을 기록(capture)해도 연결이나 그 안의 파일이 변경으로 잡히지 않는다 — 에이전트가 연결 너머에
    /// 설치해도 (무시 경로라 ls-files 에 안 잡히고, 연결은 기록에서 뺀다).
    #[test]
    fn capture_does_not_walk_into_links() {
        let g = git();
        let chat = "chat-linkcap";
        let (tmp, repo, base, info) = linked_fixture("link-capture", chat);
        let root = PathBuf::from(&info.root);
        fs::write(root.join("node_modules/pkg/installed.js"), "installed\n").unwrap();
        fs::write(root.join("a.txt"), "agent\n").unwrap();

        let change = capture_in(&g, &root, &info.head).unwrap();
        let paths: Vec<&str> = change.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["a.txt"]);
        let tree = sh(&root, &["ls-tree", "-r", "--name-only", &change.head]);
        assert!(
            tree.lines().all(|l| !l.starts_with("node_modules")),
            "{tree}"
        );
        assert!(
            !prepare_in(&g, &base, &repo, chat, "claude")
                .unwrap()
                .carried,
            "연결은 남은 변경이 아니다"
        );
        // 고르지 않고 통째로 적용해도 원래 폴더의 node_modules 는 그대로
        apply_in(&g, &repo, &root, &info.head, &change.head, None).unwrap();
        assert_eq!(read(repo.join("a.txt")), "agent\n");
        assert_eq!(read(repo.join("node_modules/pkg/x.js")), "real\n");
        cleanup(&g, &base, &[chat], &tmp);
    }

    /// 에이전트가 사본에서 직접 연결을 담거나(`git add -f node_modules`) 커밋해도 연결과 그 너머의 파일은 턴의 변경에
    /// 들어가지 않는다 — Windows 에서는 junction 너머의 파일이, Unix 에서는 symlink 자체가 인덱스에 담긴다. 통째로
    /// 적용해도 원래 폴더의 node_modules 는 그대로다. 테스트 뒤의 정리(`settle_in`)도 같다.
    #[test]
    fn links_the_agent_staged_never_enter_a_turn() {
        let g = git();
        let chat = "chat-linkstaged";
        let (tmp, repo, base, info) = linked_fixture("link-staged", chat);
        let root = PathBuf::from(&info.root);
        let no_links = |head: &str| {
            let tree = sh(&root, &["ls-tree", "-r", "--name-only", head]);
            assert!(
                tree.lines().all(|l| !l.starts_with("node_modules")),
                "{tree}"
            );
        };
        // 담기만 한 경우
        fs::write(root.join("a.txt"), "agent\n").unwrap();
        sh(&root, &["add", "-f", "node_modules", "a.txt"]);
        let staged = sh(&root, &["ls-files", "--", "node_modules"]);
        assert!(!staged.trim().is_empty(), "에이전트가 연결을 담았다");
        let first = capture_in(&g, &root, &info.head).unwrap();
        let paths: Vec<&str> = first.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["a.txt"]);
        no_links(&first.head);
        // 커밋까지 한 경우 — 그 커밋에는 들어가도 턴 전체(base..head)에는 남지 않는다
        fs::write(root.join("b.txt"), "b\n").unwrap();
        sh(&root, &["add", "-f", "node_modules", "b.txt"]);
        sh(&root, &["commit", "-q", "-m", "agent"]);
        let second = capture_in(&g, &root, &first.head).unwrap();
        let paths: Vec<&str> = second.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["b.txt"]);
        no_links(&second.head);
        // 테스트 뒤의 정리도 담긴 연결을 빼고 남긴다
        sh(&root, &["add", "-f", "node_modules"]);
        fs::write(root.join("report.txt"), "report\n").unwrap();
        let settled = settle_in(&g, &root).unwrap().expect("테스트가 남긴 파일");
        no_links(&settled);
        // 통째로 적용해도 원래 폴더의 node_modules 는 그대로
        apply_in(&g, &repo, &root, &info.head, &first.head, None).unwrap();
        apply_in(&g, &repo, &root, &first.head, &second.head, None).unwrap();
        assert_eq!(read(repo.join("a.txt")), "agent\n");
        assert_eq!(read(repo.join("b.txt")), "b\n");
        assert_eq!(read(repo.join("node_modules/pkg/x.js")), "real\n");
        cleanup(&g, &base, &[chat], &tmp);
    }

    /// 에이전트가 연결 너머를 담아 커밋했는데 그 턴을 기록하지 못한 채(턴 도중 앱이 꺼짐 등) 다음 턴이 시작되면, 그
    /// 커밋이 다음 턴의 base 가 된다 — base 트리에 연결 경로의 항목이 있다. 그래도 그 턴의 기록에는 연결 경로의
    /// 추가·삭제가 없고, 통째로 적용해도 원래 폴더의 node_modules 는 그대로다. 연결 경로를 인덱스에서 빼는 기록이었다면
    /// 이 턴에 '삭제'가 생겨, 적용할 때 원래 폴더의 그 파일이 지워진다. 테스트 뒤의 정리도 그 항목을 그대로 둔다.
    #[test]
    fn an_unrecorded_commit_through_a_link_never_deletes_the_original() {
        let g = git();
        let chat = "chat-linkbase";
        let (tmp, repo, base, info) = linked_fixture("link-base", chat);
        let root = PathBuf::from(&info.root);
        let link_entries = |rev: &str| sh(&root, &["ls-tree", "-r", rev, "--", "node_modules"]);
        // 에이전트가 연결 너머를 담아 커밋했고, 앱은 이 턴을 기록하지 못했다
        fs::write(root.join("a.txt"), "agent\n").unwrap();
        sh(&root, &["add", "-f", "node_modules", "a.txt"]);
        sh(&root, &["commit", "-q", "-m", "agent"]);
        // 기록 없이 다음 준비 — 다시 쓰는 사본의 HEAD(에이전트의 커밋)가 이 턴의 base 다
        let next = prepare_in(&g, &base, &repo, chat, "claude").unwrap();
        assert_eq!(next.root, info.root);
        assert_eq!(next.head, sh(&root, &["rev-parse", "HEAD"]).trim());
        // (Windows 는 junction 너머의 파일, Unix 는 symlink 자체)
        let in_base = link_entries(&next.head);
        assert!(
            !in_base.trim().is_empty(),
            "base 에 연결 경로의 항목이 있다"
        );
        // 이 턴의 기록: 바뀐 파일에 node_modules 가 없다
        fs::write(root.join("b.txt"), "b\n").unwrap();
        let turn = capture_in(&g, &root, &next.head).unwrap();
        let paths: Vec<&str> = turn.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["b.txt"]);
        assert_eq!(link_entries(&turn.head), in_base);
        // 통째로 적용해도 원래 폴더의 node_modules 는 그대로
        apply_in(&g, &repo, &root, &next.head, &turn.head, None).unwrap();
        assert_eq!(read(repo.join("b.txt")), "b\n");
        assert_eq!(read(repo.join("node_modules/pkg/x.js")), "real\n");
        // 작업 트리(연결)는 그대로다 — 기록은 인덱스만 바꾼다
        assert!(is_link(&root.join("node_modules")));
        assert_eq!(read(root.join("node_modules/pkg/x.js")), "real\n");
        // 테스트 뒤의 정리도 연결 경로의 항목을 그대로 둔다 (HEAD 기준)
        fs::write(root.join("report.txt"), "report\n").unwrap();
        let settled = settle_in(&g, &root).unwrap().expect("테스트가 남긴 파일");
        assert_eq!(link_entries(&settled), in_base);
        let after = sh(&root, &["diff", "--name-status", &turn.head, &settled]);
        assert_eq!(after.trim(), "A\treport.txt");
        assert_eq!(read(repo.join("node_modules/pkg/x.js")), "real\n");
        cleanup(&g, &base, &[chat], &tmp);
    }

    /// 테스트가 사본에 남긴 파일은 테스트 뒤의 정리(`settle_in`)가 어느 턴에도 속하지 않는 커밋으로 남긴다 — 다음 준비는
    /// '기록하지 못한 변경'으로 알리지 않고, 다음 턴의 기준(base)이 그 위에 서서 그 턴의 변경에 섞이지 않는다. 앞 턴의
    /// base..head(바뀐 파일·diff·적용)는 그대로다. 정리하지 않으면 다음 턴에 섞인다 (대조).
    #[test]
    fn test_leftovers_stay_out_of_the_next_turn() {
        let g = git();
        let chat = "chat-settle";
        let (tmp, repo, base) = fixture("settle");
        let info = prepare_in(&g, &base, &repo, chat, "claude").unwrap();
        let root = PathBuf::from(&info.root);
        fs::write(root.join("a.txt"), "agent\n").unwrap();
        let turn1 = capture_in(&g, &root, &info.head).unwrap();
        let files1 = turn1.files.clone();
        let diff1 = diff_in(&g, &root, &info.head, &turn1.head).unwrap().text;

        // 테스트가 남긴 것: 새 파일, 무시하지 않는 캐시, 무시 파일(그대로 무시)
        assert!(
            settle_in(&g, &root).unwrap().is_none(),
            "남은 것이 없으면 커밋하지 않는다"
        );
        fs::write(root.join("report.txt"), "report\n").unwrap();
        fs::create_dir_all(root.join("cache")).unwrap();
        fs::write(root.join("cache/c.bin"), "c").unwrap();
        fs::write(root.join("run.log"), "ignored\n").unwrap();
        let settled = settle_in(&g, &root).unwrap().expect("테스트가 남긴 파일");
        assert_eq!(head_commit(&g, &root).as_deref(), Some(settled.as_str()));
        assert!(
            settle_in(&g, &root).unwrap().is_none(),
            "두 번 기록하지 않는다"
        );

        // 다음 턴: 기록하지 못한 변경이 아니고, 기준이 정리한 커밋이며, 테스트가 남긴 파일은 변경에 없다
        let next = prepare_in(&g, &base, &repo, chat, "claude").unwrap();
        assert!(!next.carried);
        assert_eq!(next.head, settled);
        fs::write(root.join("b.txt"), "b\n").unwrap();
        let turn2 = capture_in(&g, &root, &next.head).unwrap();
        let paths: Vec<&str> = turn2.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["b.txt"]);

        // 앞 턴은 그대로
        assert_eq!(
            changed_files(&g, &root, &info.head, &turn1.head).unwrap(),
            files1
        );
        assert_eq!(
            diff_in(&g, &root, &info.head, &turn1.head).unwrap().text,
            diff1
        );
        apply_in(&g, &repo, &root, &info.head, &turn1.head, None).unwrap();
        apply_in(&g, &repo, &root, &next.head, &turn2.head, None).unwrap();
        assert_eq!(read(repo.join("a.txt")), "agent\n");
        assert_eq!(read(repo.join("b.txt")), "b\n");
        for left in ["report.txt", "cache"] {
            assert!(!repo.join(left).exists(), "{left}");
        }

        // 대조: 정리하지 않으면 다음 준비가 기록하지 못한 변경으로 알리고 다음 턴에 섞인다
        fs::write(root.join("report2.txt"), "again\n").unwrap();
        let unsettled = prepare_in(&g, &base, &repo, chat, "claude").unwrap();
        assert!(unsettled.carried);
        let turn3 = capture_in(&g, &root, &unsettled.head).unwrap();
        assert!(turn3.files.iter().any(|f| f.path == "report2.txt"));
        cleanup(&g, &base, &[chat], &tmp);
    }

    /// Windows 에서 다른 프로그램이 사본 안 파일을 열고 있어 지울 수 없으면, 알기 어려운 git 오류 대신 그렇다고 알린다.
    #[cfg(windows)]
    #[test]
    fn prepare_reports_a_copy_it_cannot_delete() {
        use std::os::windows::fs::OpenOptionsExt;
        let g = git();
        let (tmp, repo, base) = fixture("locked-copy");
        let info = prepare_in(&g, &base, &repo, "chat-locked", "claude").unwrap();
        // 망가진 사본은 지우고 새로 만들어야 한다
        fs::remove_file(Path::new(&info.root).join(".git")).unwrap();
        // 아무 공유도 허용하지 않고 연다 — 지우기·이름 바꾸기가 모두 막힌다.
        let hold = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(Path::new(&info.root).join("a.txt"))
            .unwrap();
        let err = prepare_in(&g, &base, &repo, "chat-locked", "claude").unwrap_err();
        assert!(!err.contains("already exists"), "{err}");
        assert!(err.contains(&info.root), "{err}");
        drop(hold);
        let again = prepare_in(&g, &base, &repo, "chat-locked", "claude").unwrap();
        assert_eq!(again.root, info.root);
        assert_eq!(
            read(Path::new(&again.root).join("untracked.txt")),
            "untracked\n"
        );
        let _ = remove_in(Some(&g), &base, &["chat-locked".into()]);
        let _ = fs::remove_dir_all(&tmp);
    }

    /// 안에 따로 만든 저장소(커밋이 있든 없든)는 빈 폴더로 적용되지 않게 빼고 알린다. 나머지 변경은 그대로 적용된다.
    #[test]
    fn repositories_made_inside_the_copy_are_left_out_and_reported() {
        let g = git();
        let (tmp, repo, base) = fixture("nested-repo");
        let info = prepare_in(&g, &base, &repo, "chat-nested", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        for name in ["empty", "vendor"] {
            fs::create_dir_all(root.join(name)).unwrap();
            sh(&root.join(name), &["init", "-q"]);
            fs::write(root.join(name).join("f.txt"), "f\n").unwrap();
        }
        sh(&root.join("vendor"), &["add", "-A"]);
        sh(&root.join("vendor"), &["commit", "-q", "-m", "v"]);
        fs::write(root.join("new.txt"), "new\n").unwrap();
        let turn = capture_in(&g, &root, &info.head).unwrap();
        let files: Vec<_> = turn.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(files, ["new.txt"]);
        assert_eq!(turn.skipped, ["empty/", "vendor/"]);
        apply_in(&g, &repo, &root, &info.head, &turn.head, None).unwrap();
        assert_eq!(read(repo.join("new.txt")), "new\n");
        assert!(!repo.join("vendor").exists());
        // 남아 있어도 다음 턴을 '기록하지 못한 변경'으로 알리지 않고, 다시 알리지도 않는다
        let next = prepare_in(&g, &base, &repo, "chat-nested", "claude").unwrap();
        assert!(!next.carried);
        // 에이전트가 직접 커밋해 넣은 것은 적용을 거절하고, 빼고 고르면 적용된다
        fs::write(root.join("two.txt"), "2\n").unwrap();
        sh(&root, &["add", "two.txt", "vendor"]);
        sh(&root, &["commit", "-q", "-m", "agent"]);
        let turn = capture_in(&g, &root, &next.head).unwrap();
        assert!(apply_in(&g, &repo, &root, &next.head, &turn.head, None).is_err());
        assert!(!repo.join("two.txt").exists() && !repo.join("vendor").exists());
        let two = ["two.txt".to_string()];
        apply_in(&g, &repo, &root, &next.head, &turn.head, Some(&two)).unwrap();
        assert_eq!(read(repo.join("two.txt")), "2\n");
        // 원래 폴더의 서브모듈은 사본에서 비어 있다고 알린다
        let vendor = repo.join("vendor");
        fs::create_dir_all(&vendor).unwrap();
        sh(&vendor, &["init", "-q"]);
        fs::write(vendor.join("f.txt"), "f\n").unwrap();
        sh(&vendor, &["add", "-A"]);
        sh(&vendor, &["commit", "-q", "-m", "v"]);
        sh(&repo, &["add", "vendor"]);
        let other = prepare_in(&g, &base, &repo, "chat-nested", "codex").unwrap();
        assert_eq!(other.skipped, ["vendor/"]);
        cleanup(&g, &base, &["chat-nested"], &tmp);
    }

    /// 읽을 수 없는 파일은 빼고 담되, 뺐다고 알린다. 중지된 git 이 남긴 `index.lock` 은 기록을 막지 않는다.
    #[cfg(unix)]
    #[test]
    fn unreadable_files_are_reported_and_stale_locks_cleared() {
        use std::os::unix::fs::PermissionsExt;
        let g = git();
        let (tmp, repo, base) = fixture("unreadable");
        let info = prepare_in(&g, &base, &repo, "chat-unread", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        let (git_dir, _) = worktree_dirs(&g, &root).unwrap();
        fs::write(git_dir.join("index.lock"), "").unwrap();
        let secret = root.join("secret.txt");
        fs::write(&secret, "x").unwrap();
        fs::write(root.join("ok.txt"), "ok\n").unwrap();
        fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).unwrap();
        let readable = fs::read(&secret).is_ok(); // root 로 돌면 권한이 막지 않는다
        let turn = capture_in(&g, &root, &info.head).unwrap();
        assert!(turn.files.iter().any(|f| f.path == "ok.txt"));
        if !readable {
            assert_eq!(turn.skipped, ["secret.txt"]);
        }
        fs::set_permissions(&secret, fs::Permissions::from_mode(0o644)).unwrap();
        cleanup(&g, &base, &["chat-unread"], &tmp);
    }

    /// 대화 도중 프로젝트 폴더를 다른 저장소로 바꿔도 앞 사본(아직 적용하지 않은 변경)을 지우지 않는다. 돌아오면 이어 쓴다.
    #[test]
    fn switching_repositories_keeps_the_previous_copy() {
        let g = git();
        let (tmp, repo, base) = fixture("switch-repo");
        let other = tmp.join("other");
        fs::create_dir_all(&other).unwrap();
        sh(&other, &["init", "-q"]);
        fs::write(other.join("o.txt"), "o").unwrap();
        let first = prepare_in(&g, &base, &repo, "chat-switch", "claude").unwrap();
        let root = PathBuf::from(&first.root);
        fs::write(root.join("work.txt"), "work\n").unwrap();
        let turn = capture_in(&g, &root, &first.head).unwrap();
        let second = prepare_in(&g, &base, &other, "chat-switch", "claude").unwrap();
        assert_ne!(second.root, first.root);
        assert_eq!(read(Path::new(&second.root).join("o.txt")), "o");
        assert_eq!(
            prepare_in(&g, &base, &other, "chat-switch", "claude")
                .unwrap()
                .root,
            second.root
        );
        let back = prepare_in(&g, &base, &repo, "chat-switch", "claude").unwrap();
        assert_eq!((&back.root, &back.head), (&first.root, &turn.head));
        apply_in(&g, &repo, &root, &first.head, &turn.head, None).unwrap();
        assert_eq!(read(repo.join("work.txt")), "work\n");
        cleanup(&g, &base, &["chat-switch"], &tmp);
        assert!(!Path::new(&second.root).exists());
    }

    /// LFS 처럼 저장소에는 포인터만 담고 꺼낼 때 내용을 채우는 필터: 적용은 원래 폴더에 실제 내용을 쓴다.
    #[cfg(unix)]
    #[test]
    fn apply_writes_real_lfs_content_to_the_original_folder() {
        let g = git();
        let (tmp, repo, base) = fixture("lfs");
        sh(
            &repo,
            &["config", "filter.fake.clean", "sed s/^real:/ptr:/"],
        );
        sh(
            &repo,
            &[
                "config",
                "filter.fake.smudge",
                r#"if [ "$GIT_LFS_SKIP_SMUDGE" = 1 ]; then cat; else sed s/^ptr:/real:/; fi"#,
            ],
        );
        fs::write(repo.join(".gitattributes"), "*.bin filter=fake\n").unwrap();
        fs::write(repo.join("x.bin"), "real:1\n").unwrap();
        let info = prepare_in(&g, &base, &repo, "chat-lfs", "claude").unwrap();
        let root = PathBuf::from(&info.root);
        assert_eq!(read(root.join("x.bin")), "ptr:1\n");
        fs::rename(root.join("x.bin"), root.join("y.bin")).unwrap();
        let turn = capture_in(&g, &root, &info.head).unwrap();
        apply_in(&g, &repo, &root, &info.head, &turn.head, None).unwrap();
        assert_eq!(read(repo.join("y.bin")), "real:1\n");
        // 되돌릴 때도 포인터가 아니라 실제 내용이 돌아온다
        unapply_in(&g, &repo, &root, &info.head, &turn.head, None).unwrap();
        assert_eq!(read(repo.join("x.bin")), "real:1\n");
        assert!(!repo.join("y.bin").exists());
        cleanup(&g, &base, &["chat-lfs"], &tmp);
    }

    /// 원래 폴더가 저장소의 하위 폴더면 연결·테스트 자리도 사본의 같은 하위 폴더다. 연결할 폴더는 원래 폴더 기준이고,
    /// 기록은 사본 맨 위 기준이다. 준비(`prepare_linked`)는 올바르지 않은 경로·없는 폴더를 빼고 성공한다.
    #[test]
    fn links_and_tests_use_the_original_folders_place() {
        let g = git();
        let chat = "chat-linksub";
        let (tmp, repo, base) = fixture("link-sub");
        for dir in ["node_modules/top", "sub/node_modules/dep"] {
            fs::create_dir_all(repo.join(dir)).unwrap();
        }
        fs::write(repo.join("sub/node_modules/dep/y.js"), "dep\n").unwrap();
        let source = repo.join("sub");
        // 저장소 밖으로 나가는 경로·올바르지 않은 경로·없는 폴더는 준비를 막지 않고 빠진다
        let dirs: Vec<String> = ["node_modules", "../../node_modules", "C:/x", "missing"]
            .map(String::from)
            .to_vec();
        let info = prepare_linked(&g, &base, &source, chat, "claude", &dirs).unwrap();
        let root = PathBuf::from(&info.root);
        let dir = PathBuf::from(&info.dir);
        assert_eq!(dir, root.join("sub"));
        assert!(is_link(&dir.join("node_modules")));
        assert_eq!(read(dir.join("node_modules/dep/y.js")), "dep\n");
        assert!(
            !root.join("node_modules").exists(),
            "저장소 맨 위의 node_modules 가 아니다"
        );
        assert!(!dir.join("missing").exists());
        let (git_dir, _) = worktree_dirs(&g, &root).unwrap();
        assert_eq!(read_list(&git_dir, LINKS_FILE), ["sub/node_modules"]);
        // workspace_link 도 원래 폴더 기준으로 받고 돌려준다 (이미 연결돼 있으면 그대로)
        assert_eq!(
            link_in(&g, &source, &root, &["node_modules".to_string()])
                .unwrap()
                .linked,
            ["node_modules"]
        );
        assert_eq!(read_list(&git_dir, LINKS_FILE), ["sub/node_modules"]);

        // 테스트는 사본 안의 원래 폴더 자리에서 돈다
        assert_eq!(source_dir_in(&g, &source, &root).unwrap(), dir);
        assert_eq!(source_dir_in(&g, &repo, &root).unwrap(), root);

        // 맞춘 뒤에도 같은 자리에 다시 연결하고, 연결은 기록(capture)에 들어가지 않는다
        fs::write(dir.join("s.txt"), "agent\n").unwrap();
        assert_eq!(sync_in(&g, &base, &source, chat).unwrap().synced, 1);
        assert_eq!(read(dir.join("s.txt")), "in sub\n");
        assert!(is_link(&dir.join("node_modules")));
        let change = capture_in(&g, &root, &info.head).unwrap();
        assert!(change.files.is_empty(), "{:?}", change.files);
        assert_eq!(read(repo.join("sub/node_modules/dep/y.js")), "dep\n");

        // 다른 저장소의 원래 폴더거나, 사본에 그 자리가 없으면 테스트 자리를 정하지 않는다
        let other = tmp.join("other");
        fs::create_dir_all(&other).unwrap();
        sh(&other, &["init", "-q"]);
        let err = source_dir_in(&g, &other, &root).unwrap_err();
        assert!(!err.starts_with('['), "{err}");
        remove_tree(&dir).unwrap();
        let err = source_dir_in(&g, &source, &root).unwrap_err();
        assert!(err.contains(&path_string(&dir)), "{err}");
        assert_eq!(read(repo.join("sub/node_modules/dep/y.js")), "dep\n");
        cleanup(&g, &base, &[chat], &tmp);
    }

    /// npm·yarn workspaces 처럼 의존성을 저장소 맨 위 node_modules 로 끌어올린 모노레포: 원래 폴더가 하위 패키지
    /// (`packages/app`)면 `../../node_modules` 로 맨 위의 것을 사본의 맨 위에 잇는다 (Node 가 위로 올라가며 찾는
    /// 자리). 저장소 밖·맨 위 자체·원래 폴더 자신이나 그 위를 가리키는 항목은 건너뛰고 까닭을 알린다.
    #[test]
    fn hoisted_node_modules_link_from_a_package_folder() {
        let g = git();
        let chat = "chat-linkhoist";
        let (tmp, repo, base) = fixture("link-hoist");
        fs::create_dir_all(repo.join("node_modules/react")).unwrap();
        fs::write(repo.join("node_modules/react/index.js"), "react\n").unwrap();
        fs::create_dir_all(repo.join("packages/app")).unwrap();
        fs::write(repo.join("packages/app/app.js"), "app\n").unwrap();
        let source = repo.join("packages/app");
        let dirs = ["node_modules", "../../node_modules"].map(String::from);
        let info = prepare_linked(&g, &base, &source, chat, "claude", &dirs).unwrap();
        let root = PathBuf::from(&info.root);
        assert_eq!(PathBuf::from(&info.dir), root.join("packages/app"));
        assert!(is_link(&root.join("node_modules")));
        assert_eq!(read(root.join("node_modules/react/index.js")), "react\n");
        assert!(!root.join("packages/app/node_modules").exists());
        let (git_dir, _) = worktree_dirs(&g, &root).unwrap();
        assert_eq!(read_list(&git_dir, LINKS_FILE), ["node_modules"]);

        // workspace_link 도 같다 — 원래 폴더 기준 꼴로 돌려주고, 구분자가 달라도 같은 경로
        let up = ["../../node_modules", r"..\..\node_modules"].map(String::from);
        assert_eq!(
            link_in(&g, &source, &root, &up).unwrap().linked,
            ["../../node_modules"]
        );
        // 저장소 밖(`../../../x`)·맨 위 자체(`../..`)·원래 폴더 자신(`../app`)이나 그 위(`..` → packages)는 그 항목만
        // 건너뛰고 까닭을 알린다 — 함께 넘긴 올바른 경로는 연결한다. 원래 폴더 안으로 다시 내려가는 `..` 은 받는다.
        fs::create_dir_all(repo.join("packages/app/node_modules/dep")).unwrap();
        for bad in [
            "../../../x",
            "../../..",
            "../..",
            "../../../repo/node_modules",
            "..",
            "../app",
            "../../packages",
            "../app/..",
            "x/../..",
        ] {
            let r = link_in(
                &g,
                &source,
                &root,
                &[bad.to_string(), "node_modules".to_string()],
            )
            .unwrap();
            assert_eq!(r.linked, ["node_modules"], "{bad}");
            assert_eq!(r.skipped.len(), 1, "{bad}: {:?}", r.skipped);
            assert!(!r.skipped[0].starts_with('['), "{bad}: {:?}", r.skipped);
            assert!(
                r.skipped[0].ends_with(&format!(": {bad}")),
                "{bad}: {:?}",
                r.skipped
            );
        }
        assert_ne!(
            super::links::in_repo("packages/app/", "..").unwrap_err(),
            super::links::in_repo("packages/app/", "../../..").unwrap_err(),
            "원래 폴더의 위를 가리킨 것과 저장소 밖은 까닭이 다르다"
        );
        // 대소문자만 다른 이름: 가리지 않는 Windows·macOS 에서는 원래 폴더 자신(ASCII 밖의 글자도), Linux 에서는 다른 폴더
        let case_only = [
            ("packages/app/", "../APP", "packages/APP"),
            ("pkgs/ä/", "../Ä", "pkgs/Ä"),
        ];
        for (prefix, rel, other) in case_only {
            let r = super::links::in_repo(prefix, rel);
            if cfg!(any(windows, target_os = "macos")) {
                assert!(r.is_err(), "{prefix}{rel}: {r:?}");
            } else {
                assert_eq!(r.as_deref(), Ok(other), "{prefix}{rel}");
            }
        }
        assert_eq!(
            super::links::in_repo("packages/app/", "../app/node_modules").unwrap(),
            "packages/app/node_modules"
        );
        assert_eq!(
            super::links::in_repo("packages/app/", "../../node_modules").unwrap(),
            "node_modules"
        );
        assert!(is_link(&root.join("packages/app/node_modules")));
        assert_eq!(
            read_list(&git_dir, LINKS_FILE),
            ["node_modules", "packages/app/node_modules"]
        );

        // 테스트는 패키지 폴더에서 돌고, 맞춘 뒤에도 맨 위에 다시 연결하며, 지워도 원래 것은 그대로
        assert_eq!(
            source_dir_in(&g, &source, &root).unwrap(),
            root.join("packages/app")
        );
        assert_eq!(sync_in(&g, &base, &source, chat).unwrap().synced, 1);
        assert!(is_link(&root.join("node_modules")));
        remove_in(Some(&g), &base, &[chat.to_string()]).unwrap();
        assert!(!root.exists());
        assert_eq!(read(repo.join("node_modules/react/index.js")), "react\n");
        let _ = fs::remove_dir_all(&tmp);
    }

    /// 대소문자만 다른 경로 등 같은 폴더는 한 번만 연결·기록한다. 예전 기록에 같은 연결이 두 번 있어도(둘째를
    /// 끊을 때는 이미 없다) 맞추기가 막히지 않는다. 없는 연결을 끊는 것은 성공이다.
    #[test]
    fn the_same_folder_is_linked_once_and_syncs() {
        let g = git();
        let chat = "chat-linkcase";
        let (tmp, repo, base, info) = linked_fixture("link-case", chat);
        let root = PathBuf::from(&info.root);
        let (git_dir, _) = worktree_dirs(&g, &root).unwrap();
        let twice = ["node_modules", "Node_Modules"].map(String::from);
        let linked = link_in(&g, &repo, &root, &twice).unwrap().linked;
        assert_eq!(linked[0], "node_modules");
        if cfg!(windows) {
            assert_eq!(linked, ["node_modules"]);
            assert_eq!(read_list(&git_dir, LINKS_FILE), ["node_modules"]);
        }
        // 예전 기록: 같은 연결이 대소문자만 다르게 두 번
        write_list(&git_dir, LINKS_FILE, &twice);
        assert_eq!(sync_in(&g, &base, &repo, chat).unwrap().synced, 1);
        assert!(is_link(&root.join("node_modules")));
        assert_eq!(read(repo.join("node_modules/pkg/x.js")), "real\n");
        assert!(remove_link(&tmp.join("no-such-link")).is_ok());
        cleanup(&g, &base, &[chat], &tmp);
    }

    /// 기록된 연결이라도 가는 길에 다른 연결이 끼어 있으면(에이전트가 사본의 폴더를 원래 폴더로 가는 연결로 바꿈)
    /// 연결로 보지 않는다 — 맞추기·앱 종료가 그 너머(원래 폴더 안의 사용자 연결)를 끊지 않게.
    #[test]
    fn recorded_links_never_reach_through_another_link() {
        let g = git();
        let chat = "chat-linkparent";
        let (tmp, repo, base) = fixture("link-parent");
        fs::create_dir_all(repo.join("sub/node_modules/dep")).unwrap();
        let info = prepare_in(&g, &base, &repo, chat, "claude").unwrap();
        let root = PathBuf::from(&info.root);
        assert_eq!(
            link_in(&g, &repo, &root, &["sub/node_modules".to_string()])
                .unwrap()
                .linked,
            ["sub/node_modules"]
        );
        let (git_dir, _) = worktree_dirs(&g, &root).unwrap();
        assert_eq!(recorded_links(&root, &git_dir), ["sub/node_modules"]);

        remove_link(&root.join("sub/node_modules")).unwrap();
        fs::rename(root.join("sub"), root.join("sub-moved")).unwrap();
        make_link(&repo.join("sub"), &root.join("sub")).unwrap();
        fs::rename(repo.join("sub/node_modules"), repo.join("sub/real_modules")).unwrap();
        make_link(
            &repo.join("sub/real_modules"),
            &repo.join("sub/node_modules"),
        )
        .unwrap();
        assert!(
            is_link(&root.join("sub/node_modules")),
            "사본에서 보면 연결이다"
        );
        assert!(recorded_links(&root, &git_dir).is_empty());
        assert_eq!(unlink_copies(&base), 0);
        assert!(
            is_link(&repo.join("sub/node_modules")),
            "사용자의 연결은 그대로"
        );
        cleanup(&g, &base, &[chat], &tmp);
    }

    /// 앱이 끝날 때 모든 사본의 연결을 끊는다 — 연결 너머와 사본의 파일은 그대로, 다른 일을 하는 중인 사본은
    /// 건너뛴다. 다음 준비가 다시 연결한다.
    #[test]
    fn exit_unlinks_every_copy_but_keeps_what_they_point_to() {
        let g = git();
        let chat = "chat-linkexit";
        let (tmp, repo, base, info) = linked_fixture("link-exit", chat);
        let dirs = ["node_modules".to_string()];
        let other = prepare_linked(&g, &base, &repo, chat, "codex", &dirs).unwrap();
        let roots = [PathBuf::from(&info.root), PathBuf::from(&other.root)];
        assert!(is_link(&roots[1].join("node_modules")));
        {
            let lock = root_lock(&roots[1]);
            let _busy = hold(&lock);
            assert_eq!(unlink_copies(&base), 1);
            assert!(
                is_link(&roots[1].join("node_modules")),
                "바쁜 사본은 건너뛴다"
            );
        }
        assert_eq!(unlink_copies(&base), 1);
        assert_eq!(unlink_copies(&base), 0);
        for root in &roots {
            assert!(!root.join("node_modules").exists(), "{}", root.display());
            assert_eq!(read(root.join("a.txt")), "one\nTWO\nthree\n");
            assert!(root.join(".git").is_file());
        }
        assert_eq!(read(repo.join("node_modules/pkg/x.js")), "real\n");
        let again = prepare_linked(&g, &base, &repo, chat, "claude", &dirs).unwrap();
        assert!(!again.carried, "끊긴 연결은 남은 변경이 아니다");
        assert!(is_link(&Path::new(&again.root).join("node_modules")));
        cleanup(&g, &base, &[chat], &tmp);
    }

    /// 연결을 끊을 수 없으면(Windows: 다른 프로그램이 연결 자체를 공유 없이 열고 있음) 그 사본을 지우지도 맞추지도
    /// 않는다 — 연결 너머(원래 폴더의 node_modules)도, 사본의 내용도 그대로다.
    #[cfg(windows)]
    #[test]
    fn copies_whose_links_cannot_be_removed_are_left_alone() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        let g = git();
        let chat = "chat-linkheld";
        let (tmp, repo, base, info) = linked_fixture("link-held", chat);
        let root = PathBuf::from(&info.root);
        fs::write(root.join("a.txt"), "agent edit\n").unwrap();
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(root.join("node_modules"))
            .unwrap();

        assert!(sync_in(&g, &base, &repo, chat).is_err());
        assert_eq!(read(root.join("a.txt")), "agent edit\n", "맞추지 않았다");
        assert!(remove_in(Some(&g), &base, &[chat.into()]).is_err());
        assert!(root.join(".git").is_file(), "사본을 지우지 않았다");
        assert_eq!(read(root.join("a.txt")), "agent edit\n");
        assert!(is_link(&root.join("node_modules")));
        assert_eq!(unlink_copies(&base), 0);
        assert_eq!(read(repo.join("node_modules/pkg/x.js")), "real\n");

        drop(held);
        assert_eq!(sync_in(&g, &base, &repo, chat).unwrap().synced, 1);
        assert_eq!(read(root.join("a.txt")), "one\nTWO\nthree\n");
        assert_eq!(read(repo.join("node_modules/pkg/x.js")), "real\n");
        cleanup(&g, &base, &[chat], &tmp);
    }
}
