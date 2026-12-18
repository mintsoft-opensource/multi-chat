import { beforeEach, describe, expect, it, vi } from "vitest";

// 프로세스 실행·폴더 확인을 흉내 낸다 — 실제 CLI 는 띄우지 않는다.
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn<(dirs: string[]) => Promise<string[]>>(),
  runProcess: vi.fn<(req: { args: string[] }, onEvent: (e: unknown) => void) => Promise<void>>(),
  cancelRun: vi.fn<(id: string) => Promise<boolean>>(),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { useApp } = await import("./store");
const st = () => useApp.getState();
const lastTurn = () => st().conversations.claude?.turns.at(-1);

beforeEach(() => {
  vi.clearAllMocks();
  bridge.cancelRun.mockResolvedValue(false);
  bridge.runProcess.mockResolvedValue();
  useApp.setState({
    projects: [{ id: "p", name: "p", dirs: ["D:\\work", "D:\\extra", "D:\\gone"] }],
    activeProject: "p",
    cwd: "D:\\work",
    conversations: {},
    rounds: [],
    stash: {},
    toasts: [],
  });
});

describe("ask() — 추가 폴더 확인 중의 중지와 빠진 폴더", () => {
  it("폴더를 확인하는 동안 누른 중지는 프로세스를 띄우지 않고 '중지됨'으로 끝낸다", async () => {
    let release!: (dirs: string[]) => void;
    bridge.existingDirs.mockReturnValue(new Promise((r) => (release = r)));
    const running = st().ask("claude", "질문");
    expect(lastTurn()?.status).toBe("running");

    st().cancel("claude"); // 아직 command 없음 → 보류 표시
    release(["D:\\extra"]);
    await running;

    expect(bridge.runProcess).not.toHaveBeenCalled();
    expect(lastTurn()?.status).toBe("cancelled");
  });

  it("사라진 추가 폴더는 빼고 경고하며, 남은 폴더만 --add-dir 로 넘긴다", async () => {
    bridge.existingDirs.mockResolvedValue(["D:\\extra"]);
    await st().ask("claude", "질문");

    const args = bridge.runProcess.mock.calls[0][0].args;
    expect(args).toContain("D:\\extra");
    expect(args).not.toContain("D:\\gone");
    expect(lastTurn()?.warnings.some((w) => w.includes("D:\\gone"))).toBe(true);
  });

  it("프로세스 등록 직전에 눌린 중지는 started 때 다시 보낸다", async () => {
    bridge.existingDirs.mockResolvedValue(["D:\\extra", "D:\\gone"]);
    bridge.runProcess.mockImplementation(async (_req, onEvent) => {
      st().cancel("claude"); // started 전 — command 가 아직 없다
      onEvent({ event: "started", data: { pid: 1, command: "claude -p" } });
    });
    await st().ask("claude", "질문");
    // cancel() 에서 한 번, started 에서 한 번
    expect(bridge.cancelRun).toHaveBeenCalledTimes(2);
  });
});

describe("프로젝트 제거", () => {
  it("지금 프로젝트를 지우면 목록의 바로 아래(없으면 위) 프로젝트로 옮긴다", () => {
    useApp.setState({
      projects: [
        { id: "a", name: "a", dirs: ["D:\\a"] },
        { id: "b", name: "b", dirs: ["D:\\b"] },
        { id: "c", name: "c", dirs: ["D:\\c"] },
      ],
      activeProject: "b",
      cwd: "D:\\b",
    });
    st().removeProject("b");
    expect(st().activeProject).toBe("c");
    st().removeProject("c");
    expect(st().activeProject).toBe("a");
  });
});
