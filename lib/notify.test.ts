import { afterEach, describe, expect, it, vi } from "vitest";

// 창을 보는지 — 데스크톱 앱이면 창 API 결과(boolean), 데모면 null. 테스트가 정한다.
const win = vi.hoisted(() => ({ inBackground: vi.fn(async (): Promise<boolean | null> => null) }));
vi.mock("./bridge", async (orig) => ({
  ...(await orig<typeof import("./bridge")>()),
  windowInBackground: win.inBackground,
}));

import { setLocale } from "./i18n";
import {
  HANDLED_KEEP,
  appInBackground,
  completionNotice,
  durationText,
  notifyTurnEnd,
  type NotifyDeps,
} from "./notify";
import type { Conversation, Round, Turn } from "./store";

const turn = (agentId: string, over: Partial<Turn> = {}): Turn => ({
  id: `${agentId}-t`,
  agentId,
  roundId: "r1",
  roundSeq: 3,
  prompt: "q",
  text: "답",
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "done",
  startedAt: 1_000,
  endedAt: 43_000,
  ...over,
});
const round = (over: Partial<Round> = {}): Round => ({
  id: "r1",
  seq: 3,
  prompt: "q",
  agentIds: ["claude", "codex", "gemini"],
  startedAt: 1_000,
  ...over,
});
const conv = (...turns: Turn[]): Conversation => ({ sessionId: null, turns });
const NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI" };
const name = (id: string) => NAMES[id] ?? id;

describe("알릴 거리 — 라운드가 모두 끝났을 때만", () => {
  it("아직 답하는 에이전트가 있으면 알리지 않는다", () => {
    const session = {
      rounds: [round()],
      conversations: {
        claude: conv(turn("claude")),
        codex: conv(turn("codex", { status: "running", endedAt: undefined })),
        gemini: conv(turn("gemini")),
      },
    };
    expect(completionNotice(session, session.conversations.claude.turns[0], name)).toBeNull();
  });

  it("모두 끝나면 라운드 번호 · 받은 답 수 (오류·중지) · 걸린 시간을 한 줄로", () => {
    const session = {
      rounds: [round()],
      conversations: {
        claude: conv(turn("claude", { endedAt: 20_000 })),
        codex: conv(turn("codex", { status: "error", endedAt: 43_000 })),
        gemini: conv(turn("gemini", { endedAt: 30_000 })),
      },
    };
    expect(completionNotice(session, session.conversations.codex.turns[0], name)).toEqual({
      key: "r1",
      body: "R3 · 답변 2개 도착 (오류 1) · 42초",
    });
    session.conversations.gemini = conv(turn("gemini", { status: "cancelled" }));
    expect(completionNotice(session, session.conversations.codex.turns[0], name)?.body).toBe(
      "R3 · 답변 1개 도착 (오류 1 · 중지 1) · 42초",
    );
  });

  it("다시 시도한 에이전트는 마지막 시도로 따진다", () => {
    const retry = turn("codex", { id: "codex-2", status: "running", endedAt: undefined });
    const session = {
      rounds: [round({ agentIds: ["claude", "codex"] })],
      conversations: { claude: conv(turn("claude")), codex: conv(turn("codex", { status: "error" }), retry) },
    };
    expect(completionNotice(session, session.conversations.claude.turns[0], name)).toBeNull();
  });

  it("모두 중지했으면 (사용자가 멈춘 것) 알리지 않는다", () => {
    const session = {
      rounds: [round({ agentIds: ["claude"] })],
      conversations: { claude: conv(turn("claude", { status: "cancelled" })) },
    };
    expect(completionNotice(session, session.conversations.claude.turns[0], name)).toBeNull();
  });

  it("라운드 밖 턴(이어 묻기·합쳐 정리하기)은 그 턴만으로 — 에이전트 이름과 결과", () => {
    const solo = turn("codex", { id: "solo", roundId: undefined, roundSeq: undefined, startedAt: 0, endedAt: 125_000 });
    const session = { rounds: [], conversations: { codex: conv(solo) } };
    expect(completionNotice(session, solo, name)).toEqual({ key: "solo", body: "Codex · 답변 도착 · 2분 5초" });
    expect(completionNotice(session, { ...solo, status: "error" }, name)?.body).toBe("Codex · 오류로 끝남 · 2분 5초");
    expect(completionNotice(session, { ...solo, status: "cancelled" }, name)).toBeNull();
  });

  it("영어 화면에서는 영어로", () => {
    setLocale("en");
    expect(durationText(42_400)).toBe("42s");
    expect(durationText(61_000)).toBe("1m 1s");
    const session = { rounds: [round({ agentIds: ["claude"] })], conversations: { claude: conv(turn("claude")) } };
    expect(completionNotice(session, session.conversations.claude.turns[0], name)?.body).toBe("R3 · 1 answer in · 42s");
  });
});

