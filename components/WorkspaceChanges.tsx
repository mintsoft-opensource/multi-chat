"use client";

import { useRef, useState } from "react";
import clsx from "clsx";
import { ChevronDown, CircleCheck, FileDiff, FileX, FolderInput, LoaderCircle, Split, TriangleAlert } from "lucide-react";
import { create } from "zustand";
import type { AgentDef } from "@/lib/agents";
import { formatNumber, intlLocale, relocalize, t as tr, tn, useT, type MessageKey } from "@/lib/i18n";
import { useApp, type FileChange, type Turn } from "@/lib/store";
import { WORKSPACE_SKIP_LIMIT } from "@/lib/tools";
import { formatBytes } from "./Attachments";
import { fullTime, shortPath } from "./projectFormat";
import { Button } from "./ui";

/**
 * 작업 폴더 분리로 실행한 답변의 "바뀐 내용" — 답변 아래의 요약(TurnChanges), 칸 머리줄의 한 조각(PanelChanges),
 * 원래 폴더에 적용하는 단추(ApplyControl), 적용에서 빠진 큰 파일 안내(SkippedNote).
 * 자세한 차이는 "변경 보기" 대화상자(ChangesDialog)가 보여 준다.
 * 색은 더한 줄(+)과 지운 줄(−)의 숫자에만 쓴다 — 면이나 가장자리에는 싣지 않는다.
 */

export interface ChangesTarget {
  agentId: string;
  turnId: string;
}

/** 열려 있는 "변경 보기" — 어느 에이전트의 어느 답변인지. 화면 상태라 스토어가 아니라 여기 둔다. */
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

/** 오늘이면 시각만, 아니면 날짜까지. */
export function shortTime(at: number, now = Date.now()): string {
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(
    intlLocale(),
    sameDay
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  ).format(at);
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
  return n ? tn("changes.skipped", n, { limit: formatBytes(WORKSPACE_SKIP_LIMIT) }) : "";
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
          <p className="mt-1 break-keep">{tn("changes.skippedWhere", paths.length)}</p>
        </div>
      )}
    </div>
  );
}

/**
 * "원래 폴더에 적용" — 누르면 그 자리에서 한 번 더 묻고(어디에 무엇을), 적용한 뒤에는 언제 적용했는지를 남긴다.
 * 답변 아래 요약과 "변경 보기" 대화상자 양쪽에 놓인다.
 */
export function ApplyControl({ turn, name, className }: { turn: Turn; name: string; className?: string }) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const start = useRef<HTMLButtonElement>(null);
  const ws = turn.workspace;
  if (!ws) return null;
  const { count } = changeTotals(ws.files);

  if (ws.appliedAt)
    return (
      <p
        title={fullTime(ws.appliedAt)}
        className="inline-flex min-h-7 shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-fg-2 tabular-nums"
      >
        <CircleCheck aria-hidden className="size-3.5 shrink-0 text-ok" />
        {t("changes.applied", { time: shortTime(ws.appliedAt) })}
      </p>
    );

  /** 묻는 줄을 접고, 사라진 단추 대신 처음의 적용 단추로 포커스를 돌려준다. */
  const back = () => {
    setConfirming(false);
    requestAnimationFrame(() => start.current?.focus());
  };
  const apply = async () => {
    setBusy(true);
    // 결과(성공·충돌 등)는 스토어가 알림으로 알린다. 적용됐으면 턴에 appliedAt 이 남아 위의 상태로 바뀐다.
    await useApp.getState().applyWorkspace(turn.agentId, turn.id);
    setBusy(false);
    back();
  };

  if (confirming)
    return (
      <div
        role="group"
        aria-label={t("changes.apply")}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || busy) return;
          e.stopPropagation();
          back();
        }}
        className={clsx("flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-2", className)}
      >
        <p className="min-w-0 flex-1 text-[13px] leading-5 break-keep text-fg">
          {tn("changes.applyConfirm", count, { name })}
          <span title={ws.source} className="block truncate font-mono text-[12px] text-fg-3">
            {shortPath(ws.source, 56)}
          </span>
        </p>
        <span className="flex shrink-0 gap-1.5">
          <Button size="sm" variant="primary" autoFocus disabled={busy} onClick={() => void apply()}>
            {busy && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
            {busy ? t("changes.applying") : t("changes.applyDo")}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={back}>
            {t("common.cancel")}
          </Button>
        </span>
      </div>
    );

  const ready = !ws.pending && !!ws.head && count > 0;
  return (
    <Button
      ref={start}
      size="sm"
      disabled={!ready}
      title={ws.pending ? t("changes.pending") : undefined}
      onClick={() => setConfirming(true)}
    >
      <FolderInput aria-hidden className="size-3.5" />
      {t("changes.apply")}
    </Button>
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
          <ApplyControl turn={turn} name={def.name} className="basis-full" />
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
  return (
    <button
      type="button"
      title={[tn("changes.chipTitle", count), skipped].filter(Boolean).join("\n")}
      onClick={() => openChanges({ agentId: turn.agentId, turnId: turn.id })}
      className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-1.5 text-xs whitespace-nowrap text-fg-2 tabular-nums transition-colors duration-[120ms] hover:bg-raised hover:text-fg"
    >
      {ws.appliedAt ? (
        <>
          <CircleCheck aria-hidden className="size-3.5 text-ok" />
          <span className="sr-only">{t("changes.appliedMark")}</span>
        </>
      ) : (
        <Split aria-hidden className="size-3.5 text-fg-3" />
      )}
      <span className="@max-[440px]/panel:sr-only">{tn("changes.filesShort", count)}</span>
      <span aria-hidden className="hidden @max-[440px]/panel:inline">
        {formatNumber(count)}
      </span>
      <ChangeStat added={added} removed={removed} />
    </button>
  );
}
