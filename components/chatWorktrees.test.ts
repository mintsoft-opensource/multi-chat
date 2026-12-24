import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Turn } from "@/lib/store";
import {
  askCopies,
  heldStep,
  lossState,
  sessionHasWorktree,
  targetChatIds,
  worktreeHint,
  type LossState,
  type WorktreeAnswer,
  type WorktreeScope,
} from "./chatWorktrees";

const turn = (over: Partial<Turn> = {}): Turn => ({
  id: "t1",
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
  ...over,
});
const workspace = { source: "D:\\work", root: "D:\\wt\\claude", base: "base1", head: "head1", files: [] };
const conv = (over: Partial<Conversation> = {}): Conversation => ({ sessionId: "s1", turns: [turn()], ...over });
/** 작업 폴더 분리 없이 주고받은 대화. */
const plain = (): Record<string, Conversation> => ({ claude: conv() });
/** 한 칸이 에이전트 작업 폴더에서 실행한 대화. */
const isolated = (): Record<string, Conversation> => ({
  claude: conv(),
  codex: conv({ turns: [turn(), turn({ id: "t2", workspace })] }),
});
/** 프로젝트 p1 에 대화 a·b, p2 에 대화 c. 아무 대화도 열려 있지 않다. */
const scope = (over: Partial<WorktreeScope> = {}): WorktreeScope => ({
  chats: [
    { id: "a", projectId: "p1" },
    { id: "b", projectId: "p1" },
    { id: "c", projectId: "p2" },
  ],
  activeChat: null,
  chatLoading: false,
  conversations: {},
  stash: {},
  ...over,
});

describe("대화가 에이전트 작업 폴더를 썼는지 — 지우기 확인에 한 줄을 덧붙일지", () => {
  it("메모리의 대화: 분리해서 실행한 답변이 있거나 세션을 분리해서 만들었으면 그렇다", () => {
    expect(sessionHasWorktree(undefined)).toBe(false);
    expect(sessionHasWorktree({})).toBe(false);
    expect(sessionHasWorktree(plain())).toBe(false);
    expect(sessionHasWorktree(isolated())).toBe(true);
    // 오래된 턴이 잘려 나갔거나 칸에 답변이 없어도, 세션을 분리해서 만들었으면 작업 폴더가 있다
    expect(sessionHasWorktree({ claude: conv({ turns: [], isolated: true }) })).toBe(true);
  });

  it("지우려는 대화: 대화 하나면 그것, 프로젝트면 거기 딸린 대화 전부", () => {
    expect(targetChatIds(scope(), { chatId: "b" })).toEqual(["b"]);
    expect(targetChatIds(scope(), { projectId: "p1" })).toEqual(["a", "b"]);
    expect(targetChatIds(scope(), { projectId: "empty" })).toEqual([]);
  });

  it("메모리에 올라와 있는 대화에 흔적이 있으면 물을 것 없이 안다", () => {
    const open = scope({ activeChat: "a", conversations: isolated() });
    expect(worktreeHint(open, { chatId: "a" })).toBe("found");
    expect(worktreeHint(open, { projectId: "p1" })).toBe("found");
    // 응답 중이라 메모리에 남겨 둔 다른 대화도 마찬가지
    const kept = scope({ activeChat: "c", conversations: plain(), stash: { b: { conversations: isolated() } } });
    expect(worktreeHint(kept, { chatId: "b" })).toBe("found");
    expect(worktreeHint(kept, { projectId: "p1" })).toBe("found");
  });

  it("흔적이 안 보이면 디스크에 묻는다 — 열려 있지 않은 대화도, 칸을 비워 기록만 사라진 대화도", () => {
    expect(worktreeHint(scope(), { chatId: "a" })).toBe("ask");
    expect(worktreeHint(scope(), { projectId: "p1" })).toBe("ask");
    // 열려 있어도 기록에 흔적이 없으면 사본이 남아 있을 수 있다 (칸을 비우면 기록만 사라진다)
    expect(worktreeHint(scope({ activeChat: "a", conversations: plain() }), { chatId: "a" })).toBe("ask");
    expect(worktreeHint(scope({ activeChat: "a", conversations: {} }), { chatId: "a" })).toBe("ask");
    // 다른 프로젝트 대화의 흔적은 치지 않는다
    expect(worktreeHint(scope({ activeChat: "c", conversations: isolated() }), { projectId: "p1" })).toBe("ask");
    // 아직 읽는 중인 대화는 화면에 남아 있는 내용으로 판단하지 않는다
    expect(worktreeHint(scope({ activeChat: "a", chatLoading: true, conversations: isolated() }), { chatId: "a" })).toBe(
      "ask",
    );
  });

  it("지울 대화가 없는 프로젝트는 물을 것도 없다", () => {
    expect(worktreeHint(scope(), { projectId: "empty" })).toBe("none");
  });
});

