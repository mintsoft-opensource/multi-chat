"use client";

import { memo, useState } from "react";
import clsx from "clsx";
import { CircleX, History, KeyRound, RotateCcw, ScrollText, SquareTerminal, TriangleAlert } from "lucide-react";
import type { AgentDef } from "@/lib/agents";
import { useApp, type Turn } from "@/lib/store";
import { fmtSec } from "@/lib/useNow";
import { CopyButton, Markdown } from "./Markdown";
import { Button } from "./ui";

const AUTH_RE = /auth|login|log in|oauth|api[ _-]?key|401|unauthori[sz]ed|credential/i;

/** 모두에게 보낸 질문: 위 질문 띠에 이미 크게 나오므로 칸 안에서는 한 줄. 누르면 펼친다. */
function BroadcastPrompt({ prompt }: { prompt: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      onClick={() => setOpen((v) => !v)}
      aria-expanded={open}
      title={open ? "접기" : "펼치기"}
      className="group flex w-full items-baseline gap-2.5 rounded text-left"
    >
      <span className="shrink-0 text-xs text-fg-3">모두에게</span>
      <span
        className={clsx(
          "min-w-0 text-[13.5px] leading-5 whitespace-pre-wrap text-fg-2 group-hover:text-fg",
          !open && "line-clamp-1",
        )}
      >
        {prompt}
      </span>
    </button>
  );
}

function LogBlock({ turn }: { turn: Turn }) {
  const lines = [
    ...(turn.command ? [`$ ${turn.command}`] : []),
    ...turn.stderr.map((l) => `[stderr] ${l}`),
    ...(turn.text ? [] : turn.raw),
  ];
  const text = lines.join("\n") || "(출력 없음)";
  return (
    <div className="relative rounded-lg bg-chassis">
      <div className="absolute top-1.5 right-1.5">
        <CopyButton text={text} label="로그 복사" />
      </div>
      <pre className="max-h-56 overflow-auto p-3 pr-10 font-mono text-[12px] leading-5 whitespace-pre-wrap break-all text-fg-2">
        {text}
      </pre>
    </div>
  );
}

