"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import clsx from "clsx";
import { FolderOpen, LoaderCircle, RotateCcw, TriangleAlert, X } from "lucide-react";
import type { AgentDef } from "@/lib/agents";
import { revealPath } from "@/lib/bridge";
import { useT, type MessageKey } from "@/lib/i18n";
import { roundTurn } from "@/lib/race";
import { useAgents, useApp, type Turn } from "@/lib/store";
import { applyProgress, chosenPaths, offOf, pickKey, setOff, toggleOff, type PickMemory } from "./changePick";
import { Center, DiffBrowser, PICK_ALL_ID, type FilePick } from "./DiffBrowser";
import { oneLine, shortPath } from "./projectFormat";
import { RoundTag, roundTitle, turnLabel } from "./Round";
import { RoundChanges } from "./RoundChanges";
import { AgentTip, Button, Dialog, IconButton, rovingKeyDown } from "./ui";
import {
  AppliedCount,
  ApplyControl,
  ChangeStat,
  changeState,
  changeTotals,
  openChanges,
  SkippedNote,
  useChangesTarget,
  workspaceError,
  type ChangesTarget,
} from "./WorkspaceChanges";

/**
 * 차이 글을 불러온다. key 는 무엇을 불러오는지 — 바뀌면 다시 불러오고, 바뀐 직후 앞의 것을 그리지 않는다.
 * null 이면 불러오지 않는다. retry 는 실패한 뒤 다시 부른다.
 */
export function useLoad<T>(key: string | null, read: () => Promise<T>) {
  const [attempt, setAttempt] = useState(0);
  const loadKey = `${key}:${attempt}`;
  const [loaded, setLoaded] = useState<{ key: string; value?: T; error?: string }>({ key: "" });
  useEffect(() => {
    if (key === null) return;
    let alive = true;
    read().then(
      (value) => alive && setLoaded({ key: loadKey, value }),
      (err: unknown) => alive && setLoaded({ key: loadKey, error: err instanceof Error ? err.message : String(err) }),
    );
    return () => {
      alive = false;
    };
    // read 가 무엇을 읽는지는 key 가 가른다 — read 는 넣지 않는다 (그릴 때마다 새 함수다).
  }, [loadKey]);
  const current = loaded.key === loadKey ? loaded : undefined;
  return { value: current?.value, error: current?.error, retry: () => setAttempt((n) => n + 1) };
}

/** 차이 글이 올 자리 — 읽는 중이거나, 읽지 못했으면 까닭과 다시 시도. note 는 실패했을 때 덧붙일 글. */
export function LoadPane({ error, onRetry, note }: { error?: string; onRetry: () => void; note?: string }) {
  const t = useT();
  return (
    <Center>
      {error === undefined ? (
        <p role="status" className="flex items-center gap-2 text-[13px] text-fg-3">
          <LoaderCircle aria-hidden className="size-4 animate-spin" />
          {t("changes.loading")}
        </p>
      ) : (
        <>
          <p className="max-w-[60ch] text-[13px] leading-5 break-words text-danger-fg">
            <span className="font-medium">{t("changes.loadFailed")}</span>
            <span className="mt-1 block text-fg-2">{error}</span>
          </p>
          {note && <p className="max-w-[48ch] text-[13px] leading-5 break-keep text-fg-3">{note}</p>}
          <Button onClick={onRetry}>
            <RotateCcw aria-hidden className="size-3.5" />
            {t("turn.retry")}
          </Button>
        </>
      )}
    </Center>
  );
}

/** 에이전트 하나의 변경을 한 줄로 — 고르는 칩과 머리줄에 함께 쓴다. */
function Summary({ turn }: { turn: Turn }) {
  const t = useT();
  const state = changeState(turn);
  if (state === "changed") {
    const { added, removed } = changeTotals(turn.workspace?.files);
    return (
      <span className="flex shrink-0 items-center gap-1.5 text-xs font-normal text-fg-3 tabular-nums">
        {/* 전부 적용했으면 ✓, 일부만 적용했으면 "3/5 적용". */}
        {turn.workspace && <AppliedCount ws={turn.workspace} />}
        <ChangeStat added={added} removed={removed} />
      </span>
    );
  }
  const key: MessageKey =
    state === "failed" ? "changes.chipFailed" : state === "none" ? "changes.chipNone" : "changes.chipPending";
  return <span className="shrink-0 text-xs font-normal text-fg-3">{t(key)}</span>;
}

