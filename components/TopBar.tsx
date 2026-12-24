"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleArrowUp,
  Columns3,
  FileDown,
  FilePenLine,
  LayoutGrid,
  LoaderCircle,
  Settings,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import { chatTitle } from "@/lib/chats";
import { useT, type MessageKey } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { Permission } from "@/lib/tools";
import { useUpdate } from "@/lib/update";
import { IsolationMenu } from "./IsolationMenu";
import { ProjectMenu } from "./ProjectMenu";
import { oneLine } from "./projectFormat";
import { IconButton, Segmented, floatClass } from "./ui";

/** 권한 단계 — 이름·설명은 문구 키 (그릴 때 지금 언어로 옮긴다). */
export const PERMISSIONS: Record<Permission, { label: MessageKey; desc: MessageKey; icon: ReactNode; tone: string }> = {
  safe: { label: "perm.safe", desc: "perm.safeDesc", icon: <ShieldCheck />, tone: "text-fg-3" },
  edit: { label: "perm.edit", desc: "perm.editDesc", icon: <FilePenLine />, tone: "text-warn" },
  full: { label: "perm.full", desc: "perm.fullDesc", icon: <ShieldAlert />, tone: "text-danger" },
};

function PermissionMenu() {
  const t = useT();
  const permission = useApp((s) => s.settings.permission);
  const { setPermission, openSettings } = useApp.getState();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const p = PERMISSIONS[permission];

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={t("topbar.permTitle")}
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          "flex h-7 items-center gap-1.5 rounded-md pr-1.5 pl-2 text-[13px] hover:bg-raised hover:text-fg",
          open ? "bg-raised text-fg" : "text-fg-2",
        )}
      >
        <span className={clsx("[&_svg]:size-4", p.tone)}>{p.icon}</span>
        {t(p.label)}
        <ChevronDown className="size-3.5 text-fg-3" />
      </button>
      {open && (
        <div role="menu" className={clsx("absolute top-full right-0 z-40 mt-1.5 w-80 p-1", floatClass)}>
          {(Object.keys(PERMISSIONS) as Permission[]).map((k) => {
            const item = PERMISSIONS[k];
            return (
              <button
                key={k}
                type="button"
                role="menuitemradio"
                aria-checked={permission === k}
                onClick={() => {
                  setOpen(false);
                  // 위험 단계는 설정에서 확인 문구를 거쳐야 켜진다.
                  if (k === "full" && permission !== "full") openSettings("permission", "full");
                  else setPermission(k);
                }}
                className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-raised"
              >
                <span className={clsx("mt-0.5 [&_svg]:size-4", item.tone)}>{item.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium text-fg">{t(item.label)}</span>
                  <span className="block text-xs leading-[18px] text-fg-3">{t(item.desc)}</span>
                </span>
                {permission === k && <Check className="mt-0.5 size-4 shrink-0 text-fg" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 지금 열린 대화의 이름 — 프로젝트 이름 뒤에 경로처럼 잇는다.
 * 사이드바를 접어 대화 목록이 안 보일 때도 어느 대화에 있는지 알 수 있다.
 * 이름이 바로 아래 질문 띠에 크게 적힌 질문과 같으면(질문을 한 번만 한 대화) 적지 않는다 — 같은 말을 두 번 하지 않는다.
 * 질문을 이어 가거나 이름을 바꾼 대화에서만 나타난다.
 */
function ChatTitle() {
  const t = useT();
  const title = useApp((s) => (s.activeChat ? (s.chats.find((c) => c.id === s.activeChat)?.title ?? null) : null));
  const asking = useApp((s) => {
    const last = s.rounds.at(-1);
    return last ? chatTitle(last.prompt) : null;
  });
  if (!title || title === asking) return null;
  const text = oneLine(title);
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <ChevronRight aria-hidden className="size-3.5 shrink-0 text-fg-4" />
      <p title={text} className="truncate text-[13px] text-fg-2">
        <span className="sr-only">{t("topbar.currentChat")}</span>
        {text}
      </p>
    </div>
  );
}

/**
 * 새 버전 알림 — 새 버전을 찾았을 때만 나타나는 조용한 한 조각. 일을 막지 않고, 누르면 내용과 설치로 이어진다.
 * 설치가 시작되면 같은 자리가 진행 상태를 보여 준다 (대화상자를 닫아도 여기서 다시 열 수 있다).
 */
function UpdateNotice() {
  const t = useT();
  const info = useUpdate((s) => s.info);
  const phase = useUpdate((s) => s.phase);
  const progress = useUpdate((s) => s.progress);
  if (!info) return null;
  const busy = phase === "preparing" || phase === "downloading" || phase === "installing";
  return (
    <button
      type="button"
      title={busy ? t("topbar.updateProgress") : t("topbar.updateAvailable", { version: info.version })}
      onClick={() => useUpdate.getState().openDialog(true)}
      className="flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-raised pr-2.5 pl-2 text-[13px] whitespace-nowrap text-fg shadow-[inset_0_0_0_1px_var(--color-line-2)] transition-colors duration-[120ms] hover:bg-raised-2"
    >
      {busy ? (
        <>
          <LoaderCircle aria-hidden className="size-4 animate-spin text-fg-2" />
          {t("topbar.updating")}
          {phase === "downloading" && progress != null && (
            <span className="text-fg-3 tabular-nums">{Math.round(progress * 100)}%</span>
          )}
        </>
      ) : (
        <>
          <CircleArrowUp aria-hidden className="size-4 text-fg-2" />
          {t("topbar.newVersion")} <span className="tabular-nums">{info.version}</span>
        </>
      )}
    </button>
  );
}

/**
 * 상단 바. 왼쪽은 "어디서"(지금 프로젝트와 그 폴더, 그 안의 어느 대화), 오른쪽은 "어떻게"(작업 폴더 분리 · 권한 · 배치 · 내보내기 · 설정).
 * 앱 이름과 프로젝트·대화 목록은 왼쪽 사이드바에 있다.
 */
export function TopBar() {
  const t = useT();
  const layout = useApp((s) => s.layout);
  const activeChat = useApp((s) => s.activeChat);
  const { setLayout, openSettings, exportChat } = useApp.getState();

  return (
    <header className="flex h-11 shrink-0 items-center gap-1 border-b border-line bg-chassis pr-2 pl-2">
      <ProjectMenu />
      <ChatTitle />

      <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-3">
        <UpdateNotice />
        <IsolationMenu />
        <PermissionMenu />
        <Segmented
          label={t("topbar.layout")}
          value={layout}
          onChange={setLayout}
          options={[
            {
              value: "columns",
              title: t("topbar.columnsTitle"),
              label: (
                <>
                  <Columns3 />
                  {t("topbar.columns")}
                </>
              ),
            },
            {
              value: "auto",
              title: t("topbar.gridTitle"),
              label: (
                <>
                  <LayoutGrid />
                  {t("topbar.grid")}
                </>
              ),
            },
          ]}
        />
        <IconButton
          label={activeChat ? t("topbar.export") : t("topbar.exportEmpty")}
          disabled={!activeChat}
          onClick={() => activeChat && void exportChat(activeChat)}
        >
          <FileDown />
        </IconButton>
        <IconButton label={t("common.settings")} onClick={() => openSettings("agents")}>
          <Settings />
        </IconButton>
      </div>
    </header>
  );
}

export function Banner({
  tone,
  children,
  action,
}: {
  tone: "danger" | "warn";
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div
      role="status"
      className={clsx(
        "flex h-8 shrink-0 items-center gap-2 border-b border-line px-3.5 text-xs [&>svg]:size-3.5 [&>svg]:shrink-0",
        // 바탕은 늘 무채색 — 화면 위쪽에 색 띠를 만들지 않는다. 위험도는 아이콘 색과 글 굵기로만 알린다.
        "bg-chassis",
        tone === "danger" ? "text-danger" : "text-warn",
      )}
    >
      {tone === "danger" ? <ShieldAlert /> : <TriangleAlert />}
      <span className={clsx("min-w-0 flex-1 truncate", tone === "danger" ? "font-medium text-fg" : "text-fg-2")}>
        {children}
      </span>
      {action}
    </div>
  );
}
