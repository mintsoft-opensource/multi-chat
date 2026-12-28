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
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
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

    /// 프로세스를 띄우기 전에(기다릴 일이 있는 실행) 자리를 잡아 둔다 — 그 사이 눌린 중지(`cancel_run`)·새로고침
    /// (`cancel_stale_runs`)도 그 실행으로 알아보고, 띄우자마자 끝낸다 (`attach`). 못 띄우면 `remove` 로 푼다.
    fn claim(&self, id: &str, owner: Option<String>) {
        self.inner.lock().unwrap().insert(
            id.to_string(),
            RunHandle {
                pid: None,
                cancelled: Arc::default(),
                owner,
                install: None,
            },
        );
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

    /// 끝나서 회수한 프로세스의 pid 를 지운다 (자리는 남긴다). Windows 는 pid 를 금방 다시 쓰므로, 출력이 마저
    /// 오기를 기다리는 동안 눌린 중지가 그 번호를 받은 다른 프로세스를 끝내지 않게 한다. Unix 는 지우지 않는다 —
    /// 남은 손자가 있는 동안 그룹 번호가 유지되고, 중지로 그 손자들을 끝낼 수 있다.
    #[cfg(windows)]
    fn forget_pid(&self, id: &str) {
        if let Some(h) = self.inner.lock().unwrap().get_mut(id) {
            h.pid = None;
        }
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
        kill_trees_blocking(&pids, KILL_GRACE);
        pids.len()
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
        kill_trees_blocking(&pids, EXIT_KILL_GRACE);
        pids.len()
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

/// 버전·로그인 확인처럼 짧게 끝나는 명령의 시간 제한.
const QUICK_LIMIT: Duration = Duration::from_secs(20);

/// 버전·로그인 확인처럼 짧게 끝나는 명령을 돌려 출력을 모은다. `QUICK_LIMIT` 이 지나면 `timed_out` 오류.
async fn quick_output(
    exe: &Path,
    args: &[String],
    home: Option<&Path>,
    timed_out: &str,
) -> Result<std::process::Output, String> {
    let mut cmd = base_command(exe, Some(exe), home);
    cmd.args(args);
    output_within(cmd, QUICK_LIMIT, timed_out).await
}

/// `cmd` 를 돌려 출력을 모은다. `limit` 이 지나면 프로세스 트리를 끝내고 `timed_out` 오류 — kill_on_drop 은 직속
/// 프로세스(`.cmd` 면 cmd.exe)만 끝내 그 아래 node 가 남으므로, 자식을 놓기 전에 트리째 끝낸다.
async fn output_within(
    mut cmd: Command,
    limit: Duration,
    timed_out: &str,
) -> Result<std::process::Output, String> {
    let failed = |e: std::io::Error| trf!("실행 실패: {e}", "Failed to run: {e}");
    let mut child = cmd.spawn().map_err(failed)?;
    let pid = child.id();
    let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
    let collect = async {
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        let (status, _, _) = tokio::join!(
            child.wait(),
            read_all(out.as_mut(), &mut stdout),
            read_all(err.as_mut(), &mut stderr),
        );
        status.map(|status| std::process::Output {
            status,
            stdout,
            stderr,
        })
    };
    match tokio::time::timeout(limit, collect).await {
        Ok(result) => result.map_err(failed),
        Err(_) => {
            if let Some(pid) = pid {
                let _ =
                    tokio::task::spawn_blocking(move || kill_trees_blocking(&[pid], KILL_GRACE))
                        .await;
            }
            Err(timed_out.to_string())
        }
    }
}

async fn read_all<R: AsyncRead + Unpin>(stream: Option<&mut R>, buf: &mut Vec<u8>) {
    if let Some(stream) = stream {
        let _ = stream.read_to_end(buf).await;
    }
}

async fn probe_version(exe: &Path, args: &[String], home: Option<&Path>) -> Result<String, String> {
    let out = quick_output(
        exe,
        args,
        home,
        tr("버전 확인 시간 초과", "Version check timed out"),
    )
    .await?;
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

/// 로그인 상태 확인 명령 (예: `claude auth status`, `codex login status`). 인자는 프런트의 에이전트 정의가 정한다.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthProbe {
    pub program: String,
    pub exe_path: Option<String>,
    pub args: Vec<String>,
}

/// 확인 명령의 종료 코드(신호로 끝났으면 None)와 표준 출력 — 해석은 프런트가 한다.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuthProbeResult {
    pub code: Option<i32>,
    pub stdout: String,
}

async fn auth_status(
    exe: &Path,
    args: &[String],
    home: Option<&Path>,
) -> Result<AuthProbeResult, String> {
    let out = quick_output(
        exe,
        args,
        home,
        tr("로그인 확인 시간 초과", "Login check timed out"),
    )
    .await?;
    Ok(AuthProbeResult {
        code: out.status.code(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
    })
}

/// 에이전트 CLI 의 로그인 상태 확인 명령을 돌린다 (20초 제한). 실행 파일은 `detect_agents` 와 같은 방법으로 찾는다.
/// 못 찾거나 못 돌렸거나 시간이 지나면 오류.
#[tauri::command]
pub async fn agent_auth_status(
    app: AppHandle,
    probe: AuthProbe,
) -> Result<AuthProbeResult, String> {
    let home = home_dir(&app);
    let exe =
        tools::resolve_executable(&probe.program, probe.exe_path.as_deref(), home.as_deref())?;
    auth_status(&exe, &probe.args, home.as_deref()).await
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

/// 출력 한 줄의 상한. 줄바꿈 없이 쏟아지는 출력이 메모리를 끝없이 먹지 않게, 넘으면 여기서 끊어 보낸다.
/// 에이전트의 JSON 한 줄(도구 결과·이미지)은 몇 MB 가 될 수 있어 넉넉히 둔다.
const MAX_LINE_BYTES: usize = 32 * 1024 * 1024;

async fn pump_lines<R: AsyncRead + Unpin>(stream: R, emit: impl FnMut(String)) {
    pump_lines_up_to(stream, MAX_LINE_BYTES, emit).await
}

async fn pump_lines_up_to<R: AsyncRead + Unpin>(
    stream: R,
    max: usize,
    mut emit: impl FnMut(String),
) {
    let mut reader = BufReader::new(stream);
    let mut buf = Vec::with_capacity(8 * 1024);
    loop {
        buf.clear();
        match (&mut reader)
            .take(max as u64)
            .read_until(b'\n', &mut buf)
            .await
        {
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
        // 띄우는 사이에 중지가 눌렸다 — 방금 띄운 프로세스를 트리째 끝낸다. 직속만 죽이면 셸이 이미 띄운
        // 손자(`npm test` 등)가 남는다.
        if let Some(pid) = pid {
            tauri::async_runtime::spawn_blocking(move || kill_trees_blocking(&[pid], KILL_GRACE));
        }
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
        // 끝을 알린 뒤에는 출력을 보내지 않는다. 읽기는 계속한다 — 파이프를 닫으면 에이전트가 일부러 띄워 둔
        // 개발 서버 등이 다음 출력에서 죽는다.
        let done = Arc::new(AtomicBool::new(false));
        let out_done = done.clone();
        let out_ch = on_event.clone();
        let out_task = tauri::async_runtime::spawn(async move {
            if let Some(s) = stdout {
                pump_lines(s, |line| {
                    if !out_done.load(Ordering::SeqCst) {
                        let _ = out_ch.send(RunEvent::Stdout { line });
                    }
                })
                .await;
            }
        });
        let err_done = done.clone();
        let err_ch = on_event.clone();
        let err_task = tauri::async_runtime::spawn(async move {
            if let Some(s) = stderr {
                pump_lines(s, |line| {
                    if !err_done.load(Ordering::SeqCst) {
                        let _ = err_ch.send(RunEvent::Stderr { line });
                    }
                })
                .await;
            }
        });

        let status = child.wait().await;
        #[cfg(windows)]
        app_handle.state::<Runs>().forget_pid(&run_id);
        // 손자 프로세스가 파이프를 물고 살아 있으면 EOF 가 안 온다 → 잠깐만 기다리고 끝낸다.
        let _ = tokio::time::timeout(Duration::from_secs(3), async {
            let _ = out_task.await;
            let _ = err_task.await;
        })
        .await;
        writer.abort();
        done.store(true, Ordering::SeqCst);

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
        // 자격 증명 저장소는 사용자 확인 창을 띄우고 기다릴 수 있다 → 비동기 작업 스레드를 막지 않는다.
        let key = name.clone();
        let value = tauri::async_runtime::spawn_blocking(move || crate::secrets::read(&key))
            .await
            .unwrap_or_else(|e| Err(e.to_string()));
        match value {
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

/// 설치 명령 한 줄을 OS 셸로 돌리는 Command. 작업 폴더는 부르는 쪽이 정한다.
/// Windows 는 PowerShell — 설치 안내의 `irm … | iex` 를 그대로 받는다. 끝에 붙이는 줄이 마지막 네이티브 명령의
/// 종료 코드를 그대로 돌려준다 (그대로 두면 PowerShell 5.1 은 실패를 늘 1 로 바꾼다). 같은 줄에 `;` 로 붙이면
/// 명령 끝의 `# 주석` 에 먹히므로 줄을 바꾼다. 마지막 명령이 성공했으면(`… ; echo after`) 0 — bash 와 같다.
fn install_shell(command: &str, home: Option<&Path>) -> Command {
    #[cfg(windows)]
    {
        let shell = tools::resolve_executable("powershell", None, home)
            .unwrap_or_else(|_| PathBuf::from("powershell.exe"));
        let mut c = base_command(&shell, None, home);
        // 한국어 Windows 콘솔 코드페이지(CP949)로 출력이 깨지지 않게 UTF-8 로 고정
        let script = format!(
            "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; {command}\n$mcOk = $?; if (-not $mcOk -and $LASTEXITCODE) {{ exit $LASTEXITCODE }}"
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
    }
    #[cfg(unix)]
    {
        login_shell(command, home)
    }
}

/// 테스트 명령을 Windows 의 안쪽 cmd.exe 에 넘기는 환경 변수 (`test_shell`).
#[cfg(windows)]
const TEST_COMMAND_ENV: &str = "MULTI_CHAT_TEST_COMMAND";

/// 테스트 명령 한 줄을 OS 셸로 돌리는 Command. 작업 폴더는 부르는 쪽이 정한다.
/// Windows 는 cmd.exe — `npm run build && npm test` 같은 `&&`·`||` 를 받고 (PowerShell 5.1 은 `&&` 가 문법 오류),
/// 명령의 종료 코드를 그대로 돌려준다. 바깥 cmd 가 `chcp 65001` 로 콘솔 코드페이지를 UTF-8 로 바꾼 뒤 안쪽 cmd 가
/// 명령을 돈다 — cmd 는 시작할 때의 코드페이지로 자기 출력(echo 등)을 쓰므로, 같은 줄의 chcp 뒤에서는 여전히
/// 한국어 Windows 의 CP949 로 나온다 (실측). 명령은 환경 변수로 넘겨 바깥 cmd 가 지연 확장(`!…!`, 연산자를 가른 뒤에
/// 바꾼다)으로 그대로 끼워 넣는다 — 명령 안의 따옴표·`&&` 를 바깥 cmd 가 가르지 않는다. 안쪽 `/s /c "…"` 는 바깥
/// 따옴표만 떼고 명령을 글자 그대로 돈다. `/d`: AutoRun 레지스트리 명령을 돌리지 않는다.
/// Python 은 파이프에 콘솔 코드페이지가 아닌 ANSI 코드페이지(CP949)로 쓰므로 `PYTHONUTF8=1`(UTF-8 모드)을 준다 —
/// 사용자가 이미 정해 두었으면 그대로 둔다. UTF-8 모드는 `open()` 의 기본 인코딩도 UTF-8 로 바꾼다 (macOS·Linux·CI 와 같다).
fn test_shell(command: &str, home: Option<&Path>) -> Command {
    #[cfg(windows)]
    {
        let cmd_exe = std::env::var_os("ComSpec")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_file())
            .unwrap_or_else(|| PathBuf::from("cmd.exe"));
        let mut c = base_command(&cmd_exe, None, home);
        if std::env::var_os("PYTHONUTF8").is_none() {
            c.env("PYTHONUTF8", "1");
        }
        c.env(TEST_COMMAND_ENV, command).raw_arg(format!(
            "/d /v:on /s /c \"chcp 65001 >nul & cmd /d /v:off /s /c \"!{TEST_COMMAND_ENV}!\"\""
        ));
        c
    }
    #[cfg(unix)]
    {
        login_shell(command, home)
    }
}

/// 로그인 셸(`$SHELL -lc`)로 명령 한 줄을 돌린다. zsh 의 `-lc` 는 `.zshrc`(nvm 등)를 읽지 않지만, 그 PATH 는
/// `base_command` 가 넣는다 (`tools::load_shell_path`). 종료 코드는 그대로.
#[cfg(unix)]
fn login_shell(command: &str, home: Option<&Path>) -> Command {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    let mut c = base_command(Path::new(&shell), None, home);
    c.args(["-lc", command]);
    c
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

    let mut cmd = install_shell(&command, home.as_deref());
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestRequest {
    pub run_id: String,
    /// 원래 폴더 — 테스트는 에이전트 작업 폴더 안의 같은 자리(`WorkspaceInfo.dir`)에서 돈다.
    pub source: String,
    /// 에이전트 작업 폴더의 맨 위 (`WorkspaceInfo.root`).
    pub root: String,
    pub command: String,
    /// 실행을 띄운 화면의 토큰 — 새로고침하면 `cancel_stale_runs` 가 이전 화면의 테스트를 멈춘다.
    #[serde(default)]
    pub owner: Option<String>,
}

/// 테스트 명령을 돌릴 (에이전트 작업 폴더의 맨 위, 앞뒤 공백을 뗀 명령). 폴더는 앱이 만든 에이전트 작업 폴더의
/// 맨 위여야 하고 (사용자 폴더에서 돌지 않게), 명령은 비어 있으면 안 된다.
fn test_target(worktrees: &Path, root: &str, command: &str) -> Result<(PathBuf, String), String> {
    let command = command.trim();
    if command.is_empty() {
        return Err(tr("테스트 명령이 비어 있습니다", "The test command is empty").into());
    }
    let root = crate::workspace::copy_root(worktrees, root)?;
    Ok((root, command.to_string()))
}

/// 프로젝트의 테스트 명령(예: `npm test`)을 에이전트 작업 폴더 안의 원래 폴더 자리에서 OS 셸(`test_shell`)로 돌린다.
/// 출력 줄과 끝(종료 코드 — 0 이면 통과)은 RunEvent 로 흘려보내고, `cancel_run(run_id)` 로 멈춘다. 시간 제한은 없다.
/// 화면(`owner`)이 바뀌면 `cancel_stale_runs` 가 멈춘다 — 보이지 않는 테스트가 사본을 붙잡지 않게.
/// 실행 id 는 기다리기(`source_dir` 의 git) 전에 먼저 잡는다 — 그 사이 눌린 중지도 이 실행으로 알아본다.
#[tauri::command]
pub async fn workspace_test(
    app: AppHandle,
    runs: State<'_, Runs>,
    request: TestRequest,
    on_event: Channel<RunEvent>,
) -> Result<(), String> {
    runs.claim(&request.run_id, request.owner.clone());
    let prepared = async {
        let worktrees = crate::workspace::worktrees_dir(&app)?;
        let (root, command) = test_target(&worktrees, &request.root, &request.command)?;
        let dir = crate::workspace::source_dir(&app, request.source, root).await?;
        Ok::<_, String>((dir, command))
    }
    .await;
    let (dir, command) = prepared.inspect_err(|_| runs.remove(&request.run_id))?;
    let mut cmd = test_shell(&command, home_dir(&app).as_deref());
    cmd.current_dir(&dir);
    spawn_and_stream(
        &app,
        &runs,
        request.run_id,
        cmd,
        command,
        None,
        request.owner,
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
                let _ =
                    tokio::task::spawn_blocking(move || kill_trees_blocking(&[pid], KILL_GRACE))
                        .await;
            }
            Ok(true)
        }
    }
}

/// 중지를 부탁(SIGTERM)하고 강제로 끝내기(SIGKILL)까지 기다리는 시간. CLI 가 대화를 저장하고 끝낼 틈을 준다.
const KILL_GRACE: Duration = Duration::from_secs(5);
/// 앱이 끝나거나 업데이트될 때의 유예 — 창이 닫히지 않고 오래 붙들려 있지 않게 짧게 둔다.
const EXIT_KILL_GRACE: Duration = Duration::from_millis(1500);

/// 프로세스 트리들을 끝낸다. Unix 는 먼저 SIGTERM 을 보내고, `grace` 안에 끝나지 않은 그룹은 SIGKILL 로 끝낸다 —
/// SIGTERM 을 무시하는 CLI·테스트가 "실행 중"으로 남아 사본을 붙잡지 않게. 모두 끝나면 바로 돌아온다.
fn kill_trees_blocking(pids: &[u32], grace: Duration) {
    for pid in pids {
        kill_tree_blocking(*pid);
    }
    #[cfg(unix)]
    {
        // SAFETY: kill_tree_blocking 과 같다. 신호 0 은 그룹이 남아 있는지만 본다.
        let alive = |g: &i32| unsafe { libc::kill(*g, 0) } == 0;
        let deadline = std::time::Instant::now() + grace;
        let mut left: Vec<i32> = pids.iter().filter_map(|p| group_target(*p)).collect();
        loop {
            // 한 번 끝난 그룹은 다시 보지 않는다 — 그 번호를 새로 받은 그룹을 건드리지 않게.
            left.retain(alive);
            if left.is_empty() || std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        for g in left {
            // SAFETY: 위와 같다. 방금 살아 있던 그룹에만 보낸다.
            let _ = unsafe { libc::kill(g, libc::SIGKILL) };
        }
    }
    #[cfg(not(unix))]
    let _ = grace;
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
    // 외부 `kill -TERM -<pid>` 은 쓰지 않는다 — procps-ng 3.3(Ubuntu 22.04 등)은 "-4366" 을 숫자 옵션으로 읽어
    // kill(-4, …)(그룹 4)을, 1 로 시작하면 kill(-1, …)(보낼 수 있는 모든 프로세스)을 부른다. 시스템 호출로 그룹에 직접 보낸다.
    #[cfg(unix)]
    {
        if let Some(group) = group_target(pid) {
            // SAFETY: kill(2) 은 포인터를 받지 않아 메모리 안전과 무관하다. group 은 group_target 이 고른 -pgid(그룹 2
            // 이상)뿐이라 0(이 앱의 그룹)·-1(모든 프로세스)·양수(그룹이 아닌 한 프로세스)로는 보내지 않는다. 실패(그룹이
            // 이미 끝남 등)는 무시한다.
            let _ = unsafe { libc::kill(group, libc::SIGTERM) };
        }
    }
}

/// `pid` 로 띄운 프로세스 그룹에 보낼 kill(2) 대상(-pgid). `base_command` 가 `process_group(0)` 으로 띄워 그룹 id 가
/// pid 와 같다. 0(-0 은 이 앱 자신의 그룹)·1(-1 은 보낼 수 있는 모든 프로세스)·양의 i32 에 맞지 않는 값은 None 이다.
#[cfg(any(unix, test))]
fn group_target(pid: u32) -> Option<i32> {
    match i32::try_from(pid) {
        Ok(pid) if pid > 1 => Some(-pid),
        _ => None,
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

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("multi-chat-runner-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 테스트 명령은 앱의 사본 폴더 안 에이전트 작업 폴더(맨 위, `.git` 파일이 있는 곳)에서만, 명령이 있을 때만 돈다.
    #[test]
    fn tests_run_only_in_agent_work_folders_with_a_command() {
        let tmp = temp("test-target");
        let worktrees = tmp.join("worktrees");
        let copy = worktrees.join("chat").join("agent");
        let outside = tmp.join("outside");
        for dir in [&copy, &outside] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join(".git"), "gitdir: elsewhere\n").unwrap();
        }
        let root = copy.to_str().unwrap();
        assert_eq!(
            test_target(&worktrees, root, "  npm test \n").unwrap(),
            (copy.clone(), "npm test".to_string())
        );
        let not_ours = tr(
            "앱이 만든 에이전트 작업 폴더가 아닙니다",
            "Not an agent work folder made by this app",
        );
        let escaped = copy.join("..").join("..").join("..").join("outside");
        for (bad, why) in [
            (outside.clone(), "밖"),
            (escaped, "밖"),
            (worktrees.clone(), "밖"),
            (worktrees.join("chat"), "사본 아님"), // 사본이 아닌 대화 폴더 (.git 파일 없음)
            (worktrees.join("chat").join("missing"), "사본 아님"),
        ] {
            let err = test_target(&worktrees, bad.to_str().unwrap(), "npm test").unwrap_err();
            if why == "밖" {
                assert_eq!(err, not_ours, "{}", bad.display());
            } else {
                assert!(
                    err.starts_with(crate::workspace::GONE),
                    "{}: {err}",
                    bad.display()
                );
            }
        }
        for empty in ["", "   ", "\n\t"] {
            assert_eq!(
                test_target(&worktrees, root, empty).unwrap_err(),
                tr("테스트 명령이 비어 있습니다", "The test command is empty"),
                "{empty:?}"
            );
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 테스트 요청은 원래 폴더와 화면 토큰을 함께 받는다 (토큰이 없던 화면의 요청도 받는다).
    #[test]
    fn test_requests_carry_the_source_and_the_page_owner() {
        let req: TestRequest = serde_json::from_value(serde_json::json!({
            "runId": "r1", "source": "D:\\api\\web", "root": "D:\\wt", "command": "npm test", "owner": "page-1"
        }))
        .unwrap();
        assert_eq!(
            (
                req.run_id.as_str(),
                req.source.as_str(),
                req.root.as_str(),
                req.owner.as_deref()
            ),
            ("r1", "D:\\api\\web", "D:\\wt", Some("page-1"))
        );
        let old: TestRequest = serde_json::from_value(serde_json::json!({
            "runId": "r1", "source": "D:\\api", "root": "D:\\wt", "command": "npm test"
        }))
        .unwrap();
        assert_eq!(old.owner, None);
    }

    async fn run_in(mut cmd: Command, dir: &Path) -> std::process::Output {
        cmd.current_dir(dir).output().await.unwrap()
    }

    /// 테스트 명령의 셸: 준 폴더에서 돌고, 한국어 출력이 깨지지 않고, `&&` 를 받고, 명령의 종료 코드를 그대로
    /// 돌려준다 (git 은 이 저장소의 다른 테스트에도 필요해 늘 있다 — 없는 폴더의 git 은 128 로 끝난다).
    #[tokio::test(flavor = "multi_thread")]
    async fn test_commands_chain_and_keep_exit_codes() {
        let tmp = temp("test-shell");
        let out = run_in(
            test_shell("echo made> made.txt && git --version && echo 통과", None),
            &tmp,
        )
        .await;
        assert!(out.status.success(), "{out:?}");
        assert!(tmp.join("made.txt").is_file(), "작업 폴더에서 돈다");
        let stdout = String::from_utf8(out.stdout).expect("UTF-8 출력");
        assert!(
            stdout.contains("git version") && stdout.contains("통과"),
            "{stdout}"
        );
        let failed = run_in(
            test_shell("git -C no-such-dir status && echo never", None),
            &tmp,
        )
        .await;
        assert_eq!(failed.status.code(), Some(128), "{failed:?}");
        assert!(!String::from_utf8_lossy(&failed.stdout).contains("never"));
        let quoted = run_in(test_shell(r#"git -c "alias.x=version" x"#, None), &tmp).await;
        assert!(
            String::from_utf8_lossy(&quoted.stdout).contains("git version"),
            "따옴표를 그대로 넘긴다: {quoted:?}"
        );
        assert_eq!(
            run_in(test_shell("exit 3", None), &tmp).await.status.code(),
            Some(3)
        );
        // Windows: Python 도 UTF-8 로 쓰게 UTF-8 모드를 준다 (사용자가 정해 둔 값은 그대로)
        if cfg!(windows) {
            let py = run_in(test_shell("echo [%PYTHONUTF8%]", None), &tmp).await;
            let want = std::env::var("PYTHONUTF8").unwrap_or_else(|_| "1".into());
            assert_eq!(
                String::from_utf8_lossy(&py.stdout).trim(),
                format!("[{want}]")
            );
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 설치 명령의 셸: 준 폴더에서 돌고, 한국어 출력이 깨지지 않고, 마지막 네이티브 명령의 종료 코드를 그대로
    /// 돌려준다 (명령 끝에 주석이 있어도). 마지막 명령이 성공했으면 0.
    #[tokio::test(flavor = "multi_thread")]
    async fn install_commands_keep_the_last_exit_code() {
        let tmp = temp("install-shell");
        let out = run_in(install_shell("echo made > made.txt; echo 통과", None), &tmp).await;
        assert!(out.status.success(), "{out:?}");
        assert!(tmp.join("made.txt").is_file(), "작업 폴더에서 돈다");
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("통과"), "{stdout}");
        for (command, code) in [
            ("git -C no-such-dir status", 128),
            ("git -C no-such-dir status # 끝 주석", 128),
            ("git -C no-such-dir status; echo after", 0),
            ("exit 3", 3),
        ] {
            let out = run_in(install_shell(command, None), &tmp).await;
            assert_eq!(out.status.code(), Some(code), "{command}: {out:?}");
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 짧은 확인 명령이 시간을 넘기면 프로세스 트리째 끝낸다 — 직속 셸 아래의 손자 프로세스도 남지 않는다.
    /// 손자는 6초를 다 기다린 뒤에만(`&&`) 파일을 쓴다 — 트리를 끝내지 못했으면 기다린 뒤 그 파일이 생긴다. `&` 로 이으면
    /// taskkill /T 가 프로세스를 하나씩 끝내는 사이 ping 만 먼저 끝났을 때 셸이 다음 명령을 돌려 파일이 생긴다 (전체
    /// 테스트와 함께 돌 때 실측: 2.3~2.9초에 생김). 시간 초과(1초)와 손자 사이는 taskkill 이 늦게 떠도 되게 넉넉히 둔다.
    #[tokio::test(flavor = "multi_thread")]
    async fn timed_out_checks_end_the_whole_process_tree() {
        let tmp = temp("quick-timeout");
        let mut cmd = if cfg!(windows) {
            let mut c = base_command(Path::new("cmd.exe"), None, None);
            c.args([
                "/d",
                "/c",
                "cmd",
                "/d",
                "/c",
                "ping -n 7 127.0.0.1 >nul && echo late> late.txt",
            ]);
            c
        } else {
            let mut c = base_command(Path::new("/bin/sh"), None, None);
            c.args(["-c", "(sleep 6 && echo late > late.txt) & wait"]);
            c
        };
        cmd.current_dir(&tmp);
        let started = std::time::SystemTime::now();
        let err = output_within(cmd, Duration::from_secs(1), "timed out")
            .await
            .unwrap_err();
        let handled = started.elapsed().unwrap_or_default();
        assert_eq!(err, "timed out");
        tokio::time::sleep(Duration::from_secs(8)).await;
        let late = std::fs::metadata(tmp.join("late.txt"))
            .and_then(|m| m.modified())
            .ok()
            .map(|t| t.duration_since(started).unwrap_or_default());
        assert!(
            late.is_none(),
            "손자 프로세스가 남았다 (시간 초과 처리까지 {handled:?}, 파일은 {late:?} 뒤)"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 그룹 종료의 kill(2) 대상: 0(-0 은 이 앱의 그룹)·1(-1 은 모든 프로세스)·i32 에 맞지 않는 값은 보내지 않고, 그 밖은
    /// -pgid. 외부 `kill -TERM -4366` 이 procps 3.3 에서 kill(-4) 가 되던 것과 달리 그 그룹 그대로다.
    #[test]
    fn group_signals_never_reach_beyond_the_group() {
        assert_eq!(group_target(0), None);
        assert_eq!(group_target(1), None);
        assert_eq!(group_target(u32::MAX), None);
        assert_eq!(group_target(0x8000_0000), None); // i32 에 맞지 않는다
        assert_eq!(group_target(2), Some(-2));
        assert_eq!(group_target(4366), Some(-4366));
        assert_eq!(group_target(0x7fff_ffff), Some(-i32::MAX));
    }

    /// Unix: `base_command` 로 띄운(자기 그룹의) 셸과 그 아래 sleep 을 `kill_tree_blocking` 이 몇 초 안에 끝낸다.
    /// 실제로 띄운 프로세스의 pid 로만 부른다 (0·1 같은 값으로는 절대 부르지 않는다).
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn cancel_ends_the_process_group() {
        let mut cmd = base_command(Path::new("/bin/sh"), None, None);
        cmd.args(["-c", "sleep 30"]);
        let mut child = cmd.spawn().expect("/bin/sh 를 띄운다");
        let pid = child.id().expect("돌고 있는 프로세스의 pid");
        assert!(pid > 1, "{pid}");
        tokio::time::sleep(Duration::from_millis(200)).await;
        tokio::task::spawn_blocking(move || kill_tree_blocking(pid))
            .await
            .unwrap();
        let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .expect("그룹 종료 신호를 받고 5초 안에 끝난다")
            .unwrap();
        // 스스로 0 이 아닌 코드로 끝난 것(sleep 을 못 찾음 등)이 아니라 보낸 SIGTERM 으로 끝났는지 본다.
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(status.signal(), Some(libc::SIGTERM), "{status:?}");
    }

    /// SIGTERM 을 무시하는 프로세스도 유예가 지나면 끝낸다. 무시하지 않으면 유예를 다 기다리지 않는다.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn cancel_forces_processes_that_ignore_sigterm() {
        use std::os::unix::process::ExitStatusExt;
        let tmp = temp("ignore-term");
        let mut cmd = base_command(Path::new("/bin/sh"), None, None);
        cmd.args([
            "-c",
            "trap '' TERM; echo > ready; while :; do sleep 1; done",
        ])
        .current_dir(&tmp);
        let mut child = cmd.spawn().expect("/bin/sh 를 띄운다");
        let pid = child.id().expect("돌고 있는 프로세스의 pid");
        assert!(pid > 1, "{pid}");
        for _ in 0..200 {
            if tmp.join("ready").exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(tmp.join("ready").exists());
        let kill = tokio::task::spawn_blocking(move || {
            kill_trees_blocking(&[pid], Duration::from_millis(300))
        });
        let status = tokio::time::timeout(Duration::from_secs(20), child.wait())
            .await
            .expect("강제로 끝낸다")
            .unwrap();
        kill.await.unwrap();
        assert_eq!(status.signal(), Some(libc::SIGKILL), "{status:?}");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn endless_lines_are_cut_and_nothing_is_lost() {
        let mut got = Vec::new();
        pump_lines_up_to(&b"abcdefgh\n\nxy\r\nend"[..], 5, |l| got.push(l)).await;
        assert_eq!(got, ["abcde", "fgh", "", "xy", "end"]);
    }

    /// 로그인 확인: 종료 코드와 표준 출력을 그대로 돌려준다 (해석은 프런트). git 은 이 저장소의 다른 테스트에도
    /// 필요해 늘 있다.
    #[tokio::test(flavor = "multi_thread")]
    async fn auth_status_reports_the_exit_code_and_stdout() {
        let exe =
            tools::resolve_executable("git", None, None).expect("이 테스트에는 git 이 필요하다");
        let ok = auth_status(&exe, &["--version".into()], None)
            .await
            .unwrap();
        assert_eq!(ok.code, Some(0));
        assert!(ok.stdout.starts_with("git version"), "{}", ok.stdout);
        let failed = auth_status(&exe, &["no-such-subcommand-xyz".into()], None)
            .await
            .unwrap();
        assert_ne!(failed.code, Some(0));
        assert_eq!(
            serde_json::to_value(&ok).unwrap(),
            serde_json::json!({ "code": 0, "stdout": ok.stdout })
        );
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

    /// 테스트는 기다리기(git) 전에 실행 id 를 잡는다 — 그 사이 눌린 중지·새로고침을 이 실행으로 알아보고, 띄우면
    /// 바로 끝낸다. 설치 목록에는 없고, 못 띄우면 자리를 푼다.
    #[test]
    fn test_runs_are_known_before_they_spawn() {
        let runs = Runs::default();
        runs.claim("t1", Some("page-a".into()));
        runs.claim("t2", Some("page-a".into()));
        assert!(runs.installs().is_empty());
        assert_eq!(runs.mark_cancelled("t1"), Some(None), "중지가 닿는다");
        assert!(
            runs.attach("t1".into(), Some(7), None)
                .load(Ordering::SeqCst),
            "띄우자마자 끝낸다"
        );
        // t1 의 pid 7 은 꾸며 낸 값이다 — 아래 cancel_others 가 실제 프로세스(그룹)에 신호를 보내지 않게 먼저 푼다.
        runs.remove("t1");
        runs.cancel_others("page-b");
        assert!(
            runs.inner.lock().unwrap()["t2"]
                .cancelled
                .load(Ordering::SeqCst),
            "새로고침한 화면이 이전 화면의 테스트를 멈춘다"
        );
        runs.remove("t2");
        assert_eq!(runs.mark_cancelled("t2"), None);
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
