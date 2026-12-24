"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { Bookmark, BookmarkCheck, BookmarkPlus, Search, Trash2 } from "lucide-react";
import { tn, useT } from "@/lib/i18n";
import { useApp, type SavedPrompt } from "@/lib/store";
import { oneLine } from "./projectFormat";
import type { PromptInputProps } from "./PromptBox";
import { filterPrompts, slashQuery } from "./savedPromptFilter";
import { IconButton, fieldClass, floatClass } from "./ui";

/**
 * 자주 쓰는 질문 — 입력창의 책갈피 단추로 여는 목록(찾기·넣기·지우기·지금 입력 저장)과, 빈 입력창에서 `/` 로 여는 같은 목록.
 * 고른 질문은 입력창에 넣기만 한다 (보내지 않는다 — 고쳐서 보낼 수 있게).
 * 저장·지우기·쓴 시각은 스토어(savePrompt·deleteSavedPrompt·useSavedPrompt)가 맡는다.
 */

/** 목록의 최대 높이 (px). */
const LIST_MAX = 380;
/** 목록이 뜨려는 쪽에 이만큼 자리가 있으면 그쪽으로 뜬다 — 모자라면 위·아래 가운데 넓은 쪽. */
const ROOM_ENOUGH = 220;
/** 자리가 아주 좁아도 이만큼은 쓴다 (몇 줄은 보이게). */
const ROOM_MIN = 140;
/** 보이는 범위의 끝과 목록 사이에 남길 자리 (전송창과의 간격 8px 포함). */
const ROOM_EDGE = 16;

/** 입력창(textarea)에 붙일 것 — 목록이 `/` 로 열려 있는 동안 화살표·Enter·Esc 를 목록이 먼저 받는다. */
export interface PromptMenu {
  /** 책갈피 단추와 (열려 있으면) 목록 — 전송 단추들 옆에 둔다. 목록은 가장 가까운 relative 조상(전송창 상자)에 붙는다. */
  control: ReactNode;
  /** 입력창의 글이 바뀔 때 — 빈 입력창에 `/` 를 친 순간을 알아채려고 setDraft 대신 이것을 단다. */
  onChange: (v: string) => void;
  /** 입력창의 keydown 이 먼저 부른다. true 면 목록이 그 키를 썼다 (전송·줄바꿈을 하지 않는다). */
  onKey: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** `/` 로 열려 있는 동안 입력창에 다는 속성 — 다루는 목록과 지금 가리키는 항목을 알린다. */
  inputProps: PromptInputProps;
}

/**
 * 전송창의 자주 쓰는 질문.
 * - 단추로 열면: 찾는 칸에 포커스. ↑↓ 로 고르고 Enter 로 입력창에 넣는다. Esc 는 닫고 단추로 돌아간다.
 *   입력창에 쓰던 글이 있으면 그 아래 줄에 덧붙인다 (지우지 않는다).
 * - 빈 입력창에서 `/` 를 치면: 같은 목록이 뜨고 `/` 뒤의 글이 찾는 말이 된다. 포커스는 입력창에 그대로 있고,
 *   Enter 는 고른 질문으로 `/…` 를 바꾼다. 맞는 질문이 없으면 목록이 사라져 Enter 가 그대로 보낸다 (`/` 로 시작하는 질문도 보낼 수 있게).
 *   `/` 로 시작하는 글을 붙여넣거나 목록에서 넣었을 때는 뜨지 않는다 — 빈 입력창에 직접 친 `/` 만 목록을 연다.
 *   입력창과 목록 밖을 누르거나 포커스가 다른 데로 가면 닫힌다. 저장한 질문이 없어 안내만 떠 있을 때의 Enter 는 안내를 닫는다
 *   (`/` 를 보내지 않는다).
 * - 목록(listbox)에는 항목만 둔다. 지우기 단추는 목록 밖에 하나만 있고 가리키는 줄의 오른쪽에 붙어 그 줄을 지운다.
 * placement = 목록이 뜨려는 쪽 (받침의 전송창은 위로, 가운데 전송창은 아래로). 그쪽이 좁으면 넓은 쪽으로 뜨고,
 * 높이는 창 안에 들어오는 만큼만 쓴다 (넘치면 목록 안에서 굴린다).
 */
