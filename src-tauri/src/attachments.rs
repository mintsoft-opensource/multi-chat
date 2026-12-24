//! 첨부 파일. 고른 파일·붙여 넣은 그림을 앱 폴더(`<app local data>/attachments`)로 복사해 둔다 —
//! 어느 CLI 에든 읽을 폴더 하나만 알려 주면 되도록. 파일마다 하위 폴더(`<무작위 12자리 16진수>/<원래 이름>`)를
//! 따로 써서 원래 이름을 지키면서도 이름이 겹치지 않는다.
//!
//! 지우기는 이 폴더 안의 파일만 한다 — 화면이 어떤 경로를 넘겨도 사용자 파일은 지우지 않는다.

use crate::i18n::{tr, trf};
use serde::Serialize;
use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

/// 파일 하나의 최대 크기 (20 MiB).
pub const MAX_BYTES: u64 = 20 * 1024 * 1024;
/// 어느 대화에도 쓰이지 않는 첨부 칸은 이보다 오래된 것만 지운다 — 막 첨부해 아직 대화 파일에 저장되기 전인
/// 것은 남긴다.
const SWEEP_AGE: Duration = Duration::from_secs(60 * 60);
/// 그림으로 보는 확장자.
const IMAGE_EXTS: [&str; 6] = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];
/// 붙여 넣은 그림으로 받는 확장자 (`x-ext` 머리글). 그 밖은 png.
const PASTE_EXTS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub path: String,
    pub name: String,
    pub size: u64,
    /// "image" | "file"
    pub kind: &'static str,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachResult {
    pub files: Vec<Attachment>,
    /// 첨부하지 못한 파일마다 한 줄 (파일 이름 포함).
    pub errors: Vec<String>,
}

pub fn root_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|d| d.join("attachments"))
        .map_err(|e| {
            trf!(
                "앱 데이터 폴더를 찾을 수 없습니다: {e}",
                "Couldn't find the app data folder: {e}"
            )
        })
}

fn kind_of(name: &str) -> &'static str {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if ext.is_some_and(|e| IMAGE_EXTS.contains(&e.as_str())) {
        "image"
    } else {
        "file"
    }
}

/// 무작위 12자리 16진수 — std 의 RandomState(프로세스마다 무작위 키) 해시에 시각·순번을 섞는다.
fn random_hex12() -> String {
    use std::hash::{BuildHasher, Hasher};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    h.write_u64(SEQ.fetch_add(1, Ordering::Relaxed));
    format!("{:012x}", h.finish() & 0xffff_ffff_ffff)
}

/// 파일 하나를 넣을 새 하위 폴더를 만든다 (이미 있는 이름이면 다른 이름으로).
fn new_slot(root: &Path) -> std::io::Result<PathBuf> {
    fs::create_dir_all(root)?;
    let mut last = None;
    for _ in 0..8 {
        let slot = root.join(random_hex12());
        match fs::create_dir(&slot) {
            Ok(()) => return Ok(slot),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => last = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("no free folder name")))
}

/// `name` 은 화면에 보일 원래 이름 (복사본 파일 이름과 다를 수 있다).
fn attachment(path: PathBuf, name: String, size: u64) -> Attachment {
    Attachment {
        kind: kind_of(&name),
        path: path.to_string_lossy().into_owned(),
        name,
        size,
    }
}

/// 복사본 파일 이름: 쉼표는 `_` 로 바꾼다 (Codex 가 `--image=` 값을 쉼표로 나눈다).
fn stored_name(name: &OsStr) -> OsString {
    match name.to_str() {
        Some(s) => s.replace(',', "_").into(),
        None => name.to_os_string(),
    }
}

fn too_big(name: &str) -> String {
    trf!(
        "20MB 를 넘는 파일은 첨부할 수 없습니다: {name}",
        "Files over 20 MB can't be attached: {name}"
    )
}

