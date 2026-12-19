"use client";

import { useMemo, useState, type CSSProperties } from "react";
import clsx from "clsx";
import { ArrowLeftRight, Star, X } from "lucide-react";
import type { AgentDef } from "@/lib/agents";
import { diffAnswers, type DiffRow, type DiffSeg } from "@/lib/diff";
import { tn, useT } from "@/lib/i18n";
import { isFinished, roundTurn } from "@/lib/race";
import { useApp, type CompareTarget, type Round, type Turn } from "@/lib/store";
import { fmtSec } from "@/lib/useNow";
import { oneLine } from "./projectFormat";
import { AgentTip, Button, Dialog, IconButton, rovingKeyDown } from "./ui";

type Side = "left" | "right";

/**
 * 한쪽 답변의 머리줄 — 어느 에이전트의 답을 놓을지 고르는 자리이기도 하다.
 * 반대쪽에 놓인 에이전트를 고르면 좌우가 바뀐다 (같은 답을 양쪽에 놓지 않는다).
 */
function SideHead({
  side,
  options,
  current,
  turn,
  round,
  onPick,
}: {
  side: Side;
  options: AgentDef[];
  current: string;
  turn: Turn;
  round: Round;
  onPick: (id: string) => void;
}) {
  const t = useT();
  const best = round.best === current;
  return (
    <div className={clsx("flex min-w-0 items-start gap-2 py-2 pr-2 pl-3", side === "right" && "border-l border-line")}>
      <div
        role="radiogroup"
        aria-label={side === "left" ? t("diff.leftPick") : t("diff.rightPick")}
        // 방향키로 고르고, Tab 으로는 고른 하나에만 들어온다 (라디오 묶음).
        onKeyDown={(e) => rovingKeyDown(e, '[role="radio"]', true)}
        className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
      >
        {options.map((a) => {
          const on = a.id === current;
          return (
            <button
              key={a.id}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              onClick={() => onPick(a.id)}
              className={clsx(
                "flex h-7 min-w-0 items-center gap-1.5 rounded-md pr-2.5 pl-2 text-[13px] transition-colors duration-[120ms]",
                on ? "bg-raised-2 font-medium text-fg" : "text-fg-3 hover:bg-raised hover:text-fg",
              )}
            >
              <AgentTip color={a.color} hollow={!on} />
              <span className="truncate">{a.name}</span>
              {on && (
                <span className="text-xs font-normal text-fg-3 tabular-nums">
                  {fmtSec((turn.endedAt ?? turn.startedAt) - turn.startedAt)}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <button
        type="button"
        aria-pressed={best}
        title={best ? t("turn.bestClear") : t("diff.bestMark")}
        onClick={() => useApp.getState().setBest(round.id, current)}
        className={clsx(
          "inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap transition-colors duration-[120ms]",
          best ? "bg-raised-2 font-medium text-fg" : "text-fg-3 hover:bg-raised hover:text-fg",
        )}
      >
        <Star aria-hidden className={clsx("size-3.5", best && "fill-current")} />
        {t("common.best")}
      </button>
    </div>
  );
}

/**
 * 한 줄의 한쪽. 이쪽 답변에만 있는 말은 그 에이전트의 색을 옅게 깐다 (칸 전체 = 다른 줄, 짙은 조각 = 다른 낱말).
 * 반대쪽에 맞는 줄이 없으면 빈 칸을 한 단계 어둡게 둔다. 가장자리 띠나 밑줄은 쓰지 않는다.
 */
function Cell({ segs, side, diff }: { segs: DiffSeg[] | null; side: Side; diff: boolean }) {
  return (
    <div
      className={clsx(
        "min-h-6 min-w-0 px-4 break-words whitespace-pre-wrap",
        side === "left" ? "[--agent:var(--l)]" : "border-l border-line [--agent:var(--r)]",
        segs === null
          ? "bg-chassis/55"
          : diff
            ? "bg-[color-mix(in_srgb,var(--agent)_9%,transparent)] text-fg"
            : "text-fg-2",
      )}
    >
      {segs?.map((s, i) =>
        s.mark ? (
          <mark
            key={i}
            className="rounded-[3px] bg-[color-mix(in_srgb,var(--agent)_36%,transparent)] box-decoration-clone py-px text-fg"
          >
            {s.text}
          </mark>
        ) : (
          s.text
        ),
      )}
    </div>
  );
}

/** "다른 곳만"을 켜면 이어지는 같은 줄들을 한 줄로 접는다. */
type Block = { kind: "row"; row: DiffRow; key: number } | { kind: "fold"; lines: number; key: number };

function toBlocks(rows: DiffRow[], onlyDiff: boolean): Block[] {
  if (!onlyDiff) return rows.map((row, key) => ({ kind: "row", row, key }));
  const out: Block[] = [];
  let run = 0;
  let lines = 0;
  rows.forEach((row, key) => {
    if (row.kind === "same") {
      run++;
      if (row.left?.some((s) => s.text.trim())) lines++;
      return;
    }
    if (run) out.push({ kind: "fold", lines, key: key - run });
    run = lines = 0;
    out.push({ kind: "row", row, key });
  });
  if (run) out.push({ kind: "fold", lines, key: rows.length - run });
  return out;
}

function Body({ target, visible, onClose }: { target: CompareTarget; visible: AgentDef[]; onClose: () => void }) {
  const t = useT();
  const round = useApp((s) => s.rounds.find((r) => r.id === target.roundId));
  const conversations = useApp((s) => s.conversations);
  const [onlyDiff, setOnlyDiff] = useState(false);
  const { openCompare } = useApp.getState();

  const answer = (id: string) => (round ? roundTurn(conversations[id], round.id) : undefined);
  // 고를 수 있는 것은 화면에 칸이 보이는 에이전트의 끝난 답변 — 질문 띠가 센 것과 같다.
  const options = visible.filter((a) => round?.agentIds.includes(a.id) && isFinished(answer(a.id)));
  const leftDef = options.find((a) => a.id === target.left);
  const rightDef = options.find((a) => a.id === target.right);
  const leftTurn = leftDef && answer(leftDef.id);
  const rightTurn = rightDef && answer(rightDef.id);
  const leftText = leftTurn?.text;
  const rightText = rightTurn?.text;
  const diff = useMemo(
    () => (leftText != null && rightText != null ? diffAnswers(leftText, rightText) : null),
    [leftText, rightText],
  );
  const blocks = useMemo(() => (diff ? toBlocks(diff.rows, onlyDiff) : []), [diff, onlyDiff]);

  const head = (
    <header className="flex shrink-0 items-start gap-3 border-b border-line py-3 pr-3 pl-5">
      <div className="min-w-0 flex-1">
        <h2 id="diff-title" className="text-[15px] leading-6 font-semibold text-fg">
          {t("stage.compare")}
        </h2>
        {round && (
          <p title={round.prompt} className="truncate text-[13px] leading-5 text-fg-3">
            {oneLine(round.prompt, 200)}
          </p>
        )}
      </div>
      <IconButton label={t("common.close")} onClick={onClose}>
        <X />
      </IconButton>
    </header>
  );

  if (!round || !leftDef || !rightDef || !leftTurn || !rightTurn || !diff)
    return (
      <>
        {head}
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
          <p className="max-w-[44ch] text-[14px] leading-6 break-keep text-fg-2">{t("diff.gone")}</p>
          <Button onClick={onClose}>{t("common.close")}</Button>
        </div>
      </>
    );

  const pick = (side: Side, id: string) => {
    const other = side === "left" ? target.right : target.left;
    if (id === other) openCompare({ roundId: round.id, left: target.right, right: target.left });
    else openCompare({ ...target, [side]: id });
  };
  const { stats } = diff;
  const identical = stats.changed + stats.leftOnly + stats.rightOnly === 0;
  const vars = { "--l": leftDef.color, "--r": rightDef.color } as CSSProperties;

  return (
    <>
      {head}
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line py-1.5 pr-3 pl-5 text-xs leading-[18px] text-fg-3">
        {identical ? (
          <p className="text-fg-2">{t("diff.identical")}</p>
        ) : (
          <p className="flex flex-wrap items-center gap-x-3 tabular-nums">
            <span className="text-fg-2">{t("diff.overlap", { p: Math.round(stats.similarity * 100) })}</span>
            <span>{t("diff.same", { n: stats.same })}</span>
            <span>{t("diff.changed", { n: stats.changed })}</span>
            <span>{t("diff.leftOnly", { n: stats.leftOnly })}</span>
            <span>{t("diff.rightOnly", { n: stats.rightOnly })}</span>
          </p>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-pressed={onlyDiff}
            disabled={identical}
            title={t("diff.onlyDiffTitle")}
            onClick={() => setOnlyDiff((v) => !v)}
            className={clsx(
              "inline-flex h-7 items-center rounded-md px-2 text-xs transition-colors duration-[120ms]",
              identical
                ? "cursor-not-allowed text-fg-4"
                : onlyDiff
                  ? "bg-raised-2 font-medium text-fg"
                  : "text-fg-2 hover:bg-raised hover:text-fg",
            )}
          >
            {t("diff.onlyDiff")}
          </button>
          <button
            type="button"
            title={t("diff.swapTitle")}
            onClick={() => openCompare({ roundId: round.id, left: target.right, right: target.left })}
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-fg-2 transition-colors duration-[120ms] hover:bg-raised hover:text-fg"
          >
            <ArrowLeftRight aria-hidden className="size-3.5" />
            {t("diff.swap")}
          </button>
        </span>
      </div>

      <div className="grid shrink-0 grid-cols-2 border-b border-line">
        <SideHead
          side="left"
          options={options}
          current={leftDef.id}
          turn={leftTurn}
          round={round}
          onPick={(id) => pick("left", id)}
        />
        <SideHead
          side="right"
          options={options}
          current={rightDef.id}
          turn={rightTurn}
          round={round}
          onPick={(id) => pick("right", id)}
        />
      </div>

      <div
        role="region"
        aria-label={t("diff.regionAria", { left: leftDef.name, right: rightDef.name })}
        tabIndex={0}
        style={vars}
        className="min-h-0 flex-1 overflow-y-auto bg-screen text-[13.5px] leading-6 focus-visible:outline-offset-[-2px]"
      >
        <div className="py-2">
          {blocks.map((b) =>
            b.kind === "fold" ? (
              b.lines > 0 && (
                <p key={b.key} className="my-1 bg-chassis/55 py-0.5 text-center text-xs text-fg-3">
                  {tn("diff.folded", b.lines)}
                </p>
              )
            ) : (
              <div key={b.key} className="grid grid-cols-2">
                <Cell segs={b.row.left} side="left" diff={b.row.kind === "diff"} />
                <Cell segs={b.row.right} side="right" diff={b.row.kind === "diff"} />
              </div>
            ),
          )}
        </div>
        {diff.clipped && <p className="border-t border-line px-5 py-2.5 text-xs text-fg-3">{t("diff.clipped")}</p>}
      </div>

      <footer className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-t border-line px-5 py-2 text-xs leading-[18px] text-fg-3">
        <span className="flex items-center gap-2">
          <span
            aria-hidden
            style={vars}
            className="h-3 w-5 rounded-[3px] bg-[color-mix(in_srgb,var(--l)_36%,transparent)]"
          />
          {t("diff.onlyIn", { name: leftDef.name })}
        </span>
        <span className="flex items-center gap-2">
          <span
            aria-hidden
            style={vars}
            className="h-3 w-5 rounded-[3px] bg-[color-mix(in_srgb,var(--r)_36%,transparent)]"
          />
          {t("diff.onlyIn", { name: rightDef.name })}
        </span>
        <span className="ml-auto">{t("diff.footnote")}</span>
      </footer>
    </>
  );
}

/** "차이 보기" — 한 질문에 대한 두 에이전트의 답변을 나란히 놓고 다른 곳을 표시한다. */
export function DiffDialog({ visible }: { visible: AgentDef[] }) {
  const target = useApp((s) => s.compare);
  const close = () => useApp.getState().openCompare(null);
  return (
    <Dialog
      open={!!target}
      onClose={close}
      labelledBy="diff-title"
      className="flex h-[min(800px,calc(100vh-48px))] w-[min(1160px,calc(100vw-48px))] flex-col"
    >
      {target && <Body target={target} visible={visible} onClose={close} />}
    </Dialog>
  );
}
