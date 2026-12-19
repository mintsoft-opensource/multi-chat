import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** 백엔드가 지금 돌고 있다고 알려 주는 설치 명령들. */
const backend = vi.hoisted(() => ({ running: [] as string[], installed: new Set<string>() }));
const bridge = vi.hoisted(() => ({
  detectAgents: vi.fn(async (probes: { id: string; program: string }[]) =>
    probes.map((p) => ({
      id: p.id,
      installed: backend.installed.has(p.id),
      path: backend.installed.has(p.id) ? p.program : null,
      version: null,
      error: null,
    })),
  ),
  defaultCwd: vi.fn(async () => "C:\\home"),
  getPlatform: vi.fn(async () => "windows"),
  runningInstalls: vi.fn(async () => backend.running.map((command, i) => ({ runId: `run-${i}`, command }))),
  runInstall: vi.fn(async (_req: { runId: string; command: string }, _onEvent: (e: unknown) => void) => {}),
  cancelRun: vi.fn(async () => true),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { RESTORE_POLL_MS, useApp } = await import("./store");
const st = () => useApp.getState();
const GEMINI = "npm install -g @google/gemini-cli";

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  backend.running = [];
  backend.installed = new Set(["claude"]);
  // 앞 테스트가 걸어 둔 한 번짜리 동작(실패 등)이 남지 않게 처음 동작으로 되돌린다.
  bridge.runInstall.mockReset().mockImplementation(async () => {});
  bridge.runningInstalls
    .mockReset()
    .mockImplementation(async () => backend.running.map((command, i) => ({ runId: `run-${i}`, command })));
  useApp.setState({
    installs: {},
    installDialog: null,
    toasts: [],
    platform: "windows",
    selected: ["claude"],
    statuses: {},
    projects: [{ id: "p", name: "p", dirs: ["D:\\work"] }],
    activeProject: "p",
    cwd: "D:\\work",
    settings: { permission: "safe", agents: {}, custom: [] },
  });
});
afterEach(async () => {
  // 지켜보던 설치를 비우고 남은 확인 차례를 흘려보낸다 — 다음 테스트가 새로 지켜볼 수 있게.
  useApp.setState({ installs: {} });
  await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
  vi.useRealTimers();
});

describe("설치 중 상태 복원", () => {
  it("이전 화면이 시작해 아직 돌고 있는 설치를 '설치 중'으로 되살린다", async () => {
    backend.running = [`  ${GEMINI}  `];
    await st().restoreInstalls();
    expect(st().installs.gemini).toMatchObject({ status: "running", restored: true, command: GEMINI, log: [] });
    expect(Object.keys(st().installs)).toEqual(["gemini"]);
  });

  it("돌고 있는 설치가 없으면 아무것도 바꾸지 않는다", async () => {
    await st().restoreInstalls();
    expect(st().installs).toEqual({});
  });

  it("목록에서 사라지면 끝난 것 — 감지해서 설치됐으면 '완료'로 바꾸고 받는 에이전트에 넣는다", async () => {
    backend.running = [GEMINI];
    await st().restoreInstalls();
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini.status).toBe("running"); // 아직 돌고 있다

    backend.running = [];
    backend.installed.add("gemini");
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini).toMatchObject({ status: "done", restored: true });
    expect(st().selected).toContain("gemini");
    expect(st().toasts.at(-1)).toMatchObject({ tone: "ok" });

    // 끝난 뒤에는 더 묻지 않는다
    bridge.runningInstalls.mockClear();
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS * 3);
    expect(bridge.runningInstalls).not.toHaveBeenCalled();
  });

  it("끝났는데 실행 파일이 안 보이면 '찾지 못함'으로 알린다", async () => {
    backend.running = [GEMINI];
    await st().restoreInstalls();
    backend.running = [];
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini.status).toBe("missing");
    expect(st().toasts.at(-1)).toMatchObject({ tone: "danger" });
  });

  it("진행 중 목록을 묻지 못했으면 다음 차례에 다시 묻는다", async () => {
    backend.running = [GEMINI];
    await st().restoreInstalls();
    bridge.runningInstalls.mockRejectedValueOnce(new Error("ipc"));
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini.status).toBe("running");
    backend.running = [];
    backend.installed.add("gemini");
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini.status).toBe("done");
  });
});