fn attach_one(root: &Path, src: &Path) -> Result<Attachment, String> {
    let name = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| src.display().to_string());
    let not_found = || trf!("파일을 찾지 못했습니다: {name}", "File not found: {name}");
    let (Some(file_name), Ok(meta)) = (src.file_name(), fs::metadata(src)) else {
        return Err(not_found());
    };
    if meta.is_dir() {
        return Err(trf!(
            "폴더는 첨부할 수 없습니다: {name}",
            "Folders can't be attached: {name}"
        ));
    }
    if !meta.is_file() {
        return Err(not_found());
    }
    if meta.len() > MAX_BYTES {
        return Err(too_big(&name));
    }
    let copy_err = |e: std::io::Error| {
        trf!(
            "파일을 복사하지 못했습니다: {name} ({e})",
            "Couldn't copy the file: {name} ({e})"
        )
    };
    let slot = new_slot(root).map_err(copy_err)?;
    let dest = slot.join(stored_name(file_name));
    // 확인한 뒤 복사하는 사이에 파일이 커졌을 수도 있어 한도 + 1 바이트까지만 읽고, 넘으면 버린다.
    let copy = || -> std::io::Result<u64> {
        let input = fs::File::open(src)?;
        let mut output = fs::File::create_new(&dest)?;
        std::io::copy(&mut input.take(MAX_BYTES + 1), &mut output)
    };
    let copied = copy().map_err(copy_err).and_then(|size| {
        if size > MAX_BYTES {
            Err(too_big(&name))
        } else {
            Ok(size)
        }
    });
    match copied {
        Ok(size) => Ok(attachment(dest, name, size)),
        Err(e) => {
            let _ = fs::remove_dir_all(&slot);
            Err(e)
        }
    }
}

/// 파일들을 첨부 폴더로 복사한다. 폴더·없는 파일·너무 큰 파일은 `errors` 에 적고 나머지는 계속한다.
fn attach_in(root: &Path, paths: &[String]) -> AttachResult {
    let mut result = AttachResult::default();
    for p in paths {
        match attach_one(root, Path::new(p)) {
            Ok(a) => result.files.push(a),
            Err(e) => result.errors.push(e),
        }
    }
    result
}

/// 받은 바이트를 `name` 으로 새 하위 폴더에 쓴다.
fn save_bytes_in(root: &Path, name: &str, bytes: &[u8]) -> Result<Attachment, String> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err(too_big(name));
    }
    let save_err = |e: std::io::Error| {
        trf!(
            "붙여 넣은 그림을 저장하지 못했습니다: {e}",
            "Couldn't save the pasted image: {e}"
        )
    };
    let slot = new_slot(root).map_err(save_err)?;
    let dest = slot.join(stored_name(name.as_ref()));
    if let Err(e) = fs::write(&dest, bytes) {
        let _ = fs::remove_dir_all(&slot);
        return Err(save_err(e));
    }
    Ok(attachment(dest, name.to_string(), bytes.len() as u64))
}

