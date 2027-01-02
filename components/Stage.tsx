"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowUpLeft,
  Check,
  ChevronDown,
  Combine,
  Download,
  GitCompareArrows,
  LoaderCircle,
  RefreshCw,
  Star,
  Table2,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { PRESETS, type AgentDef } from "@/lib/agents";
import { rich, tn, useT, type MessageKey } from "@/lib/i18n";
import { MIN_ROW, gridColumns } from "@/lib/layout";
import { samePath } from "@/lib/projects";
import { finishedIds, laneGeometry, roundTurn, type Race } from "@/lib/race";
import { convOf, isBusy, reviewCandidates, roundTesting, testTargets, turnTests, useAgent, useAgents, useApp } from "@/lib/store";
import { fmtSec } from "@/lib/useNow";
import { AgentPanel } from "./AgentPanel";
import { SentAttachments } from "./Attachments";
import { BROADCAST_INPUT_ID } from "./Composer";
import { openProjectMenu } from "./ProjectMenu";
import { oneLine } from "./projectFormat";
import { ReviewIcon, RoundTag, roundTitle, stripButton, stripOff, stripOn } from "./Round";
import { RoundTests } from "./RoundTests";
import { SavePromptButton } from "./SavedPrompts";
import { AgentTip, Button, floatClass, rovingKeyDown } from "./ui";
import { canCompareChanges, changeState, openChanges } from "./WorkspaceChanges";

export type StageMode = "setup" | "welcome" | "panes";

/** setup = 설치된 CLI 없음, welcome = 아직 답이 없음(전송창이 가운데), panes = 답변 칸. */
export function useStageMode(visible: AgentDef[]): StageMode {
  const statuses = useApp((s) => s.statuses);
  const conversations = useApp((s) => s.conversations);
  const focused = useApp((s) => s.focused);
  const list = Object.values(statuses);
  if (list.length > 0 && !list.some((s) => s.installed)) return "setup";
  if (!visible.length) return "welcome";
  if (focused && visible.some((a) => a.id === focused)) return "panes";
  return visible.every((a) => !conversations[a.id]?.turns.length) ? "welcome" : "panes";
}

const STARTERS: MessageKey[] = ["stage.starter1", "stage.starter2", "stage.starter3", "stage.starter4"];

/**
 * 시작 화면의 마크 — 앱 아이콘과 같은 그림이되, 막대 끝의 색 조각이 지금 고른 에이전트들이다.
 * 전송창에서 에이전트를 켜고 끄면 막대가 늘고 준다. 창이 낮으면(최소 높이 640) 숨겨서 추천 질문까지 한 화면에 담는다.
 */
function LineupMark({ agents }: { agents: AgentDef[] }) {
  const lengths = [1, 0.64, 0.82, 0.72, 0.92, 0.56];
  const bars = agents.length ? agents.map((a) => a.color) : [null, null, null];
  const n = bars.length;
  const gap = n <= 3 ? 5 : n <= 6 ? 3 : 2;
  const height = Math.min(6, Math.max(2, (30 - gap * (n - 1)) / n));
  return (
    <div
      aria-hidden
      className="mb-6 flex size-14 flex-col justify-center rounded-[13px] bg-raised pr-[10px] pl-[11px] shadow-[inset_0_0_0_1px_var(--color-line-2)] [@media(max-height:719px)]:hidden"
      style={{ gap }}
    >
      {bars.map((color, i) => (
        <span
          key={i}
          className="flex transition-[width] duration-200"
          style={{ height, width: `${lengths[i % lengths.length] * 100}%` }}
        >
          <span className={clsx("min-w-0 flex-1", color ? "bg-fg" : "bg-fg-4")} />
          {color && <span className="w-2 shrink-0" style={{ background: color }} />}
        </span>
      ))}
    </div>
  );
}

/**
 * 첫 질문 전. 전송창이 화면의 주인공으로 가운데에 놓이고(받을 에이전트도 그 안에서 고른다),
 * 답이 오기 시작하면 같은 전송창이 아래 받침으로 내려간다.
 */
