/**
 * 글 자르기 — String.slice 와 같지만 이모지처럼 두 칸(서로게이트 쌍)을 쓰는 글자를 반으로 가르지 않는다.
 * 반쪽 글자가 남으면 화면에는 깨진 글자로 보이고, 백엔드로 보낼 때(IPC 의 JSON)는 serde_json 이 거절해
 * 저장·실행이 매번 같은 오류로 실패한다. 자르는 곳이 글자 한가운데면 그 글자를 뺀다 (끝은 앞으로, 시작은 뒤로).
 * start·end 는 0 이상의 위치만 받는다.
 */
export function safeSlice(text: string, start: number, end = text.length): string {
  let from = Math.min(Math.max(start, 0), text.length);
  let to = Math.min(Math.max(end, from), text.length);
  if (from > 0 && isLow(text.charCodeAt(from)) && isHigh(text.charCodeAt(from - 1))) from++;
  if (to > from && isHigh(text.charCodeAt(to - 1))) to--;
  return text.slice(from, Math.max(from, to));
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** UTF-8 로 적었을 때의 바이트 수 (반쪽 서로게이트는 바꿔 적히는 U+FFFD 처럼 3바이트). */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (isHigh(c) && isLow(text.charCodeAt(i + 1))) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** 겹치지 않는 id (대화·턴·알림·실행 id). */
export const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
