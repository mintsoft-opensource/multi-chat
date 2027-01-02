/**
 * 합쳐 정리하기·서로 검토 프롬프트에 넣는 코드 변경 — 바뀐 파일 목록과 차이(git diff)를 정한 글자 수 안에 담는다.
 */
import { formatNumber, t as tr } from "./i18n";
import { safeSlice } from "./text";
import type { FileChange } from "./tools";

export interface PromptChanges {
  files: FileChange[];
  /** unified diff. 읽지 못했으면 null — 파일 목록만 보낸다. */
  diff: string | null;
}

/** 에이전트 하나의 변경에서 보내는 최대 글자 수. */
export const CHANGES_AGENT_MAX = 16_000;
/** 변경을 모두 합쳐 보내는 최대 글자 수. */
export const CHANGES_TOTAL_MAX = 32_000;
/** 목록에 적는 최대 파일 수. */
const LIST_MAX = 60;
/** 파일 하나에 돌아갈 몫이 이보다 작으면 뒤쪽 파일의 차이를 빼고 앞쪽 파일에 몰아준다. */
const FILE_MIN = 240;

/**
 * 항목마다 보낼 글자 수. 짧은 항목이 남긴 몫은 긴 항목이 나눠 쓴다 (물 채우기).
 * 어느 항목도 perMax 를 넘지 않고, 합은 totalMax 를 넘지 않는다.
 */
export function shareBudget(lengths: number[], perMax: number, totalMax: number): number[] {
  const out = lengths.map(() => 0);
  const order = lengths.map((len, i) => ({ len: Math.min(len, perMax), i })).sort((a, b) => a.len - b.len);
  let left = totalMax;
  order.forEach(({ len, i }, k) => {
    const share = Math.floor(left / (order.length - k));
    out[i] = Math.min(len, share);
    left -= out[i];
  });
  return out;
}

/** 차이를 파일마다 나눈다. 내용 줄은 늘 공백·+·- 로 시작하니 줄 머리의 "diff --git " 은 파일의 시작뿐이다. */
export function splitDiff(diff: string): string[] {
  return diff
    .split(/^(?=diff --git )/m)
    .map((s) => s.trimEnd())
    .filter(Boolean);
}

/** 파일 하나의 차이를 max 글자 안으로 — 줄 가운데서 끊지 않고, 뺀 줄 수를 적는다. */
function clipLines(section: string, max: number): string {
  if (section.length <= max) return section;
  const head = safeSlice(section, 0, max);
  const nl = head.lastIndexOf("\n");
  // 한 줄이 아주 길면(압축된 파일) 줄 단위로는 남는 것이 없다 — 그때만 줄 가운데서 끊는다.
  const kept = nl > max / 2 ? head.slice(0, nl) : head;
  const lines = section.slice(kept.length).replace(/^\n/, "").split("\n").length;
  return `${kept}\n${tr("synth.clippedLines", { n: formatNumber(lines) })}`;
}

function fileLine(f: FileChange): string {
  const path = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
  const count = f.added === null && f.removed === null ? "binary" : `+${f.added ?? 0} -${f.removed ?? 0}`;
  return `${f.status} ${path} (${count})`;
}

/** 바뀐 파일 목록 — max 글자와 LIST_MAX 개까지. 적지 못한 파일은 몇 개인지만. */
function fileList(files: FileChange[], max: number): string {
  const lines: string[] = [];
  let used = 0;
  for (const f of files.slice(0, LIST_MAX)) {
    const line = fileLine(f);
    if (used + line.length + 1 > max) break;
    lines.push(line);
    used += line.length + 1;
  }
  const rest = files.length - lines.length;
  if (rest > 0) lines.push(tr("synth.moreFiles", { n: formatNumber(rest) }));
  return lines.join("\n");
}

/** 자르지 않고 담을 때의 대략의 글자 수 — 에이전트끼리 몫을 나눌 때 쓴다. */
export const changesLength = (c: PromptChanges) =>
  c.files.slice(0, LIST_MAX).reduce((n, f) => n + fileLine(f).length + 1, 0) + (c.diff?.length ?? 0);

/** 변경 하나를 max 글자 안팎으로 적는다 (생략했다는 줄은 따로 붙는다). */
export function formatChanges(c: PromptChanges, max: number): string {
  // 차이가 넘치면 목록은 몫의 40% 까지 — 나머지는 차이에. 차이가 짧거나 없으면 남는 만큼 다 쓴다.
  const list = fileList(c.files, Math.max(Math.floor(max * 0.4), max - (c.diff?.length ?? 0)));
  if (c.diff === null) return `${list}\n\n${tr("synth.noDiff")}`;
  const sections = splitDiff(c.diff);
  if (!sections.length) return list;
  const room = Math.max(0, max - list.length);
  const shown = sections.slice(0, Math.floor(room / FILE_MIN) || (room >= sections[0].length ? 1 : 0));
  const budgets = shareBudget(
    shown.map((s) => s.length),
    Infinity,
    room,
  );
  const parts = shown.map((s, i) => clipLines(s, budgets[i]));
  const left = sections.length - shown.length;
  if (left > 0) parts.push(tr("synth.moreDiffs", { n: formatNumber(left) }));
  return [list, "", ...parts].join("\n");
}
