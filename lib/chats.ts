/**
 * 저장되는 대화(채팅) — 프로젝트 하나에 여러 개.
 *
 * 목록(메타)은 설정과 함께 localStorage 에, 본문은 백엔드가 앱 데이터 폴더의 파일로 저장한다.
 * 이 모듈은 본문을 파일 형식으로 바꾸고(줄이기 포함) 다시 읽는 순수 함수만 둔다.
 */
import { t as tr } from "./i18n";
import { safeSlice } from "./text";
import type { Conversation, Round, Turn } from "./store";

export interface ChatMeta {
  id: string;
  projectId: string;
  /** 목록에 보이는 이름 — 처음엔 첫 질문, 이름을 바꾸면 그 값. */
  title: string;
  createdAt: number;
  /** 마지막으로 질문을 보낸 시각 — 목록 정렬 기준. */
  updatedAt: number;
  lastPrompt: string;
  /** 보낸 질문 수 (동시 질문 한 번 = 1). */
  asks: number;
}

/** 열려 있는(또는 메모리에 보관된) 대화 하나의 상태. */
export interface ChatSession {
  conversations: Record<string, Conversation>;
  rounds: Round[];
  roundSeq: number;
  focused: string | null;
}

export const emptySession = (): ChatSession => ({
  conversations: {},
  rounds: [],
  roundSeq: 0,
  focused: null,
});

const FORMAT = 1;
/** 에이전트별로 남기는 최근 턴 수. */
export const TURN_KEEP = 200;
const LOG_KEEP = 30;
const ACTIVITY_KEEP = 200;
const DETAIL_MAX = 4000;
const TITLE_MAX = 120;
const PROMPT_MAX = 300;

export const chatTitle = (prompt: string) => safeSlice(prompt.trim(), 0, TITLE_MAX);
export const clipPrompt = (prompt: string) => safeSlice(prompt.trim(), 0, PROMPT_MAX);

/** 파일에 쓸 턴 — 원본 출력은 끝난 턴이면 본문에 이미 합쳐져 있으므로 버리고, 로그는 끝부분만 남긴다. */
function slimTurn(t: Turn): Turn {
  return {
    ...t,
    raw: t.status === "running" || !t.text ? t.raw.slice(-LOG_KEEP) : [],
    stderr: t.stderr.slice(-LOG_KEEP),
    activities: t.activities
      .slice(-ACTIVITY_KEEP)
      .map((a) =>
        a.detail && a.detail.length > DETAIL_MAX ? { ...a, detail: `${safeSlice(a.detail, 0, DETAIL_MAX)}…` } : a,
      ),
  };
}

export function serializeChat(
  session: Pick<ChatSession, "conversations" | "rounds" | "roundSeq">,
  cwd: string | null,
): string {
  const conversations = Object.fromEntries(
    Object.entries(session.conversations)
      .filter(([, c]) => c.turns.length > 0 || c.sessionId)
      .map(([id, c]) => [
        id,
        {
          sessionId: c.sessionId,
          turns: c.turns.slice(-TURN_KEEP).map(slimTurn),
        },
      ]),
  );
  return JSON.stringify({
    format: FORMAT,
    savedAt: Date.now(),
    cwd,
    conversations,
    rounds: session.rounds,
    roundSeq: session.roundSeq,
  });
}

/** 파일에서 읽은 턴 — 저장 당시 응답 중이던 턴은 '중지됨'으로 닫는다. 빠진 필드는 기본값으로 채운다. */
function reviveTurn(raw: Partial<Turn>, savedAt: number | null): Turn | null {
  if (!raw || typeof raw.id !== "string" || typeof raw.agentId !== "string") return null;
  const t: Turn = {
    ...raw,
    id: raw.id,
    agentId: raw.agentId,
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    text: typeof raw.text === "string" ? raw.text : "",
    activities: Array.isArray(raw.activities) ? raw.activities : [],
    warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
    stderr: Array.isArray(raw.stderr) ? raw.stderr : [],
    raw: Array.isArray(raw.raw) ? raw.raw : [],
    status: raw.status ?? "done",
    startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
  };
  if (t.status !== "running") return t;
  return {
    ...t,
    status: "cancelled",
    text: (t.text || t.raw.join("\n")).replace(/\s+$/, ""),
    raw: [],
    endedAt: t.endedAt ?? savedAt ?? t.startedAt,
    warnings: [...t.warnings, tr("chats.closedNote")],
  };
}

/** 파일에서 읽은 라운드 — '좋은 답' 표시는 지금 있는 에이전트이고 그 질문을 받았을 때만 남긴다 (예전 파일에는 없다). */
function reviveRound(raw: Round, known: (agentId: string) => boolean): Round {
  if (!raw || typeof raw !== "object") return raw;
  const { best, ...rest } = raw;
  const ok = typeof best === "string" && known(best) && Array.isArray(raw.agentIds) && raw.agentIds.includes(best);
  return ok ? { ...rest, best } : rest;
}

/**
 * 파일 본문 → 대화 상태. 형식이 틀리면 예외.
 * - 지금 없는 에이전트(지운 커스텀 등)의 대화는 뺀다. 그 에이전트에 붙은 '좋은 답' 표시도 뺀다.
 * - 저장 당시 작업 폴더가 지금과 다르면 CLI 세션(폴더에 묶임)을 끊는다 → 다음 질문은 기록 첨부 방식.
 */
export function parseChat(
  body: string,
  opts: {
    known: (agentId: string) => boolean;
    root: string | null;
    samePath: (a: string, b: string) => boolean;
  },
): ChatSession {
  const data = JSON.parse(body) as {
    savedAt?: number;
    cwd?: string | null;
    conversations?: Record<string, { sessionId?: string | null; turns?: Partial<Turn>[] }>;
    rounds?: Round[];
    roundSeq?: number;
  };
  if (!data || typeof data !== "object" || !data.conversations || typeof data.conversations !== "object")
    throw new Error(tr("chats.badFile"));
  const savedAt = typeof data.savedAt === "number" ? data.savedAt : null;
  const moved = !!opts.root && typeof data.cwd === "string" && !opts.samePath(data.cwd, opts.root);
  const conversations: Record<string, Conversation> = {};
  for (const [id, c] of Object.entries(data.conversations)) {
    if (!opts.known(id) || !c || !Array.isArray(c.turns)) continue;
    const turns = c.turns.map((t) => reviveTurn(t, savedAt)).filter((t): t is Turn => t !== null);
    conversations[id] = {
      sessionId: moved ? null : (c.sessionId ?? null),
      turns,
    };
  }
  return {
    conversations,
    rounds: Array.isArray(data.rounds) ? data.rounds.map((r) => reviveRound(r, opts.known)) : [],
    roundSeq: typeof data.roundSeq === "number" ? data.roundSeq : 0,
    focused: null,
  };
}

/** 프로젝트의 대화 목록 — 최근에 질문한 순. */
export function projectChats(chats: ChatMeta[], projectId: string): ChatMeta[] {
  return chats.filter((c) => c.projectId === projectId).sort((a, b) => b.updatedAt - a.updatedAt);
}