export const TurnView = memo(function TurnView({
  turn,
  def,
  now,
  first,
  hidePrompt,
  onRetry,
}: {
  turn: Turn;
  def: AgentDef;
  now: number;
  /** 칸의 첫 턴이면 위 구분선이 없다. */
  first?: boolean;
  hidePrompt?: boolean;
  onRetry?: () => void;
}) {
  const [showLog, setShowLog] = useState(false);
  const [showWarn, setShowWarn] = useState(false);
  const running = turn.status === "running";
  const elapsed = (turn.endedAt ?? now) - turn.startedAt;
  const acts = turn.activities;
  const visibleActs = running ? acts.slice(-3) : acts.slice(-2);
  const hiddenActs = acts.length - visibleActs.length;
  const authError = AUTH_RE.test(turn.error ?? "");

  return (
    <article className={clsx("space-y-3", !first && "mt-6 border-t border-line pt-5")}>
      {hidePrompt ? null : turn.roundId ? (
        <BroadcastPrompt prompt={turn.prompt} />
      ) : (
        <p className="ml-auto w-fit max-w-[88%] rounded-lg bg-raised px-3 py-2 text-[14px] leading-6 whitespace-pre-wrap text-fg">
          {turn.prompt}
        </p>
      )}

      {turn.usedHistoryFallback && (
        <p className="flex items-center gap-1.5 text-xs text-fg-3">
          <History className="size-3.5" />
          세션을 이어갈 수 없어 이전 대화를 함께 보냈습니다
        </p>
      )}

      {acts.length > 0 && (
        <ul className="space-y-0.5 text-[12.5px] leading-5">
          {hiddenActs > 0 && <li className="pl-[22px] text-fg-3">앞선 활동 {hiddenActs}개</li>}
          {visibleActs.map((a, i) => {
            const live = running && i === visibleActs.length - 1;
            return (
              <li key={acts.length - visibleActs.length + i} className={clsx("flex gap-2", live ? "text-fg" : "text-fg-3")}>
                <SquareTerminal className="mt-[3px] size-3.5 shrink-0" />
                <span className="truncate">
                  {a.label}
                  {a.detail && <span className={clsx("font-mono text-[12px]", live ? "text-fg-2" : "text-fg-3")}> {a.detail}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {turn.text ? (
        <Markdown text={turn.text} streaming={running} />
      ) : running ? (
        // 커서는 글 끝에 둔다 — 스트리밍 중인 답변의 커서와 같은 자리, 같은 모양.
        <p className="flex items-center gap-2 text-[13px] text-fg-3">
          {acts.length ? "작업 중" : "첫 출력을 기다리는 중"}
          <span className="tabular-nums">{fmtSec(elapsed)}</span>
          <span aria-hidden className="tip-live inline-block h-[15px] w-[7px] rounded-[1.5px] bg-(--agent)" />
        </p>
      ) : null}

      {turn.status === "error" && (
        <div className="flex gap-2.5 rounded-lg bg-danger/10 p-3.5">
          <CircleX className="mt-0.5 size-4 shrink-0 text-danger" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="text-[13px] leading-5 whitespace-pre-wrap break-words text-danger-fg">
              {turn.error || "알 수 없는 오류"}
            </p>
            {authError && (
              <p className="text-[13px] leading-5 text-fg-2">
                터미널에서 <code className="rounded bg-raised px-1 font-mono text-[12px] text-fg">{def.program}</code>을(를)
                실행해 로그인하거나{def.env?.length ? " API 키를 넣은" : ""} 뒤 다시 시도하세요.
              </p>
            )}
            <div className="flex flex-wrap gap-2 pt-1.5">
              {onRetry && (
                <Button size="sm" onClick={onRetry}>
                  <RotateCcw className="size-3.5" />
                  다시 시도
                </Button>
              )}
              {authError && !!def.env?.length && (
                <Button size="sm" onClick={() => useApp.getState().openSettings("agents", def.id)}>
                  <KeyRound className="size-3.5" />
                  API 키 입력
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => setShowLog((v) => !v)} aria-expanded={showLog}>
                <ScrollText className="size-3.5" />
                {showLog ? "로그 닫기" : "로그 보기"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {turn.status === "cancelled" && (
        <p className="text-[13px] text-fg-3">
          중지했습니다 <span className="tabular-nums">{fmtSec(elapsed)}</span>
        </p>
      )}

      {!running && turn.status !== "cancelled" && (
        <footer className="flex items-center gap-3 text-xs whitespace-nowrap text-fg-3 tabular-nums">
          <span>{fmtSec(elapsed)}</span>
          {turn.outputTokens != null && <span>{turn.outputTokens.toLocaleString()} 토큰</span>}
          {turn.costUsd != null && turn.costUsd > 0 && <span>${turn.costUsd.toFixed(4)}</span>}
          {turn.model && <span className="min-w-0 truncate font-mono text-[12px]">{turn.model}</span>}
          <span className="-mr-1.5 ml-auto flex shrink-0 items-center gap-0.5">
            {turn.warnings.length > 0 && (
              <button
                type="button"
                onClick={() => setShowWarn((v) => !v)}
                aria-expanded={showWarn}
                className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-warn hover:bg-raised"
              >
                <TriangleAlert className="size-3.5" />
                경고 {turn.warnings.length}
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
                로그
              </button>
            )}
            {turn.text && <CopyButton text={turn.text} label="답변 복사" />}
          </span>
        </footer>
      )}

      {showWarn && (
        <ul className="space-y-1 rounded-lg bg-warn/8 p-3 text-[12.5px] leading-5 text-warn">
          {turn.warnings.map((w) => (
            <li key={w} className="break-words whitespace-pre-wrap">
              {w}
            </li>
          ))}
        </ul>
      )}
      {showLog && <LogBlock turn={turn} />}
    </article>
  );
});
