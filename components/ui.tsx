"use client";

import {
  forwardRef,
  useEffect,
  useRef,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { Check, Minus } from "lucide-react";

const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/**
 * 라디오 묶음·메뉴의 방향키 이동: 묶음(currentTarget) 안에서 selector 에 맞는 쓸 수 있는 항목 사이를 옮긴다.
 * 위·아래·왼쪽·오른쪽 화살표는 다음·앞 항목(끝에서는 처음으로), Home·End 는 처음·끝.
 * select 면 옮긴 항목을 바로 고른다 (라디오 묶음 — 고른 항목만 Tab 으로 들어오는 roving tabindex 와 함께 쓴다).
 */
export function rovingKeyDown(e: ReactKeyboardEvent<HTMLElement>, selector: string, select = false) {
  const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(selector)].filter((el) => !el.disabled);
  if (!items.length) return;
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  let next: number;
  if (e.key === "Home") next = 0;
  else if (e.key === "End") next = items.length - 1;
  else if (e.key in STEP) next = at < 0 ? 0 : (at + STEP[e.key] + items.length) % items.length;
  else return;
  e.preventDefault();
  items[next].focus();
  if (select && next !== at) items[next].click();
}

/** `--agent` 를 주입해 하위에서 `bg-(--agent)` 등으로 쓴다. */
export const agentVars = (color: string) => ({ "--agent": color }) as CSSProperties;

/**
 * 에이전트 색 조각 — 앱 아이콘에서 흰 막대 끝에 붙는 그 조각이다.
 * 16색은 색만으로 구분되지 않으므로 항상 이름 옆에 둔다 (이름이 없는 자리는 title·aria 로 보완).
 * hollow = 꺼짐·미설치.
 */
export function AgentTip({
  color,
  size = 10,
  hollow,
  className,
}: {
  color: string;
  size?: 8 | 10 | 12;
  hollow?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      style={agentVars(color)}
      className={clsx(
        "inline-block shrink-0 rounded-[2.5px]",
        size === 8 && "size-2",
        size === 10 && "size-2.5",
        size === 12 && "size-3",
        hollow ? "shadow-[inset_0_0_0_1.5px_var(--agent)]" : "bg-(--agent)",
        className,
      )}
    />
  );
}

/** 앱 마크 — 작업 표시줄 아이콘과 같은 그림(타일째). 막대만 그리면 작은 크기에서 햄버거 메뉴로 읽힌다. */
export function AppMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 1024 1024" className={clsx("size-[22px] shrink-0", className)}>
      <rect width="1024" height="1024" rx="224" fill="#2E3037" />
      <g fill="#EDEEF0">
        <rect x="192" y="240" width="640" height="128" />
        <rect x="192" y="448" width="427" height="128" />
        <rect x="192" y="656" width="533" height="128" />
      </g>
      <rect x="685" y="240" width="147" height="128" fill="#D97757" />
      <rect x="519" y="448" width="100" height="128" fill="#10A37F" />
      <rect x="618" y="656" width="107" height="128" fill="#7570F1" />
    </svg>
  );
}

type Variant = "primary" | "secondary" | "ghost" | "danger";

export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" }
>(function Button({ variant = "secondary", size = "md", className, disabled, ...rest }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled}
      className={clsx(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors duration-[120ms]",
        size === "md" ? "h-8 px-3 text-[13px]" : "h-7 px-2.5 text-[13px]",
        disabled
          ? "cursor-not-allowed bg-raised text-fg-4"
          : {
              primary: "bg-fg font-semibold text-chassis hover:bg-white",
              secondary: "bg-raised text-fg shadow-[inset_0_0_0_1px_var(--color-line-2)] hover:bg-raised-2",
              ghost: "text-fg-2 hover:bg-raised hover:text-fg",
              danger: "bg-danger/14 text-danger-fg hover:bg-danger/22",
            }[variant],
        className,
      )}
      {...rest}
    />
  );
});

export const IconButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }
>(function IconButton({ label, active, className, disabled, ...rest }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      className={clsx(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors duration-[120ms] [&_svg]:size-4",
        disabled
          ? "cursor-not-allowed text-fg-4"
          : active
            ? "bg-raised-2 text-fg"
            : "text-fg-3 hover:bg-raised hover:text-fg",
        className,
      )}
      {...rest}
    />
  );
});

