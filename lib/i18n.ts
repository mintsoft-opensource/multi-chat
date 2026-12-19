/**
 * 화면 문구 번역. 한국어·영어 사전은 키가 같아야 한다 (en.ts 타입이 강제).
 *
 * 현재 언어는 이 모듈이 들고 있다 — 스토어가 설정을 읽거나 바꿀 때 `setLocale` 로 알려 준다.
 * 그래서 lib 코드(토스트·파서·내보내기 등)는 스토어를 import 하지 않고 `t()` 만 부르면 된다.
 */
import { createElement, Fragment, useSyncExternalStore, type ReactNode } from "react";
import { en } from "./locales/en";
import { ko } from "./locales/ko";

export type Locale = "ko" | "en";
/** 설정에 저장하는 값. auto = 시스템 언어가 한국어면 한국어, 아니면 영어. */
export type LanguagePref = "auto" | Locale;
export type MessageKey = keyof typeof ko;
export type Vars = Record<string, string | number>;
/** `x_one` / `x_other` 짝이 있는 키의 앞부분. */
export type PluralKey = { [K in MessageKey]: K extends `${infer B}_one` ? B : never }[MessageKey];

const DICTS: Record<Locale, Record<MessageKey, string>> = { ko, en };

/** 시스템(브라우저) 언어로 정한다. */
export function detectLocale(lang?: string): Locale {
  const l = lang ?? (typeof navigator === "undefined" ? "" : navigator.language || "");
  return l.toLowerCase().startsWith("ko") ? "ko" : "en";
}

export function resolveLanguage(pref: LanguagePref | undefined, lang?: string): Locale {
  return pref === "ko" || pref === "en" ? pref : detectLocale(lang);
}

let current: Locale = detectLocale();
const listeners = new Set<() => void>();

export const getLocale = (): Locale => current;

export function setLocale(next: Locale): void {
  if (typeof document !== "undefined") document.documentElement.lang = next;
  if (next === current) return;
  current = next;
  for (const fn of listeners) fn();
}

export function subscribeLocale(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function fill(text: string, vars?: Vars): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

export type Translate = {
  (key: MessageKey, vars?: Vars): string;
};

function translator(locale: Locale): Translate {
  return (key, vars) => fill(DICTS[locale][key], vars);
}

const TRANSLATORS: Record<Locale, Translate> = { ko: translator("ko"), en: translator("en") };

/** 지금 언어로 옮긴다. `{name}` 자리는 vars 로 채운다. */
export const t: Translate = (key, vars) => TRANSLATORS[current](key, vars);

/** 개수에 따라 `x_one` / `x_other` 를 고른다. `{n}` 에 개수가 들어간다. */
export function tn(key: PluralKey, count: number, vars?: Vars): string {
  const form = new Intl.PluralRules(current === "ko" ? "ko-KR" : "en-US").select(count) === "one" ? "one" : "other";
  return t(`${key}_${form}` as MessageKey, { n: count, ...vars });
}

/** 문장 안에 요소(버튼·코드 등)가 들어가는 문구. `{name}` 자리에 parts[name] 을 끼운다. */
export function rich(key: MessageKey, parts: Record<string, ReactNode>): ReactNode {
  const pieces = DICTS[current][key].split(/\{(\w+)\}/g);
  const out = pieces.map((p, i) => (i % 2 === 1 ? (p in parts ? parts[p] : `{${p}}`) : p));
  return createElement(Fragment, null, ...out);
}

const templates = new Map<string, { re: RegExp; names: string[] }>();
/** 틀의 자리 중 아무 글이나 받지 않는 것 — 종료 코드는 숫자만 ("Exit code 1: npm ERR!" 같은 CLI 글을 앱 문구로 보지 않게). */
const SLOT_PATTERNS: Record<string, string> = { code: "-?\\d+" };

/** 사전 문구를 틀로 삼아 글을 맞춰 본다. `{name}` 자리에는 아무 글이나 온다 (SLOT_PATTERNS 예외). 맞으면 그 자리의 값들. */
function matchTemplate(template: string, text: string): Vars | null {
  let tpl = templates.get(template);
  if (!tpl) {
    const names: string[] = [];
    const source = template
      .split(/\{(\w+)\}/g)
      .map((p, i) =>
        i % 2 ? (names.push(p), `(${SLOT_PATTERNS[p] ?? "[\\s\\S]*?"})`) : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("");
    tpl = { re: new RegExp(`^${source}$`), names };
    templates.set(template, tpl);
  }
  const m = tpl.re.exec(text);
  return m ? Object.fromEntries(tpl.names.map((n, i) => [n, m[i + 1]])) : null;
}

/**
 * 저장된 문구(어느 언어로 저장됐든)를 지금 언어로 바꾼다. 모르는 문구는 그대로 둔다.
 * `{code}` 처럼 값이 든 문구는 두 사전의 틀 중 맞는 것을 찾아, 그 값으로 지금 언어의 문구를 다시 채운다.
 */
export function relocalize(text: string, keys: readonly MessageKey[]): string {
  for (const k of keys)
    for (const dict of [ko, en]) {
      const vars = matchTemplate(dict[k], text);
      if (vars) return t(k, vars);
    }
  return text;
}

/** Intl 에 넘길 지역 이름. */
export const intlLocale = (): string => (current === "ko" ? "ko-KR" : "en-US");

export const formatNumber = (n: number): string => n.toLocaleString(intlLocale());

/** 언어가 바뀌면 다시 그린다. memo 된 컴포넌트도 이 훅을 부르면 따라 바뀐다. */
export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

/** 언어별 번역 함수 — 언어가 바뀌면 참조도 바뀌어 useMemo·useCallback 의존성으로 쓸 수 있다. */
export function useT(): Translate {
  return TRANSLATORS[useLocale()];
}
