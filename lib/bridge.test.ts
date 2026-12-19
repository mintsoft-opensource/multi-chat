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

describe("마크다운 내보내기", () => {
  it("저장 창은 백엔드가 띄운다 — 화면은 기본 이름과 본문만 넘긴다", async () => {
    core.invoke.mockImplementation(async (cmd) => (cmd === "export_markdown" ? "C:\\out\\대화.md" : undefined));
    expect(await bridge.exportMarkdown("대화", "# 본문")).toBe("C:\\out\\대화.md");
    const call = core.invoke.mock.calls.find(([cmd]) => cmd === "export_markdown");
    expect(call?.[1]).toEqual({ defaultName: "대화.md", body: "# 본문" });
  });
});
