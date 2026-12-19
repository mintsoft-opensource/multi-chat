/**
 * 사이드바 대화 검색 — 목록 정보(제목·마지막 질문)로 곧바로 거른 결과와,
 * 백엔드가 대화 파일 본문에서 찾은 결과(searchChats)를 하나로 합친다. 순수 함수만 둔다.
 */
import type { ChatHit } from "./bridge";
import type { ChatMeta } from "./chats";
import { safeSlice } from "./text";

export interface SearchResult {
  chat: ChatMeta;
  /** 어디서 찾았는지: 제목 · 마지막 질문 · 본문(질문과 답변). */
  where: "title" | "prompt" | "body";
  /** 일치한 곳 앞뒤를 잘라 낸 한 줄 (제목만 맞았으면 없음). */
  snippet: string | null;
}

/** 본문 검색을 시작하는 최소 글자 수. */
export const BODY_SEARCH_MIN = 2;

/**
 * 대소문자를 무시하고 견줄 글 — 글자마다 소문자로 바꾸고, 바뀐 글의 각 자리가 원래 글의 몇 번째에서 왔는지 적어 둔다.
 * 소문자로 바꾸면 길이가 달라지는 글자(예: 'İ' → 'i̇')가 있어도 일치한 곳을 원래 글에서 정확히 자를 수 있게.
 * (검색어도 같은 방식으로 바꿔야 서로 맞는다 — 문맥에 따라 달라지는 소문자 규칙을 피한다.)
 */
function folded(src: string): { text: string; from: number[] } {
  let text = "";
  const from: number[] = [];
  for (let i = 0; i < src.length;) {
    const ch = String.fromCodePoint(src.codePointAt(i)!);
    const low = ch.toLowerCase();
    text += low;
    for (let k = 0; k < low.length; k++) from.push(i);
    i += ch.length;
  }
  return { text, from };
}

const fold = (s: string) => folded(s.normalize("NFC")).text;

/** src(NFC) 에서 q(접은 검색어)와 일치하는 첫 곳 — 원래 글 기준 [시작, 끝). 없으면 null. */
function findFolded(src: string, q: string): [number, number] | null {
  const { text, from } = folded(src);
  const at = text.indexOf(q);
  if (at < 0) return null;
  const last = from[at + q.length - 1];
  return [from[at], last + String.fromCodePoint(src.codePointAt(last)!).length];
}

/** 일치 위치 앞뒤를 한 줄로 잘라 낸다 (bridge 의 snippetAround 와 같은 모양). */
function around(text: string, at: number, len: number, pad = 40): string {
  const start = Math.max(0, at - pad);
  const end = Math.min(text.length, at + len + pad);
  return `${start > 0 ? "…" : ""}${safeSlice(text, start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

/** 제목·마지막 질문에서 곧바로 찾는다 (모든 프로젝트). 제목이 맞은 것 먼저, 그 안에서는 최근에 질문한 순. */
export function matchChats(chats: ChatMeta[], query: string): SearchResult[] {
  const q = fold(query.trim());
  if (!q) return [];
  const out: SearchResult[] = [];
  for (const chat of chats) {
    if (fold(chat.title).includes(q)) out.push({ chat, where: "title", snippet: null });
    else {
      const prompt = chat.lastPrompt.normalize("NFC");
      const hit = findFolded(prompt, q);
      if (hit) out.push({ chat, where: "prompt", snippet: around(prompt, hit[0], hit[1] - hit[0]) });
    }
  }
  const rank = { title: 0, prompt: 1, body: 2 };
  return out.sort((a, b) => rank[a.where] - rank[b.where] || b.chat.updatedAt - a.chat.updatedAt);
}

/**
 * 곧바로 찾은 결과에 본문 검색 결과를 더한다.
 * - 이미 있는 대화면 본문에서 찾은 한 줄만 덧붙인다 (제목이 맞은 대화에 어디가 맞았는지 보여 준다).
 * - 목록에 없는 대화(지운 대화의 남은 파일 등)는 버린다.
 */
export function mergeHits(instant: SearchResult[], hits: ChatHit[], chats: ChatMeta[]): SearchResult[] {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const snippets = new Map(hits.map((h) => [h.id, h.snippet]));
  const seen = new Set(instant.map((r) => r.chat.id));
  const merged = instant.map((r) =>
    r.snippet == null && snippets.has(r.chat.id) ? { ...r, snippet: snippets.get(r.chat.id)! } : r,
  );
  const body: SearchResult[] = [];
  for (const h of hits) {
    const chat = byId.get(h.id);
    if (!chat || seen.has(h.id)) continue;
    seen.add(h.id);
    body.push({ chat, where: "body", snippet: h.snippet });
  }
  body.sort((a, b) => b.chat.updatedAt - a.chat.updatedAt);
  return [...merged, ...body];
}

/** 글에서 검색어와 일치하는 첫 곳을 앞·일치·뒤로 나눈다 (강조 표시용). 없으면 null. */
export function splitMatch(text: string, query: string): { before: string; match: string; after: string } | null {
  const q = fold(query.trim());
  if (!q) return null;
  const src = text.normalize("NFC");
  const hit = findFolded(src, q);
  if (!hit) return null;
  return { before: src.slice(0, hit[0]), match: src.slice(hit[0], hit[1]), after: src.slice(hit[1]) };
}
