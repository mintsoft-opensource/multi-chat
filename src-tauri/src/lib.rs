mod history;
mod i18n;
mod paths;
mod runner;
mod secrets;
mod tools;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    // 자동 업데이트(GitHub 릴리스의 latest.json 확인·설치)와 설치 뒤 다시 띄우기 — 데스크톱에서만.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());
    builder
        .manage(runner::Runs::default())
        .invoke_handler(tauri::generate_handler![
            runner::detect_agents,
            runner::run_process,
            runner::run_install,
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
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<runner::Runs>().kill_all();
            }
        });
}