/** 에이전트 하나의 변경 — 바뀐 파일 목록과 차이, 아래에 원래 폴더에 적용·되돌리기. */
function AgentChanges({
  turn,
  def,
  focusPath,
  memory,
  setMemory,
}: {
  turn: Turn;
  def: AgentDef;
  focusPath?: string;
  memory: PickMemory;
  setMemory: Dispatch<SetStateAction<PickMemory>>;
}) {
  const t = useT();
  const ws = turn.workspace!;
  const state = changeState(turn);
  const ready = state === "changed";

  // 적용할 파일 고르기 — 기본은 아직 적용하지 않은 파일 전부라 뺀 파일만 기억한다 (memory).
  const key = pickKey(def.id, turn.id);
  const off = offOf(memory, key);
  const { files, applied, appliedAt } = ws;
  const progress = useMemo(() => applyProgress({ files, applied, appliedAt }), [files, applied, appliedAt]);
  const onToggle = useCallback((path: string) => setMemory((m) => toggleOff(m, key, path)), [key, setMemory]);
  const onSetOff = useCallback((paths: string[]) => setMemory((m) => setOff(m, key, paths)), [key, setMemory]);
  const onUndo = useCallback(
    (path: string) => void useApp.getState().undoApply(def.id, turn.id, [path]),
    [def.id, turn.id],
  );
  const pick = useMemo<FilePick>(
    () => ({ applied: progress.applied, off, onToggle, onSetOff, onUndo }),
    [progress.applied, off, onToggle, onSetOff, onUndo],
  );
  const load = useLoad(ready ? `${key}:${ws.head}` : null, () =>
    useApp.getState().loadWorkspaceDiff(def.id, turn.id),
  );

  let content: ReactNode;
  if (state === "running" || state === "pending")
    content = (
      <Center>
        <p role="status" className="flex items-center gap-2 text-[13px] text-fg-3">
          <LoaderCircle aria-hidden className="size-4 animate-spin" />
          {t("changes.pending")}
        </p>
      </Center>
    );
  else if (state === "failed")
    content = (
      <Center>
        <p className="flex max-w-[60ch] gap-2 text-left text-[13px] leading-5 break-words text-warn">
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          {workspaceError(ws.error)}
        </p>
      </Center>
    );
  else if (state === "none")
    content = (
      <Center>
        <p className="text-[14px] text-fg-2">{t("changes.empty")}</p>
      </Center>
    );
  // 바뀐 파일이 있다 — 목록과 체크 상자는 턴에 적힌 파일로 바로 그린다. 차이 글은 오른쪽에만 걸려 있어,
  // 읽는 중이거나 읽지 못해도 적용할 파일을 고를 수 있다.
  else
    content = (
      <DiffBrowser
        key={`${turn.id}:${ws.head}`}
        changes={ws.files ?? []}
        text={load.value?.text ?? null}
        truncated={!!load.value?.truncated}
        label={t("changes.diffAria", { name: def.name })}
        pick={pick}
        focusPath={focusPath}
        fallback={<LoadPane error={load.error} onRetry={load.retry} note={t("changes.pickWithoutDiff")} />}
      />
    );

  return (
    <>
      {content}
      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-line py-2.5 pr-3 pl-5">
        {/* 적용에서 빠진 큰 파일 — 그 파일이 남아 있는 폴더(아래 왼쪽)와 적용 단추 바로 위에 적는다. */}
        <SkippedNote key={`skipped:${turn.id}`} paths={ws.skipped} className="basis-full" />
        <button
          type="button"
          title={`${t("changes.openFolder")}\n${ws.root}`}
          onClick={() => void revealPath(ws.root).catch(() => {})}
          className="mr-auto flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-xs text-fg-3 transition-colors duration-[120ms] hover:text-fg"
        >
          <FolderOpen aria-hidden className="size-3.5 shrink-0" />
          <span className="sr-only">{t("changes.openFolder")}</span>
          <span className="truncate font-mono text-[12px]">{shortPath(ws.root, 60)}</span>
        </button>
        {/* 바뀐 파일이 있으면 늘 목록에서 고른 파일만 적용한다 (차이 글을 읽는 중이거나 못 읽었어도 목록은 있다). */}
        <ApplyControl
          key={turn.id}
          turn={turn}
          name={def.name}
          paths={ready ? chosenPaths(progress.rest, off) : undefined}
          fallbackFocusId={PICK_ALL_ID}
          className="max-w-[640px]"
        />
      </footer>
    </>
  );
}