describe("알림 보내기", () => {
  const deps = (background: boolean): NotifyDeps & { send: ReturnType<typeof vi.fn> } => ({
    inBackground: () => background,
    send: vi.fn(async () => true),
  });
  const input = (roundId: string, over: Partial<Parameters<typeof notifyTurnEnd>[0]> = {}) => {
    const t = turn("claude", { roundId });
    return {
      enabled: true,
      title: "버그 찾기",
      session: { rounds: [round({ id: roundId, agentIds: ["claude"] })], conversations: { claude: conv(t) } },
      turn: t,
      agentName: name,
      ...over,
    };
  };

  it("창을 보고 있지 않으면 대화 이름을 제목으로 한 번 보낸다 — 같은 라운드는 다시 보내지 않는다", async () => {
    const d = deps(true);
    expect(await notifyTurnEnd(input("a"), d)).toBe(true);
    expect(d.send).toHaveBeenCalledWith("버그 찾기", "R3 · 답변 1개 도착 · 42초");
    expect(await notifyTurnEnd(input("a"), d)).toBe(false);
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it("창을 보고 있으면 보내지 않고, 그 라운드는 처리한 것으로 친다", async () => {
    expect(await notifyTurnEnd(input("b"), deps(false))).toBe(false);
    const later = deps(true);
    expect(await notifyTurnEnd(input("b"), later)).toBe(false);
    expect(later.send).not.toHaveBeenCalled();
  });

  it("설정에서 끄면 보내지 않는다 · 제목이 없으면 앱 이름", async () => {
    const d = deps(true);
    expect(await notifyTurnEnd(input("c", { enabled: false }), d)).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
    expect(await notifyTurnEnd(input("c", { title: undefined }), d)).toBe(true);
    expect(d.send).toHaveBeenCalledWith("Multi Chat", expect.any(String));
  });

  it("보내기가 실패해도 예외를 밖으로 내지 않는다", async () => {
    const d = deps(true);
    d.send.mockRejectedValueOnce(new Error("denied"));
    expect(await notifyTurnEnd(input("d"), d)).toBe(true);
    await Promise.resolve();
  });

  it("창을 보는지 묻다가 실패하면 보내지 않는다 (예외도 내지 않는다)", async () => {
    const d = { ...deps(true), inBackground: async () => Promise.reject(new Error("x")) };
    expect(await notifyTurnEnd(input("e"), d)).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
  });

  it(`처리한 완료는 최근 ${HANDLED_KEEP}개만 기억한다 — 넘치면 가장 오래된 것부터 잊는다`, async () => {
    const d = deps(true);
    for (let i = 0; i <= HANDLED_KEEP; i++) expect(await notifyTurnEnd(input(`cap-${i}`), d)).toBe(true);
    // 가장 최근 것과 두 번째로 오래된 것은 아직 기억한다
    expect(await notifyTurnEnd(input(`cap-${HANDLED_KEEP}`), d)).toBe(false);
    expect(await notifyTurnEnd(input("cap-1"), d)).toBe(false);
    // 가장 오래된 것은 잊었다 — 다시 처리한다
    expect(await notifyTurnEnd(input("cap-0"), d)).toBe(true);
    expect(d.send).toHaveBeenCalledTimes(HANDLED_KEEP + 2);
  });
});

describe("창을 보고 있는지", () => {
  /** 페이지가 알리는 상태 — WebView2 는 창을 내려도 이렇게 "보는 중"으로 알린다. */
  const page = (focused: boolean) =>
    vi.stubGlobal("document", { hidden: !focused, hasFocus: () => focused, documentElement: {} });
  afterEach(() => {
    vi.unstubAllGlobals();
    win.inBackground.mockReset().mockResolvedValue(null);
  });

  it("데스크톱 앱: 창 API 가 초점 없음·최소화라고 하면, 페이지가 보는 중이라고 해도 보고 있지 않다", async () => {
    page(true);
    win.inBackground.mockResolvedValue(true);
    expect(await appInBackground()).toBe(true);
  });

  it("데스크톱 앱: 창 API 가 보는 중이라고 하면, 페이지가 뭐라 하든 보고 있다", async () => {
    page(false);
    win.inBackground.mockResolvedValue(false);
    expect(await appInBackground()).toBe(false);
  });

  it("창 API 를 못 부르면 페이지 상태로 판단한다", async () => {
    win.inBackground.mockRejectedValue(new Error("not allowed"));
    page(false);
    expect(await appInBackground()).toBe(true);
    page(true);
    expect(await appInBackground()).toBe(false);
  });

  it("데모(브라우저)는 페이지 상태로 판단한다", async () => {
    page(false);
    expect(await appInBackground()).toBe(true);
    page(true);
    expect(await appInBackground()).toBe(false);
  });

  it("기본 판단(창 API)으로 알림까지: 창을 내렸으면 페이지가 보는 중이라고 해도 보낸다", async () => {
    page(true);
    win.inBackground.mockResolvedValue(true);
    const send = vi.fn(async () => true);
    const t = turn("claude", { roundId: "w1" });
    const session = { rounds: [round({ id: "w1", agentIds: ["claude"] })], conversations: { claude: conv(t) } };
    const input = { enabled: true, title: "t", session, turn: t, agentName: (id: string) => id };
    expect(await notifyTurnEnd(input, { inBackground: appInBackground, send })).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
