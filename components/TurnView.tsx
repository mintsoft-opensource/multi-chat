"use client";

import { memo, useState, type ComponentType } from "react";
import clsx from "clsx";
import {
  ChevronDown,
  CircleX,
  Combine,
  History,
  KeyRound,
  Paperclip,
  RotateCcw,
  ScrollText,
  SquareTerminal,
  Star,
  TriangleAlert,
} from "lucide-react";
import { AUTH_RE } from "@/lib/agentAlerts";
import type { AgentDef } from "@/lib/agents";
import { formatNumber, relocalize, rich, tn, useT, type MessageKey } from "@/lib/i18n";
import { ACTIVITY_KEYS } from "@/lib/parsers";
import { relocalizeTurnError, useApp, type Activity, type Attachment, type Turn } from "@/lib/store";
import { fmtSec } from "@/lib/useNow";
import { SentAttachments } from "./Attachments";
import { CopyButton, Markdown } from "./Markdown";
import { ReviewIcon, RoundTag, turnLabel } from "./Round";
import { agentTestPending, TurnTestResult } from "./RoundTests";
import { SavePromptButton } from "./SavedPrompts";
import { Button } from "./ui";
import { TurnChanges } from "./WorkspaceChanges";

/**
 * 모두에게 보낸 질문: 위 질문 띠에 이미 크게 나오므로 칸 안에서는 한 줄. 누르면 펼친다.
 * 앞에 질문 번호(R3)를 적고, 함께 보낸 첨부는 접혀 있을 때 개수만, 펼치면 칩으로 보인다.
 * 펼치면 끝에 "질문 저장"이 나온다 (자주 쓰는 질문에 담는다).
 */
