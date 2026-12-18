import { beforeEach, describe, expect, it, vi } from "vitest";

// 디스크 대신 메모리 — 저장·읽기·삭제 호출을 지켜본다.
const disk = vi.hoisted(() => new Map<string, string>());
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  detectAgents: vi.fn(async () => []),
  defaultCwd: vi.fn(async () => "C:\\home"),
  getPlatform: vi.fn(async () => "windows"),
  // 기본: 띄우자마자 정상 종료. 응답 중 상태가 필요한 테스트는 mockImplementationOnce 로 멈춰 둔다.
  runProcess: vi.fn(async (_req: unknown, onEvent: (e: unknown) => void) => {
    onEvent({ event: "exit", data: { code: 0, cancelled: false } });
  }),
  cancelRun: vi.fn(async () => false),
  saveChat: vi.fn(async (id: string, body: string) => {
    disk.set(id, body);
  }),
  loadChat: vi.fn(async (id: string) => disk.get(id) ?? null),
  deleteChats: vi.fn(async (ids: string[]) => {
    for (const id of ids) disk.delete(id);
  }),
}));
vi.mock("./bridge", async (orig) => ({
  ...(await orig<typeof import("./bridge")>()),
  ...bridge,
}));

const { chatRunning, projectRunning, useApp } = await import("./store");
const st = () => useApp.getState();
/** 저장·읽기 같은 비동기 꼬리가 끝날 때까지. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  vi.clearAllMocks();
  disk.clear();
  useApp.setState({
    projects: [],
    activeProject: null,
    stash: {},
    chats: [],
    activeChat: null,
    chatLoading: false,
    chatTrash: [],
    conversations: {},
    rounds: [],
    roundSeq: 0,
    focused: null,
    cwd: null,
    toasts: [],
    selected: ["claude"],
    statuses: {
      claude: {
        id: "claude",
        installed: true,
        version: "1",
        path: "claude",
        error: null,
      },
    },
  });
  st().openFolders(["D:\\api"]);
});

describe("대화 저장", () => {
  it("첫 질문에서 대화가 생기고 파일에 저장된다", async () => {
    expect(st().activeChat).toBeNull();
    st().broadcast("첫 질문");
    const id = st().activeChat!;
    expect(st().chats).toMatchObject([{ id, projectId: st().activeProject, title: "첫 질문", asks: 1 }]);
    await settle();
    const saved = JSON.parse(disk.get(id)!);
    expect(saved.conversations.claude.turns[0].prompt).toBe("첫 질문");
    expect(saved.cwd).toBe("D:\\api");
  });

  it("새 대화로 바꿨다가 다시 열면 파일에서 읽어 온다", async () => {
    st().broadcast("첫 질문");
    const first = st().activeChat!;
    st().newChat();
    expect(st().activeChat).toBeNull();
    expect(st().conversations).toEqual({});
    await settle();
    expect(st().stash[first]).toBeUndefined(); // 저장했으니 메모리 사본은 비웠다

    expect(st().openChat(first)).toBe(true);
    expect(st().chatLoading).toBe(true);
    await settle();
    expect(st().chatLoading).toBe(false);
    expect(st().conversations.claude.turns[0].prompt).toBe("첫 질문");
  });

  it("읽는 중에는 질문을 보내지 않고, 다른 대화로 옮겨도 빈 상태로 덮어쓰지 않는다", async () => {
    st().broadcast("첫 질문");
    const first = st().activeChat!;
    st().newChat();
    await settle();
    const before = disk.get(first);

    let release!: () => void;
    bridge.loadChat.mockImplementationOnce(
      (id: string) => new Promise((r) => (release = () => r(disk.get(id) ?? null))),
    );
    st().openChat(first);
    st().broadcast("읽는 중 질문");
    expect(st().toasts.at(-1)?.text).toContain("불러오는 중");
    expect(st().chats).toHaveLength(1);

    st().newChat(); // 읽기가 끝나기 전에 떠난다
    release();
    await settle();
    expect(disk.get(first)).toBe(before);
    expect(st().activeChat).toBeNull();
  });

  it("대화를 지우면 목록·파일에서 빠지고, 열려 있던 대화면 새 대화가 된다", async () => {
    bridge.runProcess.mockImplementationOnce(async () => {}); // 응답 중으로 남긴다
    st().broadcast("지울 질문");
    const id = st().activeChat!;
    await settle();
    // 응답 중에는 막는다
    expect(st().conversations.claude.turns.at(-1)?.status).toBe("running");
    st().deleteChat(id);
    expect(st().chats).toHaveLength(1);

    useApp.setState((s) => ({
      conversations: {
        claude: {
          ...s.conversations.claude,
          turns: s.conversations.claude.turns.map((t) => ({
            ...t,
            status: "done" as const,
          })),
        },
      },
    }));
    st().deleteChat(id);
    expect(st().chats).toHaveLength(0);
    expect(st().activeChat).toBeNull();
    expect(st().conversations).toEqual({});
    await settle();
    expect(disk.has(id)).toBe(false);
  });

  it("프로젝트를 목록에서 빼면 그 프로젝트의 대화 파일도 지운다", async () => {
    const api = st().activeProject!;
    st().broadcast("api 질문");
    const apiChat = st().activeChat!;
    await settle();
    st().openFolders(["D:\\web"]);
    await settle();
    expect(disk.has(apiChat)).toBe(true);

    st().removeProject(api);
    await settle();
    expect(st().chats.some((c) => c.projectId === api)).toBe(false);
    expect(disk.has(apiChat)).toBe(false);
  });

  it("프로젝트로 돌아오면 가장 최근 대화가 열린다", async () => {
    const api = st().activeProject!;
    st().broadcast("api 질문");
    const apiChat = st().activeChat!;
    await settle();
    st().openFolders(["D:\\web"]);
    expect(st().activeChat).toBeNull();
    await settle();
    st().switchProject(api);
    expect(st().activeChat).toBe(apiChat);
    await settle();
    expect(st().conversations.claude.turns[0].prompt).toBe("api 질문");
  });

  it("앱을 다시 켜면 마지막 대화를 읽어 온다 (restoreChat)", async () => {
    bridge.runProcess.mockImplementationOnce(async () => {}); // 응답 중에 앱이 꺼진 상황
    st().broadcast("어제 질문");
    const id = st().activeChat!;
    await settle();
    // 재시작: 메모리 상태는 비고 목록·열린 대화 id 만 남는다.
    useApp.setState({ conversations: {}, rounds: [], roundSeq: 0, stash: {} });
    await st().restoreChat();
    expect(st().activeChat).toBe(id);
    expect(st().conversations.claude.turns[0].status).toBe("cancelled"); // 응답 중에 꺼졌던 턴
  });

  it("응답 중에 다른 프로젝트로 옮겨도 답변은 원래 대화에 쌓이고, 돌아오면 보인다", async () => {
    let emit!: (e: unknown) => void;
    bridge.runProcess.mockImplementationOnce(async (_req: unknown, onEvent: (e: unknown) => void) => {
      emit = onEvent;
    });
    const api = st().activeProject!;
    st().broadcast("긴 질문");
    const apiChat = st().activeChat!;
    await settle();

    st().openFolders(["D:\\web"]); // 응답 중에 옮긴다
    expect(st().activeProject).not.toBe(api);
    expect(st().conversations).toEqual({});
    expect(chatRunning(st(), apiChat)).toBe(true);
    expect(projectRunning(st(), api)).toBe(true);

    emit({ event: "exit", data: { code: 0, cancelled: false } });
    await settle();
    expect(chatRunning(st(), apiChat)).toBe(false);
    // 끝나서 저장됐으니 메모리 사본은 비우고, 파일에 최종 상태가 있다.
    expect(st().stash[apiChat]).toBeUndefined();
    expect(JSON.parse(disk.get(apiChat)!).conversations.claude.turns[0].status).toBe("done");

    st().switchProject(api);
    await settle();
    expect(st().activeChat).toBe(apiChat);
    expect(st().conversations.claude.turns[0].status).toBe("done");
  });

  it("뒤에서 도는 대화는 저장 뒤에도 메모리에 남고, 지울 수 없다", async () => {
    bridge.runProcess.mockImplementationOnce(async () => {}); // 응답 중으로 남긴다
    st().broadcast("긴 질문");
    const id = st().activeChat!;
    st().newChat();
    await settle();
    expect(st().stash[id]).toBeDefined();
    st().deleteChat(id);
    expect(st().chats.some((c) => c.id === id)).toBe(true);
    expect(st().toasts.at(-1)?.tone).toBe("danger");
  });

  it("저장이 진행 중일 때 지워도 파일이 되살아나지 않는다", async () => {
    let release!: () => void;
    bridge.saveChat.mockImplementationOnce(
      (id: string, body: string) => new Promise<void>((r) => (release = () => (disk.set(id, body), r()))),
    );
    st().broadcast("지울 질문");
    const id = st().activeChat!;
    await settle(); // 첫 저장이 디스크 쓰기에서 멈춰 있다
    st().deleteChat(id);
    expect(st().chatTrash).toContain(id);
    release();
    await settle();
    expect(disk.has(id)).toBe(false);
    expect(st().chatTrash).toEqual([]);
  });

  it("지우지 못한 파일은 다음 실행 때 다시 지운다 (휴지통)", async () => {
    disk.set("left", "{}");
    useApp.setState({ chatTrash: ["left"] });
    await st().restoreChat();
    await settle();
    expect(disk.has("left")).toBe(false);
    expect(st().chatTrash).toEqual([]);
  });

  it("휴지통의 id 가 아직 대화 목록에 있으면 지우지 않고, 다시 지우기가 실패해도 휴지통은 비운다", async () => {
    st().broadcast("남길 질문");
    const kept = st().activeChat!;
    await settle();
    disk.set("stuck", "{}");
    bridge.deleteChats.mockRejectedValueOnce(new Error("잠김"));
    useApp.setState({ chatTrash: [kept, "stuck"], toasts: [] });
    await st().restoreChat();
    await settle();
    expect(bridge.deleteChats).toHaveBeenCalledWith(["stuck"]);
    expect(disk.has(kept)).toBe(true);
    expect(st().chatTrash).toEqual([]);
    expect(st().toasts).toEqual([]);
  });

  it("다시 켤 때 열려 있던 대화가 다른 프로젝트 것이면 그 프로젝트로 옮겨 연다", async () => {
    const api = st().activeProject!;
    st().broadcast("api 질문");
    const id = st().activeChat!;
    await settle();
    st().openFolders(["D:\\web"]);
    const web = st().activeProject!;
    expect(web).not.toBe(api);
    // 다시 켠 상태: 저장되는 건 메타뿐이라 대화 내용·메모리 사본은 비어 있다. 열린 대화는 api 의 것으로 남아 있다.
    useApp.setState({ activeProject: web, cwd: "D:\\web", activeChat: id, conversations: {}, stash: {} });
    await st().restoreChat();
    expect(st().activeProject).toBe(api);
    expect(st().cwd).toBe("D:\\api");
    expect(st().chatLoading).toBe(false);
    expect(st().conversations.claude.turns[0].prompt).toBe("api 질문");
  });

  it("동시 질문 한 번은 시작 저장을 한 번만 쓴다", async () => {
    useApp.setState((s) => ({
      selected: ["claude", "codex"],
      statuses: { ...s.statuses, codex: { id: "codex", installed: true, version: "1", path: "codex", error: null } },
    }));
    // 두 칸 모두 응답 중으로 멈춰 둔다 — 시작 저장만 센다
    bridge.runProcess.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {});
    st().broadcast("둘에게");
    await settle();
    expect(Object.keys(st().conversations).sort()).toEqual(["claude", "codex"]);
    expect(bridge.saveChat).toHaveBeenCalledTimes(1);
  });

  it("작업 폴더를 바꾼 뒤 파일에서 다시 열면 세션을 끊는다", async () => {
    const api = st().activeProject!;
    st().broadcast("질문");
    const id = st().activeChat!;
    await settle();
    useApp.setState((s) => ({ conversations: { claude: { ...s.conversations.claude, sessionId: "s1" } } }));
    st().newChat(); // 저장하고 메모리 사본을 비운다
    await settle();
    expect(JSON.parse(disk.get(id)!).conversations.claude.sessionId).toBe("s1");
    st().setProjectRoot(api, "D:\\api2");
    st().openChat(id);
    await settle();
    expect(st().conversations.claude.sessionId).toBeNull();
    expect(st().conversations.claude.turns).toHaveLength(1);
  });

  it("닫기 전 저장(flushChats)은 진행 중인 저장이 끝날 때까지 기다린다", async () => {
    let release!: () => void;
    bridge.saveChat.mockImplementationOnce(
      (id: string, body: string) => new Promise<void>((r) => (release = () => (disk.set(id, body), r()))),
    );
    st().broadcast("질문");
    await settle();
    let flushed = false;
    void st()
      .flushChats()
      .then(() => (flushed = true));
    await settle();
    expect(flushed).toBe(false);
    release();
    await settle();
    expect(flushed).toBe(true);
    expect(JSON.parse(disk.get(st().activeChat!)!).conversations.claude.turns[0].status).toBe("done");
  });

  it("첫 실행에 프로젝트가 생기기 전에 질문해도 그 대화는 첫 프로젝트로 들어간다", async () => {
    useApp.setState({ projects: [], activeProject: null, cwd: null, chats: [], activeChat: null });
    st().broadcast("감지 중 질문");
    expect(st().chats[0].projectId).toBe("");
    await st().detect();
    const p = st().activeProject!;
    expect(p).toBeTruthy();
    expect(st().chats[0].projectId).toBe(p);
  });

  it("프로젝트 없이 남은 대화는 다시 켤 때 지금 프로젝트로 데려온다", async () => {
    const api = st().activeProject!;
    st().broadcast("질문");
    const id = st().activeChat!;
    await settle();
    useApp.setState((s) => ({
      chats: s.chats.map((c) => ({ ...c, projectId: "" })),
      conversations: {},
      stash: {},
    }));
    await st().restoreChat();
    expect(st().activeChat).toBe(id);
    expect(st().chats[0].projectId).toBe(api);
    expect(st().conversations.claude.turns).toHaveLength(1);
  });
});
