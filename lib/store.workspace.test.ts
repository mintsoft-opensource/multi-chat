import { beforeEach, describe, expect, it, vi } from "vitest";

// 작업 폴더 분리(git worktree) — 백엔드 호출은 흉내 내고, 무엇을 어떤 순서로 불렀는지 지켜본다.
type Req = { args: string[]; cwd: string | null; stdin: string | null };
type Emit = (e: unknown) => void;
const ctl = vi.hoisted(() => ({
  /** true 면 프로세스를 띄운 채 두고, 테스트가 runs[i].emit 으로 끝낸다. */
  hold: false,
  runs: [] as { req: Req; emit: Emit }[],
}));
const disk = vi.hoisted(() => new Map<string, string>());
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  runProcess: vi.fn(async (req: Req, onEvent: Emit) => {
    ctl.runs.push({ req, emit: onEvent });
    if (ctl.hold) return;
    onEvent({ event: "stdout", data: { line: JSON.stringify({ type: "system", subtype: "init", session_id: "s-new" }) } });
    onEvent({ event: "stdout", data: { line: JSON.stringify({ type: "result", subtype: "success", result: "답" }) } });
    onEvent({ event: "exit", data: { code: 0, cancelled: false } });
  }),
  cancelRun: vi.fn(async () => true),
  saveChat: vi.fn(async (id: string, body: string) => {
    disk.set(id, body);
  }),
  loadChat: vi.fn(async (id: string) => disk.get(id) ?? null),
  deleteChats: vi.fn(async () => {}),
  workspaceProbe: vi.fn(async (_source: string) => {}),
  workspacePrepare: vi.fn(
    async (
      _source: string,
      _chat: string,
      agent: string,
    ): Promise<{ root: string; dir: string; head: string; carried?: true; skipped?: string[] }> => ({
      root: `D:\\wt\\${agent}`,
      dir: `D:\\wt\\${agent}\\sub`,
      head: "base1",
    }),
  ),
  workspaceCapture: vi.fn(
    async (): Promise<{ head: string; files: unknown[]; skipped?: string[] }> => ({
      head: "head1",
      files: [
        { path: "a.ts", status: "M", added: 3, removed: 1 },
        { path: "b.ts", status: "A", added: 10, removed: 0 },
      ],
    }),
  ),
  workspaceDiff: vi.fn(async () => ({ text: "diff --git a/a.ts b/a.ts", truncated: false })),
  workspaceApply: vi.fn(async () => {}),
  workspaceUnapply: vi.fn(async () => {}),
  workspaceCompare: vi.fn(async () => ({ text: "diff", truncated: false, sameBase: true })),
  workspaceSync: vi.fn(async (): Promise<{ synced: number; skipped?: string[] }> => ({ synced: 2 })),
  workspaceRemove: vi.fn(async () => 1),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { PRESETS } = await import("./agents");
const { chatRunning, preparePrompt, useApp } = await import("./store");
type Turn = import("./store").Turn;

const st = () => useApp.getState();
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const claude = PRESETS.find((d) => d.id === "claude")!;
const installed = (id: string) => ({ id, installed: true, version: "1", path: id, error: null });
const lastTurn = (agentId = "claude") => st().conversations[agentId]?.turns.at(-1) as Turn;
const lastToast = () => st().toasts.at(-1)?.text ?? "";
/** i 번째 실행이 이어 간 세션 (없으면 null). */
const resumed = (i: number) => {
  const args = ctl.runs[i].req.args;
  const k = args.indexOf("--resume");
  return k < 0 ? null : args[k + 1];
};
const done = (id: string, over: Partial<Turn> = {}): Turn => ({
  id,
  agentId: "claude",
  prompt: "앞 질문",
  text: "앞 답",
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "done",
  startedAt: 1,
  endedAt: 2,
  ...over,
});

/** 분리를 켠 프로젝트 (분리할 수 없다는 기억 isolateUnavailable 도 새로). */
const isolated = (dir: string, on = true) =>
  useApp.setState({
    projects: [{ id: "p", name: "p", dirs: [dir], isolate: on }],
    activeProject: "p",
    cwd: dir,
  });

beforeEach(() => {
  vi.clearAllMocks();
  disk.clear();
  ctl.hold = false;
  ctl.runs.length = 0;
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
    selected: ["claude"],
    statuses: { claude: installed("claude"), codex: installed("codex") },
    settings: { permission: "edit", agents: {}, custom: [] },
  });
  isolated("D:\\work");
});