describe("같은 설치를 두 번 돌리지 않는다", () => {
  it("되살린 설치가 돌고 있으면 다시 눌러도 설치 명령을 띄우지 않는다", async () => {
    backend.running = [GEMINI];
    await st().restoreInstalls();
    await st().install("gemini");
    expect(bridge.runInstall).not.toHaveBeenCalled();
  });

  it("설치 중에 다시 눌러도 한 번만 돈다", async () => {
    await st().install("gemini");
    await st().install("gemini");
    expect(bridge.runInstall).toHaveBeenCalledTimes(1);
  });

  it("같은 명령을 쓰는 다른 에이전트의 설치가 돌고 있으면 띄우지 않고 알린다", async () => {
    useApp.setState((s) => ({
      settings: {
        ...s.settings,
        custom: [
          {
            id: "mine",
            name: "Mine",
            program: "mine",
            argsTemplate: "{prompt}",
            parser: "text",
            install: GEMINI,
            color: "#fff",
          },
        ],
      },
    }));
    await st().install("gemini");
    await st().install("mine");
    expect(bridge.runInstall).toHaveBeenCalledTimes(1);
    expect(st().installs.mine).toBeUndefined();
    expect(st().toasts.at(-1)?.text).toBe("같은 설치가 이미 진행 중입니다");
  });

  it("백엔드가 같은 설치라며 거절하면 오류가 아니라 그 설치를 이어서 지켜본다", async () => {
    bridge.runInstall.mockRejectedValueOnce("[install-busy] 같은 설치가 이미 진행 중입니다");
    backend.running = [GEMINI];
    await st().install("gemini");
    expect(st().installs.gemini).toMatchObject({ status: "running", restored: true });

    backend.running = [];
    backend.installed.add("gemini");
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini.status).toBe("done");
  });

  it("다른 이유로 시작하지 못하면 오류로 남긴다", async () => {
    bridge.runInstall.mockRejectedValueOnce(new Error("spawn 실패"));
    await st().install("gemini");
    expect(st().installs.gemini.status).toBe("error");
    expect(st().installs.gemini.log.at(-1)).toContain("spawn 실패");
  });

  it("되살린 설치를 중지하면, 목록에서 사라질 때 '찾지 못함'이 아니라 '중지됨'으로 끝난다", async () => {
    backend.running = [GEMINI];
    await st().restoreInstalls();
    st().cancelInstall("gemini");
    expect(st().installs.gemini.cancelling).toBe(true);
    bridge.detectAgents.mockClear();
    backend.running = [];
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini.status).toBe("cancelled");
    expect(bridge.detectAgents).toHaveBeenCalled(); // 중지 직전에 끝났을 수도 있어 확인은 한다
    expect(st().toasts).toEqual([]); // '찾지 못함' 알림은 없다
  });

  it("중지를 눌렀어도 그 직전에 설치가 끝나 실행 파일이 보이면 '완료'로 끝난다", async () => {
    backend.running = [GEMINI];
    await st().restoreInstalls();
    st().cancelInstall("gemini");
    backend.running = [];
    backend.installed.add("gemini");
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini.status).toBe("done");
    expect(st().selected).toContain("gemini");
    expect(st().toasts.at(-1)).toMatchObject({ tone: "ok" });
  });

  it("중지하지 못하면 '중지하는 중'을 거두고 이유를 알린다", async () => {
    backend.running = [GEMINI];
    await st().restoreInstalls();
    bridge.cancelRun.mockRejectedValueOnce(new Error("접근이 거부되었습니다"));
    st().cancelInstall("gemini");
    expect(st().installs.gemini.cancelling).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(st().installs.gemini).toMatchObject({ status: "running", cancelling: false });
    expect(st().toasts.at(-1)).toMatchObject({ tone: "danger" });
    expect(st().toasts.at(-1)?.text).toContain("접근이 거부되었습니다");
    // 다시 누를 수 있고, 이번에는 중지된다
    st().cancelInstall("gemini");
    expect(st().installs.gemini.cancelling).toBe(true);
  });

  it("중지하려는데 이미 끝나 있었으면(false) 평소처럼 결과를 확인한다", async () => {
    backend.running = [GEMINI];
    await st().restoreInstalls();
    bridge.cancelRun.mockResolvedValueOnce(false);
    st().cancelInstall("gemini");
    await vi.advanceTimersByTimeAsync(0);
    expect(st().installs.gemini.cancelling).toBe(false);
    backend.running = [];
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini.status).toBe("missing");
  });

  it("같은 설치라며 거절되면 그 설치의 실행 id 를 물어 채운다 (중지 단추가 보이게)", async () => {
    bridge.runInstall.mockRejectedValueOnce("[install-busy] 같은 설치가 이미 진행 중입니다");
    backend.running = [GEMINI];
    await st().install("gemini");
    expect(st().installs.gemini).toMatchObject({ status: "running", restored: true, runId: "run-0" });
    st().cancelInstall("gemini");
    expect(bridge.cancelRun).toHaveBeenCalledWith("run-0");
  });

  it("그때 실행 id 를 못 물었으면 지켜보는 동안 채운다", async () => {
    bridge.runInstall.mockRejectedValueOnce("[install-busy] 같은 설치가 이미 진행 중입니다");
    bridge.runningInstalls.mockRejectedValueOnce(new Error("ipc"));
    backend.running = [GEMINI];
    await st().install("gemini");
    expect(st().installs.gemini).toMatchObject({ status: "running", restored: true, runId: "" });
    await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
    expect(st().installs.gemini).toMatchObject({ status: "running", runId: "run-0" });
  });

  it("되살린 설치도 백엔드가 알려 준 실행 id 로 중지할 수 있다", async () => {
    backend.running = [GEMINI];
    await st().restoreInstalls();
    expect(st().installs.gemini).toMatchObject({ status: "running", restored: true, runId: "run-0", command: GEMINI });
    st().cancelInstall("gemini");
    expect(bridge.cancelRun).toHaveBeenCalledWith("run-0");
  });
});
