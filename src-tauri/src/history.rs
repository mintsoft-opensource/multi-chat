//! 대화 기록을 앱 데이터 폴더(`<app data>/history/<chat id>.json`)에 저장한다.
//!
//! 사용자 프로젝트 폴더에는 아무것도 만들지 않는다. 본문 형식은 프론트엔드가 정하고(JSON 문자열),
//! 여기서는 안전한 파일 이름 검증과 원자적 쓰기(임시 파일 → 바꿔치기)만 맡는다.
//! 대화 본문 검색과 마크다운 내보내기(저장 창도 여기서 띄워, 사용자가 고른 경로에만 쓴다)도 여기서 한다.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

use crate::i18n::{tr, trf};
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
        return Err(trf!(
            "대화 id 가 올바르지 않습니다: {id}",
            "Invalid chat id: {id}"
        ));
    }
    Ok(dir.join(format!("{id}.json")))
}

/// 임시 파일 이름 꼬리 — 쓰기마다 다르게 해서, 새로고침 직후 두 화면이 같은 파일을 거의 동시에 써도 섞이지 않는다.
fn tmp_suffix() -> String {
    let nonce = SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{nonce}", std::process::id())
}

/// `tmp` 에 다 쓴 뒤 `path` 로 바꿔치기한다 — 쓰는 도중 앱이 꺼져도 이전 파일이 깨지지 않는다.
/// 실패하면 임시 파일을 지운다.
fn write_atomic(tmp: &Path, path: &Path, body: &str) -> std::io::Result<()> {
    let write = || -> std::io::Result<()> {
        let mut f = fs::File::create(tmp)?;
        f.write_all(body.as_bytes())?;
        f.sync_all()?;
        drop(f);
        // 덮어쓰는 파일의 권한은 그대로 둔다 (바꿔치기한 새 파일이 기본 권한으로 바뀌지 않게).
        #[cfg(unix)]
        if let Ok(meta) = fs::metadata(path) {
            fs::set_permissions(tmp, meta.permissions())?;
        }
        // Windows 에서도 기존 파일을 바꿔치기한다 (MOVEFILE_REPLACE_EXISTING).
        // 백신·색인기가 방금 쓴 파일을 잠깐 열고 있으면 거부될 수 있어 짧게 몇 번 다시 시도한다.
        let mut last = None;
        for wait_ms in [0u64, 50, 100, 200] {
            if wait_ms > 0 {
                std::thread::sleep(std::time::Duration::from_millis(wait_ms));
            }
            match fs::rename(tmp, path) {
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
    write().inspect_err(|_| {
        let _ = fs::remove_file(tmp);
    })
}

/// 임시 파일에 다 쓴 뒤 바꿔치기한다 — 쓰는 도중 앱이 꺼져도 이전 파일이 깨지지 않는다.
pub fn save_in(dir: &Path, id: &str, body: &str) -> Result<(), String> {
    let path = file_of(dir, id)?;
    fs::create_dir_all(dir).map_err(|e| {
        trf!(
            "기록 폴더를 만들 수 없습니다: {e}",
            "Couldn't create the history folder: {e}"
        )
    })?;
    let tmp = dir.join(format!("{id}.json.{}.tmp", tmp_suffix()));
    write_atomic(&tmp, &path, body).map_err(|e| {
        trf!(
            "대화를 저장하지 못했습니다: {e}",
            "Couldn't save the chat: {e}"
        )
    })
}

pub fn load_in(dir: &Path, id: &str) -> Result<Option<String>, String> {
    let path = file_of(dir, id)?;
    match fs::read_to_string(&path) {
        Ok(body) => Ok(Some(body)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(trf!(
            "대화를 읽지 못했습니다: {e}",
            "Couldn't read the chat: {e}"
        )),
    }
}

/// 하나를 못 지워도 나머지는 지우고, 첫 오류를 돌려준다.
pub fn delete_in(dir: &Path, ids: &[String]) -> Result<(), String> {
    let mut first = None;
    for id in ids {
        let result = file_of(dir, id).and_then(|path| match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(trf!(
                "대화를 지우지 못했습니다: {e}",
                "Couldn't delete the chat: {e}"
            )),
        });
        if let Err(e) = result {
            first.get_or_insert(e);
        }
    }
    first.map_or(Ok(()), Err)
}

/// 대화 본문 검색 결과 — 일치한 곳 앞뒤를 잘라 낸 한 줄.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatHit {
    pub id: String,
    pub snippet: String,
}

/// 일치 위치 앞뒤로 남기는 글자 수 (화면 쪽 `snippetAround` 와 같은 규칙).
const SNIPPET_PAD: usize = 40;

/// 검색에 쓰는 대화 파일의 일부. 질문·답변·표시말만 읽고, 나머지(출력 기록 배열 등)는 값으로 만들지 않고 건너뛴다.
#[derive(Deserialize)]
struct SearchFile {
    #[serde(default)]
    conversations: BTreeMap<String, SearchConversation>,
}

#[derive(Deserialize)]
struct SearchConversation {
    #[serde(default)]
    turns: Vec<SearchTurn>,
}

#[derive(Deserialize)]
struct SearchTurn {
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    text: Option<String>,
    /// 앱이 만든 긴 프롬프트(합쳐 정리하기) 대신 화면에 보이는 표시말.
    #[serde(default)]
    label: Option<String>,
    /// 붙인 파일 — 파일 이름으로도 대화를 찾게.
    #[serde(default)]
    attachments: Vec<AttName>,
}

#[derive(Deserialize)]
struct AttName {
    #[serde(default)]
    name: Option<String>,
}

/// 대화 파일(JSON)에서 질문·답변 글(과 첨부 파일 이름)만 모아 한 덩어리로 잇는다. 형식이 다르면 None.
fn searchable_text(body: &str) -> Option<String> {
    let parsed: SearchFile = serde_json::from_str(body).ok()?;
    let mut parts = Vec::new();
    for conversation in parsed.conversations.values() {
        for turn in &conversation.turns {
            if let Some(label) = &turn.label {
                parts.push(label.as_str());
            }
            parts.push(turn.prompt.as_deref().unwrap_or(""));
            parts.push(turn.text.as_deref().unwrap_or(""));
            parts.extend(turn.attachments.iter().filter_map(|a| a.name.as_deref()));
        }
    }
    Some(parts.join("\n"))
}

/// `text` 에서 `needle`(소문자로 바꾼 글자들)을 대소문자 구분 없이 찾아, 일치한 곳 앞뒤
/// `SNIPPET_PAD` 글자를 한 줄로 잘라 낸다 (공백은 한 칸으로, 잘린 쪽에는 "…").
fn snippet_of(text: &str, needle: &[char]) -> Option<String> {
    if needle.is_empty() {
        return None;
    }
    let chars: Vec<char> = text.chars().collect();
    // 소문자로 바꾸면 글자 수가 늘어나는 문자도 있어(예: 'İ'), 바꾼 글자마다 원래 글자 위치를 적어 둔다.
    let mut lower = Vec::with_capacity(chars.len());
    let mut origin = Vec::with_capacity(chars.len());
    for (i, c) in chars.iter().enumerate() {
        for l in c.to_lowercase() {
            lower.push(l);
            origin.push(i);
        }
    }
    let at = lower.windows(needle.len()).position(|w| w == needle)?;
    let (hit_start, hit_end) = (origin[at], origin[at + needle.len() - 1] + 1);
    let start = hit_start.saturating_sub(SNIPPET_PAD);
    let end = (hit_end + SNIPPET_PAD).min(chars.len());
    let body = chars[start..end].iter().collect::<String>();
    let body = body.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(format!(
        "{}{body}{}",
        if start > 0 { "…" } else { "" },
        if end < chars.len() { "…" } else { "" }
    ))
}

/// 저장된 대화 파일(`<id>.json`)들의 질문·답변 본문에서 `query` 를 찾는다.
/// 최근에 저장한 대화부터 최대 `limit` 개. 읽을 수 없거나 깨진 파일은 조용히 건너뛴다.
pub fn search_in(dir: &Path, query: &str, limit: usize) -> Result<Vec<ChatHit>, String> {
    let needle: Vec<char> = query.trim().chars().flat_map(char::to_lowercase).collect();
    if needle.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(trf!(
                "대화 기록 폴더를 읽지 못했습니다: {e}",
                "Couldn't read the chat history folder: {e}"
            ));
        }
    };
    // 임시 파일(.tmp)·다른 파일은 제외하고 올바른 id 의 `.json` 만.
    let mut files: Vec<(Option<SystemTime>, String, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let id = name.to_str()?.strip_suffix(".json")?;
            if !valid_id(id) {
                return None;
            }
            let meta = entry.metadata().ok().filter(fs::Metadata::is_file)?;
            Some((meta.modified().ok(), id.to_string(), entry.path()))
        })
        .collect();
    // 최근에 고친 파일부터 (시각을 모르면 맨 뒤로).
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let mut hits = Vec::new();
    for (_, id, path) in files {
        let Some(text) = fs::read_to_string(&path)
            .ok()
            .and_then(|body| searchable_text(&body))
        else {
            continue;
        };
        if let Some(snippet) = snippet_of(&text, &needle) {
            hits.push(ChatHit { id, snippet });
            if hits.len() >= limit {
                break;
            }
        }
    }
    Ok(hits)
}

