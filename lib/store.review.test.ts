import { beforeEach, describe, expect, it, vi } from "vitest";

// 서로 검토시키기 — 프로세스는 띄우지 않고 누구에게 무엇을 보냈는지만 본다.
type Req = { program: string; args: string[]; stdin: string | null };
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  runProcess: vi.fn(async (_req: Req, onEvent: (e: unknown) => void) => {
    onEvent({ event: "stdout", data: { line: "검토 결과" } });
    onEvent({ event: "exit", data: { code: 0, cancelled: false } });
  }),
  saveChat: vi.fn(async (_id: string, _body: string) => {}),
  cancelRun: vi.fn(async () => true),
  workspaceDiff: vi.fn(async (_root: string, _base: string, _head: string) => ({ text: "", truncated: false })),
  // 분리를 켠 테스트만 쓴다 — 실행 직전에 저장소가 아니게 된 경우.
  workspacePrepare: vi.fn(async (): Promise<{ root: string; dir: string; head: string }> => {
    throw "[not-git] not a git repository";
  }),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { promptCost } = await import("./agents");
const { reviewCandidates, useApp } = await import("./store");
type Turn = import("./store").Turn;
type Round = import("./store").Round;

const st = () => useApp.getState();
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const installed = (id: string) => ({ id, installed: true, version: "1", path: id, error: null });
const answer = (agentId: string, text: string, over: Partial<Turn> = {}): Turn => ({
  id: `${agentId}-1`,
  agentId,
  roundId: "r1",
  roundSeq: 3,
  prompt: "버그 원인이 뭐야?",
  text,
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "done",
  startedAt: 1,
  endedAt: 2,
  ...over,
});
const round: Round = {
  id: "r1",
  seq: 3,
  prompt: "버그 원인이 뭐야?",
  agentIds: ["claude", "codex", "gemini"],
  startedAt: 1,
};
/** 보낸 프롬프트 — stdin 으로 받는 에이전트는 stdin, 인자로 받는 에이전트는 마지막 인자. */
const sentTo = (program: string) => {
  const req = bridge.runProcess.mock.calls.find(([r]) => r.program === program)?.[0];
  return req ? (req.stdin ?? req.args.at(-1)!) : undefined;
};

beforeEach(() => {
  vi.clearAllMocks();
  useApp.setState({
    platform: "windows",
    projects: [{ id: "p", name: "p", dirs: ["D:\\work"] }],
    activeProject: "p",
    cwd: "D:\\work",
    stash: {},
    chats: [{ id: "c", projectId: "p", title: "t", createdAt: 1, updatedAt: 1, lastPrompt: "q", asks: 1 }],
    activeChat: "c",
    chatLoading: false,
    rounds: [round],
    roundSeq: 3,
    toasts: [],
    updating: false,
    attachments: [],
    selected: ["claude", "codex", "gemini"],
    statuses: {
      claude: installed("claude"),
      codex: installed("codex"),
      gemini: installed("gemini"),
      copilot: installed("copilot"),
    },
    settings: { permission: "safe", agents: { copilot: { enabled: true } }, custom: [] },
    conversations: {
      claude: { sessionId: "s-claude", turns: [answer("claude", "Claude 답: 널 참조")] },
      codex: { sessionId: "s-codex", turns: [answer("codex", "Codex 답: 경쟁 상태")] },
      gemini: { sessionId: null, turns: [answer("gemini", "", { status: "error", error: "인증 실패" })] },
    },
  });
});

