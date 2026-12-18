"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns3,
  FilePenLine,
  LayoutGrid,
  Settings,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import { chatTitle } from "@/lib/chats";
import { useApp } from "@/lib/store";
import type { Permission } from "@/lib/tools";
import { ProjectMenu } from "./ProjectMenu";
import { oneLine } from "./projectFormat";
import { IconButton, Segmented, floatClass } from "./ui";

export const PERMISSIONS: Record<Permission, { label: string; desc: string; icon: ReactNode; tone: string }> = {
  safe: {
    label: "읽기 전용",
    desc: "파일 수정·명령 실행 전에 CLI 기본 확인을 따릅니다 (비대화형이라 대부분 거부됨).",
    icon: <ShieldCheck />,
    tone: "text-fg-3",
  },
  edit: {
    label: "편집 허용",
    desc: "작업 폴더와 프로젝트 추가 폴더의 파일 편집을 자동 승인합니다.",
    icon: <FilePenLine />,
    tone: "text-warn",
  },
  full: {
    label: "전체 자동 승인",
    desc: "모든 명령 실행과 파일 변경을 확인 없이 승인합니다.",
    icon: <ShieldAlert />,
    tone: "text-danger",
  },
};

function PermissionMenu() {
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
        title="에이전트에게 허용할 권한"
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          "flex h-7 items-center gap-1.5 rounded-md pr-1.5 pl-2 text-[13px] hover:bg-raised hover:text-fg",
          open ? "bg-raised text-fg" : "text-fg-2",
        )}
      >
        <span className={clsx("[&_svg]:size-4", p.tone)}>{p.icon}</span>
        {p.label}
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
                  <span className="block text-[13px] font-medium text-fg">{item.label}</span>
                  <span className="block text-xs leading-[18px] text-fg-3">{item.desc}</span>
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
        <span className="sr-only">지금 대화: </span>
        {text}
      </p>
    </div>
  );
}

/**
 * 상단 바. 왼쪽은 "어디서"(지금 프로젝트와 그 폴더, 그 안의 어느 대화), 오른쪽은 "어떻게"(권한 · 배치 · 설정).
 * 앱 이름과 프로젝트·대화 목록은 왼쪽 사이드바에 있다.
 */
export function TopBar() {
  const layout = useApp((s) => s.layout);
  const { setLayout, openSettings } = useApp.getState();

  return (
    <header className="flex h-11 shrink-0 items-center gap-1 border-b border-line bg-chassis pr-2 pl-2">
      <ProjectMenu />
      <ChatTitle />

      <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-3">
        <PermissionMenu />
        <Segmented
          label="답변 칸 배치"
          value={layout}
          onChange={setLayout}
          options={[
            {
              value: "columns",
              title: "한 줄로 나란히 (가로 스크롤)",
              label: (
                <>
                  <Columns3 />열
                </>
              ),
            },
            {
              value: "auto",
              title: "창 크기에 맞춰 자동 배치",
              label: (
                <>
                  <LayoutGrid />
                  격자
                </>
              ),
            },
          ]}
        />
        <IconButton label="설정" onClick={() => openSettings("agents")}>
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
      <span className={clsx("min-w-0 flex-1 truncate", tone === "danger" ? "font-medium text-fg" : "text-fg-2")}>{children}</span>
      {action}
    </div>
  );
}
