import { describe, expect, it } from "vitest";
import { parseChat, projectChats, serializeChat, TURN_KEEP } from "./chats";
import { samePath } from "./projects";
import type { Turn } from "./store";

const turn = (id: string, over: Partial<Turn> = {}): Turn => ({
  id,
  agentId: "claude",
  prompt: "q",
  text: "a",
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "done",
  startedAt: 10,
  endedAt: 20,
  ...over,
});
const opts = (root: string | null = "D:\\api") => ({
  known: (id: string) => id !== "gone",
  root,
  samePath,
});

describe("대화 파일 형식", () => {
  it("저장하고 다시 읽으면 같은 대화가 된다 (세션 포함)", () => {
    const body = serializeChat(
      {
        conversations: { claude: { sessionId: "s1", turns: [turn("t1")] } },
        rounds: [
          {
            id: "r1",
            seq: 1,
            prompt: "q",
            agentIds: ["claude"],
            startedAt: 10,
          },
        ],
        roundSeq: 1,
      },
      "D:\\api",
    );
    const back = parseChat(body, opts());
    expect(back.conversations.claude).toEqual({
      sessionId: "s1",
      turns: [turn("t1")],
    });
    expect(back.rounds).toHaveLength(1);
    expect(back.roundSeq).toBe(1);
  });

  it("끝난 턴의 원본 출력은 버리고, 로그·활동은 줄이고, 턴은 최근 것만 남긴다", () => {
    const many = Array.from({ length: TURN_KEEP + 5 }, (_, i) => turn(`t${i}`));
    many[many.length - 1] = turn("last", {
      raw: ["x".repeat(10)],
      stderr: Array.from({ length: 100 }, (_, i) => `e${i}`),
      activities: [{ label: "읽기", detail: "d".repeat(10_000) }],
    });
    const body = serializeChat(
      {
        conversations: { claude: { sessionId: null, turns: many } },
        rounds: [],
        roundSeq: 0,
      },
      null,
    );
    const turns = parseChat(body, opts(null)).conversations.claude.turns;
    expect(turns).toHaveLength(TURN_KEEP);
    expect(turns[0].id).toBe("t5");
    const last = turns.at(-1)!;
    expect(last.raw).toEqual([]);
    expect(last.stderr).toHaveLength(30);
    expect(last.stderr.at(-1)).toBe("e99");
    expect(last.activities[0].detail!.length).toBeLessThan(4100);
  });

  it("저장 당시 응답 중이던 턴은 '중지됨'으로 닫고 받은 출력은 본문으로 남긴다", () => {
    const running = turn("t1", {
      status: "running",
      text: "",
      raw: ["부분", "출력"],
      endedAt: undefined,
    });
    const body = serializeChat(
      {
        conversations: { claude: { sessionId: "s1", turns: [running] } },
        rounds: [],
        roundSeq: 0,
      },
      "D:\\api",
    );
    const t = parseChat(body, opts()).conversations.claude.turns[0];
    expect(t.status).toBe("cancelled");
    expect(t.text).toBe("부분\n출력");
    expect(t.endedAt).toBeGreaterThan(0);
    expect(t.warnings.at(-1)).toContain("앱이 닫혀서");
  });

  it("작업 폴더가 바뀌었으면 세션을 끊고, 없는 에이전트의 대화는 뺀다", () => {
    const body = serializeChat(
      {
        conversations: {
          claude: { sessionId: "s1", turns: [turn("t1")] },
          gone: { sessionId: "s2", turns: [turn("t2", { agentId: "gone" })] },
        },
        rounds: [],
        roundSeq: 0,
      },
      "D:\\api",
    );
    expect(parseChat(body, opts("d:/api/")).conversations.claude.sessionId).toBe("s1"); // 같은 폴더 (표기만 다름)
    const moved = parseChat(body, opts("D:\\api2"));
    expect(moved.conversations.claude.sessionId).toBeNull();
    expect(moved.conversations.claude.turns).toHaveLength(1);
    expect(moved.conversations.gone).toBeUndefined();
  });

  it("형식이 틀린 파일은 예외", () => {
    expect(() => parseChat("{}", opts())).toThrow();
    expect(() => parseChat("not json", opts())).toThrow();
  });

  it("프로젝트의 대화는 최근에 질문한 순", () => {
    const meta = (id: string, projectId: string, updatedAt: number) => ({
      id,
      projectId,
      title: id,
      createdAt: 0,
      updatedAt,
      lastPrompt: "",
      asks: 1,
    });
    const list = [meta("a", "p", 1), meta("b", "q", 9), meta("c", "p", 5)];
    expect(projectChats(list, "p").map((c) => c.id)).toEqual(["c", "a"]);
  });

  it("'좋은 답' 표시는 저장하고 다시 읽어도 남는다", () => {
    const round = { id: "r1", seq: 1, prompt: "q", agentIds: ["claude", "codex"], startedAt: 10 };
    const body = serializeChat(
      {
        conversations: { claude: { sessionId: null, turns: [turn("t1", { roundId: "r1" })] } },
        rounds: [
          { ...round, best: "claude" },
          { ...round, id: "r2", seq: 2 },
        ],
        roundSeq: 2,
      },
      null,
    );
    expect(JSON.parse(body).rounds[0].best).toBe("claude");
    const back = parseChat(body, opts(null)).rounds;
    expect(back[0]).toEqual({ ...round, best: "claude" });
    // 표시하지 않은 질문에는 키 자체가 없다
    expect(back[1]).toEqual({ ...round, id: "r2", seq: 2 });
    expect("best" in back[1]).toBe(false);
  });

  it("'좋은 답'이 없는 예전 파일(format 1)도 그대로 읽힌다", () => {
    const old = JSON.stringify({
      format: 1,
      savedAt: 1,
      cwd: null,
      conversations: { claude: { sessionId: null, turns: [turn("t1", { roundId: "r1" })] } },
      rounds: [{ id: "r1", seq: 1, prompt: "q", agentIds: ["claude"], startedAt: 10 }],
      roundSeq: 1,
    });
    const back = parseChat(old, opts(null));
    expect(back.rounds).toEqual([{ id: "r1", seq: 1, prompt: "q", agentIds: ["claude"], startedAt: 10 }]);
    expect(back.conversations.claude.turns).toHaveLength(1);
  });

  it("지금 없는 에이전트 · 그 질문을 받지 않은 에이전트 · 잘못된 값의 '좋은 답' 표시는 뺀다", () => {
    const round = { id: "r1", seq: 1, prompt: "q", agentIds: ["claude", "gone"], startedAt: 10 };
    const body = JSON.stringify({
      format: 1,
      conversations: {},
      rounds: [
        { ...round, best: "gone" }, // 지운 에이전트
        { ...round, id: "r2", best: "codex" }, // 이 질문을 받지 않았다
        { ...round, id: "r3", best: 7 }, // 문자열이 아니다
        { ...round, id: "r4", best: "claude" },
      ],
    });
    const back = parseChat(body, opts(null)).rounds;
    expect(back.map((r) => r.best)).toEqual([undefined, undefined, undefined, "claude"]);
    expect(back.slice(0, 3).every((r) => !("best" in r))).toBe(true);
    // 나머지 정보는 그대로다
    expect(back[0]).toEqual(round);
  });

  it("본문 없이 중지된 턴은 원본 출력을 남긴다 (그게 유일한 내용)", () => {
    const stopped = turn("t1", { status: "cancelled", text: "", raw: ["JSON 이 아닌 줄"] });
    const body = serializeChat(
      { conversations: { claude: { sessionId: null, turns: [stopped] } }, rounds: [], roundSeq: 0 },
      null,
    );
    expect(parseChat(body, opts(null)).conversations.claude.turns[0].raw).toEqual(["JSON 이 아닌 줄"]);
  });
});
