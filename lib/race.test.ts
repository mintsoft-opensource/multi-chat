import { describe, expect, it } from "vitest";
import { computeRace, finishedIds, isFinished, roundTurn } from "./race";
import type { Conversation, Round, Turn } from "./store";

const turn = (id: string, agentId: string, over: Partial<Turn> = {}): Turn => ({
  id,
  agentId,
  roundId: "r1",
  prompt: "q",
  text: "답",
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "done",
  startedAt: 0,
  endedAt: 1000,
  ...over,
});
const conv = (...turns: Turn[]): Conversation => ({ sessionId: null, turns });
const round: Round = { id: "r1", seq: 1, prompt: "q", agentIds: ["claude", "codex", "qwen"], startedAt: 0 };

const conversations = {
  claude: conv(turn("t1", "claude", { endedAt: 3000 })),
  codex: conv(turn("t2", "codex", { endedAt: 2000 })),
  qwen: conv(turn("t3", "qwen", { status: "error", text: "", endedAt: 500 })),
};

describe("라운드 집계", () => {
  it("라운드에 답한 에이전트를 모두 세고 완료한 순서를 매긴다", () => {
    const race = computeRace(round, conversations, 5000)!;
    expect(Object.keys(race.entries)).toEqual(["claude", "codex", "qwen"]);
    expect(race.entries.codex.rank).toBe(1);
    expect(race.entries.claude.rank).toBe(2);
    expect(race.entries.qwen.rank).toBeUndefined();
    expect(race.hidden).toEqual([]);
    expect(race.axis).toBe(3000);
  });

  it("칸이 보이는 에이전트만 세면 숨은 에이전트는 집계에서 빠지고 따로 남는다", () => {
    const race = computeRace(round, conversations, 5000, ["claude", "qwen"])!;
    expect(Object.keys(race.entries)).toEqual(["claude", "qwen"]);
    expect(race.hidden).toEqual(["codex"]);
    // 순위도 보이는 것끼리 다시 매긴다
    expect(race.entries.claude.rank).toBe(1);
  });

  it("그 질문을 받지 않았거나 칸을 비운 에이전트는 숨은 것으로도 세지 않는다", () => {
    const race = computeRace(round, { claude: conversations.claude, codex: conv() }, 5000, ["claude"])!;
    expect(Object.keys(race.entries)).toEqual(["claude"]);
    expect(race.hidden).toEqual([]);
  });

  it("응답 중인 수는 보이는 에이전트만 센다", () => {
    const live = {
      ...conversations,
      codex: conv(turn("t2", "codex", { status: "running", endedAt: undefined, text: "" })),
    };
    expect(computeRace(round, live, 5000)!.running).toBe(1);
    expect(computeRace(round, live, 5000, ["claude"])!.running).toBe(0);
  });

  it("다시 시도한 질문은 마지막 시도가 결과다", () => {
    const c = conv(turn("a", "claude", { status: "error", text: "" }), turn("b", "claude", { text: "다시" }));
    expect(roundTurn(c, "r1")?.id).toBe("b");
    expect(roundTurn(c, "other")).toBeUndefined();
    expect(roundTurn(undefined, "r1")).toBeUndefined();
  });

  it("끝난 답변 = 정상 종료이고 본문이 있는 것 (보낸 순서대로)", () => {
    const race = computeRace(round, conversations, 5000)!;
    expect(finishedIds(race)).toEqual(["claude", "codex"]);
    expect(isFinished(turn("x", "claude", { text: "  " }))).toBe(false);
    expect(isFinished(turn("x", "claude", { status: "cancelled" }))).toBe(false);
    expect(isFinished(undefined)).toBe(false);
  });
});