export function usePromptMenu({
  draft,
  setDraft,
  inputId,
  placement,
}: {
  draft: string;
  setDraft: (v: string) => void;
  inputId: string;
  placement: "above" | "below";
}): PromptMenu {
  const t = useT();
  const saved = useApp((s) => s.savedPrompts);
  const ids = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // 빈 입력창에 `/` 를 쳐서 목록을 열었다 — Esc·고르기, 또는 입력이 `/` 로 시작하는 한 줄이 아니게 되면 풀린다.
  const [armed, setArmed] = useState(false);
  const slashText = armed ? slashQuery(draft) : null;
  if (armed && slashText === null) setArmed(false);
  const [cursor, setCursor] = useState({ key: "", i: 0 });
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  const slashItems = slashText === null || open ? [] : filterPrompts(saved, slashText);
  // 저장한 것이 하나도 없을 때 `/` 만 쳤으면 이 기능이 있다는 것을 한 번 알린다 (글을 더 치면 사라진다).
  const slashHint = !open && slashText === "" && !saved.length;
  const mode: "button" | "slash" | null = open ? "button" : slashItems.length || slashHint ? "slash" : null;
  const find = mode === "slash" ? (slashText ?? "") : query;
  const items = mode === "button" ? filterPrompts(saved, query) : slashItems;
  // 찾는 말이 바뀌면 맨 위부터 다시 — 가리키던 자리는 찾는 말에 묶어 둔다.
  const key = `${mode}\n${find}`;
  const active = items.length ? Math.min(cursor.key === key ? cursor.i : 0, items.length - 1) : -1;
  const move = (i: number) => setCursor({ key, i });
  const listId = `${ids}-list`;
  const hintId = `${ids}-hint`;
  const optionId = (i: number) => `${ids}-option-${i}`;
  const activeId = active >= 0 ? optionId(active) : undefined;
  /** 가리키는 줄의 질문 — 지우기 단추가 지울 것. */
  const pointed = active >= 0 ? items[active] : undefined;

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  // 목록이 창 밖으로 나가지 않게, 전송창 상자의 위·아래 빈 자리를 재서 뜨는 쪽과 높이를 정한다.
  const [fit, setFit] = useState<{ side: "above" | "below"; max: number } | null>(null);
  useLayoutEffect(() => {
    if (!mode) return;
    const measure = () => {
      const card = panel.current?.offsetParent;
      if (!card) return;
      const box = card.getBoundingClientRect();
      // 보이는 범위: 창, 그리고 넘치는 것을 자르는 조상(굴리는 시작 화면 등)의 안쪽.
      let top = 0;
      let bottom = window.innerHeight;
      for (let el = card.parentElement; el; el = el.parentElement) {
        if (getComputedStyle(el).overflowY === "visible") continue;
        const r = el.getBoundingClientRect();
        top = Math.max(top, r.top);
        bottom = Math.min(bottom, r.bottom);
      }
      const room = { above: box.top - top - ROOM_EDGE, below: bottom - box.bottom - ROOM_EDGE };
      const other = placement === "above" ? "below" : "above";
      const side = room[placement] >= ROOM_ENOUGH || room[placement] >= room[other] ? placement : other;
      const max = Math.round(Math.max(ROOM_MIN, Math.min(LIST_MAX, room[side])));
      setFit((f) => (f && f.side === side && f.max === max ? f : { side, max }));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
    // draft: 입력창이 여러 줄로 자라면 상자의 자리가 달라진다.
  }, [mode, placement, draft]);
  const side = fit?.side ?? placement;

  // 지우기 단추는 목록 밖에 하나만 있다 — 가리키는 줄의 자리를 재서 그 줄의 오른쪽 위에 붙인다 (줄 높이는 한 줄·두 줄로 다르다).
  const [trashTop, setTrashTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!mode) return;
    const place = () => {
      const el = activeId ? document.getElementById(activeId) : null;
      setTrashTop(el ? el.offsetTop + 2 : null);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
    // key·saved: 가리키는 자리(activeId)가 같아도 찾는 말이 바뀌거나 지우면 그 줄의 질문과 높이가 달라진다.
  }, [mode, activeId, key, saved]);

  const focusInput = (caretAtEnd?: boolean) =>
    requestAnimationFrame(() => {
      const el = document.getElementById(inputId) as HTMLTextAreaElement | null;
      if (!el) return;
      el.focus();
      if (caretAtEnd) el.setSelectionRange(el.value.length, el.value.length);
    });

  const close = (to: "trigger" | "input" | null) => {
    setOpen(false);
    setQuery("");
    if (to === "trigger") trigger.current?.focus();
    else if (to === "input") focusInput(true);
  };

  /** 고른 질문을 입력창에 넣는다 (보내지 않는다). */
  const pick = (item: SavedPrompt) => {
    // 쓴 시각을 남기고(목록 맨 앞으로) 글을 받는다. 그 사이 지워졌으면 화면의 글을 쓴다.
    const text = useApp.getState().useSavedPrompt(item.id) ?? item.text;
    const kept = mode === "button" ? draft.replace(/\s+$/, "") : "";
    setDraft(kept ? `${kept}\n${text}` : text);
    // 넣은 글이 `/` 로 시작해도 목록이 다시 뜨지 않게 (Enter 가 그대로 보내게).
    setArmed(false);
    close("input");
  };

  const remove = (item: SavedPrompt) => {
    useApp.getState().deleteSavedPrompt(item.id);
    // 지운 줄의 단추가 포커스를 갖고 있었으면 찾는 칸(또는 입력창)으로 돌려준다.
    requestAnimationFrame(() => {
      if (panel.current?.contains(document.activeElement)) return;
      if (mode === "button") search.current?.focus();
      else focusInput();
    });
  };

  /** 목록 안에서 ↑↓ 로 옮긴다 (끝에서 처음으로 돈다). */
  const step = (delta: number) => items.length && move((active + delta + items.length) % items.length);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (mode !== "slash" || e.nativeEvent.isComposing || e.keyCode === 229) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setArmed(false);
      return true;
    }
    if (!items.length) {
      // 저장한 질문이 없다는 안내만 떠 있다 — Enter 는 안내를 닫기만 한다 ("/" 를 모두에게 보내지 않는다).
      if (e.key !== "Enter" || e.shiftKey) return false;
      e.preventDefault();
      setArmed(false);
      return true;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      step(e.key === "ArrowDown" ? 1 : -1);
      return true;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      pick(items[active]);
      return true;
    }
    return false;
  };

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      step(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (active >= 0) pick(items[active]);
    }
  };

  // `/` 로 연 목록: 포커스는 입력창에 머문다 — 입력창과 목록 밖을 누르거나 포커스가 다른 데로 옮겨 가면 닫는다.
  // 다른 창에 갔다 올 때는 입력창이 포커스를 그대로 갖고 있어 닫지 않는다.
  const slashOpen = mode === "slash";
  useEffect(() => {
    if (!slashOpen) return;
    const input = document.getElementById(inputId);
    const inside = (node: Node | null) => !!node && (node === input || !!panel.current?.contains(node));
    const down = (e: MouseEvent) => {
      if (!inside(e.target as Node)) setArmed(false);
    };
    let timer = 0;
    const out = () => {
      // 포커스가 어디로 갔는지는 이 이벤트가 끝난 뒤에 안다.
      timer = window.setTimeout(() => {
        if (!inside(document.activeElement)) setArmed(false);
      });
    };
    document.addEventListener("mousedown", down);
    input?.addEventListener("focusout", out);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", down);
      input?.removeEventListener("focusout", out);
    };
  }, [slashOpen, inputId]);

  // 단추로 연 목록: 바깥을 누르거나 포커스가 밖으로 나가면 닫는다. Esc 는 닫고 단추로 돌아간다.
  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    const down = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) close(null);
    };
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- close 는 매번 새 함수지만 하는 일은 같다
  }, [open]);

  const canSave = !!draft.trim();
  const list = mode && (
    <div
      ref={panel}
      role={mode === "button" ? "dialog" : undefined}
      aria-label={mode === "button" ? t("prompts.title") : undefined}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || mode !== "button") return;
        e.stopPropagation();
        close("trigger");
      }}
      onBlur={(e) => {
        // 포커스가 목록 밖으로 나갔으면 닫는다 (Tab 으로 지나갔을 때).
        if (mode !== "button") return;
        const next = e.relatedTarget as Node | null;
        if (next && !e.currentTarget.contains(next) && !trigger.current?.contains(next)) close(null);
      }}
      style={{ maxHeight: fit?.max ?? LIST_MAX }}
      className={clsx(
        "absolute z-30 flex w-[440px] max-w-full flex-col",
        side === "above" ? "bottom-full mb-2" : "top-full mt-2",
        // `/` 로 열면 치고 있는 글 아래(왼쪽), 단추로 열면 단추 쪽(오른쪽).
        mode === "slash" ? "left-0" : "right-0",
        floatClass,
      )}
    >
      {mode === "button" && (
        <div className="relative shrink-0 p-1.5 pb-1">
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-4 size-3.5 -translate-y-1/2 text-fg-3" />
          <input
            ref={search}
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            aria-label={t("prompts.search")}
            placeholder={t("prompts.search")}
            value={query}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKey}
            className={clsx(fieldClass, "pl-8")}
          />
        </div>
      )}

      {/* 몇 개가 맞는지는 눈에는 목록이 말해 주므로, 읽어 주는 쪽에만 알린다. */}
      <p role="status" className="sr-only">
        {items.length ? tn("prompts.count", items.length) : find.trim() ? t("prompts.noMatch", { query: find.trim() }) : ""}
      </p>

      {items.length > 0 ? (
        // 굴리는 상자. 목록(listbox)에는 항목만 두고, 지우기 단추는 그 밖에 하나만 두어 가리키는 줄에 붙인다.
        <div className="relative min-h-0 flex-1 overflow-y-auto p-1.5">
          <ul id={listId} role="listbox" aria-label={t("prompts.listAria")}>
            {items.map((item, i) => {
              const on = i === active;
              return (
                <li
                  key={item.id}
                  id={optionId(i)}
                  role="option"
                  aria-selected={on}
                  title={`${item.text}\n\n${t("prompts.insertTitle")}`}
                  // 눌러도 포커스(찾는 칸·입력창)를 빼앗지 않는다.
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => !on && move(i)}
                  onClick={() => pick(item)}
                  className={clsx(
                    // 오른쪽은 지우기 단추가 올 자리를 늘 비워 둔다 — 가리키는 줄이 바뀌어도 글이 다시 접히지 않게.
                    "cursor-pointer rounded-md py-1.5 pr-9 pl-2.5 text-[13px] leading-5 break-words",
                    on ? "bg-raised text-fg" : "text-fg-2",
                  )}
                >
                  <span className="line-clamp-2">{oneLine(item.text, 240)}</span>
                </li>
              );
            })}
          </ul>
          {pointed && trashTop !== null && (
            <button
              type="button"
              // `/` 로 열었을 때는 포커스가 입력창에 머물고 Tab 으로 나가면 목록이 닫힌다 — 그때는 Tab 길에 넣지 않는다.
              tabIndex={mode === "button" ? 0 : -1}
              aria-label={t("prompts.delete", { text: oneLine(pointed.text, 60) })}
              title={t("prompts.delete", { text: oneLine(pointed.text, 60) })}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => remove(pointed)}
              style={{ top: trashTop }}
              className="absolute right-2 inline-flex size-7 items-center justify-center rounded text-fg-3 transition-colors duration-[120ms] hover:bg-raised-2 hover:text-fg"
            >
              <Trash2 aria-hidden className="size-3.5" />
            </button>
          )}
        </div>
      ) : (
        <p id={hintId} className="px-4 py-3 text-[13px] leading-5 break-keep text-fg-3">
          {saved.length && find.trim() ? t("prompts.noMatch", { query: find.trim() }) : t("prompts.empty")}
        </p>
      )}

      {(mode === "button" || items.length > 0) && (
        <div className="flex shrink-0 items-center gap-2 border-t border-line p-1.5">
          {mode === "button" && (
            <button
              type="button"
              disabled={!canSave}
              title={canSave ? oneLine(draft, 160) : t("prompts.saveDraftEmpty")}
              onClick={() => useApp.getState().savePrompt(draft)}
              className={clsx(
                "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] transition-colors duration-[120ms]",
                canSave ? "text-fg-2 hover:bg-raised hover:text-fg" : "cursor-not-allowed text-fg-4",
              )}
            >
              <BookmarkPlus aria-hidden className="size-3.5" />
              {t("prompts.saveDraft")}
            </button>
          )}
          {items.length > 0 && <span className="ml-auto truncate px-2 text-xs text-fg-3">{t("prompts.hint")}</span>}
        </div>
      )}
    </div>
  );

  const control = (
    <>
      <IconButton
        ref={trigger}
        label={t("prompts.buttonTitle")}
        aria-label={t("prompts.title")}
        aria-haspopup="dialog"
        aria-expanded={open}
        active={open}
        onClick={() => (open ? close(null) : setOpen(true))}
        className="size-8"
      >
        <Bookmark />
      </IconButton>
      {list}
    </>
  );

  return {
    control,
    onChange: (v) => {
      if (draft === "" && v === "/") setArmed(true);
      setDraft(v);
    },
    onKey,
    // 목록이 떠 있는 동안만 입력창이 그 목록을 가리킨다 — 닫히면 보통의 여러 줄 입력창으로 돌아간다. 여러 줄 입력창(textarea)에는
    // combobox 역할을 줄 수 없어(ARIA in HTML) 역할은 그대로 두고, 다루는 목록·지금 항목·자동 완성 방식만 알린다.
    inputProps:
      mode !== "slash"
        ? {}
        : items.length
          ? {
              "aria-controls": listId,
              "aria-activedescendant": activeId,
              "aria-autocomplete": "list",
            }
          : { "aria-describedby": hintId },
  };
}

/**
 * "질문 저장" — 보낸 질문을 자주 쓰는 질문에 담는 단추 (질문 띠와 칸 안의 질문 줄). 이미 담긴 질문이면 채운 책갈피로 보인다.
 * 다시 누르면 목록 맨 앞으로 올린다 (스토어가 알림으로 알린다).
 * 읽어 주는 이름은 누르면 하는 일이다 ("질문 저장" · "저장한 질문을 목록 맨 앞으로 올리기") — 담겨 있다는 상태는 설명(title)에 적는다.
 */
export function SavePromptButton({ text, className }: { text: string; className?: string }) {
  const t = useT();
  const body = text.trim();
  const has = useApp((s) => s.savedPrompts.some((p) => p.text === body));
  if (!body) return null;
  return (
    <IconButton
      label={has ? t("prompts.savedRoundTitle") : t("prompts.saveRoundTitle")}
      aria-label={has ? t("prompts.savedRound") : t("prompts.saveRound")}
      onClick={() => useApp.getState().savePrompt(body)}
      className={clsx(has && "text-fg-2", className)}
    >
      {has ? <BookmarkCheck /> : <Bookmark />}
    </IconButton>
  );
}
