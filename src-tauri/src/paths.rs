//! 창에 끌어다 놓은 경로 판별. 폴더는 그대로, 파일은 그 파일이 든 폴더를 프로젝트 폴더로 쓴다.

use serde::Serialize;
use std::path::Path;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DroppedPath {
    pub path: String,
    /// "dir" | "file" | "missing"
    pub kind: &'static str,
    /// 프로젝트 폴더로 쓸 경로 (폴더면 자기 자신, 파일이면 부모 폴더). 없으면 None.
    pub folder: Option<String>,
}

pub fn classify(path: &str) -> DroppedPath {
    let p = Path::new(path);
    match std::fs::metadata(p) {
        Ok(m) if m.is_dir() => DroppedPath {
            path: path.into(),
            kind: "dir",
            folder: Some(path.into()),
        },
        Ok(_) => DroppedPath {
            path: path.into(),
            kind: "file",
            folder: p.parent().map(|d| d.to_string_lossy().into_owned()),
        },
        Err(_) => DroppedPath {
            path: path.into(),
            kind: "missing",
            folder: None,
        },
    }
}

/// 연결이 끊긴 네트워크 경로는 metadata 가 오래 걸릴 수 있어 UI 스레드 밖에서 돈다.
#[tauri::command(async)]
pub fn classify_paths(paths: Vec<String>) -> Vec<DroppedPath> {
    paths.iter().map(|p| classify(p)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_files_and_missing_paths() {
        let dir = std::env::temp_dir().join(format!("multi-chat-paths-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.txt");
        std::fs::write(&file, "x").unwrap();

        let d = classify(dir.to_str().unwrap());
        assert_eq!(d.kind, "dir");
        assert_eq!(d.folder.as_deref(), dir.to_str());

        let f = classify(file.to_str().unwrap());
        assert_eq!(f.kind, "file");
        assert_eq!(f.folder.as_deref(), dir.to_str());

        let m = classify(dir.join("nope").to_str().unwrap());
        assert_eq!(m.kind, "missing");
        assert!(m.folder.is_none());

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
