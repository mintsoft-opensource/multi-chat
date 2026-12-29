"use client";

import { useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ChevronDown,
  CircleCheck,
  CircleDashed,
  FileDiff,
  FileX,
  FolderInput,
  LoaderCircle,
  Split,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import { create } from "zustand";
import { allAgents, type AgentDef } from "@/lib/agents";
import { formatNumber, relocalize, t as tr, tn, useT, type MessageKey } from "@/lib/i18n";
import { roundTurn } from "@/lib/race";
import { appliedPaths, useApp, type FileChange, type Turn, type TurnWorkspace } from "@/lib/store";
import { WORKSPACE_SKIP_LIMIT } from "@/lib/tools";
import { formatBytes } from "./Attachments";
import { applyProgress } from "./changePick";
import { fullTime, shortPath, shortTime } from "./projectFormat";
import { Button } from "./ui";

/**
 * 작업 폴더 분리로 실행한 답변의 "바뀐 내용" — 답변 아래의 요약(TurnChanges), 칸 머리줄의 한 조각(PanelChanges),
 * 원래 폴더에 적용하는 단추(ApplyControl), 적용에서 빠진 큰 파일 안내(SkippedNote).
 * 자세한 차이는 "변경 보기" 대화상자(ChangesDialog)가 보여 준다.
 * 색은 더한 줄(+)과 지운 줄(−)의 숫자에만 쓴다 — 면이나 가장자리에는 싣지 않는다.
 */

/** 두 에이전트의 결과를 견줄 파일. */
export interface FileCompare {
  path: string;
  left: string;
  right: string;
}

/**
 * 답변 하나의 변경(path = 처음에 옮겨 갈 파일), 또는 한 질문의 변경 견주기(표, compare 가 있으면 그 파일의 두 결과).
 */
export type ChangesTarget =
  | { agentId: string; turnId: string; path?: string }
  | { roundId: string; compare?: FileCompare };

/** 열려 있는 "변경 보기". 화면 상태라 스토어가 아니라 여기 둔다. */
export const useChangesTarget = create<{ target: ChangesTarget | null }>(() => ({ target: null }));
export const openChanges = (target: ChangesTarget | null) => useChangesTarget.setState({ target });

/** 턴에 남은 오류 글(저장할 때의 언어)을 지금 언어로 바꿀 때 쓰는 키. */
const WS_ERROR_KEYS: readonly MessageKey[] = ["store.wsGone", "store.wsCaptureFailed", "chats.wsInterrupted"];

export const workspaceError = (error: string | undefined) =>
  error ? relocalize(error, WS_ERROR_KEYS) : tr("changes.failed");

export type ChangeState = "running" | "pending" | "failed" | "none" | "changed";

/**
 * 그 답변의 변경이 지금 어떤 상태인지. 작업 폴더 분리로 실행하지 않은 답변이면 null.
 * running = 아직 답하는 중, pending = 끝나서 바뀐 내용을 확인하는 중, failed = 확인하지 못함,
 * none = 바뀐 파일 없음, changed = 바뀐 파일 있음.
 */
export function changeState(turn: Turn | undefined): ChangeState | null {
  const ws = turn?.workspace;
  if (!turn || !ws) return null;
  if (turn.status === "running") return "running";
  if (ws.pending) return "pending";
  if (!ws.head) return "failed";
  return ws.files?.length ? "changed" : "none";
}

/** 그 질문에서 견줄 변경이 있는지 — 파일을 바꾼 에이전트가 둘 이상. */
export function canCompareChanges(
  s: Pick<ReturnType<typeof useApp.getState>, "rounds" | "conversations">,
  roundId: string,
): boolean {
  const ids = s.rounds.find((r) => r.id === roundId)?.agentIds ?? [];
  return ids.filter((id) => changeState(roundTurn(s.conversations[id], roundId)) === "changed").length > 1;
}

/** 바뀐 파일 수와 더한 줄·지운 줄의 합 (바이너리는 줄 수가 없어 0 으로 센다). */
export function changeTotals(files: readonly FileChange[] | undefined) {
  let added = 0;
  let removed = 0;
  for (const f of files ?? []) {
    added += f.added ?? 0;
    removed += f.removed ?? 0;
  }
  return { count: files?.length ?? 0, added, removed };
}

/** +더한 줄 −지운 줄. 줄 수가 없으면(바이너리뿐) 아무것도 그리지 않고, 한쪽이 0 이면 그쪽은 색을 뺀다. */
export function ChangeStat({ added, removed, className }: { added: number; removed: number; className?: string }) {
  if (!added && !removed) return null;
  return (
    <span className={clsx("inline-flex shrink-0 items-baseline gap-1.5 font-mono text-[12px] tabular-nums", className)}>
      <span className={added ? "text-ok" : "text-fg-3"}>+{formatNumber(added)}</span>
      <span className={removed ? "text-danger-fg" : "text-fg-3"}>−{formatNumber(removed)}</span>
    </span>
  );
}

/** 저장된 기록의 모양이 틀려도 화면이 깨지지 않게 — 글 목록일 때만 쓴다. */
const skippedPaths = (paths: readonly string[] | undefined): string[] =>
  Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string" && p !== "") : [];

/** "50 MB보다 큰 새 파일 N개는 원래 폴더에 적용되지 않습니다". 빠진 파일이 없으면 "". */
export function skippedSummary(paths: readonly string[] | undefined): string {
  const n = skippedPaths(paths).length;
  return n ? tn("changes.skipped", n) : "";
}

/** 펼쳤을 때 적는 경로 수 — 넘치면 "외 N개"로 줄인다 (전부는 title 에 있다). */
const SKIPPED_SHOWN = 8;

/**
 * 적용에서 빠진 큰 새 파일 안내 — 에이전트가 만든 아주 큰 파일은 변경 기록에 넣지 않아 원래 폴더로 가지 않는다.
 * 조용한 한 줄로 적고, 누르면 어떤 파일인지와 어디에 남아 있는지를 편다. 빠진 파일이 없으면 아무것도 그리지 않는다.
 */
export function SkippedNote({ paths: raw, className }: { paths: readonly string[] | undefined; className?: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const paths = skippedPaths(raw);
  if (!paths.length) return null;
  const shown = paths.slice(0, SKIPPED_SHOWN);
  return (
    <div className={clsx("min-w-0 text-xs leading-5 text-fg-3", className)}>
      <button
        type="button"
        aria-expanded={open}
        title={paths.join("\n")}
        onClick={() => setOpen((v) => !v)}
        // 포커스 테두리가 글에 붙지 않게 안쪽으로 조금 띄우고, 그만큼 밖으로 당겨 줄을 맞춘다.
        className="-mx-1 flex max-w-[calc(100%+8px)] items-start gap-2 rounded px-1 text-left break-keep text-balance transition-colors duration-[120ms] hover:text-fg-2"
      >
        <FileX aria-hidden className="mt-[3px] size-3.5 shrink-0" />
        <span className="min-w-0">
          {skippedSummary(paths)}
          <ChevronDown
            aria-hidden
            className={clsx("ml-1 inline size-3.5 align-[-2px] transition-transform duration-[120ms]", open && "rotate-180")}
          />
        </span>
      </button>
      {open && (
        <div className="mt-1 pl-[22px]">
          <ul className="font-mono text-[12px] text-fg-2">
            {shown.map((p) => (
              <li key={p} className="[overflow-wrap:anywhere]">
                {p}
              </li>
            ))}
          </ul>
          {paths.length > shown.length && <p>{t("common.more", { n: paths.length - shown.length })}</p>}
          <p className="mt-1 break-keep">{tn("changes.skippedWhere", paths.length, { limit: formatBytes(WORKSPACE_SKIP_LIMIT) })}</p>
        </div>
      )}
    </div>
  );
}

/**
 * "원래 폴더에 적용" — 누르면 그 자리에서 한 번 더 묻고(어디에 무엇을), 적용한 뒤에는 언제 적용했는지를 남긴다.
 * 답변 아래 요약과 "변경 보기" 대화상자 양쪽에 놓인다.
 * paths 를 주면 그 가운데 아직 적용하지 않은 파일만 적용한다 ("선택한 N개 적용" — 대화상자에서 파일을 골랐을 때).
 * 없으면 아직 적용하지 않은 파일 전부. 일부만 적용한 턴은 "5개 중 3개 적용함"과 남은 파일을 적용하는 단추를 함께 보인다
 * (infoLast = 그 글을 단추 뒤에 둔다).
 * 적용한 것이 있으면 "적용 되돌리기"도 함께 둔다 — 같은 자리에서 한 번 묻고, 그 턴에서 적용한 파일을 모두 걷어낸다.
 * fallbackFocusId = 적용·취소 뒤에 돌아갈 단추가 없거나 꺼져 있을 때 포커스를 넘길 요소의 id (대화상자의 "모두 고르기").
 */
export function ApplyControl({
  turn,
  name,
  paths,
  infoLast,
  fallbackFocusId,
  className,
}: {
  turn: Turn;
  name: string;
  paths?: readonly string[];
  infoLast?: boolean;
  fallbackFocusId?: string;
  className?: string;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState<"apply" | "undo" | null>(null);
  const [busy, setBusy] = useState(false);
  const start = useRef<HTMLButtonElement>(null);
  /** 적용한 결과를 적은 글 ("원래 폴더에 적용함" · "N개 중 M개 적용함") — 포커스가 갈 단추가 없을 때 여기로 보낸다. */
  const note = useRef<HTMLParagraphElement>(null);
  const ws = turn.workspace;
  /** 같은 질문의 다른 답에서 이미 적용한 파일과 겹치면 "이름, 이름" — 두 답이 섞이기 전에 확인 줄에서 알린다. */
  const overlap = useApp((s) => {
    if (confirming !== "apply" || !ws || !turn.roundId) return "";
    const mine = new Set(applyProgress(ws).rest.filter((p) => !paths || paths.includes(p)));
    return Object.entries(s.conversations)
      .filter(
        ([id, c]) =>
          id !== turn.agentId &&
          c.turns.some(
            (x) => x.roundId === turn.roundId && x.workspace && appliedPaths(x.workspace).some((p) => mine.has(p)),
          ),
      )
      .map(([id]) => allAgents(s.settings.custom).find((a) => a.id === id)?.name ?? id)
      .join(", ");
  });
  if (!ws) return null;
  const { total, done, rest } = applyProgress(ws);
  // 이번에 적용할 파일 — 이미 적용한 파일은 다시 보내지 않는다.
  const todo = paths ? rest.filter((p) => paths.includes(p)) : rest;
  const count = todo.length;

  /**
   * 묻는 줄을 접고, 사라진 단추 대신 처음의 적용 단추로 포커스를 돌려준다. 그 단추가 없거나(전부 적용함) 꺼져 있으면
   * (고른 파일이 남지 않음) 포커스가 갈 곳을 잃지 않게 넘겨받은 자리(fallbackFocusId)로, 그것도 없으면 결과 글로 보낸다.
   */
  const back = () => {
    setConfirming(null);
    requestAnimationFrame(() => {
      const button = start.current;
      if (button && !button.disabled) return button.focus();
      const fallback = fallbackFocusId ? document.getElementById(fallbackFocusId) : null;
      (fallback ?? note.current)?.focus();
    });
  };
  const undo = confirming === "undo";
  const run = async () => {
    setBusy(true);
    // 결과(성공·충돌 등)는 스토어가 알림으로 알린다. 턴에 적용한 파일이 남거나 빠져 아래의 상태로 바뀐다.
    const { applyWorkspace, undoApply } = useApp.getState();
    if (undo) await undoApply(turn.agentId, turn.id);
    else await applyWorkspace(turn.agentId, turn.id, paths ? todo : undefined);
    setBusy(false);
    back();
  };

  if (confirming)
    return (
      <div
        role="group"
        aria-label={t(undo ? "changes.undo" : "changes.apply")}
        data-own-escape
        onKeyDown={(e) => {
          if (e.key !== "Escape" || busy) return;
          e.stopPropagation();
          back();
        }}
        className={clsx("flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-2", className)}
      >
        <p className="min-w-0 flex-1 text-[13px] leading-5 break-keep text-fg">
          {undo ? tn("changes.undoConfirm", done, { name }) : tn("changes.applyConfirm", count, { name })}
          {undo && <span className="block text-xs text-fg-2">{t("changes.undoNote")}</span>}
          {overlap && <span className="block text-warn">{t("changes.applyOverlap", { names: overlap })}</span>}
          <span title={ws.source} className="block truncate font-mono text-[12px] text-fg-3">
            {shortPath(ws.source, 56)}
          </span>
        </p>
        <span className="flex shrink-0 gap-1.5">
          <Button size="sm" variant="primary" autoFocus disabled={busy} onClick={() => void run()}>
            {busy && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
            {t(undo ? (busy ? "changes.undoing" : "common.undo") : busy ? "changes.applying" : "changes.applyDo")}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={back}>
            {t("common.cancel")}
          </Button>
        </span>
      </div>
    );

  const undoButton = done > 0 && ws.head && (
    <Button size="sm" variant="ghost" onClick={() => setConfirming("undo")}>
      <Undo2 aria-hidden className="size-3.5" />
      {t("changes.undo")}
    </Button>
  );
  // 다 적용했는지는 적용한 파일 목록(appliedPaths)으로만 가린다 — 적용 시각은 일부만 적용해도 남으므로 글에만 쓴다.
  if (!rest.length && (total > 0 || ws.appliedAt))
    return (
      <span className="flex flex-wrap items-center gap-x-1">
      <p
        ref={note}
        tabIndex={-1}
        title={ws.appliedAt ? fullTime(ws.appliedAt) : undefined}
        // 적용한 뒤 포커스를 받는 글 — 누르는 것이 아니라서 테두리 대신, 키보드로 왔을 때 글에 옅은 밑줄을 긋는다.
        className="inline-flex min-h-7 shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-fg-2 tabular-nums outline-none focus-visible:underline focus-visible:decoration-fg-3 focus-visible:underline-offset-[3px]"
      >
        <CircleCheck aria-hidden className="size-3.5 shrink-0 text-ok" />
        {ws.appliedAt ? t("changes.applied", { time: shortTime(ws.appliedAt) }) : t("changes.appliedMark")}
      </p>
      {undoButton}
      </span>
    );

  const ready = !ws.pending && !!ws.head && count > 0;
  return (
    <>
      {done > 0 && (
        <p
          ref={note}
          tabIndex={-1}
          title={ws.appliedAt ? fullTime(ws.appliedAt) : undefined}
          className={clsx(
            "inline-flex min-h-7 shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-fg-2 tabular-nums outline-none focus-visible:underline focus-visible:decoration-fg-3 focus-visible:underline-offset-[3px]",
            infoLast && "order-last",
          )}
        >
          <CircleCheck aria-hidden className="size-3.5 shrink-0 text-ok" />
          {ws.appliedAt
            ? t("changes.appliedSome", { n: done, total, time: shortTime(ws.appliedAt) })
            : t("changes.appliedCount", { n: done, total })}
        </p>
      )}
      <Button
        ref={start}
        size="sm"
        disabled={!ready}
        title={ws.pending ? t("changes.pending") : paths && !count ? t("changes.pickNone") : undefined}
        onClick={() => setConfirming("apply")}
      >
        <FolderInput aria-hidden className="size-3.5" />
        {paths ? tn("changes.applySelected", count) : done > 0 ? tn("changes.applyRest", count) : t("changes.apply")}
      </Button>
      {undoButton}
    </>
  );
}

/**
 * 파일 수 조각의 앞 그림과 글 — 전부 적용했으면 ✓ 와 "파일 N개", 일부만 적용했으면 "3/5 적용", 아니면 "파일 N개".
 * 칸 머리줄의 조각(PanelChanges)과 "변경 보기"의 에이전트 칩이 함께 쓴다.
 * narrow = 좁은 칸(@container/panel)에서는 숫자만 남긴다. idle = 적용한 것이 없을 때 앞에 둘 그림.
 */
export function AppliedCount({
  ws,
  narrow,
  idle,
}: {
  ws: Pick<TurnWorkspace, "files" | "applied" | "appliedAt">;
  narrow?: boolean;
  idle?: ReactNode;
}) {
  const t = useT();
  const { total, done } = applyProgress(ws);
  const some = done > 0 && done < total;
  return (
    <>
      {some ? (
        // 가장 좁은 칸에서는 "2/4"만으로 일부 적용임이 읽히므로 그림을 뺀다 (에이전트 이름이 잘리지 않게).
        <CircleDashed
          aria-hidden
          className={clsx("size-3.5 shrink-0 text-fg-3", narrow && "@max-[400px]/panel:hidden")}
        />
      ) : done > 0 ? (
        <>
          <CircleCheck aria-hidden className="size-3.5 shrink-0 text-ok" />
          <span className="sr-only">{t("changes.appliedMark")}</span>
        </>
      ) : (
        idle
      )}
      <span className={narrow ? "@max-[440px]/panel:sr-only" : undefined}>
        {some ? t("changes.appliedCount", { n: done, total }) : tn("changes.filesShort", total)}
      </span>
      {narrow && (
        <span aria-hidden className="hidden @max-[440px]/panel:inline">
          {some ? `${formatNumber(done)}/${formatNumber(total)}` : formatNumber(total)}
        </span>
      )}
    </>
  );
}

/**
 * 답변 아래의 변경 요약 — 확인 중 · 확인 실패 · 바뀐 파일 없음 · 파일 N개(+더한 줄 −지운 줄)와 두 동작.
 * 바뀐 파일이 있을 때만 한 단계 밝은 면에 올린다. 나머지 상태는 한 줄 글이다.
 */
export function TurnChanges({ turn, def }: { turn: Turn; def: AgentDef }) {
  const t = useT();
  const state = changeState(turn);
  const ws = turn.workspace;
  if (!ws || !state || state === "running") return null;

  if (state === "pending")
    return (
      <p role="status" className="flex items-center gap-2 text-[13px] text-fg-3">
        <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />
        {t("changes.pending")}
      </p>
    );
  if (state === "failed")
    return (
      <p className="flex gap-2 rounded-lg bg-warn/8 px-3 py-2 text-[12.5px] leading-5 break-words text-warn">
        <TriangleAlert aria-hidden className="mt-[3px] size-3.5 shrink-0" />
        <span className="min-w-0">{workspaceError(ws.error)}</span>
      </p>
    );
  if (state === "none")
    return (
      <div className="space-y-1.5">
        <p className="flex items-center gap-2 text-[13px] text-fg-3">
          <Split aria-hidden className="size-3.5 shrink-0" />
          {t("changes.none")}
        </p>
        {/* 큰 새 파일만 만든 턴 — 기록된 변경은 없어도 그 파일이 적용되지 않는다는 것은 알린다. */}
        <SkippedNote paths={ws.skipped} />
      </div>
    );

  const files = ws.files ?? [];
  const { count, added, removed } = changeTotals(files);
  const head = files.slice(0, 3);
  return (
    <section
      aria-label={t("changes.aria", { name: def.name })}
      className="flex gap-2.5 rounded-lg bg-raised px-3 py-2.5"
    >
      <Split aria-hidden className="mt-0.5 size-4 shrink-0 text-fg-3" />
      {/* 칸이 좁든 넓든 같은 차례로 쌓는다: 얼마나 바뀌었나 → 어떤 파일인가 → 살펴보고 적용하기. */}
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-2.5 text-[13px] leading-5 font-medium whitespace-nowrap text-fg">
          {tn("changes.files", count)}
          <ChangeStat added={added} removed={removed} />
        </p>
        <p title={files.map((f) => f.path).join("\n")} className="truncate font-mono text-[12px] leading-5 text-fg-3">
          {head.map((f) => f.path).join(", ")}
          {count > head.length && <span className="font-sans"> {t("common.more", { n: count - head.length })}</span>}
        </p>
        {/* 적용하기 전에 읽히도록 단추 위에 둔다. */}
        <SkippedNote paths={ws.skipped} className="mt-1" />
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-2">
          <Button size="sm" onClick={() => openChanges({ agentId: turn.agentId, turnId: turn.id })}>
            <FileDiff aria-hidden className="size-3.5" />
            {t("changes.view")}
          </Button>
          <ApplyControl turn={turn} name={def.name} infoLast className="basis-full" />
        </div>
      </div>
    </section>
  );
}

/**
 * 칸 머리줄의 변경 한 조각 — 칸을 나란히 놓고 훑으면 누가 얼마나 고쳤는지 견줄 수 있다 (예: 파일 4개 +54 −4).
 * 누르면 "변경 보기"가 열린다. 좁은 칸에서는 "파일 N개"를 숫자만 남긴다 (칸이 @container/panel).
 */
export function PanelChanges({ turn }: { turn: Turn | undefined }) {
  const t = useT();
  const state = changeState(turn);
  const ws = turn?.workspace;
  if (!turn || !ws || !state || state === "running") return null;
  const quiet = "flex shrink-0 items-center gap-1 text-xs whitespace-nowrap";

  if (state === "pending")
    return (
      <span role="status" className={clsx(quiet, "text-fg-3")}>
        <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
        {t("changes.chipPending")}
      </span>
    );
  if (state === "failed")
    return (
      <span title={workspaceError(ws.error)} className={clsx(quiet, "text-warn")}>
        <TriangleAlert aria-hidden className="size-3.5" />
        {t("changes.chipFailed")}
      </span>
    );
  // 머리줄 조각에는 따로 표시를 더하지 않는다 — 빠진 큰 파일은 title 에만 덧붙인다 (자세한 안내는 답변 아래).
  const skipped = skippedSummary(ws.skipped);
  if (state === "none")
    return (
      <span title={skipped || undefined} className={clsx(quiet, "text-fg-3")}>
        {t("changes.chipNone")}
      </span>
    );

  const { count, added, removed } = changeTotals(ws.files);
  const { total, done } = applyProgress(ws);
  const partly = done > 0 && done < total ? t("changes.appliedSomeTitle", { n: done, total }) : "";
  return (
    <button
      type="button"
      title={[tn("changes.chipTitle", count), partly, skipped].filter(Boolean).join("\n")}
      onClick={() => openChanges({ agentId: turn.agentId, turnId: turn.id })}
      className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-1.5 text-xs whitespace-nowrap text-fg-2 tabular-nums transition-colors duration-[120ms] hover:bg-raised hover:text-fg"
    >
      <AppliedCount ws={ws} narrow idle={<Split aria-hidden className="size-3.5 text-fg-3" />} />
      <ChangeStat added={added} removed={removed} />
    </button>
  );
}
