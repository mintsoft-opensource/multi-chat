import { appliedPaths } from "@/lib/chats";
import type { TurnWorkspace } from "@/lib/store";

/**
 * 원래 폴더에 적용할 파일 고르기의 셈 — 화면(WorkspaceChanges·ChangesDialog)이 쓰는 순수 함수.
 * 무엇을 적용했는지는 여기 한 곳에서만 읽는다 (appliedPaths: 적용 시각만 있는 예전 기록은 전부 적용).
 */

/**
 * 바뀐 파일 가운데 원래 폴더에 적용한 것과 남은 것. 고른 파일만 적용할 수 있어 일부만 적용한 턴이 있다
 * (total 개 중 done 개 적용, rest = 아직 적용하지 않은 파일의 경로 — files 순서).
 */
export function applyProgress(ws: Pick<TurnWorkspace, "files" | "applied" | "appliedAt"> | undefined) {
  const files = ws?.files ?? [];
  const applied = new Set(ws ? appliedPaths(ws) : []);
  const rest = files.filter((f) => !applied.has(f.path)).map((f) => f.path);
  return { total: files.length, done: files.length - rest.length, rest, applied };
}

/** 뺀 파일이 없음 (같은 배열을 돌려써 다시 그리지 않게). */
const NONE: readonly string[] = [];

/**
 * "변경 보기" 창이 답변마다 기억하는 '적용에서 뺀 파일' (답변 키 → 뺀 경로). 기본은 전부 고름이라 뺀 것만 적는다.
 * 답변마다 따로 둔다 — 다른 에이전트의 변경을 보다가 돌아와도 뺀 파일이 말없이 다시 골라지지 않게.
 */
export type PickMemory = Readonly<Record<string, readonly string[]>>;

/** 답변 하나의 키 (에이전트:턴). */
export const pickKey = (agentId: string, turnId: string) => `${agentId}:${turnId}`;

/** 그 답변에서 뺀 파일. */
export const offOf = (memory: PickMemory, key: string): readonly string[] => memory[key] ?? NONE;

/** 그 답변에서 파일 하나를 빼거나 다시 고른다 (다른 답변의 기억은 그대로). */
export function toggleOff(memory: PickMemory, key: string, path: string): PickMemory {
  const cur = offOf(memory, key);
  return { ...memory, [key]: cur.includes(path) ? cur.filter((x) => x !== path) : [...cur, path] };
}

/** 그 답변에서 뺄 파일을 통째로 바꾼다 ([] = 전부 고름). */
export const setOff = (memory: PickMemory, key: string, paths: readonly string[]): PickMemory => ({
  ...memory,
  [key]: paths,
});

/** 이번에 적용할 파일 — 아직 적용하지 않은 것(rest) 가운데 빼지 않은 것. rest 의 순서를 따른다. */
export const chosenPaths = (rest: readonly string[], off: readonly string[]): string[] =>
  rest.filter((p) => !off.includes(p));
