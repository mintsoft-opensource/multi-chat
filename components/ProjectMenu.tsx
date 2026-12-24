"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowUpToLine, ChevronDown, FolderInput, FolderOpen, Pencil, Trash2, X } from "lucide-react";
import { pickFolders } from "@/lib/bridge";
import { rich, tn, useT } from "@/lib/i18n";
import { projectRunning, useApp } from "@/lib/store";
import { Button, fieldClass, floatClass } from "./ui";
import { useWorktreeLoss } from "./useWorktreeLoss";
import { WorktreeLossNote } from "./WorktreeLossNote";

const OPEN_EVENT = "multi-chat:open-project-menu";

/** 상단 바 밖(시작 화면의 프로젝트 이름)에서 이 패널을 열 때 쓴다. */
export const openProjectMenu = () => window.dispatchEvent(new Event(OPEN_EVENT));

const sectionLabel = "px-2.5 pt-2 pb-1 text-xs font-medium text-fg-3";
const footButton =
  "flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md text-[13px] text-fg-2 hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:text-fg-4 disabled:hover:bg-transparent disabled:hover:text-fg-4 [&_svg]:size-4";

/**
 * 지금 프로젝트의 제목이자 폴더 패널 — 상단 바의 "어디서".
 * 어느 프로젝트로 갈지는 왼쪽 사이드바가 맡고, 여기는 열려 있는 프로젝트 하나만 다룬다:
 * 이름 바꾸기 · 폴더 추가 · 작업 폴더 지정 · 폴더 빼기 · 목록에서 제거.
 */