describe("서로 검토시키기", () => {
  it("기본 참여자는 그 라운드에 끝난 답이 있고 지금 보낼 수 있는 에이전트", () => {
    expect(reviewCandidates(st(), "r1")).toEqual(["claude", "codex"]);
    expect(reviewCandidates(st(), "없음")).toEqual([]);
    useApp.setState({
      conversations: {
        ...st().conversations,
        codex: { sessionId: null, turns: [answer("codex", "x"), { ...answer("codex", ""), id: "c2", roundId: undefined, status: "running" }] },
      },
    });
    expect(reviewCandidates(st(), "r1")).toEqual(["claude"]); // 응답 중이면 뺀다
  });

  it("새 라운드(kind review)를 만들고 참여자마다 다른 에이전트의 답을 보내 검토하게 한다", async () => {
    expect(await st().crossReview("r1")).toBe(true);
    const review = st().rounds.at(-1)!;
    expect(review).toMatchObject({
      seq: 4,
      prompt: "R3 답변 서로 검토",
      agentIds: ["claude", "codex"],
      kind: "review",
      source: "r1",
      question: "버그 원인이 뭐야?",
    });
    expect(st().roundSeq).toBe(4);
    expect(st().chats[0]).toMatchObject({ lastPrompt: "R3 답변 서로 검토", asks: 2 });
    await settle();
    const toClaude = sentTo("claude")!;
    // 자기 답은 세션이 기억하므로 다시 붙이지 않고, 다른 에이전트 답만 보낸다
    expect(toClaude).toContain('<answer agent="Codex">\nCodex 답: 경쟁 상태\n</answer>');
    expect(toClaude).not.toContain("Claude 답");
    expect(toClaude).toContain("<question>\n버그 원인이 뭐야?\n</question>");
    expect(toClaude).toMatch(/당신이 앞서 한 답변과 견주어 검토/);
    expect(toClaude).toMatch(/틀린 내용, 빠뜨린 내용/);
    expect(toClaude).toMatch(/고친 최종 답변/);
    const toCodex = sentTo("codex")!;
    expect(toCodex).toContain('<answer agent="Claude Code">\nClaude 답: 널 참조\n</answer>');
    expect(toCodex).not.toContain("Codex 답");
    // 오류로 끝난 답은 검토 거리가 아니다
    expect(toClaude).not.toContain("Gemini");
    const turn = st().conversations.claude.turns.at(-1)!;
    expect(turn).toMatchObject({ roundId: review.id, roundSeq: 4, label: "R3 서로 검토: 내 답변과 Codex 답변" });
  });

  it("끝난 답이 2개가 안 되면 보내지 않는다", async () => {
    expect(await st().crossReview("r1", ["claude", "gemini"])).toBe(false);
    expect(st().toasts.at(-1)?.text).toBe("서로 검토하려면 끝난 답변이 2개 이상 있어야 합니다");
    expect(st().rounds).toHaveLength(1);
    expect(bridge.runProcess).not.toHaveBeenCalled();
  });

  it("불러오는 중·업데이트 중에는 거절한다", async () => {
    useApp.setState({ chatLoading: true });
    expect(await st().crossReview("r1")).toBe(false);
    useApp.setState({ chatLoading: false, updating: true });
    expect(await st().crossReview("r1")).toBe(false);
    expect(st().toasts.at(-1)?.text).toContain("업데이트");
    expect(st().rounds).toHaveLength(1);
  });

  it("답이 없는 에이전트도 고르면 다른 답들을 견주어 검토한다", async () => {
    expect(await st().crossReview("r1", ["claude", "codex", "gemini"])).toBe(true);
    expect(st().rounds.at(-1)?.agentIds).toEqual(["claude", "codex", "gemini"]);
    await settle();
    const toGemini = sentTo("gemini")!;
    expect(toGemini).toContain('<answer agent="Claude Code">');
    expect(toGemini).toContain('<answer agent="Codex">');
    expect(toGemini).toMatch(/여러 AI 에이전트가 따로 낸 답변입니다\. 검토해 주세요/);
    expect(st().conversations.gemini.turns.at(-1)?.label).toBe("R3 검토: Claude Code · Codex 답변");
  });

  it("응답 중인 에이전트는 빼고 알린다 — 남은 에이전트가 없으면 보내지 않는다", async () => {
    useApp.setState({
      conversations: {
        ...st().conversations,
        gemini: { sessionId: null, turns: [{ ...answer("gemini", ""), roundId: undefined, status: "running" }] },
      },
    });
    expect(await st().crossReview("r1", ["claude", "codex", "gemini"])).toBe(true);
    expect(st().rounds.at(-1)?.agentIds).toEqual(["claude", "codex"]);
    expect(st().toasts.some((x) => x.text.startsWith("Gemini CLI: 응답 중"))).toBe(true);
  });

  it("세션이 없고 길이 제한이 있으면 자기 답을 맨 앞에 직접 넣고, 앞선 문답은 붙이지 않는다", async () => {
    useApp.setState({
      rounds: [{ ...round, agentIds: ["copilot", "claude"] }],
      conversations: {
        copilot: { sessionId: null, turns: [answer("copilot", "Copilot 답 ".repeat(300))] },
        claude: { sessionId: "s", turns: [answer("claude", "Claude 답")] },
      },
    });
    expect(await st().crossReview("r1")).toBe(true);
    await settle();
    const sent = sentTo("copilot")!;
    expect(sent.indexOf('<answer agent="Copilot CLI">')).toBeLessThan(sent.indexOf('<answer agent="Claude Code">'));
    expect(sent).toMatch(/당신\(Copilot CLI\)과 다른 AI 에이전트들이/);
    expect(sent).not.toContain("Previous conversation");
    expect(promptCost(sent, "windows")).toBeLessThanOrEqual(7000);
    expect(st().conversations.copilot.turns.at(-1)).toMatchObject({ usedHistoryFallback: false, noHistory: true });
    // 다시 보내도 앞선 문답을 붙이지 않는다 (자기 답을 이미 담은 프롬프트)
    bridge.runProcess.mockClear();
    st().retry("copilot");
    await settle();
    const again = sentTo("copilot")!;
    expect(again).toBe(sent);
    expect(st().conversations.copilot.turns.at(-1)).toMatchObject({ usedHistoryFallback: false, noHistory: true });
  });

  describe("세션에 기대 자기 답을 뺀 프롬프트인데, 실행 직전에 그 세션을 못 쓰게 되면 자기 답을 직접 담아 보낸다", () => {
    /** 분리해서 만든 세션이 있는 Cursor (인자로 받아 길이 제한 있음) — 보내고 나서 폴더가 저장소가 아니게 된다. */
    const isolatedCursor = () =>
      useApp.setState({
        projects: [{ id: "p", name: "p", dirs: ["D:\\work"], isolate: true }],
        rounds: [{ ...round, agentIds: ["cursor", "claude"] }],
        statuses: { cursor: installed("cursor"), claude: installed("claude") },
        settings: { permission: "safe", agents: { cursor: { enabled: true } }, custom: [] },
        conversations: {
          cursor: { sessionId: "s-cur", isolated: true, turns: [answer("cursor", "Cursor 답 ".repeat(600))] },
          claude: { sessionId: "s", isolated: true, turns: [answer("claude", "Claude 답")] },
        },
      });
    const checkFresh = () => {
      const req = bridge.runProcess.mock.calls.find(([r]) => r.program === "cursor-agent")![0];
      const sent = req.args.at(-1)!;
      expect(req.args).not.toContain("--resume");
      expect(sent).toContain('<answer agent="Cursor CLI">');
      expect(sent).toContain("Cursor 답");
      expect(sent).not.toContain("Previous conversation");
      expect(promptCost(sent, "windows")).toBeLessThanOrEqual(7000);
      const last = st().conversations.cursor.turns.at(-1)!;
      expect(last).toMatchObject({ prompt: sent, usedHistoryFallback: false, noHistory: true });
      // 이제 자기 답을 담은 프롬프트 자체가 턴에 있다 — 다시 만들 재료는 남기지 않는다
      expect(last.fresh).toBeUndefined();
      return sent;
    };

    it("서로 검토 — 다시 보내기도 같은 프롬프트", async () => {
      isolatedCursor();
      expect(await st().crossReview("r1")).toBe(true);
      await settle();
      const sent = checkFresh();
      bridge.runProcess.mockClear();
      st().retry("cursor");
      await settle();
      expect(sentTo("cursor-agent")).toBe(sent);
    });

    it("합쳐 정리하기", async () => {
      isolatedCursor();
      expect(await st().synthesize("cursor", "r1", ["cursor", "claude"])).toBe(true);
      await settle();
      checkFresh();
    });

    /**
     * 세션이 있는 Cursor 에게 서로 검토(send)를 보내고, 처음 Cursor 는 세션을 이어 가다 아무것도 못 내고 실패한다 →
     * 세션을 버린다. 그 첫 실행의 요청과 저장된 그 턴을 돌려준다.
     */
    const reviewFailsOnce = async (send = () => st().crossReview("r1"), claudeText = "Claude 답") => {
      useApp.setState({
        rounds: [{ ...round, agentIds: ["cursor", "claude"] }],
        statuses: { cursor: installed("cursor"), claude: installed("claude") },
        settings: { permission: "safe", agents: { cursor: { enabled: true } }, custom: [] },
        conversations: {
          cursor: { sessionId: "s-cur", turns: [answer("cursor", "Cursor 답 ".repeat(600))] },
          claude: { sessionId: "s", turns: [answer("claude", claudeText)] },
        },
      });
      let failed = false;
      bridge.runProcess.mockImplementation(async (req: Req, onEvent: (e: unknown) => void) => {
        if (req.program === "cursor-agent" && !failed) {
          failed = true;
          onEvent({ event: "exit", data: { code: 1, cancelled: false } });
          return;
        }
        onEvent({ event: "stdout", data: { line: "검토 결과" } });
        onEvent({ event: "exit", data: { code: 0, cancelled: false } });
      });
      expect(await send()).toBe(true);
      await settle();
      const first = bridge.runProcess.mock.calls.find(([r]) => r.program === "cursor-agent")![0];
      const body = JSON.parse(bridge.saveChat.mock.calls.at(-1)![1]) as {
        conversations: Record<string, { turns: Turn[] }>;
      };
      return { first, saved: body.conversations.cursor.turns.at(-1)! };
    };
    const restoreRun = () =>
      bridge.runProcess.mockReset().mockImplementation(async (_req: Req, onEvent: (e: unknown) => void) => {
        onEvent({ event: "stdout", data: { line: "검토 결과" } });
        onEvent({ event: "exit", data: { code: 0, cancelled: false } });
      });

    it("세션으로 보낸 턴이 세션째 실패한 뒤 다시 보내면, 자기 답을 직접 담은 쪽을 다시 만들어 보낸다", async () => {
      const { first } = await reviewFailsOnce();
      expect(first.args).toContain("--resume");
      expect(first.args.at(-1)).not.toContain('<answer agent="Cursor CLI">');
      expect(st().conversations.cursor.sessionId).toBeNull();
      // 다시 만들 재료만 남긴다 (프롬프트 전문이 아니라)
      expect(st().conversations.cursor.turns.at(-1)?.fresh).toEqual({
        kind: "review",
        round: "r1",
        peers: ["cursor", "claude"],
      });

      bridge.runProcess.mockClear();
      st().retry("cursor");
      await settle();
      const again = bridge.runProcess.mock.calls.find(([r]) => r.program === "cursor-agent")![0];
      const sent = again.args.at(-1)!;
      expect(again.args).not.toContain("--resume");
      expect(sent).toContain('<answer agent="Cursor CLI">');
      expect(sent).toContain("Cursor 답");
      expect(sent).not.toContain("Previous conversation");
      expect(promptCost(sent, "windows")).toBeLessThanOrEqual(7000);
      expect(st().conversations.cursor.turns.at(-1)).toMatchObject({ prompt: sent, noHistory: true });
      expect(st().conversations.cursor.turns.at(-1)?.fresh).toBeUndefined();
      restoreRun();
    });

    it("세션 기준으로 길이를 꽉 채운 프롬프트도, 세션 없이 다시 보낼 때는 길이를 재기 전에 재료로 다시 만든다", async () => {
      // 추가 폴더가 많은 프로젝트 — Cursor 는 폴더 플래그가 없어 세션 없이 보낼 때 폴더 목록 머리말이 앞에 붙는다.
      const extra = Array.from({ length: 100 }, (_, i) => `D:\\workspace\\shared\\library-module-folder-${i}`);
      useApp.setState({ projects: [{ id: "p", name: "p", dirs: ["D:\\work", ...extra] }] });
      const { first, saved } = await reviewFailsOnce(undefined, "Claude 답 ".repeat(3000));
      expect(first.args).toContain("--resume");
      expect(st().conversations.cursor.sessionId).toBeNull();
      // 처음 프롬프트를 그대로 세션 없이 보내면 머리말 때문에 길이 제한을 넘는다 — 이 시험이 그 경우를 다룬다는 확인
      const { findAgent, preparePrompt } = await import("./store");
      expect(preparePrompt(st(), findAgent([], "cursor")!, saved.prompt, true).ok).toBe(false);

      bridge.runProcess.mockClear();
      st().retry("cursor");
      await settle();
      expect(st().toasts.map((t) => t.text).join("\n")).not.toMatch(/명령줄 인자/);
      const again = bridge.runProcess.mock.calls.find(([r]) => r.program === "cursor-agent")?.[0];
      expect(again).toBeDefined();
      const sent = again!.args.at(-1)!;
      expect(again!.args).not.toContain("--resume");
      expect(sent).toContain('<answer agent="Cursor CLI">');
      expect(sent).toContain(extra[0]); // 추가 폴더 머리말
      expect(promptCost(sent, "windows")).toBeLessThanOrEqual(7000);
      restoreRun();
    });

    it("대화 파일에는 다시 만들 재료만 저장한다 — 자기 답을 담은 프롬프트 전문은 없다", async () => {
      const { saved } = await reviewFailsOnce();
      expect(saved.fresh).toEqual({ kind: "review", round: "r1", peers: ["cursor", "claude"] });
      const size = JSON.stringify(saved).length;
      // 자기 답(약 4천 자)을 담은 프롬프트를 하나 더 저장하지 않는다
      expect(JSON.stringify(saved)).not.toContain("Cursor 답 Cursor 답");
      expect(size).toBeLessThan(saved.prompt.length + 1500);
      // 다시 열어도 재료는 남는다
      const { parseChat, serializeChat } = await import("./chats");
      const body = serializeChat({ conversations: st().conversations, rounds: st().rounds, roundSeq: 0 }, "D:\\work");
      const back = parseChat(body, { known: () => true, root: "D:\\work", samePath: (a, b) => a === b });
      expect(back.conversations.cursor.turns.at(-1)?.fresh).toEqual(saved.fresh);
      restoreRun();
    });

    it("합쳐 정리하기도 재료(라운드·고른 답)만 남기고, 다시 보낼 때 세션이 없으면 다시 만들어 보낸다", async () => {
      const { saved } = await reviewFailsOnce(() => st().synthesize("cursor", "r1", ["cursor", "claude"]));
      expect(saved.fresh).toEqual({ kind: "synthesis", round: "r1", sources: ["claude"] });
      expect(JSON.stringify(saved)).not.toContain("Cursor 답 Cursor 답");
      bridge.runProcess.mockClear();
      st().retry("cursor");
      await settle();
      const again = bridge.runProcess.mock.calls.find(([r]) => r.program === "cursor-agent")![0];
      const sent = again.args.at(-1)!;
      expect(again.args).not.toContain("--resume");
      expect(sent).toContain('<answer agent="Cursor CLI">');
      expect(sent).toContain('<answer agent="Claude Code">');
      expect(promptCost(sent, "windows")).toBeLessThanOrEqual(7000);
      expect(st().conversations.cursor.turns.at(-1)).toMatchObject({ prompt: sent, noHistory: true });
      restoreRun();
    });

    it("검토한 라운드가 빠져 다시 만들 수 없으면 처음 프롬프트를 그대로 보낸다", async () => {
      await reviewFailsOnce();
      const before = st().conversations.cursor.turns.at(-1)!.prompt;
      useApp.setState((s) => ({ rounds: s.rounds.filter((r) => r.id !== "r1") }));
      bridge.runProcess.mockClear();
      st().retry("cursor");
      await settle();
      const sent = bridge.runProcess.mock.calls.find(([r]) => r.program === "cursor-agent")![0].args.at(-1)!;
      expect(sent.endsWith(before)).toBe(true);
      expect(sent).not.toContain('<answer agent="Cursor CLI">');
      expect(st().conversations.cursor.turns.at(-1)?.prompt).toBe(before);
      restoreRun();
    });
  });

  it("세션이 없으면 길이 제한이 없어도 자기 답을 직접 넣는다 — 앞선 문답은 최근 몇 턴만 붙어 오래된 라운드의 답이 빠질 수 있다", async () => {
    // Claude 는 stdin 으로 받아 길이 제한이 없다. 그 라운드 뒤로 다른 문답이 여럿 쌓였다.
    const later = Array.from({ length: 7 }, (_, i) =>
      answer("claude", `나중 답 ${i}`, { id: `later-${i}`, roundId: undefined, prompt: `나중 질문 ${i}` }),
    );
    useApp.setState({
      conversations: {
        claude: { sessionId: null, turns: [answer("claude", "Claude 옛 답: 널 참조"), ...later] },
        codex: { sessionId: null, turns: [answer("codex", "Codex 답")] },
      },
      rounds: [{ ...round, agentIds: ["claude", "codex"] }],
    });
    expect(await st().crossReview("r1", ["claude", "codex"])).toBe(true);
    await settle();
    const sent = sentTo("claude")!;
    expect(sent).toContain('<answer agent="Claude Code">\nClaude 옛 답: 널 참조\n</answer>');
    expect(sent).not.toContain("Previous conversation");
    expect(st().conversations.claude.turns.at(-1)).toMatchObject({ noHistory: true });
  });

  it("길이 제한 안에 들도록 답변을 잘라 보낸다 (이스케이프로 길어지는 글자 포함)", async () => {
    useApp.setState({
      rounds: [{ ...round, agentIds: ["copilot", "claude", "codex"] }],
      conversations: {
        copilot: { sessionId: null, turns: [answer("copilot", "짧은 답")] },
        claude: { sessionId: "s", turns: [answer("claude", "%".repeat(6000))] },
        codex: { sessionId: "s2", turns: [answer("codex", '"인용" '.repeat(2000))] },
      },
    });
    expect(await st().crossReview("r1")).toBe(true);
    await settle();
    expect(promptCost(sentTo("copilot")!, "windows")).toBeLessThanOrEqual(7000);
  });

  it("검토 라운드를 다시 검토하면 맨 처음 질문을 보낸다 — 원래 라운드가 목록에서 빠져도", async () => {
    expect(await st().crossReview("r1")).toBe(true);
    await settle();
    const review = st().rounds.at(-1)!;
    // 오래된 질문은 목록에서 덜어 낸다 (keepRounds) — 원래 라운드가 없어도 검토 라운드가 담아 둔 질문을 쓴다
    useApp.setState({ rounds: [review] });
    bridge.runProcess.mockClear();
    expect(await st().crossReview(review.id)).toBe(true);
    await settle();
    expect(sentTo("claude")).toContain("<question>\n버그 원인이 뭐야?\n</question>");
    expect(sentTo("claude")).not.toContain("R3 답변 서로 검토");
    expect(st().rounds.at(-1)).toMatchObject({
      prompt: "R4 답변 서로 검토",
      source: review.id,
      seq: 5,
      question: "버그 원인이 뭐야?",
    });
  });
});