/** 둘 이상 중 하나를 고르는 묶음 버튼 (배치 전환 · 목록 필터). */
export function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode; title?: string }[];
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      onKeyDown={(e) => rovingKeyDown(e, '[role="radio"]', true)}
      className="flex shrink-0 rounded-md bg-raised p-0.5"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          tabIndex={value === o.value ? 0 : -1}
          title={o.title}
          onClick={() => onChange(o.value)}
          className={clsx(
            "flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-xs whitespace-nowrap transition-colors duration-[120ms] [&_svg]:size-3.5",
            value === o.value ? "bg-raised-2 text-fg shadow-[0_1px_2px_rgb(0_0_0/0.35)]" : "text-fg-3 hover:text-fg",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
  describedBy,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  /** 설명 글의 id (aria-describedby). */
  describedBy?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      title={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={clsx(
        // before: 보이는 크기는 그대로 두고 눌리는 자리만 24px 넘게 넓힌다.
        "relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors duration-[120ms] before:absolute before:-inset-1",
        disabled
          ? "cursor-not-allowed bg-raised shadow-[inset_0_0_0_1px_var(--color-line)]"
          : checked
            ? "bg-fg"
            : "bg-raised shadow-[inset_0_0_0_1px_var(--color-line-strong)]",
      )}
    >
      <span
        className={clsx(
          "absolute size-3 rounded-full transition-transform duration-[120ms]",
          checked ? "translate-x-[17px] bg-chassis" : "translate-x-[3px]",
          disabled ? "bg-fg-4" : !checked && "bg-fg-2",
        )}
      />
    </button>
  );
}

/**
 * 체크 상자의 그림 — 고름(흰 면에 ✓) · 일부만 고름(흰 면에 −) · 안 고름(외곽만).
 * 그림만 그린다: 누르는 요소(role="checkbox", aria-checked)는 쓰는 쪽이 감싼다.
 */
export function CheckMark({ state, disabled }: { state: boolean | "mixed"; disabled?: boolean }) {
  return (
    <span
      aria-hidden
      className={clsx(
        "flex size-4 shrink-0 items-center justify-center rounded-[4px]",
        state
          ? disabled
            ? "bg-fg-4 text-chassis"
            : "bg-fg text-chassis"
          : disabled
            ? "shadow-[inset_0_0_0_1px_var(--color-line-2)]"
            : "shadow-[inset_0_0_0_1px_var(--color-line-strong)]",
      )}
    >
      {state === "mixed" ? (
        <Minus className="size-3" strokeWidth={3} />
      ) : (
        state && <Check className="size-3" strokeWidth={3} />
      )}
    </span>
  );
}

export function Badge({
  tone = "neutral",
  children,
  title,
}: {
  tone?: "neutral" | "warn";
  children: ReactNode;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={clsx(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-xs leading-none whitespace-nowrap [&_svg]:size-3",
        tone === "warn" ? "bg-warn/10 text-warn" : "bg-raised-2 text-fg-2",
      )}
    >
      {children}
    </span>
  );
}

/** 모달 대화상자: scrim 클릭·Esc 로 닫힘, Tab 포커스 가둠, 닫히면 이전 포커스 복원. */
/** 열린 대화상자 순서 (마지막 = 맨 위). */
const dialogStack: object[] = [];

export function Dialog({
  open,
  onClose,
  labelledBy,
  className,
  children,
}: {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const panel = ref.current;
    const first = panel?.querySelector<HTMLElement>("[data-autofocus]") ?? panel;
    first?.focus();
    // 대화상자가 겹치면(설정 위의 설치 창) 맨 위 것만 키를 받는다.
    const token = {};
    dialogStack.push(token);
    const onKey = (e: KeyboardEvent) => {
      if (dialogStack.at(-1) !== token) return;
      if (e.key === "Escape") {
        // 안에서 Esc 를 먼저 쓰는 자리(쓰던 값 지우기·확인 줄 접기)는 그쪽에 맡긴다 — 대화상자까지 닫지 않게.
        const at = document.activeElement;
        if (panel?.contains(at) && at?.closest("[data-own-escape]")) return;
        e.stopPropagation();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab" || !panel) return;
      const items = [
        ...panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]),input:not([disabled]),textarea,select,a[href],[tabindex]:not([tabindex="-1"])',
        ),
      ];
      if (!items.length) return;
      const [a, z] = [items[0], items[items.length - 1]];
      // 포커스가 밖에 있거나(눌렀던 버튼이 사라진 경우 등) 패널 자체에 있으면 항목으로 보낸다.
      if (!panel.contains(document.activeElement) || document.activeElement === panel) {
        e.preventDefault();
        (e.shiftKey ? z : a).focus();
      } else if (e.shiftKey && document.activeElement === a) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && document.activeElement === z) {
        e.preventDefault();
        a.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      dialogStack.splice(dialogStack.indexOf(token), 1);
      prev?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-6"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        className={clsx(
          "overflow-hidden rounded-xl bg-overlay shadow-[0_24px_64px_rgb(0_0_0/0.55),inset_0_0_0_1px_var(--color-line-2)] focus:outline-none",
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}

/** 대화상자가 열려 있는지 (앱 전체 단축키가 그 뒤의 화면을 움직이지 않게). */
export const dialogOpen = () => dialogStack.length > 0;

/** 떠 있는 면(popover · 토스트)의 공통 외곽. */
export const floatClass =
  "rounded-lg bg-overlay shadow-[0_10px_28px_rgb(0_0_0/0.45),inset_0_0_0_1px_var(--color-line-2)]";

/** 입력 필드 공통 스타일. */
export const fieldClass =
  "h-8 w-full rounded-md bg-chassis px-2.5 text-[13px] text-fg placeholder:text-fg-3 shadow-[inset_0_0_0_1px_var(--color-line-strong)] focus:shadow-[inset_0_0_0_1px_var(--color-fg),0_0_0_3px_rgb(237_238_240/0.14)] focus:outline-none";
