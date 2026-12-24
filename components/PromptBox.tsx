"use client";

import {
  useLayoutEffect,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
  type TextareaHTMLAttributes,
} from "react";
import clsx from "clsx";

/**
 * 입력창에 덧붙일 속성 — 자주 쓰는 질문 목록이 `/` 로 열려 있는 동안 입력창이 다루는 목록과 지금 가리키는 항목을 읽어 주게
 * 한다. 목록이 닫히면 빈 객체라 보통의 여러 줄 입력창으로 돌아간다. textarea 에는 combobox 역할을 주지 않는다 (ARIA in HTML).
 */
export type PromptInputProps = Pick<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  | "aria-controls"
  | "aria-activedescendant"
  | "aria-autocomplete"
  | "aria-describedby"
>;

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
  /**
   * 키를 먼저 받는다 — true 를 돌려주면 그 키를 썼다는 뜻이라 전송·줄바꿈을 하지 않는다.
   * 전송창의 자주 쓰는 질문 목록(`/` 로 연 것)이 화살표·Enter·Esc 를 받을 때 쓴다.
   */
  onKey?: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** 입력창에 덧붙일 aria 속성 — 목록이 열려 있는 동안 지금 가리키는 항목을 읽어 주게. */
  inputProps?: PromptInputProps;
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
  onKey,
  inputProps,
}: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, [value, maxHeight]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (onKey?.(e)) return;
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
      {...inputProps}
      className={clsx(
        "block w-full resize-none bg-transparent leading-6 text-fg placeholder:text-fg-3 focus:outline-none focus-visible:outline-none",
        className,
      )}
    />
  );
}