export function ProjectMenu() {
  const t = useT();
  const projects = useApp((s) => s.projects);
  const activeId = useApp((s) => s.activeProject);
  const busy = useApp((s) => (s.activeProject ? projectRunning(s, s.activeProject) : false));
  const chatCount = useApp((s) => s.chats.filter((c) => c.projectId === s.activeProject).length);
  const { openFolders, addProjectDirs, removeProjectDir, setProjectRoot, renameProject, removeProject } =
    useApp.getState();
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  /** 패널을 연 요소 (상단 바 버튼 또는 시작 화면의 프로젝트 이름) — 닫으면 그리로 포커스를 돌려준다. */
  const opener = useRef<HTMLElement | null>(null);
  const ids = useId();
  const active = projects.find((p) => p.id === activeId);
  // 함께 지워질 대화 가운데 에이전트 작업 폴더를 쓴 것이 있으면 제거 확인에 한 줄을 덧붙인다 (확인이 열려 있을 때만 본다).
  const worktreeLoss = useWorktreeLoss({ projectId: activeId ?? "" }, open && confirming);

  /** 동작 뒤 포커스를 받던 요소가 사라졌으면 selector 요소(없으면 패널)로 옮긴다. */
  const keepFocus = (selector?: string) =>
    requestAnimationFrame(() => {
      const p = panel.current;
      if (!p || p.contains(document.activeElement)) return;
      const target = selector ? p.querySelector<HTMLElement>(selector) : null;
      // 그 사이 비활성이 된 버튼은 포커스를 받지 못한다 — 그때는 패널로.
      (target && !target.matches(":disabled") ? target : p).focus();
    });

  useEffect(() => {
    const show = () => {
      opener.current = document.activeElement as HTMLElement | null;
      setOpen(true);
    };
    window.addEventListener(OPEN_EVENT, show);
    return () => window.removeEventListener(OPEN_EVENT, show);
  }, []);

  // 닫히거나 다른 프로젝트로 바뀌면 고치던 이름·제거 확인은 접는다.
  useEffect(() => {
    setRenaming(false);
    setConfirming(false);
  }, [open, activeId]);

  // 열리면 포커스를 패널로, 닫힐 때 포커스가 사라졌으면 여는 버튼으로 돌려준다.
  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    return () => {
      // 패널이 DOM 에서 빠진 뒤에 판단한다 — 다른 곳을 눌러 포커스가 옮겨 갔으면 건드리지 않는다.
      requestAnimationFrame(() => {
        const a = document.activeElement;
        if (a && a !== document.body) return;
        // 여는 요소가 사라졌거나, 클릭으로 포커스를 받지 않는 환경(macOS WebKit)이라 body 였으면 상단 버튼으로.
        const o = opener.current;
        const back = o && o !== document.body && o.isConnected ? o : trigger.current;
        opener.current = null;
        back?.focus();
      });
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (renaming) {
        setRenaming(false);
        keepFocus("[data-rename-toggle]");
      } else if (confirming) {
        setConfirming(false);
        keepFocus("[data-remove-start]");
      } else setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open, renaming, confirming]);

  const pick = async (mode: "open" | "add") => {
    const dirs = await pickFolders(active?.dirs[0] ?? null);
    if (!dirs.length) return;
    if (mode === "add" && active) addProjectDirs(active.id, dirs);
    else openFolders(dirs, "open");
  };

  const triggerClass =
    "flex h-7 max-w-[46vw] min-w-0 items-center gap-1.5 rounded-md pr-1.5 pl-2 text-[13.5px] hover:bg-raised";

  // 열린 프로젝트가 없으면 패널 대신 곧바로 폴더를 고른다.
  if (!active) {
    return (
      <button type="button" onClick={() => void pick("open")} className={clsx(triggerClass, "text-fg-2 hover:text-fg")}>
        <FolderOpen className="size-4 shrink-0 text-fg-3" />
        <span className="truncate font-medium">{t("common.openFolder")}</span>
      </button>
    );
  }

  const extra = active.dirs.length - 1;
  const removeBlocked = projects.length < 2 || busy;

  return (
    <div
      ref={ref}
      className="relative min-w-0"
      // Tab 으로 패널 밖(다른 실제 요소)으로 나가면 닫는다. 요소가 사라져 생긴 blur(relatedTarget 없음)는 무시.
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null;
        if (open && next && !e.currentTarget.contains(next)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t("pmenu.foldersTitle", { dirs: active.dirs.join("\n") })}
        onClick={() => {
          opener.current = trigger.current;
          setOpen((v) => !v);
        }}
        className={clsx(triggerClass, open && "bg-raised")}
      >
        <FolderOpen className="size-4 shrink-0 text-fg-3" />
        <span className="truncate font-semibold tracking-[-0.01em] text-fg">{active.name}</span>
        {extra > 0 && (
          <span className="shrink-0 text-xs text-fg-3 tabular-nums">
            <span aria-hidden>+{extra}</span>
            <span className="sr-only">{tn("common.extraDirs", extra)}</span>
          </span>
        )}
        <ChevronDown className="size-3.5 shrink-0 text-fg-3" />
      </button>

      {open && (
        <div
          ref={panel}
          role="dialog"
          aria-label={t("pmenu.aria", { name: active.name })}
          tabIndex={-1}
          className={clsx(
            "absolute top-full left-0 z-40 mt-1.5 w-[420px] max-w-[calc(100vw-80px)] p-1 focus:outline-none",
            floatClass,
          )}
        >
          <div className="flex h-10 items-center gap-1 pr-1 pl-2.5">
            {renaming ? (
              <form
                className="min-w-0 flex-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  renameProject(active.id, String(new FormData(e.currentTarget).get("name") ?? ""));
                  setRenaming(false);
                  keepFocus("[data-rename-toggle]");
                }}
              >
                <input
                  name="name"
                  autoFocus
                  defaultValue={active.name}
                  aria-label={t("common.projectName")}
                  title={t("common.renameHint")}
                  onFocus={(e) => e.currentTarget.select()}
                  className={clsx(fieldClass, "-ml-1.5")}
                />
              </form>
            ) : (
              <p className="min-w-0 flex-1 truncate text-[14px] font-semibold tracking-[-0.01em] text-fg">
                {active.name}
              </p>
            )}
            <MiniButton
              label={renaming ? t("common.renameCancel") : t("common.rename")}
              data-rename-toggle
              onClick={() => setRenaming((v) => !v)}
            >
              {renaming ? <X /> : <Pencil />}
            </MiniButton>
          </div>

          <p className={sectionLabel}>
            {rich("pmenu.folders", { n: <span className="tabular-nums">{active.dirs.length}</span> })}
          </p>
          <ul>
            {active.dirs.map((d, i) => (
              <li key={d} className="group flex h-8 items-center gap-2 rounded-md pr-1 pl-2.5 hover:bg-raised">
                <span
                  className={clsx("min-w-0 flex-1 truncate font-mono text-xs", i === 0 ? "text-fg" : "text-fg-2")}
                  title={d}
                >
                  {d}
                </span>
                {i === 0 ? (
                  <span className="shrink-0 text-xs text-fg-3">{t("common.workDir")}</span>
                ) : (
                  <span className="flex shrink-0 opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100">
                    <MiniButton
                      label={t("pmenu.makeRoot")}
                      disabled={busy}
                      onClick={() => {
                        setProjectRoot(active.id, d);
                        keepFocus();
                      }}
                    >
                      <ArrowUpToLine />
                    </MiniButton>
                  </span>
                )}
                <MiniButton
                  label={i === 0 ? t("pmenu.removeRoot") : t("pmenu.removeDir")}
                  disabled={active.dirs.length < 2 || (i === 0 && busy)}
                  onClick={() => {
                    removeProjectDir(active.id, d);
                    keepFocus();
                  }}
                >
                  <X />
                </MiniButton>
              </li>
            ))}
          </ul>

          <div className="mx-1 my-1 border-t border-line" />
          {confirming ? (
            <div
              role="group"
              aria-label={t("pmenu.removeAria", { name: active.name })}
              aria-describedby={`${ids}-remove`}
              className="flex items-center gap-1.5 py-0.5 pr-0.5 pl-2.5"
            >
              <p id={`${ids}-remove`} className="min-w-0 flex-1 text-xs leading-[18px] break-keep text-fg-2">
                {t("pmenu.removeNote")}
                {chatCount > 0 && tn("common.chatsDeleted", chatCount)}
                <WorktreeLossNote loss={worktreeLoss} />
              </p>
              <Button
                size="sm"
                variant="danger"
                autoFocus
                onClick={() =>
                  worktreeLoss.confirm(() => {
                    setOpen(false);
                    removeProject(active.id);
                  })
                }
              >
                {t("pmenu.remove")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setConfirming(false);
                  keepFocus("[data-remove-start]");
                }}
              >
                {t("common.cancel")}
              </Button>
            </div>
          ) : (
            <div className="flex gap-1 p-0.5">
              <button type="button" onClick={() => void pick("add")} className={footButton}>
                <FolderInput />
                {t("pmenu.addFolder")}
              </button>
              <button
                type="button"
                disabled={removeBlocked}
                title={projects.length < 2 ? t("pmenu.onlyOne") : busy ? t("pmenu.busy") : t("pmenu.removeTitle")}
                data-remove-start
                onClick={() => setConfirming(true)}
                className={footButton}
              >
                <Trash2 />
                {t("common.removeFromList")}
              </button>
            </div>
          )}
          <p className="px-2.5 pt-1.5 pb-2 text-xs leading-5 text-fg-3">
            {rich("pmenu.footnote", {
              addDir: <Flag>--add-dir</Flag>,
              includeDirs: <Flag>--include-directories</Flag>,
            })}
          </p>
        </div>
      )}
    </div>
  );
}

const Flag = ({ children }: { children: ReactNode }) => (
  <code className="font-mono whitespace-nowrap text-fg-2">{children}</code>
);

function MiniButton({
  label,
  onClick,
  disabled,
  children,
  ...data
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
  [data: `data-${string}`]: boolean | string | undefined;
}) {
  return (
    <button
      type="button"
      {...data}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex size-7 items-center justify-center rounded text-fg-3 hover:bg-raised-2 hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent [&_svg]:size-3.5"
    >
      {children}
    </button>
  );
}
