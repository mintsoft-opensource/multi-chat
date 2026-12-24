/**
 * 자주 쓰는 질문 목록의 찾기 — 화면(SavedPrompts)이 쓰는 순수 함수. 입력창 단추로 연 목록의 찾는 칸과,
 * 빈 입력창에서 `/` 로 연 목록(`/` 뒤의 글이 찾는 말)이 같은 규칙으로 거른다.
 */

/** 견줄 때는 대소문자와 자모 조합 차이(NFC·NFD)를 무시한다. */
const fold = (s: string) => s.normalize("NFC").toLowerCase();

/** 찾는 말로 거른다 — 띄어 쓴 낱말이 모두 들어 있는 질문만 (순서는 그대로: 최근에 쓴 것부터). 찾는 말이 비면 전부. */
export function filterPrompts<T extends { text: string }>(list: readonly T[], query: string): T[] {
  const terms = fold(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return [...list];
  return list.filter((p) => {
    const text = fold(p.text);
    return terms.every((term) => text.includes(term));
  });
}

/**
 * `/` 로 연 목록의 찾는 말 — 입력이 `/` 로 시작하는 한 줄일 때만 (아니면 null).
 * 글 중간의 `/` 나 여러 줄 입력에서는 목록이 뜨지 않는다.
 */
export const slashQuery = (draft: string): string | null =>
  draft.startsWith("/") && !draft.includes("\n") ? draft.slice(1) : null;
