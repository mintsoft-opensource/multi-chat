import { beforeEach, describe, expect, it, vi } from "vitest";

// 에이전트별 테스트 비교 — 한 질문(라운드)에서 에이전트 작업 폴더로 실행한 답마다 그 사본에서 테스트 명령을 차례로 돌린다.
type Emit = (e: unknown) => void;
const ctl = vi.hoisted(() => ({
  /** true 면 에이전트 프로세스를 띄운 채 둔다 (응답 중). */
  hold: false,
  runs: [] as { emit: Emit }[],
  tests: [] as { req: { runId: string; root: string; command: string }; emit: Emit }[],
}));
const disk = vi.hoisted(() => new Map<string, string>());
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  runProcess: vi.fn(async (_req: unknown, onEvent: Emit) => {
    ctl.runs.push({ emit: onEvent });
    if (ctl.hold) return;
    onEvent({ event: "stdout", data: { line: JSON.stringify({ type: "result", subtype: "success", result: "답" }) } });
    onEvent({ event: "exit", data: { code: 0, cancelled: false } });
  }),
  cancelRun: vi.fn(async () => true),
  saveChat: vi.fn(async (id: string, body: string) => {
    disk.set(id, body);
  }),
  loadChat: vi.fn(async (id: string) => disk.get(id) ?? null),
  deleteChats: vi.fn(async () => {}),
  workspacePrepare: vi.fn(async (_source: string, _chat: string, agent: string) => ({
    root: `D:\\wt\\${agent}`,
    dir: `D:\\wt\\${agent}`,
    head: "base",
  })),
  workspaceCapture: vi.fn(async (root: string) => ({
    head: `head-${root.split("\\").at(-1)}`,
    files: [{ path: "a.ts", status: "M", added: 1, removed: 0 }],
  })),
  workspaceSync: vi.fn(async () => ({ synced: 2 })),
  workspaceRemove: vi.fn(async () => 2),
  workspaceLink: vi.fn(
    async (_source: string, _root: string, dirs: string[]): Promise<{ linked: string[]; skipped?: string[] }> => ({
      linked: dirs,
    }),
  ),
  workspaceSettle: vi.fn(async (_root: string): Promise<string | null> => null),
  workspaceTest: vi.fn(async (req: { runId: string; source: string; root: string; command: string }, onEvent: Emit) => {
    ctl.tests.push({ req, emit: onEvent });
  }),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { useApp, testTargets } = await import("./store");
const { copyHead } = await import("./testRuns");
type Turn = import("./store").Turn;
const st = () => useApp.getState();
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const installed = (id: string) => ({ id, installed: true, version: "1", path: id, error: null });
const lastToast = () => st().toasts.at(-1)?.text ?? "";
const turnOf = (agentId: string, roundId: string) =>
  st().conversations[agentId]?.turns.findLast((t) => t.roundId === roundId) as Turn;
const out = (i: number, line: string, stream = "stdout") => ctl.tests[i].emit({ event: stream, data: { line } });
const end = (i: number, code: number | null, cancelled = false) =>
  ctl.tests[i].emit({ event: "exit", data: { code, cancelled } });

const project = (over: Record<string, unknown> = {}) =>
  useApp.setState({
    projects: [{ id: "p", name: "p", dirs: ["D:\\work"], isolate: true, testCommand: "npm test", ...over }],
    activeProject: "p",
    cwd: "D:\\work",
  });

/** 그 에이전트의 그 라운드 턴을 고친다 (사본 없이 실행한 답·아직 답하는 중 같은 상황을 만든다). */
const patchRoundTurn = (agentId: string, roundId: string, fn: (t: Turn) => Turn) =>
  useApp.setState((s) => ({
    conversations: {
      ...s.conversations,
      [agentId]: {
        ...s.conversations[agentId],
        turns: s.conversations[agentId].turns.map((t) => (t.roundId === roundId ? fn(t) : t)),
      },
    },
  }));
const withoutCopy = ({ workspace: _ws, ...t }: Turn): Turn => t;

/** 두 에이전트에게 보내 답이 끝난 라운드. */
const answered = async () => {
  expect(st().broadcast("고쳐 줘")).toBe(true);
  await settle();
  return st().rounds.at(-1)!.id;
};

