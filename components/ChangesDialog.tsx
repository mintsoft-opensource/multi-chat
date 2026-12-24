"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { CircleCheck, FolderOpen, LoaderCircle, RotateCcw, TriangleAlert, X } from "lucide-react";
import type { AgentDef } from "@/lib/agents";
import { revealPath } from "@/lib/bridge";
import { formatNumber, useT, type MessageKey } from "@/lib/i18n";
import { roundTurn } from "@/lib/race";
import { useAgents, useApp, type FileChange, type Turn } from "@/lib/store";
import { applyProgress, chosenPaths, offOf, pickKey, setOff, toggleOff, type PickMemory } from "./changePick";
import { oneLine, shortPath } from "./projectFormat";
import { RoundTag, roundTitle, turnLabel } from "./Round";
import { AgentTip, Button, CheckMark, Dialog, IconButton, rovingKeyDown } from "./ui";
import { countLines, parseUnifiedDiff, type DiffFile } from "./unifiedDiff";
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

/** 한 번에 그리는 줄 수 — 아주 긴 차이는 이만큼씩 끊어 그린다. */
const CHUNK = 2500;

/** 목록 머리의 "모두 고르기" 체크 상자 — 적용한 뒤 돌아갈 단추가 꺼져 있으면 포커스를 여기로 보낸다. */
const PICK_ALL_ID = "changes-pick-all";

const STATUS: Record<FileChange["status"], { key: MessageKey; tone: string }> = {
  A: { key: "changes.statusA", tone: "text-ok" },
  M: { key: "changes.statusM", tone: "text-fg-2" },
  D: { key: "changes.statusD", tone: "text-danger-fg" },
  R: { key: "changes.statusR", tone: "text-fg-2" },
};

/** 파일 상태 한 글자 (A·M·D·R) — 뜻은 title 과 화면 낭독용 글로 함께 적는다. */
function StatusGlyph({ status }: { status: FileChange["status"] }) {
  const t = useT();
  const s = STATUS[status] ?? STATUS.M;
  return (
    <span title={t(s.key)} className={clsx("w-3 shrink-0 text-center font-mono text-[12px] font-semibold", s.tone)}>
      <span aria-hidden>{status}</span>
      <span className="sr-only">{t(s.key)}</span>
    </span>
  );
}

/** 경로는 폴더를 흐리게, 파일 이름을 또렷하게. 좁으면 폴더 쪽부터 줄인다. muted = 이름 바꾸기 전의 옛 경로 (전부 흐리게). */
function FilePath({ path, muted }: { path: string; muted?: boolean }) {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  return (
    <span title={path} className="flex min-w-0 font-mono text-[12px]">
      {cut > 0 && <span className="min-w-0 shrink truncate text-fg-3">{path.slice(0, cut)}</span>}
      <span className={clsx("max-w-full min-w-[4ch] shrink-0 truncate", muted ? "text-fg-3" : "text-fg")}>
        {path.slice(cut)}
      </span>
    </span>
  );
}

/** 적용할 파일 고르기 — 목록의 체크 상자가 쓴다. applied = 이미 적용한 파일, off = 고르지 않은(뺀) 파일. */
interface FilePick {
  applied: ReadonlySet<string>;
  off: readonly string[];
  onToggle: (path: string) => void;
  /** 뺄 파일을 통째로 바꾼다 ([] = 전부 고름). */
  onSetOff: (paths: string[]) => void;
}

const fileStatus = (f: DiffFile): FileChange["status"] => (f.oldPath ? "R" : "M");

