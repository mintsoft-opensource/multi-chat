//! 실행 파일 탐색과 자식 프로세스 환경 구성.
//!
//! 어떤 에이전트를 어떤 인자로 띄울지는 프런트(lib/agents.ts)의 레지스트리가 정한다.
//! 여기서는 OS 차이(Windows `.cmd` 셔틀, GUI 앱의 빈약한 PATH)만 흡수한다.

use crate::i18n::{tr, trf};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

/// 터미널에서 쓰는 PATH (`load_shell_path`). 못 얻었으면 빈 목록.
static SHELL_PATH: OnceLock<Vec<PathBuf>> = OnceLock::new();
static SHELL_PATH_LOADING: AtomicBool = AtomicBool::new(false);

/// 사용자의 대화형 로그인 셸에서 PATH 를 얻어 둔다. 앱이 뜰 때 한 번 부른다 — Finder·독에서 띄운 앱에는 셸 PATH 가
/// 안 들어와서, `.zshrc`·`.bashrc` 로 잡는 nvm·fnm·asdf 의 node 와 그 아래 설치한 CLI 를 못 찾는다.
/// 기다리지 않고 돌아온다. 아래 `shell_path` 가 끝날 때까지(길어야 `SHELL_PATH_TIMEOUT`) 기다린다.
pub fn load_shell_path(home: Option<PathBuf>) {
    #[cfg(unix)]
    if !SHELL_PATH_LOADING.swap(true, Ordering::SeqCst) {
        std::thread::spawn(move || {
            SHELL_PATH.get_or_init(|| {
                let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
                read_shell_path(Path::new(&shell), home.as_deref()).unwrap_or_default()
            });
        });
    }
    #[cfg(not(unix))]
    let _ = home;
}

fn shell_path() -> &'static [PathBuf] {
    if SHELL_PATH_LOADING.load(Ordering::SeqCst) {
        SHELL_PATH.wait()
    } else {
        &[]
    }
}

#[cfg(unix)]
const SHELL_PATH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// `$SHELL -ilc` 로 PATH 를 읽는다. 셸 설정이 화면에 찍는 글은 표시 줄로 가려낸다. 제한 시간을 넘기면 셸을 끝내고 None.
#[cfg(unix)]
fn read_shell_path(shell: &Path, home: Option<&Path>) -> Option<Vec<PathBuf>> {
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    const MARK: &str = "__MULTI_CHAT_PATH__";
    let mut cmd = Command::new(shell);
    // `printenv` — fish 처럼 PATH 를 목록으로 다루는 셸에서도 `:` 로 이은 값이 나온다.
    cmd.args(["-ilc", &format!("echo {MARK}; printenv PATH")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(h) = home {
        cmd.current_dir(h);
    }
    // SAFETY: setsid(2) 은 fork 와 exec 사이에 불러도 되는 함수다. 새 세션이라 대화형 셸이 이 앱을 띄운 터미널을
    // 붙잡으려다 멈추지 않고, 세션(=그룹) 번호가 셸의 pid 와 같아 제한 시간 뒤 한꺼번에 끝낼 수 있다.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut lines = BufReader::new(stdout).split(b'\n').map_while(Result::ok);
        if lines.any(|l| l.trim_ascii_end() == MARK.as_bytes()) {
            let _ = tx.send(lines.next());
        }
        // 셸이 뒤에 남긴 프로세스가 출력에서 멈추거나 죽지 않게 끝까지 읽는다.
        lines.for_each(drop);
    });
    let line = rx.recv_timeout(SHELL_PATH_TIMEOUT).ok().flatten();
    if line.is_none()
        && let Ok(pid) = i32::try_from(child.id())
        && pid > 1
    {
        // SAFETY: 아직 회수하지 않은 자식의 그룹이라 번호가 다른 프로세스로 넘어가지 않았다.
        let _ = unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
    std::thread::spawn(move || child.wait());
    let text = String::from_utf8(line?).ok()?;
    let dirs: Vec<PathBuf> = std::env::split_paths(text.trim_end())
        .filter(|d| d.is_absolute())
        .collect();
    (!dirs.is_empty()).then_some(dirs)
}

fn non_empty(v: Option<&str>) -> Option<&str> {
    v.map(str::trim).filter(|s| !s.is_empty())
}

/// PATH 외에 GUI 앱에서 자주 빠지는 설치 위치. (macOS 는 Finder 로 띄운 앱에 셸 PATH 가 안 들어온다.)
pub fn extra_search_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(h) = home {
        for rel in [
            ".local/bin",
            ".npm-global/bin",
            ".bun/bin",
            ".volta/bin",
            ".cargo/bin",
            ".opencode/bin",
        ] {
            dirs.push(h.join(rel));
        }
    }
    #[cfg(windows)]
    if let Some(appdata) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join("npm"));
    }
    #[cfg(unix)]
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        dirs.push(PathBuf::from(d));
    }
    dirs
}

fn search_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = shell_path().to_vec();
    if let Some(p) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&p));
    }
    dirs.extend(extra_search_dirs(home));
    dirs
}

