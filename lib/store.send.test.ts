import { beforeEach, describe, expect, it, vi } from "vitest";

// 프로세스는 띄우지 않는다 — 무엇을 보냈는지만 지켜본다. 답은 "답변입니다" 한 줄 (텍스트 출력 에이전트 기준).
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  runProcess: vi.fn(async (_req: { program: string; args: string[] }, onEvent: (e: unknown) => void) => {
    onEvent({ event: "stdout", data: { line: "답변입니다" } });
    onEvent({ event: "exit", data: { code: 0, cancelled: false } });
  }),
  saveChat: vi.fn(async () => {}),
  cancelRun: vi.fn(async () => true),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { PRESETS, promptCost } = await import("./agents");
const { dirsPreamble } = await import("./projects");
const { keepRounds, preparePrompt, useApp, withHistory } = await import("./store");
type Round = import("./store").Round;
type Turn = import("./store").Turn;

const st = () => useApp.getState();
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const installed = (id: string) => ({ id, installed: true, version: "1", path: id, error: null });
/** Windows 에서 질문을 명령줄 인자로 받고(7000자 제한) 세션을 이어 가지 않는 에이전트. */
const copilot = PRESETS.find((d) => d.id === "copilot")!;
const done = (id: string, agentId: string, text: string, roundId?: string): Turn => ({
  id,
  agentId,
  prompt: "질문",
  text,
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "done",
  startedAt: 1,
  endedAt: 2,
  roundId,
});

beforeEach(() => {
  vi.clearAllMocks();
  useApp.setState({
    platform: "windows",
    projects: [{ id: "p", name: "p", dirs: ["D:\\work"] }],
    activeProject: "p",
    cwd: "D:\\work",
    stash: {},
    chats: [],
    activeChat: null,
    chatLoading: false,
    conversations: {},
    rounds: [],
    roundSeq: 0,
    toasts: [],
    draft: "",
    updating: false,
    selected: ["copilot"],
    statuses: { copilot: installed("copilot"), claude: installed("claude"), codex: installed("codex") },
    settings: { permission: "safe", agents: { copilot: { enabled: true } }, custom: [] },
  });
});

describe("보내기 전 검사 — 길이 초과 질문은 대화를 만들지 않고 입력을 지우지 않는다", () => {
  it("한 곳에도 보내지 못하면 broadcast 는 false, 대화·질문 기록을 만들지 않는다", () => {
    const draft = "x".repeat(7500);
    useApp.setState({ draft });
    expect(st().broadcast(draft)).toBe(false);
    expect(st().chats).toEqual([]);
    expect(st().activeChat).toBeNull();
    expect(st().rounds).toEqual([]);
    expect(st().roundSeq).toBe(0);
    expect(st().draft).toBe(draft); // 전송창은 false 를 받으면 입력을 비우지 않는다
    expect(bridge.runProcess).not.toHaveBeenCalled();
    expect(st().toasts.at(-1)?.text).toContain("7,000자까지만");
  });

  it("넘는 에이전트만 빼고 나머지에게는 보낸다 — 질문 기록에는 보낸 에이전트만", async () => {
    useApp.setState({ selected: ["copilot", "claude"] });
    expect(st().broadcast("x".repeat(7500))).toBe(true);
    await settle();
    expect(st().rounds.at(-1)?.agentIds).toEqual(["claude"]);
    expect(st().conversations.copilot).toBeUndefined();
    expect(st().conversations.claude.turns).toHaveLength(1);
    expect(st().toasts.some((x) => x.text.startsWith("Copilot CLI:"))).toBe(true);
  });

  it("ask 도 보내지 못하면 곧바로 false (칸의 입력이 남는다), 보내면 Promise", async () => {
    expect(st().ask("copilot", "x".repeat(7500))).toBe(false);
    const sent = st().ask("copilot", "짧은 질문");
    expect(sent).toBeInstanceOf(Promise);
    await sent;
    expect(bridge.runProcess).toHaveBeenCalledTimes(1);
  });

  it("불러오는 중·응답 중에도 false", () => {
    useApp.setState({ chatLoading: true });
    expect(st().broadcast("q")).toBe(false);
    expect(st().ask("copilot", "q")).toBe(false);
    useApp.setState({
      chatLoading: false,
      conversations: { copilot: { sessionId: null, turns: [{ ...done("t", "copilot", ""), status: "running" }] } },
    });
    expect(st().ask("copilot", "q")).toBe(false);
    expect(st().broadcast("q")).toBe(false);
  });
});

