//! 에이전트 작업 폴더에 원래 폴더의 설치 폴더(node_modules 등)를 잇는 연결 — Windows 는 junction, 그 밖은 symlink.
//!
//! 연결은 따라 들어가지 않는다. 사본을 지우거나 맞추기 전에 먼저 끊고, 연결 너머(원래 폴더)는 바꾸지 않는다.
//! 앱이 만든 연결은 사본만의 git 폴더의 `LINKS_FILE` 에 사본 맨 위 기준 경로로 적어 둔다 (기록에서 빼고, 맞춘 뒤
//! 다시 만들고, 앱이 끝날 때 끊을 수 있게).

use super::{
    Git, LINKS_FILE, WorkspaceLinks, copy_of, hold, output, read_list, root_lock, same_dir,
    subdirs, write_list,
};
use crate::i18n::trf;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::TryLockError;

/// symlink 이나 junction 이면 true (따라가지 않고 본다).
pub(super) fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
}

/// 그 사이에 없어진 것(NotFound)은 None — 끊을 것도 없다.
fn present<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// 연결 하나를 끊는다 — 연결 자체만 지우고 가리키는 폴더 안으로 들어가지 않는다. Windows 의 폴더 연결
/// (junction·폴더 symlink)은 파일처럼 지울 수 없어 폴더로 지운다 (RemoveDirectory 는 연결만 없앤다).
/// 이미 없으면 Ok — 대소문자만 다른 두 경로가 같은 연결을 가리킬 때 둘째는 이미 끊겨 있다.
pub(super) fn remove_link(path: &Path) -> io::Result<()> {
    let removed = fs::remove_file(path).or_else(|e| {
        if cfg!(windows) {
            fs::remove_dir(path)
        } else {
            Err(e)
        }
    });
    present(removed).map(|_| ())
}

/// `link` 자리에 폴더 `target` 을 가리키는 연결을 만든다. Windows 는 junction — 관리자 권한도 개발자 모드도
/// 필요 없다 (symlink 는 개발자 모드가 있어야 만들 수 있다).
#[cfg(windows)]
pub(super) fn make_link(target: &Path, link: &Path) -> io::Result<()> {
    junction::create(target, link).inspect_err(|e| {
        // 폴더를 만든 뒤 연결 정보를 못 쓰면(FAT·일부 네트워크 드라이브) 빈 폴더가 남는다 — 다음에 진짜 폴더로
        // 보고 건너뛰지 않게 지운다. 빈 폴더만 지워진다.
        if e.kind() != io::ErrorKind::AlreadyExists {
            let _ = fs::remove_dir(link);
        }
    })
}

