import type { ChatSession } from "@/lib/chats";
import type { Conversation } from "@/lib/store";

/**
 * 대화에 에이전트 작업 폴더(git worktree)를 쓴 흔적이 있는지 — 대화를 지우면 그 폴더와 아직 적용하지 않은 변경도
 * 함께 지워지므로, 지우기 확인이 그 사실을 덧붙일지 정할 때 쓴다.
 * 작업 폴더 분리로 실행한 답변(turn.workspace)이 하나라도 있거나, 세션을 분리해서 만든 적이 있으면(isolated) 그렇다.
 * 저장할 때 오래된 턴은 잘려 나가므로 isolated 도 함께 본다.
 */
export function sessionHasWorktree(conversations: Record<string, Conversation> | undefined): boolean {
  return Object.values(conversations ?? {}).some((c) => !!c && (c.isolated === true || c.turns.some((t) => !!t.workspace)));
}

/** 지우려는 것: 대화 하나, 또는 프로젝트(에 딸린 대화 전부). */
export type DeleteTarget = { chatId: string } | { projectId: string };

/** 판단에 쓰는 스토어 조각. */
export interface WorktreeScope {
  chats: { id: string; projectId: string }[];
  activeChat: string | null;
  chatLoading: boolean;
  conversations: Record<string, Conversation>;
  stash: Record<string, Pick<ChatSession, "conversations">>;
}

export const targetChatIds = (s: Pick<WorktreeScope, "chats">, target: DeleteTarget): string[] =>
  "chatId" in target ? [target.chatId] : s.chats.filter((c) => c.projectId === target.projectId).map((c) => c.id);

/** 메모리에 올라와 있는 대화의 내용. 열려 있지 않거나 아직 읽는 중이면 없다. */
function loaded(s: WorktreeScope, chatId: string): Record<string, Conversation> | undefined {
  if (chatId === s.activeChat) return s.chatLoading ? undefined : s.conversations;
  return s.stash[chatId]?.conversations;
}

/**
 * 디스크에 묻기 전에 메모리만 보고 아는 것.
 * - "found": 올라와 있는 대화에 작업 폴더로 실행한 흔적이 있다 — 물을 것도 없이 안다.
 * - "ask": 흔적이 안 보인다. 열려 있지 않은 대화일 수도, 칸을 비워 기록만 사라진 대화일 수도 있어 디스크에 물어야 안다.
 * - "none": 지울 대화가 없다.
 */
export type WorktreeHint = "found" | "ask" | "none";

export function worktreeHint(s: WorktreeScope, target: DeleteTarget): WorktreeHint {
  const ids = targetChatIds(s, target);
  if (ids.some((id) => sessionHasWorktree(loaded(s, id)))) return "found";
  return ids.length ? "ask" : "none";
}

/**
 * 디스크에 물어 받은 답. key 는 무엇을 두고 물었는지 — 다른 대상의 답을 잘못 쓰지 않게 한다.
 * copies: 있다 / 없다 / 모른다(묻지 못했거나 시간 안에 답이 없었다).
 */
export interface WorktreeAnswer {
  key: string;
  copies: "yes" | "no" | "unknown";
}

/** 지우기 확인이 내보일 상태. */
export interface LossState {
  /** 에이전트 작업 폴더도 함께 지워진다. */
  found: boolean;
  /** 있는지 확인하지 못했다 — 있을 수 있다고 알리고, 맡아 둔 지우기는 그대로 하지 않는다. */
  unsure: boolean;
  /** 디스크의 답을 기다리는 중. */
  checking: boolean;
}

/** 확인이 닫혀 있으면("off") 아무것도 아니다. */
export function lossState(hint: WorktreeHint | "off", key: string, answer: WorktreeAnswer | null): LossState {
  if (hint === "found") return { found: true, unsure: false, checking: false };
  if (hint !== "ask") return { found: false, unsure: false, checking: false };
  const mine = answer?.key === key ? answer : null;
  return { found: mine?.copies === "yes", unsure: mine?.copies === "unknown", checking: !mine };
}

/**
 * 디스크에 한 번 묻는다. limitMs 안에 답이 없거나 묻지 못하면 "unknown" 으로 알린다 — 그 뒤에 늦게 온 답은
 * 다시 알려 덮어쓴다. 돌려주는 함수를 부르면 그만 듣는다.
 */
export function askCopies(
  key: string,
  ask: () => Promise<string[]>,
  onAnswer: (answer: WorktreeAnswer) => void,
  limitMs: number,
): () => void {
  let alive = true;
  let answered = false;
  const timer = setTimeout(() => {
    if (alive && !answered) onAnswer({ key, copies: "unknown" });
  }, limitMs);
  const settle = (copies: WorktreeAnswer["copies"]) => {
    if (!alive) return;
    answered = true;
    clearTimeout(timer);
    onAnswer({ key, copies });
  };
  ask().then(
    (ids) => settle(ids.length ? "yes" : "no"),
    () => settle("unknown"),
  );
  return () => {
    alive = false;
    clearTimeout(timer);
  };
}

/**
 * 답을 기다리는 동안 누른 "지우기"를 어떻게 할지.
 * - "wait": 아직 답을 기다린다.
 * - "run": 함께 지워지는 것이 없다고 확인됐다 — 이어서 지운다.
 * - "drop": 있거나, 있는지 모르거나, 확인이 닫혔다 — 안내를 보인 채 한 번 더 누르게 한다 (모르고 지우는 일이 없게).
 */
export function heldStep(hint: WorktreeHint | "off", state: LossState): "wait" | "run" | "drop" {
  if (state.checking) return "wait";
  return hint !== "off" && !state.found && !state.unsure ? "run" : "drop";
}