beforeEach(() => {
  vi.clearAllMocks();
  disk.clear();
  ctl.hold = false;
  ctl.runs.length = 0;
  ctl.tests.length = 0;
  useApp.setState({
    platform: "windows",
    stash: {},
    chats: [],
    activeChat: null,
    chatLoading: false,
    chatTrash: [],
    conversations: {},
    rounds: [],
    roundSeq: 0,
    toasts: [],
    updating: false,
    attachments: [],
    selected: ["claude", "codex"],
    statuses: { claude: installed("claude"), codex: installed("codex") },
    settings: { permission: "edit", agents: {}, custom: [], notify: false },
  });
  project();
});

describe("runTests — 에이전트 작업 폴더에서 차례로 테스트", () => {
  it("테스트 명령이 없으면 아무것도 하지 않고 false (화면이 설정을 연다)", async () => {
    const roundId = await answered();
    project({ testCommand: undefined });
    expect(await st().runTests(roundId)).toBe(false);
    project({ testCommand: "   " });
    expect(await st().runTests(roundId)).toBe(false);
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
  });

  it("사본마다 연결을 만든 뒤 테스트를 돌린다 — 앞 에이전트가 끝난 뒤에 다음 에이전트 (동시에 돌리지 않는다)", async () => {
    const roundId = await answered();
    const running = st().runTests(roundId);
    await settle();
    expect(bridge.workspaceLink).toHaveBeenCalledTimes(1);
    expect(bridge.workspaceLink).toHaveBeenCalledWith("D:\\work", "D:\\wt\\claude", ["node_modules"]);
    expect(ctl.tests).toHaveLength(1);
    expect(ctl.tests[0].req).toEqual({
      runId: expect.any(String),
      source: "D:\\work",
      root: "D:\\wt\\claude",
      command: "npm test",
    });
    expect(turnOf("claude", roundId).test).toEqual({
      command: "npm test",
      status: "running",
      output: [],
      startedAt: expect.any(Number),
      head: "head-claude",
    });
    expect(turnOf("codex", roundId).test).toBeUndefined();

    out(0, "\u001b[32m✓\u001b[39m 3 tests passed");
    out(0, "warn: slow", "stderr");
    end(0, 0);
    await settle();
    expect(turnOf("claude", roundId).test).toMatchObject({
      status: "passed",
      exitCode: 0,
      output: ["✓ 3 tests passed", "warn: slow"],
      endedAt: expect.any(Number),
    });
    expect(ctl.tests).toHaveLength(2);
    expect(ctl.tests[1].req.root).toBe("D:\\wt\\codex");
    expect(turnOf("codex", roundId).test?.status).toBe("running");

    end(1, 1);
    expect(await running).toBe(true);
    expect(turnOf("codex", roundId).test).toMatchObject({ status: "failed", exitCode: 1 });
    // 대화 파일에도 남는다
    await settle();
    const saved = JSON.parse(disk.get(st().activeChat!)!);
    expect(saved.conversations.claude.turns[0].test.status).toBe("passed");
    expect(saved.conversations.codex.turns[0].test.status).toBe("failed");
  });

  it("프로젝트의 연결 폴더(linkDirs)를 쓰고, 연결이 실패해도 알리고 테스트는 돌린다", async () => {
    project({ linkDirs: ["web/node_modules"] });
    const roundId = await answered();
    bridge.workspaceLink.mockRejectedValueOnce("[bad-link] web/node_modules");
    const running = st().runTests(roundId);
    await settle();
    expect(bridge.workspaceLink).toHaveBeenCalledWith("D:\\work", "D:\\wt\\claude", ["web/node_modules"]);
    expect(ctl.tests).toHaveLength(1);
    expect(turnOf("claude", roundId).test?.output[0]).toContain("web/node_modules");
    end(0, 0);
    await settle();
    end(1, 0);
    await running;
    expect(turnOf("claude", roundId).test?.status).toBe("passed");
  });

  it("연결할 수 없는 항목은 백엔드가 건너뛰고 나머지를 잇는다 — 건너뛴 까닭을 테스트 출력에 한 줄씩 적는다", async () => {
    project({ linkDirs: ["node_modules", "../x"] });
    const roundId = await answered();
    bridge.workspaceLink.mockResolvedValueOnce({
      linked: ["node_modules"],
      skipped: ["연결할 폴더는 원래 폴더의 저장소 안에 있어야 합니다: ../x"],
    });
    const running = st().runTests(roundId);
    await settle();
    expect(turnOf("claude", roundId).test?.output).toEqual([
      "[multi-chat] 원래 폴더의 설치 폴더(node_modules 등)를 연결하지 못했습니다: 연결할 폴더는 원래 폴더의 저장소 안에 있어야 합니다: ../x",
    ]);
    expect(ctl.tests).toHaveLength(1);
    end(0, 0);
    await settle();
    end(1, 0);
    await running;
  });

  it("시작한 테스트가 끝나면(중지 포함) 사본에 남은 것을 기록하고 그 커밋을 head 로 둔다 — 결과가 바로 '이전 결과'가 되지 않는다", async () => {
    const roundId = await answered();
    bridge.workspaceSettle.mockImplementation(async (root: string) =>
      root.endsWith("claude") ? "settled-claude" : null,
    );
    const running = st().runTests(roundId);
    await settle();
    end(0, 0);
    await settle();
    // 그 사본의 다음 질문은 이 정리까지 기다린다 — 정리는 다음 에이전트로 넘어가기 전에 끝난다
    expect(bridge.workspaceSettle).toHaveBeenCalledWith("D:\\wt\\claude");
    expect(turnOf("claude", roundId).test).toMatchObject({ status: "passed", head: "settled-claude" });
    st().stopTests(roundId);
    end(1, null, true);
    await running;
    expect(bridge.workspaceSettle).toHaveBeenCalledTimes(2);
    expect(bridge.workspaceSettle).toHaveBeenLastCalledWith("D:\\wt\\codex");
    // 남은 것이 없으면 테스트한 커밋 그대로
    expect(turnOf("codex", roundId).test).toMatchObject({ status: "cancelled", head: "head-codex" });
    // 사본의 지금 커밋은 정리한 커밋이다 — 테스트 결과와 같으니 낡지 않았다
    expect(copyHead(st().conversations.claude.turns, "D:\\wt\\claude")).toBe("settled-claude");
    // 다시 돌리면 정리한 커밋에서 테스트한다
    const again = st().runTests(roundId);
    await settle();
    expect(turnOf("claude", roundId).test).toMatchObject({ status: "running", head: "settled-claude" });
    end(2, 0);
    await settle();
    end(3, 0);
    await again;
    // 뒤의 답이 사본을 바꾸면 그 턴의 head 가 더 나중이다 — 앞의 테스트 결과는 낡은 것
    bridge.workspaceCapture.mockResolvedValueOnce({ head: "later", files: [] });
    await st().ask("claude", "이어서");
    await settle();
    expect(copyHead(st().conversations.claude.turns, "D:\\wt\\claude")).toBe("later");
    bridge.workspaceSettle.mockReset();
    bridge.workspaceSettle.mockResolvedValue(null);
  });

  it("끝난 시각은 정리 전에 찍는다 — 걸린 시간에 정리 시간이 들어가지 않는다", async () => {
    const roundId = await answered();
    const realNow = Date.now;
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    const calledAt: number[] = [];
    bridge.workspaceSettle.mockImplementation(async () => {
      calledAt.push(Date.now());
      skew += 60_000; // 정리가 1분 걸린 셈
      return null;
    });
    try {
      const running = st().runTests(roundId);
      await settle();
      end(0, 0);
      await settle();
      end(1, 0);
      await running;
      expect(calledAt).toHaveLength(2);
      expect(turnOf("claude", roundId).test!.endedAt!).toBeLessThanOrEqual(calledAt[0]);
      expect(turnOf("codex", roundId).test!.endedAt!).toBeLessThanOrEqual(calledAt[1]);
    } finally {
      clock.mockRestore();
      bridge.workspaceSettle.mockReset();
      bridge.workspaceSettle.mockResolvedValue(null);
    }
  });

  it("테스트가 남긴 것을 기록하지 못하면 출력에 알리고, 그 사본의 다음 준비는 기록하지 못한 변경을 테스트 탓으로 알린다", async () => {
    const roundId = await answered();
    bridge.workspaceSettle.mockRejectedValueOnce("too many files");
    const running = st().runTests(roundId);
    await settle();
    end(0, 1);
    await settle();
    end(1, 0);
    await running;
    expect(turnOf("claude", roundId).test?.output.at(-1)).toBe(
      "[multi-chat] 테스트가 남긴 파일을 기록하지 못해 에이전트 작업 폴더에 그대로 남았습니다. 이 에이전트의 다음 턴 변경에 섞이거나 그 기록을 막을 수 있습니다: too many files",
    );
    expect(turnOf("claude", roundId).test?.status).toBe("failed");
    bridge.workspacePrepare.mockImplementation(async (_source: string, _chat: string, agent: string) => ({
      root: `D:\\wt\\${agent}`,
      dir: `D:\\wt\\${agent}`,
      head: "base",
      carried: true,
    }));
    st().broadcast("다음");
    await settle();
    const next = st().rounds.at(-1)!.id;
    expect(turnOf("claude", next).warnings).toContain(
      "테스트가 에이전트 작업 폴더에 남긴 파일이 이번 턴의 변경에 함께 들어갑니다. 적용할 때 빼거나 .gitignore 에 넣으세요.",
    );
    // 정리한 사본은 앞 턴 탓 그대로 (테스트와 무관하게 남은 변경)
    expect(turnOf("codex", next).warnings).toContain("앞 턴에서 기록하지 못한 변경이 이번 턴의 변경에 함께 들어갑니다");
    // 한 번만 알린다
    st().broadcast("또");
    await settle();
    expect(turnOf("claude", st().rounds.at(-1)!.id).warnings).toContain(
      "앞 턴에서 기록하지 못한 변경이 이번 턴의 변경에 함께 들어갑니다",
    );
    bridge.workspacePrepare.mockReset();
    bridge.workspacePrepare.mockImplementation(async (_source: string, _chat: string, agent: string) => ({
      root: `D:\\wt\\${agent}`,
      dir: `D:\\wt\\${agent}`,
      head: "base",
    }));
  });

  it("응답 중인 라운드는 거절한다", async () => {
    ctl.hold = true;
    const roundId = await answered();
    expect(await st().runTests(roundId)).toBe(true);
    expect(lastToast()).toBe("응답 중인 에이전트가 있어 테스트를 실행할 수 없습니다. 끝나거나 중지한 뒤 다시 시도하세요");
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
  });

  it("이미 테스트 중이면 거절한다", async () => {
    const roundId = await answered();
    const running = st().runTests(roundId);
    await settle();
    expect(await st().runTests(roundId)).toBe(true);
    expect(lastToast()).toBe("이 질문의 테스트가 이미 돌고 있습니다");
    expect(ctl.tests).toHaveLength(1);
    end(0, 0);
    await settle();
    end(1, 0);
    await running;
  });

  it("중지하면 지금 테스트를 끝내고 남은 에이전트는 돌리지 않는다 — 결과는 '중지됨'", async () => {
    const roundId = await answered();
    const running = st().runTests(roundId);
    await settle();
    ctl.tests[0].emit({ event: "started", data: { pid: 1, command: "npm test" } });
    st().stopTests(roundId);
    expect(bridge.cancelRun).toHaveBeenCalledWith(ctl.tests[0].req.runId);
    end(0, null, true);
    expect(await running).toBe(true);
    expect(turnOf("claude", roundId).test).toMatchObject({ status: "cancelled", exitCode: null });
    expect(turnOf("codex", roundId).test).toBeUndefined();
    expect(ctl.tests).toHaveLength(1);
    // 중지한 결과도 대화 파일에 남는다
    await settle();
    const saved = JSON.parse(disk.get(st().activeChat!)!);
    expect(saved.conversations.claude.turns[0].test).toMatchObject({ status: "cancelled", exitCode: null });
    expect(saved.conversations.codex.turns[0].test).toBeUndefined();
  });

  it("프로세스가 뜨기 전에 누른 중지도 놓치지 않는다", async () => {
    const roundId = await answered();
    let release!: () => void;
    bridge.workspaceLink.mockImplementationOnce(
      (_s: string, _r: string, dirs: string[]) =>
        new Promise<{ linked: string[] }>((r) => (release = () => r({ linked: dirs }))),
    );
    const running = st().runTests(roundId);
    await settle();
    st().stopTests(roundId);
    release();
    expect(await running).toBe(true);
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
    // 시작하지 않은 테스트는 남긴 것이 없다 — 정리하지 않는다
    expect(bridge.workspaceSettle).not.toHaveBeenCalled();
    expect(turnOf("claude", roundId).test?.status).toBe("cancelled");
    expect(turnOf("codex", roundId).test).toBeUndefined();
  });

  it("중지했는데 백엔드가 그 실행을 모르면(종료 알림을 잃음) 기다리지 않고 '중지됨'으로 닫는다 — 대화의 다음 질문이 막히지 않게", async () => {
    const roundId = await answered();
    const running = st().runTests(roundId);
    await settle();
    out(0, "before stop");
    bridge.cancelRun.mockResolvedValueOnce(false);
    st().stopTests(roundId);
    expect(await running).toBe(true);
    expect(turnOf("claude", roundId).test?.status).toBe("cancelled");
    expect(st().testing).toEqual([]);
    // 닫은 뒤에 뒤늦게 온 출력은 닫힌 기록에 붙이지 않는다
    out(0, "late line");
    expect(turnOf("claude", roundId).test?.output).toEqual(["before stop"]);
    // 사본이 다시 쓸 수 있는 상태 — 다음 질문이 준비를 기다리지 않는다
    st().broadcast("다음");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(4);
  });

  it("업데이트를 설치하는 중에는 시작하지 않는다", async () => {
    const roundId = await answered();
    useApp.setState({ updating: true });
    expect(await st().runTests(roundId)).toBe(true);
    expect(lastToast()).toBe("업데이트를 설치하는 중이라 지금은 테스트를 실행할 수 없습니다");
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
  });

  it("테스트가 도는 동안 roundTesting 이 참이다", async () => {
    const { roundTesting } = await import("./store");
    const roundId = await answered();
    const running = st().runTests(roundId);
    expect(roundTesting(st(), roundId)).toBe(true);
    await settle();
    end(0, 0);
    await settle();
    end(1, 0);
    await running;
    expect(roundTesting(st(), roundId)).toBe(false);
  });

  it("시작하지 못하면 '오류'로 남기고 다음 에이전트로 넘어간다", async () => {
    const roundId = await answered();
    bridge.workspaceTest.mockRejectedValueOnce("[outside] not a work folder");
    const running = st().runTests(roundId);
    await settle();
    expect(turnOf("claude", roundId).test).toMatchObject({ status: "error" });
    expect(turnOf("claude", roundId).test?.output.at(-1)).toContain("not a work folder");
    expect(ctl.tests).toHaveLength(1); // 실패한 첫 호출은 목록에 남지 않는다
    expect(ctl.tests[0].req.root).toBe("D:\\wt\\codex");
    end(0, 0);
    await running;
    expect(turnOf("codex", roundId).test?.status).toBe("passed");
  });

  it("출력은 끝 200줄만 남긴다", async () => {
    const roundId = await answered();
    const running = st().runTests(roundId);
    await settle();
    for (let i = 0; i < 250; i++) out(0, `line ${i}`);
    end(0, 0);
    await settle();
    const output = turnOf("claude", roundId).test!.output;
    expect(output).toHaveLength(200);
    expect(output[0]).toBe("line 50");
    expect(output.at(-1)).toBe("line 249");
    end(1, 0);
    await running;
  });

  it("한 줄은 2000자까지만 남긴다 (진행 막대 같은 아주 긴 줄)", async () => {
    const roundId = await answered();
    const running = st().runTests(roundId);
    await settle();
    out(0, "가".repeat(5000));
    out(0, "short");
    end(0, 0);
    await settle();
    expect(turnOf("claude", roundId).test!.output.map((l) => l.length)).toEqual([2000, 5]);
    end(1, 0);
    await running;
  });

  it("같은 질문의 다른 에이전트가 아직 답하는 중이면 거절한다 — 사본 없이(공유 폴더) 도는 에이전트도", async () => {
    const roundId = await answered();
    patchRoundTurn("codex", roundId, (t) => ({ ...withoutCopy(t), status: "running" }));
    expect(testTargets(st(), roundId)).toEqual(["claude"]);
    expect(await st().runTests(roundId)).toBe(true);
    expect(lastToast()).toBe("응답 중인 에이전트가 있어 테스트를 실행할 수 없습니다. 끝나거나 중지한 뒤 다시 시도하세요");
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
  });

  it("공유 폴더에서 실행한 답은 건너뛰고, 사본에서 실행한 답이 없으면 알린다", async () => {
    project({ isolate: false });
    const roundId = await answered();
    expect(await st().runTests(roundId)).toBe(true);
    expect(lastToast()).toBe("이 질문에는 에이전트 작업 폴더에서 실행한 답이 없어 테스트할 수 없습니다");
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
  });

  it("사본의 최신 상태(head)를 적는다 — 같은 에이전트가 뒤에 답을 더 냈으면 그 head", async () => {
    const roundId = await answered();
    bridge.workspaceCapture.mockResolvedValueOnce({ head: "later", files: [] });
    await st().ask("claude", "이어서");
    await settle();
    const running = st().runTests(roundId);
    await settle();
    expect(turnOf("claude", roundId).test?.head).toBe("later");
    end(0, 0);
    await settle();
    end(1, 0);
    await running;
  });

  it("테스트하는 동안에는 맞추기를 거절하고, 대화를 지우면 테스트를 멈춘 뒤에 사본을 지운다", async () => {
    const roundId = await answered();
    const chatId = st().activeChat!;
    const running = st().runTests(roundId);
    await settle();
    await st().syncWorkspaces();
    expect(bridge.workspaceSync).not.toHaveBeenCalled();
    expect(lastToast()).toBe(
      "테스트가 도는 동안에는 에이전트 작업 폴더를 맞출 수 없습니다. 끝나거나 중지한 뒤 다시 시도하세요",
    );
    st().deleteChat(chatId);
    await settle();
    expect(bridge.cancelRun).toHaveBeenCalledWith(ctl.tests[0].req.runId);
    expect(bridge.workspaceRemove).not.toHaveBeenCalled();
    end(0, null, true);
    await running;
    await settle();
    expect(ctl.tests).toHaveLength(1);
    expect(bridge.workspaceRemove).toHaveBeenCalledWith([chatId]);
  });

  it("다른 대화로 옮겨도 결과는 원래 대화에 담기고 파일에 저장된다", async () => {
    const roundId = await answered();
    const chatId = st().activeChat!;
    const running = st().runTests(roundId);
    await settle();
    st().newChat();
    await settle();
    end(0, 0);
    await settle();
    end(1, 1);
    await running;
    await settle();
    const saved = JSON.parse(disk.get(chatId)!);
    expect(saved.conversations.claude.turns[0].test.status).toBe("passed");
    expect(saved.conversations.codex.turns[0].test.status).toBe("failed");
    // 다 끝나 저장한 뒤에는 메모리 사본을 비운다
    expect(st().stash[chatId]).toBeUndefined();
  });

  it("테스트하는 에이전트의 다음 질문은 그 에이전트의 테스트가 끝난 뒤에 사본을 준비한다 (테스트 도중에 사본을 바꾸지 않게)", async () => {
    const roundId = await answered();
    const prepared = () => bridge.workspacePrepare.mock.calls.map((c) => c[2]);
    const running = st().runTests(roundId);
    await settle();
    expect(prepared()).toEqual(["claude", "codex"]);
    st().broadcast("다음");
    await settle();
    expect(prepared()).toEqual(["claude", "codex"]);
    // claude 의 테스트가 끝나면 claude 는 준비한다 — codex 는 아직 자기 사본을 테스트하는 중이라 기다린다
    end(0, 0);
    await settle();
    expect(prepared()).toEqual(["claude", "codex", "claude"]);
    expect(ctl.tests[1].req.root).toBe("D:\\wt\\codex");
    end(1, 0);
    await running;
    await settle();
    expect(prepared()).toEqual(["claude", "codex", "claude", "codex"]);
  });

  it("테스트하지 않는 에이전트의 질문은 테스트를 기다리지 않는다", async () => {
    const roundId = await answered();
    const chatId = st().activeChat!;
    patchRoundTurn("codex", roundId, withoutCopy);
    const running = st().runTests(roundId);
    await settle();
    expect(ctl.tests.map((x) => x.req.root)).toEqual(["D:\\wt\\claude"]);
    void st().ask("codex", "따로");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(3);
    expect(bridge.workspacePrepare).toHaveBeenLastCalledWith("D:\\work", chatId, "codex", ["node_modules"]);
    end(0, 0);
    expect(await running).toBe(true);
  });
});

