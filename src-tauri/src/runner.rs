//! 에이전트 CLI · 설치 명령 실행, 출력 스트리밍, 취소.
//!
//! 백엔드는 출력 줄을 해석하지 않고 그대로 프런트로 흘려보낸다 (에이전트별 파싱은 TS 쪽).

use crate::i18n::{tr, trf};
use crate::tools;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::Command;

#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 같은 설치가 이미 돌고 있을 때 오류 앞에 붙이는 표식. 프론트엔드가 화면 언어와 무관하게 알아본다
/// (lib/store.ts 의 INSTALL_BUSY 와 같음).
pub const INSTALL_BUSY: &str = "[install-busy]";

/// 이 앱을 Claude Code 안에서 띄웠을 때 물려받는 변수 — 남아 있으면 claude 가 중첩 실행으로 오인한다.
const STRIPPED_ENV: [&str; 3] = [
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
];

struct RunHandle {
    pid: Option<u32>,
    cancelled: Arc<AtomicBool>,
    /// 실행을 띄운 화면(웹뷰 페이지)의 토큰. 설치 명령은 None — 화면이 바뀌어도 끝까지 둔다.
    owner: Option<String>,
    /// 설치 명령이면 그 명령 (앞뒤 공백 제거). 에이전트 실행은 None.
    install: Option<String>,
}

/// 돌고 있는 설치 하나 — 화면이 새로 떠도 "설치 중"을 이어 보여 주고 중지할 수 있게.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunningInstall {
    pub run_id: String,
    pub command: String,
}

#[derive(Default)]
pub struct Runs {
    inner: Mutex<HashMap<String, RunHandle>>,
}

impl Runs {
    /// 띄운 프로세스를 등록하고 중지 표시를 돌려준다. 설치 명령은 `claim_install` 로 잡아 둔 자리를
    /// 이어 쓴다 — 그 사이에 눌린 중지도 그대로 남는다.
    fn attach(&self, id: String, pid: Option<u32>, owner: Option<String>) -> Arc<AtomicBool> {
        let mut map = self.inner.lock().unwrap();
        let handle = map.entry(id).or_insert_with(|| RunHandle {
            pid: None,
            cancelled: Arc::default(),
            owner,
            install: None,
        });
        handle.pid = pid;
        handle.cancelled.clone()
    }

    /// 같은 설치 명령이 이미 돌고 있으면 거절하고, 아니면 자리를 잡아 둔다.
    /// 확인과 등록을 한 번에 해서, 설치 버튼을 거의 동시에 두 번 눌러도 하나만 돈다.
    fn claim_install(&self, id: &str, command: &str) -> Result<(), String> {
        let mut map = self.inner.lock().unwrap();
        if map.values().any(|h| h.install.as_deref() == Some(command)) {
            return Err(format!(
                "{INSTALL_BUSY} {}",
                tr(
                    "같은 설치가 이미 진행 중입니다",
                    "This install is already running"
                )
            ));
        }
        map.insert(
            id.to_string(),
            RunHandle {
                pid: None,
                cancelled: Arc::default(),
                owner: None,
                install: Some(command.to_string()),
            },
        );
        Ok(())
    }

