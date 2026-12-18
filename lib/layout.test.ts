import { describe, expect, it } from "vitest";
import { gridColumns } from "./layout";
import { computeRace, laneGeometry } from "./race";
import type { Conversation, Round, Turn } from "./store";

describe("그리드 열 수 (design-spec 표)", () => {
  const wide = 1192; // 1440 창, 라인업 펼침
  const narrow = 884; // 960 창, 레일 접힘
  it.each([
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 2],
    [5, 3],
    [6, 3],
    [7, 4],
    [8, 4],
    [9, 4],
  ])("1440: %i개 → %i열", (n, cols) => expect(gridColumns(n, wide)).toBe(cols));
  it.each([
    [2, 2],
    [3, 2],
    [4, 2],
    [6, 3],
    [8, 3],
  ])("960: %i개 → %i열", (n, cols) => expect(gridColumns(n, narrow)).toBe(cols));
});

const turn = (o: Partial<Turn>): Turn => ({
  id: Math.random().toString(36),
  agentId: "a",
  prompt: "q",
  text: "",
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "done",
  startedAt: 0,
  ...o,
});

describe("레이스", () => {
  const round: Round = { id: "r1", seq: 1, prompt: "q", agentIds: ["a", "b", "c", "d"], startedAt: 0 };
  const conv = (t: Turn): Conversation => ({ sessionId: null, turns: [t] });

  it("공통 축 = 최대 경과, 완료 순으로 순위, 오류·진행 중은 순위 없음", () => {
    const race = computeRace(
      round,
      {
        a: conv(turn({ roundId: "r1", endedAt: 18_000 })),
        b: conv(turn({ roundId: "r1", endedAt: 9_000 })),
        c: conv(turn({ roundId: "r1", status: "error", endedAt: 4_000 })),
        d: conv(turn({ roundId: "r1", status: "running" })),
      },
      22_000,
    )!;
    expect(race.axis).toBe(22_000);
    expect(race.entries.b.rank).toBe(1);
    expect(race.entries.a.rank).toBe(2);
    expect(race.entries.c.rank).toBeUndefined();
    expect(race.entries.d.rank).toBeUndefined();
    expect(race.running).toBe(1);
  });

  it("다른 라운드의 턴은 레이스에 끼지 않는다", () => {
    const race = computeRace(round, { a: conv(turn({ roundId: "r0", endedAt: 5 })) }, 10)!;
    expect(race.entries.a).toBeUndefined();
  });

  it("레인 2톤: 첫 출력 전 구간 / 없으면 진행 중엔 전부 '출력 전', 끝나면 단색", () => {
    expect(laneGeometry(turn({ endedAt: 10_000, firstOutputAt: 4_000 }), 20_000, 0)).toEqual({ pre: 20, total: 50 });
    expect(laneGeometry(turn({ status: "running" }), 10_000, 5_000)).toEqual({ pre: 50, total: 50 });
    expect(laneGeometry(turn({ endedAt: 5_000 }), 10_000, 0)).toEqual({ pre: 0, total: 50 });
  });
});