describe("지우기 확인이 내보일 상태", () => {
  const yes = { key: "chat:a", copies: "yes" } as const;
  const none = { found: false, unsure: false, checking: false };

  it("확인이 닫혀 있거나 지울 대화가 없으면 덧붙이지도 기다리지도 않는다", () => {
    for (const hint of ["off", "none"] as const) {
      expect(lossState(hint, "chat:a", null)).toEqual(none);
      expect(lossState(hint, "chat:a", yes)).toEqual(none);
    }
  });

  it("메모리로 알면 디스크의 답을 기다리지 않는다", () => {
    expect(lossState("found", "chat:a", null)).toEqual({ ...none, found: true });
    expect(lossState("found", "chat:a", { key: "chat:a", copies: "no" })).toEqual({ ...none, found: true });
  });

  it("디스크에 묻는 동안은 확인 중이고, 답이 오면 그 답을 따른다", () => {
    expect(lossState("ask", "chat:a", null)).toEqual({ ...none, checking: true });
    expect(lossState("ask", "chat:a", yes)).toEqual({ ...none, found: true });
    expect(lossState("ask", "chat:a", { key: "chat:a", copies: "no" })).toEqual(none);
    // 묻지 못했거나 답이 늦으면 있는지 모른다고 알린다
    expect(lossState("ask", "chat:a", { key: "chat:a", copies: "unknown" })).toEqual({ ...none, unsure: true });
  });

  it("다른 대상을 두고 받은 답은 쓰지 않는다 — 아직 확인 중이다", () => {
    expect(lossState("ask", "chat:b", yes)).toEqual({ ...none, checking: true });
    expect(lossState("ask", "project:a", yes)).toEqual({ ...none, checking: true });
  });
});

describe("디스크에 묻기 — 시간 안에 답이 없으면 모른다고 본다", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** 직접 풀어 주는 질문. */
  const pending = () => {
    let resolve!: (ids: string[]) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<string[]>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    return { ask: () => promise, resolve, reject };
  };

  it("시간 안에 온 답을 그대로 알리고, 그 뒤 시간이 지나도 더 알리지 않는다", async () => {
    const q = pending();
    const seen: WorktreeAnswer[] = [];
    askCopies("chat:a", q.ask, (a) => seen.push(a), 1500);
    q.resolve(["a"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(seen).toEqual([{ key: "chat:a", copies: "yes" }]);

    const empty = pending();
    const seen2: WorktreeAnswer[] = [];
    askCopies("chat:b", empty.ask, (a) => seen2.push(a), 1500);
    empty.resolve([]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(seen2).toEqual([{ key: "chat:b", copies: "no" }]);
  });

  it("시간을 넘기면 모른다고 알리고, 늦게 온 답으로 다시 알린다", async () => {
    const q = pending();
    const seen: WorktreeAnswer[] = [];
    askCopies("chat:a", q.ask, (a) => seen.push(a), 1500);
    await vi.advanceTimersByTimeAsync(1499);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual([{ key: "chat:a", copies: "unknown" }]);
    q.resolve(["a"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([
      { key: "chat:a", copies: "unknown" },
      { key: "chat:a", copies: "yes" },
    ]);
  });

  it("묻지 못하면(오류 — 한 번에 물을 수 있는 수를 넘긴 경우 등) 모른다고 알린다", async () => {
    const q = pending();
    const seen: WorktreeAnswer[] = [];
    askCopies("project:p1", q.ask, (a) => seen.push(a), 1500);
    q.reject(new Error("too many"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(seen).toEqual([{ key: "project:p1", copies: "unknown" }]);
  });

  it("그만 들으면 답도, 시간 초과도 알리지 않는다", async () => {
    const q = pending();
    const seen: WorktreeAnswer[] = [];
    const stop = askCopies("chat:a", q.ask, (a) => seen.push(a), 1500);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    q.resolve(["a"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([]);
  });
});

describe("답을 기다리는 동안 누른 지우기", () => {
  const state = (over: Partial<LossState> = {}): LossState => ({ found: false, unsure: false, checking: false, ...over });

  it("답을 기다리는 동안은 맡아 둔다", () => {
    expect(heldStep("ask", state({ checking: true }))).toBe("wait");
  });

  it("함께 지워지는 것이 없다고 확인되면 이어서 지운다", () => {
    expect(heldStep("ask", state())).toBe("run");
  });

  it("있거나, 있는지 모르거나(시간 초과·오류), 확인을 닫았으면 지우지 않고 한 번 더 누르게 한다", () => {
    expect(heldStep("ask", state({ found: true }))).toBe("drop");
    expect(heldStep("found", state({ found: true }))).toBe("drop");
    expect(heldStep("ask", state({ unsure: true }))).toBe("drop");
    expect(heldStep("off", state())).toBe("drop");
  });
});