describe("Linux·macOS 는 인자 길이를 UTF-8 바이트로 잰다 (MAX_ARG_STRLEN 131072바이트)", () => {
  it("한글은 한 글자 3바이트 — 40,000자(120,000바이트)까지 보내고, 한 자 더하면 바이트로 알린다", () => {
    useApp.setState({ platform: "linux" });
    expect(promptCost("가".repeat(10), "linux")).toBe(30);
    expect(preparePrompt(st(), copilot, "가".repeat(40_000)).ok).toBe(true);
    const over = preparePrompt(st(), copilot, "가".repeat(40_001));
    expect(over.ok).toBe(false);
    expect(!over.ok && over.error).toContain("120,000바이트까지만");
    expect(!over.ok && over.error).toContain("지금 120,003바이트");
    // 영문은 바이트 = 글자
    expect(preparePrompt(st(), copilot, "a".repeat(120_000)).ok).toBe(true);
    // Windows 는 그대로 글자로 알린다
    useApp.setState({ platform: "windows" });
    const win = preparePrompt(st(), copilot, "가".repeat(7_000));
    expect(!win.ok && win.error).toContain("7,000자까지만");
  });

  it("앞선 문답을 붙일 때도 바이트로 잘라 맞춘다 — 한글 답이 길어도 기록을 버리지 않는다", () => {
    const turns = [done("t1", "copilot", "한글 답변 ".repeat(30_000))]; // 15만 자, 40만 바이트 넘음
    const measure = (s: string) => promptCost(s, "linux");
    const r = withHistory(turns, "다음 질문", 120_000, measure);
    expect(r.used).toBe(true);
    expect(measure(r.prompt)).toBeLessThanOrEqual(120_000);
    expect(measure(r.prompt)).toBeGreaterThan(110_000); // 자리를 거의 다 쓴다 (지나치게 덜어 내지 않는다)
    expect(r.prompt.endsWith("Current question:\n다음 질문")).toBe(true);
  });
});

describe("길이는 실제 명령줄에 들어가는 만큼 잰다", () => {
  it('Windows 배치 파일 이스케이프: 따옴표, " → "", % → %%cd:~,%, 끝·따옴표 앞 \\ 는 두 배', () => {
    expect(promptCost("abc", "unix")).toBe(3);
    expect(promptCost("abc", "windows")).toBe(5);
    expect(promptCost('a"b', "windows")).toBe(3 + 2 + 1);
    expect(promptCost("100%", "windows")).toBe(4 + 2 + 7);
    expect(promptCost('a\\"b', "windows")).toBe(4 + 2 + 2); // \ 하나 더, " 하나 더
    expect(promptCost("a\\", "windows")).toBe(2 + 2 + 1);
    expect(promptCost("a\\b", "windows")).toBe(3 + 2); // 따옴표 앞이 아닌 \ 는 그대로
  });

  it("% 가 많은 질문은 글자 수가 제한 안이어도 거절한다", () => {
    const prompt = "%".repeat(1000); // 1,000자지만 명령줄에서는 8,002자
    const check = preparePrompt(st(), copilot, prompt);
    expect(check.ok).toBe(false);
    expect(st().broadcast(prompt)).toBe(false);
    expect(st().chats).toEqual([]);
    expect(promptCost(prompt, "unix")).toBe(1000);
    useApp.setState({ platform: "linux" });
    expect(preparePrompt(st(), copilot, prompt).ok).toBe(true);
  });

  it("추가 폴더 머리말(플래그가 없는 CLI)도 길이에 넣는다", () => {
    const dirs = Array.from({ length: 5 }, (_, i) => `D:\\extra-${i}-${"d".repeat(40)}`);
    useApp.setState({ projects: [{ id: "p", name: "p", dirs: ["D:\\work", ...dirs] }] });
    const pre = dirsPreamble(dirs).length;
    const fits = "q".repeat(7000 - 2 - pre);
    expect(preparePrompt(st(), copilot, fits).ok).toBe(true);
    expect(preparePrompt(st(), copilot, `${fits}q`).ok).toBe(false);
  });

  it("기록 첨부도 같은 잣대로 줄인다 — 이스케이프로 길어지는 답이 있어도 제한 안", () => {
    const turns = [done("t1", "copilot", '"'.repeat(5000))];
    const measure = (s: string) => promptCost(s, "windows");
    const r = withHistory(turns, "next", 7000, measure);
    expect(r.used).toBe(true);
    expect(measure(r.prompt)).toBeLessThanOrEqual(7000);
    // 글자 수로만 쟀으면 넘쳤을 것
    expect(withHistory(turns, "next", 7000).prompt.length).toBeGreaterThan(r.prompt.length);
  });
});