/**
 * 바뀐 파일 목록(왼쪽)과 통합 차이(오른쪽). 목록에서 파일을 누르면 그 파일의 차이로 옮겨 가고,
 * 차이를 굴리면 지금 보는 파일이 목록에 표시된다. 더한 줄·지운 줄은 줄 전체를 옅게 칠하고 앞에 +·− 를 적는다
 * (색만으로 구분하지 않고, 가장자리에 띠를 긋지 않는다).
 * 목록의 파일마다 체크 상자가 있어 원래 폴더에 적용할 파일을 고른다 — 이미 적용한 파일은 ✓ 와 "적용함"으로 바뀌고 고를 수 없다.
 * 목록과 체크 상자는 턴에 적힌 파일(changes)만으로 그린다. 차이 글을 아직 읽는 중이거나 읽지 못했으면(text = null)
 * 오른쪽에 fallback(읽는 중 · 실패와 다시 시도)을 두고, 왼쪽에서는 그대로 적용할 파일을 고를 수 있다.
 */
const DiffBrowser = memo(function DiffBrowser({
  changes,
  text,
  truncated,
  agentName,
  pick,
  fallback,
}: {
  changes: FileChange[];
  text: string | null;
  truncated: boolean;
  agentName: string;
  pick: FilePick;
  fallback?: ReactNode;
}) {
  const t = useT();
  const loaded = text !== null;
  const parsed = useMemo(() => parseUnifiedDiff(text ?? ""), [text]);
  const total = useMemo(() => countLines(parsed), [parsed]);
  const [limit, setLimit] = useState(CHUNK);
  const [active, setActive] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const sections = useRef<(HTMLElement | null)[]>([]);
  const frame = useRef(0);
  const jumpTo = useRef<number | null>(null);
  // 목록에서 방금 고른 파일 — 차이가 짧아 그 파일을 맨 위까지 올릴 수 없을 때도 고른 파일을 표시해 둔다.
  const wanted = useRef<number | null>(null);

  // 파일마다 그 앞까지의 줄 수 — 어디까지 그릴지(limit)와 견준다.
  const before = useMemo(() => {
    let n = 0;
    return parsed.map((f) => {
      const at = n;
      n += f.lines.length;
      return at;
    });
  }, [parsed]);
  const sectionOf = (c: FileChange) =>
    parsed.findIndex((f) => f.path === c.path || f.oldPath === c.path || c.path.endsWith(` ${f.path}`));
  const changeOf = (f: DiffFile) =>
    changes.find((c) => c.path === f.path || c.path === f.oldPath || c.path.endsWith(` ${f.path}`));

  const scrollToSection = (i: number) => {
    const el = sections.current[i];
    const box = scroller.current;
    if (!el || !box) return false;
    wanted.current = i;
    box.scrollTop = el.offsetTop;
    setActive(i);
    return true;
  };
  // 아직 그리지 않은 파일로 옮기려면 먼저 거기까지 그린 뒤(limit) 옮긴다.
  useEffect(() => {
    if (jumpTo.current === null) return;
    if (scrollToSection(jumpTo.current)) jumpTo.current = null;
  });
  const jump = (i: number) => {
    if (scrollToSection(i)) return;
    jumpTo.current = i;
    setLimit((l) => Math.max(l, before[i] + CHUNK));
  };

  const onScroll = () => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const box = scroller.current;
      if (!box) return;
      let at = 0;
      sections.current.forEach((el, i) => {
        if (el && el.offsetTop <= box.scrollTop + 8) at = i;
      });
      const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 2;
      if (atEnd && wanted.current !== null && wanted.current > at) at = wanted.current;
      else wanted.current = null;
      setActive(at);
    });
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const shownLines = Math.min(total, limit);
  const noNewline = t("changes.noNewline");
  // 아직 적용하지 않은 파일과 그 가운데 고른 수.
  const rest = changes.filter((c) => !pick.applied.has(c.path)).map((c) => c.path);
  const chosen = rest.filter((p) => !pick.off.includes(p)).length;

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(240px,320px)_minmax(0,1fr)]">
      <nav aria-label={t("changes.fileList")} className="flex min-h-0 flex-col border-r border-line bg-overlay">
        {rest.length > 0 && (
          // 모두 고르기 — 오른쪽 차이의 파일 머리줄과 높이를 맞춘다.
          <div className="flex h-9 shrink-0 items-center border-b border-line px-1.5">
            <button
              id={PICK_ALL_ID}
              type="button"
              role="checkbox"
              aria-checked={chosen === rest.length ? true : chosen === 0 ? false : "mixed"}
              aria-label={`${t("changes.pickAll")} (${t("changes.picked", { n: chosen, total: rest.length })})`}
              onClick={() => pick.onSetOff(chosen === rest.length ? rest : [])}
              className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-xs text-fg-2 transition-colors duration-[120ms] hover:bg-raised hover:text-fg"
            >
              <CheckMark state={chosen === rest.length ? true : chosen === 0 ? false : "mixed"} />
              <span className="min-w-0 flex-1 truncate">{t("changes.pickLabel")}</span>
              <span className="shrink-0 text-fg-3 tabular-nums">
                {formatNumber(chosen)}/{formatNumber(rest.length)}
              </span>
            </button>
          </div>
        )}
        <ul className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {changes.map((c) => {
            const i = sectionOf(c);
            const done = pick.applied.has(c.path);
            const on = !done && !pick.off.includes(c.path);
            const row = (
              <>
                <StatusGlyph status={c.status} />
                {/* 이름을 바꾼 파일은 옛 경로 → 새 경로를 두 줄로 — 한 줄에 넣으면 둘 다 잘린다. */}
                <span className="flex min-w-0 flex-1 flex-col">
                  {c.oldPath && (
                    <span className="flex min-w-0">
                      <FilePath path={c.oldPath} muted />
                    </span>
                  )}
                  <span className="flex min-w-0 items-center gap-1.5">
                    {c.oldPath && (
                      <span aria-hidden className="shrink-0 font-mono text-[12px] leading-4 text-fg-3">
                        →
                      </span>
                    )}
                    <FilePath path={c.path} />
                  </span>
                </span>
                {done ? (
                  <span className="shrink-0 text-xs text-fg-3">{t("changes.appliedMark")}</span>
                ) : c.added === null && c.removed === null ? (
                  <span className="shrink-0 text-xs text-fg-3">{t("changes.binary")}</span>
                ) : (
                  <ChangeStat added={c.added ?? 0} removed={c.removed ?? 0} />
                )}
              </>
            );
            const rowClass = clsx("flex min-h-8 min-w-0 flex-1 items-center gap-2 pr-2 pl-1", c.oldPath && "py-1");
            return (
              <li key={c.path} className="flex items-center">
                {done ? (
                  <span className="flex size-8 shrink-0 items-center justify-center">
                    <CircleCheck aria-hidden className="size-4 text-ok" />
                  </span>
                ) : (
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={on}
                    aria-label={t("changes.pick", { path: c.path })}
                    onClick={() => pick.onToggle(c.path)}
                    className="flex size-8 shrink-0 items-center justify-center rounded-md transition-colors duration-[120ms] hover:bg-raised"
                  >
                    <CheckMark state={on} />
                  </button>
                )}
                {i < 0 ? (
                  // 차이 글이 잘려 이 파일은 오른쪽에 없다 (흐리게) — 또는 차이 글을 아직 못 읽어 옮겨 갈 곳이 없다.
                  <p title={loaded ? t("changes.omitted") : undefined} className={clsx(rowClass, loaded && "opacity-60")}>
                    {row}
                  </p>
                ) : (
                  <button
                    type="button"
                    aria-current={active === i ? "true" : undefined}
                    aria-label={
                      t("changes.jump", { path: c.path }) + (done ? ` (${t("changes.appliedMark")})` : "")
                    }
                    onClick={() => jump(i)}
                    className={clsx(
                      rowClass,
                      "rounded-md text-left transition-colors duration-[120ms]",
                      active === i ? "bg-raised-2" : "hover:bg-raised",
                    )}
                  >
                    {row}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </nav>

      {!loaded ? (
        <div className="flex min-h-0 min-w-0 flex-col">{fallback}</div>
      ) : (
        <div
          ref={scroller}
          role="region"
          aria-label={t("changes.diffAria", { name: agentName })}
          tabIndex={0}
          onScroll={onScroll}
          className="relative min-h-0 overflow-y-auto bg-screen font-mono text-[12.5px] leading-5 focus-visible:outline-offset-[-2px]"
        >
          {parsed.length === 0 ? (
            // 모르는 모양의 차이 글이면 그대로 보여 준다.
            <pre className="p-4 break-words whitespace-pre-wrap text-fg-2">{text}</pre>
          ) : (
            parsed.map((f, i) => {
              if (i > 0 && before[i] >= limit) return null;
              const lines = f.lines.slice(0, Math.max(0, limit - before[i]));
              const change = changeOf(f);
              return (
                <section
                  key={`${f.path}:${i}`}
                  ref={(el) => {
                    sections.current[i] = el;
                  }}
                >
                  <header className="sticky top-0 z-10 flex h-9 items-center gap-2 border-b border-line bg-overlay px-4 font-sans">
                    <StatusGlyph status={change?.status ?? fileStatus(f)} />
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      {f.oldPath && (
                        <>
                          <span className="min-w-0 shrink truncate font-mono text-[12px] text-fg-3">{f.oldPath}</span>
                          <span aria-hidden className="shrink-0 text-fg-3">
                            →
                          </span>
                        </>
                      )}
                      <FilePath path={f.path} />
                    </span>
                    {change && pick.applied.has(change.path) && (
                      <span className="flex shrink-0 items-center gap-1 text-xs text-fg-3">
                        <CircleCheck aria-hidden className="size-3.5 text-ok" />
                        {t("changes.appliedMark")}
                      </span>
                    )}
                    {/* 줄 수는 git 이 센 값을 먼저 쓴다 — 차이 글이 잘렸으면 여기서 센 값은 모자란다. */}
                    <ChangeStat added={change?.added ?? f.added} removed={change?.removed ?? f.removed} />
                  </header>
                  {f.binary && <p className="px-4 py-3 font-sans text-[13px] text-fg-3">{t("changes.binaryNote")}</p>}
                  <div className="pb-3">
                    {lines.map((line, n) =>
                      line.kind === "hunk" ? (
                        <div key={n} className="mt-1.5 bg-raised/60 px-4 text-fg-3 first:mt-0">
                          {line.text}
                        </div>
                      ) : line.kind === "note" ? (
                        <div key={n} className="pr-4 pl-[116px] font-sans text-xs text-fg-3">
                          {noNewline}
                        </div>
                      ) : (
                        <div
                          key={n}
                          className={clsx(
                            "grid min-h-5 grid-cols-[48px_48px_20px_minmax(0,1fr)]",
                            line.kind === "add" && "bg-ok/10",
                            line.kind === "del" && "bg-danger/10",
                          )}
                        >
                          <span className="pr-2 text-right text-fg-3 tabular-nums select-none">{line.old}</span>
                          <span className="pr-2 text-right text-fg-3 tabular-nums select-none">{line.new}</span>
                          <span
                            className={clsx(
                              "text-center select-none",
                              line.kind === "add" && "text-ok",
                              line.kind === "del" && "text-danger-fg",
                            )}
                          >
                            {line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}
                          </span>
                          <span
                            className={clsx(
                              "pr-4 whitespace-pre-wrap [overflow-wrap:anywhere]",
                              line.kind === "ctx" ? "text-fg-2" : "text-fg",
                            )}
                          >
                            {line.text}
                          </span>
                        </div>
                      ),
                    )}
                  </div>
                </section>
              );
            })
          )}
          {shownLines < total && (
            <p className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-3 font-sans text-xs text-fg-3">
              {t("changes.capped", { shown: formatNumber(shownLines) })}
              <Button size="sm" onClick={() => setLimit((l) => l + CHUNK)}>
                {t("changes.showMore", { n: formatNumber(Math.min(CHUNK, total - shownLines)) })}
              </Button>
            </p>
          )}
          {truncated && (
            <p className="flex gap-2 border-t border-line px-4 py-3 font-sans text-xs leading-5 text-fg-2">
              <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warn" />
              {t("changes.truncated")}
            </p>
          )}
        </div>
      )}
    </div>
  );
});

function Center({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 bg-screen p-8 text-center">
      {children}
    </div>
  );
}

/** 불러온 차이 — key 는 무엇을 불러온 것인지 (에이전트를 바꾼 직후 앞 에이전트의 차이를 그리지 않게). */
type Load = { key: string } & (
  | { status: "loading" }
  | { status: "ready"; text: string; truncated: boolean }
  | { status: "error"; error: string }
);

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

function Body({ target, onClose }: { target: ChangesTarget; onClose: () => void }) {
  const t = useT();
  const agents = useAgents();
  const conversations = useApp((s) => s.conversations);
  const rounds = useApp((s) => s.rounds);
  const turn = conversations[target.agentId]?.turns.find((x) => x.id === target.turnId);
  const def = agents.find((a) => a.id === target.agentId);
  const ws = turn?.workspace;
  const state = changeState(turn);
  const head = ws?.head;
  const ready = state === "changed";

  // 적용할 파일 고르기 — 기본은 아직 적용하지 않은 파일 전부라 뺀 파일만 기억한다. 답변(에이전트:턴)마다 따로, 창이 열려 있는
  // 동안 기억한다: 다른 에이전트의 변경에서 체크를 바꾸고 돌아와도 뺀 파일은 빠진 채다 (창을 닫으면 Body 와 함께 잊는다).
  const key = pickKey(target.agentId, target.turnId);
  const [memory, setMemory] = useState<PickMemory>({});
  const off = offOf(memory, key);
  const files = ws?.files;
  const appliedList = ws?.applied;
  const appliedAt = ws?.appliedAt;
  const progress = useMemo(
    () => applyProgress({ files, applied: appliedList, appliedAt }),
    [files, appliedList, appliedAt],
  );
  const onToggle = useCallback((path: string) => setMemory((m) => toggleOff(m, key, path)), [key]);
  const onSetOff = useCallback((paths: string[]) => setMemory((m) => setOff(m, key, paths)), [key]);
  const pick = useMemo<FilePick>(
    () => ({ applied: progress.applied, off, onToggle, onSetOff }),
    [progress.applied, off, onToggle, onSetOff],
  );

  const [attempt, setAttempt] = useState(0);
  const loadKey = `${target.agentId}:${target.turnId}:${head ?? ""}:${attempt}`;
  const [loaded, setLoaded] = useState<Load>({ key: "", status: "loading" });
  const load: Load = loaded.key === loadKey ? loaded : { key: loadKey, status: "loading" };
  useEffect(() => {
    if (!ready || !head) return;
    let alive = true;
    useApp
      .getState()
      .loadWorkspaceDiff(target.agentId, target.turnId)
      .then(
        (r) => alive && setLoaded({ key: loadKey, status: "ready", text: r.text, truncated: r.truncated }),
        (err: unknown) =>
          alive && setLoaded({ key: loadKey, status: "error", error: err instanceof Error ? err.message : String(err) }),
      );
    return () => {
      alive = false;
    };
  }, [target.agentId, target.turnId, head, ready, loadKey]);

  // 같은 질문에 답한 다른 에이전트의 변경 — 여기서 바로 넘겨 가며 견준다 (질문에 보낸 순서).
  const round = turn?.roundId ? rounds.find((r) => r.id === turn.roundId) : undefined;
  const options: { def: AgentDef; turn: Turn }[] = [];
  if (turn?.roundId) {
    const roundId = turn.roundId;
    for (const a of round ? round.agentIds.flatMap((id) => agents.find((x) => x.id === id) ?? []) : agents) {
      const other = a.id === target.agentId ? turn : roundTurn(conversations[a.id], roundId);
      if (other?.workspace) options.push({ def: a, turn: other });
    }
  }
  // 어느 질문의 답변인지 — 앱이 만든 이름(서로 검토·합쳐 정리하기)은 지금 언어로 옮긴다.
  const question = !turn ? "" : round ? roundTitle(round) : turn.label ? turnLabel(turn.label) : turn.prompt;

  const title = (
    <header className="flex shrink-0 items-start gap-3 border-b border-line py-3 pr-3 pl-5">
      <div className="min-w-0 flex-1">
        <h2 id="changes-title" className="text-[15px] leading-6 font-semibold text-fg">
          {t("changes.view")}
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

  if (!turn || !def || !ws)
    return (
      <>
        {title}
        <Center>
          <p className="max-w-[44ch] text-[14px] leading-6 break-keep text-fg-2">{t("changes.gone")}</p>
          <Button onClick={onClose}>{t("common.close")}</Button>
        </Center>
      </>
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
  else {
    // 바뀐 파일이 있다 — 목록과 체크 상자는 턴에 적힌 파일로 바로 그린다. 차이 글은 오른쪽에만 걸려 있어,
    // 읽는 중이거나 읽지 못해도 적용할 파일을 고를 수 있다.
    const pane =
      load.status === "ready" ? undefined : load.status === "error" ? (
        <Center>
          <p className="max-w-[60ch] text-[13px] leading-5 break-words text-danger-fg">
            <span className="font-medium">{t("changes.loadFailed")}</span>
            <span className="mt-1 block text-fg-2">{load.error}</span>
          </p>
          <p className="max-w-[48ch] text-[13px] leading-5 break-keep text-fg-3">{t("changes.pickWithoutDiff")}</p>
          <Button onClick={() => setAttempt((n) => n + 1)}>
            <RotateCcw aria-hidden className="size-3.5" />
            {t("turn.retry")}
          </Button>
        </Center>
      ) : (
        <Center>
          <p role="status" className="flex items-center gap-2 text-[13px] text-fg-3">
            <LoaderCircle aria-hidden className="size-4 animate-spin" />
            {t("changes.loading")}
          </p>
        </Center>
      );
    content = (
      <DiffBrowser
        key={`${turn.id}:${head}`}
        changes={ws.files ?? []}
        text={load.status === "ready" ? load.text : null}
        truncated={load.status === "ready" && load.truncated}
        agentName={def.name}
        pick={pick}
        fallback={pane}
      />
    );
  }

  return (
    <>
      {title}
      <div className="flex shrink-0 items-center gap-2 border-b border-line py-2 pr-3 pl-3">
        {options.length > 1 ? (
          <div
            role="radiogroup"
            aria-label={t("changes.agentPick")}
            // 방향키로 고르고, Tab 으로는 고른 하나에만 들어온다 (라디오 묶음).
            onKeyDown={(e) => rovingKeyDown(e, '[role="radio"]', true)}
            className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
          >
            {options.map((o) => {
              const on = o.def.id === def.id;
              return (
                <button
                  key={o.def.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  onClick={() => openChanges({ agentId: o.def.id, turnId: o.turn.id })}
                  className={clsx(
                    "flex h-7 min-w-0 items-center gap-2 rounded-md pr-2.5 pl-2 text-[13px] transition-colors duration-[120ms]",
                    on ? "bg-raised-2 font-medium text-fg" : "text-fg-2 hover:bg-raised hover:text-fg",
                  )}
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
            <AgentTip color={def.color} />
            <span className="truncate">{def.name}</span>
            <Summary turn={turn} />
          </p>
        )}
      </div>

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

/** "변경 보기" — 작업 폴더 분리로 실행한 답변에서 에이전트가 바꾼 파일과 그 차이. */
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
