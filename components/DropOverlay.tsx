"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { FolderInput, FolderPlus, Paperclip } from "lucide-react";
import { classifyDropped, onDropPaths } from "@/lib/bridge";
import { t as tr, tn, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

type Zone = "open" | "add";

const zoneAt = (x: number, y: number): Zone | null =>
  (document.elementFromPoint(x, y)?.closest("[data-drop-zone]")?.getAttribute("data-drop-zone") as Zone | null) ?? null;

/**
 * 폴더나 파일을 창에 끌어다 놓으면 뜨는 영역.
 * 폴더는 두 갈래다: 왼쪽 = 새 프로젝트로 열기(같은 폴더 프로젝트가 있으면 전환), 오른쪽 = 현재 프로젝트에 추가 폴더로.
 * 파일·이미지는 어느 칸에 놓든 전송창의 첨부가 된다 — 끄는 동안에는 폴더인지 파일인지 알 수 없어서,
 * 칸을 따로 두지 않고 아래 한 줄로 알린다.
 * 답변 화면과 같은 문법이다: 한 면을 무채색 선 하나로 나눈 두 칸이고, 포인터가 올라간 칸만 밝아진다.
 */
export function DropOverlay() {
  const t = useT();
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
      const { openFolders, attachPaths, projects, activeProject } = useApp.getState();
      const fail = (text: string) =>
        useApp.setState((s) => ({ toasts: [...s.toasts, { id: `${Date.now()}`, text, tone: "danger" }] }));
      let dropped: { dirs: string[]; files: string[] };
      try {
        dropped = await classifyDropped(e.paths);
      } catch (err) {
        return fail(tr("drop.checkFailed", { error: String(err) }));
      }
      const { dirs, files } = dropped;
      if (!dirs.length && !files.length) return fail(tr("drop.noFolder"));
      // 파일은 첨부로 (넘치거나 복사하지 못한 것은 스토어가 알린다), 폴더는 놓은 칸에 따라 프로젝트로.
      if (files.length) void attachPaths(files);
      if (!dirs.length) return;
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
      title: t("drop.newProject"),
      desc: t("drop.newProjectDesc"),
    },
    ...(active
      ? [
          {
            id: "add" as const,
            icon: <FolderInput />,
            title: t("drop.addTo", { name: active.name }),
            desc: t("drop.addToDesc"),
          },
        ]
      : []),
  ];

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-chassis" aria-hidden>
      <div className="flex min-h-0 flex-1 divide-x divide-line">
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
                  {t("drop.dropHere")}
                </span>
                {drag.count && drag.count > 1 ? (
                  <span className="text-fg-2 tabular-nums">{tn("drop.items", drag.count)}</span>
                ) : null}
              </p>
            </div>
          );
        })}
      </div>
      {/* 파일은 칸을 가리지 않는다 — 두 칸 아래에 걸친 한 줄로 알린다. */}
      <p className="flex shrink-0 items-center gap-3 border-t border-line px-[7vw] py-5 text-[14px] leading-6 break-keep text-fg-2">
        <Paperclip className="size-4 shrink-0 text-fg-3" />
        {t("drop.filesNote")}
      </p>
    </div>
  );
}
