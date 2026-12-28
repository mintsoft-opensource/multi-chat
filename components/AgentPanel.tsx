"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowUp, CircleX, Eraser, Maximize2, Minimize2, Square, Star } from "lucide-react";
import type { AgentDef } from "@/lib/agents";
import { tn, useT, type MessageKey } from "@/lib/i18n";
import { isFinished, roundTurn, type Race } from "@/lib/race";
import { convOf, isBusy, useApp, type Turn } from "@/lib/store";
import { fmtSec, useNow } from "@/lib/useNow";
import { AgentAlertBadge, useAgentAlerts } from "./AgentAlertBadge";
import { applyProgress } from "./changePick";
import { PromptBox } from "./PromptBox";
import { TurnView } from "./TurnView";
import { AgentTip, Button, IconButton, agentVars, floatClass } from "./ui";
import { PanelTest } from "./RoundTests";
import { PanelChanges } from "./WorkspaceChanges";

function StatusLabel({ status, elapsed }: { status?: string; elapsed: number }) {
  const t = useT();
  if (status === "running")
    return <span className="text-xs text-fg tabular-nums">{t("panel.answering", { time: fmtSec(elapsed) })}</span>;
  if (status === "done") return <span className="text-xs text-fg-3 tabular-nums @max-[400px]/panel:sr-only">{fmtSec(elapsed)}</span>;
  if (status === "error")
    return (
      <span className="flex items-center gap-1 text-xs font-medium text-danger">
        <CircleX className="size-3.5" />
        {t("status.error")}
      </span>
    );
  if (status === "cancelled") return <span className="text-xs text-fg-3">{t("panel.stopped")}</span>;
  return null;
}

/**
 * 이름에 hover/focus 하면 버전·경로·세션·모델을 보여 준다.
 * anchor="pane" 이면 칸 머리줄을 기준으로 놓고 폭을 칸 안으로 묶는다 — 좁은 칸에서 숨은 팝오버가
 * 칸 밖으로 삐져나와 답변 영역에 가로 스크롤을 만들던 것을 막는다. (크게 보기 탭은 탭 바로 아래에 둔다.)
 */