describe("setProjectTesting", () => {
  it("테스트 명령은 앞뒤 공백을 떼고, 비우면 지운다. 연결 폴더는 정리해 담는다", () => {
    st().setProjectTesting("p", { testCommand: "  pnpm test  " });
    expect(st().projects[0].testCommand).toBe("pnpm test");
    st().setProjectTesting("p", { linkDirs: [" ./node_modules/ ", "web\\node_modules", "", "node_modules", "../x", "C:\\abs", "/abs"] });
    // `..` 은 남는다 (하위 패키지의 끌어올린 node_modules) — 저장소 밖인지는 백엔드가 본다
    expect(st().projects[0].linkDirs).toEqual(["node_modules", "web/node_modules", "../x"]);
    expect(st().projects[0].testCommand).toBe("pnpm test"); // 건드리지 않은 칸은 그대로
    st().setProjectTesting("p", { testCommand: " " });
    expect(st().projects[0]).not.toHaveProperty("testCommand");
    st().setProjectTesting("nope", { testCommand: "x" });
    expect(st().projects).toHaveLength(1);
  });
});

describe("autoTest — 답이 끝나면 저절로 테스트", () => {
  beforeEach(() => project({ autoTest: true }));
  const finishTests = async () => {
    for (let i = 0; i < 2; i++) {
      end(i, i);
      await settle();
    }
  };

  it("꺼져 있으면(기본) 돌리지 않고, 켜고 끄는 설정은 프로젝트에 남는다", async () => {
    st().setProjectTesting("p", { autoTest: false });
    expect(st().projects[0]).not.toHaveProperty("autoTest");
    await answered();
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
    st().setProjectTesting("p", { autoTest: true });
    st().setProjectTesting("p", { testCommand: "pnpm test" }); // 다른 칸을 고쳐도 그대로
    expect(st().projects[0]).toMatchObject({ autoTest: true, testCommand: "pnpm test" });
  });

  it("답이 모두 끝나고 바뀐 내용을 확인한 뒤 한 번, 에이전트마다 차례로 돌린다", async () => {
    const roundId = await answered();
    expect(st().testing).toEqual([roundId]);
    await finishTests();
    expect(bridge.workspaceTest).toHaveBeenCalledTimes(2);
    expect(turnOf("claude", roundId).test?.status).toBe("passed");
    expect(turnOf("codex", roundId).test?.status).toBe("failed");
    expect(st().testing).toEqual([]);
  });

  it("아직 답하는 에이전트가 있으면 기다린다", async () => {
    ctl.hold = true;
    st().broadcast("고쳐 줘");
    await settle();
    ctl.runs[0].emit({ event: "exit", data: { code: 0, cancelled: false } });
    await settle();
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
    ctl.runs[1].emit({ event: "exit", data: { code: 0, cancelled: false } });
    await settle();
    expect(bridge.workspaceTest).toHaveBeenCalledTimes(1);
    await finishTests();
  });

  it("바뀐 파일이 없거나, 모두 중지했거나, 테스트 명령이 없으면 돌리지 않는다", async () => {
    bridge.workspaceCapture.mockResolvedValueOnce({ head: "h", files: [] }).mockResolvedValueOnce({ head: "h", files: [] });
    await answered();
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
    ctl.hold = true;
    st().broadcast("또");
    await settle();
    for (const r of ctl.runs.slice(-2)) r.emit({ event: "exit", data: { code: null, cancelled: true } });
    await settle();
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
    ctl.hold = false;
    project({ autoTest: true, testCommand: undefined });
    await answered();
    expect(bridge.workspaceTest).not.toHaveBeenCalled();
    expect(st().toasts).toEqual([]);
  });

  it("다른 대화를 보는 동안 끝나도 그 대화에서 돌리고 결과를 저장한다", async () => {
    ctl.hold = true;
    st().broadcast("고쳐 줘");
    await settle();
    const chatId = st().activeChat!;
    const roundId = st().rounds[0].id;
    st().newChat();
    for (const r of ctl.runs) r.emit({ event: "exit", data: { code: 0, cancelled: false } });
    await settle();
    expect(st().testing).toEqual([roundId]);
    await finishTests();
    expect(disk.get(chatId)).toContain('"status":"passed"');
    expect(st().stash[chatId]).toBeUndefined(); // 끝났으면 메모리 사본을 비운다
    st().openChat(chatId);
    await settle();
    expect(turnOf("codex", roundId).test?.status).toBe("failed");
  });

  it("답 하나를 다시 시도하면 끝난 뒤 다시 돌린다", async () => {
    const roundId = await answered();
    await finishTests();
    st().retry("codex");
    await settle();
    expect(st().testing).toEqual([roundId]);
    expect(bridge.workspaceTest).toHaveBeenCalledTimes(3);
    st().stopTests(roundId);
  });
});