describe("작업 폴더 분리 — 에이전트마다 자기 worktree 에서 실행한다", () => {
  it("대화·에이전트별 worktree 를 준비해 그 폴더에서 실행하고, 끝나면 바뀐 내용을 턴에 담아 저장한다", async () => {
    expect(st().broadcast("고쳐 줘")).toBe(true);
    await settle();
    const chatId = st().activeChat!;
    // 연결할 설치 폴더: 프로젝트에 정하지 않았으면 node_modules
    expect(bridge.workspacePrepare).toHaveBeenCalledWith("D:\\work", chatId, "claude", ["node_modules"]);
    expect(ctl.runs[0].req.cwd).toBe("D:\\wt\\claude\\sub");
    expect(bridge.workspaceCapture).toHaveBeenCalledWith("D:\\wt\\claude", "base1");
    expect(lastTurn().workspace).toEqual({
      source: "D:\\work",
      root: "D:\\wt\\claude",
      base: "base1",
      head: "head1",
      files: [
        { path: "a.ts", status: "M", added: 3, removed: 1 },
        { path: "b.ts", status: "A", added: 10, removed: 0 },
      ],
    });
    // 새 세션은 분리해서 만든 세션으로 적는다
    expect(st().conversations.claude).toMatchObject({ sessionId: "s-new", isolated: true });
    const saved = JSON.parse(disk.get(chatId)!);
    expect(saved.conversations.claude.isolated).toBe(true);
    expect(saved.conversations.claude.turns[0].workspace.head).toBe("head1");
  });

  it("너무 커서 기록에서 빠진 새 파일(skipped)은 턴에 담아 저장하고, 다시 열어도 남는다", async () => {
    bridge.workspaceCapture.mockResolvedValueOnce({
      head: "head1",
      files: [{ path: "a.ts", status: "M", added: 3, removed: 1 }],
      skipped: ["out dir/model,v1.bin", "data/dump.sql"],
    });
    st().broadcast("모델 받아 줘");
    await settle();
    const chatId = st().activeChat!;
    expect(lastTurn().workspace).toStrictEqual({
      source: "D:\\work",
      root: "D:\\wt\\claude",
      base: "base1",
      head: "head1",
      files: [{ path: "a.ts", status: "M", added: 3, removed: 1 }],
      skipped: ["out dir/model,v1.bin", "data/dump.sql"],
    });
    const saved = JSON.parse(disk.get(chatId)!);
    expect(saved.conversations.claude.turns[0].workspace.skipped).toEqual(["out dir/model,v1.bin", "data/dump.sql"]);

    // 앱을 다시 켠 것처럼 메모리의 대화를 버리고 파일에서 다시 읽어도 그대로다
    st().newChat();
    await settle();
    useApp.setState({ stash: {} });
    expect(st().openChat(chatId)).toBe(true);
    await settle();
    expect(bridge.loadChat).toHaveBeenCalledWith(chatId);
    expect(lastTurn().workspace?.skipped).toEqual(["out dir/model,v1.bin", "data/dump.sql"]);
    // 원래 폴더에 적용해도 안내는 남는다 (빠진 파일은 적용되지 않았으므로)
    expect(await st().applyWorkspace("claude", lastTurn().id)).toBe(true);
    expect(lastTurn().workspace).toMatchObject({ skipped: ["out dir/model,v1.bin", "data/dump.sql"] });
    expect(lastTurn().workspace?.appliedAt).toEqual(expect.any(Number));
  });

  it("빠진 파일이 없으면 skipped 필드를 만들지 않는다 — 백엔드가 안 보내든 빈 목록을 보내든", async () => {
    st().broadcast("고쳐 줘");
    await settle();
    expect(lastTurn().workspace).not.toHaveProperty("skipped");
    expect(JSON.parse(disk.get(st().activeChat!)!).conversations.claude.turns[0].workspace).not.toHaveProperty("skipped");

    bridge.workspaceCapture.mockResolvedValueOnce({ head: "head2", files: [], skipped: [] });
    st().broadcast("한 번 더");
    await settle();
    expect(lastTurn().workspace).toStrictEqual({
      source: "D:\\work",
      root: "D:\\wt\\claude",
      base: "base1",
      head: "head2",
      files: [],
    });
  });

  it("프로젝트에 정한 연결 폴더(linkDirs)를 준비에 넘긴다 — 빈 목록이면 아무것도 연결하지 않는다", async () => {
    useApp.setState({
      projects: [{ id: "p", name: "p", dirs: ["D:\\work"], isolate: true, linkDirs: ["node_modules", "web/node_modules"] }],
    });
    st().broadcast("고쳐 줘");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenLastCalledWith("D:\\work", st().activeChat, "claude", [
      "node_modules",
      "web/node_modules",
    ]);
    st().setProjectTesting("p", { linkDirs: [] });
    st().broadcast("또");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenLastCalledWith("D:\\work", st().activeChat, "claude", []);
  });

  it("분리를 끈 프로젝트는 원래 작업 폴더에서 실행하고 worktree 를 만들지 않는다", async () => {
    isolated("D:\\shared", false);
    st().broadcast("질문");
    await settle();
    expect(bridge.workspacePrepare).not.toHaveBeenCalled();
    expect(ctl.runs[0].req.cwd).toBe("D:\\shared");
    expect(lastTurn().workspace).toBeUndefined();
    expect(st().conversations.claude.isolated).toBe(false);
  });

  it("확인하는 동안은 pending — 끝나면 풀리고, 그 사이 적용은 거절한다", async () => {
    let finish!: () => void;
    bridge.workspaceCapture.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ head: "h2", files: [{ path: "x", status: "M", added: 1, removed: 0 }] }))),
    );
    st().broadcast("질문");
    await settle();
    expect(lastTurn().status).toBe("done");
    expect(lastTurn().workspace?.pending).toBe(true);
    expect(await st().applyWorkspace("claude", lastTurn().id)).toBe(false);
    expect(lastToast()).toContain("확인하는 중");
    await expect(st().loadWorkspaceDiff("claude", lastTurn().id)).rejects.toThrow("확인하는 중");
    finish();
    await settle();
    expect(lastTurn().workspace?.pending).toBeUndefined();
    expect(lastTurn().workspace?.head).toBe("h2");
  });

  it("중지·오류로 끝난 턴도 바뀐 내용을 확인한다 (고친 데까지는 진짜 변경이다)", async () => {
    ctl.hold = true;
    st().broadcast("질문");
    await settle();
    ctl.runs[0].emit({ event: "exit", data: { code: null, cancelled: true } });
    await settle();
    expect(lastTurn().status).toBe("cancelled");
    expect(bridge.workspaceCapture).toHaveBeenCalledTimes(1);
    expect(lastTurn().workspace?.head).toBe("head1");
  });

  it("worktree 가 사라졌으면 확인하지 못했다고 남기고 pending 을 푼다", async () => {
    bridge.workspaceCapture.mockRejectedValueOnce("[gone] missing worktree");
    st().broadcast("질문");
    await settle();
    const ws = lastTurn().workspace!;
    expect(ws.pending).toBeUndefined();
    expect(ws.head).toBeUndefined();
    expect(ws.error).toBe("에이전트 작업 폴더가 사라져 바뀐 내용을 확인하지 못했습니다");
    bridge.workspaceCapture.mockRejectedValueOnce("disk full");
    st().broadcast("또");
    await settle();
    expect(lastTurn().workspace?.error).toBe("바뀐 내용을 확인하지 못했습니다: disk full");
  });

  it("다른 대화로 옮긴 뒤 끝나도 바뀐 내용은 원래 대화에 담기고 파일에도 저장된다", async () => {
    ctl.hold = true;
    let finish!: () => void;
    bridge.workspaceCapture.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ head: "late", files: [] }))),
    );
    st().broadcast("질문");
    await settle();
    const chatId = st().activeChat!;
    st().newChat();
    ctl.runs[0].emit({ event: "exit", data: { code: 0, cancelled: false } });
    await settle();
    // 확인이 끝나기 전에 저장이 끝나도 메모리 사본을 비우지 않는다
    expect(st().stash[chatId]).toBeDefined();
    finish();
    await settle();
    const saved = JSON.parse(disk.get(chatId)!);
    expect(saved.conversations.claude.turns[0].workspace).toMatchObject({ head: "late", files: [] });
    expect(saved.conversations.claude.turns[0].workspace.pending).toBeUndefined();
  });

  it("앞 턴의 바뀐 내용 확인이 끝난 뒤에 다음 턴의 worktree 를 준비한다 (다음 턴의 기준이 확인한 상태 위에 서게)", async () => {
    let finish!: () => void;
    bridge.workspaceCapture.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ head: "h1", files: [] }))),
    );
    st().broadcast("질문");
    await settle();
    expect(lastTurn().workspace?.pending).toBe(true);
    // 답은 끝났으니 다음 질문은 받는다 — 준비만 확인이 끝날 때까지 미룬다
    expect(st().broadcast("다음 질문")).toBe(true);
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(1);
    expect(ctl.runs).toHaveLength(1);
    finish();
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(2);
    expect(ctl.runs).toHaveLength(2);
    expect(st().conversations.claude.turns[0].workspace?.head).toBe("h1");
  });
});