describe("코드 변경도 함께 검토한다", () => {
  /** 커밋 이름을 테스트마다 달리 한다 — 읽어 둔 차이는 앱이 켜져 있는 동안 남는다. */
  const ws = (head: string, files = [{ path: "src/a.ts", status: "M" as const, added: 1, removed: 1 }]) => ({
    source: "D:\\work",
    root: `D:\\copies\\${head}`,
    base: "base",
    head,
    files,
  });
  const diffOf = (head: string) => `diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+from ${head}\n`;
  const setup = (claude: Partial<Turn>, codex: Partial<Turn>, sessions = true) =>
    useApp.setState({
      conversations: {
        claude: { sessionId: sessions ? "s1" : null, turns: [answer("claude", "Claude 답", claude)] },
        codex: { sessionId: "s2", turns: [answer("codex", "Codex 답", codex)] },
      },
    });
  beforeEach(() => {
    bridge.runProcess.mockReset();
    bridge.runProcess.mockImplementation(async (_req: Req, onEvent: (e: unknown) => void) => {
      onEvent({ event: "stdout", data: { line: "검토 결과" } });
      onEvent({ event: "exit", data: { code: 0, cancelled: false } });
    });
    bridge.workspaceDiff.mockImplementation(async (_r, _b, head) => ({ text: diffOf(head), truncated: false }));
  });

  it("다른 에이전트가 바꾼 파일과 차이를 답변 아래에 붙여 보낸다", async () => {
    setup({ workspace: ws("c1") }, { workspace: ws("x1") });
    expect(await st().crossReview("r1")).toBe(true);
    await settle();
    const toClaude = sentTo("claude")!;
    expect(toClaude).toContain('<changes agent="Codex">\nM src/a.ts (+1 -1)');
    expect(toClaude).toContain("+from x1");
    expect(toClaude).not.toContain("+from c1"); // 자기 변경은 세션과 작업 폴더에 있다
    expect(sentTo("codex")).toContain("+from c1");
  });

  it("세션이 없으면 자기 변경도 자기 답과 함께 붙인다 · 합쳐 정리하기도 같다", async () => {
    setup({ workspace: ws("c2") }, { workspace: ws("x2") }, false);
    expect(await st().synthesize("claude", "r1", ["claude", "codex"])).toBe(true);
    await settle();
    const sent = sentTo("claude")!;
    expect(sent.indexOf("+from c2")).toBeGreaterThan(0);
    expect(sent.indexOf("+from c2")).toBeLessThan(sent.indexOf("+from x2"));
  });

  it("차이를 읽지 못하면 파일 목록만 보내고, 바꾼 것이 없으면 답변만 보낸다", async () => {
    bridge.workspaceDiff.mockRejectedValue("[gone] 사라짐");
    setup({ workspace: ws("c3", []) }, { workspace: ws("x3") });
    expect(await st().crossReview("r1")).toBe(true);
    await settle();
    expect(sentTo("claude")).toMatch(/M src\/a\.ts \(\+1 -1\)\n\n\(차이를 읽지 못해/);
    expect(sentTo("codex")).not.toContain("<changes");
    expect(bridge.workspaceDiff).toHaveBeenCalledTimes(1);
  });

  it("차이를 읽는 동안 다른 대화로 옮기면 보내지 않는다", async () => {
    setup({ workspace: ws("c4") }, { workspace: ws("x4") });
    const sending = st().crossReview("r1");
    useApp.setState({ activeChat: "other" });
    expect(await sending).toBe(false);
    expect(bridge.runProcess).not.toHaveBeenCalled();
    expect(st().rounds).toHaveLength(1);
  });

  it("명령줄 길이 제한이 있는 에이전트에게는 긴 차이를 줄여 보낸다", async () => {
    bridge.workspaceDiff.mockImplementation(async () => ({
      text: `diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n${'+say("100%")\n'.repeat(5000)}`,
      truncated: false,
    }));
    useApp.setState({
      rounds: [{ ...round, agentIds: ["copilot", "claude"] }],
      conversations: {
        copilot: { sessionId: null, turns: [answer("copilot", "Copilot 답 ".repeat(300), { workspace: ws("p5") })] },
        claude: { sessionId: "s", turns: [answer("claude", "Claude 답 ".repeat(300), { workspace: ws("c5") })] },
      },
    });
    expect(await st().crossReview("r1")).toBe(true);
    await settle();
    const sent = sentTo("copilot")!;
    expect(promptCost(sent, "windows")).toBeLessThanOrEqual(7000);
    expect(sent.match(/<changes /g)).toHaveLength(2);
    expect(sent).toMatch(/줄 생략/);
  });

  const tested = (over: Partial<NonNullable<Turn["test"]>> = {}): NonNullable<Turn["test"]> => ({
    command: "npm test",
    status: "failed",
    exitCode: 1,
    output: ["[multi-chat] 앱 알림", "× cart.test.ts", "expected 0 to be 1"],
    startedAt: 1e9,
    endedAt: 1e9 + 5,
    ...over,
  });

  it("테스트 결과도 보낸다 — 실패면 출력까지, 통과면 결과만. 자기 결과는 세션이 모르니 따로 붙인다", async () => {
    setup(
      { workspace: ws("c6"), test: tested({ status: "passed", exitCode: 0, output: ["모두 통과한 출력"] }) },
      { workspace: ws("x6"), test: tested() },
    );
    expect(await st().crossReview("r1")).toBe(true);
    await settle();
    const toClaude = sentTo("claude")!;
    expect(toClaude).toContain('<tests agent="Codex">\n$ npm test\nFAILED (exit code 1)\n\n× cart.test.ts\nexpected 0 to be 1\n</tests>');
    expect(toClaude).toContain('<tests agent="Claude Code (you)">\n$ npm test\nPASSED\n</tests>');
    expect(toClaude).not.toContain("앱 알림");
    expect(toClaude).not.toContain("모두 통과한 출력");
  });

  it("세션 없이 보내면 자기 결과는 자기 답 아래에 한 번만 붙는다", async () => {
    setup({ workspace: ws("c7"), test: tested() }, { workspace: ws("x7") }, false);
    expect(await st().synthesize("claude", "r1", ["claude", "codex"])).toBe(true);
    await settle();
    expect(sentTo("claude")!.match(/<tests agent=/g)).toHaveLength(1);
    expect(sentTo("claude")).toContain('<tests agent="Claude Code">');
  });

  it("끝나지 않은 테스트와, 그 답 뒤에 코드가 더 바뀐 다음 돌린 테스트는 보내지 않는다", async () => {
    setup({ workspace: ws("c8"), test: tested({ status: "cancelled" }) }, { workspace: ws("x8"), test: tested() });
    useApp.setState((s) => {
      const codex = s.conversations.codex;
      const later = { ...codex.turns[0], id: "later", roundId: undefined, startedAt: 1e9 - 1, test: undefined };
      return { conversations: { ...s.conversations, codex: { ...codex, turns: [...codex.turns, later] } } };
    });
    expect(await st().crossReview("r1")).toBe(true);
    await settle();
    expect(sentTo("claude")).not.toContain("<tests");
    expect(sentTo("codex")).not.toContain("<tests");
  });
});
