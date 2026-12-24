import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// 데스크톱 앱(Tauri) 안이라고 치고, 백엔드 호출과 업데이터 플러그인을 흉내 낸다.
const core = vi.hoisted(() => ({
  invoke: vi.fn(async (_cmd: string, _args?: Record<string, unknown>): Promise<unknown> => undefined),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: core.invoke,
  Channel: class {
    onmessage: (e: unknown) => void = () => {};
  },
}));
const updater = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => updater);
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn(async () => {}) }));
const notification = vi.hoisted(() => ({
  isPermissionGranted: vi.fn(async () => false),
  requestPermission: vi.fn(async () => "granted"),
  sendNotification: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-notification", () => notification);
const appWindow = vi.hoisted(() => ({ isFocused: vi.fn(async () => true), isMinimized: vi.fn(async () => false) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => appWindow }));

const { setLocale } = await import("./i18n");
const bridge = await import("./bridge");

/** 백엔드에 간 명령 이름 (set_locale 은 언어까지). */
const sent = () =>
  core.invoke.mock.calls.map(([cmd, args]) => (cmd === "set_locale" ? `set_locale:${String(args?.lang)}` : cmd));

beforeAll(() => vi.stubGlobal("window", { __TAURI_INTERNALS__: {} }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  core.invoke.mockReset().mockImplementation(async () => undefined);
  updater.check.mockReset();
});

describe("백엔드에 화면 언어 알리기", () => {
  it("알리지 못했으면 다음 호출 때 다시 알린다", async () => {
    setLocale("en");
    core.invoke.mockImplementationOnce(async () => {
      throw new Error("ipc");
    });
    await bridge.runningInstalls();
    await bridge.runningInstalls();
    expect(sent()).toEqual(["set_locale:en", "running_installs", "set_locale:en", "running_installs"]);
    // 알린 뒤에는 다시 알리지 않는다
    await bridge.runningInstalls();
    expect(sent().filter((c) => c.startsWith("set_locale"))).toHaveLength(2);
  });

  it("빨리 바꿔도 앞의 알리기가 끝난 뒤에 다음 언어를 알린다 (순서 보장)", async () => {
    setLocale("ko");
    let finishKo!: () => void;
    core.invoke.mockImplementationOnce(() => new Promise<undefined>((r) => (finishKo = () => r(undefined))));
    const first = bridge.runningInstalls(); // set_locale:ko 가 끝나지 않은 채
    setLocale("en");
    const second = bridge.runningInstalls();
    await Promise.resolve();
    await Promise.resolve();
    expect(sent()).toEqual(["set_locale:ko"]); // en 은 ko 가 끝나기를 기다린다
    finishKo();
    await Promise.all([first, second]);
    expect(sent().filter((c) => c.startsWith("set_locale"))).toEqual(["set_locale:ko", "set_locale:en"]);
    setLocale("ko");
  });
});

describe("업데이트", () => {
  const update = (over: Record<string, unknown> = {}) => ({
    version: "0.0.3",
    currentVersion: "0.0.2",
    body: "노트",
    date: null,
    close: vi.fn(async () => {}),
    download: vi.fn(async (onEvent: (e: unknown) => void, _opts?: unknown) => {
      onEvent({ event: "Started", data: { contentLength: 10 } });
      onEvent({ event: "Progress", data: { chunkLength: 5 } });
      onEvent({ event: "Finished" });
    }),
    install: vi.fn(async () => {}),
    ...over,
  });

  it("확인은 제한 시간을 두고, 정보를 옮겨 적은 뒤 업데이트 핸들을 놓는다", async () => {
    const u = update();
    updater.check.mockResolvedValueOnce(u);
    expect(await bridge.checkForUpdate()).toEqual({
      version: "0.0.3",
      currentVersion: "0.0.2",
      notes: "노트",
      date: null,
    });
    expect(updater.check).toHaveBeenCalledWith({ timeout: bridge.UPDATE_CHECK_TIMEOUT_MS });
    expect(u.close).toHaveBeenCalled();
  });

  it("내려받은 뒤, 설치 직전에 백엔드의 실행을 모두 끝내고 설치한다", async () => {
    const u = update();
    updater.check.mockResolvedValueOnce(u);
    const order: string[] = [];
    u.download.mockImplementationOnce(async (onEvent) => {
      order.push("download");
      onEvent({ event: "Finished" });
    });
    u.install.mockImplementationOnce(async () => {
      order.push("install");
    });
    core.invoke.mockImplementation(async (cmd) => {
      if (cmd === "prepare_update") order.push("prepare_update");
      return undefined;
    });
    const seen: (number | null)[] = [];
    await bridge.installUpdate((r) => seen.push(r));
    expect(order).toEqual(["download", "prepare_update", "install"]);
    expect(u.download.mock.calls[0][1]).toEqual({ timeout: bridge.UPDATE_DOWNLOAD_TIMEOUT_MS });
    expect(seen).toEqual([1]);
  });

  it("내려받지 못하면 핸들을 놓고, 돌던 실행은 건드리지 않는다", async () => {
    const u = update({
      download: vi.fn(async () => {
        throw new Error("timeout");
      }),
    });
    updater.check.mockResolvedValueOnce(u);
    await expect(bridge.installUpdate()).rejects.toThrow("timeout");
    expect(u.close).toHaveBeenCalled();
    expect(sent()).not.toContain("prepare_update");
  });
});

describe("작업 폴더 분리·첨부·알림 명령", () => {
  it("worktree 명령은 계약대로의 이름·인자로 부른다", async () => {
    await bridge.workspaceProbe("D:\\api");
    await bridge.workspacePrepare("D:\\api", "c1", "claude");
    await bridge.workspaceCapture("D:\\wt", "b");
    await bridge.workspaceDiff("D:\\wt", "b", "h");
    await bridge.workspaceApply("D:\\api", "D:\\wt", "b", "h");
    await bridge.workspaceSync("D:\\api", "c1");
    await bridge.workspaceRemove(["c1"]);
    expect(await bridge.workspaceRemove([])).toBe(0); // 지울 것이 없으면 부르지 않는다
    const calls = core.invoke.mock.calls.filter(([cmd]) => cmd !== "set_locale");
    expect(calls).toEqual([
      ["workspace_probe", { source: "D:\\api" }, undefined],
      ["workspace_prepare", { source: "D:\\api", chatId: "c1", agentId: "claude" }, undefined],
      ["workspace_capture", { root: "D:\\wt", base: "b" }, undefined],
      ["workspace_diff", { root: "D:\\wt", base: "b", head: "h" }, undefined],
      ["workspace_apply", { source: "D:\\api", root: "D:\\wt", base: "b", head: "h" }, undefined],
      ["workspace_sync", { source: "D:\\api", chatId: "c1" }, undefined],
      ["workspace_remove", { chatIds: ["c1"] }, undefined],
    ]);
  });

  it("0.0.4 명령: 고른 파일 적용·연결 폴더·테스트 실행·로그인 확인", async () => {
    core.invoke.mockImplementation(async (cmd) => {
      if (cmd === "workspace_link") return { linked: ["node_modules"], skipped: ["bad: ../x"] };
      if (cmd === "workspace_settle") return "c0ffee";
      if (cmd === "agent_auth_status") return { code: 0, stdout: "{}" };
      return undefined;
    });
    await bridge.workspaceApply("D:\\api", "D:\\wt", "b", "h", ["a.ts", "src/new.ts"]);
    await bridge.workspacePrepare("D:\\api", "c1", "claude", ["node_modules"]);
    expect(await bridge.workspaceLink("D:\\api", "D:\\wt", ["node_modules"])).toEqual({
      linked: ["node_modules"],
      skipped: ["bad: ../x"],
    });
    const seen: unknown[] = [];
    await bridge.workspaceTest({ runId: "r1", source: "D:\\api\\web", root: "D:\\wt", command: "npm test" }, (e) => seen.push(e));
    expect(await bridge.agentAuthStatus("codex", null, ["login", "status"])).toEqual({ code: 0, stdout: "{}" });
    const calls = core.invoke.mock.calls.filter(([cmd]) => cmd !== "set_locale");
    expect(calls.slice(0, 3)).toEqual([
      ["workspace_apply", { source: "D:\\api", root: "D:\\wt", base: "b", head: "h", paths: ["a.ts", "src/new.ts"] }, undefined],
      ["workspace_prepare", { source: "D:\\api", chatId: "c1", agentId: "claude", linkDirs: ["node_modules"] }, undefined],
      ["workspace_link", { source: "D:\\api", root: "D:\\wt", linkDirs: ["node_modules"] }, undefined],
    ]);
    const [name, args] = calls[3] as [string, { request: unknown; onEvent: { onmessage: (e: unknown) => void } }];
    expect(name).toBe("workspace_test");
    // 에이전트 실행(run_process)과 같은 화면 토큰을 붙인다 — 새로고침하면 cancel_stale_runs 가 남은 테스트를 멈춘다
    const run = { runId: "a1", program: "claude", exePath: null, args: [], stdin: null, cwd: null, envKeys: [] };
    await bridge.runProcess(run, () => {});
    const owner = (core.invoke.mock.calls.find(([cmd]) => cmd === "run_process")![1] as { request: { owner: string } }).request.owner;
    expect(owner).toMatch(/^page-/);
    expect(args.request).toEqual({ runId: "r1", source: "D:\\api\\web", root: "D:\\wt", command: "npm test", owner });
    // 테스트 출력은 설치 명령처럼 채널로 흘러온다
    args.onEvent.onmessage({ event: "exit", data: { code: 0, cancelled: false } });
    expect(seen).toEqual([{ event: "exit", data: { code: 0, cancelled: false } }]);
    expect(calls[4]).toEqual([
      "agent_auth_status",
      { probe: { program: "codex", exePath: null, args: ["login", "status"] } },
      undefined,
    ]);
    // 테스트 뒤의 정리 — 사본 루트만 넘기고 새 커밋(없으면 null)을 받는다
    core.invoke.mockClear();
    expect(await bridge.workspaceSettle("D:\\wt")).toBe("c0ffee");
    expect(core.invoke.mock.calls.filter(([cmd]) => cmd !== "set_locale")).toEqual([
      ["workspace_settle", { root: "D:\\wt" }, undefined],
    ]);
  });

  it("고를 경로·연결 폴더를 넘기지 않으면 그 인자를 보내지 않는다 (예전처럼 전체·백엔드 기본)", async () => {
    await bridge.workspaceApply("D:\\api", "D:\\wt", "b", "h");
    await bridge.workspacePrepare("D:\\api", "c1", "claude");
    const calls = core.invoke.mock.calls.filter(([cmd]) => cmd !== "set_locale");
    expect(calls.map(([, a]) => Object.keys(a as object))).toEqual([
      ["source", "root", "base", "head"],
      ["source", "chatId", "agentId"],
    ]);
  });

  it("로그인 확인이 실패·시간 초과면 null — 앱 켤 때 아무 표시도 하지 않게", async () => {
    core.invoke.mockImplementation(async (cmd) => {
      if (cmd === "agent_auth_status") throw new Error("timeout");
      return undefined;
    });
    expect(await bridge.agentAuthStatus("claude", "C:\\bin\\claude.cmd", ["auth", "status"])).toBeNull();
  });

  it("에이전트 작업 폴더가 있는 대화는 대화 id 를 넘겨 묻는다 — 물을 대화가 없으면 부르지 않는다", async () => {
    core.invoke.mockImplementation(async (cmd) => (cmd === "workspace_copies" ? ["c2"] : undefined));
    expect(await bridge.workspaceCopies(["c1", "c2"])).toEqual(["c2"]);
    expect(await bridge.workspaceCopies([])).toEqual([]);
    expect(core.invoke.mock.calls.filter(([cmd]) => cmd === "workspace_copies")).toEqual([
      ["workspace_copies", { chatIds: ["c1", "c2"] }, undefined],
    ]);
  });

  it("한 번에 넘길 수 있는 수보다 많으면 나눠 묻고 답을 합친다", async () => {
    const ids = Array.from({ length: bridge.COPIES_PER_CALL * 2 + 1 }, (_, i) => `c${i}`);
    core.invoke.mockImplementation(async (cmd, args) =>
      cmd === "workspace_copies" ? (args as { chatIds: string[] }).chatIds.filter((id) => id.endsWith("0")) : undefined,
    );
    const found = await bridge.workspaceCopies(ids);
    const calls = core.invoke.mock.calls.filter(([cmd]) => cmd === "workspace_copies");
    expect(calls.map(([, args]) => (args as { chatIds: string[] }).chatIds.length)).toEqual([
      bridge.COPIES_PER_CALL,
      bridge.COPIES_PER_CALL,
      1,
    ]);
    expect(calls.flatMap(([, args]) => (args as { chatIds: string[] }).chatIds)).toEqual(ids);
    expect(found).toEqual(ids.filter((id) => id.endsWith("0")));
  });

  it("데모(브라우저)에서는 백엔드를 부르지 않고 저장해 둔 대화 기록으로 답한다", async () => {
    const body = (isolated: boolean) =>
      JSON.stringify({ conversations: { claude: { sessionId: "s1", turns: [], ...(isolated ? { isolated } : {}) } } });
    vi.stubGlobal("window", {});
    try {
      await bridge.saveChat("demo-isolated", body(true));
      await bridge.saveChat("demo-plain", body(false));
      expect(await bridge.workspaceCopies(["demo-isolated", "demo-plain", "demo-missing"])).toEqual(["demo-isolated"]);
    } finally {
      vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    }
    expect(sent()).toEqual([]);
  });

  it("창을 보고 있는지는 창 API 로 본다 — 초점이 없거나 최소화면 보고 있지 않다", async () => {
    const at = async (focused: boolean, minimized: boolean) => {
      appWindow.isFocused.mockResolvedValueOnce(focused);
      appWindow.isMinimized.mockResolvedValueOnce(minimized);
      return bridge.windowInBackground();
    };
    expect(await at(true, false)).toBe(false);
    expect(await at(false, false)).toBe(true);
    expect(await at(true, true)).toBe(true);
    expect(await at(false, true)).toBe(true);
  });

  it("첨부 사본 정리는 남길 경로를 넘겨 부른다", async () => {
    core.invoke.mockImplementation(async (cmd) => (cmd === "attachments_sweep" ? 3 : undefined));
    expect(await bridge.attachmentsSweep(["C:\\att\\a1\\x.png"])).toBe(3);
    expect(core.invoke.mock.calls.filter(([cmd]) => cmd === "attachments_sweep")).toEqual([
      ["attachments_sweep", { keep: ["C:\\att\\a1\\x.png"] }, undefined],
    ]);
  });

  it("붙여 넣은 이미지는 바이트 그대로 보내고 확장자는 머리글로", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    await bridge.savePastedImage(bytes, "png");
    const call = core.invoke.mock.calls.find(([cmd]) => cmd === "save_pasted_image");
    expect(call).toEqual(["save_pasted_image", bytes, { headers: { "x-ext": "png" } }]);
  });

  it("첨부 폴더는 한 번만 묻는다 — 실패는 기억하지 않는다", async () => {
    core.invoke.mockImplementation(async (cmd) => {
      if (cmd === "attachments_dir") throw new Error("not ready");
      return undefined;
    });
    await expect(bridge.attachmentsDir()).rejects.toThrow("not ready");
    core.invoke.mockImplementation(async (cmd) => (cmd === "attachments_dir" ? "C:\\att" : undefined));
    expect(await bridge.attachmentsDir()).toBe("C:\\att");
    expect(await bridge.attachmentsDir()).toBe("C:\\att");
    expect(sent().filter((c) => c === "attachments_dir")).toHaveLength(2);
  });

  it("드롭한 경로를 폴더와 파일로 나누고 없는 경로는 뺀다", async () => {
    core.invoke.mockImplementation(async (cmd) =>
      cmd === "classify_paths"
        ? [
            { path: "D:\\api", kind: "dir", folder: "D:\\api" },
            { path: "D:\\a.png", kind: "file", folder: "D:\\" },
            { path: "D:\\gone", kind: "missing", folder: null },
          ]
        : undefined,
    );
    expect(await bridge.classifyDropped(["D:\\api", "D:\\a.png", "D:\\gone"])).toEqual({
      dirs: ["D:\\api"],
      files: ["D:\\a.png"],
    });
  });

  it("OS 알림: 처음 한 번만 권한을 묻고, 거절하면 다시 묻지 않고 조용히 넘어간다", async () => {
    notification.isPermissionGranted.mockResolvedValue(false);
    notification.requestPermission.mockResolvedValueOnce("denied");
    expect(await bridge.osNotify("제목", "본문")).toBe(false);
    expect(await bridge.osNotify("제목", "본문")).toBe(false);
    expect(notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(notification.sendNotification).not.toHaveBeenCalled();
  });
});

describe("마크다운 내보내기", () => {
  it("저장 창은 백엔드가 띄운다 — 화면은 기본 이름과 본문만 넘긴다", async () => {
    core.invoke.mockImplementation(async (cmd) => (cmd === "export_markdown" ? "C:\\out\\대화.md" : undefined));
    expect(await bridge.exportMarkdown("대화", "# 본문")).toBe("C:\\out\\대화.md");
    const call = core.invoke.mock.calls.find(([cmd]) => cmd === "export_markdown");
    expect(call?.[1]).toEqual({ defaultName: "대화.md", body: "# 본문" });
  });
});
