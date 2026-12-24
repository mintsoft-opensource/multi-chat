import { beforeEach, describe, expect, it, vi } from "vitest";

// 앱을 켤 때 한 번 하는 첨부 사본 정리 — "한 번"이 모듈 상태라 테스트마다 store 를 새로 불러온다.
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  loadChat: vi.fn(async (_id: string): Promise<string | null> => null),
  saveChat: vi.fn(async () => {}),
  deleteChats: vi.fn(async () => {}),
  workspaceRemove: vi.fn(async () => 0),
  attachmentsSweep: vi.fn(async (_keep: string[]) => 0),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

type Turn = import("./store").Turn;
type Attachment = import("./tools").Attachment;

const att = (path: string): Attachment => ({ path, name: path, size: 1, kind: "file" });
const turn = (id: string, attachments: Attachment[]): Turn => ({
  id,
  agentId: "claude",
  prompt: "질문",
  text: "답",
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "done",
  startedAt: 1,
  endedAt: 2,
  attachments,
});
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

/** 앱을 새로 켠 것처럼 store 를 새로 불러와, 마지막으로 열려 있던 대화 c1 을 둔다. */
async function freshApp() {
  vi.resetModules();
  const { useApp } = await import("./store");
  const { serializeChat } = await import("./chats");
  useApp.setState({
    projects: [{ id: "p", name: "p", dirs: ["D:\\api"] }],
    activeProject: "p",
    cwd: "D:\\api",
    chats: [{ id: "c1", projectId: "p", title: "t", createdAt: 1, updatedAt: 1, lastPrompt: "q", asks: 1 }],
    activeChat: "c1",
    chatTrash: [],
    attachments: [att("C:\\att\\composer\\a.png")],
  });
  const body = serializeChat(
    {
      conversations: { claude: { sessionId: null, turns: [turn("t1", [att("C:\\att\\t1\\b.txt")])] } },
      rounds: [],
      roundSeq: 1,
    },
    "D:\\api",
  );
  return { useApp, body };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("앱을 켤 때 쓰지 않는 첨부 사본을 한 번 정리한다", () => {
  it("열려 있던 대화를 불러온 뒤에, 메모리에 있는 첨부(전송창·열린 대화·뒤에 둔 대화)를 남기라고 알린다 — 한 번만", async () => {
    const { useApp, body } = await freshApp();
    let load!: () => void;
    bridge.loadChat.mockImplementationOnce(() => new Promise((r) => (load = () => r(body))));
    useApp.setState({
      stash: {
        other: {
          conversations: { codex: { sessionId: null, turns: [turn("t2", [att("C:\\att\\t2\\d.txt")])] } },
          rounds: [
            { id: "r1", seq: 1, prompt: "q", agentIds: ["codex"], startedAt: 1, attachments: [att("C:\\att\\r1\\c.txt")] },
          ],
          roundSeq: 1,
          focused: null,
        },
      },
    });
    const restored = useApp.getState().restoreChat();
    await settle();
    // 대화를 읽는 중에는 아직 — 그 대화의 첨부를 모른 채 지우지 않게
    expect(bridge.attachmentsSweep).not.toHaveBeenCalled();
    load();
    await restored;
    expect(bridge.attachmentsSweep).toHaveBeenCalledTimes(1);
    expect([...bridge.attachmentsSweep.mock.calls[0][0]].sort()).toEqual([
      "C:\\att\\composer\\a.png",
      "C:\\att\\r1\\c.txt",
      "C:\\att\\t1\\b.txt",
      "C:\\att\\t2\\d.txt",
    ]);
    await useApp.getState().restoreChat();
    expect(bridge.attachmentsSweep).toHaveBeenCalledTimes(1);
  });

  it("열려 있던 대화가 없어도 정리한다", async () => {
    const { useApp } = await freshApp();
    useApp.setState({ activeChat: null });
    await useApp.getState().restoreChat();
    expect(bridge.attachmentsSweep).toHaveBeenCalledWith(["C:\\att\\composer\\a.png"]);
  });

  it("정리하지 못해도 알리지 않는다 (콘솔 경고만)", async () => {
    const { useApp } = await freshApp();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    bridge.attachmentsSweep.mockRejectedValueOnce("busy");
    await useApp.getState().restoreChat();
    await settle();
    expect(useApp.getState().toasts).toEqual([]);
    expect(warn).toHaveBeenCalledWith("attachments_sweep", "busy");
    warn.mockRestore();
  });
});
