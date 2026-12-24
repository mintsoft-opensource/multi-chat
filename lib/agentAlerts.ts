/**
 * 에이전트 상태 알림 — 로그인이 필요하거나 사용량 한도에 걸린 에이전트를 보내기 전에 알려 주려고, 실패한 턴의 오류 글을
 * 나누고(classifyFailure) 한도가 풀리는 시각을 읽는다(parseResetTime). 순수 함수만 둔다 — 저장·지우기는 스토어가 한다.
 * 알림은 표시만 한다 (에이전트 고르기·보내기를 막지 않는다).
 */
import { safeSlice } from "./text";

/**
 * 에이전트 하나의 상태 알림.
 * - kind: auth 로그인 필요 · limit 사용량 한도
 * - at: 알게 된 시각, until: 한도가 풀리는 시각 (읽지 못했으면 없다 — 성공한 턴이 오거나 사용자가 닫을 때까지 남는다)
 * - message: 그 판단의 근거가 된 오류 글 한 줄 (잘라서)
 */
export type AgentAlert = { kind: "auth" | "limit"; at: number; until?: number; message?: string };

/**
 * 로그인·인증 문제일 수도 있는 오류 글 — 실패한 턴 아래의 로그인 안내 한 줄(TurnView)이 쓰는 넓은 검사. 놓치지 않는 쪽이라
 * "author"·줄 번호 401 에도 걸린다. 저장되는 상태 알림은 이것 대신 좁은 검사(AUTH_ALERT_RE)로 나눈다.
 */
export const AUTH_RE = /auth|login|log in|oauth|api[ _-]?key|401|unauthori[sz]ed|credential/i;

/** credentials 와 함께 있으면 실패를 뜻하는 말 (앞에 오는 것). */
const CRED_BEFORE = String.raw`\b(?:invalid|expired|missing|bad|wrong|revoked|failed|unable|could ?n[o']t|cannot|can't)\b`;
/** credentials 와 함께 있으면 실패를 뜻하는 말 (뒤에 오는 것). */
const CRED_AFTER = String.raw`\b(?:invalid|expired|missing|rejected|revoked|required|not found|failed)\b`;

/**
 * 상태 알림의 로그인 근거 (classifyFailure) — 낱말 경계를 두고, 숫자 401 은 상태 코드로 쓰였을 때만 본다. 띄어 쓴 "log in" 은
 * "please·must·need to·to" 뒤에서만 (login·/login·not logged in 은 그대로).
 * credentials 는 실패를 뜻하는 말과 몇 낱말 안에 같이 있을 때만 ("Loaded cached credentials." 같은 안내 줄은 아니다).
 */
export const AUTH_ALERT_RE = new RegExp(
  [
    String.raw`\b(?:oauth|auth(?:entication|orization)?|login|api[ _-]?key)\b`,
    // 띄어 쓴 "log in" 은 요청하는 말 뒤에서만 — "the log in ~/.codex/log"·"log in progress" 같은 로그 이야기는 아니다.
    String.raw`\b(?:please|must|need to|to)\s+log in\b`,
    String.raw`\bunauthori[sz]ed\b|\bunauthenticated\b|\bnot (?:logged|signed) in\b`,
    String.raw`\b(?:status|code|http|error)\W{0,3}401\b|\b401\W{0,3}(?:unauthori[sz]ed|unauthenticated)\b`,
    String.raw`${CRED_BEFORE}(?:\W+\w+){0,4}?\W+credentials?\b`,
    String.raw`\bcredentials?(?:\W+\w+){0,4}?\W+${CRED_AFTER}`,
  ].join("|"),
  "i",
);

/**
 * 사용량 한도로 보이는 오류 글. 숫자 429 는 상태 코드로 쓰였을 때만 (앞에 status·code·HTTP·error, 또는 뒤에 이유) —
 * 줄 번호 같은 숫자에 걸리지 않게. "다시 시도까지 남은 시간"만 있는 줄은 한도가 아니다 (네트워크 재시도 줄도 그렇게 쓴다).
 */
export const LIMIT_RE =
  /usage[ _-]?limit|rate[ _-]?limit|quota|resource[ _-]?exhausted|limit reached|too many requests|purchase more credits|hit your [\w -]{0,20}limit|exhausted (?:your|the) (?:capacity|quota)|\b(?:status|code|http|error)\W{0,3}429\b|\b429\W{0,3}(?:too many|rate|quota|resource)/i;

/**
 * 경로·URL 토큰 (빗금 앞에 글자가 있는 것: "src/auth/session.ts", "node_modules/express-rate-limit/…", "https://…") —
 * 한도·로그인 낱말을 찾기 전에 뺀다. "/login" 처럼 빗금으로 시작하는 명령은 남는다.
 */
