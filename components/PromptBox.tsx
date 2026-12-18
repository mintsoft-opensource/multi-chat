"use client";

import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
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
}

/** Enter 전송 · Shift+Enter 줄바꿈. 한글 IME 조합 중 Enter 는 전송하지 않는다. */
export function PromptBox({ value, onChange, onSubmit, placeholder, disabled, maxHeight = 220, className, ariaLabel, id }: Props) {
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
      className={clsx(
        "block w-full resize-none bg-transparent leading-6 text-fg placeholder:text-fg-3 focus:outline-none focus-visible:outline-none",
        className,
      )}
    />
  );
}