function InfoPopover({
  def,
  children,
  anchor = "self",
}: {
  def: AgentDef;
  children: ReactNode;
  anchor?: "self" | "pane";
}) {
  const t = useT();
  const status = useApp((s) => s.statuses[def.id]);
  const conv = useApp((s) => s.conversations[def.id]);
  const model = useApp((s) => s.settings.agents[def.id]?.model);
  const lastModel = conv?.turns.findLast((t) => t.model)?.model;
  const rows: [MessageKey, string | null | undefined][] = [
    ["info.version", status?.version],
    ["info.path", status?.path],
    ["info.model", model || lastModel || t("info.cliDefault")],
    ["info.session", conv?.sessionId ?? (def.resume ? t("info.noSession") : t("info.noResume"))],
  ];
  return (
    <div
      className={clsx(
        "group/info",
        // 좁은 칸에서도 이름은 알아볼 만큼 남긴다 — 다른 조각이 먼저 줄어든다.
        anchor === "self" ? "relative min-w-0" : "min-w-[4.75rem]",
      )}
    >
      {children}
      <div
        role="tooltip"
        className={clsx(
          "invisible absolute top-full z-30 w-80 p-3 opacity-0 transition-opacity duration-[120ms] group-focus-within/info:visible group-focus-within/info:opacity-100 group-hover/info:visible group-hover/info:opacity-100",
          anchor === "pane" ? "left-5 -mt-1.5 max-w-[calc(100%-2.5rem)]" : "left-0 mt-1.5",
          floatClass,
        )}
      >
        <p className="mb-2 text-xs text-fg-3">{def.vendor}</p>
        <dl className="grid grid-cols-[minmax(40px,max-content)_1fr] gap-x-2.5 gap-y-1 text-xs leading-[18px]">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-fg-3">{t(k)}</dt>
              <dd className="font-mono text-[12px] break-all text-fg-2">{v || t("info.none")}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}

/**
 * 에이전트 한 명의 답변 칸. 머리줄(색 조각 + 이름 + 상태) · 대화 · 이 에이전트에게만 보내는 입력줄.
 * tabs 가 오면(크게 보기) 이름 자리가 다른 에이전트로 넘어가는 탭이 된다.
 */
export function AgentPanel({
  def,
  race,
  single,
  tabs,
}: {
  def: AgentDef;
  race: Race | null;
  single?: boolean;
  tabs?: AgentDef[];
}) {
  const t = useT();
  const conv = useApp((s) => convOf(s.conversations, def.id));
  const rounds = useApp((s) => s.rounds);
  const focused = useApp((s) => s.focused === def.id);
  const { ask, cancel, resetConversation, setFocused, retry, setBest } = useApp.getState();
  // 배치를 바꿔 칸이 다시 그려져도 쓰던 글이 남도록 스토어에 둔다.
  const draft = useApp((s) => s.panelDrafts[def.id] ?? "");
  const setDraft = (v: string) => useApp.getState().setPanelDraft(def.id, v);
  // 본문이 머리줄 아래로 말려 올라갔을 때만 경계선을 긋는다 (잘린 글줄이 오류처럼 보이지 않게).
  const [scrolled, setScrolled] = useState(false);
  const busy = isBusy(conv);
  const now = useNow(busy);
  // 비우기 확인 — 물은 뒤 답이 바뀌면(다른 대화로 옮김 등) 저절로 접히게 마지막 턴에 묶는다.
  const [clearing, setClearing] = useState<string | null>(null);
  const eraser = useRef<HTMLButtonElement>(null);
  const last = conv.turns.at(-1);
  const alert = useAgentAlerts()[def.id];

  // 바닥 근처에 있을 때만 새 출력에 따라 내려간다 (위로 스크롤해 읽는 중이면 그대로).
  // 답변 아래에 테스트 결과가 붙을 때도 — 결과가 칸 아래로 잘려 보이지 않게.
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [last?.text, last?.activities.length, last?.status, last?.test?.status, last?.test?.startedAt, last?.workspace, conv.turns.length]);

  // '좋은 답'은 여러 에이전트에게 물은 질문의 끝난 답변에만 표시한다 (다시 시도했으면 마지막 시도가 그 답).
  const bestOf = (t: Turn): "on" | "off" | undefined => {
    if (!t.roundId || !isFinished(t)) return undefined;
    const round = rounds.find((r) => r.id === t.roundId);
    if (!round || round.agentIds.length < 2 || roundTurn(conv, t.roundId) !== t) return undefined;
    return round.best === def.id ? "on" : "off";
  };
  // 지금 질문에서 이 칸이 좋은 답으로 표시됐는지 — 머리줄에 보인다.
  const bestNow = !!race && race.round.best === def.id && !!race.entries[def.id];

  const send = () => {
    const p = draft.trim();
    if (!p || busy) return;
    // 보내지 못했으면(길이 초과·불러오는 중·업데이트 중 — 이유는 알림으로) 쓰던 글을 그대로 둔다.
    if (ask(def.id, p) === false) return;
    pinned.current = true;
    setDraft("");
  };

  return (
    <section
      aria-label={def.name}
      data-panel={def.id}
      style={agentVars(def.color)}
      // @container: 머리줄의 변경 조각이 칸 폭에 맞춰 줄어든다 (PanelChanges).
      className="@container/panel flex h-full min-h-0 min-w-0 flex-1 flex-col"
    >
      <header
        className={clsx(
          "relative flex h-11 shrink-0 items-center gap-2 border-b pr-2 pl-5 transition-colors duration-[120ms]",
          // 가장 좁은 칸(열 배치의 360px)에서는 조각 사이를 조금 좁혀, 상태 배지·테스트 조각이 붙어도 이름이 잘리지 않게 한다.
          "@max-[400px]/panel:gap-1.5",
          scrolled ? "border-line" : "border-transparent",
        )}
      >
        {tabs ? (
          <div role="tablist" aria-label={t("panel.focusTabs")} className="-ml-2 flex min-w-0 items-center gap-0.5">
            {tabs.map((a) => {
              const active = a.id === def.id;
              const tab = (
                <button
                  key={a.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFocused(a.id)}
                  className={clsx(
                    "flex h-7 max-w-full shrink-0 items-center gap-2 rounded-md px-2 text-[14px] transition-colors duration-[120ms]",
                    active ? "bg-raised font-semibold text-fg" : "text-fg-3 hover:bg-raised hover:text-fg",
                  )}
                >
                  <AgentTip color={a.color} />
                  <span className="truncate">{a.name}</span>
                </button>
              );
              return active ? (
                <InfoPopover key={a.id} def={a}>
                  {tab}
                </InfoPopover>
              ) : (
                tab
              );
            })}
          </div>
        ) : (
          <>
            <AgentTip color={def.color} />
            <InfoPopover def={def} anchor="pane">
              <button type="button" className="block max-w-full truncate rounded text-[14px] font-semibold text-fg">
                {def.name}
              </button>
            </InfoPopover>
          </>
        )}
        {bestNow && race && (
          // 표시는 무채색 조각 — 색은 에이전트의 것이고, 칸 가장자리에는 아무것도 긋지 않는다.
          <button
            type="button"
            aria-pressed
            title={t("panel.bestTitle")}
            onClick={() => setBest(race.round.id, def.id)}
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded bg-raised-2 px-1.5 text-xs leading-none font-medium whitespace-nowrap text-fg hover:bg-line-2"
          >
            <Star aria-hidden className="size-3 fill-current" />
            {t("common.best")}
          </button>
        )}
        {/* 로그인 필요·한도 초과 — 알리기만 한다 (이 칸에 이어서 묻는 것도 그대로 된다). */}
        {alert && <AgentAlertBadge def={def} alert={alert} compact />}
        <span className="ml-auto" />
        {/* 작업 폴더 분리로 실행했으면 마지막 답변에서 바뀐 파일 — 칸마다 같은 자리에 있어 나란히 견줄 수 있다. */}
        <PanelChanges turn={last} />
        {/* 그 폴더에서 테스트를 돌렸으면 통과·실패 — 변경 조각 바로 옆이라 "얼마나 고쳤나, 통과했나"가 한 줄로 읽힌다. */}
        <PanelTest turn={last} />
        <StatusLabel status={last?.status} elapsed={last ? (last.endedAt ?? now) - last.startedAt : 0} />
        {busy && (
          <button
            type="button"
            onClick={() => cancel(def.id)}
            aria-label={t("panel.stopAgent", { name: def.name })}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-fg hover:bg-raised"
          >
            <Square className="size-2.5 fill-current" />
            {t("panel.stop")}
          </button>
        )}
        <span className="flex shrink-0 items-center">
          {/* "새 대화"는 사이드바의 것(대화 전체를 새로 연다) — 이 칸만 비우는 동작은 이름과 아이콘을 달리한다. */}
          <IconButton
            label={t("panel.clear", { name: def.name })}
            disabled={busy || !conv.turns.length}
            aria-expanded={!!last && clearing === last.id}
            ref={eraser}
            onClick={() => setClearing((v) => (v === last?.id ? null : (last?.id ?? null)))}
          >
            <Eraser />
          </IconButton>
          <IconButton
            label={focused ? t("panel.sideBySide") : t("panel.focus")}
            onClick={() => setFocused(focused ? null : def.id)}
          >
            {focused ? <Minimize2 /> : <Maximize2 />}
          </IconButton>
        </span>
      </header>

      {last && clearing === last.id && !busy && (
        // 답변·세션·변경 기록이 함께 사라지고 되돌릴 수 없다 — 대화 지우기처럼 그 자리에서 한 번 묻는다.
        <div
          role="group"
          aria-label={t("panel.clearTitle")}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            setClearing(null);
            eraser.current?.focus();
          }}
          className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 border-b border-line bg-raised py-2 pr-2 pl-5"
        >
          <p className="min-w-0 flex-1 basis-[20ch] text-[13px] leading-5 break-keep text-fg">
            {tn("panel.clearConfirm", conv.turns.length, { name: def.name })}
            {conv.turns.some((x) => x.workspace && applyProgress(x.workspace).rest.length > 0) && (
              <span className="block text-danger-fg">{t("panel.clearUnapplied")}</span>
            )}
          </p>
          <span className="flex shrink-0 gap-1.5">
            <Button
              size="sm"
              variant="danger"
              onClick={(e) => {
                const panel = e.currentTarget.closest("[data-panel]");
                setClearing(null);
                resetConversation(def.id);
                requestAnimationFrame(() => panel?.querySelector("textarea")?.focus());
              }}
            >
              {t("panel.clearDo")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              autoFocus
              onClick={() => {
                setClearing(null);
                eraser.current?.focus();
              }}
            >
              {t("common.cancel")}
            </Button>
          </span>
        </div>
      )}

      <div
        ref={scroller}
        data-scroller
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          setScrolled(el.scrollTop > 1);
        }}
        className="min-h-0 flex-1 overflow-y-auto px-5 pt-1.5 pb-6"
      >
        <div className={clsx(single && "mx-auto max-w-[76ch]")}>
          {conv.turns.length === 0 ? (
            <div className="space-y-1.5 pt-1">
              <p className="text-[14px] text-fg-2">{t("panel.notAsked", { name: def.name })}</p>
              <p className="max-w-[40ch] text-[13px] leading-5 text-fg-3">
                {t("panel.notAskedHint", { name: def.name })}
              </p>
            </div>
          ) : (
            conv.turns.map((turn, i) => (
              <TurnView
                key={turn.id}
                turn={turn}
                def={def}
                // 끝난 턴에는 시각이 필요 없다 — 다른 칸이 답하는 동안 지난 답변까지 다시 그리지 않게 (TurnView 는 memo).
                now={turn.status === "running" ? now : 0}
                first={i === 0}
                // 지금 질문은 위 질문 띠에 크게 나와 있다 — 첫 턴이면 칸 안에서 되풀이하지 않는다.
                hidePrompt={i === 0 && !!race && turn.roundId === race.round.id}
                best={bestOf(turn)}
                onRetry={i === conv.turns.length - 1 && !busy ? () => retry(def.id) : undefined}
              />
            ))
          )}
        </div>
      </div>

      {/* 이 에이전트에게만: 상자 없는 입력줄. 전송창(상자)과 무게가 다르게 보여야 한다. */}
      <div
        className={clsx(
          "shrink-0 border-t border-line py-1.5 pl-5 transition-colors duration-[120ms] focus-within:border-fg",
          single ? "pr-5" : "pr-2",
        )}
      >
        <div className={clsx("flex items-end gap-1.5", single && "mx-auto max-w-[76ch]")}>
          <PromptBox
            value={draft}
            onChange={setDraft}
            onSubmit={send}
            disabled={busy}
            maxHeight={140}
            ariaLabel={t("panel.followUp", { name: def.name })}
            placeholder={busy ? t("panel.busy", { name: def.name }) : t("panel.followUp", { name: def.name })}
            className="py-0.5 text-[13.5px] caret-(--agent)"
          />
          <button
            type="button"
            aria-label={t("panel.sendTo", { name: def.name })}
            title={t("common.sendEnter")}
            disabled={!draft.trim() || busy}
            onClick={send}
            className={clsx(
              "inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-opacity duration-[120ms]",
              draft.trim() && !busy ? "bg-fg text-chassis hover:bg-white" : "pointer-events-none opacity-0",
            )}
          >
            <ArrowUp className="size-4" />
          </button>
        </div>
      </div>
    </section>
  );
}
