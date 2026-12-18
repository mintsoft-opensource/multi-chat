//! 대화 기록을 앱 데이터 폴더(`<app data>/history/<chat id>.json`)에 저장한다.
//!
//! 사용자 프로젝트 폴더에는 아무것도 만들지 않는다. 본문 형식은 프론트엔드가 정하고(JSON 문자열),
//! 여기서는 안전한 파일 이름 검증과 원자적 쓰기(임시 파일 → 바꿔치기)만 맡는다.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

/// 대화 id 규칙: 영문·숫자·하이픈·밑줄, 1~64자 (경로 조작 방지).
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn file_of(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err(format!("대화 id 가 올바르지 않습니다: {id}"));
    }
    Ok(dir.join(format!("{id}.json")))
}

/// 임시 파일에 다 쓴 뒤 바꿔치기한다 — 쓰는 도중 앱이 꺼져도 이전 파일이 깨지지 않는다.
pub fn save_in(dir: &Path, id: &str, body: &str) -> Result<(), String> {
    let path = file_of(dir, id)?;
    fs::create_dir_all(dir).map_err(|e| format!("기록 폴더를 만들 수 없습니다: {e}"))?;
    // 임시 파일 이름은 쓰기마다 다르게 — 새로고침 직후 두 화면이 같은 대화를 거의 동시에 써도 섞이지 않는다.
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!("{id}.json.{}-{nonce}.tmp", std::process::id()));
    let write = || -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(body.as_bytes())?;
        f.sync_all()?;
        drop(f);
        // Windows 에서도 기존 파일을 바꿔치기한다 (MOVEFILE_REPLACE_EXISTING).
        // 백신·색인기가 방금 쓴 파일을 잠깐 열고 있으면 거부될 수 있어 짧게 몇 번 다시 시도한다.
        let mut last = None;
        for wait_ms in [0u64, 50, 100, 200] {
            if wait_ms > 0 {
                std::thread::sleep(std::time::Duration::from_millis(wait_ms));
            }
            match fs::rename(&tmp, &path) {
                Ok(()) => return Ok(()),
                // ERROR_ACCESS_DENIED(→ PermissionDenied), ERROR_SHARING_VIOLATION(32), ERROR_LOCK_VIOLATION(33)
                Err(e)
                    if e.kind() == std::io::ErrorKind::PermissionDenied
                        || matches!(e.raw_os_error(), Some(32 | 33)) =>
                {
                    last = Some(e)
                }
                Err(e) => return Err(e),
            }
        }
        Err(last.unwrap_or_else(|| std::io::Error::other("rename failed")))
    };
    write().map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("대화를 저장하지 못했습니다: {e}")
    })
}

pub fn load_in(dir: &Path, id: &str) -> Result<Option<String>, String> {
    let path = file_of(dir, id)?;
    match fs::read_to_string(&path) {
        Ok(body) => Ok(Some(body)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("대화를 읽지 못했습니다: {e}")),
    }
}

/// 하나를 못 지워도 나머지는 지우고, 첫 오류를 돌려준다.
pub fn delete_in(dir: &Path, ids: &[String]) -> Result<(), String> {
    let mut first = None;
    for id in ids {
        let result = file_of(dir, id).and_then(|path| match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("대화를 지우지 못했습니다: {e}")),
        });
        if let Err(e) = result {
            first.get_or_insert(e);
        }
    }
    first.map_or(Ok(()), Err)
}

fn history_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join("history"))
        .map_err(|e| format!("앱 데이터 폴더를 찾을 수 없습니다: {e}"))
}

#[tauri::command(async)]
pub fn save_chat(app: AppHandle, id: String, body: String) -> Result<(), String> {
    save_in(&history_dir(&app)?, &id, &body)
}

#[tauri::command(async)]
pub fn load_chat(app: AppHandle, id: String) -> Result<Option<String>, String> {
    load_in(&history_dir(&app)?, &id)
}

#[tauri::command(async)]
pub fn delete_chats(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    delete_in(&history_dir(&app)?, &ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "multi-chat-history-test-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn ids_are_validated() {
        assert!(valid_id("0f8c-4a1e_b2"));
        assert!(!valid_id(""));
        assert!(!valid_id("../secret"));
        assert!(!valid_id("a/b"));
        assert!(!valid_id("a.json"));
        assert!(!valid_id(&"x".repeat(65)));
    }

    #[test]
    fn save_load_overwrite_delete() {
        let dir = temp_dir("roundtrip");
        assert_eq!(load_in(&dir, "c1").unwrap(), None); // 폴더가 없어도 '없음'
        save_in(&dir, "c1", "{\"v\":1}").unwrap();
        assert_eq!(load_in(&dir, "c1").unwrap().as_deref(), Some("{\"v\":1}"));
        save_in(&dir, "c1", "{\"v\":2}").unwrap(); // 바꿔치기
        assert_eq!(load_in(&dir, "c1").unwrap().as_deref(), Some("{\"v\":2}"));
        assert!(!dir.join("c1.json.tmp").exists(), "임시 파일이 남지 않는다");
        delete_in(&dir, &["c1".into(), "never-saved".into()]).unwrap(); // 없는 것은 무시
        assert_eq!(load_in(&dir, "c1").unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bad_ids_never_touch_the_disk() {
        let dir = temp_dir("bad");
        assert!(save_in(&dir, "../escape", "x").is_err());
        assert!(load_in(&dir, "..\\escape").is_err());
        assert!(delete_in(&dir, &["a/b".into()]).is_err());
        assert!(!dir.exists());
    }

    #[test]
    fn delete_keeps_going_after_a_failure() {
        let dir = temp_dir("partial");
        save_in(&dir, "good", "x").unwrap();
        assert!(delete_in(&dir, &["a/b".into(), "good".into()]).is_err());
        assert_eq!(load_in(&dir, "good").unwrap(), None);
        // 저장 뒤 임시 파일이 남지 않는다
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&dir);
    }
}