describe("git 이 없거나 저장소가 아니면 원래 폴더에서 실행한다", () => {
  it("[not-git]: 경고를 남기고 원래 폴더에서 실행 — 그 뒤 질문도 원래 폴더 세션을 이어 가고, git init 뒤에는 한 번 더 원래 폴더에서 실행한 다음 분리한다", async () => {
    isolated("D:\\plain");
    bridge.workspacePrepare.mockRejectedValueOnce("[not-git] not a git repository");
    bridge.workspaceProbe.mockRejectedValueOnce("[not-git] not a git repository");
    st().broadcast("질문");
    await settle();
    expect(ctl.runs[0].req.cwd).toBe("D:\\plain");
    expect(lastTurn().workspace).toBeUndefined();
    expect(lastTurn().warnings).toContain(
      "원래 폴더가 git 저장소가 아니라서 분리하지 않고 원래 폴더에서 바로 실행했습니다",
    );
    expect(st().conversations.claude).toMatchObject({ sessionId: "s-new", isolated: false });
    // 분리할 수 없다는 기억은 (저장되는) 프로젝트에 적는다 — 앱을 다시 켜도 첫 질문에서 세션을 버리지 않게
    expect(st().projects[0].isolateUnavailable).toBe(true);

    st().broadcast("다음 질문");
    await settle();
    // 분리할 수 있는지는 다시 본다(그 사이 git init 했을 수 있다) — worktree 는 만들지 않는다. 세션은 원래 폴더
    // 세션 그대로 이어 간다
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(1);
    expect(bridge.workspaceProbe).toHaveBeenCalledWith("D:\\plain");
    expect(ctl.runs[1].req.cwd).toBe("D:\\plain");
    expect(resumed(1)).toBe("s-new");
    expect(lastTurn().warnings).toEqual([
      "원래 폴더가 git 저장소가 아니라서 분리하지 않고 원래 폴더에서 바로 실행했습니다",
    ]);
    expect(st().projects[0].isolateUnavailable).toBe(true);

    // git init 뒤: 이번 질문은 보내기 전에 원래 폴더 세션으로 정했으니 원래 폴더에서 그 세션을 이어 간다
    // (원래 폴더의 세션을 worktree 에서 --resume 하지 않는다). 쓰지 않을 worktree 는 만들지 않고, 기억은 지운다.
    st().broadcast("세 번째");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(1);
    expect(bridge.workspaceProbe).toHaveBeenCalledTimes(2);
    expect(ctl.runs[2].req.cwd).toBe("D:\\plain");
    expect(resumed(2)).toBe("s-new");
    expect(lastTurn().workspace).toBeUndefined();
    expect(lastTurn().warnings).toEqual([
      "이번 질문은 원래 폴더에서 실행했습니다. 다음 질문부터 에이전트마다 따로 작업합니다",
    ]);
    expect(bridge.workspaceCapture).not.toHaveBeenCalled();
    expect(st().projects[0].isolateUnavailable).toBeUndefined();
    expect(st().conversations.claude).toMatchObject({ sessionId: "s-new", isolated: false });

    // 다음 질문부터 분리한다 — 원래 폴더 세션은 쓰지 않고 앞선 문답을 붙여 새로 시작
    st().broadcast("네 번째");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(2);
    expect(ctl.runs[3].req.cwd).toBe("D:\\wt\\claude\\sub");
    expect(resumed(3)).toBeNull();
    expect(ctl.runs[3].req.stdin).toContain("Previous conversation");
    expect(lastTurn().usedHistoryFallback).toBe(true);
    expect(lastTurn().workspace?.head).toBe("head1");
    expect(st().conversations.claude).toMatchObject({ sessionId: "s-new", isolated: true });
  });

  it("분리해서 만든 세션을 이어 가려는데 저장소가 아니게 됐으면, 원래 폴더에서 새 세션(앞선 문답 첨부)으로 실행한다", async () => {
    isolated("D:\\was-git");
    useApp.setState({ conversations: { claude: { sessionId: "iso", isolated: true, turns: [done("t0")] } } });
    bridge.workspacePrepare.mockRejectedValueOnce("[not-git] not a git repository");
    st().broadcast("질문");
    await settle();
    expect(ctl.runs[0].req.cwd).toBe("D:\\was-git");
    // worktree 에 묶인 세션을 원래 폴더에서 이어 가지 않는다
    expect(resumed(0)).toBeNull();
    expect(ctl.runs[0].req.stdin).toContain("Previous conversation");
    expect(lastTurn().usedHistoryFallback).toBe(true);
    expect(st().conversations.claude).toMatchObject({ sessionId: "s-new", isolated: false });
  });

  it("작업 폴더를 바꾸면 분리할 수 없다는 기억도 지운다 (예전 폴더의 결과)", async () => {
    useApp.setState({
      projects: [{ id: "p", name: "p", dirs: ["D:\\plain", "D:\\git"], isolate: true, isolateUnavailable: true }],
    });
    st().setProjectRoot("p", "D:\\git");
    expect(st().projects[0]).toMatchObject({ dirs: ["D:\\git", "D:\\plain"], isolate: true });
    expect(st().projects[0].isolateUnavailable).toBeUndefined();
  });

  it("[no-git]: git 이 없다고 알린다", async () => {
    isolated("D:\\nogit");
    bridge.workspacePrepare.mockRejectedValueOnce("[no-git] git not found");
    st().broadcast("질문");
    await settle();
    expect(ctl.runs[0].req.cwd).toBe("D:\\nogit");
    expect(lastTurn().warnings[0]).toMatch(/^git 을 찾지 못해/);
  });

  it("그 밖의 준비 실패는 턴 오류 — 실행하지 않는다", async () => {
    isolated("D:\\broken");
    bridge.workspacePrepare.mockRejectedValueOnce("worktree add failed: locked");
    st().broadcast("질문");
    await settle();
    expect(bridge.runProcess).not.toHaveBeenCalled();
    expect(lastTurn().status).toBe("error");
    expect(lastTurn().error).toBe("에이전트 작업 폴더를 준비하지 못했습니다: worktree add failed: locked");
    expect(bridge.workspaceCapture).not.toHaveBeenCalled();
  });

  it("분리할 수 없다고 알던 폴더에서 확인 자체가 실패해도 턴은 원래 폴더에서 그대로 실행한다 (기억은 그대로)", async () => {
    useApp.setState({
      projects: [{ id: "p", name: "p", dirs: ["D:\\plain"], isolate: true, isolateUnavailable: true }],
      cwd: "D:\\plain",
    });
    bridge.workspaceProbe.mockRejectedValueOnce("Access is denied. (os error 5)");
    st().broadcast("질문");
    await settle();
    expect(bridge.workspacePrepare).not.toHaveBeenCalled();
    expect(ctl.runs[0].req.cwd).toBe("D:\\plain");
    expect(lastTurn()).toMatchObject({ status: "done", text: "답", warnings: [] });
    expect(st().projects[0].isolateUnavailable).toBe(true);
  });
});