fn is_md(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md"))
}

/// 대화를 마크다운 파일로 쓴다. 경로는 사용자가 저장 창에서 고른 것 — `.md` 파일만 받는다.
/// (리눅스 저장 창은 확장자를 붙여 주지 않을 수 있다. 몰래 붙이면 같은 이름 파일의 덮어쓰기 확인을 건너뛰게 되므로
/// 붙이지 않고 붙여 달라고 알린다.)
/// 고른 경로가 심볼릭 링크면 링크를 일반 파일로 바꿔치지 않고 링크가 가리키는 파일에 쓴다 — 그 파일도 `.md` 여야 한다.
pub fn export_in(path: &Path, body: &str) -> Result<(), String> {
    if !is_md(path) {
        return Err(tr("이름 끝에 .md 를 붙여 주세요", "Add .md to the file name").into());
    }
    // 상대 경로는 앱 실행 폴더 기준이 되어 엉뚱한 곳에 쓰이므로 받지 않는다 (저장 창은 늘 절대 경로를 준다).
    if !path.is_absolute() {
        return Err(trf!(
            "저장 경로가 올바르지 않습니다: {}",
            "Invalid save path: {}",
            path.display()
        ));
    }
    let target = match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            let real = fs::canonicalize(path).map_err(|e| {
                trf!(
                    "링크가 가리키는 파일을 찾지 못했습니다: {e}",
                    "Couldn't find the file the link points to: {e}"
                )
            })?;
            if !is_md(&real) {
                return Err(tr(
                    "링크가 가리키는 파일이 .md 파일이 아니라 저장하지 않았습니다",
                    "The link doesn't point to a .md file, so nothing was saved",
                )
                .into());
            }
            real
        }
        _ => path.to_path_buf(),
    };
    let (Some(dir), Some(name)) = (target.parent(), target.file_name()) else {
        return Err(trf!(
            "저장 경로가 올바르지 않습니다: {}",
            "Invalid save path: {}",
            path.display()
        ));
    };
    let tmp = dir.join(format!(".{}.{}.tmp", name.to_string_lossy(), tmp_suffix()));
    write_atomic(&tmp, &target, body).map_err(|e| {
        trf!(
            "마크다운 파일을 저장하지 못했습니다: {e}",
            "Couldn't save the Markdown file: {e}"
        )
    })
}

