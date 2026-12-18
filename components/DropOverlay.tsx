"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { FolderInput, FolderPlus } from "lucide-react";
import { onDropPaths, resolveFolders } from "@/lib/bridge";
import { useApp } from "@/lib/store";

type Zone = "open" | "add";

const zoneAt = (x: number, y: number): Zone | null =>
  (document.elementFromPoint(x, y)?.closest("[data-drop-zone]")?.getAttribute("data-drop-zone") as Zone | null) ??
  null;

/**
 * 폴더를 창에 끌어다 놓으면 뜨는 두 갈래 영역.
 * 왼쪽 = 새 프로젝트로 열기(같은 폴더 프로젝트가 있으면 전환), 오른쪽 = 현재 프로젝트에 추가 폴더로.
 * 답변 화면과 같은 문법이다: 한 면을 무채색 선 하나로 나눈 두 칸이고, 포인터가 올라간 칸만 밝아진다.
 */
export function DropOverlay() {
  const active = useApp((s) => s.projects.find((p) => p.id === s.activeProject));
  const [drag, setDrag] = useState<{ count?: number; zone: Zone | null } | null>(null);

  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void onDropPaths(async (e) => {
      if (e.type === "leave") return setDrag(null);
      if (e.type !== "drop") {
        const zone = zoneAt(e.x, e.y);
        // over 는 초당 수십 번 온다 — 칸이 그대로면 같은 상태를 돌려줘 다시 그리지 않는다.
        return setDrag((d) =>
          e.type !== "enter" && d && d.zone === zone ? d : { count: e.type === "enter" ? e.count : d?.count, zone },
        );
      }
      const zone = zoneAt(e.x, e.y) ?? "open";
      setDrag(null);
      const { openFolders, projects, activeProject } = useApp.getState();
      const fail = (text: string) =>
        useApp.setState((s) => ({ toasts: [...s.toasts, { id: `${Date.now()}`, text, tone: "danger" }] }));
      let dirs: string[];
      try {
        dirs = await resolveFolders(e.paths);
      } catch (err) {
        return fail(`끌어다 놓은 폴더를 확인하지 못했습니다: ${String(err)}`);
      }
      if (!dirs.length) return fail("끌어다 놓은 항목에서 폴더를 찾지 못했습니다");
      const hasActive = projects.some((p) => p.id === activeProject);
      openFolders(dirs, zone === "add" && hasActive ? "add" : "open");
    }).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  if (!drag) return null;

  const zones: { id: Zone; icon: React.ReactNode; title: string; desc: string }[] = [
    {
      id: "open",
      icon: <FolderPlus />,
      title: "새 프로젝트로 열기",
      desc: "작업 폴더를 이 폴더로 바꿉니다. 여러 개를 놓으면 첫 폴더가 작업 폴더가 됩니다. 지금 대화는 원래 프로젝트에 보관됩니다.",
    },
    ...(active
      ? [
          {
            id: "add" as const,
            icon: <FolderInput />,
            title: `‘${active.name}’에 폴더 추가`,
            desc: "작업 폴더는 그대로 두고 에이전트가 함께 쓰는 폴더로 넣습니다. 편집 허용 이상이면 이 폴더의 파일도 고칠 수 있습니다. 대화와 세션은 그대로 이어집니다.",
          },
        ]
      : []),
  ];

  return (
    <div className="fixed inset-0 z-50 flex divide-x divide-line bg-chassis" aria-hidden>
      {zones.map((z) => {
        const on = (drag.zone ?? "open") === z.id;
        return (
          <div
            key={z.id}
            data-drop-zone={z.id}
            className={clsx(
              "flex min-w-0 flex-1 flex-col justify-center px-[7vw] pb-[6vh] transition-colors duration-100",
              on ? "bg-raised" : "bg-chassis",
            )}
          >
            <span className={clsx("[&_svg]:size-7", on ? "text-fg" : "text-fg-4")}>{z.icon}</span>
            <p
              className={clsx(
                "mt-5 text-[30px] leading-[1.2] font-bold tracking-[-0.03em] break-keep",
                on ? "text-fg" : "text-fg-3",
              )}
            >
              {z.title}
            </p>
            <p className={clsx("mt-3 max-w-[42ch] text-[14px] leading-6 break-keep", on ? "text-fg-2" : "text-fg-3")}>
              {z.desc}
            </p>
            {/* 놓을 자리 표시 — 전송 버튼과 같은 흰 막대. 자리는 늘 차지해서 칸을 옮겨도 글이 움직이지 않는다. */}
            <p className={clsx("mt-7 flex h-8 items-center gap-3 text-[13px]", !on && "invisible")}>
              <span className="inline-flex h-8 items-center rounded-md bg-fg px-3 font-semibold text-chassis">
                여기에 놓으세요
              </span>
              {drag.count && drag.count > 1 ? <span className="text-fg-2 tabular-nums">항목 {drag.count}개</span> : null}
            </p>
          </div>
        );
      })}
    </div>
  );
}
