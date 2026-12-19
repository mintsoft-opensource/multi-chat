import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  appVersion: vi.fn(async () => "0.0.2"),
  checkForUpdate: vi.fn(async (_opts?: { strict?: boolean }): Promise<unknown> => null),
  installUpdate: vi.fn(async (_onProgress?: (ratio: number | null) => void) => {}),
  cancelRun: vi.fn(async () => true),
  saveChat: vi.fn(async () => {}),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { useApp } = await import("./store");
const { UPDATE_CHECK_INTERVAL, UPDATE_RETRY_INTERVAL, dueForCheck, runningInstallCount, useUpdate } =
  await import("./update");
const up = () => useUpdate.getState();
const INFO = { version: "0.0.3", currentVersion: "0.0.2", notes: "- 고친 것", date: null };

beforeEach(() => {
  vi.clearAllMocks();
  bridge.isTauri.mockReturnValue(true);
  bridge.checkForUpdate.mockResolvedValue(null);
  bridge.installUpdate.mockResolvedValue(undefined);
  useUpdate.setState({
    version: null,
    info: null,
    check: "idle",
    checkedAt: null,
    checkFailed: false,
    phase: "idle",
    progress: null,
    error: null,
    dialog: false,
  });
  useApp.setState({
    conversations: {},
    stash: {},
    chats: [],
    activeChat: null,
    chatLoading: false,
    toasts: [],
    installs: {},
    updating: false,
  });
});

describe("업데이트 확인 주기", () => {
  it("한 번도 확인하지 않았거나 6시간이 지났으면 확인할 때다", () => {
    expect(dueForCheck(null, 0)).toBe(true);
    expect(dueForCheck(1000, 1000 + UPDATE_CHECK_INTERVAL - 1)).toBe(false);
    expect(dueForCheck(1000, 1000 + UPDATE_CHECK_INTERVAL)).toBe(true);
  });

  it("마지막 확인이 실패였으면 6시간이 아니라 30분 뒤에 다시 확인한다", async () => {
    expect(UPDATE_RETRY_INTERVAL).toBe(30 * 60 * 1000);
    expect(dueForCheck(1000, 1000 + UPDATE_RETRY_INTERVAL - 1, true)).toBe(false);
    expect(dueForCheck(1000, 1000 + UPDATE_RETRY_INTERVAL, true)).toBe(true);

    bridge.checkForUpdate.mockRejectedValueOnce(new Error("offline"));
    await up().checkNow();
    const { checkedAt, checkFailed } = up();
    expect(checkFailed).toBe(true);
    expect(dueForCheck(checkedAt, checkedAt! + UPDATE_RETRY_INTERVAL, checkFailed)).toBe(true);

    // 다시 성공하면 평소 간격으로 돌아간다
    await up().checkNow();
    expect(up().checkFailed).toBe(false);
    expect(dueForCheck(up().checkedAt, up().checkedAt! + UPDATE_RETRY_INTERVAL, up().checkFailed)).toBe(false);
  });
});

describe("업데이트 확인", () => {
  it("새 버전이 없으면 '최신', 있으면 그 정보를 들고 '새 버전'", async () => {
    await up().checkNow(true);
    expect(up()).toMatchObject({ check: "latest", info: null });
    expect(up().checkedAt).not.toBeNull();
    // 실패를 '새 버전 없음'과 가려내려고 strict 로 묻는다
    expect(bridge.checkForUpdate).toHaveBeenCalledWith({ strict: true });

    bridge.checkForUpdate.mockResolvedValueOnce(INFO);
    await up().checkNow();
    expect(up()).toMatchObject({ check: "available", info: INFO });
  });

  it("직접 누른 확인이 실패하면 '확인 실패'로 알린다", async () => {
    bridge.checkForUpdate.mockRejectedValueOnce(new Error("offline"));
    await up().checkNow(true);
    expect(up().check).toBe("failed");
  });

  it("자동 확인이 실패하면 조용히 넘어가고, 이미 찾은 새 버전 알림은 그대로 둔다", async () => {
    bridge.checkForUpdate.mockRejectedValueOnce(new Error("offline"));
    await up().checkNow();
    expect(up().check).toBe("idle");

    bridge.checkForUpdate.mockResolvedValueOnce(INFO);
    await up().checkNow();
    bridge.checkForUpdate.mockRejectedValueOnce(new Error("offline"));
    await up().checkNow();
    expect(up()).toMatchObject({ check: "available", info: INFO });
  });

  it("데모(브라우저)에서는 묻지 않고, 직접 누른 사람에게만 확인할 수 없다고 알린다", async () => {
    bridge.isTauri.mockReturnValue(false);
    await up().checkNow();
    expect(up().check).toBe("idle");
    await up().checkNow(true);
    expect(up().check).toBe("unsupported");
    expect(bridge.checkForUpdate).not.toHaveBeenCalled();
  });

  it("앱 버전을 읽어 둔다", async () => {
    await up().loadVersion();
    expect(up().version).toBe("0.0.2");
  });
});

