//! 실행 파일 탐색과 자식 프로세스 환경 구성.
//!
//! 어떤 에이전트를 어떤 인자로 띄울지는 프런트(lib/agents.ts)의 레지스트리가 정한다.
//! 여기서는 OS 차이(Windows `.cmd` 셔틀, GUI 앱의 빈약한 PATH)만 흡수한다.

use crate::i18n::{tr, trf};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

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
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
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

/// 자식 프로세스용 PATH: 실행 파일 폴더(옆에 node 가 있는 nvm 류 설치) + 기존 PATH + 추가 위치.
pub fn child_path_env(exe: Option<&Path>, home: Option<&Path>) -> Option<OsString> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(parent) = exe.and_then(Path::parent) {
        dirs.push(parent.to_path_buf());
    }
    if let Some(p) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&p));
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
