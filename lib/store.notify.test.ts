import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// 턴이 끝날 때 스토어가 완료 알림을 따지는지 — 창을 보고 있지 않다고 치고 OS 알림 보내기를 지켜본다.
type Emit = (e: unknown) => void;
const ctl = vi.hoisted(() => ({ emits: [] as Emit[] }));
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  runProcess: vi.fn(async (_req: unknown, onEvent: Emit) => {
    ctl.emits.push(onEvent);
  }),
  saveChat: vi.fn(async () => {}),
  cancelRun: vi.fn(async () => true),
  osNotify: vi.fn(async (_title: string, _body: string) => true),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { useApp } = await import("./store");
const st = () => useApp.getState();
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const installed = (id: string) => ({ id, installed: true, version: "1", path: id, error: null });
const finish = (i: number) => {
  ctl.emits[i]({ event: "stdout", data: { line: "답" } });
  ctl.emits[i]({ event: "exit", data: { code: 0, cancelled: false } });
};

beforeAll(() => vi.stubGlobal("document", { hidden: true, hasFocus: () => false, documentElement: {} }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.clearAllMocks();
  ctl.emits.length = 0;
  useApp.setState({
    platform: "windows",
    projects: [{ id: "p", name: "p", dirs: ["D:\\work"] }],
    activeProject: "p",
    cwd: "D:\\work",
    stash: {},
    chats: [],
    activeChat: null,
    chatLoading: false,
    conversations: {},
    rounds: [],
    roundSeq: 0,
    toasts: [],
    updating: false,
    attachments: [],
    selected: ["copilot", "goose"],
    statuses: { copilot: installed("copilot"), goose: installed("goose") },
    settings: { permission: "safe", agents: { copilot: { enabled: true }, goose: { enabled: true } }, custom: [] },
  });
});

describe("완료 알림 (스토어)", () => {
  it("동시 질문은 마지막 답이 올 때 대화 이름으로 한 번만 알린다", async () => {
    expect(st().broadcast("빌드가 왜 깨져?")).toBe(true);
    await settle();
    finish(0);
    await settle();
    expect(bridge.osNotify).not.toHaveBeenCalled();
    finish(1);
    await settle(); // 창을 보는지 묻고 나서 보낸다
    expect(bridge.osNotify).toHaveBeenCalledTimes(1);
    expect(bridge.osNotify.mock.calls[0][0]).toBe("빌드가 왜 깨져?");
    expect(bridge.osNotify.mock.calls[0][1]).toMatch(/^R1 · 답변 2개 도착 · \d+초$/);
  });

  it("설정에서 끄면 알리지 않는다", async () => {
    st().setNotify(false);
    expect(st().settings.notify).toBe(false);
    st().broadcast("질문");
    await settle();
    finish(0);
    finish(1);
    await settle(); // 창을 보는지 묻고 나서 보낸다
    expect(bridge.osNotify).not.toHaveBeenCalled();
    st().setNotify(true);
  });

  it("한 에이전트에게만 보낸 질문은 그 답이 오면 알린다", async () => {
    await st().ask("copilot", "이어서");
    finish(0);
    await settle(); // 창을 보는지 묻고 나서 보낸다
    expect(bridge.osNotify).toHaveBeenCalledTimes(1);
    expect(bridge.osNotify.mock.calls[0][1]).toMatch(/^Copilot CLI · 답변 도착 · /);
  });
});