describe("worktree 를 준비하며 알게 된 것은 턴에 알린다", () => {
  it("앞 턴에서 기록하지 못한 변경이 남아 있으면(carried) 이번 턴의 변경에 함께 들어간다고 알린다", async () => {
    bridge.workspacePrepare.mockResolvedValueOnce({ root: "D:\\wt\\claude", dir: "D:\\wt\\claude", head: "b", carried: true });
    st().broadcast("질문");
    await settle();
    expect(lastTurn().warnings).toEqual(["앞 턴에서 기록하지 못한 변경이 이번 턴의 변경에 함께 들어갑니다"]);
  });

  it("원래 폴더에서 옮기지 못한 큰 새 파일(skipped)은 몇 개만 적어 알린다", async () => {
    const skipped = ["big/a.bin", "big/b.bin", "big/c.bin", "big/d.bin", "big/e.bin"];
    bridge.workspacePrepare.mockResolvedValueOnce({ root: "D:\\wt\\claude", dir: "D:\\wt\\claude", head: "b", skipped });
    st().broadcast("질문");
    await settle();
    expect(lastTurn().warnings).toEqual([
      "원래 폴더의 5개 항목은 에이전트 작업 폴더에 없습니다 (50 MB보다 큰 새 파일, 읽을 수 없는 파일, 서브모듈 등 따로 된 git 저장소): big/a.bin, big/b.bin, big/c.bin, 외 2개",
    ]);
  });

  it("알릴 것이 없으면 경고를 남기지 않는다 (빈 목록도)", async () => {
    bridge.workspacePrepare.mockResolvedValueOnce({ root: "D:\\wt\\claude", dir: "D:\\wt\\claude", head: "b", skipped: [] });
    st().broadcast("질문");
    await settle();
    expect(lastTurn().warnings).toEqual([]);
  });
});