    /// 돌고 있는 설치 (실행 id 와 명령). 명령 순으로 돌려준다.
    pub fn installs(&self) -> Vec<RunningInstall> {
        let mut list: Vec<RunningInstall> = self
            .inner
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(id, h)| {
                h.install.clone().map(|command| RunningInstall {
                    run_id: id.clone(),
                    command,
                })
            })
            .collect();
        list.sort_by(|a, b| a.command.cmp(&b.command));
        list
    }

    fn remove(&self, id: &str) {
        self.inner.lock().unwrap().remove(id);
    }

    fn mark_cancelled(&self, id: &str) -> Option<Option<u32>> {
        let map = self.inner.lock().unwrap();
        map.get(id).map(|h| {
            h.cancelled.store(true, Ordering::SeqCst);
            h.pid
        })
    }

    /// 다른 화면이 띄운 에이전트 실행을 중지로 표시하고 프로세스 트리를 끝낸다. 끝낸 수를 돌려준다.
    /// 지금 화면(`keep`)의 실행과 설치 명령(owner 없음)은 건드리지 않는다.
    pub fn cancel_others(&self, keep: &str) -> usize {
        let pids: Vec<u32> = {
            let map = self.inner.lock().unwrap();
            let stale: Vec<&RunHandle> = map
                .values()
                .filter(|h| h.owner.as_deref().is_some_and(|o| o != keep))
                .collect();
            for h in &stale {
                h.cancelled.store(true, Ordering::SeqCst);
            }
            stale.iter().filter_map(|h| h.pid).collect()
        };
        let n = pids.len();
        for pid in pids {
            kill_tree_blocking(pid);
        }
        n
    }

    /// 남은 실행(에이전트·설치 모두)을 중지로 표시하고 프로세스 트리를 끝낸다. 끝낸 수를 돌려준다.
    /// 앱 종료 때와 업데이트 설치 직전에 부른다.
    pub fn kill_all(&self) -> usize {
        let pids: Vec<u32> = {
            let map = self.inner.lock().unwrap();
            for h in map.values() {
                h.cancelled.store(true, Ordering::SeqCst);
            }
            map.values().filter_map(|h| h.pid).collect()
        };
        let n = pids.len();
        for pid in pids {
            kill_tree_blocking(pid);
        }
        n
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub id: String,
    pub program: String,
    pub exe_path: Option<String>,
    pub version_args: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub id: String,
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest {
    pub run_id: String,
    pub program: String,
    pub exe_path: Option<String>,
    pub args: Vec<String>,
    /// 프롬프트를 stdin 으로 받는 에이전트면 그 내용.
    pub stdin: Option<String>,
    pub cwd: Option<String>,
    /// OS 자격 증명 저장소에서 읽어 이 프로세스에만 넣을 환경 변수 이름들 (API 키 등).
    #[serde(default)]
    pub env_keys: Vec<String>,
    /// 실행을 띄운 화면의 토큰 (새로고침 뒤 남은 실행을 정리할 때 쓴다).
    #[serde(default)]
    pub owner: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallRequest {
    pub run_id: String,
    pub command: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum RunEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        pid: Option<u32>,
        command: String,
    },
    Stdout {
        line: String,
    },
    Stderr {
        line: String,
    },
    Exit {
        code: Option<i32>,
        cancelled: bool,
    },
}

fn home_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().home_dir().ok()
}

fn base_command(exe: &Path, path_hint: Option<&Path>, home: Option<&Path>) -> Command {
    let mut cmd = Command::new(exe);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env("NO_COLOR", "1")
        .env("npm_config_progress", "false")
        .env("npm_config_fund", "false")
        .env("npm_config_update_notifier", "false");
    if let Some(path) = tools::child_path_env(path_hint, home) {
        cmd.env("PATH", path);
    }
    for key in STRIPPED_ENV {
        cmd.env_remove(key);
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(unix)]
    cmd.process_group(0); // 취소 시 그룹 단위로 종료
    cmd
}

async fn probe_version(exe: &Path, args: &[String], home: Option<&Path>) -> Result<String, String> {
    let mut cmd = base_command(exe, Some(exe), home);
    cmd.args(args);
    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .map_err(|_| tr("버전 확인 시간 초과", "Version check timed out").to_string())?
        .map_err(|e| trf!("실행 실패: {e}", "Failed to run: {e}"))?;
    let first = |b: &[u8]| {
        String::from_utf8_lossy(b)
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(str::to_string)
    };
    first(&out.stdout)
        .or_else(|| first(&out.stderr))
        .ok_or_else(|| tr("버전 정보를 읽지 못했습니다", "Couldn't read the version").to_string())
}

#[tauri::command]
pub async fn detect_agents(app: AppHandle, probes: Vec<Probe>) -> Vec<AgentStatus> {
    let home = home_dir(&app);
    let mut tasks = Vec::new();
    for probe in probes {
        let home = home.clone();
        tasks.push(tauri::async_runtime::spawn(async move {
            let id = probe.id.clone();
            match tools::resolve_executable(
                &probe.program,
                probe.exe_path.as_deref(),
                home.as_deref(),
            ) {
                Err(error) => AgentStatus {
                    id,
                    installed: false,
                    path: None,
                    version: None,
                    error: Some(error),
                },
                Ok(exe) => {
                    let args = probe
                        .version_args
                        .unwrap_or_else(|| vec!["--version".into()]);
                    let (version, error) = match probe_version(&exe, &args, home.as_deref()).await {
                        Ok(v) => (Some(v), None),
                        Err(e) => (None, Some(e)),
                    };
                    AgentStatus {
                        id,
                        installed: true,
                        path: Some(exe.to_string_lossy().into_owned()),
                        version,
                        error,
                    }
                }
            }
        }));
    }
    let mut out = Vec::with_capacity(tasks.len());
    for t in tasks {
        if let Ok(s) = t.await {
            out.push(s);
        }
    }
    out
}