describe("업데이트를 받는 동안은 새 질문·설치를 받지 않는다", () => {
  it("broadcast · ask · synthesize · install 모두 거절하고 이유를 알린다", async () => {
    useApp.setState({ updating: true });
    expect(st().broadcast("q")).toBe(false);
    expect(st().ask("copilot", "q")).toBe(false);
    expect(st().chats).toEqual([]);
    expect(st().toasts.at(-1)?.text).toContain("업데이트");
    useApp.setState({
      rounds: [{ id: "r", seq: 1, prompt: "q", agentIds: ["claude", "codex"], startedAt: 1 }],
      conversations: {
        claude: { sessionId: null, turns: [done("a", "claude", "A", "r")] },
        codex: { sessionId: null, turns: [done("b", "codex", "B", "r")] },
      },
    });
    expect(await st().synthesize("claude", "r", ["codex"])).toBe(false);
    await st().install("gemini");
    expect(st().installs.gemini).toBeUndefined();
    expect(st().toasts.at(-1)?.text).toContain("업데이트");
    expect(bridge.runProcess).not.toHaveBeenCalled();
  });
});

describe("합쳐 정리하기 — 세션이 없고 길이 제한이 있는 에이전트", () => {
  it("자기 답은 기록 첨부 대신 <answer> 블록으로 넣고, 이전 문답은 붙이지 않는다", async () => {
    const own = "내 답 ".repeat(500); // 2,500자 — 기록 첨부였다면 잘려 나갔다
    useApp.setState({
      rounds: [{ id: "r", seq: 1, prompt: "질문", agentIds: ["copilot", "claude"], startedAt: 1 }],
      conversations: {
        copilot: { sessionId: null, turns: [done("a", "copilot", own, "r")] },
        claude: { sessionId: null, turns: [done("b", "claude", "다른 답 ".repeat(500), "r")] },
      },
    });
    expect(await st().synthesize("copilot", "r", ["copilot", "claude"])).toBe(true);
    await settle();
    const args = bridge.runProcess.mock.calls[0][0].args;
    const sent = args[args.length - 1];
    expect(sent).toContain(`<answer agent="Copilot CLI">\n${own.trim()}\n</answer>`);
    expect(sent).toContain('<answer agent="Claude Code">');
    expect(sent).not.toContain("Previous conversation");
    expect(sent).toMatch(/당신\(Copilot CLI\)과 다른 AI 에이전트들이/);
    expect(promptCost(sent, "windows")).toBeLessThanOrEqual(7000);
    const turn = st().conversations.copilot.turns.at(-1)!;
    expect(turn.usedHistoryFallback).toBe(false);
    expect(turn.label).toBe("합쳐 정리하기: 내 답변과 Claude Code 답변 비교");
  });

  it("답변에 % 가 많아 이스케이프로 넘치면 몫을 줄여 제한 안에 맞춘다", async () => {
    useApp.setState({
      rounds: [{ id: "r", seq: 1, prompt: "질문", agentIds: ["claude", "codex"], startedAt: 1 }],
      conversations: {
        claude: { sessionId: null, turns: [done("a", "claude", "%".repeat(6000), "r")] },
        codex: { sessionId: null, turns: [done("b", "codex", "100% ".repeat(1500), "r")] },
      },
    });
    expect(await st().synthesize("copilot", "r", ["claude", "codex"])).toBe(true);
    await settle();
    const args = bridge.runProcess.mock.calls[0][0].args;
    expect(promptCost(args[args.length - 1], "windows")).toBeLessThanOrEqual(7000);
  });
});

describe("좋은 답 표시는 질문이 20개를 넘어도 남는다", () => {
  const round = (i: number, best?: string): Round => ({
    id: `r${i}`,
    seq: i,
    prompt: `q${i}`,
    agentIds: ["claude", "codex"],
    startedAt: i,
    ...(best ? { best } : {}),
  });

  it("오래된 질문은 덜어 내되 표시가 있는 질문은 남긴다", () => {
    const rounds = Array.from({ length: 25 }, (_, i) => round(i + 1, i === 1 ? "codex" : undefined));
    const kept = keepRounds(rounds);
    expect(kept.map((r) => r.id)).toEqual(["r2", ...rounds.slice(-19).map((r) => r.id)]);
    expect(keepRounds(rounds.slice(0, 10))).toEqual(rounds.slice(0, 10));
  });

  it("새 질문을 보내도 앞선 질문의 표시가 사라지지 않는다", async () => {
    useApp.setState({
      selected: ["claude"],
      rounds: Array.from({ length: 21 }, (_, i) => round(i + 1, i === 0 ? "claude" : undefined)),
      roundSeq: 21,
    });
    expect(st().broadcast("22번째 질문")).toBe(true);
    await settle();
    const ids = st().rounds.map((r) => r.id);
    expect(ids).toContain("r1");
    expect(st().rounds.find((r) => r.id === "r1")?.best).toBe("claude");
    expect(ids).not.toContain("r2");
    expect(st().rounds).toHaveLength(21);
  });
});