/// 1970-01-01 부터 센 날 수 → (년, 월, 일). (Howard Hinnant 의 civil_from_days)
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// `YYYYMMDD-HHMMSS` (UTC — 시간대 계산용 의존성을 더하지 않으려고).
fn utc_stamp(secs: u64) -> String {
    let (y, m, d) = civil_from_days((secs / 86_400) as i64);
    let rem = secs % 86_400;
    format!(
        "{y:04}{m:02}{d:02}-{:02}{:02}{:02}",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// 붙여 넣은 그림의 확장자 (`x-ext` 머리글). 모르는 값이면 png.
fn paste_ext(header: Option<&str>) -> String {
    header
        .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| PASTE_EXTS.contains(&e.as_str()))
        .unwrap_or_else(|| "png".into())
}

/// 첨부 폴더 안의 파일만 지운다 (그 파일의 빈 하위 폴더도). 밖을 가리키는 경로는 조용히 건너뛴다.
/// 지운 파일 수를 돌려준다.
pub fn discard_in(root: &Path, paths: &[String]) -> u32 {
    let Ok(root) = fs::canonicalize(root) else {
        return 0;
    };
    let mut removed = 0;
    for p in paths {
        // `..`·심볼릭 링크를 다 풀어 본 실제 위치로 판단한다.
        let Ok(real) = fs::canonicalize(p) else {
            continue;
        };
        if real == root || !real.starts_with(&root) || !real.is_file() {
            continue;
        }
        if fs::remove_file(&real).is_ok() {
            removed += 1;
        }
        if let Some(slot) = real.parent()
            && slot != root
            && slot.starts_with(&root)
        {
            let _ = fs::remove_dir(slot); // 비었을 때만 지워진다
        }
    }
    removed
}

/// 첨부 칸(slot) 폴더 이름인지 — `random_hex12` 가 만드는 12자리 16진수.
fn is_slot_name(name: &OsStr) -> bool {
    name.to_str()
        .is_some_and(|n| n.len() == 12 && n.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// 있는 데까지 실제 경로로 풀고 나머지를 붙인다 (파일이 지워졌어도 칸 폴더로 알아보게).
fn resolve(path: &Path) -> Option<PathBuf> {
    let mut rest = Vec::new();
    let mut cur = path;
    loop {
        if let Ok(real) = fs::canonicalize(cur) {
            return Some(rest.iter().rev().fold(real, |acc, name| acc.join(name)));
        }
        rest.push(cur.file_name()?.to_os_string());
        cur = cur.parent()?;
    }
}

/// `value` 가 첨부 폴더 안을 가리키는 경로면 그 칸 이름. `real_root` 는 `root` 의 실제 경로.
fn slot_of(value: &str, root: &Path, real_root: &Path) -> Option<OsString> {
    let path = Path::new(value);
    if !path.is_absolute() {
        return None;
    }
    let first = |p: &Path, base: &Path| match p.strip_prefix(base).ok()?.components().next()? {
        Component::Normal(name) => Some(name.to_os_string()),
        _ => None,
    };
    first(path, root).or_else(|| first(&resolve(path)?, real_root))
}

/// JSON 값 안의 모든 문자열 (어느 깊이·어느 필드든).
fn each_string(value: &serde_json::Value, f: &mut impl FnMut(&str)) {
    match value {
        serde_json::Value::String(s) => f(s),
        serde_json::Value::Array(items) => {
            for item in items {
                each_string(item, f);
            }
        }
        serde_json::Value::Object(map) => {
            for item in map.values() {
                each_string(item, f);
            }
        }
        _ => {}
    }
}

/// 대화 파일들(`history/<id>.json`)과 `keep` 이 가리키는 첨부 칸. 대화 파일을 하나라도 못 읽으면 Err.
fn used_slots(
    history: &Path,
    root: &Path,
    real_root: &Path,
    keep: &[String],
) -> Result<HashSet<OsString>, String> {
    let read_err = |e: String| {
        trf!(
            "대화 기록을 읽지 못해 쓰지 않는 첨부를 지우지 않았습니다: {e}",
            "Couldn't read the chat history, so unused attachments weren't deleted: {e}"
        )
    };
    let mut used = HashSet::new();
    let mut mark = |s: &str| {
        if let Some(slot) = slot_of(s, root, real_root) {
            used.insert(slot);
        }
    };
    for k in keep {
        mark(k);
    }
    // 폴더를 못 읽으면(목록 도중 실패 포함) 파일 이름을 알 수 없으니 폴더 경로를 넣는다.
    let folder_err = |e: std::io::Error| read_err(format!("{}: {e}", history.display()));
    let entries = match fs::read_dir(history) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(used),
        Err(e) => return Err(folder_err(e)),
    };
    for entry in entries {
        let entry = entry.map_err(folder_err)?;
        let name = entry.file_name();
        // 앱이 읽는 대화 파일만 (임시 파일 `.tmp` 등은 빼고). 링크면 따라가 읽는다 — 앱도 그렇게 읽는다.
        let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".json")) else {
            continue;
        };
        if !crate::history::valid_id(id) {
            continue;
        }
        let path = entry.path();
        let fail = |e: String| read_err(format!("{}: {e}", name.to_string_lossy()));
        if !fs::metadata(&path)
            .map_err(|e| fail(e.to_string()))?
            .is_file()
        {
            continue;
        }
        let text = fs::read_to_string(&path).map_err(|e| fail(e.to_string()))?;
        let body: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| fail(e.to_string()))?;
        each_string(&body, &mut mark);
    }
    Ok(used)
}

