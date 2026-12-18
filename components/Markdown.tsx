"use client";

import { memo, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import clsx from "clsx";
import { Check, Copy } from "lucide-react";
import { openExternal } from "@/lib/bridge";

interface HastLike {
  type?: string;
  value?: string;
  children?: HastLike[];
}
const hastText = (n: HastLike | undefined): string =>
  !n ? "" : n.type === "text" ? (n.value ?? "") : (n.children ?? []).map(hastText).join("");

export function CopyButton({ text, label = "복사" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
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

const components: Components = {
  // 웹뷰 안에서 링크를 따라가면 앱 화면이 바뀌므로 항상 시스템 브라우저로 연다.
  a: ({ href, children }) => (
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
        <CopyButton text={hastText(node as HastLike).replace(/\n$/, "")} label="코드 복사" />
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
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