function Body({ target, onClose }: { target: ChangesTarget; onClose: () => void }) {
  const t = useT();
  const agents = useAgents();
  const conversations = useApp((s) => s.conversations);
  const rounds = useApp((s) => s.rounds);
  // 고르지 않은(뺀) 파일은 답변(에이전트:턴)마다 따로, 창이 열려 있는 동안 기억한다: 다른 에이전트의 변경이나 표를 보고
  // 돌아와도 뺀 파일은 빠진 채다 (창을 닫으면 Body 와 함께 잊는다).
  const [memory, setMemory] = useState<PickMemory>({});
  // 표의 칸이나 "표로 돌아가기"를 누르면 그 단추가 사라져 초점을 잃는다 — 지금 보는 것을 고른 단추로 옮긴다.
  const tabs = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const at = document.activeElement;
    if (!at || at === document.body) tabs.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [target]);

  const single = "turnId" in target ? target : null;
  const turn = single ? conversations[single.agentId]?.turns.find((x) => x.id === single.turnId) : undefined;
  const def = single ? agents.find((a) => a.id === single.agentId) : undefined;
  const roundId = "roundId" in target ? target.roundId : turn?.roundId;

  // 같은 질문에 답한 다른 에이전트의 변경 — 여기서 바로 넘겨 가며 견준다 (질문에 보낸 순서).
  const round = roundId ? rounds.find((r) => r.id === roundId) : undefined;
  const options: { def: AgentDef; turn: Turn }[] = [];
  if (roundId)
    for (const a of round ? round.agentIds.flatMap((id) => agents.find((x) => x.id === id) ?? []) : agents) {
      const other = a.id === def?.id ? turn : roundTurn(conversations[a.id], roundId);
      if (other?.workspace) options.push({ def: a, turn: other });
    }
  const comparable = options.filter((o) => changeState(o.turn) === "changed").length > 1;
  // 어느 질문의 답변인지 — 앱이 만든 이름(서로 검토·합쳐 정리하기)은 지금 언어로 옮긴다.
  const asked = turn ?? options[0]?.turn;
  const question = !asked ? "" : round ? roundTitle(round) : asked.label ? turnLabel(asked.label) : asked.prompt;

  const title = (
    <header className="flex shrink-0 items-start gap-3 border-b border-line py-3 pr-3 pl-5">
      <div className="min-w-0 flex-1">
        <h2 id="changes-title" className="text-[15px] leading-6 font-semibold text-fg">
          {t(single ? "changes.view" : "changes.compare")}
        </h2>
        {question && (
          <p title={question} className="flex min-w-0 items-center gap-2 text-[13px] leading-5 text-fg-3">
            {round && <RoundTag seq={round.seq} />}
            <span className="truncate">{oneLine(question, 200)}</span>
          </p>
        )}
      </div>
      <IconButton label={t("common.close")} onClick={onClose}>
        <X />
      </IconButton>
    </header>
  );

  // 하나의 변경을 보는데 그 답변이 없거나, 견줄 답변이 하나도 남지 않았다.
  if (single ? !turn?.workspace || !def : !options.length)
    return (
      <>
        {title}
        <Center>
          <p className="max-w-[44ch] text-[14px] leading-6 break-keep text-fg-2">{t("changes.gone")}</p>
          <Button onClick={onClose}>{t("common.close")}</Button>
        </Center>
      </>
    );

  const tab = (on: boolean) =>
    clsx(
      "flex h-7 min-w-0 items-center gap-2 rounded-md pr-2.5 pl-2 text-[13px] transition-colors duration-[120ms]",
      on ? "bg-raised-2 font-medium text-fg" : "text-fg-2 hover:bg-raised hover:text-fg",
    );
  return (
    <>
      {title}
      <div className="flex shrink-0 items-center gap-2 border-b border-line py-2 pr-3 pl-3">
        {options.length > 1 || !single ? (
          <div
            ref={tabs}
            role="radiogroup"
            aria-label={t("changes.agentPick")}
            // 방향키로 고르고, Tab 으로는 고른 하나에만 들어온다 (라디오 묶음).
            onKeyDown={(e) => rovingKeyDown(e, '[role="radio"]', true)}
            className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
          >
            {roundId && (comparable || !single) && (
              <button
                type="button"
                role="radio"
                aria-checked={!single}
                tabIndex={single ? -1 : 0}
                title={t("changes.compareTitle")}
                onClick={() => openChanges({ roundId })}
                className={clsx(tab(!single), "pl-2.5")}
              >
                {t("changes.all")}
              </button>
            )}
            {options.map((o) => {
              const on = o.def.id === def?.id;
              return (
                <button
                  key={o.def.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  onClick={() => openChanges({ agentId: o.def.id, turnId: o.turn.id })}
                  className={tab(on)}
                >
                  <AgentTip color={o.def.color} hollow={!on} />
                  <span className="truncate">{o.def.name}</span>
                  <Summary turn={o.turn} />
                </button>
              );
            })}
          </div>
        ) : (
          <p className="flex h-7 min-w-0 flex-1 items-center gap-2 pl-2 text-[13px] font-medium text-fg">
            <AgentTip color={def!.color} />
            <span className="truncate">{def!.name}</span>
            <Summary turn={turn!} />
          </p>
        )}
      </div>
      {single ? (
        <AgentChanges
          // 에이전트를 바꾸면 적용·되돌리기를 묻던 줄도 처음으로.
          key={`${def!.id}:${turn!.id}`}
          turn={turn!}
          def={def!}
          focusPath={single.path}
          memory={memory}
          setMemory={setMemory}
        />
      ) : (
        <RoundChanges roundId={roundId!} options={options} compare={"roundId" in target ? target.compare : undefined} />
      )}
    </>
  );
}

/** "변경 보기" — 작업 폴더 분리로 실행한 답변에서 에이전트가 바꾼 파일과 그 차이. "변경 견주기"의 표도 여기 뜬다. */
export function ChangesDialog() {
  const target = useChangesTarget((s) => s.target);
  const close = () => openChanges(null);
  return (
    <Dialog
      open={!!target}
      onClose={close}
      labelledBy="changes-title"
      className="flex h-[min(800px,calc(100vh-48px))] w-[min(1160px,calc(100vw-48px))] flex-col"
    >
      {target && <Body target={target} onClose={close} />}
    </Dialog>
  );
}