#[tauri::command]
pub fn default_cwd(app: AppHandle) -> Option<String> {
    home_dir(&app).map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn platform() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

async fn pump_lines<R: AsyncRead + Unpin>(stream: R, mut emit: impl FnMut(String)) {
    let mut reader = BufReader::new(stream);
    let mut buf = Vec::with_capacity(8 * 1024);
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let line = String::from_utf8_lossy(&buf);
                // 진행률 표시용 \r 덮어쓰기는 마지막 조각만 남긴다.
                let line = line.trim_end_matches(['\r', '\n']);
                let line = line.rsplit('\r').next().unwrap_or(line);
                // 빈 줄도 보낸다 — 텍스트 출력 에이전트의 마크다운 문단 구분에 필요하다.
                emit(line.to_string());
            }
        }
    }
}

/// 프로세스를 띄워 등록하고, 출력은 백그라운드에서 채널로 흘려보낸다.
#[allow(clippy::too_many_arguments)] // 내부 도우미: 두 커맨드가 각자 채운 값을 그대로 넘긴다
fn spawn_and_stream(
    app: &AppHandle,
    runs: &Runs,
    run_id: String,
    mut cmd: Command,
    display: String,
    stdin: Option<String>,
    owner: Option<String>,
    on_event: Channel<RunEvent>,
) -> Result<(), String> {
    cmd.stdin(if stdin.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    let mut child = cmd.spawn().map_err(|e| {
        runs.remove(&run_id); // 잡아 둔 설치 자리를 푼다
        trf!("실행 실패: {e}", "Failed to run: {e}")
    })?;

    let pid = child.id();
    let cancelled = runs.attach(run_id.clone(), pid, owner);
    if cancelled.load(Ordering::SeqCst) {
        // 띄우는 사이에 중지가 눌렸다 — 방금 띄운 프로세스를 바로 끝낸다.
        let _ = child.start_kill();
    }
    let _ = on_event.send(RunEvent::Started {
        pid,
        command: display,
    });

    let child_stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let app_handle = app.clone();

    tauri::async_runtime::spawn(async move {
        // stdin 쓰기는 출력 읽기와 동시에 — 큰 프롬프트에서 파이프 교착을 피한다.
        let writer = tauri::async_runtime::spawn(async move {
            if let (Some(mut s), Some(text)) = (child_stdin, stdin) {
                let _ = s.write_all(text.as_bytes()).await;
                let _ = s.shutdown().await;
            }
        });
        let out_ch = on_event.clone();
        let out_task = tauri::async_runtime::spawn(async move {
            if let Some(s) = stdout {
                pump_lines(s, |line| {
                    let _ = out_ch.send(RunEvent::Stdout { line });
                })
                .await;
            }
        });
        let err_ch = on_event.clone();
        let err_task = tauri::async_runtime::spawn(async move {
            if let Some(s) = stderr {
                pump_lines(s, |line| {
                    let _ = err_ch.send(RunEvent::Stderr { line });
                })
                .await;
            }
        });

        let status = child.wait().await;
        // 손자 프로세스가 파이프를 물고 살아 있으면 EOF 가 안 온다 → 잠깐만 기다리고 끝낸다.
        let _ = tokio::time::timeout(Duration::from_secs(3), async {
            let _ = out_task.await;
            let _ = err_task.await;
        })
        .await;
        writer.abort();

        let code = status.ok().and_then(|s| s.code());
        app_handle.state::<Runs>().remove(&run_id);
        let _ = on_event.send(RunEvent::Exit {
            code,
            cancelled: cancelled.load(Ordering::SeqCst),
        });
    });
    Ok(())
}

#[tauri::command]
pub async fn run_process(
    app: AppHandle,
    runs: State<'_, Runs>,
    request: RunRequest,
    on_event: Channel<RunEvent>,
) -> Result<(), String> {
    let home = home_dir(&app);
    let exe = tools::resolve_executable(
        &request.program,
        request.exe_path.as_deref(),
        home.as_deref(),
    )?;

    let cwd = match request
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(dir) => PathBuf::from(dir),
        None => home.clone().ok_or(tr(
            "작업 폴더를 정할 수 없습니다",
            "Couldn't determine the working folder",
        ))?,
    };
    if !cwd.is_dir() {
        return Err(trf!(
            "작업 폴더가 없습니다: {}",
            "The working folder doesn't exist: {}",
            cwd.display()
        ));
    }

    let args = tools::sanitize_args_for(&exe, request.args);
    let display = format!("{} {}", request.program, args.join(" "));
    let mut cmd = base_command(&exe, Some(&exe), home.as_deref());
    cmd.args(&args).current_dir(&cwd);
    // 키를 못 넣으면 CLI 가 로그인 상태(구독)로 조용히 실행되므로, 답변 칸에 경고로 알린다.
    for name in &request.env_keys {
        match crate::secrets::read(name) {
            Ok(Some(value)) => {
                cmd.env(name, value);
            }
            Ok(None) => {
                let _ = on_event.send(RunEvent::Stderr {
                    line: trf!(
                        "[multi-chat] 저장된 {name} 값이 없어 넣지 못했습니다 (CLI 로그인 상태로 실행)",
                        "[multi-chat] No saved value for {name}, so it wasn't set (running with the CLI login)"
                    ),
                });
            }
            Err(e) => {
                let _ = on_event.send(RunEvent::Stderr {
                    line: trf!(
                        "[multi-chat] {name} 을(를) 자격 증명 저장소에서 읽지 못해 넣지 못했습니다: {e}",
                        "[multi-chat] Couldn't read {name} from the credential store, so it wasn't set: {e}"
                    ),
                });
            }
        }
    }
    spawn_and_stream(
        &app,
        &runs,
        request.run_id,
        cmd,
        display,
        request.stdin,
        request.owner,
        on_event,
    )
}

