/**
 * 레인(응답 레이스) 계산. 한 라운드의 턴들은 **공통 시간축**(axis = 그 라운드 최대 경과 시간)을 공유해
 * 레인 길이를 나란히 비교할 수 있다.
 */
import type { Conversation, Round, Turn } from "./store";

export interface LaneEntry {
  turn: Turn;
  elapsed: number;
  /** 완료한 순서 (1 = 가장 빠름). 오류·중지·진행 중이면 없음. */
  rank?: number;
}

export interface Race {
  round: Round;
  axis: number;
  entries: Record<string, LaneEntry>;
  running: number;
}

export const elapsedOf = (t: Turn, now: number) => Math.max(0, (t.endedAt ?? now) - t.startedAt);

export function computeRace(
  round: Round | undefined,
  conversations: Record<string, Conversation>,
  now: number,
): Race | null {
  if (!round) return null;
  const entries: Record<string, LaneEntry> = {};
  for (const id of round.agentIds) {
    // 같은 라운드를 다시 시도했으면 마지막 시도가 그 에이전트의 결과다.
    const turns = conversations[id]?.turns ?? [];
    let turn: Turn | undefined;
    for (let i = turns.length - 1; i >= 0 && !turn; i--) if (turns[i].roundId === round.id) turn = turns[i];
    if (turn) entries[id] = { turn, elapsed: elapsedOf(turn, now) };
  }
  const list = Object.values(entries);
  list
    .filter((e) => e.turn.status === "done")
    .sort((a, b) => a.elapsed - b.elapsed)
    .forEach((e, i) => (e.rank = i + 1));
  return {
    round,
    entries,
    axis: Math.max(1000, ...list.map((e) => e.elapsed)),
    running: list.filter((e) => e.turn.status === "running").length,
  };
}

export interface LaneGeometry {
  /** 0–100 (%) */
  pre: number;
  total: number;
}

/** 첫 출력 전 구간(pre)과 전체(total) 길이. firstOutputAt 이 없으면 단색(진행 중이면 전부 '출력 전'). */
export function laneGeometry(t: Turn, axis: number, now: number): LaneGeometry {
  const total = Math.min(100, (elapsedOf(t, now) / axis) * 100);
  if (t.firstOutputAt) return { pre: Math.min(total, ((t.firstOutputAt - t.startedAt) / axis) * 100), total };
  return { pre: t.status === "running" ? total : 0, total };
}