describe("프로세스를 띄우기 전에 누른 중지는 기다리지 않고 바로 끝낸다", () => {
  const stopNow = async () => {
    st().cancel("claude");
    await settle();
    expect(lastTurn().status).toBe("cancelled");
    expect(chatRunning(st(), st().activeChat!)).toBe(false);
  };

  it("worktree 준비가 끝나지 않아도 중지하면 중지됨 — 늦게 온 준비 결과는 버리고 실행하지 않는다", async () => {
    let late!: (v: { root: string; dir: string; head: string }) => void;
    bridge.workspacePrepare.mockImplementationOnce(() => new Promise((r) => (late = r)));
    st().broadcast("질문");
    await settle();
    expect(lastTurn().status).toBe("running");
    await stopNow();
    late({ root: "D:\\wt\\claude", dir: "D:\\wt\\claude", head: "b" });
    await settle();
    expect(bridge.runProcess).not.toHaveBeenCalled();
    expect(lastTurn().status).toBe("cancelled");
    expect(lastTurn().workspace).toBeUndefined();
    // 바로 다음 질문을 받는다
    expect(st().broadcast("다음")).toBe(true);
  });

  it("앞 턴의 바뀐 내용 확인을 기다리는 동안 중지해도 바로 끝난다", async () => {
    bridge.workspaceCapture.mockImplementationOnce(() => new Promise(() => {}));
    st().broadcast("질문");
    await settle();
    st().broadcast("다음 질문");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(1);
    await stopNow();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(1);
    expect(ctl.runs).toHaveLength(1);
  });

  it("분리할 수 있는지 확인하는 동안 중지해도 바로 끝난다", async () => {
    useApp.setState({
      projects: [{ id: "p", name: "p", dirs: ["D:\\plain"], isolate: true, isolateUnavailable: true }],
      cwd: "D:\\plain",
    });
    bridge.workspaceProbe.mockImplementationOnce(() => new Promise(() => {}));
    st().broadcast("질문");
    await settle();
    await stopNow();
    expect(bridge.runProcess).not.toHaveBeenCalled();
  });

  it("중지로 포기한 준비도 끝날 때까지 기다린다 — 대화를 지우면 준비가 끝난 뒤에 worktree 를 지우고, 다음 준비도 그 뒤에", async () => {
    let late!: () => void;
    bridge.workspacePrepare.mockImplementationOnce(
      () => new Promise((r) => (late = () => r({ root: "D:\\wt\\claude", dir: "D:\\wt\\claude", head: "b" }))),
    );
    st().broadcast("질문");
    await settle();
    await stopNow();
    // 다음 질문의 준비는 앞 준비가 끝난 뒤에 (같은 worktree 를 백엔드가 아직 만드는 중이다)
    expect(st().broadcast("다음 질문")).toBe(true);
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(1);
    const id = st().activeChat!;
    st().cancel("claude");
    await settle();
    st().deleteChat(id);
    await settle();
    expect(bridge.workspaceRemove).not.toHaveBeenCalled();
    late();
    await settle();
    expect(bridge.workspaceRemove).toHaveBeenCalledWith([id]);
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(1);
  });

  it("중지로 포기한 준비가 끝나면 다음 질문은 그 뒤에 준비한다", async () => {
    let late!: () => void;
    bridge.workspacePrepare.mockImplementationOnce(
      () => new Promise((r) => (late = () => r({ root: "D:\\wt\\claude", dir: "D:\\wt\\claude", head: "b" }))),
    );
    st().broadcast("질문");
    await settle();
    await stopNow();
    st().broadcast("다음 질문");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(1);
    late();
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(2);
    expect(lastTurn()).toMatchObject({ status: "done", text: "답" });
  });

  describe("중지로 버린 준비가 옮기지 못한 파일은 그 사본을 이어 쓰는 다음 턴에 알린다", () => {
    const big = ["big/a.bin", "big/b.bin"];
    const note = "원래 폴더의 2개 항목은 에이전트 작업 폴더에 없습니다 (50 MB보다 큰 새 파일, 읽을 수 없는 파일, 서브모듈 등 따로 된 git 저장소): big/a.bin, big/b.bin";
    /** 사본을 새로 만들며 big 을 옮기지 못한 준비를 중지로 버린다. 그 준비를 끝내는 함수를 돌려준다. */
    const abandon = async () => {
      let late!: () => void;
      bridge.workspacePrepare.mockImplementationOnce(
        () =>
          new Promise((r) => (late = () => r({ root: "D:\\wt\\claude", dir: "D:\\wt\\claude", head: "b", skipped: big }))),
      );
      st().broadcast("질문");
      await settle();
      await stopNow();
      return late;
    };

    it("다음 턴의 준비가 사본을 이어 써 알리지 않아도(빈 목록) 남겨 둔 목록을 한 번 알린다", async () => {
      const late = await abandon();
      late();
      await settle();
      // 이어 쓰는 사본 — 백엔드는 옮기지 못한 파일을 다시 알리지 않는다
      bridge.workspacePrepare.mockResolvedValueOnce({ root: "D:\\wt\\claude", dir: "D:\\wt\\claude", head: "b", skipped: [] });
      st().broadcast("다음 질문");
      await settle();
      expect(lastTurn()).toMatchObject({ status: "done", warnings: [note] });
      // 한 번만
      st().broadcast("그다음 질문");
      await settle();
      expect(lastTurn()).toMatchObject({ status: "done", warnings: [] });
    });

    it("다음 턴의 준비가 직접 알리면 그 목록을 쓴다 (겹쳐 알리지 않는다)", async () => {
      const late = await abandon();
      late();
      await settle();
      bridge.workspacePrepare.mockResolvedValueOnce({
        root: "D:\\wt\\claude",
        dir: "D:\\wt\\claude",
        head: "b",
        skipped: ["c.bin"],
      });
      st().broadcast("다음 질문");
      await settle();
      expect(lastTurn().warnings).toEqual([
        "원래 폴더의 1개 항목은 에이전트 작업 폴더에 없습니다 (50 MB보다 큰 새 파일, 읽을 수 없는 파일, 서브모듈 등 따로 된 git 저장소): c.bin",
      ]);
    });

    it("다른 에이전트의 턴에는 알리지 않는다", async () => {
      const late = await abandon();
      late();
      await settle();
      useApp.setState({ selected: ["codex"] });
      st().broadcast("다음 질문");
      await settle();
      expect(lastTurn("codex").warnings).toEqual([]);
    });

    it("맞추기로 사본을 원래 폴더 상태로 다시 맞추면 남겨 둔 목록은 지운다", async () => {
      const late = await abandon();
      // 맞추기는 버린 준비가 끝나기를 기다린다 — 끝난 뒤 남긴 목록까지 지운다
      const syncing = st().syncWorkspaces();
      await settle();
      expect(bridge.workspaceSync).not.toHaveBeenCalled();
      late();
      await syncing;
      expect(bridge.workspaceSync).toHaveBeenCalledTimes(1);
      st().broadcast("다음 질문");
      await settle();
      expect(lastTurn()).toMatchObject({ status: "done", warnings: [] });
    });

    it("대화를 지우면 남겨 둔 목록도 지운다", async () => {
      const late = await abandon();
      const id = st().activeChat!;
      const meta = st().chats.find((c) => c.id === id)!;
      st().deleteChat(id);
      await settle();
      late();
      await settle();
      expect(bridge.workspaceRemove).toHaveBeenCalledWith([id]);
      // 대화 id 는 다시 나오지 않는다 — 기억을 지웠는지 보려고 같은 id 의 대화를 되살려 다음 턴을 보낸다
      useApp.setState({ chats: [meta], activeChat: id });
      bridge.workspacePrepare.mockResolvedValueOnce({ root: "D:\\wt\\claude", dir: "D:\\wt\\claude", head: "b", skipped: [] });
      st().broadcast("다음 질문");
      await settle();
      expect(lastTurn()).toMatchObject({ status: "done", warnings: [] });
    });
  });

  describe("추가 폴더 확인이 오래 걸려도(연결이 끊긴 드라이브) 중지하면 바로 끝나고, 백엔드도 부르지 않는다", () => {
    /** 추가 폴더 확인에서 멈춰 둔다 — 그동안 중지를 누른다. */
    const holdDirs = () => {
      let release!: () => void;
      bridge.existingDirs.mockImplementationOnce((dirs) => new Promise((r) => (release = () => r(dirs))));
      return () => release();
    };

    it("분리할 수 있는지 확인(probe)을 부르지 않는다", async () => {
      useApp.setState({
        projects: [{ id: "p", name: "p", dirs: ["D:\\plain", "D:\\extra"], isolate: true, isolateUnavailable: true }],
        cwd: "D:\\plain",
      });
      const release = holdDirs();
      st().broadcast("질문");
      await settle();
      expect(lastTurn().status).toBe("running");
      await stopNow(); // 추가 폴더 확인은 끝나지 않은 채로
      release();
      await settle();
      expect(bridge.workspaceProbe).not.toHaveBeenCalled();
      expect(bridge.runProcess).not.toHaveBeenCalled();
      expect(lastTurn().status).toBe("cancelled");
    });

    it("worktree 준비(prepare)를 부르지 않는다", async () => {
      useApp.setState({ projects: [{ id: "p", name: "p", dirs: ["D:\\work", "D:\\extra"], isolate: true }] });
      const release = holdDirs();
      st().broadcast("질문");
      await settle();
      await stopNow();
      release();
      await settle();
      expect(bridge.workspacePrepare).not.toHaveBeenCalled();
      expect(bridge.runProcess).not.toHaveBeenCalled();
      expect(lastTurn().status).toBe("cancelled");
    });

    it("분리하지 않는 프로젝트도 바로 끝나고 실행하지 않는다", async () => {
      useApp.setState({ projects: [{ id: "p", name: "p", dirs: ["D:\\work", "D:\\extra"], isolate: false }] });
      const release = holdDirs();
      st().broadcast("질문");
      await settle();
      await stopNow();
      release();
      await settle();
      expect(bridge.runProcess).not.toHaveBeenCalled();
      expect(lastTurn().status).toBe("cancelled");
    });
  });
});

describe("세션은 만들어진 방식(분리 여부)이 같을 때만 이어 간다", () => {
  it("공유 폴더에서 만든 세션은 분리를 켜면 쓰지 않고 앞선 문답을 붙여 새로 시작한다", async () => {
    useApp.setState({ conversations: { claude: { sessionId: "old", turns: [done("t0")] } } });
    const check = preparePrompt(st(), claude, "새 질문");
    expect(check.ok && check.sessionId).toBeNull();
    expect(check.ok && check.used).toBe(true);
    st().broadcast("새 질문");
    await settle();
    expect(ctl.runs[0].req.args).not.toContain("--resume");
    expect(ctl.runs[0].req.stdin).toContain("Previous conversation");
    expect(lastTurn().usedHistoryFallback).toBe(true);
    expect(st().conversations.claude).toMatchObject({ sessionId: "s-new", isolated: true });
  });

  it("분리해서 만든 세션은 분리를 끄면 쓰지 않는다 — 같은 방식이면 이어 간다", async () => {
    useApp.setState({ conversations: { claude: { sessionId: "iso", isolated: true, turns: [done("t0")] } } });
    expect((preparePrompt(st(), claude, "q") as { sessionId: string | null }).sessionId).toBe("iso");
    st().setIsolation("p", false);
    expect(st().projects[0].isolate).toBe(false);
    expect((preparePrompt(st(), claude, "q") as { sessionId: string | null }).sessionId).toBeNull();
  });

  it("응답 중인 대화가 있으면 분리 설정을 바꾸지 않는다", async () => {
    ctl.hold = true;
    st().broadcast("질문");
    await settle();
    st().setIsolation("p", false);
    expect(st().projects[0].isolate).toBe(true);
    expect(lastToast()).toContain("작업 폴더 분리를 켜거나 끌 수 없습니다");
  });
});