pub(crate) fn history_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join("history"))
        .map_err(|e| {
            trf!(
                "앱 데이터 폴더를 찾을 수 없습니다: {e}",
                "Couldn't find the app data folder: {e}"
            )
        })
}

#[tauri::command(async)]
pub fn save_chat(app: AppHandle, id: String, body: String) -> Result<(), String> {
    save_in(&history_dir(&app)?, &id, &body)
}

#[tauri::command(async)]
pub fn load_chat(app: AppHandle, id: String) -> Result<Option<String>, String> {
    load_in(&history_dir(&app)?, &id)
}

/// 대화 파일에 적힌 첨부 파일 경로 — 어디에 있든 `"attachments"` 배열 안 객체의 `"path"` 문자열.
fn attachment_paths(body: &str) -> Vec<String> {
    fn walk(value: &serde_json::Value, out: &mut Vec<String>) {
        match value {
            serde_json::Value::Object(map) => {
                for (k, child) in map {
                    if k == "attachments"
                        && let serde_json::Value::Array(items) = child
                    {
                        out.extend(
                            items
                                .iter()
                                .filter_map(|item| item.get("path")?.as_str())
                                .map(str::to_string),
                        );
                    }
                    walk(child, out);
                }
            }
            serde_json::Value::Array(items) => items.iter().for_each(|item| walk(item, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(body) {
        walk(&value, &mut out);
    }
    out
}

/// 대화 파일들을 지우고, 지운 대화가 붙인 첨부 파일(앱 첨부 폴더에 복사해 둔 것)도 지운다.
/// 대화 파일을 못 지웠으면 그 대화의 첨부는 남긴다. 첨부 폴더 밖의 경로는 건드리지 않는다.
/// 하나를 못 지워도 나머지는 지우고, 첫 오류를 돌려준다.
fn delete_with_attachments(
    dir: &Path,
    attachments: Option<&Path>,
    ids: &[String],
) -> Result<(), String> {
    let mut first = None;
    for id in ids {
        // 대화 파일을 지우기 전에 첨부 경로를 읽어 둔다.
        let paths = load_in(dir, id)
            .ok()
            .flatten()
            .map(|body| attachment_paths(&body))
            .unwrap_or_default();
        match delete_in(dir, std::slice::from_ref(id)) {
            Ok(()) => {
                if let Some(root) = attachments {
                    crate::attachments::discard_in(root, &paths);
                }
            }
            Err(e) => {
                first.get_or_insert(e);
            }
        }
    }
    first.map_or(Ok(()), Err)
}

#[tauri::command(async)]
pub fn delete_chats(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    let dir = history_dir(&app)?;
    let attachments = crate::attachments::root_dir(&app).ok();
    delete_with_attachments(&dir, attachments.as_deref(), &ids)
}

#[tauri::command(async)]
pub fn search_chats(app: AppHandle, query: String, limit: usize) -> Result<Vec<ChatHit>, String> {
    search_in(&history_dir(&app)?, &query, limit)
}

/// 저장 창을 띄워(메인 스레드를 막지 않는다) 고른 경로에 마크다운을 쓴다. 고른 경로를 돌려주고, 취소하면 None.
/// 화면(JS)은 경로를 넘기지 않는다 — 아무 경로에나 쓰게 하는 통로를 두지 않으려고.
#[tauri::command]
pub async fn export_markdown(
    window: tauri::Window,
    default_name: String,
    body: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dialog = window
        .dialog()
        .file()
        .add_filter("Markdown", &["md"])
        .set_file_name(default_name);
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);
    dialog.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    let Some(picked) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| {
        trf!(
            "저장 경로가 올바르지 않습니다: {e}",
            "Invalid save path: {e}"
        )
    })?;
    tauri::async_runtime::spawn_blocking(move || {
        export_in(&path, &body).map(|()| Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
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

    #[test]
    fn deleting_chats_discards_their_attachments_inside_the_root_only() {
        let dir = temp_dir("attachments");
        let root = dir.join("attachments");
        fs::create_dir_all(root.join("aaaaaaaaaaaa")).unwrap();
        fs::create_dir_all(root.join("bbbbbbbbbbbb")).unwrap();
        let inside = root.join("aaaaaaaaaaaa").join("a.png");
        let nested = root.join("bbbbbbbbbbbb").join("b.txt");
        let outside = dir.join("user.txt");
        for f in [&inside, &nested, &outside] {
            fs::write(f, "x").unwrap();
        }
        let body = serde_json::json!({
            "conversations": { "claude": { "turns": [
                { "prompt": "p", "attachments": [ { "path": inside }, { "path": outside }, { "name": "no path" } ] },
                { "deep": { "attachments": [ { "path": nested } ] } }
            ] } },
            "attachments": "not an array"
        })
        .to_string();
        assert_eq!(attachment_paths(&body).len(), 3);
        save_in(&dir, "chat", &body).unwrap();
        save_in(&dir, "other", "{ broken").unwrap(); // 깨진 파일도 대화는 지운다

        delete_with_attachments(&dir, Some(&root), &["chat".into(), "other".into()]).unwrap();
        assert!(!inside.exists());
        assert!(!nested.exists());
        assert!(!root.join("aaaaaaaaaaaa").exists());
        assert!(outside.exists(), "첨부 폴더 밖의 파일은 지우지 않는다");
        assert_eq!(load_in(&dir, "chat").unwrap(), None);
        assert_eq!(load_in(&dir, "other").unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 대화 파일을 못 지우면(다른 프로그램이 지우기를 막고 열어 둔 경우) 그 대화의 첨부도 남긴다.
    #[cfg(windows)]
    #[test]
    fn attachments_stay_when_the_chat_file_cannot_be_deleted() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("attachments-locked");
        let root = dir.join("attachments");
        fs::create_dir_all(root.join("cccccccccccc")).unwrap();
        let kept = root.join("cccccccccccc").join("c.png");
        let gone = root.join("cccccccccccc").join("d.png");
        fs::write(&kept, "x").unwrap();
        fs::write(&gone, "x").unwrap();
        let body = |p: &Path| {
            serde_json::json!({ "turns": [{ "attachments": [{ "path": p }] }] }).to_string()
        };
        save_in(&dir, "locked", &body(&kept)).unwrap();
        save_in(&dir, "free", &body(&gone)).unwrap();
        // 읽기만 함께 허용하고 지우기는 막는다 (FILE_SHARE_READ = 1).
        let hold = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(dir.join("locked.json"))
            .unwrap();
        let ids = ["locked".to_string(), "free".to_string()];
        assert!(delete_with_attachments(&dir, Some(&root), &ids).is_err());
        assert!(kept.exists(), "지우지 못한 대화의 첨부는 남는다");
        assert!(!gone.exists());
        assert_eq!(load_in(&dir, "free").unwrap(), None);
        drop(hold);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 화면 쪽 `serializeChat` 과 같은 모양의 대화 파일 본문.
    fn chat_json(turns: &[(&str, &str)]) -> String {
        let turns: Vec<_> = turns
            .iter()
            .map(|(p, t)| serde_json::json!({ "id": "t", "agentId": "claude", "prompt": p, "text": t, "raw": [] }))
            .collect();
        serde_json::json!({
            "format": 1,
            "savedAt": 0,
            "cwd": null,
            "conversations": { "claude": { "sessionId": null, "turns": turns } },
            "rounds": [],
            "roundSeq": 0,
        })
        .to_string()
    }

    /// 파일 수정 시각을 정해 둔다 (최근 순 정렬 검사용).
    fn touch_at(dir: &Path, id: &str, secs_ago: u64) {
        let at = SystemTime::now() - std::time::Duration::from_secs(secs_ago);
        fs::File::options()
            .write(true)
            .open(dir.join(format!("{id}.json")))
            .unwrap()
            .set_modified(at)
            .unwrap();
    }

    #[test]
    fn search_matches_prompts_and_answers_case_insensitively() {
        let dir = temp_dir("search");
        save_in(
            &dir,
            "en",
            &chat_json(&[("How do I Parse JSON?", "Use serde.")]),
        )
        .unwrap();
        save_in(&dir, "ko", &chat_json(&[("질문", "한국어 답변에서 찾기")])).unwrap();
        save_in(&dir, "none", &chat_json(&[("other", "nothing here")])).unwrap();

        let hits = search_in(&dir, "parse json", 10).unwrap();
        assert_eq!(
            hits,
            vec![ChatHit {
                id: "en".into(),
                snippet: "How do I Parse JSON? Use serde.".into()
            }]
        );
        let hits = search_in(&dir, "  SERDE ", 10).unwrap(); // 앞뒤 공백 무시, 답변 본문도 찾는다
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "en");
        let hits = search_in(&dir, "답변에서", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "ko");
        assert!(search_in(&dir, "없는 말", 10).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_orders_newest_first_and_stops_at_limit() {
        let dir = temp_dir("search-order");
        for (id, ago) in [("old", 300), ("new", 10), ("mid", 100)] {
            save_in(&dir, id, &chat_json(&[("공통 단어", "")])).unwrap();
            touch_at(&dir, id, ago);
        }
        let ids = |hits: Vec<ChatHit>| hits.into_iter().map(|h| h.id).collect::<Vec<_>>();
        assert_eq!(
            ids(search_in(&dir, "공통", 10).unwrap()),
            ["new", "mid", "old"]
        );
        assert_eq!(ids(search_in(&dir, "공통", 2).unwrap()), ["new", "mid"]);
        assert!(search_in(&dir, "공통", 0).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_skips_blank_queries_and_foreign_or_broken_files() {
        let dir = temp_dir("search-skip");
        assert!(search_in(&dir, "x", 10).unwrap().is_empty()); // 폴더가 없어도 빈 결과
        save_in(&dir, "good", &chat_json(&[("needle", "")])).unwrap();
        fs::write(dir.join("broken.json"), "{ not json needle").unwrap();
        fs::write(dir.join("good.json.1-2.tmp"), chat_json(&[("needle", "")])).unwrap();
        fs::write(dir.join("bad.id.json"), chat_json(&[("needle", "")])).unwrap();
        fs::write(dir.join("notes.txt"), "needle").unwrap();
        fs::create_dir(dir.join("folder.json")).unwrap();

        let hits = search_in(&dir, "NEEDLE", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "good");
        assert!(search_in(&dir, "", 10).unwrap().is_empty());
        assert!(search_in(&dir, " \n\t", 10).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn snippets_cut_on_char_boundaries_and_collapse_whitespace() {
        let needle = |q: &str| q.chars().flat_map(char::to_lowercase).collect::<Vec<_>>();
        // 앞뒤로 40자씩만 남기고, 잘린 쪽에 "…"
        let text = format!("{}찾을말{}", "가".repeat(100), "나".repeat(100));
        assert_eq!(
            snippet_of(&text, &needle("찾을말")).unwrap(),
            format!("…{}찾을말{}…", "가".repeat(40), "나".repeat(40))
        );
        // 잘리지 않으면 "…" 없이, 줄바꿈·연속 공백은 한 칸으로
        assert_eq!(
            snippet_of("  첫 줄\n\n둘째   줄 Hit  ", &needle("hit")).unwrap(),
            "첫 줄 둘째 줄 Hit"
        );
        // 소문자로 바꾸면 길어지는 글자('İ' → 2글자)가 앞에 있어도 원래 위치로 자른다
        assert_eq!(
            snippet_of("İstanbul ABC", &needle("abc")).unwrap(),
            "İstanbul ABC"
        );
        assert_eq!(snippet_of("abc", &needle("abcd")), None);
        assert_eq!(snippet_of("abc", &[]), None);
    }

    #[test]
    fn search_reads_only_prompts_answers_and_labels() {
        let dir = temp_dir("search-typed");
        // 출력 기록 배열 등 다른 필드는 무엇이든 건너뛴다. 값이 빈(null) 필드도 깨진 파일로 보지 않는다.
        let body = serde_json::json!({
            "format": 1,
            "conversations": {
                "a": { "turns": [{ "prompt": null, "text": "본문", "raw": [1, {"x": [2, 3]}], "stderr": ["e"] }] },
                "b": { "sessionId": "s", "turns": [{ "prompt": "합친 긴 프롬프트", "label": "합쳐 정리하기: 표시말", "text": "" }] },
                "c": {}
            },
            "rounds": [{ "id": "r", "agentIds": ["a"] }]
        })
        .to_string();
        save_in(&dir, "typed", &body).unwrap();
        assert_eq!(search_in(&dir, "본문", 10).unwrap().len(), 1);
        assert_eq!(search_in(&dir, "표시말", 10).unwrap().len(), 1);
        assert!(search_in(&dir, "stderr", 10).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_finds_attachment_file_names() {
        let dir = temp_dir("search-attachments");
        let body = serde_json::json!({
            "conversations": { "claude": { "turns": [{
                "prompt": "이 파일 봐 줘",
                "text": "",
                "attachments": [
                    { "path": "C:/x/aaaaaaaaaaaa/Quarterly-Report.pdf", "name": "Quarterly-Report.pdf", "size": 1, "kind": "file" },
                    { "path": "C:/x/bbbbbbbbbbbb/no-name.png" }
                ]
            }] } }
        })
        .to_string();
        save_in(&dir, "att", &body).unwrap();
        save_in(&dir, "plain", &chat_json(&[("report 없음", "")])).unwrap();

        let hits = search_in(&dir, "quarterly-report", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "att");
        assert!(
            hits[0].snippet.contains("Quarterly-Report.pdf"),
            "{}",
            hits[0].snippet
        );
        // 경로(폴더 이름)는 검색 대상이 아니다
        assert!(search_in(&dir, "bbbbbbbbbbbb", 10).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_asks_for_the_md_extension() {
        let dir = temp_dir("export-ext");
        fs::create_dir_all(&dir).unwrap();
        let err = export_in(&dir.join("대화"), "x").unwrap_err();
        assert!(err.contains(".md"), "{err}");
        assert!(!dir.join("대화").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_writes_through_symlinks_to_md_files_only() {
        let dir = temp_dir("export-link");
        fs::create_dir_all(&dir).unwrap();
        let link = |target: &Path, at: &Path| {
            #[cfg(unix)]
            return std::os::unix::fs::symlink(target, at).is_ok();
            #[cfg(windows)]
            return std::os::windows::fs::symlink_file(target, at).is_ok();
        };
        let real = dir.join("real.md");
        fs::write(&real, "old").unwrap();
        let md_link = dir.join("link.md");
        if !link(&real, &md_link) {
            eprintln!("심볼릭 링크를 만들 수 없는 환경 (Windows 개발자 모드 꺼짐 등) — 건너뜀");
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        export_in(&md_link, "new").unwrap();
        assert!(
            fs::symlink_metadata(&md_link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "링크는 링크로 남는다"
        );
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");

        // .md 가 아닌 파일을 가리키는 링크로는 쓰지 않는다
        let secret = dir.join("secret.txt");
        fs::write(&secret, "keep").unwrap();
        let bad_link = dir.join("bad.md");
        assert!(link(&secret, &bad_link));
        assert!(export_in(&bad_link, "x").is_err());
        assert_eq!(fs::read_to_string(&secret).unwrap(), "keep");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn export_keeps_file_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("export-mode");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("a.md");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        export_in(&path, "new").unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_writes_markdown_files_only() {
        let dir = temp_dir("export");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("대화.MD"); // 확장자는 대소문자 구분 없이
        export_in(&path, "# 제목\n본문").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "# 제목\n본문");
        export_in(&path, "덮어쓰기").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "덮어쓰기");

        for bad in [dir.join("a.txt"), dir.join("a.md.exe"), dir.join("md")] {
            assert!(export_in(&bad, "x").is_err(), "{}", bad.display());
            assert!(!bad.exists());
        }
        assert!(export_in(Path::new("relative.md"), "x").is_err());
        assert!(!Path::new("relative.md").exists());
        // 없는 폴더에는 쓰지 않는다
        assert!(export_in(&dir.join("missing").join("a.md"), "x").is_err());
        // 임시 파일이 남지 않는다
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
