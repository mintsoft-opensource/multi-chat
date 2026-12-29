mod attachments;
mod history;
mod i18n;
mod paths;
mod runner;
mod secrets;
mod tools;
mod workspace;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    // 자동 업데이트(GitHub 릴리스의 latest.json 확인·설치)와 설치 뒤 다시 띄우기, 답변이 끝났다는 OS 알림 — 데스크톱에서만.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init());
    builder
        .manage(runner::Runs::default())
        .setup(|app| {
            tools::load_shell_path(app.path().home_dir().ok());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            runner::detect_agents,
            runner::agent_auth_status,
            runner::run_process,
            runner::run_install,
            runner::workspace_test,
            runner::running_installs,
            runner::cancel_run,
            runner::cancel_stale_runs,
            runner::prepare_update,
            runner::default_cwd,
            runner::platform,
            secrets::secret_status,
            secrets::set_secret,
            secrets::delete_secret,
            paths::classify_paths,
            history::save_chat,
            history::load_chat,
            history::delete_chats,
            history::search_chats,
            history::export_markdown,
            i18n::set_locale,
            workspace::workspace_probe,
            workspace::workspace_prepare,
            workspace::workspace_link,
            workspace::workspace_capture,
            workspace::workspace_settle,
            workspace::workspace_diff,
            workspace::workspace_apply,
            workspace::workspace_unapply,
            workspace::workspace_compare,
            workspace::workspace_sync,
            workspace::workspace_remove,
            workspace::workspace_copies,
            attachments::attachments_dir,
            attachments::attach_files,
            attachments::save_pasted_image,
            attachments::discard_attachments,
            attachments::attachments_sweep,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<runner::Runs>().kill_all();
                // 앱 데이터 폴더에 원래 폴더로 가는 연결을 남기지 않는다 — Windows 제거 프로그램의 앱 데이터 삭제가
                // 그 연결을 따라 들어가지 않게 (workspace::unlink_on_exit).
                workspace::unlink_on_exit(app);
            }
        });
}