const PATH_TOKEN = /\S*[\w.~:-][\\/]\S*/g;
const prose = (text: string) => text.replace(PATH_TOKEN, " ");

/** 알림에 붙이는 근거 글의 길이. */
const MESSAGE_MAX = 300;

/**
 * 실패한 턴의 오류 글을 나눈다 — 한도를 먼저 보고(한도 글에도 "API key" 같은 낱말이 섞인다), 그다음 로그인.
 * 어느 쪽도 아니면 null. now: 알게 된 시각 (풀리는 시각을 "지금부터 몇 초 뒤"로 읽을 때의 기준이기도 하다).
 * 결과는 에이전트 배지로 저장되므로 좁게 본다: 경로·URL 속 낱말은 빼고, 로그인은 AUTH_ALERT_RE 로.
 */
export function classifyFailure(error: string, now: number): AgentAlert | null {
  const text = error.trim();
  if (!text) return null;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const clip = (line: string) => (line.length > MESSAGE_MAX ? `${safeSlice(line, 0, MESSAGE_MAX)}…` : line);

  // 한도: 근거 줄 (줄을 넘는 429 상태 표기는 전체 글로). 풀리는 시각은 그 줄에서 먼저 읽는다 — 다른 줄(stderr 끝의
  // 네트워크 재시도 등)의 "retry in 5s" 가 이기지 않게. 그 줄에 없으면 전체 글에서.
  const limit = lines.find((l) => LIMIT_RE.test(prose(l))) ?? (LIMIT_RE.test(prose(text)) ? text : undefined);
  if (limit !== undefined) {
    const until = parseResetTime(limit, now) ?? parseResetTime(text, now);
    return { kind: "limit", at: now, ...(until !== undefined ? { until } : {}), message: clip(limit) };
  }
  // 로그인: 줄마다만 본다 — 한 줄의 "credentials" 와 다음 줄의 "Error" 를 이어 읽지 않게.
  const auth = lines.find((l) => AUTH_ALERT_RE.test(prose(l)));
  if (auth !== undefined) return { kind: "auth", at: now, message: clip(auth) };
  return null;
}

/** 풀리는 시각이 지난 알림은 보이지 않는다. 시각을 모르면 계속 보인다. */
export function alertVisible(a: AgentAlert, now: number): boolean {
  return a.until === undefined || now < a.until;
}

// ── 풀리는 시각 ─────────────────────────────────────────────

const UNIT_MS: [RegExp, number][] = [
  [/^(?:milliseconds?|ms)$/i, 1],
  [/^(?:seconds?|secs?|s)$/i, 1000],
  [/^(?:minutes?|mins?|m)$/i, 60_000],
  [/^(?:hours?|hrs?|h)$/i, 3_600_000],
  [/^(?:days?|d)$/i, 86_400_000],
];
/** 길이 한 토막 ("1m", "30.5s", "2 hours") — 긴 단위를 먼저 (ms 가 m 으로, minutes 가 m 으로 읽히지 않게). */
const PART = String.raw`(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?![a-z])`;
/** "retry in 1m30s", "try again in 2 hours", "retry after 1h2m3s" */
const RELATIVE_RE = new RegExp(
  String.raw`\b(?:retry|try again|resets?|available)\s+(?:in|after)\s+((?:${PART}[\s,]*(?:and\s+)?)+)`,
  "i",
);

/** "…limit reached|1735300000" (Claude: epoch 초) — 13자리면 밀리초. */
const EPOCH_RE = /\|\s*(\d{13}|\d{10})(?!\d)/;

/** 시각이 붙는 머리말: "try again at", "retry at", "resets", "resets at", "reset at" (Codex·Claude). */
const LEAD = String.raw`\b(?:(?:try again|retry)\s+(?:at|on)|resets?(?:\s+(?:at|on))?)\s+`;
/** 시각 "7:04 AM", "3pm", "18:30" 과 뒤따르는 시간대 "(Asia/Seoul)". */
const CLOCK = String.raw`(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m\b\.?)?(?:\s*\(([^)\s]+)\))?`;
/** "try again at Dec 27th, 2026 7:04 AM", "resets Dec 28, 9am" */
const DATE_RE = new RegExp(
  String.raw`${LEAD}([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?${CLOCK}`,
  "i",
);
/** "resets 3pm", "reset at 9:15 am", "resets at 3pm (Asia/Seoul)" */
const TIME_RE = new RegExp(`${LEAD}${CLOCK}`, "i");

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * 오류 글에서 한도가 풀리는 시각(ms)을 읽는다. 못 읽으면 undefined.
 * - "retry in 1m30s"·"try again in 2 hours": now 부터 그만큼 뒤
 * - "…limit reached|1735300000": epoch 초 (Claude)
 * - "try again at Dec 27th, 2026 7:04 AM": 그 날짜·시각 (로컬 시각, Codex). 해가 없으면 지나지 않은 쪽 해
 * - "resets 3pm"·"resets at 3pm (Asia/Seoul)": now 이후 처음 오는 그 시각 — 시간대가 적혀 있으면 그 시간대로, 모르는 시간대면 로컬로
 */
