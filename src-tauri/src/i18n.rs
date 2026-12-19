//! 백엔드가 화면으로 보내는 문구(명령 오류·`[multi-chat]` 알림 줄)의 언어.
//!
//! 프론트엔드가 시작할 때와 언어를 바꿀 때 `set_locale` 로 알려 준다. 그 전에는 한국어.
//! 프론트엔드가 문구를 비교해야 하는 곳은 언어와 무관한 표식(예: `runner::INSTALL_BUSY`)을 쓴다.

use std::sync::atomic::{AtomicBool, Ordering};

/// true 면 영어.
static ENGLISH: AtomicBool = AtomicBool::new(false);

pub fn is_en() -> bool {
    ENGLISH.load(Ordering::Relaxed)
}

fn pick<'a>(english: bool, ko: &'a str, en: &'a str) -> &'a str {
    if english { en } else { ko }
}

/// 지금 언어 쪽 문구.
pub fn tr<'a>(ko: &'a str, en: &'a str) -> &'a str {
    pick(is_en(), ko, en)
}

/// `format!` 의 두 언어 판: `trf!("한국어 {x}", "English {x}")`. 지금 언어 쪽만 만든다.
macro_rules! trf {
    ($ko:literal, $en:literal $(, $arg:expr)* $(,)?) => {
        if $crate::i18n::is_en() {
            format!($en $(, $arg)*)
        } else {
            format!($ko $(, $arg)*)
        }
    };
}
pub(crate) use trf;

/// "ko…" 면 한국어, 그 밖은 영어.
fn english_for(lang: &str) -> bool {
    !lang.trim().to_ascii_lowercase().starts_with("ko")
}

#[tauri::command]
pub fn set_locale(lang: String) {
    ENGLISH.store(english_for(&lang), Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pick_follows_language() {
        assert_eq!(pick(false, "한국어", "English"), "한국어");
        assert_eq!(pick(true, "한국어", "English"), "English");
    }

    #[test]
    fn language_codes() {
        assert!(!english_for("ko"));
        assert!(!english_for("ko-KR"));
        assert!(!english_for(" KO "));
        assert!(english_for("en"));
        assert!(english_for("en-US"));
        assert!(english_for(""));
    }

    #[test]
    fn set_locale_switches_tr_and_trf() {
        let before = is_en();
        let n = 3;
        set_locale("en".into());
        assert_eq!(tr("가", "a"), "a");
        assert_eq!(trf!("{n}개", "{n} items"), "3 items");
        set_locale("ko".into());
        assert_eq!(tr("가", "a"), "가");
        assert_eq!(trf!("{n}개", "{n} items"), "3개");
        assert_eq!(trf!("{}개", "{} items", n + 1), "4개");
        ENGLISH.store(before, Ordering::Relaxed);
    }
}
