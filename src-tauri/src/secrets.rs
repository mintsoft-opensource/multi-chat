//! API 키 등 에이전트 환경 변수 값을 OS 자격 증명 저장소에 보관한다.
//!
//! 값은 프론트엔드(웹뷰 localStorage)에 남지 않는다. 저장 후에는 마스킹된 미리보기만 돌려주고,
//! 실제 값은 에이전트 프로세스를 띄울 때 백엔드가 읽어 그 프로세스의 환경 변수로만 넣는다.

use serde::{Deserialize, Serialize};

use crate::i18n::{tr, trf};

const SERVICE: &str = "dev.multichat.desktop";

/// 환경 변수 이름 규칙: 영문·숫자·밑줄, 숫자로 시작하지 않음.
pub fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && name.len() <= 128
}

fn entry(name: &str) -> Result<keyring::Entry, String> {
    if !valid_name(name) {
        return Err(trf!(
            "환경 변수 이름이 올바르지 않습니다: {name}",
            "Invalid environment variable name: {name}"
        ));
    }
    keyring::Entry::new(SERVICE, name).map_err(|e| {
        trf!(
            "자격 증명 저장소를 열 수 없습니다: {e}",
            "Couldn't open the credential store: {e}"
        )
    })
}

/// 저장된 값. 없으면 Ok(None), 저장소 자체를 못 읽으면 Err (조용히 넘기지 않도록 호출부가 알린다).
pub fn read(name: &str) -> Result<Option<String>, String> {
    match entry(name)?.get_password() {
        Ok(v) if !v.is_empty() => Ok(Some(v)),
        Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// 원문을 보여 줘도 되는 변수 (엔드포인트·모델 이름). 무엇을 보여 줄지는 웹뷰가 아니라 여기서 정한다.
const REVEALABLE: &[&str] = &["OPENAI_BASE_URL", "OPENAI_MODEL"];

/// 비밀 값 미리보기: 끝 4자리만 (짧으면 전부 가림).
pub fn mask(value: &str) -> String {
    let n = value.chars().count();
    if n < 12 {
        return "••••".into();
    }
    let tail: String = value.chars().skip(n - 4).collect();
    format!("••••{tail}")
}

#[derive(Debug, Deserialize)]
pub struct SecretQuery {
    pub name: String,
    /// 비밀이 아닌 값(엔드포인트 URL·모델 이름)은 그대로 보여 준다.
    #[serde(default)]
    pub reveal: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretStatus {
    pub name: String,
    pub stored: bool,
    pub preview: Option<String>,
    /// 앱 밖(시스템/사용자 환경 변수)에 이미 값이 있는지.
    pub system: bool,
    /// 저장소를 읽지 못한 이유 (잠긴 키체인·거부한 확인 창 등) — "저장된 값 없음"과 구분한다.
    pub error: Option<String>,
}

#[tauri::command(async)]
pub fn secret_status(queries: Vec<SecretQuery>) -> Vec<SecretStatus> {
    queries
        .into_iter()
        .map(|q| {
            let (value, error) = match read(&q.name) {
                Ok(v) => (v, None),
                Err(e) => (None, Some(e)),
            };
            SecretStatus {
                error,
                stored: value.is_some(),
                preview: value.map(|v| {
                    if q.reveal && REVEALABLE.contains(&q.name.as_str()) {
                        v
                    } else {
                        mask(&v)
                    }
                }),
                system: std::env::var_os(&q.name).is_some_and(|v| !v.is_empty()),
                name: q.name,
            }
        })
        .collect()
}

#[tauri::command(async)]
pub fn set_secret(name: String, value: String) -> Result<(), String> {
    let value = value.trim();
    if value.is_empty() {
        return Err(tr(
            "빈 값은 저장할 수 없습니다",
            "An empty value can't be saved",
        )
        .into());
    }
    entry(&name)?
        .set_password(value)
        .map_err(|e| trf!("저장 실패: {e}", "Save failed: {e}"))
}

#[tauri::command(async)]
pub fn delete_secret(name: String) -> Result<(), String> {
    match entry(&name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(trf!("삭제 실패: {e}", "Delete failed: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_names_are_validated() {
        assert!(valid_name("OPENAI_API_KEY"));
        assert!(valid_name("_X1"));
        assert!(!valid_name("1ABC"));
        assert!(!valid_name("A-B"));
        assert!(!valid_name(""));
        assert!(!valid_name("A B"));
    }

    #[test]
    fn only_allowlisted_names_are_revealed() {
        assert!(REVEALABLE.contains(&"OPENAI_MODEL"));
        assert!(!REVEALABLE.contains(&"OPENAI_API_KEY"));
    }

    #[test]
    fn unreadable_secrets_are_reported_not_treated_as_missing() {
        let st = secret_status(vec![SecretQuery {
            name: "NOT A NAME".into(),
            reveal: false,
        }]);
        assert!(!st[0].stored);
        assert!(st[0].error.is_some());
    }

    #[test]
    fn previews_hide_all_but_the_tail() {
        assert_eq!(mask("sk-ant-0123456789abcd"), "••••abcd");
        assert_eq!(mask("short"), "••••");
    }

    /// 실제 OS 자격 증명 저장소 왕복 (테스트 전용 이름을 쓰고 끝나면 지운다).
    #[test]
    fn keyring_roundtrip() {
        // CI 러너(리눅스)에는 OS 자격 증명 저장소(Secret Service)가 없다 — 로컬에서만 확인한다.
        if std::env::var_os("CI").is_some() {
            eprintln!("CI: 자격 증명 저장소 왕복은 건너뜀");
            return;
        }
        let name = "MULTI_CHAT_SELFTEST_KEY".to_string();
        set_secret(name.clone(), "  test-value-1234567890  ".into()).expect("set");
        assert_eq!(
            read(&name).unwrap().as_deref(),
            Some("test-value-1234567890")
        );
        let st = secret_status(vec![SecretQuery {
            name: name.clone(),
            reveal: false,
        }]);
        assert!(st[0].stored);
        assert_eq!(st[0].preview.as_deref(), Some("••••7890"));
        delete_secret(name.clone()).expect("delete");
        assert_eq!(read(&name), Ok(None));
        delete_secret(name).expect("delete twice is fine");
    }
}