describe("업데이트 설치", () => {
  const running = {
    claude: {
      sessionId: null,
      turns: [
        {
          id: "t1",
          agentId: "claude",
          prompt: "q",
          text: "",
          activities: [],
          warnings: [],
          stderr: [],
          raw: [],
          status: "running" as const,
          startedAt: 1,
          command: "claude -p",
        },
      ],
    },
  };

  it("받던 답변을 먼저 멈춘 뒤 내려받고, 진행률을 따라간다", async () => {
    useUpdate.setState({ info: INFO, check: "available" });
    useApp.setState({ conversations: running });
    // 중지 요청이 오면 그 턴이 끝난 것으로 만든다 (실제로는 종료 이벤트가 한다).
    bridge.cancelRun.mockImplementation(async () => {
      useApp.setState((s) => ({
        conversations: {
          claude: { ...s.conversations.claude, turns: [{ ...s.conversations.claude.turns[0], status: "cancelled" }] },
        },
      }));
      return true;
    });
    const seen: [string, number | null][] = [];
    bridge.installUpdate.mockImplementation(async (onProgress) => {
      expect(bridge.cancelRun).toHaveBeenCalledWith("t1"); // 내려받기 전에 멈췄다
      onProgress?.(null);
      seen.push([up().phase, up().progress]);
      onProgress?.(0.5);
      seen.push([up().phase, up().progress]);
      onProgress?.(1);
      seen.push([up().phase, up().progress]);
    });
    await up().install();
    expect(seen).toEqual([
      ["downloading", null],
      ["downloading", 0.5],
      ["installing", 1],
    ]);
    expect(up().phase).toBe("installing");
  });

  it("받는 동안은 앱이 새 질문·설치를 받지 않게 알리고, 실패하면 다시 받게 한다", async () => {
    useUpdate.setState({ info: INFO, check: "available" });
    let during = false;
    bridge.installUpdate.mockImplementationOnce(async () => {
      during = useApp.getState().updating;
      throw new Error("네트워크 끊김");
    });
    await up().install();
    expect(during).toBe(true);
    expect(useApp.getState().updating).toBe(false);
    expect(up().phase).toBe("failed");
  });

  it("돌고 있는 설치 수도 센다 (업데이트하면 설치도 끊긴다고 알리려고)", () => {
    const at = (status: "running" | "done") => ({ runId: "r", command: "c", status, log: [], startedAt: 0 });
    useApp.setState({ installs: { a: at("running"), b: at("done"), c: at("running") } });
    expect(runningInstallCount()).toBe(2);
  });

  it("실패하면 이유를 남기고 다시 시도할 수 있다", async () => {
    useUpdate.setState({ info: INFO, check: "available" });
    bridge.installUpdate.mockRejectedValueOnce(new Error("서명 확인 실패"));
    await up().install();
    expect(up()).toMatchObject({ phase: "failed", error: "서명 확인 실패" });

    await up().install();
    expect(bridge.installUpdate).toHaveBeenCalledTimes(2);
    expect(up().phase).toBe("installing");
  });

  it("새 버전 정보가 없거나 이미 설치 중이면 아무것도 하지 않는다", async () => {
    await up().install();
    expect(bridge.installUpdate).not.toHaveBeenCalled();
    useUpdate.setState({ info: INFO, phase: "downloading" });
    await up().install();
    expect(bridge.installUpdate).not.toHaveBeenCalled();
  });
});