export function Welcome({ agents, composer }: { agents: AgentDef[]; composer: ReactNode }) {
  const t = useT();
  const project = useApp((s) => s.projects.find((p) => p.id === s.activeProject));
  const setDraft = useApp((s) => s.setDraft);
  const extra = (project?.dirs.length ?? 1) - 1;
  // 첫 실행에서 폴더를 고르지 않으면 홈 폴더가 프로젝트가 된다 — 여러 CLI 가 홈 전체를 훑기 전에 폴더를 고르게 한다.
  const atHome = useApp((s) => !!project && !!s.home && samePath(project.dirs[0], s.home));
  const start = (text: string) => {
    setDraft(text);
    requestAnimationFrame(() => document.getElementById(BROADCAST_INPUT_ID)?.focus());
  };
  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto">
      <div className="m-auto w-full max-w-[760px] px-6 pt-10 pb-[9vh]">
        <LineupMark agents={agents} />
        <h2 className="text-[28px] leading-[1.25] font-bold tracking-[-0.03em] text-fg">{t("stage.headline")}</h2>
        <p className="mt-2.5 text-[14px] leading-6 break-keep text-pretty text-fg-3">
          {agents.length === 0
            ? t("stage.pickAgents")
            : project
              ? rich("stage.runsIn", {
                  project: (
                    <button
                      type="button"
                      title={t("stage.projectTitle", { dirs: project.dirs.join("\n") })}
                      onClick={openProjectMenu}
                      className="inline-block max-w-[18em] truncate rounded align-bottom font-medium text-fg-2 underline decoration-line-strong underline-offset-4 hover:text-fg hover:decoration-fg-2"
                    >
                      {project.name}
                    </button>
                  ),
                  dirs: extra > 0 ? t("stage.runsInDirs", { n: extra + 1 }) : "",
                })
              : t("stage.noProject")}
          {/* 작업 폴더 분리를 켜 두었으면 어디서 실행되는지가 달라진다 — 같은 문단에 이어 적는다 (상단 바에서 끈다). */}
          {agents.length > 0 && project?.isolate && t("stage.isolated")}
        </p>

        {atHome && (
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-raised px-4 py-3">
            <p className="min-w-0 flex-1 basis-[28ch] text-[13px] leading-5 break-keep text-fg-2">{t("stage.atHome")}</p>
            <Button onClick={openProjectMenu}>{t("stage.openProject")}</Button>
          </div>
        )}

        <div className="mt-7">{composer}</div>

        <ul className="mt-4 -mx-2">
          {/* 예시 질문은 프로젝트 폴더를 두고 하는 말이다. */}
          {(atHome ? [] : STARTERS).map((k) => (
            <li key={k}>
              <button
                type="button"
                title={t("stage.useStarter")}
                onClick={() => start(t(k))}
                className="group flex h-10 w-full items-center gap-2.5 rounded-md px-2 text-left text-[14px] text-fg-2 hover:bg-raised hover:text-fg"
              >
                <ArrowUpLeft className="size-4 shrink-0 text-fg-4 group-hover:text-fg-2" />
                <span className="truncate">{t(k)}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/**
 * 저장된 대화를 파일에서 읽는 동안. 그 사이 대화가 비어 있어 시작 화면이 한 번 번쩍이는 것을 막는다.
 * 파일은 대개 곧바로 읽히므로 빈 면만 두고, 오래 걸릴 때만 알림이 나타난다.
 */
export function ChatLoading() {
  const t = useT();
  return (
    <div role="status" className="flex min-h-0 flex-1 items-center justify-center">
      <p className="flex items-center gap-2 text-[13px] text-fg-3 opacity-100 transition-opacity delay-300 duration-200 starting:opacity-0">
        <LoaderCircle aria-hidden className="size-4 animate-spin" />
        {t("stage.loadingChat")}
      </p>
    </div>
  );
}

/** 설치된 CLI 가 하나도 없을 때. */
export function Setup() {
  const t = useT();
  const detecting = useApp((s) => s.detecting);
  const { openInstall, openSettings, detect } = useApp.getState();
  const verified = PRESETS.filter((p) => p.verified);
  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto">
      <div className="m-auto w-full max-w-[600px] px-6 pt-10 pb-[11vh]">
        <h2 className="text-[28px] leading-[1.25] font-bold tracking-[-0.03em] text-fg">{t("stage.setupTitle")}</h2>
        <p className="mt-2.5 text-[14px] leading-6 text-fg-3">{t("stage.setupBody")}</p>
        <ul className="mt-7 divide-y divide-line border-y border-line">
          {verified.map((def) => (
            <li key={def.id} className="flex h-[52px] items-center gap-3">
              <AgentTip color={def.color} size={12} />
              <span className="text-[14px] font-medium text-fg">{def.name}</span>
              <span className="flex-1 text-[13px] text-fg-3">{def.vendor}</span>
              <Button size="sm" onClick={() => openInstall(def.id)}>
                <Download className="size-3.5" />
                {t("common.install")}
              </Button>
            </li>
          ))}
        </ul>
        <div className="mt-5 flex gap-2">
          <Button variant="primary" disabled={detecting} onClick={() => void detect()}>
            <RefreshCw className={clsx("size-3.5", detecting && "animate-spin")} />
            {t("stage.redetect")}
          </Button>
          <Button variant="ghost" onClick={() => openSettings("agents")}>
            {t("stage.otherAgents")}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 열려 있는 동안 바깥을 누르거나 Esc 를 누르면 닫는다 (popover 공통). */
function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- close 는 매번 새 함수지만 하는 일은 같다
  }, [open]);
  return ref;
}

const STATE_LABEL = {
  running: "status.running",
  done: "status.done",
  error: "status.error",
  cancelled: "status.cancelled",
} as const satisfies Record<string, MessageKey>;

/**
 * 도착 막대 — 앱 아이콘을 그대로 살아 움직이게 한 것.
 * 한 질문에 답한 에이전트마다 막대 하나, 길이는 공통 시간축 위의 걸린 시간, 끝에는 그 에이전트의 색 조각.
 * 끝의 색 조각은 어떤 상태에서도 그 에이전트의 색이다(칸 머리줄의 색 조각과 짝) — 결과는 막대 몸통이 말한다:
 * 흰 막대 = 답함, 흐린 막대 = 첫 출력을 기다리는 중, 붉은 빗금 = 오류, 회색 빗금 = 중지.
 * 마우스를 올리면 막대마다 누구의 것인지와 빗금의 뜻을 적은 범례가 뜨고, 누르면(Enter·Space) 고정된다.
 * 키보드로는 누를 때만 펼친다 — aria-expanded 가 범례가 실제로 보이는지와 늘 같게 (마우스 올림은 보조 기술에 드러나지 않는다).
 */
function FinishBars({ race, now }: { race: Race; now: number }) {
  const t = useT();
  const agents = useAgents();
  const [pinned, setPinned] = useState(false);
  const ref = useDismiss(pinned, () => setPinned(false));
  const legendId = useId();
  const ids = race.round.agentIds.filter((id) => race.entries[id]);
  const n = ids.length;
  const height = n <= 3 ? 7 : n <= 6 ? 5 : 3;
  const gap = n <= 3 ? 4 : n <= 6 ? 3 : 2;
  const defOf = (id: string) => agents.find((a) => a.id === id);
  const nameOf = (id: string) => defOf(id)?.name ?? id;
  const summary = ids
    .map((id) => {
      const e = race.entries[id];
      return `${nameOf(id)} ${fmtSec(e.elapsed)} ${t(STATE_LABEL[e.turn.status])}`;
    })
    .join(", ");
  return (
    <div ref={ref} className="group/bars relative shrink-0">
      <button
        type="button"
        aria-label={t("stage.timesAria", { summary })}
        aria-expanded={pinned}
        aria-controls={legendId}
        onClick={() => setPinned((v) => !v)}
        className="flex w-[168px] flex-col rounded-[3px] py-1"
        style={{ gap }}
      >
        {ids.map((id) => {
          const e = race.entries[id];
          const g = laneGeometry(e.turn, race.axis, now);
          const status = e.turn.status;
          const ended = status === "error" || status === "cancelled";
          return (
            <span key={id} className="block w-full" style={{ height }}>
              <span
                // 빗금은 폭이 조금 있어야 빗금으로 읽힌다 — 금방 끝난 오류도 알아볼 수 있게 최소 폭을 넓힌다.
                className={clsx("flex h-full", ended ? "min-w-[32px]" : "min-w-[16px]")}
                style={{ width: `${g.total}%`, transition: status === "running" ? "width 200ms linear" : undefined }}
              >
                <span
                  className={clsx(
                    "h-full min-w-0 flex-1",
                    status === "error" && "danger-hatch",
                    status === "cancelled" && "muted-hatch",
                    status === "done" && "bg-fg/90",
                    status === "running" && (g.pre < g.total ? "bg-fg/90" : "bg-fg/30"),
                  )}
                />
                <span className="h-full w-3 shrink-0" style={{ background: defOf(id)?.color ?? "var(--color-fg)" }} />
              </span>
            </span>
          );
        })}
      </button>
      <div
        id={legendId}
        className={clsx(
          "absolute top-full right-0 z-30 mt-1.5 w-[304px] p-3 text-left transition-opacity duration-[120ms]",
          floatClass,
          pinned ? "visible opacity-100" : "invisible opacity-0 group-hover/bars:visible group-hover/bars:opacity-100",
        )}
      >
        <p className="mb-2 text-xs text-fg-3">{t("stage.times")}</p>
        <ul className="space-y-1.5">
          {ids.map((id) => {
            const e = race.entries[id];
            const status = e.turn.status;
            return (
              <li
                key={id}
                className="grid grid-cols-[minmax(0,1fr)_auto_44px] items-center gap-x-3 text-xs leading-[18px]"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <AgentTip color={defOf(id)?.color ?? "var(--color-fg)"} size={8} />
                  <span className="truncate text-fg">{nameOf(id)}</span>
                </span>
                <span className="text-fg-2 tabular-nums">{fmtSec(e.elapsed)}</span>
                <span className={clsx("text-right", status === "error" ? "font-medium text-danger-fg" : "text-fg-3")}>
                  {t(STATE_LABEL[status])}
                </span>
              </li>
            );
          })}
        </ul>
        <ul className="mt-2.5 space-y-1 border-t border-line pt-2.5 text-xs leading-[18px] text-fg-3">
          <li className="break-keep">{t("stage.legendBars")}</li>
          <li className="flex items-center gap-2">
            <span aria-hidden className="danger-hatch h-[7px] w-5 shrink-0" />
            {t("stage.legendError")}
          </li>
          <li className="flex items-center gap-2">
            <span aria-hidden className="muted-hatch h-[7px] w-5 shrink-0" />
            {t("stage.legendStopped")}
          </li>
          {race.hidden.length > 0 && (
            <li className="break-keep">{t("stage.legendHidden", { names: race.hidden.map(nameOf).join(", ") })}</li>
          )}
        </ul>
      </div>
    </div>
  );
}

/**
 * 합치기·검토에 답변 글 말고 무엇이 함께 가는지 적은 글 — 이 에이전트들이 그 질문에서 바꾼 코드의 차이와, 있으면 그 테스트
 * 결과. 테스트가 도는 중이면 지금 보내면 결과가 빠진다고 덧붙인다. 바꾼 것이 없으면 빈 글.
 */
function useSendsNote(roundId: string, ids: string[]): string {
  const t = useT();
  const key = useApp((s): MessageKey | null => {
    if (!ids.some((id) => changeState(roundTurn(s.conversations[id], roundId)) === "changed")) return null;
    const tested = ids.some((id) => {
      const turn = roundTurn(s.conversations[id], roundId);
      return !!turn && !!turnTests(s.conversations[id], turn);
    });
    return tested ? "synth.withChangesTests" : "synth.withChanges";
  });
  const testing = useApp((s) => roundTesting(s, roundId));
  return key ? ` ${t(key)}${testing ? ` ${t("synth.testsPending")}` : ""}` : "";
}

/** "합쳐 정리하기" — 끝난 답변들을 한 에이전트에게 보내 비교·정리를 맡긴다. 맡길 에이전트를 고르는 메뉴. */
function SynthMenu({
  roundId,
  finished,
  visible,
  disabled,
  describedBy,
}: {
  roundId: string;
  finished: string[];
  visible: AgentDef[];
  disabled: boolean;
  describedBy?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const conversations = useApp((s) => s.conversations);
  const sendsNote = useSendsNote(roundId, finished);
  // 바뀐 코드를 읽어 보내는 동안 다시 누르지 못하게.
  const [sending, setSending] = useState(false);
  // 열면 고를 수 있는 첫 항목으로 포커스를 옮긴다 (메뉴 안은 방향키로 다닌다).
  useEffect(() => {
    if (open) menu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [open]);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };
  const pick = async (id: string) => {
    const app = useApp.getState();
    setSending(true);
    const sent = await app.synthesize(id, roundId, finished).finally(() => setSending(false));
    if (!sent) return;
    setOpen(false);
    // 결과는 그 에이전트 칸의 다음 답변으로 온다 — 크게 보기 중이면 그 칸으로 옮기고, 칸을 맨 아래로 내려 보이게 한다.
    if (app.focused && app.focused !== id) app.setFocused(id);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const el = document.querySelector<HTMLElement>(`[data-panel="${CSS.escape(id)}"] [data-scroller]`);
        if (el) el.scrollTop = el.scrollHeight;
      }),
    );
  };
  return (
    <div ref={ref} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-describedby={describedBy}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={clsx(stripButton, disabled ? stripOff : open ? "bg-raised text-fg" : stripOn)}
      >
        <Combine />
        {t("stage.merge")}
        <ChevronDown className={disabled ? "text-fg-4" : "text-fg-3"} />
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          aria-label={t("stage.mergeTo")}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              close(true);
            } else if (e.key === "Tab") close(false);
            else rovingKeyDown(e, '[role="menuitem"]');
          }}
          className={clsx("absolute top-full left-0 z-30 mt-1.5 w-[320px] p-1", floatClass)}
        >
          <p className="px-2.5 pt-2 pb-2 text-xs leading-[18px] break-keep text-fg-3">
            {tn("stage.mergeDesc", finished.length)}
            {sendsNote}
          </p>
          <p className="px-2.5 pb-1 text-xs font-medium text-fg-2">{t("stage.mergeTo")}</p>
          {visible.map((a) => {
            const busy = isBusy(convOf(conversations, a.id));
            return (
              <button
                key={a.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={busy}
                aria-disabled={sending || undefined}
                onClick={() => !sending && void pick(a.id)}
                className={clsx(
                  "flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[13px]",
                  busy ? "cursor-not-allowed text-fg-4" : "text-fg hover:bg-raised",
                )}
              >
                <AgentTip color={a.color} hollow={busy} />
                <span className="min-w-0 flex-1 truncate">{a.name}</span>
                <span className="shrink-0 text-xs text-fg-3">
                  {busy ? t("status.running") : finished.includes(a.id) ? "" : t("stage.mergeOnly")}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * "서로 검토시키기" — 이 질문에 답한 에이전트들이 서로의 답변을 읽고 짚은 뒤 고친 답을 내게 한다.
 * 결과는 새 질문(검토 라운드)으로 나란히 온다. 누구를 참여시킬지 고르고 보낸다 (기본은 참여할 수 있는 전부).
 */
function ReviewMenu({ roundId, describedBy }: { roundId: string; describedBy?: string }) {
  const t = useT();
  const agents = useAgents();
  // 끝난 답변이 있고 지금 쉬고 있는 에이전트 — 새 배열이 매번 오므로 내용으로 견준다.
  const candidates = useApp(useShallow((s) => reviewCandidates(s, roundId)));
  const nextSeq = useApp((s) => s.roundSeq + 1);
  const [open, setOpen] = useState(false);
  const [excluded, setExcluded] = useState<string[]>([]);
  const ref = useDismiss(open, () => setOpen(false));
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const ready = candidates.length >= 2;
  const picked = candidates.filter((id) => !excluded.includes(id));
  const sendsNote = useSendsNote(roundId, picked);
  const [sending, setSending] = useState(false);
  useEffect(() => {
    if (open) panel.current?.querySelector<HTMLButtonElement>('[role="checkbox"]')?.focus();
  }, [open]);

  const send = async () => {
    const app = useApp.getState();
    setSending(true);
    // 보내지 못한 까닭(응답 중·길이 초과 등)은 스토어가 알림으로 알린다.
    const sent = await app.crossReview(roundId, picked).finally(() => setSending(false));
    if (!sent) return;
    setOpen(false);
    // 결과는 참여한 에이전트 칸마다 다음 답변으로 온다 — 크게 보기 중인 칸이 참여하지 않았으면 나란히 보기로 돌린다.
    if (app.focused && !picked.includes(app.focused)) app.setFocused(null);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        for (const id of picked) {
          const el = document.querySelector<HTMLElement>(`[data-panel="${CSS.escape(id)}"] [data-scroller]`);
          if (el) el.scrollTop = el.scrollHeight;
        }
      }),
    );
  };

  return (
    <div ref={ref} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-describedby={describedBy}
        disabled={!ready}
        title={ready ? t("review.actionTitle") : describedBy ? undefined : t("review.unavailable")}
        onClick={() => setOpen((v) => !v)}
        className={clsx(stripButton, !ready ? stripOff : open ? "bg-raised text-fg" : stripOn)}
      >
        <ReviewIcon />
        {t("review.action")}
        <ChevronDown className={ready ? "text-fg-3" : "text-fg-4"} />
      </button>
      {open && ready && (
        <div
          ref={panel}
          role="dialog"
          aria-label={t("review.action")}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            setOpen(false);
            trigger.current?.focus();
          }}
          className={clsx("absolute top-full left-0 z-30 mt-1.5 w-[380px] p-1", floatClass)}
        >
          <p className="px-2.5 pt-2 pb-2.5 text-xs leading-[18px] break-keep text-fg-3">
            {t("review.desc", { n: nextSeq })}
            {sendsNote}
          </p>
          <p id={`${roundId}-reviewers`} className="px-2.5 pb-1 text-xs font-medium text-fg-2">
            {t("review.participants")}
          </p>
          <div role="group" aria-labelledby={`${roundId}-reviewers`}>
            {candidates.map((id) => {
              const def = agents.find((a) => a.id === id);
              if (!def) return null;
              const on = !excluded.includes(id);
              return (
                <button
                  key={id}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  onClick={() => setExcluded((x) => (on ? [...x, id] : x.filter((v) => v !== id)))}
                  className="flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[13px] hover:bg-raised"
                >
                  <AgentTip color={def.color} hollow={!on} />
                  <span className={clsx("min-w-0 flex-1 truncate", on ? "text-fg" : "text-fg-3")}>{def.name}</span>
                  <span
                    aria-hidden
                    className={clsx(
                      "flex size-4 shrink-0 items-center justify-center rounded-[4px]",
                      on ? "bg-fg text-chassis" : "shadow-[inset_0_0_0_1px_var(--color-line-strong)]",
                    )}
                  >
                    {on && <Check className="size-3" strokeWidth={3} />}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2.5 px-1.5 pt-2.5 pb-1.5">
            <Button size="sm" variant="primary" disabled={picked.length < 2 || sending} onClick={() => void send()}>
              {sending ? t("synth.preparing") : tn("review.send", picked.length)}
            </Button>
            {picked.length < 2 && <span className="text-xs break-keep text-fg-3">{t("review.needTwo")}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 질문 띠의 둘째 줄 — 답변들을 견주는 도구. 답변이 둘 이상 끝나야 쓸 수 있고, 그 전에는 왜 못 쓰는지 옆에 적는다.
 * 좋은 답으로 표시한 에이전트가 있으면 이어서 보인다 (표시는 각 답변 아래에서 한다).
 * 같은 줄 끝에는 테스트 조각(RoundTests)이 붙는다 — 줄은 RoundHeader 가 감싼다.
 */
function RoundTools({ race, visible }: { race: Race; visible: AgentDef[] }) {
  const t = useT();
  const reasonId = useId();
  const finished = finishedIds(race);
  const ready = finished.length >= 2;
  const best = race.round.best && race.entries[race.round.best] ? race.round.best : undefined;
  const bestDef = useAgent(best ?? "");
  const { openCompare } = useApp.getState();
  return (
    <>
      <button
        type="button"
        disabled={!ready}
        aria-describedby={ready ? undefined : reasonId}
        title={ready ? t("stage.compareTitle") : undefined}
        onClick={() => openCompare({ roundId: race.round.id, left: finished[0], right: finished[1] })}
        className={clsx(stripButton, ready ? stripOn : stripOff)}
      >
        <GitCompareArrows />
        {t("stage.compare")}
      </button>
      <SynthMenu
        roundId={race.round.id}
        finished={finished}
        visible={visible}
        disabled={!ready}
        describedBy={ready ? undefined : reasonId}
      />
      <ReviewMenu key={race.round.id} roundId={race.round.id} describedBy={ready ? undefined : reasonId} />
      {!ready && (
        <span id={reasonId} className="pl-1.5 text-xs text-fg-3">
          {race.running > 0 ? t("stage.needTwoRunning") : t("stage.needTwo")}
        </span>
      )}
      {bestDef && (
        <span className="flex h-7 min-w-0 items-center gap-1.5 pl-2.5 text-xs text-fg-3">
          <Star aria-hidden className="size-3 shrink-0 fill-current text-fg-2" />
          {t("common.best")}
          <AgentTip color={bestDef.color} size={8} />
          <span className="truncate text-fg-2">{bestDef.name}</span>
        </span>
      )}
    </>
  );
}

/**
 * 지금 답하고 있는 질문은 여기 한 번만 크게. 앞에 질문 번호(R3), 아래에 함께 보낸 첨부와 답변을 견주는 도구,
 * 오른쪽에 도착 막대와 진행 상태. 서로 검토 라운드는 그림과 "검토한 질문" 줄로 무엇을 검토하는지 밝힌다.
 */
function RoundHeader({ race, now, visible }: { race: Race; now: number; visible: AgentDef[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const round = race.round;
  const review = round.kind === "review";
  // 검토한 질문 — 오래돼 목록에서 빠졌으면(최근 질문만 남긴다) 번호 없이 라운드에 담아 둔 원래 질문을 보인다.
  const source = useApp((s) => (round.source ? s.rounds.find((r) => r.id === round.source) : undefined));
  const sourceText = source ? roundTitle(source) : (round.question ?? "");
  // 숫자는 화면에 칸이 보이는 에이전트만 센다 (race.entries) — 받는 목록에서 뺀 에이전트는 race.hidden 으로 빠져 있다.
  const entries = Object.entries(race.entries);
  const total = entries.length;
  const count = (status: string) => entries.filter(([, e]) => e.turn.status === status).length;
  const done = count("done");
  const failed = count("error");
  const stopped = count("cancelled");
  const fastest = entries.find(([, e]) => e.rank === 1);
  const fastestDef = useAgent(fastest?.[0] ?? "");
  const testable = useApp((s) => testTargets(s, round.id).length > 0);
  const comparable = useApp((s) => canCompareChanges(s, round.id));
  const progress =
    total === 1
      ? t(STATE_LABEL[entries[0][1].turn.status])
      : race.running > 0
        ? t("stage.progressRunning", { total, n: race.running })
        : t("stage.progressDone", { total, n: done });
  return (
    <div className="flex shrink-0 items-center gap-6 border-b border-line py-3 pr-5 pl-5">
      <div className="min-w-0 flex-1">
        {/* 질문 단추는 글 길이만큼만 차지한다 — 저장 단추가 질문 바로 뒤에 붙게. 그 뒤의 빈 자리도 눌러서 펼치고 접는다. */}
        <div className="flex items-start gap-1.5">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            title={open ? t("common.collapse") : t("stage.showQuestion")}
            className="block min-w-0 rounded text-left text-[17px] leading-[26px] font-semibold tracking-[-0.02em] whitespace-pre-wrap text-fg"
          >
            {/* 긴 질문(붙여 넣은 로그 등)이 답변 칸을 화면 밖으로 밀지 않게 — 접으면 두 줄, 펼쳐도 창의 30% 까지. */}
            <span
              className={clsx("[overflow-wrap:anywhere]", open ? "block max-h-[30vh] overflow-y-auto" : "line-clamp-2")}
            >
              <RoundTag seq={round.seq} className="mr-2 align-[2px]" />
              {review && <ReviewIcon aria-hidden className="mr-1.5 inline size-[18px] align-[-3px] text-fg-2" />}
              {roundTitle(round)}
            </span>
          </button>
          {/* 질문 저장 — 다음에 입력창의 자주 쓰는 질문에서 다시 꺼낸다 (앱이 만든 검토 질문은 저장할 것이 아니다). */}
          {!review && <SavePromptButton text={round.prompt} className="-mt-px" />}
          {/* 줄의 나머지 — 전에는 질문 단추가 줄 전체였다. 마우스로 누르는 자리만 되돌린다 (키보드·낭독기는 질문 단추를 쓴다). */}
          <span
            aria-hidden
            title={open ? t("common.collapse") : t("stage.showQuestion")}
            onClick={() => setOpen((v) => !v)}
            className="min-w-0 flex-1 self-stretch"
          />
        </div>
        {review && sourceText && (
          <p className="mt-0.5 flex min-w-0 items-center gap-2 text-[13px] leading-5 text-fg-3">
            <span className="shrink-0">{t("review.sourceLabel")}</span>
            {source && <RoundTag seq={source.seq} />}
            <span title={sourceText} className="truncate text-fg-2">
              {oneLine(sourceText, 160)}
            </span>
          </p>
        )}
        {round.attachments && round.attachments.length > 0 && (
          // 첨부가 많아도 질문 띠가 두꺼워지지 않게 몇 개만 — 질문을 펼치면 전부 보인다.
          <SentAttachments
            items={round.attachments}
            limit={open ? undefined : 4}
            onMore={() => setOpen(true)}
            className="mt-2"
          />
        )}
        {(total > 1 || testable) && (
          // 견주는 도구와 테스트는 사이를 띄워 가른다 — 선을 긋지 않아, 좁아서 줄이 넘어가도 끝에 남는 것이 없다.
          <div className="mt-1.5 -ml-2 flex flex-wrap items-center gap-x-6 gap-y-0.5">
            {total > 1 && (
              <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5">
                <RoundTools race={race} visible={visible} />
              </div>
            )}
            {/* 에이전트 작업 폴더에서 실행한 답이 있으면 바꾼 파일을 견주고, 그 폴더마다 테스트를 돌려 견준다. */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5">
              {comparable && (
                <button
                  type="button"
                  title={t("changes.compareTitle")}
                  onClick={() => openChanges({ roundId: round.id })}
                  className={clsx(stripButton, stripOn)}
                >
                  <Table2 aria-hidden />
                  {t("changes.compare")}
                </button>
              )}
              <RoundTests roundId={round.id} />
            </div>
          </div>
        )}
      </div>
      {total > 1 && <FinishBars race={race} now={now} />}
      <div className="shrink-0 text-right text-xs leading-[18px] tabular-nums">
        {/* status: 답이 다 온 것을 화면 낭독기에도 알린다 — 글이 바뀔 때만 읽는다 (걸린 시간은 여기 없다). */}
        <p role="status" className="text-fg-2">
          {progress}
          {total > 1 && failed > 0 && <span className="text-danger-fg">{t("stage.errors", { n: failed })}</span>}
          {total > 1 && stopped > 0 && t("stage.stopped", { n: stopped })}
        </p>
        {fastest && fastestDef && total > 1 && (
          <p className="flex items-center justify-end gap-1.5 text-fg-3">
            {t("stage.fastest")}
            <AgentTip color={fastestDef.color} size={8} />
            <span className="text-fg-2">{fastestDef.name}</span>
            {fmtSec(fastest[1].elapsed)}
          </p>
        )}
      </div>
    </div>
  );
}

/** 답변 칸들. 카드가 아니라 한 면을 가는 선으로 나눈다. */
export function Stage({ visible, race, now }: { visible: AgentDef[]; race: Race | null; now: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 1416, height: 700 });
  const layout = useApp((s) => s.layout);
  const focused = useApp((s) => s.focused);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ width: e.contentRect.width, height: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const focusDef = focused ? visible.find((a) => a.id === focused) : undefined;
  const shown = focusDef ? [focusDef] : visible;
  // 질문 띠는 그 질문의 답이 화면에 하나라도 보일 때만 — 보이는 칸이 없으면 셀 것도 없다.
  const inRound =
    race && Object.keys(race.entries).length > 0 && shown.some((a) => race.round.agentIds.includes(a.id)) ? race : null;
  const tabs = focusDef && visible.length > 1 ? visible : undefined;

  let content;
  if (layout === "columns" && shown.length > 1) {
    content = (
      <div className="flex min-h-0 flex-1 snap-x divide-x divide-line overflow-x-auto">
        {shown.map((def) => (
          <div key={def.id} className="flex min-w-[360px] flex-1 snap-start">
            <AgentPanel def={def} race={inRound} />
          </div>
        ))}
      </div>
    );
  } else {
    const cols = gridColumns(shown.length, size.width);
    const rows: AgentDef[][] = [];
    for (let i = 0; i < shown.length; i += cols) rows.push(shown.slice(i, i + cols));
    // 3행 이상이거나, 창이 낮아 행이 MIN_ROW 보다 작아지면 최소 높이를 주고 세로 스크롤.
    const scroll = rows.length >= 3 || (rows.length > 1 && size.height / rows.length < MIN_ROW);
    content = (
      <div className={clsx("flex min-h-0 flex-1 flex-col divide-y divide-line", scroll && "overflow-y-auto")}>
        {rows.map((row) => (
          <div
            key={row.map((d) => d.id).join(",")}
            className="flex min-h-0 flex-1 divide-x divide-line"
            style={scroll ? { minHeight: MIN_ROW } : undefined}
          >
            {row.map((def) => (
              <AgentPanel key={def.id} def={def} race={inRound} single={shown.length === 1} tabs={tabs} />
            ))}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-screen">
      {inRound && <RoundHeader race={inRound} now={now} visible={visible} />}
      <div ref={ref} className="flex min-h-0 flex-1 flex-col">
        {content}
      </div>
    </div>
  );
}
