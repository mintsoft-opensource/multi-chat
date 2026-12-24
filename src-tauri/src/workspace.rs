//! 에이전트마다 따로 쓰는 작업 폴더 — 프로젝트의 git worktree 사본.
//!
//! "작업 폴더 분리"를 켜면 에이전트마다 자기 사본에서 돌아 서로의 수정이 섞이지 않는다.
//! 사본은 `<app local data>/worktrees/<대화 키>/<에이전트 키>` 에 둔다. 같은 대화·같은 에이전트는 늘 같은
//! 경로라, 작업 폴더로 세션을 찾는 CLI(Claude Code 등)가 다음 턴에도 이어서 대화한다.
//!
//! 사용자의 인덱스와 작업 트리는 건드리지 않는다 (`workspace_apply` 만 원본 작업 트리에 쓴다). 원본의 지금
//! 상태(커밋 안 한 수정·추적 안 하는 파일 포함, 무시 파일 제외)는 임시 인덱스로 스냅숏 커밋을 만들어 옮긴다.
//! 여기서 만드는 커밋은 내부 기록용이라 앱 이름으로, 서명 없이 만든다 — 묻거나 실패하지 않게.

use crate::i18n::{tr, trf};
use serde::Serialize;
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

/// 앱을 띄운 환경에서 물려받으면 엉뚱한 저장소·인덱스를 가리키게 되는 변수.
const STRIPPED_ENV: [&str; 7] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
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
    /// "A" | "M" | "D" | "R"
    pub status: &'static str,
    /// 더한 줄 수. 바이너리 파일이면 None.
    pub added: Option<u32>,
    /// 지운 줄 수. 바이너리 파일이면 None.
    pub removed: Option<u32>,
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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiff {
    pub text: String,
    pub truncated: bool,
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
/// `pathspec` 이 있으면 그 파일(NUL 로 나눈 목록)에 적힌 경로만.
fn add_all(cmd: &mut Command, pathspec: Option<&Path>) -> Result<(), String> {
    cmd.args(["add", "-A", "--ignore-errors"]);
    if let Some(spec) = pathspec {
        let mut arg = OsString::from("--pathspec-from-file=");
        arg.push(spec);
        cmd.arg(arg).arg("--pathspec-file-nul");
    }
    let out = output(cmd)?;
    if matches!(out.status.code(), Some(0 | 1)) {
        Ok(())
    } else {
        Err(failure(&out.stderr))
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

/// `dir` 에서 `git add -A` (`index` 가 있으면 그 임시 인덱스에). 추적하지 않는 파일은 git 이 전부 새로 읽어
/// 사용자 `.git/objects` 에 쌓으므로, 큰 파일(`UNTRACKED_FILE_LIMIT` 초과)은 빼고 담고 나머지가 너무 많거나
/// 크면 아예 담지 않는다. 뺀 파일의 경로를 돌려준다.
fn add_within_budget(git: &Git, dir: &Path, index: Option<&Path>) -> Result<Vec<String>, AddError> {
    let cmd = || {
        let mut cmd = git.cmd(Some(dir));
        if let Some(index) = index {
            cmd.env("GIT_INDEX_FILE", index);
        }
        cmd
    };
    let listed = stdout_of(cmd().args(["ls-files", "-o", "--exclude-standard", "-z"]))
        .map_err(AddError::Git)?;
    let skip = untracked_to_skip(listed.split('\0').filter(|p| !p.is_empty()).map(|p| {
        let size = fs::symlink_metadata(dir.join(p))
            .ok()
            .filter(fs::Metadata::is_file)
            .map_or(0, |m| m.len());
        (p.to_string(), size)
    }))
    .map_err(|(count, mb)| AddError::TooMuch(count, mb))?;
    if skip.is_empty() {
        add_all(&mut cmd(), None).map_err(AddError::Git)?;
        return Ok(skip);
    }
    // 뺄 파일이 많을 수 있어 명령줄 대신 파일로 넘긴다.
    let spec = std::env::temp_dir().join(format!("multi-chat-pathspec-{}", unique_suffix()));
    let mut body = b".\0".to_vec();
    for p in &skip {
        body.extend_from_slice(format!(":(exclude,literal){p}").as_bytes());
        body.push(0);
    }
    let added = fs::write(&spec, body)
        .map_err(|e| e.to_string())
        .and_then(|()| add_all(&mut cmd(), Some(&spec)));
    let _ = fs::remove_file(&spec);
    added.map_err(AddError::Git)?;
    Ok(skip)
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
        let skipped = add_within_budget(git, top, Some(&temp)).map_err(|e| match e {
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
/// `base`: 앱의 사본 폴더 (`<app local data>/worktrees`).
fn remove_worktree(git: Option<&Git>, base: &Path, root: &Path) -> bool {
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
    let gone = match fs::remove_dir_all(root) {
        Ok(()) => true,
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    };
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

/// 이미 알린, 기록에서 뺀 큰 파일 목록 (`SKIPPED_FILE`).
fn read_skipped(git_dir: &Path) -> HashSet<String> {
    fs::read(git_dir.join(SKIPPED_FILE))
        .map(|body| {
            String::from_utf8_lossy(&body)
                .split('\0')
                .filter(|p| !p.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 알린 목록을 `paths` 로 바꾼다 (비면 파일을 지운다). 못 써도 다음에 한 번 더 알릴 뿐이라 오류는 무시한다.
fn write_skipped(git_dir: &Path, paths: &[String]) {
    let file = git_dir.join(SKIPPED_FILE);
    if paths.is_empty() {
        let _ = fs::remove_file(file);
        return;
    }
    let mut body = Vec::new();
    for p in paths {
        body.extend_from_slice(p.as_bytes());
        body.push(0);
    }
    let _ = fs::write(file, body);
}

/// 사본에 아직 기록하지 않은 변경이 있는지. 기록(capture)이 담을 것만 본다 — 무시 파일과 기록에서 빼는
/// 큰 새 파일(`UNTRACKED_FILE_LIMIT` 초과)은 세지 않는다. 알 수 없으면 false.
fn has_unrecorded(git: &Git, root: &Path) -> bool {
    let Ok(out) = stdout_of(git.cmd(Some(root)).args([
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
    ])) else {
        return false;
    };
    // "XY 경로" 가 NUL 로 나뉘어 온다 (이름 바뀐 파일은 뒤에 옛 경로가 하나 더 — 그 전에 끝난다).
    out.split('\0')
        .any(|record| match record.split_at_checked(3) {
            Some(("?? ", path)) => fs::symlink_metadata(root.join(path))
                .map_or(true, |m| !m.is_file() || m.len() <= UNTRACKED_FILE_LIMIT),
            Some(_) => true,
            None => false,
        })
}

fn prepare_in(
    git: &Git,
    base: &Path,
    source: &Path,
    chat_id: &str,
    agent_id: &str,
) -> Result<WorkspaceInfo, String> {
    let src = source_info(git, source)?;
    let root = base.join(key(chat_id, 12)).join(key(agent_id, 40));
    // 지난 턴의 기록(capture)이 끝나기 전에 HEAD 를 읽지 않게 이 사본을 잡아 둔다.
    let lock = root_lock(&root);
    let _guard = hold(&lock);
    // 같은 저장소의 사본이 이미 있으면 그대로 이어 쓴다. 기록하지 못한 변경(앱이 턴 도중에 꺼졌을 때 등)은
    // 지우지 않고 이번 턴의 기록에 함께 들어가게 둔다.
    let reused = if root.exists() {
        worktree_common(git, &root)
            .filter(|common| same_dir(common, &src.common))
            .and_then(|_| head_commit(git, &root))
    } else {
        None
    };
    let (head, carried, skipped) = match reused {
        Some(head) => (head, has_unrecorded(git, &root), Vec::new()),
        None => {
            // 망가졌거나 다른 저장소의 사본은 지우고 새로 만든다. 못 지우면(Windows 에서 다른 프로그램이
            // 파일을 열고 있을 때 등) 알기 어려운 git 오류 대신 그 사실을 알린다.
            if root.exists() && !remove_worktree(Some(git), base, &root) {
                return Err(trf!(
                    "이전 에이전트 작업 폴더를 지우지 못했습니다. 다른 프로그램이 그 안의 파일을 쓰고 있을 수 있습니다: {}",
                    "Couldn't delete the previous agent work folder. Another program may be using files in it: {}",
                    root.display()
                ));
            }
            let (commit, skipped) = snapshot(git, &src.top)?;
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
                write_skipped(&git_dir, &[]);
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

/// `diff-tree -z --name-status` 와 `--numstat` 출력을 합친다. 이름 바뀐 파일은 새 경로로 적는다.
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
        if matches!(letter, 'R' | 'C') {
            let _old = it.next();
        }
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
            status,
            added,
            removed,
        });
    }
    files
}

fn changed_files(git: &Git, dir: &Path, base: &str, head: &str) -> Result<Vec<FileChange>, String> {
    // diff-tree(plumbing)는 사용자의 diff 설정(외부 diff·textconv 등)을 타지 않는다.
    let diff = |format: &str| {
        stdout_of(
            git.cmd(Some(dir))
                .args(["diff-tree", "-r", "-z", "-M", format, base, head]),
        )
    };
    Ok(parse_changes(&diff("--name-status")?, &diff("--numstat")?))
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
    // 에이전트가 만든 큰 파일은 기록에서 빼고(사본에만 남는다), 너무 많거나 크면 기록하지 않는다.
    let left_out = add_within_budget(git, root, None).map_err(|e| match e {
        AddError::Git(e) => wrap(e),
        AddError::TooMuch(count, mb) => trf!(
            "에이전트 작업 폴더에 git 이 추적하지 않는 파일이 너무 많거나 커서({count}개, {mb} MB) 이번 변경을 기록하지 않았습니다. 그 파일들(내려받은 데이터, 가상 환경 등)을 .gitignore 에 넣어 주세요.",
            "The agent work folder has too many or too large files that git doesn't track ({count} files, {mb} MB), so this turn's changes weren't recorded. Add them (downloaded data, virtual environments, etc.) to .gitignore."
        ),
    })?;
    let head = (|| {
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
            return Ok(head); // 바뀐 것이 없으면 커밋을 새로 만들지 않는다
        }
        let commit = commit_tree(git, root, &tree, Some(&head), "multi-chat turn")?;
        text(
            git.cmd(Some(root))
                .args(["update-ref", "--no-deref", "HEAD", &commit])
                .envs(IDENTITY),
        )?;
        Ok(commit)
    })()
    .map_err(wrap)?;
    let files = changed_files(git, root, base, &head).map_err(wrap)?;
    // 빼 둔 큰 파일은 사본에 계속 남아 턴마다 다시 빠진다 — 처음 뺀 것만 알린다.
    let reported = read_skipped(&git_dir);
    let skipped = left_out
        .iter()
        .filter(|p| !reported.contains(*p))
        .cloned()
        .collect();
    write_skipped(&git_dir, &left_out);
    Ok(WorkspaceChange {
        head,
        files,
        skipped,
    })
}

fn diff_in(git: &Git, root: &Path, base: &str, head: &str) -> Result<WorkspaceDiff, String> {
    check_rev(base)?;
    check_rev(head)?;
    ensure_worktree(root)?;
    // 화면은 `a/`·`b/` 머리가 붙은 꾸밈 없는 diff 를 읽는다 — 사용자의 diff 설정(noprefix·textconv·외부
    // diff·색)이 모양을 바꾸지 않게 하나하나 끈다.
    let (bytes, truncated) = read_limited(
        git.cmd(Some(root)).args([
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
            base,
            head,
            "--",
        ]),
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

fn apply_in(git: &Git, source: &Path, root: &Path, base: &str, head: &str) -> Result<(), String> {
    check_rev(base)?;
    check_rev(head)?;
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
    // 적용하는 동안에는 다른 사본의 스냅숏이 반쯤 바뀐 원본을 찍지 않게 한다 (적용끼리도 하나씩).
    let _writing = SOURCE.write().unwrap_or_else(PoisonError::into_inner);
    // plumbing 이라 사용자의 diff 설정(noprefix·textconv 등)에 따라 패치 모양이 바뀌지 않는다.
    let patch = output(git.cmd(Some(root)).args([
        "diff-tree",
        "-r",
        "-p",
        "--binary",
        "--full-index",
        "-M",
        base,
        head,
    ]))?;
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
    // 인덱스는 건드리지 않는다 (--index·--3way 없이 작업 트리에만).
    let check = piped(
        git.cmd(Some(&src.top))
            .args(["apply", "--check", "--whitespace=nowarn", "-"]),
        &patch.stdout,
    )?;
    if !check.status.success() {
        return Err(trf!(
            "에이전트 작업 폴더를 만들거나 맞춘 뒤 원래 폴더의 같은 곳이 바뀌어서 적용하지 못했습니다. 원래 폴더는 그대로입니다. ({})",
            "Couldn't apply: the same places in the original folder changed after the agent work folder was made or synced. The original folder is unchanged. ({})",
            first_error(&check.stderr)
        ));
    }
    let done = piped(
        git.cmd(Some(&src.top))
            .args(["apply", "--whitespace=nowarn", "-"]),
        &patch.stdout,
    )?;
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
    let targets: Vec<PathBuf> = subdirs(&base.join(key(chat_id, 12)))
        .into_iter()
        .filter(|wt| worktree_common(git, wt).is_some_and(|c| same_dir(&c, &src.common)))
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
    for wt in targets {
        // 이 사본의 기록(capture)·준비와 겹치지 않게.
        let lock = root_lock(&wt);
        let _guard = hold(&lock);
        // 무시 파일(에이전트가 설치한 node_modules 등)은 남긴다 — clean 에 -x 를 주지 않는다.
        let result = text(
            git.cmd(Some(&wt))
                .args(["checkout", "--detach", "-f", &snapshot]),
        )
        .and_then(|_| text(git.cmd(Some(&wt)).args(["clean", "-fd"])));
        match result {
            Ok(_) => {
                synced += 1;
                // 빼 두었던 큰 새 파일도 clean 으로 지워졌다 — 다시 생기면 다시 알린다.
                if let Some((git_dir, _)) = worktree_dirs(git, &wt) {
                    write_skipped(&git_dir, &[]);
                }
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
        for wt in subdirs(&chat) {
            let lock = root_lock(&wt);
            let _guard = hold(&lock);
            if remove_worktree(git, base, &wt) {
                removed += 1;
            }
        }
        match fs::remove_dir_all(&chat) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                first.get_or_insert(trf!(
                    "에이전트 작업 폴더를 지우지 못했습니다: {e}",
                    "Couldn't delete the agent work folders: {e}"
                ));
            }
            _ => {}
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
#[tauri::command]
pub async fn workspace_prepare(
    app: AppHandle,
    source: String,
    chat_id: String,
    agent_id: String,
) -> Result<WorkspaceInfo, String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let git = Git::find(home.as_deref(), &no_hooks)?;
        prepare_in(&git, &worktrees, Path::new(&source), &chat_id, &agent_id)
    })
    .await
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
#[tauri::command]
pub async fn workspace_apply(
    app: AppHandle,
    source: String,
    root: String,
    base: String,
    head: String,
) -> Result<(), String> {
    let (worktrees, no_hooks) = app_dirs(&app)?;
    let home = app.path().home_dir().ok();
    blocking(move || {
        let root = checked_root(&worktrees, &root)?;
        let git = Git::find(home.as_deref(), &no_hooks)?;
        apply_in(&git, Path::new(&source), &root, &base, &head)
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
        let name_status =
            "M\0a b.txt\0R100\0old/x.txt\0new/x.txt\0A\0bin.dat\0D\0gone.txt\0T\0link\0";
        let numstat = "1\t2\ta b.txt\0".to_string()
            + "0\t0\t\0old/x.txt\0new/x.txt\0"
            + "-\t-\tbin.dat\0"
            + "0\t3\tgone.txt\0"
            + "1\t1\tlink\0";
        let files = parse_changes(name_status, &numstat);
        let row = |p: &str, status: &'static str, added, removed| FileChange {
            path: p.into(),
            status,
            added,
            removed,
        };
        assert_eq!(
            files,
            vec![
                row("a b.txt", "M", Some(1), Some(2)),
                row("new/x.txt", "R", Some(0), Some(0)),
                row("bin.dat", "A", None, None),
                row("gone.txt", "D", Some(0), Some(3)),
                row("link", "M", Some(1), Some(1)),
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
        apply_in(&g, &repo, &root, &info.head, &change.head).unwrap();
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
        apply_in(&g, &repo, &root, &change.head, &change.head).unwrap();
        cleanup(&g, &base, &["chat-capture"], &tmp);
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
        let err = apply_in(&g, &repo, &root, &info.head, &change.head).unwrap_err();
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
        assert!(apply_in(&g, &repo, &root, &info.head, &info.head).is_err());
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
        assert!(apply_in(&g, &repo, &root, &info.head, &info.head).is_err());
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
        let err = apply_in(&g, &other, &root, &info.head, &change.head).unwrap_err();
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
                let _ = tx.send(apply_in(&git(), &repo, &root, &base, &head));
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
        let source = include_str!("workspace.rs");
        let code = &source[..source.find("#[cfg(test)]").unwrap()];
        let literals: Vec<&str> = code
            .lines()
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

    /// Windows 에서 다른 프로그램이 사본 안 파일을 열고 있어 지울 수 없으면, 알기 어려운 git 오류 대신 그렇다고 알린다.
    #[cfg(windows)]
    #[test]
    fn prepare_reports_a_copy_it_cannot_delete() {
        use std::os::windows::fs::OpenOptionsExt;
        let g = git();
        let (tmp, repo, base) = fixture("locked-copy");
        let other = tmp.join("other");
        fs::create_dir_all(&other).unwrap();
        sh(&other, &["init", "-q"]);
        fs::write(other.join("o.txt"), "o").unwrap();
        let info = prepare_in(&g, &base, &repo, "chat-locked", "claude").unwrap();
        // 아무 공유도 허용하지 않고 연다 — 지우기·이름 바꾸기가 모두 막힌다.
        let hold = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(Path::new(&info.root).join("a.txt"))
            .unwrap();
        // 다른 저장소로 같은 대화·에이전트를 준비하면 옛 사본을 지워야 한다
        let err = prepare_in(&g, &base, &other, "chat-locked", "claude").unwrap_err();
        assert!(!err.contains("already exists"), "{err}");
        assert!(err.contains(&info.root), "{err}");
        drop(hold);
        let again = prepare_in(&g, &base, &other, "chat-locked", "claude").unwrap();
        assert_eq!(read(Path::new(&again.root).join("o.txt")), "o");
        let _ = remove_in(Some(&g), &base, &["chat-locked".into()]);
        let _ = fs::remove_dir_all(&tmp);
    }
}
