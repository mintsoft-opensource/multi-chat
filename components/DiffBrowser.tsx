"use client";

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { CircleCheck, TriangleAlert } from "lucide-react";
import { formatNumber, useT, type MessageKey } from "@/lib/i18n";
import type { FileChange } from "@/lib/store";
import { Button, CheckMark } from "./ui";
import { countLines, parseUnifiedDiff, type DiffFile } from "./unifiedDiff";
import { ChangeStat } from "./WorkspaceChanges";

/** 한 번에 그리는 줄 수 — 아주 긴 차이는 이만큼씩 끊어 그린다. */
const CHUNK = 2500;

/** 목록 머리의 "모두 고르기" 체크 상자 — 적용한 뒤 돌아갈 단추가 꺼져 있으면 포커스를 여기로 보낸다. */
export const PICK_ALL_ID = "changes-pick-all";

const STATUS: Record<FileChange["status"], { key: MessageKey; tone: string }> = {
  A: { key: "changes.statusA", tone: "text-ok" },
  M: { key: "changes.statusM", tone: "text-fg-2" },
  D: { key: "changes.statusD", tone: "text-danger-fg" },
  R: { key: "changes.statusR", tone: "text-fg-2" },
};

/** 파일 상태 한 글자 (A·M·D·R) — 뜻은 title 과 화면 낭독용 글로 함께 적는다. */
export function StatusGlyph({ status }: { status: FileChange["status"] }) {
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
export function FilePath({ path, muted }: { path: string; muted?: boolean }) {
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
export interface FilePick {
  applied: ReadonlySet<string>;
  off: readonly string[];
  onToggle: (path: string) => void;
  /** 뺄 파일을 통째로 바꾼다 ([] = 전부 고름). */
  onSetOff: (paths: string[]) => void;
  /** 이미 적용한 파일 하나를 원래 폴더에서 되돌린다. */
  onUndo: (path: string) => void;
}

const fileStatus = (f: DiffFile): FileChange["status"] => (f.oldPath ? "R" : "M");

/**
 * 바뀐 파일 목록(왼쪽)과 통합 차이(오른쪽). 목록에서 파일을 누르면 그 파일의 차이로 옮겨 가고,
 * 차이를 굴리면 지금 보는 파일이 목록에 표시된다. 더한 줄·지운 줄은 줄 전체를 옅게 칠하고 앞에 +·− 를 적는다
 * (색만으로 구분하지 않고, 가장자리에 띠를 긋지 않는다).
 * 목록의 파일마다 체크 상자가 있어 원래 폴더에 적용할 파일을 고른다 — 이미 적용한 파일은 ✓ 와 "적용함"으로 바뀌고 고를 수 없다.
 * 목록과 체크 상자는 턴에 적힌 파일(changes)만으로 그린다. 차이 글을 아직 읽는 중이거나 읽지 못했으면(text = null)
 * 오른쪽에 fallback(읽는 중 · 실패와 다시 시도)을 두고, 왼쪽에서는 그대로 적용할 파일을 고를 수 있다.
 * pick 이 없으면 목록 없이 차이만 보인다 (두 에이전트의 결과 견주기). focusPath 를 주면 처음에 그 파일로 옮겨 간다.
 */
export const DiffBrowser = memo(function DiffBrowser({
  changes,
  text,
  truncated,
  label,
  pick,
  focusPath,
  fallback,
}: {
  changes: FileChange[];
  text: string | null;
  truncated: boolean;
  /** 차이를 담은 곳의 이름 (화면 낭독용). */
  label: string;
  pick?: FilePick;
  focusPath?: string;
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

  // 표에서 파일을 눌러 들어왔으면 차이를 읽은 뒤 그 파일로 옮긴다.
  const start = focusPath ? parsed.findIndex((f) => f.path === focusPath) : -1;
  useEffect(() => {
    if (start > 0) jump(start);
  }, [start]);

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
  const rest = pick ? changes.filter((c) => !pick.applied.has(c.path)).map((c) => c.path) : [];
  const chosen = pick ? rest.filter((p) => !pick.off.includes(p)).length : 0;

  return (
    <div
      className={clsx("grid min-h-0 flex-1", pick ? "grid-cols-[minmax(240px,320px)_minmax(0,1fr)]" : "grid-cols-1")}
    >
      {pick && <nav aria-label={t("changes.fileList")} className="flex min-h-0 flex-col border-r border-line bg-overlay">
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
      </nav>}

      {!loaded ? (
        <div className="flex min-h-0 min-w-0 flex-col">{fallback}</div>
      ) : (
        <div
          ref={scroller}
          role="region"
          aria-label={label}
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
                    {change && pick?.applied.has(change.path) && (
                      <span className="flex shrink-0 items-center gap-1 text-xs text-fg-3">
                        <CircleCheck aria-hidden className="size-3.5 text-ok" />
                        {t("changes.appliedMark")}
                        {/* 한 파일만 되돌리기 — 다른 파일이 막혀 한꺼번에 되돌릴 수 없을 때의 길이기도 하다. */}
                        <button
                          type="button"
                          aria-label={t("changes.undoFile", { path: change.path })}
                          onClick={() => {
                            pick.onUndo(change.path);
                            scroller.current?.focus(); // 되돌리면 이 단추가 사라진다
                          }}
                          className="ml-1 rounded px-1.5 py-1 text-fg-2 underline decoration-line-strong underline-offset-[3px] transition-colors duration-[120ms] hover:text-fg"
                        >
                          {t("common.undo")}
                        </button>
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

export function Center({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 bg-screen p-8 text-center">
      {children}
    </div>
  );
}