describe("바뀐 내용 보기·적용·맞추기·지우기", () => {
  const ready = async () => {
    st().broadcast("고쳐 줘");
    await settle();
    return lastTurn();
  };

  it("차이는 턴의 worktree 기준(root·base·head)으로 받는다", async () => {
    const t = await ready();
    await expect(st().loadWorkspaceDiff("claude", t.id)).resolves.toEqual({
      text: "diff --git a/a.ts b/a.ts",
      truncated: false,
    });
    expect(bridge.workspaceDiff).toHaveBeenCalledWith("D:\\wt\\claude", "base1", "head1");
  });

  it("적용하면 원래 폴더에 반영하고 적용 시각을 남긴다 — 이미 적용한 변경은 다시 적용하지 않는다", async () => {
    const t = await ready();
    expect(await st().applyWorkspace("claude", t.id)).toBe(true);
    // 처음부터 전부 적용하면 경로 없이 (턴 변경 전체) 보낸다
    expect(bridge.workspaceApply).toHaveBeenCalledWith("D:\\work", "D:\\wt\\claude", "base1", "head1");
    expect(lastTurn().workspace?.appliedAt).toBeTypeOf("number");
    expect(lastTurn().workspace?.applied).toEqual(["a.ts", "b.ts"]);
    expect(lastToast()).toBe("Claude Code의 변경 파일 2개를 원래 폴더에 적용했습니다");
    await settle();
    expect(JSON.parse(disk.get(st().activeChat!)!).conversations.claude.turns[0].workspace.appliedAt).toBeTypeOf(
      "number",
    );
    expect(await st().applyWorkspace("claude", t.id)).toBe(false);
    expect(lastToast()).toBe("이 변경은 이미 원래 폴더에 적용했습니다");
    expect(bridge.workspaceApply).toHaveBeenCalledTimes(1);
  });

  it("고른 파일만 적용하면 그 경로만 보내 applied 에 남기고, 나머지를 적용하면 전부가 된다", async () => {
    const t = await ready();
    expect(await st().applyWorkspace("claude", t.id, ["b.ts"])).toBe(true);
    expect(bridge.workspaceApply).toHaveBeenLastCalledWith("D:\\work", "D:\\wt\\claude", "base1", "head1", ["b.ts"]);
    expect(lastTurn().workspace).toMatchObject({ applied: ["b.ts"], appliedAt: expect.any(Number) });
    expect(lastToast()).toBe("Claude Code의 변경 파일 1개를 원래 폴더에 적용했습니다");
    await settle();
    expect(JSON.parse(disk.get(st().activeChat!)!).conversations.claude.turns[0].workspace.applied).toEqual(["b.ts"]);

    // 이미 적용한 경로는 다시 보내지 않는다 — 전부(paths 없음)를 눌러도 남은 것만
    expect(await st().applyWorkspace("claude", t.id)).toBe(true);
    expect(bridge.workspaceApply).toHaveBeenLastCalledWith("D:\\work", "D:\\wt\\claude", "base1", "head1", ["a.ts"]);
    // 바뀐 파일 순서대로 남는다
    expect(lastTurn().workspace?.applied).toEqual(["a.ts", "b.ts"]);
    expect(await st().applyWorkspace("claude", t.id, ["a.ts"])).toBe(false);
    expect(lastToast()).toBe("이 변경은 이미 원래 폴더에 적용했습니다");
    expect(bridge.workspaceApply).toHaveBeenCalledTimes(2);
  });

  it("고른 것 가운데 바뀐 파일 목록에 없는 경로는 보내지 않고, 남는 것이 없으면 적용하지 않는다", async () => {
    const t = await ready();
    expect(await st().applyWorkspace("claude", t.id, ["a.ts", "../secret", ":(glob)*"])).toBe(true);
    expect(bridge.workspaceApply).toHaveBeenLastCalledWith("D:\\work", "D:\\wt\\claude", "base1", "head1", ["a.ts"]);
    expect(await st().applyWorkspace("claude", t.id, [])).toBe(false);
    expect(await st().applyWorkspace("claude", t.id, ["nope.ts"])).toBe(false);
    expect(lastToast()).toBe("적용할 변경 내용이 없습니다");
    expect(bridge.workspaceApply).toHaveBeenCalledTimes(1);
    expect(lastTurn().workspace?.applied).toEqual(["a.ts"]);
  });

  it("일부만 적용하다 실패하면 applied 를 바꾸지 않는다", async () => {
    const t = await ready();
    await st().applyWorkspace("claude", t.id, ["a.ts"]);
    const before = lastTurn().workspace!;
    bridge.workspaceApply.mockRejectedValueOnce("[conflict] b.ts");
    expect(await st().applyWorkspace("claude", t.id, ["b.ts"])).toBe(false);
    expect(lastTurn().workspace).toEqual(before);
  });

  it("예전 기록(적용 시각만 있음)은 전부 적용한 것으로 보고 다시 적용하지 않는다", async () => {
    const t = await ready();
    useApp.setState((s) => ({
      conversations: {
        ...s.conversations,
        claude: {
          ...s.conversations.claude,
          turns: s.conversations.claude.turns.map((x) => (x.id === t.id ? { ...x, workspace: { ...x.workspace!, appliedAt: 5 } } : x)),
        },
      },
    }));
    expect(await st().applyWorkspace("claude", t.id, ["a.ts"])).toBe(false);
    expect(lastToast()).toBe("이 변경은 이미 원래 폴더에 적용했습니다");
    expect(bridge.workspaceApply).not.toHaveBeenCalled();
  });

  it("적용하는 동안 다른 대화로 옮겨도 적용 시각을 그 대화에 담아 저장한다", async () => {
    const t = await ready();
    const chatId = st().activeChat!;
    let finish!: () => void;
    bridge.workspaceApply.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    const applied = st().applyWorkspace("claude", t.id);
    st().newChat();
    await settle();
    // 저장이 끝나도 적용 중인 대화의 메모리 사본은 비우지 않는다
    expect(st().stash[chatId]).toBeDefined();
    finish();
    expect(await applied).toBe(true);
    await settle();
    expect(JSON.parse(disk.get(chatId)!).conversations.claude.turns[0].workspace.appliedAt).toBeTypeOf("number");
    // 담고 저장한 뒤에는 비운다
    expect(st().stash[chatId]).toBeUndefined();
  });

  it("충돌로 적용하지 못하면 알리고 false — 적용 시각은 남기지 않는다", async () => {
    const t = await ready();
    bridge.workspaceApply.mockRejectedValueOnce("충돌: a.ts");
    expect(await st().applyWorkspace("claude", t.id)).toBe(false);
    expect(lastToast()).toBe("변경 내용을 원래 폴더에 적용하지 못했습니다: 충돌: a.ts");
    expect(lastTurn().workspace?.appliedAt).toBeUndefined();
  });

  it("바뀐 파일이 없거나 확인하지 못했으면 적용하지 않는다", async () => {
    bridge.workspaceCapture.mockResolvedValueOnce({ head: "same", files: [] });
    const t = await ready();
    expect(await st().applyWorkspace("claude", t.id)).toBe(false);
    expect(lastToast()).toBe("적용할 변경 내용이 없습니다");
    await expect(st().loadWorkspaceDiff("claude", t.id)).resolves.toEqual({ text: "", truncated: false });
    expect(bridge.workspaceApply).not.toHaveBeenCalled();
    expect(bridge.workspaceDiff).not.toHaveBeenCalled();
  });

  it("맞추기: 응답 중이면 거절하고, 아니면 그 대화의 worktree 를 지금 폴더 상태로 맞춘다", async () => {
    ctl.hold = true;
    st().broadcast("질문");
    await settle();
    await st().syncWorkspaces();
    expect(bridge.workspaceSync).not.toHaveBeenCalled();
    expect(lastToast()).toContain("맞출 수 없습니다");
    ctl.runs[0].emit({ event: "exit", data: { code: 0, cancelled: false } });
    await settle();
    await st().syncWorkspaces();
    expect(bridge.workspaceSync).toHaveBeenCalledWith("D:\\work", st().activeChat);
    expect(lastToast()).toBe("에이전트 작업 폴더 2개를 지금 원래 폴더 상태로 맞췄습니다");
  });

  it("맞추면서 원래 폴더의 큰 새 파일을 옮기지 못했으면 따로 알린다", async () => {
    await ready();
    bridge.workspaceSync.mockResolvedValueOnce({ synced: 1, skipped: ["data/big.bin"] });
    await st().syncWorkspaces();
    // 맞추기는 성공했다 — 옮기지 못한 파일은 실패가 아닌 알아 둘 것(info)으로
    expect(st().toasts.map((x) => [x.text, x.tone])).toEqual([
      ["에이전트 작업 폴더 1개를 지금 원래 폴더 상태로 맞췄습니다", "ok"],
      ["원래 폴더의 1개 항목은 에이전트 작업 폴더에 없습니다 (50 MB보다 큰 새 파일, 읽을 수 없는 파일, 서브모듈 등 따로 된 git 저장소): data/big.bin", "info"],
    ]);
  });

  it("맞추기는 끝난 턴의 바뀐 내용 확인을 기다렸다가 하고, 맞추는 동안 보낸 질문은 맞춘 뒤에 준비한다", async () => {
    let captured!: () => void;
    bridge.workspaceCapture.mockImplementationOnce(
      () => new Promise((r) => (captured = () => r({ head: "h1", files: [] }))),
    );
    st().broadcast("질문");
    await settle();
    const syncing = st().syncWorkspaces();
    await settle();
    expect(bridge.workspaceSync).not.toHaveBeenCalled();
    let synced!: (r: { synced: number; skipped?: string[] }) => void;
    bridge.workspaceSync.mockImplementationOnce(() => new Promise((r) => (synced = r)));
    captured();
    await settle();
    expect(bridge.workspaceSync).toHaveBeenCalledTimes(1);
    expect(lastTurn().workspace?.head).toBe("h1");
    // 맞추는 중에 보낸 질문은 맞추기가 끝난 뒤에 worktree 를 준비한다
    st().broadcast("다음 질문");
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(1);
    synced({ synced: 1 });
    await syncing;
    await settle();
    expect(bridge.workspacePrepare).toHaveBeenCalledTimes(2);
    expect(ctl.runs).toHaveLength(2);
  });

  it("대화를 지우면 그 대화의 worktree 도 지운다 — 실패하면 알리고 다음 실행 때 다시 지운다", async () => {
    await ready();
    const id = st().activeChat!;
    st().deleteChat(id);
    await settle();
    expect(bridge.workspaceRemove).toHaveBeenCalledWith([id]);
    expect(st().chatTrash).toEqual([]);

    st().broadcast("두 번째 대화");
    await settle();
    const second = st().activeChat!;
    bridge.workspaceRemove.mockRejectedValueOnce("busy");
    st().deleteChat(second);
    await settle();
    expect(lastToast()).toBe("지운 대화의 에이전트 작업 폴더를 정리하지 못했습니다: busy");
    expect(st().chatTrash).toEqual([second]);
    // 다음 실행: 휴지통의 대화 파일과 worktree 를 다시 지운다
    await st().restoreChat();
    expect(bridge.workspaceRemove).toHaveBeenLastCalledWith([second]);
    expect(bridge.deleteChats).toHaveBeenLastCalledWith([second]);
  });

  it("바뀐 내용을 확인하는 중에 대화를 지우면 확인이 끝난 뒤에 worktree 를 지운다", async () => {
    let finish!: () => void;
    bridge.workspaceCapture.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ head: "h1", files: [] }))),
    );
    st().broadcast("질문");
    await settle();
    const id = st().activeChat!;
    st().deleteChat(id);
    await settle();
    expect(bridge.workspaceRemove).not.toHaveBeenCalled();
    finish();
    await settle();
    expect(bridge.workspaceRemove).toHaveBeenCalledWith([id]);
    expect(st().chatTrash).toEqual([]);
  });

  it("원래 폴더에 적용하는 중에 대화를 지우면 적용이 끝난 뒤에 worktree 를 지운다", async () => {
    const t = await ready();
    const id = st().activeChat!;
    let finish!: () => void;
    bridge.workspaceApply.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    const applied = st().applyWorkspace("claude", t.id);
    await settle();
    st().deleteChat(id);
    await settle();
    expect(bridge.workspaceRemove).not.toHaveBeenCalled();
    finish();
    expect(await applied).toBe(true);
    await settle();
    expect(bridge.workspaceRemove).toHaveBeenCalledWith([id]);
  });

  it("적용이 실패해도 지우기는 기다림을 끝내고 진행한다", async () => {
    const t = await ready();
    const id = st().activeChat!;
    let fail!: () => void;
    bridge.workspaceApply.mockImplementationOnce(() => new Promise<void>((_, no) => (fail = () => no("[conflict] x"))));
    const applied = st().applyWorkspace("claude", t.id);
    await settle();
    st().deleteChat(id);
    await settle();
    expect(bridge.workspaceRemove).not.toHaveBeenCalled();
    fail();
    expect(await applied).toBe(false);
    await settle();
    expect(bridge.workspaceRemove).toHaveBeenCalledWith([id]);
  });
});