function BroadcastPrompt({ prompt, seq, attachments }: { prompt: string; seq?: number; attachments?: Attachment[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const attached = attachments?.length ?? 0;
  return (
    <div>
      <div className="flex items-start gap-1">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          title={open ? t("common.collapse") : t("turn.expand")}
          className="group flex min-w-0 flex-1 items-baseline gap-2.5 rounded text-left"
        >
          <span className="flex shrink-0 items-baseline gap-1.5 text-xs text-fg-3">
            {seq != null && <RoundTag seq={seq} />}
            {t("turn.toAll")}
          </span>
          <span
            className={clsx(
              "min-w-0 flex-1 text-[13.5px] leading-5 whitespace-pre-wrap text-fg-2 group-hover:text-fg",
              !open && "line-clamp-1",
            )}
          >
            {prompt}
          </span>
          {attached > 0 && !open && (
            <span className="flex shrink-0 items-center gap-1 self-center text-xs text-fg-3 tabular-nums">
              <Paperclip aria-hidden className="size-3" />
              <span aria-hidden>{attached}</span>
              <span className="sr-only">{tn("attach.count", attached)}</span>
            </span>
          )}
        </button>
        {open && <SavePromptButton text={prompt} className="-my-1 size-6 [&_svg]:size-3.5" />}
      </div>
      {attached > 0 && open && <SentAttachments items={attachments!} className="mt-2" />}
    </div>
  );
}

/**
 * 앱이 만들어 보낸 질문("합쳐 정리하기"·"서로 검토") — 질문 자리에는 무엇을 시켰는지만 짧게 적고,
 * 실제로 보낸 긴 글(질문 + 다른 답변들)은 눌러서 펼쳐 볼 수 있게 한다. 무엇을 시켰는지는 앞의 그림으로도 가린다.
 */
function LabelledPrompt({
  label: saved,
  prompt,
  icon: Icon = Combine,
}: {
  label: string;
  prompt: string;
  icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const label = turnLabel(saved);
  return (
    <div className="ml-auto w-fit max-w-[88%] rounded-lg bg-raised">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={open ? t("turn.sentHide") : t("turn.sentShow")}
        className="flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left text-[14px] leading-6 text-fg"
      >
        <Icon aria-hidden className="mt-[5px] size-3.5 shrink-0 text-fg-3" />
        <span className="min-w-0 flex-1">{label}</span>
        <ChevronDown
          aria-hidden
          className={clsx(
            "mt-[5px] size-3.5 shrink-0 text-fg-3 transition-transform duration-[120ms]",
            open && "rotate-180",
          )}
        />
      </button>
      {open && (
        <div className="relative px-1.5 pb-1.5">
          <div className="absolute top-1.5 right-3">
            <CopyButton text={prompt} label={t("turn.sentCopy")} />
          </div>
          <pre className="max-h-64 overflow-auto rounded-md bg-chassis p-3 pr-10 font-mono text-[12px] leading-5 break-words whitespace-pre-wrap text-fg-2">
            {prompt}
          </pre>
        </div>
      )}
    </div>
  );
}

function LogBlock({ turn }: { turn: Turn }) {
  const t = useT();
  const lines = [
    ...(turn.command ? [`$ ${turn.command}`] : []),
    ...turn.stderr.map((l) => `[stderr] ${l}`),
    ...(turn.text ? [] : turn.raw),
  ];
  const text = lines.join("\n") || t("turn.noOutput");
  return (
    <div className="relative rounded-lg bg-chassis">
      <div className="absolute top-1.5 right-1.5">
        <CopyButton text={text} label={t("turn.copyLog")} />
      </div>
      <pre className="max-h-56 overflow-auto p-3 pr-10 font-mono text-[12px] leading-5 whitespace-pre-wrap break-all text-fg-2">
        {text}
      </pre>
    </div>
  );
}

/**
 * 도구 활동 한 줄. 긴 명령·경로는 한 줄로 잘리므로, 누르면 그 자리에서 전체를 펼치고 복사할 수 있다
 * (마우스를 올리면 title 로도 전체가 보인다). 덧붙은 내용이 없는 줄은 펼칠 것이 없어 글만 둔다.
 */
function ActivityRow({ act, live }: { act: Activity; live: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  // 대화 파일에 저장된 활동 이름은 저장할 때의 언어다 — 지금 언어로 바꿔 보여 준다.
  const label = relocalize(act.label, ACTIVITY_KEYS);
  const tone = live ? "text-fg" : "text-fg-3";
  if (!act.detail)
    return (
      <li className={clsx("flex gap-2", tone)}>
        <SquareTerminal aria-hidden className="mt-[3px] size-3.5 shrink-0" />
        <span className="min-w-0 break-words">{label}</span>
      </li>
    );
  return (
    <li className={clsx("flex items-start gap-1", tone)}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={open ? t("common.collapse") : t("turn.actTitle", { label, detail: act.detail })}
        className="flex min-w-0 flex-1 gap-2 rounded text-left hover:text-fg"
      >
        <SquareTerminal aria-hidden className="mt-[3px] size-3.5 shrink-0" />
        <span className={clsx("min-w-0", open ? "break-all whitespace-pre-wrap" : "truncate")}>
          {label}
          <span className={clsx("font-mono text-[12px]", open ? "text-fg-2" : live ? "text-fg-2" : "text-fg-3")}>
            {" "}
            {act.detail}
          </span>
        </span>
      </button>
      {open && (
        <span className="-my-0.5 shrink-0">
          <CopyButton text={act.detail} label={t("turn.copyAct")} />
        </span>
      )}
    </li>
  );
}

/** 앱이 턴에 남기는 경고 문구 — 저장된 대화를 다른 언어로 열어도 지금 언어로 보이게 한다 (오류는 relocalizeTurnError). */
const WARNING_KEYS: readonly MessageKey[] = ["chats.closedNote", "store.missingDirs"];

/**
 * 경고 — 무엇이 경고인지 찾아 들어가지 않아도 보이도록 첫 경고를 그 자리에 한 줄로 적는다.
 * 여러 개거나 길면 눌러서 모두 펼친다.
 */

function Warnings({ warnings: saved }: { warnings: string[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  // 앱이 붙인 경고("앱이 닫혀서 중단됨", 빠진 추가 폴더)는 저장된 언어와 상관없이 지금 언어로 바꿔 보여 준다.
  const warnings = saved.map((w) => relocalize(w, WARNING_KEYS));
  const more = warnings.length - 1;
  return (
    <div className="rounded-lg bg-warn/8 text-[12.5px] leading-5 text-warn">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={open ? t("turn.warnHide") : t("turn.warnShow")}
        className="flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left"
      >
        <TriangleAlert aria-hidden className="mt-[3px] size-3.5 shrink-0" />
        <span className="shrink-0 font-medium">
          {warnings.length > 1 ? t("turn.warningsN", { n: warnings.length }) : t("parser.warning")}
        </span>
        {open ? (
          <span className="min-w-0 flex-1" />
        ) : (
          <span className="min-w-0 flex-1 truncate">
            {warnings[0].replace(/\s+/g, " ")}
            {more > 0 && <span className="opacity-80"> {t("common.more", { n: more })}</span>}
          </span>
        )}
        <ChevronDown
          aria-hidden
          className={clsx("mt-[3px] size-3.5 shrink-0 transition-transform duration-[120ms]", open && "rotate-180")}
        />
      </button>
      {open && (
        <ul className="space-y-1.5 px-3 pb-2.5 pl-[34px]">
          {warnings.map((w, i) => (
            <li key={i} className="break-words whitespace-pre-wrap">
              {w}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export const TurnView = memo(function TurnView({
  turn,
  def,
  now,
  first,
  hidePrompt,
  best,
  onRetry,
}: {
  turn: Turn;
  def: AgentDef;
  now: number;
  /** 칸의 첫 턴이면 위 구분선이 없다. */
  first?: boolean;
  hidePrompt?: boolean;
  /** 여러 에이전트에게 물은 질문의 끝난 답변이면 '좋은 답' 표시 상태. 표시할 수 없는 턴이면 없음. */
  best?: "on" | "off";
  onRetry?: () => void;
}) {
  const t = useT();
  const [showLog, setShowLog] = useState(false);
  const [allActs, setAllActs] = useState(false);
  const running = turn.status === "running";
  const elapsed = (turn.endedAt ?? now) - turn.startedAt;
  const acts = turn.activities;
  const tail = running ? 3 : 2;
  const visibleActs = allActs ? acts : acts.slice(-tail);
  const offset = acts.length - visibleActs.length;
  const hiddenActs = Math.max(0, acts.length - tail);
  const authError = AUTH_RE.test(turn.error ?? "");
  // 아직 시작하지 못했고(명령이 뜨기 전) 이 에이전트의 작업 폴더에서 테스트가 돌고 있으면, 무엇을 기다리는지 밝힌다.
  const waitingTests = useApp((s) => running && !turn.command && agentTestPending(s, turn.agentId));

  return (
    <article className={clsx("space-y-3", !first && "mt-6 border-t border-line pt-5")}>
      {hidePrompt ? null : turn.label ? (
        // 표시말이 있는 동시 질문은 서로 검토다 (합쳐 정리하기는 한 에이전트에게만 보낸다).
        <LabelledPrompt label={turn.label} prompt={turn.prompt} icon={turn.roundId ? ReviewIcon : undefined} />
      ) : turn.roundId ? (
        <BroadcastPrompt prompt={turn.prompt} seq={turn.roundSeq} attachments={turn.attachments} />
      ) : (
        <p className="ml-auto w-fit max-w-[88%] rounded-lg bg-raised px-3 py-2 text-[14px] leading-6 whitespace-pre-wrap text-fg">
          {turn.prompt}
        </p>
      )}

      {turn.usedHistoryFallback && (
        <p className="flex items-center gap-1.5 text-xs text-fg-3">
          <History className="size-3.5" />
          {t("turn.historyFallback")}
        </p>
      )}

      {acts.length > 0 && (
        <ul
          className={clsx(
            "space-y-0.5 text-[12.5px] leading-5",
            allActs && hiddenActs > 0 && "max-h-72 overflow-y-auto pr-1",
          )}
        >
          {hiddenActs > 0 && (
            <li className="pl-[22px]">
              <button
                type="button"
                onClick={() => setAllActs((v) => !v)}
                aria-expanded={allActs}
                className="rounded text-fg-3 underline decoration-line-strong underline-offset-[3px] hover:text-fg"
              >
                {allActs ? tn("turn.actsHide", hiddenActs) : tn("turn.actsShow", hiddenActs)}
              </button>
            </li>
          )}
          {visibleActs.map((a, i) => (
            <ActivityRow key={offset + i} act={a} live={running && offset + i === acts.length - 1} />
          ))}
        </ul>
      )}

      {turn.text ? (
        <Markdown text={turn.text} streaming={running} />
      ) : running ? (
        // 커서는 글 끝에 둔다 — 스트리밍 중인 답변의 커서와 같은 자리, 같은 모양.
        <p className="flex items-center gap-2 text-[13px] text-fg-3">
          {acts.length ? t("turn.working") : waitingTests ? t("tests.turnWait") : t("turn.waiting")}
          <span className="tabular-nums">{fmtSec(elapsed)}</span>
          <span aria-hidden className="tip-live inline-block h-[15px] w-[7px] rounded-[1.5px] bg-(--agent)" />
        </p>
      ) : null}

      {turn.status === "error" && (
        <div className="flex gap-2.5 rounded-lg bg-danger/10 p-3.5">
          <CircleX className="mt-0.5 size-4 shrink-0 text-danger" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="text-[13px] leading-5 whitespace-pre-wrap break-words text-danger-fg">
              {turn.error ? relocalizeTurnError(turn.error) : t("parser.unknownError")}
            </p>
            {authError && (
              <p className="text-[13px] leading-5 text-fg-2">
                {rich("turn.authHint", {
                  program: <code className="rounded bg-raised px-1 font-mono text-[12px] text-fg">{def.program}</code>,
                  key: def.env?.length ? t("turn.authHintKey") : "",
                })}
              </p>
            )}
            <div className="flex flex-wrap gap-2 pt-1.5">
              {onRetry && (
                <Button size="sm" onClick={onRetry}>
                  <RotateCcw className="size-3.5" />
                  {t("turn.retry")}
                </Button>
              )}
              {authError && !!def.env?.length && (
                <Button size="sm" onClick={() => useApp.getState().openSettings("agents", def.id)}>
                  <KeyRound className="size-3.5" />
                  {t("turn.enterKey")}
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => setShowLog((v) => !v)} aria-expanded={showLog}>
                <ScrollText className="size-3.5" />
                {showLog ? t("turn.logHide") : t("turn.logShow")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {turn.status === "cancelled" && (
        <p className="text-[13px] text-fg-3">
          {rich("turn.stoppedAfter", { time: <span className="tabular-nums">{fmtSec(elapsed)}</span> })}
        </p>
      )}

      {/* 작업 폴더 분리로 실행한 답변이면 이 답변에서 바뀐 파일 — 답변을 읽고 바로 살펴보고 적용할 수 있게 답 바로 아래에. */}
      {turn.workspace && <TurnChanges turn={turn} def={def} />}
      {/* 그 폴더에서 돌린 테스트 — 바뀐 파일 바로 아래에 두어 "무엇을 고쳤고, 통과하는가"가 이어서 읽힌다. */}
      {turn.workspace && <TurnTestResult turn={turn} def={def} />}

      {turn.warnings.length > 0 && <Warnings warnings={turn.warnings} />}

      {!running && turn.status !== "cancelled" && (
        <footer className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs whitespace-nowrap text-fg-3 tabular-nums">
          <span>{fmtSec(elapsed)}</span>
          {turn.outputTokens != null && <span>{t("export.tokens", { n: formatNumber(turn.outputTokens) })}</span>}
          {turn.costUsd != null && turn.costUsd > 0 && <span>${turn.costUsd.toFixed(4)}</span>}
          {turn.model && <span className="min-w-0 truncate font-mono text-[12px]">{turn.model}</span>}
          <span className="-mr-1.5 ml-auto flex shrink-0 items-center gap-0.5">
            {best && turn.roundId && (
              <button
                type="button"
                aria-pressed={best === "on"}
                title={best === "on" ? t("turn.bestClear") : t("turn.bestMark")}
                onClick={() => useApp.getState().setBest(turn.roundId!, turn.agentId)}
                className={clsx(
                  "inline-flex h-6 items-center gap-1 rounded px-1.5 hover:bg-raised hover:text-fg",
                  best === "on" && "bg-raised-2 font-medium text-fg",
                )}
              >
                <Star aria-hidden className={clsx("size-3.5", best === "on" && "fill-current")} />
                {t("common.best")}
              </button>
            )}
            {turn.status !== "error" && (
              <button
                type="button"
                onClick={() => setShowLog((v) => !v)}
                aria-expanded={showLog}
                className={clsx(
                  "inline-flex h-6 items-center rounded px-1.5 hover:bg-raised hover:text-fg",
                  showLog && "bg-raised text-fg",
                )}
              >
                {t("turn.log")}
              </button>
            )}
            {turn.text && <CopyButton text={turn.text} label={t("turn.copyAnswer")} />}
          </span>
        </footer>
      )}

      {showLog && <LogBlock turn={turn} />}
    </article>
  );
});
