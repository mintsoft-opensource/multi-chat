import { beforeEach, describe, expect, it } from "vitest";
import { useApp, type Conversation, type Turn } from "./store";

const turn = (status: Turn["status"]): Turn => ({
  id: `t-${status}`,
  agentId: "claude",
  prompt: "q",
  text: "a",
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status,
  startedAt: 0,
});
const conv = (status: Turn["status"], sessionId = "s1"): Record<string, Conversation> => ({
  claude: { sessionId, turns: [turn(status)] },
});

const st = () => useApp.getState();
const chat = (id: string, projectId: string, updatedAt = 1) => ({
  id,
  projectId,
  title: id,
  createdAt: 0,
  updatedAt,
  lastPrompt: `${id} 질문`,
  asks: 1,
});

beforeEach(() => {
  useApp.setState({
    projects: [],
    activeProject: null,
    stash: {},
    chats: [],
    activeChat: null,
    chatLoading: false,
    conversations: {},
    rounds: [],
    roundSeq: 0,
    focused: null,
    cwd: null,
    toasts: [],
  });
});

describe("프로젝트 전환", () => {
  it("폴더를 열면 프로젝트가 생기고, 프로젝트마다 대화가 따로 보관된다", () => {
    st().openFolders(["D:\\api"]);
    expect(st().cwd).toBe("D:\\api");
    expect(st().projects).toHaveLength(1);
    useApp.setState({
      conversations: conv("done"),
      roundSeq: 3,
      chats: [chat("c1", st().activeProject!)],
      activeChat: "c1",
    });

    st().openFolders(["D:\\web"]);
    expect(st().projects).toHaveLength(2);
    expect(st().cwd).toBe("D:\\web");
    expect(st().conversations).toEqual({});
    expect(st().roundSeq).toBe(0);

    // 같은 폴더를 다시 열면 새로 만들지 않고 전환 — 세션까지 그대로.
    st().openFolders(["d:/api/"]);
    expect(st().projects).toHaveLength(2);
    expect(st().cwd).toBe("D:\\api");
    expect(st().conversations.claude.sessionId).toBe("s1");
    expect(st().roundSeq).toBe(3);
  });

  it("응답 중에도 다른 프로젝트로 옮길 수 있고, 그 프로젝트의 작업 폴더 변경·제거는 막는다", () => {
    st().openFolders(["D:\\api"]);
    const api = st().activeProject!;
    useApp.setState({ conversations: conv("running"), chats: [chat("c1", api)], activeChat: "c1" });
    st().openFolders(["D:\\web"]);
    expect(st().projects).toHaveLength(2);
    expect(st().cwd).toBe("D:\\web");
    expect(st().stash.c1.conversations.claude.turns[0].status).toBe("running"); // 뒤에서 계속

    st().setProjectRoot(api, "D:\\api2");
    expect(st().projects.find((p) => p.id === api)?.dirs[0]).toBe("D:\\api");
    st().removeProject(api);
    expect(st().projects).toHaveLength(2);
    expect(st().toasts.at(-1)?.tone).toBe("danger");
  });

  it("add: 활성 프로젝트에 추가 폴더로 (작업 폴더·세션 유지)", () => {
    st().openFolders(["D:\\api"]);
    useApp.setState({ conversations: conv("done") });
    st().openFolders(["D:\\web", "D:\\api", "D:\\lib"], "add");
    const p = st().projects[0];
    expect(p.dirs).toEqual(["D:\\api", "D:\\web", "D:\\lib"]);
    expect(st().cwd).toBe("D:\\api");
    expect(st().conversations.claude.sessionId).toBe("s1");
  });

  it("작업 폴더를 바꾸면 세션은 끊고(기록 첨부로) 대화는 남긴다", () => {
    st().openFolders(["D:\\api", "D:\\web"]);
    useApp.setState({ conversations: conv("done") });
    const id = st().activeProject!;
    st().setProjectRoot(id, "D:\\web");
    expect(st().cwd).toBe("D:\\web");
    expect(st().projects[0].dirs).toEqual(["D:\\web", "D:\\api"]);
    expect(st().conversations.claude.sessionId).toBeNull();
    expect(st().conversations.claude.turns).toHaveLength(1);
  });

  it("작업 폴더를 빼면 다음 폴더가 작업 폴더가 되고, 마지막 폴더·마지막 프로젝트는 지울 수 없다", () => {
    st().openFolders(["D:\\api", "D:\\web"]);
    const id = st().activeProject!;
    st().removeProjectDir(id, "D:\\api");
    expect(st().cwd).toBe("D:\\web");
    st().removeProjectDir(id, "D:\\web");
    expect(st().projects[0].dirs).toEqual(["D:\\web"]);
    st().removeProject(id);
    expect(st().projects).toHaveLength(1);
  });

  it("활성 프로젝트를 지우면 다른 프로젝트로 전환", () => {
    st().openFolders(["D:\\api"]);
    st().openFolders(["D:\\web"]);
    const web = st().activeProject!;
    st().removeProject(web);
    expect(st().projects).toHaveLength(1);
    expect(st().cwd).toBe("D:\\api");
  });
});