/// 설치 명령(예: `npm install -g @google/gemini-cli`)을 OS 셸로 실행한다.
#[tauri::command]
pub async fn run_install(
    app: AppHandle,
    runs: State<'_, Runs>,
    request: InstallRequest,
    on_event: Channel<RunEvent>,
) -> Result<(), String> {
    let home = home_dir(&app);
    let command = request.command.trim().to_string();
    if command.is_empty() {
        return Err(tr("설치 명령이 비어 있습니다", "The install command is empty").into());
    }

    #[cfg(windows)]
    let mut cmd = {
        let shell = tools::resolve_executable("powershell", None, home.as_deref())
            .unwrap_or_else(|_| PathBuf::from("powershell.exe"));
        let mut c = base_command(&shell, None, home.as_deref());
        // 한국어 Windows 콘솔 코드페이지(CP949)로 출력이 깨지지 않게 UTF-8 로 고정
        let script = format!(
            "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; {command}"
        );
        c.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &script,
        ]);
        c
    };
    #[cfg(unix)]
    let mut cmd = {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        let mut c = base_command(Path::new(&shell), None, home.as_deref());
        c.args(["-lc", &command]); // 로그인 셸: nvm 등 사용자 PATH 반영
        c
    };

    if let Some(h) = &home {
        cmd.current_dir(h);
    }
    // 같은 설치를 두 번 돌리지 않는다 (새로고침 뒤 다시 누른 경우 등).
    runs.claim_install(&request.run_id, &command)?;
    spawn_and_stream(
        &app,
        &runs,
        request.run_id,
        cmd,
        command,
        None,
        None,
        on_event,
    )
}

/// 지금 돌고 있는 설치 명령들 — 새로고침한 화면이 "설치 중" 표시를 이어 가고 같은 설치를 다시 띄우지 않게 한다.
#[tauri::command]
pub fn running_installs(runs: State<'_, Runs>) -> Vec<RunningInstall> {
    runs.installs()
}

/// 화면(웹뷰)이 새로 뜰 때 한 번 부른다. 이전 화면이 띄운 뒤 결과를 받을 곳을 잃은 에이전트 프로세스
/// (웹뷰 새로고침, 개발 중 전체 새로고침 등)가 보이지 않는 채로 계속 도는 일을 막는다.
/// 지금 화면(`owner`)이 띄운 실행과 설치 명령은 건드리지 않는다.
#[tauri::command(async)]
pub fn cancel_stale_runs(runs: State<'_, Runs>, owner: String) -> Result<usize, String> {
    Ok(runs.cancel_others(&owner))
}

/// 앱 업데이트를 설치하기 직전에 부른다. Windows 는 설치를 시작하면 앱이 곧바로 끝나서(std::process::exit)
/// RunEvent::Exit 의 정리가 돌지 않는다 — 돌고 있는 에이전트·설치 프로세스가 남지 않게 먼저 모두 끝낸다.
#[tauri::command(async)]
pub fn prepare_update(runs: State<'_, Runs>) -> Result<usize, String> {
    Ok(runs.kill_all())
}

#[tauri::command]
pub async fn cancel_run(runs: State<'_, Runs>, run_id: String) -> Result<bool, String> {
    match runs.mark_cancelled(&run_id) {
        None => Ok(false),
        Some(pid) => {
            if let Some(pid) = pid {
                let _ = tokio::task::spawn_blocking(move || kill_tree_blocking(pid)).await;
            }
            Ok(true)
        }
    }
}

