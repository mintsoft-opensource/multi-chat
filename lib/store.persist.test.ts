import { describe, expect, it, vi } from "vitest";

// 앱 설정 저장(localStorage, "multi-chat:v2") — 예전 버전이 저장한 상태도 그대로 읽고, 새 상태(알림·저장 질문)도 저장한다.
// 스토어는 만들어질 때 저장된 상태를 읽으므로, 저장소를 먼저 흉내 내고 나서 불러온다.
const memory = vi.hoisted(() => new Map<string, string>());
vi.hoisted(() => {
  const storage = {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => void memory.set(k, v),
    removeItem: (k: string) => void memory.delete(k),
  };
  // 0.0.3 이 저장한 모양: 상태 알림·저장 질문이 없고, 프로젝트에 테스트 설정이 없다
  memory.set(
    "multi-chat:v2",
    JSON.stringify({
      version: 1,
      state: {
        selected: ["claude"],
        cwd: "D:\\work",
        projects: [{ id: "p", name: "work", dirs: ["D:\\work"], isolate: true }],
        activeProject: "p",
        settings: { permission: "edit", agents: {}, custom: [] },
        layout: "auto",
        sidebarCollapsed: null,
        chats: [],
        activeChat: null,
        chatTrash: [],
        attachments: [],
      },
    }),
  );
  (globalThis as Record<string, unknown>).window = globalThis;
  (globalThis as Record<string, unknown>).localStorage = storage;
});

const { useApp } = await import("./store");
const { projectLinkDirs } = await import("./projects");
const st = () => useApp.getState();

describe("저장된 앱 상태", () => {
  it("예전 상태를 읽으면 새 필드는 기본값 — 알림 없음, 저장 질문 없음, 연결 폴더는 node_modules", () => {
    expect(st().projects).toEqual([{ id: "p", name: "work", dirs: ["D:\\work"], isolate: true }]);
    expect(st().settings.permission).toBe("edit");
    expect(st().agentAlerts).toEqual({});
    expect(st().savedPrompts).toEqual([]);
    expect(projectLinkDirs(st().projects[0])).toEqual(["node_modules"]);
    expect(st().projects[0].testCommand).toBeUndefined();
  });

  it("알림·저장 질문·프로젝트 테스트 설정을 저장한다", () => {
    st().savePrompt("구조 분석");
    useApp.setState({ agentAlerts: { codex: { kind: "limit", at: 1, until: 2 } } });
    st().setProjectTesting("p", { testCommand: "npm test", linkDirs: [] });
    const saved = JSON.parse(memory.get("multi-chat:v2")!).state;
    expect(saved.agentAlerts).toEqual({ codex: { kind: "limit", at: 1, until: 2 } });
    expect(saved.savedPrompts).toEqual([{ id: expect.any(String), text: "구조 분석", createdAt: expect.any(Number) }]);
    expect(saved.projects[0]).toMatchObject({ testCommand: "npm test", linkDirs: [] });
  });

  it("저장한 알림·저장 질문·테스트 설정은 앱을 다시 켜도 그대로 읽는다 (테스트 중 표시는 저장하지 않는다)", async () => {
    useApp.setState({
      agentAlerts: { claude: { kind: "auth", at: 3, message: "Please run /login" } },
      testing: ["r1"],
    });
    st().savePrompt("다시 켜도 남는 질문");
    const before = st().savedPrompts;
    // 같은 저장소로 스토어를 새로 만든다 (앱을 다시 켠 것)
    vi.resetModules();
    const { useApp: again } = await import("./store");
    expect(again.getState().agentAlerts).toEqual({ claude: { kind: "auth", at: 3, message: "Please run /login" } });
    expect(again.getState().savedPrompts).toEqual(before);
    expect(again.getState().projects[0]).toMatchObject({ testCommand: "npm test", linkDirs: [] });
    expect(again.getState().testing).toEqual([]);
  });
});
