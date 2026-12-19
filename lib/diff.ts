/**
 * 두 답변의 차이 — "차이 보기" 대화상자가 그리는 줄 단위 표.
 *
 * 1) 줄 단위로 맞춘다 (같은 줄은 그대로 나란히).
 * 2) 서로 다른 구간에서는 비슷한 줄끼리 짝을 지어 낱말 단위로 다른 곳만 표시한다.
 * 3) 짝이 없는 줄은 왼쪽·오른쪽에 나란히 놓되 줄 전체를 "이쪽에만 있음"으로 표시한다.
 *
 * 낱말은 띄어쓰기 기준(한글은 어절)으로 자른다 — 글자 단위로 쪼개면 한글 답변이 색종이처럼 보인다.
 */
import { diffArrays } from "diff";
import { safeSlice } from "./text";

export interface DiffSeg {
  text: string;
  /** 이쪽 답변에만 있는 부분. */
  mark: boolean;
}

export interface DiffRow {
  /** same = 두 답변이 같은 줄, diff = 다른 줄 (한쪽이 null 이면 그쪽에는 맞는 줄이 없다). */
  kind: "same" | "diff";
  left: DiffSeg[] | null;
  right: DiffSeg[] | null;
}

export interface DiffStats {
  /** 같은 줄 수 (빈 줄 제외). */
  same: number;
  /** 짝은 맞지만 낱말이 다른 줄 수. */
  changed: number;
  /** 왼쪽에만 있는 줄 수 (빈 줄 제외). */
  leftOnly: number;
  rightOnly: number;
  /** 낱말 기준으로 겹치는 정도 0–1. */
  similarity: number;
}

export interface AnswerDiff {
  rows: DiffRow[];
  stats: DiffStats;
  /** 너무 길어 뒷부분을 잘라 내고 비교했는지. */
  clipped: boolean;
}

/** 한 답변에서 비교하는 최대 길이 — 그 뒤는 잘라 낸다 (아주 긴 로그를 붙여 넣은 답변에서 화면이 멈추지 않게). */
export const DIFF_MAX_CHARS = 60_000;
/** 서로 다른 구간에서 줄 짝을 찾는 표의 최대 크기 (왼쪽 줄 수 × 오른쪽 줄 수). 넘으면 짝을 찾지 않고 나란히만 놓는다. */
const PAIR_CELLS_MAX = 40_000;
/** 이만큼은 겹쳐야 같은 내용을 다르게 쓴 줄로 본다. */
const PAIR_MIN = 0.4;
/**
 * 짝지은 두 줄을 낱말 단위로 비교할 때의 한도 — 한 줄의 조각 수와, 찾아볼 최대 편집 거리.
 * 아주 긴 한 줄(로그·압축된 JSON 등)끼리 비교하다 화면이 멈추지 않게, 넘으면 줄 전체를 다른 줄로 표시한다.
 */
const WORD_TOKENS_MAX = 4000;
const WORD_EDIT_MAX = 400;

const normalize = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n+$/, "");

/** 비교용 낱말 (글자·숫자 덩어리, 대소문자 무시). */
const words = (line: string): string[] => line.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];

/** 화면에 다시 이어 붙일 수 있게 공백·문장부호까지 남긴 조각. */
const tokens = (line: string): string[] => line.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];

/** 두 낱말 묶음이 겹치는 정도 (Dice 계수)와 겹친 낱말 수. */
function overlap(a: string[], b: string[]): { score: number; common: number } {
  if (!a.length && !b.length) return { score: 1, common: 0 };
  if (!a.length || !b.length) return { score: 0, common: 0 };
  const count = new Map<string, number>();
  for (const w of a) count.set(w, (count.get(w) ?? 0) + 1);
  let common = 0;
  for (const w of b) {
    const n = count.get(w) ?? 0;
    if (n > 0) {
      common++;
      count.set(w, n - 1);
    }
  }
  return { score: (2 * common) / (a.length + b.length), common };
}

/** 이어진 같은 표시를 합치고, 표시된 조각 사이에 낀 공백은 표시에 넣어 끊기지 않게 한다. */
function mergeSegs(segs: DiffSeg[]): DiffSeg[] {
  const bridged = segs.map((s, i) =>
    !s.mark && /^\s+$/.test(s.text) && segs[i - 1]?.mark && segs[i + 1]?.mark ? { ...s, mark: true } : s,
  );
  const out: DiffSeg[] = [];
  for (const s of bridged) {
    if (!s.text) continue;
    const last = out.at(-1);
    if (last && last.mark === s.mark) last.text += s.text;
    else out.push({ ...s });
  }
  return out;
}

