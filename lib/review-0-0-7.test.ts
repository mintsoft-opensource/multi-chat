import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  runProcess: vi.fn(async (_req: { program: string; args: string[]; stdin?: string | null; envKeys: string[] }, onEvent: (e: unknown) => void) =>
    onEvent({ event: "exit", data: { code: 0, cancelled: false } }),
  ),
  saveChat: vi.fn(async () => {}),
  secretStatus: vi.fn(async (_q: unknown): Promise<unknown[]> => []),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { PRESETS, customToDef, honorsPermission } = await import("./agents");
const { createParser } = await import("./parsers");
const { applyEvent, finalizeTurn, useApp } = await import("./store");
type Turn = import("./store").Turn;

const st = () => useApp.getState();
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const turn = (over: Partial<Turn> = {}): Turn => ({
  id: "t",
  agentId: "codex",
  prompt: "질문",
  text: "",
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "running",
  startedAt: 1,
  ...over,
});
const play = (kind: "codex" | "gemini" | "claude", lines: object[], code = 0) => {
  const parse = createParser(kind);
  const t = lines.flatMap((l) => parse(JSON.stringify(l))).reduce(applyEvent, turn());
  return finalizeTurn(t, code, false);
};
const message = (text: string, id?: string) => ({ type: "item.completed", item: { id, type: "agent_message", text } });