describe("적용 되돌리기", () => {
  /** 두 파일을 바꾼 턴. paths 가 있으면 그 파일만 원래 폴더에 적용해 둔다. */
  const appliedTurn = async (paths?: string[]) => {
    st().broadcast("고쳐 줘");
    await settle();
    expect(await st().applyWorkspace("claude", lastTurn().id, paths)).toBe(true);
    return lastTurn().id;
  };
  const savedWorkspace = (chatId = st().activeChat!) =>
    JSON.parse(disk.get(chatId)!).conversations.claude.turns[0].workspace;

  it("전부 되돌리면 적용하지 않은 상태로 돌아가고, 다시 열어도 그대로이며, 다시 적용할 수 있다", async () => {
    const id = await appliedTurn();
    expect(await st().undoApply("claude", id)).toBe(true);
    // 턴의 변경 전체라 경로 없이 보낸다
    expect(bridge.workspaceUnapply).toHaveBeenCalledWith("D:\\work", "D:\\wt\\claude", "base1", "head1");
    expect(lastTurn().workspace).toMatchObject({ applied: [] });
    expect(lastTurn().workspace).not.toHaveProperty("appliedAt");
    expect(lastToast()).toBe("Claude Code의 변경 파일 2개를 원래 폴더에서 되돌렸습니다");
    await settle();
    expect(savedWorkspace().applied).toEqual([]);

    const chatId = st().activeChat!;
    st().newChat();
    useApp.setState({ stash: {} });
    st().openChat(chatId);
    await settle();
    expect(lastTurn().workspace).toMatchObject({ applied: [] });
    expect(await st().applyWorkspace("claude", id)).toBe(true);
    expect(lastTurn().workspace?.applied).toEqual(["a.ts", "b.ts"]);
  });

  it("고른 파일만 되돌리고, 적용하지 않은 파일은 보내지 않는다", async () => {
    const id = await appliedTurn();
    expect(await st().undoApply("claude", id, ["b.ts", "nope.ts"])).toBe(true);
    expect(bridge.workspaceUnapply).toHaveBeenCalledWith("D:\\work", "D:\\wt\\claude", "base1", "head1", ["b.ts"]);
    expect(lastTurn().workspace).toMatchObject({ applied: ["a.ts"], appliedAt: expect.any(Number) });
    expect(await st().undoApply("claude", id, ["b.ts"])).toBe(false);
    // 남은 것 전부 — 턴의 일부이므로 경로를 보낸다
    expect(await st().undoApply("claude", id)).toBe(true);
    expect(bridge.workspaceUnapply).toHaveBeenLastCalledWith("D:\\work", "D:\\wt\\claude", "base1", "head1", ["a.ts"]);
    expect(bridge.workspaceUnapply).toHaveBeenCalledTimes(2);
  });

  it("적용 시각만 있는 예전 기록도 되돌린다", async () => {
    const id = await appliedTurn();
    const claude = st().conversations.claude;
    const { applied: _gone, ...old } = lastTurn().workspace!;
    useApp.setState({ conversations: { claude: { ...claude, turns: [{ ...lastTurn(), workspace: old }] } } });
    expect(await st().undoApply("claude", id)).toBe(true);
    expect(lastTurn().workspace).toMatchObject({ applied: [] });
  });

  it("걷어낼 수 없으면 까닭을 알리고 적용한 상태 그대로 둔다", async () => {
    const id = await appliedTurn();
    bridge.workspaceUnapply.mockRejectedValueOnce("a.ts: patch does not apply");
    expect(await st().undoApply("claude", id)).toBe(false);
    expect(lastTurn().workspace?.applied).toEqual(["a.ts", "b.ts"]);
    expect(st().toasts.at(-1)).toMatchObject({
      tone: "danger",
      text: "적용을 되돌리지 못했습니다: a.ts: patch does not apply",
    });
  });

  it("적용하거나 되돌리는 중에는 겹쳐 하지 않는다", async () => {
    const id = await appliedTurn(["a.ts"]);
    let finish!: () => void;
    bridge.workspaceUnapply.mockImplementationOnce(() => new Promise((r) => (finish = () => r(undefined))));
    const undoing = st().undoApply("claude", id);
    expect(await st().undoApply("claude", id)).toBe(false);
    expect(await st().applyWorkspace("claude", id)).toBe(false);
    finish();
    expect(await undoing).toBe(true);
    expect(bridge.workspaceUnapply).toHaveBeenCalledTimes(1);
  });

  it("적용 알림의 되돌리기는 방금 적용한 파일만 되돌린다 — 다른 대화로 옮긴 뒤에도", async () => {
    const id = await appliedTurn(["a.ts"]);
    await st().applyWorkspace("claude", id, ["b.ts"]);
    const undo = st().toasts.at(-1)!.action!;
    expect(undo.label).toBe("되돌리기");
    const chatId = st().activeChat!;
    const memory = st().conversations;
    st().newChat();
    useApp.setState((s) => ({
      stash: { ...s.stash, [chatId]: { conversations: memory, rounds: [], roundSeq: 1, focused: null } as never },
    }));
    undo.run();
    await settle();
    expect(bridge.workspaceUnapply).toHaveBeenCalledWith("D:\\work", "D:\\wt\\claude", "base1", "head1", ["b.ts"]);
    expect(savedWorkspace(chatId).applied).toEqual(["a.ts"]);
  });

  it("그 대화가 메모리에 없으면 열고 다시 하라고 알리고, 폴더는 건드리지 않는다", async () => {
    await appliedTurn();
    const undo = st().toasts.at(-1)!.action!;
    st().newChat();
    await settle();
    useApp.setState({ stash: {} });
    undo.run();
    await settle();
    expect(bridge.workspaceUnapply).not.toHaveBeenCalled();
    expect(lastToast()).toBe("적용을 되돌리지 못했습니다. 적용한 대화를 열고 다시 시도하세요");
  });
});

describe("변경 견주기", () => {
  it("같은 질문에 답한 두 턴의 끝 상태로 견주고, 확인 중이거나 답이 없으면 거절한다", async () => {
    useApp.setState({ selected: ["claude", "codex"] });
    st().broadcast("고쳐 줘");
    await settle();
    const round = st().rounds.at(-1)!.id;
    const side = (agent: string) => ({ root: `D:\\wt\\${agent}`, base: "base1", head: "head1" });
    await st().loadWorkspaceCompare(round, "claude", "codex", "a.ts");
    expect(bridge.workspaceCompare).toHaveBeenCalledWith(side("claude"), side("codex"), "a.ts");
    await expect(st().loadWorkspaceCompare(round, "claude", "gemini", "a.ts")).rejects.toThrow();
    const { claude, codex } = st().conversations;
    const pending = { ...codex.turns[0], workspace: { ...codex.turns[0].workspace!, pending: true as const } };
    useApp.setState({ conversations: { claude, codex: { ...codex, turns: [pending] } } });
    await expect(st().loadWorkspaceCompare(round, "claude", "codex", "a.ts")).rejects.toThrow("확인하는 중");
  });
});
