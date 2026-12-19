"use client";

import { memo, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import clsx from "clsx";
import { Check, Copy, Image as ImageIcon } from "lucide-react";
import { openExternal } from "@/lib/bridge";
import { useT } from "@/lib/i18n";

interface HastLike {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastLike[];
}
const hastText = (n: HastLike | undefined): string =>
  !n ? "" : n.type === "text" ? (n.value ?? "") : (n.children ?? []).map(hastText).join("");

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  label ??= t("common.copy");
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          window.setTimeout(() => setDone(false), 1200);
        } catch {
          /* 클립보드 권한 거부 — 조용히 무시 */
        }
      }}
      className="inline-flex size-6 items-center justify-center rounded text-fg-3 hover:bg-raised hover:text-fg"
    >
      {done ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
    </button>
  );
}

/**
 * 마크다운 이미지는 불러오지 않는다 — 외부 주소의 그림을 저절로 받으면 추적 픽셀처럼 IP·열람 사실이 새어 나간다
 * (답변 본문과 업데이트 안내문 모두). 대신 대체 글과 주소를 적은 링크(data-image)로 바꿔, 누를 때만 시스템 브라우저로 연다.
 * 링크 안의 이미지는 대체 글만 남긴다 (링크 안에 링크를 두지 않게).
 */
function imagesAsLinks() {
  const walk = (node: HastLike, inLink: boolean) => {
    if (!node.children) return;
    node.children = node.children.map((child): HastLike => {
      if (child.type === "element" && child.tagName === "img") {
        const src = typeof child.properties?.src === "string" ? child.properties.src : "";
        const alt = typeof child.properties?.alt === "string" ? child.properties.alt : "";
        if (inLink || !src) return { type: "text", value: alt };
        return {
          type: "element",
          tagName: "a",
          properties: { href: src, dataImage: true },
          children: alt ? [{ type: "text", value: alt }] : [],
        };
      }
      walk(child, inLink || (child.type === "element" && child.tagName === "a"));
      return child;
    });
  };
  return (tree: HastLike) => walk(tree, false);
}
const rehypePlugins = [imagesAsLinks];

/** 이미지 대신 보이는 링크 — 그림 표시, 대체 글(없으면 "이미지"), 주소. */
function ImageLink({ href, alt }: { href?: string; alt: string }) {
  const t = useT();
  return (
    <a
      href={href}
      title={href ? t("markdown.imageTitle", { url: href }) : undefined}
      onClick={(e) => {
        e.preventDefault();
        if (href) void openExternal(href);
      }}
      className="inline-flex max-w-full items-baseline gap-1 align-bottom"
    >
      <ImageIcon aria-hidden className="size-3.5 shrink-0 self-center" />
      <span className="shrink-0">{alt || t("markdown.image")}</span>
      {href && <span className="min-w-0 truncate text-fg-3">{href}</span>}
    </a>
  );
}

/** 코드 블록 복사 단추 — 마크다운 렌더러는 memo 라서 훅을 부르는 컴포넌트로 따로 둬 언어 변경을 따른다. */
function CodeCopy({ text }: { text: string }) {
  const t = useT();
  return <CopyButton text={text} label={t("markdown.copyCode")} />;
}

const components: Components = {
  // 웹뷰 안에서 링크를 따라가면 앱 화면이 바뀌므로 항상 시스템 브라우저로 연다.
  a: ({ node, href, children }) =>
    (node as HastLike | undefined)?.properties?.dataImage ? (
      <ImageLink href={href} alt={hastText(node as HastLike)} />
    ) : (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          if (href) void openExternal(href);
        }}
      >
        {children}
      </a>
    ),
  pre: ({ node, children }) => (
    <div className="group/code relative my-3">
      <div className="absolute top-1.5 right-1.5 opacity-0 transition-opacity group-focus-within/code:opacity-100 group-hover/code:opacity-100">
        <CodeCopy text={hastText(node as HastLike).replace(/\n$/, "")} />
      </div>
      <pre>{children}</pre>
    </div>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table>{children}</table>
    </div>
  ),
};

/** streaming 이면 글 끝에 에이전트 색 커서가 붙는다 (globals.css .answer.streaming). */
export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <div className={clsx("answer prose prose-sm max-w-none break-words", streaming && "streaming")}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={rehypePlugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