#[cfg(unix)]
pub(super) fn make_link(target: &Path, link: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

/// `dir` 안의 연결을 모두 끊는다 (따라 들어가지 않는다). 연결이 아닌 것은 그대로 둔다. 에이전트 작업 폴더를
/// 지우기 전에 부른다 — 지우는 쪽(`git worktree remove`·폴더 지우기)이 연결 너머 원래 폴더의 node_modules 등을
/// 지우지 않게. `dir` 이 없으면 Ok. 하나라도 못 끊거나, 못 읽는 폴더·항목이 있어(그 안에 연결이 있는지 알 수
/// 없다) 다 보지 못하면 Err — 그때는 폴더를 지우지 않는다. 그 사이에 없어진 것은 건너뛴다.
pub(super) fn unlink_all(dir: &Path) -> io::Result<()> {
    match present(fs::symlink_metadata(dir))? {
        None => return Ok(()),
        Some(m) if m.file_type().is_symlink() => return remove_link(dir),
        Some(m) if !m.is_dir() => return Ok(()),
        Some(_) => {}
    }
    let mut pending = vec![dir.to_path_buf()];
    while let Some(next) = pending.pop() {
        let Some(entries) = present(fs::read_dir(&next))? else {
            continue;
        };
        for entry in entries {
            let Some(entry) = present(entry)? else {
                continue;
            };
            let Some(kind) = present(entry.file_type())? else {
                continue;
            };
            if kind.is_symlink() {
                remove_link(&entry.path())?;
            } else if kind.is_dir() {
                pending.push(entry.path());
            }
        }
    }
    Ok(())
}

/// 폴더를 통째로 지운다 — 그 안의 연결은 먼저 끊는다. 못 끊으면 지우지 않는다. 없으면 Ok.
pub(super) fn remove_tree(dir: &Path) -> io::Result<()> {
    unlink_all(dir)?;
    present(fs::remove_dir_all(dir)).map(|_| ())
}

/// 상대 경로를 `/` 로 이은 꼴로 바꾼다 (구분자는 `/` 와 `\` 둘 다 받는다). 절대 경로·드라이브 문자·UNC·
/// `:`(Windows 의 대체 데이터 스트림)·`.`·git 폴더·끝이 점이나 공백인 이름(Windows 가 떼어 버린다)은 None.
/// `up` 이면 `..` 은 받는다 (어디까지 올라가는지는 `in_repo` 가 본다).
fn joined(rel: &str, up: bool) -> Option<String> {
    if rel.starts_with(['/', '\\']) || rel.contains([':', '\0']) {
        return None;
    }
    let parts: Vec<&str> = rel.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    let refused = |part: &&str| {
        !(up && *part == "..")
            && (part.chars().all(|c| c == '.')
                || part.ends_with(['.', ' '])
                || part.eq_ignore_ascii_case(".git"))
    };
    (!parts.is_empty() && !parts.iter().any(refused)).then(|| parts.join("/"))
}

/// 저장소 맨 위(사본 맨 위) 기준 경로 — 연결 자리와 기록된 경로의 꼴. `..` 도 받지 않는다.
pub(super) fn link_rel(rel: &str) -> Option<String> {
    joined(rel, false)
}

/// 연결할 폴더(원래 폴더 기준 상대 경로)의 꼴. `..` 은 받는다 — 원래 폴더가 모노레포의 하위 패키지일 때 저장소
/// 맨 위로 끌어올린(hoisted) node_modules 를 `../../node_modules` 로 이을 수 있게. 저장소 밖으로 나가는지는
/// 원래 폴더의 자리를 알아야 해서 `in_repo` 가 본다.
pub(super) fn link_dir(rel: &str) -> Result<String, String> {
    joined(rel, true).ok_or_else(|| {
        trf!(
            "연결할 폴더는 원래 폴더 기준의 상대 경로여야 합니다: {rel}",
            "A folder to link must be a path relative to the original folder: {rel}"
        )
    })
}

/// 원래 폴더 기준 경로(`link_dir` 을 거친 꼴)를 저장소 맨 위 기준으로 — 원래 폴더의 저장소 안 경로(`prefix`,
/// "" 또는 "a/b/")에 이어 `..` 을 글자 단위로 푼다. 저장소 밖으로 나가거나 맨 위 자체면 오류. 원래 폴더 자신이나
/// 그 위 폴더(`packages/app` 에서 `..` → `packages`)도 오류다 — 그 안에 사본의 작업 자리가 있다. 대소문자를 가리지
/// 않는 Windows·macOS 에서는 대소문자만 다른 이름도 같은 폴더로 보고, Linux 에서는 다른 폴더다 (`same_name`).
pub(super) fn in_repo(prefix: &str, rel: &str) -> Result<String, String> {
    let outside = || {
        trf!(
            "연결할 폴더는 원래 폴더의 저장소 안에 있어야 합니다: {rel}",
            "A folder to link must be inside the original folder's repository: {rel}"
        )
    };
    let own: Vec<&str> = prefix.split('/').filter(|p| !p.is_empty()).collect();
    let mut parts = own.clone();
    for part in rel.split('/') {
        if part == ".." {
            parts.pop().ok_or_else(outside)?;
        } else {
            parts.push(part);
        }
    }
    if parts.is_empty() {
        return Err(outside());
    }
    let above = parts.len() <= own.len() && parts.iter().zip(&own).all(|(a, b)| same_name(a, b));
    if above {
        return Err(trf!(
            "연결할 폴더는 원래 폴더 자신이나 그 위 폴더일 수 없습니다: {rel}",
            "A folder to link can't be the original folder itself or a folder above it: {rel}"
        ));
    }
    Ok(parts.join("/"))
}

/// 경로 한 마디가 같은 폴더를 가리키는 이름인지 — 기본 파일 시스템이 대소문자를 가리지 않는 Windows·macOS 에서는
/// 대소문자를 무시하고(ASCII 밖의 글자도), 가리는 그 밖(Linux 등)에서는 글자 그대로 비교한다.
fn same_name(a: &str, b: &str) -> bool {
    if cfg!(any(windows, target_os = "macos")) {
        a == b || a.to_lowercase() == b.to_lowercase()
    } else {
        a == b
    }
}

/// 원래 저장소에서 git 이 무시하는 경로인지 (`git check-ignore`, 저장소 맨 위 기준 경로). check-ignore 는 pathspec
/// 마법을 받지 않고 (`--literal-pathspecs` 도 거절한다) 경로를 글자 그대로 보며, `link_rel` 이 `:` 를 거절해 마법이
/// 들어올 수도 없다.
fn ignored_in(git: &Git, top: &Path, rel: &str) -> bool {
    output(git.cmd(Some(top)).args(["check-ignore", "-q", "--", rel]))
        .is_ok_and(|o| o.status.success())
}

/// `root` 에서 `rel` 의 마지막 이름까지 가는 길의 폴더가 모두 사본 안의 진짜 폴더인지 — 다른 연결을 거쳐
/// 원래 폴더 안을 보거나 바꾸지 않게.
fn real_parents(root: &Path, rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    let mut parent = root.to_path_buf();
    parts[..parts.len().saturating_sub(1)].iter().all(|part| {
        parent.push(part);
        fs::symlink_metadata(&parent).is_ok_and(|m| m.is_dir())
    })
}

/// 사본 `root` 의 `rel`(사본 맨 위 기준, `link_rel` 을 거친 꼴)에 원래 저장소(`top`)의 같은 폴더를 연결한다.
/// 연결했거나 이미 같은 폴더로 연결돼 있으면 true. 원래 폴더에 없거나, git 이 무시하지 않거나, 사본에 진짜
/// 폴더·파일이 있거나, 연결 자리까지 가는 길에 진짜 폴더가 아닌 것(다른 연결 등)이 있으면 건드리지 않고 false.
pub(super) fn link_one(git: &Git, top: &Path, root: &Path, rel: &str) -> Result<bool, String> {
    let target = top.join(rel);
    let link = root.join(rel);
    // 연결 너머(원래 폴더 안)에 연결을 만들지 않는다.
    if !real_parents(root, rel) {
        return Ok(false);
    }
    match fs::symlink_metadata(&link) {
        Ok(m) if m.file_type().is_symlink() => {
            return Ok(target.is_dir() && same_dir(&link, &target));
        }
        Ok(_) => return Ok(false), // 에이전트가 따로 설치한 진짜 폴더 등 — 그대로 둔다
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Ok(false),
    }
    if !target.is_dir() || !ignored_in(git, top, rel) {
        return Ok(false);
    }
    make_link(&target, &link).map_err(|e| {
        trf!(
            "원래 폴더의 {rel} 을(를) 에이전트 작업 폴더에 연결하지 못했습니다: {e}",
            "Couldn't link {rel} from the original folder into the agent work folder: {e}"
        )
    })?;
    Ok(true)
}

/// 사본에 만들어 둔 연결(`LINKS_FILE`) 가운데 지금도 연결인 것 (사본 맨 위 기준 경로). 목록 파일이 고쳐져
/// 있어도 사본 밖을 보지 않게 올바른 상대 경로만, 가는 길이 모두 사본 안의 진짜 폴더인 것만 받는다.
pub(super) fn recorded_links(root: &Path, git_dir: &Path) -> Vec<String> {
    read_list(git_dir, LINKS_FILE)
        .into_iter()
        .filter(|rel| {
            link_rel(rel).is_some_and(|r| &r == rel)
                && real_parents(root, rel)
                && is_link(&root.join(rel))
        })
        .collect()
}

/// 사본(`root`, 사본의 맨 위 폴더)에 `link_dirs`(원래 폴더 `source` 기준 상대 경로)의 폴더를 원래 폴더의 것으로
/// 연결한다 — 사본 안의 같은 자리(`<root>/<원래 폴더의 저장소 안 경로>/<rel>` 을 `in_repo` 로 푼 곳)에,
/// `link_one` 의 규칙으로. 연결했거나 이미 연결돼 있는 경로를 넘겨받은 순서로(`/` 로 이은 원래 폴더 기준 꼴,
/// 같은 폴더면 한 번) 돌려준다. 올바르지 않은 경로(`link_dir` 거절·저장소 밖·원래 폴더 자신이나 그 위)는 건너뛰고
/// 그 까닭을 `skipped` 에 담는다 — 나머지는 그대로 연결한다 (연결은 덤이라 항목 하나 때문에 전부 빠지지 않게).
/// 만든 연결은 사본만의 git 폴더에 사본 맨 위 기준 경로로 적어 둔다. 앱이 만든 사본이 아니거나 연결을 만들지
/// 못하면 오류.
pub(super) fn link_in(
    git: &Git,
    source: &Path,
    root: &Path,
    link_dirs: &[String],
) -> Result<WorkspaceLinks, String> {
    let mut skipped = Vec::new();
    let mut rels: Vec<String> = Vec::new();
    for dir in link_dirs {
        match link_dir(dir) {
            Ok(rel) if !rels.contains(&rel) => rels.push(rel),
            Ok(_) => {}
            Err(e) => skipped.push(e),
        }
    }
    let lock = root_lock(root);
    let _guard = hold(&lock);
    let (git_dir, src) = copy_of(git, source, root)?;
    let mut wanted = Vec::new();
    for rel in rels {
        match in_repo(&src.prefix, &rel) {
            Ok(full) => wanted.push((rel, full)),
            Err(e) => skipped.push(e),
        }
    }
    // 대소문자만 다른 경로(대소문자를 가리지 않는 Windows·macOS)처럼 같은 폴더면 한 번만 연결·기록한다.
    let same = |a: &str, b: &str| a == b || same_dir(&src.top.join(a), &src.top.join(b));
    let mut linked = Vec::new();
    let mut placed: Vec<String> = Vec::new();
    let mut first = None;
    for (rel, full) in wanted {
        // 기록할 수 없는 자리(원래 폴더의 경로에 `:` 등)에는 만들지 않는다 — 기록에서 빠진 연결이 남지 않게.
        if link_rel(&full).as_deref() != Some(full.as_str())
            || placed.iter().any(|p| same(p, &full))
        {
            continue;
        }
        match link_one(git, &src.top, root, &full) {
            Ok(true) => {
                linked.push(rel);
                placed.push(full);
            }
            Ok(false) => {}
            Err(e) => {
                first.get_or_insert(e);
            }
        }
    }
    // 못 만든 것이 있어도 만든 것은 적어 둔다.
    let mut recorded = recorded_links(root, &git_dir);
    for full in placed {
        if !recorded.iter().any(|r| same(r, &full)) {
            recorded.push(full);
        }
    }
    write_list(&git_dir, LINKS_FILE, &recorded);
    first.map_or(Ok(WorkspaceLinks { linked, skipped }), Err)
}

/// 기록된 연결(`links`, 사본 맨 위 기준)을 모두 끊는다 (이미 없으면 그대로). 하나라도 못 끊으면 오류.
pub(super) fn unlink(root: &Path, links: &[String]) -> Result<(), String> {
    links
        .iter()
        .try_for_each(|rel| remove_link(&root.join(rel)))
        .map_err(|e| trf!("연결을 끊지 못했습니다: {e}", "Couldn't remove a link: {e}"))
}

/// 끊어 두었던 연결을 같은 규칙(`link_one`)으로 다시 만든다. 다시 만든 것을 돌려준다 — 원래 폴더에서 없어졌거나
/// 못 만든 것은 기록에서 빠지고, 진단할 수 있게 로그에 남긴다.
pub(super) fn relink(git: &Git, top: &Path, root: &Path, links: Vec<String>) -> Vec<String> {
    links
        .into_iter()
        .filter(|rel| match link_one(git, top, root, rel) {
            Ok(true) => true,
            Ok(false) => {
                eprintln!(
                    "[multi-chat] not relinked (missing or no longer ignored in the original folder, or a real folder is there now): {}",
                    root.join(rel).display()
                );
                false
            }
            Err(e) => {
                eprintln!("[multi-chat] couldn't relink {}: {e}", root.join(rel).display());
                false
            }
        })
        .collect()
}

/// 사본의 `.git` 파일(`gitdir: <경로>`)이 가리키는 사본만의 git 폴더 (상대 경로면 사본 기준). 읽기만 한다.
fn linked_git_dir(root: &Path) -> Option<PathBuf> {
    let body = fs::read_to_string(root.join(".git")).ok()?;
    let dir = body.lines().next()?.strip_prefix("gitdir:")?.trim();
    (!dir.is_empty()).then(|| root.join(dir))
}

/// 앱의 모든 에이전트 작업 폴더(`<base>/<대화>/<에이전트>`)에서 앱이 만든 연결(`LINKS_FILE` 에 적은 것)을 끊는다.
/// 끊은 수를 돌려준다. 앱이 끝날 때 부른다 — 준비·테스트가 다음에 다시 연결한다. 빨리 끝나게 git 을 부르지 않는다:
/// 목록은 사본의 `.git` 파일이 가리키는 곳에서 읽기만 하고 (기록은 그대로 둔다 — 읽을 때 연결인 것만 본다),
/// 끊는 것은 `recorded_links` 를 거친 사본 안의 연결뿐이다. 다른 일(기록·맞추기)을 하는 중인 사본은 기다리지
/// 않고 건너뛴다 (앱이 끝나는 것을 붙잡지 않게).
pub(super) fn unlink_copies(base: &Path) -> usize {
    let mut removed = 0;
    for chat in subdirs(base) {
        for root in subdirs(&chat) {
            let lock = root_lock(&root);
            let _guard = match lock.try_lock() {
                Ok(guard) => guard,
                Err(TryLockError::Poisoned(p)) => p.into_inner(),
                Err(TryLockError::WouldBlock) => {
                    eprintln!(
                        "[multi-chat] agent work folder busy, links left in place: {}",
                        root.display()
                    );
                    continue;
                }
            };
            let Some(git_dir) = linked_git_dir(&root) else {
                continue;
            };
            for rel in recorded_links(&root, &git_dir) {
                match remove_link(&root.join(&rel)) {
                    Ok(()) => removed += 1,
                    Err(e) => eprintln!(
                        "[multi-chat] couldn't remove the link {}: {e}",
                        root.join(&rel).display()
                    ),
                }
            }
        }
    }
    removed
}