/** 짝지은 두 줄을 낱말 단위로 비교한다. 한도를 넘으면 줄 전체를 표시한다 (WORD_TOKENS_MAX·WORD_EDIT_MAX). */
function wordRow(left: string, right: string): { row: DiffRow; common: number } {
  const a = tokens(left);
  const b = tokens(right);
  const parts =
    a.length > WORD_TOKENS_MAX || b.length > WORD_TOKENS_MAX
      ? undefined
      : diffArrays(a, b, { maxEditLength: WORD_EDIT_MAX });
  if (!parts)
    return {
      row: { kind: "diff", left: whole(left), right: whole(right) },
      common: overlap(words(left), words(right)).common,
    };
  const l: DiffSeg[] = [];
  const r: DiffSeg[] = [];
  let common = 0;
  for (const part of parts) {
    const text = part.value.join("");
    if (part.removed) l.push({ text, mark: true });
    else if (part.added) r.push({ text, mark: true });
    else {
      l.push({ text, mark: false });
      r.push({ text, mark: false });
      common += words(text).length;
    }
  }
  return { row: { kind: "diff", left: mergeSegs(l), right: mergeSegs(r) }, common };
}

const whole = (line: string): DiffSeg[] => [{ text: line, mark: line.trim() !== "" }];

/**
 * 서로 다른 구간 하나: 순서를 지키면서 비슷한 줄끼리 짝을 짓는다 (겹침 합이 가장 큰 짝짓기).
 * 돌려주는 값: [왼쪽 줄 번호, 오른쪽 줄 번호] 쌍들.
 */
function pairLines(left: string[], right: string[]): [number, number][] {
  const L = left.length;
  const R = right.length;
  if (!L || !R || L * R > PAIR_CELLS_MAX) return [];
  const lw = left.map(words);
  const rw = right.map(words);
  const gain = (i: number, j: number) => {
    const o = overlap(lw[i], rw[j]);
    if (!lw[i].length || !rw[j].length) return 0; // 빈 줄·기호뿐인 줄은 짝의 근거가 못 된다
    return o.score >= PAIR_MIN && (o.common >= 2 || o.score >= 0.99) ? o.score : 0;
  };
  // best[i][j] = left[i..], right[j..] 에서 얻을 수 있는 가장 큰 겹침 합
  const best = Array.from({ length: L + 1 }, () => new Float64Array(R + 1));
  for (let i = L - 1; i >= 0; i--)
    for (let j = R - 1; j >= 0; j--) {
      const g = gain(i, j);
      best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], g > 0 ? g + best[i + 1][j + 1] : 0);
    }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < L && j < R) {
    const g = gain(i, j);
    if (g > 0 && best[i][j] === g + best[i + 1][j + 1]) pairs.push([i++, j++]);
    else if (best[i + 1][j] >= best[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}

export function diffAnswers(leftText: string, rightText: string): AnswerDiff {
  const a = normalize(leftText);
  const b = normalize(rightText);
  const clipped = a.length > DIFF_MAX_CHARS || b.length > DIFF_MAX_CHARS;
  const left = safeSlice(a, 0, DIFF_MAX_CHARS).split("\n");
  const right = safeSlice(b, 0, DIFF_MAX_CHARS).split("\n");
  const leftEmpty = a === "";
  const rightEmpty = b === "";

  const rows: DiffRow[] = [];
  const stats: DiffStats = { same: 0, changed: 0, leftOnly: 0, rightOnly: 0, similarity: 0 };
  let commonWords = 0;

  /** 짝 없는 줄들: 왼쪽·오른쪽을 위에서부터 나란히 놓는다. */
  const side = (ls: string[], rs: string[]) => {
    for (let k = 0; k < Math.max(ls.length, rs.length); k++) {
      const l = k < ls.length ? ls[k] : null;
      const r = k < rs.length ? rs[k] : null;
      if (l !== null && l.trim()) stats.leftOnly++;
      if (r !== null && r.trim()) stats.rightOnly++;
      rows.push({ kind: "diff", left: l === null ? null : whole(l), right: r === null ? null : whole(r) });
    }
  };
  const hunk = (ls: string[], rs: string[]) => {
    let li = 0;
    let ri = 0;
    for (const [i, j] of pairLines(ls, rs)) {
      side(ls.slice(li, i), rs.slice(ri, j));
      const { row, common } = wordRow(ls[i], rs[j]);
      rows.push(row);
      stats.changed++;
      commonWords += common;
      li = i + 1;
      ri = j + 1;
    }
    side(ls.slice(li), rs.slice(ri));
  };

  const parts = diffArrays(leftEmpty ? [] : left, rightEmpty ? [] : right);
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    if (!part.added && !part.removed) {
      for (const line of part.value) {
        rows.push({ kind: "same", left: [{ text: line, mark: false }], right: [{ text: line, mark: false }] });
        if (line.trim()) stats.same++;
        commonWords += words(line).length;
      }
      continue;
    }
    // 빠진 줄 묶음 바로 뒤에 더해진 줄 묶음이 오면 한 구간으로 본다.
    const next = parts[p + 1];
    if (part.removed && next?.added) {
      hunk(part.value, next.value);
      p++;
    } else if (part.removed) hunk(part.value, []);
    else hunk([], part.value);
  }

  const total = words(left.join("\n")).length + words(right.join("\n")).length;
  stats.similarity = total ? Math.min(1, (2 * commonWords) / total) : leftEmpty === rightEmpty ? 1 : 0;
  return { rows, stats, clipped };
}
