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
  /** 이 질문에 답했지만 지금은 칸이 보이지 않아 집계에서 뺀 에이전트 (받는 목록에서 뺀 경우 등). */
  hidden: string[];
}

export const elapsedOf = (t: Turn, now: number) => Math.max(0, (t.endedAt ?? now) - t.startedAt);

/** 같은 라운드를 다시 시도했으면 마지막 시도가 그 에이전트의 결과다. */
export function roundTurn(conv: Conversation | undefined, roundId: string): Turn | undefined {
  const turns = conv?.turns ?? [];
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].roundId === roundId) return turns[i];
  return undefined;
}

/**
 * only 를 주면 그 에이전트들만 집계한다 — 화면에 칸이 보이는 에이전트와 숫자("3개 중 2개 완료")를 맞추려는 것.
 * 빠진 에이전트는 hidden 에 남는다.
 */
export function computeRace(
  round: Round | undefined,
  conversations: Record<string, Conversation>,
  now: number,
  only?: readonly string[],
): Race | null {
  if (!round) return null;
  const entries: Record<string, LaneEntry> = {};
  const hidden: string[] = [];
  for (const id of round.agentIds) {
    const turn = roundTurn(conversations[id], round.id);
    if (!turn) continue;
    if (only && !only.includes(id)) hidden.push(id);
    else entries[id] = { turn, elapsed: elapsedOf(turn, now) };
  }
  const list = Object.values(entries);
  list
    .filter((e) => e.turn.status === "done")
    .sort((a, b) => a.elapsed - b.elapsed)
    .forEach((e, i) => (e.rank = i + 1));
  return {
    round,
    entries,
    hidden,
    axis: Math.max(1000, ...list.map((e) => e.elapsed)),
    running: list.filter((e) => e.turn.status === "running").length,
  };
}

/** 비교할 수 있는 답변인지 — 정상으로 끝났고 본문이 있다. */
export const isFinished = (t: Turn | undefined): t is Turn => !!t && t.status === "done" && t.text.trim() !== "";

/** 끝난 답변이 있는 에이전트 id (라운드에 보낸 순서). */
export function finishedIds(race: Race): string[] {
  return race.round.agentIds.filter((id) => isFinished(race.entries[id]?.turn));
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