#[cfg(windows)]
fn candidate_in(dir: &Path, name: &str) -> Option<PathBuf> {
    // 확장자 없는 파일(npm 이 같이 만드는 sh 스크립트)은 Windows 에서 실행 불가 → 제외.
    for ext in ["exe", "cmd", "bat", "com"] {
        let p = dir.join(format!("{name}.{ext}"));
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

#[cfg(unix)]
fn candidate_in(dir: &Path, name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join(name);
    let meta = std::fs::metadata(&p).ok()?;
    (meta.is_file() && meta.permissions().mode() & 0o111 != 0).then_some(p)
}

/// 실행 파일 경로를 찾는다. `override_path` 가 있으면 그것만 본다.
pub fn resolve_executable(
    name: &str,
    override_path: Option<&str>,
    home: Option<&Path>,
) -> Result<PathBuf, String> {
    if let Some(custom) = non_empty(override_path) {
        let p = PathBuf::from(custom);
        return if p.is_file() {
            Ok(p)
        } else {
            Err(trf!(
                "지정한 경로에 실행 파일이 없습니다: {custom}",
                "No executable at the given path: {custom}"
            ))
        };
    }
    let name = name.trim();
    if name.is_empty() {
        return Err(tr("실행할 명령이 비어 있습니다", "The command to run is empty").into());
    }
    // 경로가 포함된 이름은 그대로 확인
    if name.contains('/') || name.contains('\\') {
        let p = PathBuf::from(name);
        return if p.is_file() {
            Ok(p)
        } else {
            Err(trf!(
                "실행 파일이 없습니다: {name}",
                "Executable not found: {name}"
            ))
        };
    }
    search_dirs(home)
        .iter()
        .find_map(|d| candidate_in(d, name))
        .ok_or_else(|| {
            trf!(
                "`{name}` 을(를) PATH 에서 찾지 못했습니다.",
                "Couldn't find `{name}` on PATH."
            )
        })
}

/// 자식 프로세스용 PATH: 실행 파일 폴더(옆에 node 가 있는 nvm 류 설치) + 터미널의 PATH + 기존 PATH + 추가 위치.
pub fn child_path_env(exe: Option<&Path>, home: Option<&Path>) -> Option<OsString> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(parent) = exe.and_then(Path::parent) {
        dirs.push(parent.to_path_buf());
    }
    dirs.extend_from_slice(shell_path());
    if let Some(p) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&p) {
            if !dirs.contains(&d) {
                dirs.push(d);
            }
        }
    }
    for d in extra_search_dirs(home) {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    std::env::join_paths(dirs).ok()
}

/// Windows `.cmd`/`.bat` 은 cmd.exe 를 거치므로 줄바꿈이 든 인자를 안전하게 넘길 수 없다 → 공백으로 바꾼다.
/// (프롬프트를 인자로 받는 에이전트에만 해당. stdin 으로 받는 에이전트는 영향 없음.)
pub fn sanitize_args_for(exe: &Path, args: Vec<String>) -> Vec<String> {
    let is_batch = exe
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
    if !is_batch {
        return args;
    }
    args.into_iter()
        .map(|a| a.replace("\r\n", " ").replace(['\n', '\r'], " "))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_override_path_is_an_error() {
        assert!(resolve_executable("claude", Some("Z:/definitely/not/here.exe"), None).is_err());
    }

    /// `.zshrc`·`.bashrc` 에서만 잡는 PATH 를 읽고, 설정이 찍는 글에 속지 않으며, 멈춘 설정은 기다리다 만다.
    #[cfg(unix)]
    #[test]
    fn shell_path_comes_from_an_interactive_login_shell() {
        use std::os::unix::fs::PermissionsExt;
        let dir =
            std::env::temp_dir().join(format!("multi-chat-shell-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = |name: &str, body: &str| {
            let p = dir.join(name);
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        let ok = shell(
            "ok",
            r#"[ "$1" = -ilc ] || exit 1; echo welcome; PATH="/nvm/bin:rel:$PATH"; export PATH; eval "$2""#,
        );
        let got = read_shell_path(&ok, Some(&dir)).unwrap();
        assert_eq!(got[0], PathBuf::from("/nvm/bin"));
        assert!(got.iter().all(|d| d.is_absolute()));
        let broken = shell("broken", "echo nothing; exit 3");
        assert_eq!(read_shell_path(&broken, Some(&dir)), None);
        let stuck = shell("stuck", "sleep 60");
        let t = std::time::Instant::now();
        assert_eq!(read_shell_path(&stuck, Some(&dir)), None);
        assert!(t.elapsed() < std::time::Duration::from_secs(30));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_program_is_an_error() {
        assert!(resolve_executable("  ", None, None).is_err());
    }

    #[test]
    fn batch_args_lose_newlines_but_exe_args_do_not() {
        let args = vec!["-p".to_string(), "line1\nline2\r\nline3".to_string()];
        assert_eq!(
            sanitize_args_for(Path::new("C:/x/copilot.cmd"), args.clone())[1],
            "line1 line2 line3"
        );
        assert_eq!(
            sanitize_args_for(Path::new("C:/x/claude.exe"), args.clone())[1],
            "line1\nline2\r\nline3"
        );
    }
}