export function parseResetTime(text: string, now: number): number | undefined {
  const epoch = EPOCH_RE.exec(text);
  if (epoch) return epoch[1].length === 13 ? Number(epoch[1]) : Number(epoch[1]) * 1000;

  const rel = RELATIVE_RE.exec(text);
  if (rel) {
    let ms = 0;
    for (const m of rel[1].matchAll(new RegExp(PART, "gi"))) {
      const unit = UNIT_MS.find(([re]) => re.test(m[2]));
      if (unit) ms += Number(m[1]) * unit[1];
    }
    if (ms > 0) return now + Math.round(ms);
  }

  const date = DATE_RE.exec(text);
  if (date) {
    const month = MONTHS.indexOf(date[1].slice(0, 3).toLowerCase());
    const clock = readClock(date[4], date[5], date[6]);
    const day = Number(date[2]);
    if (month >= 0 && clock && day >= 1 && day <= 31) {
      const tz = zone(date[7]);
      const explicit = date[3] ? Number(date[3]) : undefined;
      const at = (year: number) => {
        const t = wallToInstant(year, month, day, clock.h, clock.m, tz);
        // 없는 날짜(2월 30일 등)는 버린다
        return wallParts(t, tz).mo === month ? t : undefined;
      };
      if (explicit !== undefined) return at(explicit);
      const year = wallParts(now, tz).y;
      const t = at(year);
      // 해가 없으면 한참 지난 날짜는 다음 해로 (12월에 "Jan 2nd" 를 받은 경우)
      return t !== undefined && t < now - 2 * 86_400_000 ? at(year + 1) : t;
    }
  }

  const time = TIME_RE.exec(text);
  if (time) {
    const clock = readClock(time[1], time[2], time[3]);
    if (clock) {
      const tz = zone(time[4]);
      const today = wallParts(now, tz);
      const t = wallToInstant(today.y, today.mo, today.d, clock.h, clock.m, tz);
      return t > now ? t : wallToInstant(today.y, today.mo, today.d + 1, clock.h, clock.m, tz);
    }
  }
  return undefined;
}

/** 시·분·오전오후 → 24시간제. 오전오후도 분도 없으면("resets 3") 시각으로 보지 않는다. */
function readClock(hour: string, minute: string | undefined, ampm: string | undefined): { h: number; m: number } | null {
  let h = Number(hour);
  const m = minute === undefined ? 0 : Number(minute);
  if (m > 59) return null;
  if (ampm) {
    if (h < 1 || h > 12) return null;
    const pm = ampm.toLowerCase() === "p";
    h = (h % 12) + (pm ? 12 : 0);
  } else if (minute === undefined || h > 23) return null;
  return { h, m };
}

/** 적힌 시간대가 쓸 수 있는 이름이면 그 이름, 아니면 undefined (로컬). */
function zone(name: string | undefined): string | undefined {
  if (!name) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return name;
  } catch {
    return undefined;
  }
}

/** 그 순간의 날짜·시각 (시간대가 없으면 로컬). */
function wallParts(instant: number, tz: string | undefined) {
  if (!tz) {
    const d = new Date(instant);
    return { y: d.getFullYear(), mo: d.getMonth(), d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds() };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { y: get("year"), mo: get("month") - 1, d: get("day"), h: get("hour") % 24, mi: get("minute"), s: get("second") };
}

/** 시간대 tz 의 벽시계 시각 → 순간(ms). 날짜가 넘치면(32일 등) 다음 달로 넘긴다. */
function wallToInstant(y: number, mo: number, d: number, h: number, mi: number, tz: string | undefined): number {
  if (!tz) return new Date(y, mo, d, h, mi).getTime();
  const guess = Date.UTC(y, mo, d, h, mi);
  const offset = (instant: number) => {
    const p = wallParts(instant, tz);
    return Date.UTC(p.y, p.mo, p.d, p.h, p.mi, p.s) - (instant - (instant % 1000));
  };
  const first = guess - offset(guess);
  // 서머타임이 바뀌는 날에는 그 순간의 시차로 한 번 더 맞춘다
  return guess - offset(first);
}