describe("출력 읽기", () => {
  it("Codex 가 오류를 낸 뒤 끝까지 답했으면 실패가 아니라 경고다", () => {
    const t = play("codex", [{ type: "error", message: "Reconnecting... 1/5" }, message("답"), { type: "turn.completed" }]);
    expect(t).toMatchObject({ status: "done", text: "답", warnings: ["Reconnecting... 1/5"] });
    expect(t.error).toBeUndefined();
  });

  it("끝내지 못했으면 그대로 오류다", () => {
    const err = { type: "error", message: "quota" };
    expect(play("codex", [err, { type: "turn.failed", error: { message: "quota" } }], 1)).toMatchObject({
      status: "error",
      error: "quota",
    });
    expect(play("codex", [err])).toMatchObject({ status: "error", error: "quota" });
    expect(play("gemini", [err, { type: "result", status: "error" }]).status).toBe("error");
    expect(play("gemini", [err, { type: "result", status: "success" }]).status).toBe("done");
  });

  it("Codex 의 이어진 두 메시지는 문단으로 나뉘고, id 없는 활동도 모두 보인다", () => {
    const cmd = (command: string) => ({ type: "item.completed", item: { type: "command_execution", command } });
    const t = play("codex", [message("살펴볼게요.", "1"), message("끝났습니다.", "2"), cmd("ls"), cmd("pwd")]);
    expect(t.text).toBe("살펴볼게요.\n\n끝났습니다.");
    expect(t.activities.map((a) => a.detail)).toEqual(["ls", "pwd"]);
  });

  it("Claude 서브에이전트의 글은 본문에 섞지 않고 도구만 활동으로 보인다", () => {
    const say = (content: object[], parent: string | null = null) => ({
      type: "assistant",
      parent_tool_use_id: parent,
      message: { content },
    });
    const t = play("claude", [
      say([{ type: "text", text: "본문 1" }]),
      say([{ type: "text", text: "내부 보고" }, { type: "tool_use", name: "Grep", input: { pattern: "x" } }], "toolu_1"),
      { type: "stream_event", parent_tool_use_id: "toolu_1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "내부" } } },
      say([{ type: "text", text: "본문 2" }]),
    ]);
    expect(t.text).not.toContain("내부");
    expect(t.text).toContain("본문 2");
    expect(t.activities).toEqual([{ label: "Grep", detail: "x" }]);
  });
});

describe("권한", () => {
  it("권한 단계가 명령을 바꾸지 않는 CLI 를 가려낸다", () => {
    const ignoring = PRESETS.filter((d) => !honorsPermission(d)).map((d) => d.id);
    expect(ignoring).toEqual(["opencode", "auggie", "continue", "grok", "goose"]);
    const custom = { id: "c", name: "c", program: "c", argsTemplate: "-p {prompt}", parser: "text" as const, color: "#fff" };
    expect(honorsPermission(customToDef(custom))).toBe(false);
  });

  it("Codex 추가 인자가 샌드박스를 정했으면 어느 단계에서도 겹쳐 넘기지 않는다", () => {
    const codex = PRESETS.find((d) => d.id === "codex")!;
    for (const permission of ["safe", "edit", "full"] as const) {
      const extraArgs = ["-s", "danger-full-access"];
      const { args } = codex.build({ prompt: "x", sessionId: null, model: null, permission, extraArgs });
      expect(args.filter((a) => a === "-s" || a.startsWith("--dangerously"))).toEqual(["-s"]);
    }
  });
});

describe("대화와 설정", () => {
  const installed = (id: string) => ({ id, installed: true, version: "1", path: id, error: null });
  const meta = (id: string) => ({ id, projectId: "p", title: id, createdAt: 1, updatedAt: 1 });
  const session = (agentId: string) => ({
    conversations: { [agentId]: { sessionId: null, turns: [turn({ agentId, status: "done", text: "답", endedAt: 2 })] } },
    rounds: [],
    roundSeq: 0,
    focused: null,
  });
  beforeEach(() => {
    vi.clearAllMocks();
    useApp.setState({
      platform: "macos",
      projects: [{ id: "p", name: "p", dirs: ["/work"] }],
      activeProject: "p",
      cwd: "/work",
      chats: [meta("a"), meta("b")] as never,
      activeChat: "a",
      chatLoading: false,
      ...(session("claude") as object),
      stash: { b: session("codex") } as never,
      statuses: Object.fromEntries(["claude", "codex", "gemini"].map((id) => [id, installed(id)])),
      settings: { permission: "full", agents: {}, custom: [] },
      selected: ["claude"],
      panelDrafts: {},
      secrets: {},
      savedSecrets: [],
      savedPrompts: [],
      toasts: [],
    });
  });

  it("고른 에이전트의 답이 없는 대화를 열면 그 대화의 에이전트를 고른다", () => {
    st().openChat("b");
    expect(st().selected).toEqual(["codex"]);
    useApp.setState({ selected: ["claude", "gemini"] });
    st().openChat("a");
    expect(st().selected).toEqual(["claude", "gemini"]); // 하나라도 보이면 고른 그대로
  });

  it("칸에 쓰던 글은 그 대화에 남는다", () => {
    st().setPanelDraft("claude", "대화 a 의 글");
    st().openChat("b");
    expect(st().panelDrafts).toEqual({});
    st().openChat("a");
    expect(st().panelDrafts).toEqual({ claude: "대화 a 의 글" });
  });

  it("띄우기 전에 권한을 낮추면 낮춘 권한으로 실행한다", async () => {
    let go = () => {};
    bridge.existingDirs.mockImplementationOnce((dirs) => new Promise((r) => (go = () => r(dirs))));
    useApp.setState({ projects: [{ id: "p", name: "p", dirs: ["/work", "/more"] }] });
    st().ask("claude", "고쳐줘");
    await settle();
    expect(bridge.runProcess).not.toHaveBeenCalled();
    st().setPermission("safe");
    go();
    await settle();
    expect(bridge.runProcess.mock.calls[0][0].args).not.toContain("--dangerously-skip-permissions");
  });

  it("저장했던 키를 읽지 못하면 '없음'으로 보지 않고 백엔드에 넘겨 경고하게 한다", async () => {
    const row = (name: string, over: object) => ({ name, stored: false, preview: null, system: false, ...over });
    bridge.secretStatus.mockResolvedValueOnce([row("ANTHROPIC_API_KEY", { stored: true })]);
    await st().refreshSecrets();
    const locked = [row("ANTHROPIC_API_KEY", { error: "locked" }), row("CODEX_API_KEY", { error: "locked" })];
    bridge.secretStatus.mockResolvedValueOnce(locked);
    await st().refreshSecrets();
    st().ask("claude", "질문");
    st().ask("codex", "질문");
    await settle();
    const keys = Object.fromEntries(bridge.runProcess.mock.calls.map(([r]) => [r.program, r.envKeys]));
    expect(keys).toEqual({ claude: ["ANTHROPIC_API_KEY"], codex: [] }); // 저장한 적 없는 키로는 알리지 않는다
    bridge.secretStatus.mockResolvedValueOnce([row("ANTHROPIC_API_KEY", {})]);
    await st().refreshSecrets();
    expect(st().savedSecrets).toEqual([]);
  });

  it("서로 검토의 답을 합쳐 정리할 때 표시말이 아니라 원래 질문을 넘긴다", async () => {
    const answers = (agentId: string) => ({
      sessionId: null,
      turns: [turn({ id: agentId, agentId, roundId: "r2", status: "done", text: `${agentId} 검토`, endedAt: 2 })],
    });
    const round = { id: "r2", seq: 2, prompt: "R1 답변 서로 검토", question: "버그 원인이 뭐야?", kind: "review" };
    useApp.setState({
      rounds: [{ ...round, agentIds: ["claude", "codex"], startedAt: 1 }] as never,
      conversations: { claude: answers("claude"), codex: answers("codex") },
      selected: ["claude", "codex"],
    });
    expect(await st().synthesize("claude", "r2", ["claude", "codex"])).toBe(true);
    await settle();
    const sent = bridge.runProcess.mock.calls[0][0].stdin!;
    expect(sent).toContain("버그 원인이 뭐야?");
    expect(sent).not.toContain("R1 답변 서로 검토");
  });

  it("지운 저장 질문은 알림에서 되돌릴 수 있다", () => {
    st().savePrompt("자주 쓰는 질문");
    const [saved] = st().savedPrompts;
    useApp.setState({ toasts: [] });
    st().deleteSavedPrompt(saved.id);
    expect(st().savedPrompts).toEqual([]);
    st().toasts[0].action!.run();
    expect(st().savedPrompts).toEqual([saved]);
  });
});
