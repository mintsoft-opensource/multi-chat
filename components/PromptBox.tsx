"use client";

import { useLayoutEffect, useRef, type ClipboardEvent, type KeyboardEvent } from "react";
import clsx from "clsx";

interface Props {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  placeholder: string;
  disabled?: boolean;
  maxHeight?: number;
  className?: string;
  ariaLabel: string;
  id?: string;
  /** 붙여넣기 — 전송창이 클립보드의 이미지를 첨부로 받을 때 쓴다. */
  onPaste?: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
}

/** Enter 전송 · Shift+Enter 줄바꿈. 한글 IME 조합 중 Enter 는 전송하지 않는다. */
export function PromptBox({
  value,
  onChange,
  onSubmit,
  placeholder,
  disabled,
  maxHeight = 220,
  className,
  ariaLabel,
  id,
  onPaste,
}: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, [value, maxHeight]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (!disabled && value.trim()) onSubmit();
  };

  return (
    <textarea
      ref={ref}
      id={id}
      rows={1}
      value={value}
      aria-label={ariaLabel}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      className={clsx(
        "block w-full resize-none bg-transparent leading-6 text-fg placeholder:text-fg-3 focus:outline-none focus-visible:outline-none",
        className,
      )}
    />
  );
}