/// 칸 폴더와 그 안 파일 가운데 가장 최근에 바뀐 시각. 하나라도 모르면 None.
fn last_touched(slot: &Path) -> Option<SystemTime> {
    let mut newest = fs::symlink_metadata(slot).ok()?.modified().ok()?;
    for entry in fs::read_dir(slot).ok()? {
        let touched = entry.ok()?.metadata().ok()?.modified().ok()?;
        newest = newest.max(touched);
    }
    Some(newest)
}

/// 어느 대화 파일에도 쓰이지 않고 `keep` 에도 없으며 `cutoff` 전부터 그대로인 첨부 칸을 지운다.
/// 대화 파일을 하나라도 못 읽으면 아무것도 지우지 않고 Err. 지운 칸 수를 돌려준다.
pub fn sweep_in(
    history: &Path,
    root: &Path,
    keep: &[String],
    cutoff: SystemTime,
) -> Result<u32, String> {
    let Ok(real_root) = fs::canonicalize(root) else {
        return Ok(0); // 첨부 폴더가 아직 없다
    };
    let used = used_slots(history, root, &real_root, keep)?;
    let Ok(entries) = fs::read_dir(&real_root) else {
        return Ok(0);
    };
    let mut removed = 0;
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name();
        // 앱이 만든 칸 폴더만 — 링크(정션 포함)·다른 이름은 건드리지 않는다.
        if !is_slot_name(&name)
            || used.contains(&name)
            || !entry.file_type().is_ok_and(|t| t.is_dir())
        {
            continue;
        }
        let slot = entry.path();
        let inside = fs::canonicalize(&slot)
            .is_ok_and(|real| real != real_root && real.parent() == Some(real_root.as_path()));
        if !inside || last_touched(&slot).is_none_or(|t| t >= cutoff) {
            continue;
        }
        if fs::remove_dir_all(&slot).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// 첨부 폴더 경로 (없으면 만든다).
#[tauri::command(async)]
pub fn attachments_dir(app: AppHandle) -> Result<String, String> {
    let root = root_dir(&app)?;
    fs::create_dir_all(&root).map_err(|e| {
        trf!(
            "첨부 폴더를 만들 수 없습니다: {e}",
            "Couldn't create the attachments folder: {e}"
        )
    })?;
    Ok(root.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn attach_files(app: AppHandle, paths: Vec<String>) -> Result<AttachResult, String> {
    let root = root_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || attach_in(&root, &paths))
        .await
        .map_err(|e| e.to_string())
}

/// 붙여 넣은 그림 — 본문은 날 바이트, 확장자는 `x-ext` 머리글 (png|jpg|jpeg|gif|webp, 기본 png).
#[tauri::command]
pub async fn save_pasted_image(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<Attachment, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(tr(
            "붙여 넣은 그림 데이터가 없습니다",
            "No pasted image data was received",
        )
        .into());
    };
    let ext = paste_ext(request.headers().get("x-ext").and_then(|v| v.to_str().ok()));
    let name = format!(
        "paste-{}.{ext}",
        utc_stamp(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        )
    );
    if bytes.len() as u64 > MAX_BYTES {
        return Err(too_big(&name));
    }
    let bytes = bytes.clone();
    let root = root_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || save_bytes_in(&root, &name, &bytes))
        .await
        .map_err(|e| e.to_string())?
}

/// 첨부 폴더 안의 파일만 지운다. 지운 수를 돌려준다.
#[tauri::command(async)]
pub fn discard_attachments(app: AppHandle, paths: Vec<String>) -> Result<u32, String> {
    Ok(discard_in(&root_dir(&app)?, &paths))
}

