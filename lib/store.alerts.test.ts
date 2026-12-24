import { beforeEach, describe, expect, it, vi } from "vitest";

// 로그인·한도 상태 알림 — 턴이 끝날 때 오류 글로 알림을 남기고, 앱을 켤 때 로그인 상태를 묻는다.
type Emit = (e: unknown) => void;
const ctl = vi.hoisted(() => ({ emits: [] as Emit[] }));
const auth = vi.hoisted(
  () => new Map<string, { code: number | null; stdout: string } | null | Promise<{ code: number | null; stdout: string } | null>>(),
);
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  runProcess: vi.fn(async (_req: unknown, onEvent: Emit) => {
    ctl.emits.push(onEvent);
  }),
  saveChat: vi.fn(async () => {}),
  cancelRun: vi.fn(async () => true),
  secretStatus: vi.fn(async (queries: { name: string }[]) =>
    queries.map((q) => ({ name: q.name, stored: false, preview: null, system: false })),
  ),
  agentAuthStatus: vi.fn(async (program: string, _exe: string | null, _args: string[]) => auth.get(program) ?? null),
  // 사본 준비는 git 인증 오류로 실패한다 (작업 폴더 분리를 켠 테스트에서만 부른다)
  workspacePrepare: vi.fn(async () => {
    throw "[prepare] fatal: Authentication failed for 'https://github.com/x/y.git'";
  }),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { useApp } = await import("./store");
const st = () => useApp.getState();
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const installed = (id: string) => ({ id, installed: true, version: "1", path: id, error: null });
const line = (o: unknown) => ({ event: "stdout", data: { line: JSON.stringify(o) } });
const exit = (code: number | null, cancelled = false) => ({ event: "exit", data: { code, cancelled } });
const CODEX_LIMIT =
  "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 27th, 2026 7:04 AM.";

beforeEach(() => {
  vi.clearAllMocks();
  ctl.emits.length = 0;
  auth.clear();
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
    updating: false,
    attachments: [],
    agentAlerts: {},
    secrets: {},
    selected: ["claude", "codex"],
    statuses: { claude: installed("claude"), codex: installed("codex") },
    settings: { permission: "safe", agents: {}, custom: [], notify: false },
  });
});

describe("턴이 끝날 때 상태 알림", () => {
  it("한도로 실패한 턴은 풀리는 시각과 함께 그 에이전트에 알림을 남긴다", async () => {
    st().broadcast("질문");
    await settle();
    // codex 는 두 번째로 보냈다
    ctl.emits[1](line({ type: "error", message: CODEX_LIMIT }));
    ctl.emits[1](exit(1));
    await settle();
    expect(st().conversations.codex.turns[0].status).toBe("error");
    expect(st().agentAlerts.codex).toMatchObject({
      kind: "limit",
      at: expect.any(Number),
      until: new Date(2026, 11, 27, 7, 4).getTime(),
      message: CODEX_LIMIT,
    });
    expect(st().agentAlerts.claude).toBeUndefined();
  });

  it("로그인 문제로 실패하면 auth, 그 에이전트가 성공하면 지운다", async () => {
    await st().ask("claude", "질문");
    ctl.emits[0]({ event: "stderr", data: { line: "Invalid API key · Please run /login" } });
    ctl.emits[0](exit(1));
    await settle();
    expect(st().agentAlerts.claude).toMatchObject({ kind: "auth" });

    await st().ask("claude", "다시");
    ctl.emits[1](line({ type: "result", subtype: "success", result: "답" }));
    ctl.emits[1](exit(0));
    await settle();
    expect(st().agentAlerts.claude).toBeUndefined();
  });

  it("한도·로그인과 무관한 오류나 중지는 있던 알림을 건드리지 않는다", async () => {
    useApp.setState({ agentAlerts: { claude: { kind: "limit", at: 1 } } });
    await st().ask("claude", "질문");
    ctl.emits[0]({ event: "stderr", data: { line: "ENOENT: no such file" } });
    ctl.emits[0](exit(1));
    await settle();
    expect(st().agentAlerts.claude).toEqual({ kind: "limit", at: 1 });
    await st().ask("claude", "또");
    ctl.emits[1](exit(null, true));
    await settle();
    expect(st().agentAlerts.claude).toEqual({ kind: "limit", at: 1 });
  });

  it("다른 대화로 옮긴 뒤 끝나도 알림은 에이전트 기준으로 남는다", async () => {
    await st().ask("claude", "질문");
    st().newChat();
    ctl.emits[0](line({ type: "result", subtype: "error", is_error: true, result: "Claude AI usage limit reached|1735300000" }));
    ctl.emits[0](exit(1));
    await settle();
    expect(st().agentAlerts.claude).toMatchObject({ kind: "limit", until: 1735300000000 });
  });

  it("CLI 를 띄우기 전에 앱이 낸 오류(사본 준비 실패)는 상태 알림으로 나누지 않는다 — 있던 알림도 그대로", async () => {
    const { classifyFailure } = await import("./agentAlerts");
    useApp.setState({
      projects: [{ id: "p", name: "p", dirs: ["D:\\work"], isolate: true }],
      agentAlerts: { codex: { kind: "limit", at: 1 } },
    });
    st().broadcast("질문");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalled();
    expect(bridge.runProcess).not.toHaveBeenCalled();
    const turn = st().conversations.claude.turns[0];
    expect(turn.status).toBe("error");
    // 글만 보면 로그인 문제로 나뉜다 — 그래도 CLI 가 돌지 않았으니 알림을 남기지 않는다
    expect(classifyFailure(turn.error ?? "", 1)?.kind).toBe("auth");
    expect(st().agentAlerts).toEqual({ codex: { kind: "limit", at: 1 } });
  });

  it("사용자가 닫으면 지운다", () => {
    useApp.setState({ agentAlerts: { claude: { kind: "auth", at: 1 }, codex: { kind: "limit", at: 2 } } });
    st().dismissAlert("claude");
    expect(st().agentAlerts).toEqual({ codex: { kind: "limit", at: 2 } });
    st().dismissAlert("nobody");
    expect(st().agentAlerts).toEqual({ codex: { kind: "limit", at: 2 } });
  });
});

