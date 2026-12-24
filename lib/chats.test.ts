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

describe("작업 폴더 분리·첨부·서로 검토 기록", () => {
  const files = [{ path: "C:\\app\\attachments\\a.png", name: "a.png", size: 12, kind: "image" as const }];
  const workspace = {
    source: "D:\\api",
    root: "D:\\wt\\claude",
    base: "b1",
    head: "h1",
    files: [{ path: "src/a.ts", status: "M" as const, added: 3, removed: 1 }],
    appliedAt: 99,
    applied: ["src/a.ts"],
  };

  it("턴의 worktree 기록·첨부·기록 안 붙임, 세션의 분리 여부, 라운드의 종류·원본·원래 질문·첨부를 저장하고 그대로 읽는다", () => {
    const t = turn("t1", { roundId: "r2", workspace, attachments: files, noHistory: true });
    const rounds = [
      { id: "r1", seq: 1, prompt: "q", agentIds: ["claude"], startedAt: 1, attachments: files },
      {
        id: "r2",
        seq: 2,
        prompt: "R1 답변 서로 검토",
        agentIds: ["claude"],
        startedAt: 2,
        kind: "review" as const,
        source: "r1",
        question: "q",
      },
    ];
    const body = serializeChat(
      { conversations: { claude: { sessionId: "s1", isolated: true, turns: [t] } }, rounds, roundSeq: 2 },
      "D:\\api",
    );
    const back = parseChat(body, opts());
    expect(back.conversations.claude).toEqual({ sessionId: "s1", isolated: true, turns: [t] });
    expect(back.rounds).toEqual(rounds);
  });

  it("바뀐 내용을 확인하는 중에 앱이 닫혔으면 확인하지 못한 기록으로 닫는다 (pending·head 없음)", () => {
    const t = turn("t1", { workspace: { source: "D:\\api", root: "D:\\wt", base: "b1", pending: true } });
    const body = serializeChat(
      { conversations: { claude: { sessionId: null, turns: [t] } }, rounds: [], roundSeq: 0 },
      "D:\\api",
    );
    const ws = parseChat(body, opts()).conversations.claude.turns[0].workspace!;
    expect(ws.pending).toBeUndefined();
    expect(ws.head).toBeUndefined();
    expect(ws.error).toBe("바뀐 내용을 확인하기 전에 앱이 닫혔습니다");
    expect(ws).toMatchObject({ source: "D:\\api", root: "D:\\wt", base: "b1" });
  });

  it("모양이 틀린 worktree 기록·첨부는 버리고, 분리 여부가 없는 예전 파일은 공유 폴더 세션으로 읽는다", () => {
    const body = JSON.stringify({
      format: 1,
      cwd: "D:\\api",
      conversations: {
        claude: {
          sessionId: "s",
          turns: [{ ...turn("t1"), workspace: { root: 3 }, attachments: [{ path: 1 }, "x"] }],
        },
      },
      rounds: [{ id: "r1", seq: 1, prompt: "q", agentIds: ["claude"], startedAt: 1, attachments: "nope" }],
    });
    const back = parseChat(body, opts());
    const t = back.conversations.claude.turns[0];
    expect("workspace" in t).toBe(false);
    expect("attachments" in t).toBe(false);
    expect(back.conversations.claude.isolated).toBeUndefined();
    expect("attachments" in back.rounds[0]).toBe(false);
  });

  it("고른 파일만 적용한 기록(applied)과 이름 바뀐 파일의 옛 경로를 그대로 읽는다", () => {
    const files = [
      { path: "src/a.ts", status: "M" as const, added: 1, removed: 0 },
      { path: "src/new.ts", oldPath: "src/old.ts", status: "R" as const, added: 0, removed: 0 },
    ];
    const ws = { ...workspace, files, applied: ["src/new.ts"] };
    const body = serializeChat(
      { conversations: { claude: { sessionId: null, turns: [turn("t1", { workspace: ws })] } }, rounds: [], roundSeq: 0 },
      "D:\\api",
    );
    expect(parseChat(body, opts()).conversations.claude.turns[0].workspace).toEqual(ws);
  });

  it("예전 기록: 적용 시각만 있고 applied 가 없으면 바뀐 파일을 전부 적용한 것으로 읽는다", () => {
    const { applied: _none, ...old } = workspace;
    const files = [...old.files, { path: "b.ts", status: "A" as const, added: 2, removed: 0 }];
    const body = JSON.stringify({
      format: 1,
      cwd: "D:\\api",
      conversations: {
        claude: {
          sessionId: null,
          turns: [
            { ...turn("t1"), workspace: { ...old, files } },
            // 적용하지 않은 턴은 applied 를 만들지 않는다
            { ...turn("t2"), workspace: { ...old, appliedAt: undefined } },
            // 모양이 틀린 applied 는 버리고 적용 시각으로 판단한다
            { ...turn("t3"), workspace: { ...old, applied: "x" } },
            { ...turn("t4"), workspace: { ...old, appliedAt: undefined, applied: [1] } },
          ],
        },
      },
    });
    const turns = parseChat(body, opts()).conversations.claude.turns;
    expect(turns[0].workspace?.applied).toEqual(["src/a.ts", "b.ts"]);
    expect(turns[1].workspace).not.toHaveProperty("applied");
    expect(turns[2].workspace?.applied).toEqual(["src/a.ts"]);
    expect(turns[3].workspace).not.toHaveProperty("applied");
  });

  it("테스트 결과는 그대로 읽고, 실행 중에 앱이 닫혔으면 '중지됨'으로 닫는다", () => {
    const passed = { command: "npm test", status: "passed" as const, exitCode: 0, output: ["ok"], startedAt: 5, endedAt: 9, head: "h1" };
    const running = { command: "npm test", status: "running" as const, output: ["…"], startedAt: 5 };
    const body = serializeChat(
      {
        conversations: {
          claude: { sessionId: null, turns: [turn("t1", { test: passed }), turn("t2", { test: running })] },
        },
        rounds: [],
        roundSeq: 0,
      },
      "D:\\api",
    );
    const savedAt = JSON.parse(body).savedAt as number;
    const [a, b] = parseChat(body, opts()).conversations.claude.turns;
    expect(a.test).toEqual(passed);
    expect(b.test).toEqual({ command: "npm test", status: "cancelled", output: ["…"], startedAt: 5, endedAt: savedAt });
  });

  it("모양이 틀린 테스트 기록은 버리고, 출력은 끝 200줄만 남긴다", () => {
    const lines = Array.from({ length: 250 }, (_, i) => `line ${i}`);
    const body = JSON.stringify({
      format: 1,
      cwd: "D:\\api",
      conversations: {
        claude: {
          sessionId: null,
          turns: [
            { ...turn("t1"), test: { command: "npm test", status: "failed", exitCode: 1, output: lines, startedAt: 1 } },
            { ...turn("t2"), test: { command: "npm test", status: "weird", output: [], startedAt: 1 } },
            { ...turn("t3"), test: { command: 3, status: "passed", output: [], startedAt: 1 } },
            { ...turn("t4"), test: "passed" },
            { ...turn("t5"), test: { command: "x", status: "passed", output: [1, "a"], startedAt: 1, exitCode: "0", head: 7 } },
          ],
        },
      },
    });
    const turns = parseChat(body, opts()).conversations.claude.turns;
    expect(turns[0].test?.output).toEqual(lines.slice(-200));
    expect(turns[0].test).toMatchObject({ status: "failed", exitCode: 1 });
    for (const t of turns.slice(1, 4)) expect("test" in t).toBe(false);
    // 깨진 출력은 비우고, 틀린 종료 코드·head 는 뺀다
    expect(turns[4].test).toEqual({ command: "x", status: "passed", output: [], startedAt: 1 });
  });

  it("다시 보내기 재료(fresh)는 모양이 맞을 때만 읽고, 깨졌거나 예전 형식(freshPrompt)이면 버린다", () => {
    const synthesis = { kind: "synthesis" as const, round: "r1", sources: ["codex", "gemini"] };
    const review = { kind: "review" as const, round: "r1", peers: ["claude", "codex"] };
    const good = serializeChat(
      {
        conversations: { claude: { sessionId: null, turns: [turn("t1", { fresh: synthesis }), turn("t2", { fresh: review })] } },
        rounds: [],
        roundSeq: 0,
      },
      "D:\\api",
    );
    const kept = parseChat(good, opts()).conversations.claude.turns;
    expect(kept.map((t) => t.fresh)).toEqual([synthesis, review]);

    const broken = [
      { kind: "review", round: "r1" }, // peers 없음
      { kind: "synthesis", round: "r1", sources: 3 }, // 배열이 아님
      { kind: "review", round: "r1", peers: ["claude", 7] }, // 문자열이 아닌 id
      { kind: "synthesis", sources: [] }, // round 없음
      { kind: "other", round: "r1", peers: [] }, // 모르는 종류
      "옛 프롬프트",
    ];
    const body = JSON.stringify({
      format: 1,
      cwd: "D:\\api",
      conversations: {
        claude: {
          sessionId: null,
          turns: [
            ...broken.map((fresh, i) => ({ ...turn(`b${i}`), fresh })),
            { ...turn("old"), freshPrompt: "예전에 저장하던 프롬프트 전문" },
          ],
        },
      },
    });
    const turns = parseChat(body, opts()).conversations.claude.turns;
    expect(turns).toHaveLength(broken.length + 1);
    for (const t of turns) {
      expect("fresh" in t).toBe(false);
      expect("freshPrompt" in t).toBe(false);
    }
  });
});