/// 어느 대화에도 쓰이지 않는 1시간 넘은 첨부 칸을 지운다 (앱을 켤 때 한 번). `keep`: 아직 대화 파일에
/// 저장되지 않은 첨부 경로. 대화 파일을 하나라도 못 읽으면 지우지 않고 오류. 지운 칸 수를 돌려준다.
#[tauri::command]
pub async fn attachments_sweep(app: AppHandle, keep: Vec<String>) -> Result<u32, String> {
    let root = root_dir(&app)?;
    let history = crate::history::history_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let cutoff = SystemTime::now()
            .checked_sub(SWEEP_AGE)
            .unwrap_or(UNIX_EPOCH);
        sweep_in(&history, &root, &keep, cutoff)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("multi-chat-attach-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn kinds_follow_the_extension() {
        for name in ["a.png", "b.JPG", "c.jpeg", "d.gif", "e.webp", "f.Bmp"] {
            assert_eq!(kind_of(name), "image", "{name}");
        }
        for name in ["a.svg", "b.pdf", "noext", "c.tar.gz", ".png.txt"] {
            assert_eq!(kind_of(name), "file", "{name}");
        }
    }

    #[test]
    fn commas_are_kept_out_of_stored_file_names() {
        let tmp = temp("comma");
        let root = tmp.join("attachments");
        let src = tmp.join("a,b, c.png");
        fs::write(&src, [7, 7]).unwrap();
        let result = attach_in(&root, &[src.to_string_lossy().into_owned()]);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let a = &result.files[0];
        assert_eq!(a.name, "a,b, c.png", "화면에는 원래 이름");
        assert_eq!(
            Path::new(&a.path).file_name().unwrap().to_str().unwrap(),
            "a_b_ c.png"
        );
        assert!(!a.path.contains(','));
        assert_eq!(fs::read(&a.path).unwrap(), [7, 7]);
        assert_eq!(a.kind, "image");

        let pasted = save_bytes_in(&root, "x,y.png", &[1]).unwrap();
        assert_eq!(pasted.name, "x,y.png");
        assert!(pasted.path.ends_with("x_y.png"), "{}", pasted.path);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn same_names_go_to_separate_folders() {
        let tmp = temp("same-name");
        let root = tmp.join("attachments");
        for (dir, body) in [("d1", "first"), ("d2", "second")] {
            fs::create_dir_all(tmp.join(dir)).unwrap();
            fs::write(tmp.join(dir).join("같은 이름.txt"), body).unwrap();
        }
        let paths = [
            tmp.join("d1/같은 이름.txt").to_string_lossy().into_owned(),
            tmp.join("d2/같은 이름.txt").to_string_lossy().into_owned(),
        ];
        let result = attach_in(&root, &paths);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let [a, b] = &result.files[..] else {
            panic!("{:?}", result.files)
        };
        assert_ne!(a.path, b.path);
        assert_eq!(
            (a.name.as_str(), a.size, a.kind),
            ("같은 이름.txt", 5, "file")
        );
        assert_eq!(fs::read_to_string(&a.path).unwrap(), "first");
        assert_eq!(fs::read_to_string(&b.path).unwrap(), "second");
        for f in [a, b] {
            let slot = Path::new(&f.path).parent().unwrap();
            assert_eq!(slot.parent().unwrap(), root);
            let slot_name = slot.file_name().unwrap().to_str().unwrap();
            assert_eq!(slot_name.len(), 12);
            assert!(slot_name.bytes().all(|c| c.is_ascii_hexdigit()));
        }
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn folders_missing_and_oversized_files_are_reported() {
        let tmp = temp("errors");
        let root = tmp.join("attachments");
        let big = tmp.join("big.bin");
        fs::File::create(&big)
            .unwrap()
            .set_len(MAX_BYTES + 1)
            .unwrap();
        let ok = tmp.join("ok.png");
        fs::write(&ok, [1, 2, 3]).unwrap();
        let paths: Vec<String> = [tmp.join("folder"), tmp.join("missing.txt"), big, ok]
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        fs::create_dir_all(tmp.join("folder")).unwrap();
        let result = attach_in(&root, &paths);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].kind, "image");
        assert_eq!(result.files[0].size, 3);
        assert_eq!(result.errors.len(), 3, "{:?}", result.errors);
        for (err, name) in result
            .errors
            .iter()
            .zip(["folder", "missing.txt", "big.bin"])
        {
            assert!(err.contains(name), "{err}");
        }
        // 실패한 파일은 빈 하위 폴더를 남기지 않는다
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);

        let too_big = vec![0u8; MAX_BYTES as usize + 1];
        assert!(save_bytes_in(&root, "paste.png", &too_big).is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn pasted_images_get_a_stamped_name() {
        let tmp = temp("paste");
        let root = tmp.join("attachments");
        let a = save_bytes_in(&root, "paste-20261222-101500.png", &[9, 9]).unwrap();
        assert_eq!(
            (a.name.as_str(), a.size, a.kind),
            ("paste-20261222-101500.png", 2, "image")
        );
        assert_eq!(fs::read(&a.path).unwrap(), [9, 9]);
        assert_eq!(paste_ext(Some("JPEG")), "jpeg");
        assert_eq!(paste_ext(Some(".webp")), "webp");
        assert_eq!(paste_ext(Some("exe")), "png");
        assert_eq!(paste_ext(Some("../x")), "png");
        assert_eq!(paste_ext(None), "png");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn utc_stamps() {
        assert_eq!(utc_stamp(0), "19700101-000000");
        assert_eq!(utc_stamp(951_782_400), "20000229-000000"); // 윤일
        assert_eq!(utc_stamp(1_798_761_599), "20261231-235959");
        assert_eq!(utc_stamp(4_107_542_400), "21000301-000000"); // 2100 은 윤년이 아니다
    }

    #[test]
    fn discard_only_touches_files_inside_the_root() {
        let tmp = temp("discard");
        let root = tmp.join("attachments");
        let src = tmp.join("user.txt");
        fs::write(&src, "user file").unwrap();
        let a = attach_in(&root, &[src.to_string_lossy().into_owned()])
            .files
            .remove(0);
        let slot = Path::new(&a.path).parent().unwrap().to_path_buf();

        let traversal = slot.join("..").join("..").join("user.txt");
        let outside = [
            src.to_string_lossy().into_owned(),
            traversal.to_string_lossy().into_owned(),
            root.to_string_lossy().into_owned(),
            slot.to_string_lossy().into_owned(),
            tmp.join("missing").to_string_lossy().into_owned(),
        ];
        assert_eq!(discard_in(&root, &outside), 0);
        assert_eq!(fs::read_to_string(&src).unwrap(), "user file");
        assert!(Path::new(&a.path).is_file());

        assert_eq!(discard_in(&root, std::slice::from_ref(&a.path)), 1);
        assert!(!Path::new(&a.path).exists());
        assert!(!slot.exists(), "빈 하위 폴더도 지운다");
        assert!(root.is_dir(), "첨부 폴더 자체는 남는다");
        assert_eq!(fs::read_to_string(&src).unwrap(), "user file");
        // 첨부 폴더가 아직 없으면 아무것도 지우지 않는다
        assert_eq!(discard_in(&tmp.join("none"), &[a.path]), 0);
        let _ = fs::remove_dir_all(&tmp);
    }

    /// 첨부 칸 하나를 만들고 그 안 파일 경로를 돌려준다.
    fn slot_file(root: &Path, name: &str) -> PathBuf {
        PathBuf::from(save_bytes_in(root, name, b"x").unwrap().path)
    }

    fn path_str(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn sweep_keeps_referenced_kept_and_recent_slots() {
        let tmp = temp("sweep");
        let (root, history) = (tmp.join("attachments"), tmp.join("history"));
        fs::create_dir_all(&history).unwrap();
        let in_turn = slot_file(&root, "in-turn.png");
        let elsewhere = slot_file(&root, "elsewhere.txt");
        let file_gone = slot_file(&root, "gone.png");
        let kept = slot_file(&root, "draft.png");
        let recent = slot_file(&root, "recent.png");
        let unused = slot_file(&root, "unused.png");
        // 대화 파일 어디에 있든 첨부 폴더 안을 가리키는 문자열이면 쓰는 것으로 본다
        let chat = serde_json::json!({
            "id": "c1",
            "turns": [{ "attachments": [{ "path": path_str(&in_turn), "name": "in-turn.png" }] }],
            "extra": { "deep": [1, { "x": path_str(&elsewhere) }] },
            "moved": path_str(&file_gone),
        });
        fs::write(history.join("c1.json"), chat.to_string()).unwrap();
        // 대화가 가리키는 파일이 없어져도 그 칸은 남긴다
        fs::remove_file(&file_gone).unwrap();
        // 앱이 만들지 않은 것은 건드리지 않는다
        fs::create_dir_all(root.join("not-a-slot")).unwrap();
        fs::write(root.join("0123456789ab"), "a file, not a slot").unwrap();

        // 1시간이 지나지 않은 칸은 쓰이지 않아도 남긴다
        let hour_ago = SystemTime::now() - SWEEP_AGE;
        assert_eq!(sweep_in(&history, &root, &[], hour_ago).unwrap(), 0);
        assert!(unused.exists());

        // 기준 시각을 앞으로 당겨 나머지를 오래된 것으로 본다. recent 는 그보다 뒤에 바뀌었다.
        let later = SystemTime::now() + Duration::from_secs(60);
        fs::File::options()
            .write(true)
            .open(&recent)
            .unwrap()
            .set_modified(later + Duration::from_secs(3600))
            .unwrap();
        let keep = [path_str(&kept)];
        assert_eq!(sweep_in(&history, &root, &keep, later).unwrap(), 1);
        assert!(
            !unused.parent().unwrap().exists(),
            "쓰이지 않는 오래된 칸은 지운다"
        );
        for p in [&in_turn, &elsewhere, &kept, &recent] {
            assert!(p.is_file(), "{}", p.display());
        }
        assert!(file_gone.parent().unwrap().is_dir());
        assert!(root.join("not-a-slot").is_dir());
        assert!(root.join("0123456789ab").is_file());

        // 대화에서 빠지면 다음 정리에 지운다. 대화 기록 폴더가 없으면 아무 대화도 쓰지 않는 것이다.
        fs::remove_dir_all(&history).unwrap();
        assert_eq!(sweep_in(&history, &root, &keep, later).unwrap(), 3);
        assert!(kept.is_file() && recent.is_file());
        // 첨부 폴더가 아직 없으면 0
        assert_eq!(
            sweep_in(&history, &tmp.join("none"), &[], later).unwrap(),
            0
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn sweep_deletes_nothing_when_a_chat_cannot_be_read() {
        let tmp = temp("sweep-broken");
        let (root, history) = (tmp.join("attachments"), tmp.join("history"));
        fs::create_dir_all(&history).unwrap();
        let unused = slot_file(&root, "unused.png");
        let later = SystemTime::now() + Duration::from_secs(60);

        fs::write(history.join("c1.json"), "{ broken").unwrap();
        assert!(sweep_in(&history, &root, &[], later).is_err());
        assert!(unused.is_file());

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            fs::write(history.join("c1.json"), "{}").unwrap();
            let locked = fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(history.join("c1.json"))
                .unwrap();
            assert!(sweep_in(&history, &root, &[], later).is_err());
            assert!(unused.is_file());
            drop(locked);
        }

        // 대화 파일이 아닌 것(저장 중인 임시 파일, 올바르지 않은 id)은 읽지 않는다
        fs::remove_file(history.join("c1.json")).unwrap();
        fs::write(history.join("c2.json.1-2.tmp"), "{ partial").unwrap();
        fs::write(history.join("bad.id.json"), "{").unwrap();
        fs::create_dir_all(history.join("folder.json")).unwrap();
        assert_eq!(sweep_in(&history, &root, &[], later).unwrap(), 1);
        assert!(!unused.exists());
        let _ = fs::remove_dir_all(&tmp);
    }
}
