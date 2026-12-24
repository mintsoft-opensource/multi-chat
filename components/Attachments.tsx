"use client";

import clsx from "clsx";
import { FileText, Image as ImageIcon, X } from "lucide-react";
import { revealPath } from "@/lib/bridge";
import { intlLocale, useT } from "@/lib/i18n";
import type { Attachment } from "@/lib/store";

/** 파일 크기를 짧게 — 12 KB · 3.4 MB. 단위는 언어와 무관하고 숫자만 지역 형식을 따른다. */
export function formatBytes(bytes: number): string {
  const num = (v: number, digits: number) =>
    new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: digits }).format(v);
  if (bytes < 1024) return `${num(Math.max(0, bytes), 0)} B`;
  if (bytes < 1024 * 1024) return `${num(bytes / 1024, bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${num(bytes / (1024 * 1024), 1)} MB`;
  return `${num(bytes / (1024 * 1024 * 1024), 1)} GB`;
}

const PASTE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};
/** 붙여 넣은 이미지의 확장자 (점 없이). 모르는 형식은 png 로 둔다. */
export const pastedImageExt = (mime: string) => PASTE_EXT[mime.toLowerCase()] ?? "png";

/**
 * 이름은 가운데가 아니라 확장자 앞에서 줄인다 — "아주-긴-스크린샷-이름….png" 처럼 무슨 파일인지 끝까지 보이게.
 */
function FileName({ name }: { name: string }) {
  const dot = name.lastIndexOf(".");
  const split = dot > 0 && name.length - dot <= 8;
  return (
    <span className="flex min-w-0">
      <span className="truncate">{split ? name.slice(0, dot) : name}</span>
      {split && <span className="shrink-0">{name.slice(dot)}</span>}
    </span>
  );
}

const chipBase = "inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md text-[13px]";

/**
 * 첨부 하나. onRemove 가 있으면 전송창에 넣어 둔 것(뺄 수 있다), 없으면 이미 보낸 것(누르면 파일 위치를 연다).
 * 종류는 아이콘으로, 크기는 옆에 흐리게 — 색은 쓰지 않는다.
 */
export function AttachmentChip({
  item,
  onRemove,
  tone = "raised",
}: {
  item: Attachment;
  onRemove?: () => void;
  /** 놓이는 바탕에 따라 한 단계 밝은 면을 고른다. */
  tone?: "raised" | "raised-2";
}) {
  const t = useT();
  const size = formatBytes(item.size);
  const Icon = item.kind === "image" ? ImageIcon : FileText;
  const inner = (
    <>
      <Icon aria-hidden className="size-3.5 shrink-0 text-fg-3" />
      <span className="sr-only">{t(item.kind === "image" ? "attach.kindImage" : "attach.kindFile")}</span>
      <span className="flex max-w-[22ch] min-w-0 text-fg">
        <FileName name={item.name} />
      </span>
      {item.size > 0 && <span className="shrink-0 text-xs text-fg-3 tabular-nums">{size}</span>}
    </>
  );
  const fill = tone === "raised-2" ? "bg-raised-2" : "bg-raised";

  if (!onRemove)
    return (
      <button
        type="button"
        title={t("attach.revealTitle", { name: item.name, size })}
        onClick={() => void revealPath(item.path).catch(() => {})}
        className={clsx(chipBase, fill, "px-2 transition-colors duration-[120ms] hover:bg-line-2")}
      >
        {inner}
      </button>
    );
  return (
    <span title={item.name} className={clsx(chipBase, fill, "pr-1 pl-2")}>
      {inner}
      <button
        type="button"
        aria-label={t("attach.remove", { name: item.name })}
        title={t("attach.remove", { name: item.name })}
        onClick={onRemove}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded text-fg-3 hover:bg-line-2 hover:text-fg"
      >
        <X aria-hidden className="size-3.5" />
      </button>
    </span>
  );
}

/**
 * 보낸 질문에 딸린 첨부 묶음 (질문 띠·답변 칸의 질문 아래).
 * limit 을 주면 그만큼만 보이고 나머지는 "외 N개"로 접는다 — 누르면 onMore (질문 띠가 펼쳐진다).
 */
export function SentAttachments({
  items,
  limit,
  onMore,
  className,
}: {
  items: Attachment[];
  limit?: number;
  onMore?: () => void;
  className?: string;
}) {
  const t = useT();
  if (!items.length) return null;
  const shown = limit != null && items.length > limit ? items.slice(0, limit) : items;
  const rest = items.length - shown.length;
  return (
    <ul aria-label={t("attach.sentAria")} className={clsx("flex flex-wrap items-center gap-1.5", className)}>
      {shown.map((a) => (
        <li key={a.path} className="flex max-w-full min-w-0">
          <AttachmentChip item={a} />
        </li>
      ))}
      {rest > 0 && (
        <li>
          <button
            type="button"
            onClick={onMore}
            className="inline-flex h-7 items-center rounded-md px-2 text-xs text-fg-3 transition-colors duration-[120ms] hover:bg-raised hover:text-fg"
          >
            {t("common.more", { n: rest })}
          </button>
        </li>
      )}
    </ul>
  );
}