fn kill_tree_blocking(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &format!("-{pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 실제 설치된 CLI 로 `.cmd`/`.exe` 탐색 + 실행 경로를 확인한다. 설치 안 된 도구는 건너뛴다.
    #[tokio::test(flavor = "multi_thread")]
    async fn installed_tools_report_a_version() {
        let home =
            std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
        for name in ["claude", "codex", "gemini", "qwen", "npm"] {
            let Ok(exe) = tools::resolve_executable(name, None, home.as_deref()) else {
                eprintln!("{name} 미설치 — 건너뜀");
                continue;
            };
            let v = probe_version(&exe, &["--version".into()], home.as_deref()).await;
            eprintln!("{name} => {} => {:?}", exe.display(), v);
            assert!(v.is_ok(), "{name} 버전 확인 실패: {v:?}");
        }
    }

    #[test]
    fn stale_runs_are_those_of_other_pages_only() {
        let runs = Runs::default();
        runs.attach("mine".into(), None, Some("page-b".into()));
        runs.attach("old".into(), None, Some("page-a".into()));
        runs.claim_install("install", "npm i -g x").unwrap();
        runs.attach("install".into(), None, None);
        runs.cancel_others("page-b");
        let map = runs.inner.lock().unwrap();
        assert!(!map["mine"].cancelled.load(Ordering::SeqCst));
        assert!(map["old"].cancelled.load(Ordering::SeqCst));
        assert!(!map["install"].cancelled.load(Ordering::SeqCst));
    }

    #[test]
    fn same_install_cannot_run_twice() {
        let runs = Runs::default();
        runs.attach("agent".into(), Some(1), Some("page".into())); // 에이전트 실행은 설치 목록에 없다
        runs.claim_install("i1", "npm install -g b").unwrap();
        runs.attach("i1".into(), Some(2), None);
        let busy = runs.claim_install("i2", "npm install -g b").unwrap_err();
        assert!(
            busy.starts_with(INSTALL_BUSY),
            "언어와 무관한 표식으로 시작한다: {busy}"
        );
        runs.claim_install("i3", "npm install -g a").unwrap(); // 다른 설치는 함께 돈다
        let cmds = |r: &Runs| {
            r.installs()
                .into_iter()
                .map(|i| i.command)
                .collect::<Vec<_>>()
        };
        assert_eq!(cmds(&runs), ["npm install -g a", "npm install -g b"]);
        {
            // 거절된 요청은 자리를 남기지 않고, 붙인 뒤에도 설치 명령과 pid 가 함께 남는다
            let map = runs.inner.lock().unwrap();
            assert!(!map.contains_key("i2"));
            assert_eq!(map["i1"].pid, Some(2));
            assert_eq!(map["i1"].install.as_deref(), Some("npm install -g b"));
        }
        runs.remove("i1"); // 끝나면 같은 설치를 다시 돌릴 수 있다
        assert_eq!(cmds(&runs), ["npm install -g a"]);
        runs.claim_install("i4", "npm install -g b").unwrap();
    }

    #[test]
    fn update_stops_agents_and_installs_alike() {
        let runs = Runs::default();
        // pid 없이 등록한다 — 실제 프로세스를 끝내지 않고 표시만 확인한다.
        runs.attach("agent".into(), None, Some("page".into()));
        runs.claim_install("install", "npm install -g x").unwrap();
        assert_eq!(runs.kill_all(), 0);
        let map = runs.inner.lock().unwrap();
        assert!(map["agent"].cancelled.load(Ordering::SeqCst));
        assert!(map["install"].cancelled.load(Ordering::SeqCst));
    }

    #[test]
    fn cancel_before_spawn_is_kept_when_attaching() {
        let runs = Runs::default();
        runs.claim_install("i", "x").unwrap();
        assert_eq!(runs.mark_cancelled("i"), Some(None));
        assert!(
            runs.attach("i".into(), Some(7), None)
                .load(Ordering::SeqCst)
        );
    }

    #[test]
    fn run_event_serializes_with_tag_and_camel_case() {
        let json = serde_json::to_string(&RunEvent::Started {
            pid: Some(1),
            command: "x".into(),
        })
        .unwrap();
        assert_eq!(
            json,
            r#"{"event":"started","data":{"pid":1,"command":"x"}}"#
        );
        let json = serde_json::to_string(&RunEvent::Exit {
            code: None,
            cancelled: true,
        })
        .unwrap();
        assert_eq!(
            json,
            r#"{"event":"exit","data":{"code":null,"cancelled":true}}"#
        );
    }
}
