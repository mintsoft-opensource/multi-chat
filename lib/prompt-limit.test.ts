import { describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  runProcess: vi.fn(async (_req: unknown, onEvent: (e: unknown) => void) => {
    onEvent({ event: "exit", data: { code: 0, cancelled: false } });
  }),
  saveChat: vi.fn(async () => {}),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { PRESETS, promptLimit, promptViaArgs } = await import("./agents");
const { useApp, withHistory } = await import("./store");
const { buildSynthesisPrompt, synthesisBudget } = await import("./synthesis");
type Turn = import("./store").Turn;

const argvAgent = PRESETS.find((d) => promptViaArgs(d))!;
const done = (i: number, text: string): Turn =>
  ({
    id: `t${i}`,
    agentId: "x",
    prompt: `q${i}`,
    text,
    activities: [],
    warnings: [],
    stderr: [],
    raw: [],
    status: "done",
    startedAt: i,
  }) as Turn;

describe("명령줄 인자로 질문을 받는 에이전트의 길이 제한", () => {
  it("stdin 으로 받는 에이전트는 제한 없음, 인자로 받는 에이전트는 Windows 7000자", () => {
    const claude = PRESETS.find((d) => d.id === "claude")!;
    expect(promptViaArgs(claude)).toBe(false);
    expect(promptLimit(claude, "windows")).toBeNull();
    expect(argvAgent).toBeTruthy();
    expect(promptLimit(argvAgent, "windows")).toBe(7000);
    expect(promptLimit(argvAgent, "unix")).toBe(120_000);
  });

  it("이전 대화는 제한 안에 들도록 오래된 것부터 빼고, 남은 하나는 잘라 맞춘다", () => {
    const turns = [done(1, "a".repeat(3000)), done(2, "b".repeat(3000)), done(3, "c".repeat(3000))];
    const r = withHistory(turns, "next", 7000);
    expect(r.used).toBe(true);
    expect(r.prompt.length).toBeLessThanOrEqual(7000);
    expect(r.prompt).not.toContain("aaa");
    expect(r.prompt).toContain("ccc");
    expect(r.prompt.endsWith("Current question:\nnext")).toBe(true);

    const one = withHistory([done(1, "z".repeat(20_000))], "next", 7000);
    expect(one.used).toBe(true);
    expect(one.prompt.length).toBeLessThanOrEqual(7000);

    expect(withHistory([done(1, "z".repeat(100))], "q".repeat(6950), 7000)).toEqual({
      prompt: "q".repeat(6950),
      used: false,
    });
    // 제한이 없으면 예전처럼 최근 6개를 그대로
    expect(withHistory(turns, "next").prompt).toContain("aaa");
  });

  it("합쳐 정리하기 프롬프트도 받는 에이전트의 제한 안에 든다", () => {
    const prompt = buildSynthesisPrompt({
      question: "Q".repeat(5000),
      answers: [
        { name: "A", text: "x".repeat(9000) },
        { name: "B", text: "y".repeat(9000) },
        { name: "C", text: "z".repeat(9000) },
      ],
      ...synthesisBudget(7000),
    });
    expect(prompt.length).toBeLessThanOrEqual(7000);
    expect(synthesisBudget(null)).toEqual({});
  });

  it("제한을 넘는 질문은 보내지 않고 알린다 (대화도 만들지 않음)", async () => {
    useApp.setState({
      platform: "windows",
      projects: [],
      activeProject: null,
      chats: [],
      activeChat: null,
      chatLoading: false,
      conversations: {},
      toasts: [],
      statuses: {
        [argvAgent.id]: { id: argvAgent.id, installed: true, version: "1", path: argvAgent.program, error: null },
      },
    });
    await useApp.getState().ask(argvAgent.id, "x".repeat(7500));
    expect(bridge.runProcess).not.toHaveBeenCalled();
    expect(useApp.getState().chats).toEqual([]);
    expect(useApp.getState().toasts.at(-1)?.text).toContain("7,000자까지만");
  });
});
