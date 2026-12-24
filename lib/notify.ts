/**
 * 완료 알림 — 앱 창을 보고 있지 않을 때, 동시 질문(라운드)의 답이 모두 오거나 한 에이전트에게만 보낸 질문
 * (이어 묻기·합쳐 정리하기)의 답이 오면 OS 알림을 한 번 띄운다.
 *
 * 무엇을 알릴지(completionNotice)는 대화 상태만 보는 순수 함수다. 스토어는 턴이 끝날 때 notifyTurnEnd 만 부른다.
 */
import { osNotify, windowInBackground } from "./bridge";
import type { ChatSession } from "./chats";
import { t as tr, tn } from "./i18n";
import { roundTurn } from "./race";
import type { Turn } from "./store";

export interface CompletionNotice {
  /** 한 번만 알리려고 기억하는 열쇠 — 라운드 id, 라운드 밖 턴이면 턴 id. */
  key: string;
  body: string;
}

/** 걸린 시간 — "42초", "2분 5초". */
export function durationText(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return tr("notify.seconds", { s: total });
  return tr("notify.minutes", { m: Math.floor(total / 60), s: total % 60 });
}

const span = (turns: Turn[]) =>
  Math.max(...turns.map((t) => t.endedAt ?? t.startedAt)) - Math.min(...turns.map((t) => t.startedAt));

/**
 * 방금 끝난 턴 하나를 보고 알릴 거리를 만든다. 아직 알릴 때가 아니면 null.
 * - 라운드의 턴: 그 라운드에 보낸 에이전트의 턴(다시 시도했으면 마지막 시도)이 모두 끝났을 때만.
 *   예: "R3 · 답변 3개 도착 (오류 1) · 42초"
 * - 라운드 밖 턴: 그 턴만으로. 예: "Codex · 답변 도착 · 12초"
 * - 모두 중지로 끝났으면 (사용자가 멈춘 것) 알리지 않는다.
 */
export function completionNotice(
  session: Pick<ChatSession, "conversations" | "rounds">,
  turn: Turn,
  agentName: (agentId: string) => string,
): CompletionNotice | null {
  if (turn.status === "running") return null;
  if (!turn.roundId) {
    if (turn.status === "cancelled") return null;
    const what = tr(turn.status === "done" ? "notify.soloDone" : "notify.soloError");
    return { key: turn.id, body: `${agentName(turn.agentId)} · ${what} · ${durationText(span([turn]))}` };
  }
  const roundId = turn.roundId;
  const round = session.rounds.find((r) => r.id === roundId);
  const ids = round?.agentIds ?? Object.keys(session.conversations);
  const turns = ids.map((id) => roundTurn(session.conversations[id], roundId)).filter((t): t is Turn => !!t);
  if (!turns.length || turns.some((t) => t.status === "running")) return null;
  const done = turns.filter((t) => t.status === "done").length;
  const errors = turns.filter((t) => t.status === "error").length;
  const stopped = turns.filter((t) => t.status === "cancelled").length;
  if (!done && !errors) return null;
  const extra = [errors ? tr("notify.errors", { n: errors }) : "", stopped ? tr("notify.stopped", { n: stopped }) : ""]
    .filter(Boolean)
    .join(" · ");
  const seq = round?.seq ?? turn.roundSeq;
  const parts = [
    ...(seq ? [`R${seq}`] : []),
    `${done ? tn("notify.answers", done) : tr("notify.noAnswer")}${extra ? ` (${extra})` : ""}`,
    durationText(round ? Math.max(...turns.map((t) => t.endedAt ?? t.startedAt)) - round.startedAt : span(turns)),
  ];
  return { key: roundId, body: parts.join(" · ") };
}

/** 페이지 기준으로 보고 있지 않은지 — 다른 창에 가려졌거나(초점 없음) 숨김. 브라우저(데모)에서 쓴다. */
function pageInBackground(): boolean {
  if (typeof document === "undefined") return false;
  return document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus());
}

/**
 * 앱 창을 보고 있지 않은지 — 데스크톱 앱이면 창 API(초점 없음·최소화)로 본다. WebView2 는 창을 내려도 document 를
 * "보는 중"으로 알리기 때문이다. 브라우저(데모)이거나 창 API 를 못 부르면 document 로 판단한다.
 */
export async function appInBackground(): Promise<boolean> {
  try {
    const away = await windowInBackground();
    if (away !== null) return away;
  } catch {
    // 창 API 를 못 쓰면 document 로 본다
  }
  return pageInBackground();
}

export interface NotifyDeps {
  inBackground: () => boolean | Promise<boolean>;
  send: (title: string, body: string) => Promise<unknown> | void;
}

const DEFAULT_DEPS: NotifyDeps = { inBackground: appInBackground, send: osNotify };

/**
 * 이미 처리한 완료 (라운드 id·턴 id) — 한 라운드에 알림은 한 번. 앱을 오래 켜 두어도 끝없이 늘지 않게 최근
 * HANDLED_KEEP 개만 기억한다 (넣은 순서대로 오래된 것부터 잊는다 — 그만큼 지난 라운드를 다시 시도할 일은 드물다).
 */
export const HANDLED_KEEP = 200;
const handled = new Set<string>();
const remember = (key: string) => {
  handled.add(key);
  for (const old of handled) {
    if (handled.size <= HANDLED_KEEP) break;
    handled.delete(old);
  }
};

/**
 * 턴이 끝날 때(스토어가) 부른다. 알림을 보냈으면 true.
 * 완료는 한 번만 처리한다 — 창을 보고 있을 때 끝난 라운드는 알리지 않고, 나중에 그 라운드의 답 하나를
 * 다시 시도해 끝나도 다시 알리지 않는다 (창을 보는지 묻는 동안 다시 불려도 한 번). 권한이 없으면 보내는 쪽
 * (osNotify)이 조용히 넘어간다.
 */
export async function notifyTurnEnd(
  input: {
    /** 설정의 완료 알림 (꺼져 있으면 아무것도 하지 않는다). */
    enabled: boolean;
    /** 알림 제목 — 대화 이름. 없으면 앱 이름. */
    title: string | undefined;
    session: Pick<ChatSession, "conversations" | "rounds">;
    turn: Turn;
    agentName: (agentId: string) => string;
  },
  deps: NotifyDeps = DEFAULT_DEPS,
): Promise<boolean> {
  if (!input.enabled) return false;
  const notice = completionNotice(input.session, input.turn, input.agentName);
  if (!notice || handled.has(notice.key)) return false;
  remember(notice.key);
  const away = await Promise.resolve()
    .then(deps.inBackground)
    .catch(() => false);
  if (!away) return false;
  void Promise.resolve(deps.send(input.title?.trim() || tr("notify.appName"), notice.body)).catch(() => {});
  return true;
}
