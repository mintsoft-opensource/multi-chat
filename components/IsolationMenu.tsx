"use client";

import { useEffect, useId, useRef, useState, type ComponentType } from "react";
import clsx from "clsx";
import { ChevronDown, EyeOff, FileDiff, FolderSync, GitBranch, LoaderCircle, Split } from "lucide-react";
import { useT, type MessageKey } from "@/lib/i18n";
import { chatRunning, projectRunning, useApp } from "@/lib/store";
import { Button, Switch, floatClass } from "./ui";

/** 설명 네 줄 — 줄마다 무엇에 대한 말인지 그림으로 먼저 가린다. */
const POINTS: [ComponentType<{ className?: string; "aria-hidden"?: boolean }>, MessageKey][] = [
  [Split, "isolate.point1"],
  [FileDiff, "isolate.point2"],
  [EyeOff, "isolate.point3"],
  [GitBranch, "isolate.point4"],
];

/**
 * 작업 폴더 분리 — 상단 바 "어떻게" 묶음의 한 조각 (권한 옆). 지금 프로젝트에만 걸리는 설정이라 프로젝트가 없으면 숨는다.
 * 꺼져 있을 때는 옆의 권한 단추처럼 조용하고, 켜면 단추가 밝은 면으로 채워지고 "켜짐"이 붙어 한눈에 보인다
 * (가장자리에 색을 긋지 않는다 — 켜짐은 면과 글로만 말한다).
 * 누르면 무엇이 달라지는지 설명과 스위치가 뜨고, 켜져 있을 때는 "원래 폴더 상태로 다시 맞추기"가 함께 나온다.
 */
export function IsolationMenu() {
  const t = useT();
  const project = useApp((s) => s.projects.find((p) => p.id === s.activeProject));
  // 응답 중인 에이전트는 이미 정해진 폴더에서 돌고 있어, 그동안은 바꿀 수 없다 (스토어도 거절한다).
  const running = useApp((s) => (s.activeProject ? projectRunning(s, s.activeProject) : false));
  const hasChat = useApp((s) => !!s.activeChat);
  const chatBusy = useApp((s) => (s.activeChat ? chatRunning(s, s.activeChat) : false));
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    // 닫으면 묻던 것도 접는다 — 다시 열었을 때 "다시 맞출까요?"가 남아 있지 않게.
    const close = () => {
      setOpen(false);
      setConfirming(false);
    };
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      close();
      trigger.current?.focus();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  if (!project) return null;
  const on = !!project.isolate;
  const syncBlocked = !hasChat ? t("isolate.syncNoChat") : chatBusy ? t("isolate.syncBusy") : null;

  const sync = async () => {
    setSyncing(true);
    // 결과(몇 개를 맞췄는지·실패)는 스토어가 알림으로 알린다.
    await useApp.getState().syncWorkspaces();
    setSyncing(false);
    setConfirming(false);
    // 할 일을 마쳤으니 접는다 — 결과 알림이 같은 자리(오른쪽 위)에 뜬다.
    setOpen(false);
    trigger.current?.focus();
  };

  return (
    <div ref={ref} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t(on ? "isolate.triggerOn" : "isolate.triggerOff")}
        onClick={() => {
          setOpen((v) => !v);
          setConfirming(false);
        }}
        className={clsx(
          "flex h-7 items-center gap-1.5 rounded-md pr-1.5 pl-2 text-[13px] whitespace-nowrap transition-colors duration-[120ms]",
          on
            ? "bg-raised-2 text-fg hover:bg-line-2"
            : clsx("hover:bg-raised hover:text-fg", open ? "bg-raised text-fg" : "text-fg-2"),
        )}
      >
        <Split aria-hidden className={clsx("size-4", on ? "text-fg" : "text-fg-3")} />
        <span className={clsx(on && "font-medium")}>{t("isolate.label")}</span>
        {on ? (
          <span className="text-xs text-fg-2">{t("isolate.stateOn")}</span>
        ) : (
          <span className="sr-only">{t("isolate.stateOff")}</span>
        )}
        <ChevronDown aria-hidden className="size-3.5 text-fg-3" />
      </button>

      {open && (
        <div
          ref={panel}
          role="dialog"
          aria-labelledby={titleId}
          tabIndex={-1}
          className={clsx("absolute top-full right-0 z-40 mt-1.5 w-[392px] p-4 focus:outline-none", floatClass)}
        >
          <div className="flex items-center gap-4">
            <h3 id={titleId} className="min-w-0 flex-1 text-[14px] leading-5 font-semibold text-fg">
              {t("isolate.title")}
            </h3>
            <span className="flex shrink-0 items-center gap-2">
              <span aria-hidden className={clsx("text-xs", on ? "font-medium text-fg" : "text-fg-3")}>
                {t(on ? "isolate.stateOn" : "isolate.stateOff")}
              </span>
              <Switch
                checked={on}
                disabled={running}
                label={t("isolate.switch", { name: project.name })}
                onChange={(v) => useApp.getState().setIsolation(project.id, v)}
              />
            </span>
          </div>
          <p className="mt-1.5 text-[13px] leading-5 break-keep text-fg-2">
            {t(on ? "isolate.leadOn" : "isolate.leadOff")}
          </p>

          {running && (
            <p className="mt-3 rounded-md bg-raised px-2.5 py-2 text-xs leading-[18px] break-keep text-fg-2">
              {t("isolate.busy")}
            </p>
          )}

          <ul className="mt-3.5 space-y-2.5">
            {POINTS.map(([Icon, key]) => (
              <li key={key} className="flex gap-2.5 text-xs leading-[18px] break-keep text-fg-3">
                <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-fg-3" />
                <span className="min-w-0">{t(key)}</span>
              </li>
            ))}
          </ul>

          {on && (
            <div className="mt-4 border-t border-line pt-3.5">
              {confirming ? (
                <div role="group" aria-label={t("isolate.sync")}>
                  <p className="text-[13px] leading-5 break-keep text-fg">{t("isolate.syncConfirm")}</p>
                  <div className="mt-2.5 flex gap-1.5">
                    <Button size="sm" variant="danger" autoFocus disabled={syncing} onClick={() => void sync()}>
                      {syncing && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
                      {syncing ? t("isolate.syncing") : t("isolate.syncDo")}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={syncing} onClick={() => setConfirming(false)}>
                      {t("common.cancel")}
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <Button size="sm" disabled={!!syncBlocked} onClick={() => setConfirming(true)}>
                    <FolderSync aria-hidden className="size-3.5" />
                    {t("isolate.sync")}
                  </Button>
                  <p className="mt-2 text-xs leading-[18px] break-keep text-fg-3">
                    {syncBlocked ?? t("isolate.syncDesc")}
                  </p>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