describe("앱을 켤 때 로그인 확인 (checkLogins)", () => {
  it("설치된 에이전트 중 확인 명령이 있는 것만 묻고, 로그인돼 있지 않으면 auth 알림을 붙인다", async () => {
    useApp.setState({
      statuses: { claude: installed("claude"), codex: installed("codex"), gemini: installed("gemini") },
      settings: { permission: "safe", agents: { codex: { path: " C:\\bin\\codex.exe " } }, custom: [] },
    });
    auth.set("claude", { code: 1, stdout: '{"loggedIn": false}' });
    auth.set("codex", { code: 0, stdout: "" });
    await st().checkLogins();
    expect(bridge.agentAuthStatus.mock.calls.map((c) => c[0]).sort()).toEqual(["claude", "codex"]);
    expect(bridge.agentAuthStatus).toHaveBeenCalledWith("claude", null, ["auth", "status"]);
    expect(bridge.agentAuthStatus).toHaveBeenCalledWith("codex", "C:\\bin\\codex.exe", ["login", "status"]);
    expect(st().agentAlerts).toEqual({ claude: { kind: "auth", at: expect.any(Number) } });
  });

  it("설치되지 않은 에이전트는 묻지 않는다", async () => {
    useApp.setState({ statuses: { claude: { ...installed("claude"), installed: false } } });
    await st().checkLogins();
    expect(bridge.agentAuthStatus).not.toHaveBeenCalled();
  });

  it("그 에이전트에 API 키가 설정돼 있으면 (앱에 저장했든 시스템 변수든) 로그인 알림을 붙이지 않는다", async () => {
    bridge.secretStatus.mockImplementationOnce(async (queries) =>
      queries.map((q) => ({
        name: q.name,
        stored: q.name === "ANTHROPIC_API_KEY",
        preview: null,
        system: q.name === "CODEX_API_KEY",
      })),
    );
    auth.set("claude", { code: 1, stdout: '{"loggedIn": false}' });
    auth.set("codex", { code: 1, stdout: "" });
    await st().checkLogins();
    expect(st().agentAlerts).toEqual({});
  });

  it("로그인돼 있으면 남아 있던 auth 알림을 지우고, 한도 알림은 그대로 둔다", async () => {
    useApp.setState({ agentAlerts: { claude: { kind: "auth", at: 1 }, codex: { kind: "limit", at: 2, until: 9e15 } } });
    auth.set("claude", { code: 0, stdout: '{\n  "loggedIn": true,\n  "authMethod": "claude.ai"\n}' });
    auth.set("codex", { code: 0, stdout: "" });
    await st().checkLogins();
    expect(st().agentAlerts).toEqual({ codex: { kind: "limit", at: 2, until: 9e15 } });
  });

  it("확인 명령이 실패·시간 초과(null)거나 결과를 모르면 아무것도 바꾸지 않는다", async () => {
    useApp.setState({ agentAlerts: { claude: { kind: "auth", at: 1 } } });
    auth.set("claude", null);
    auth.set("codex", { code: 2, stdout: "error: unrecognized subcommand 'status'" });
    await st().checkLogins();
    expect(st().agentAlerts).toEqual({ claude: { kind: "auth", at: 1 } });
  });

  it("키 상태를 읽지 못하면 API 키를 쓸 수 있는 에이전트에 로그인 알림을 붙이지 않는다 — 로그인돼 있으면 지우기는 한다", async () => {
    useApp.setState({ agentAlerts: { claude: { kind: "auth", at: 1 } } });
    bridge.secretStatus.mockRejectedValueOnce(new Error("keyring"));
    auth.set("claude", { code: 0, stdout: '{"loggedIn": true}' });
    auth.set("codex", { code: 1, stdout: "" });
    await st().checkLogins();
    expect(bridge.agentAuthStatus).toHaveBeenCalledTimes(2);
    expect(st().agentAlerts).toEqual({});
  });
});
