mod history;
mod paths;
mod runner;
mod secrets;
mod tools;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(runner::Runs::default())
        .invoke_handler(tauri::generate_handler![
            runner::detect_agents,
            runner::run_process,
            runner::run_install,
            runner::cancel_run,
            runner::cancel_stale_runs,
            runner::default_cwd,
            runner::platform,
            secrets::secret_status,
            secrets::set_secret,
            secrets::delete_secret,
            paths::classify_paths,
            history::save_chat,
            history::load_chat,
            history::delete_chats,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<runner::Runs>().kill_all();
            }
        });
}
