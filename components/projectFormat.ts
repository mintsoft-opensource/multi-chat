import { getLocale, intlLocale, t } from "@/lib/i18n";

/** 사이드바·접힌 레일에 프로젝트를 적을 때 쓰는 표시용 변환. 상태는 건드리지 않는다. */

/**
 * 긴 경로의 가운데를 줄인다: 맨 앞(드라이브·서버)과 끝쪽 폴더를 남긴다.
 * `D:\workspace\opensource\dashboard` → `D:\…\opensource\dashboard`
 * 줄일 곳이 없으면(두 단계 이하) 그대로 돌려주고, 넘치는 부분은 CSS 말줄임에 맡긴다.
 */
export function shortPath(path: string, max = 30): string {
  if (path.length <= max) return path;
  const sep = path.includes("\\") ? "\\" : "/";
  const parts = path.split(/[\\/]/).filter(Boolean);
  const unc = path.startsWith("\\\\");
  const rooted = !unc && /^[\\/]/.test(path); // 유닉스 루트에서 시작
  // UNC 는 \\server\share 까지가 루트다.
  const rootParts = rooted ? 0 : unc ? 2 : 1;
  const head = rooted ? "" : `${unc ? "\\\\" : ""}${parts.slice(0, rootParts).join(sep)}`;
  const rest = parts.slice(rootParts);
  if (rest.length < 2) return path;

  const tail: string[] = [];
  let length = head.length + sep.length * 2 + 1; // 앞머리 + 구분자 + … + 구분자
  for (let i = rest.length - 1; i >= 0; i--) {
    const add = rest[i].length + (tail.length ? sep.length : 0);
    if (tail.length && length + add > max) break; // 마지막 폴더는 길어도 남긴다
    tail.unshift(rest[i]);
    length += add;
  }
  if (tail.length === rest.length) return path;
  return `${head}${sep}…${sep}${tail.join(sep)}`;
}

/**
 * 접힌 레일의 두 글자 표시. 낱말이 둘 이상이면 머리글자 둘(multi-chat → mc), 아니면 앞 두 글자(dashboard → da).
 * 대소문자는 바꾸지 않는다 — 이름을 적은 그대로 읽히게.
 */
export function monogram(name: string): string {
  // macOS 폴더 이름은 한글이 자모로 풀린(NFD) 채 오기도 한다 — 합친 뒤 눈에 보이는 글자 단위로 자른다.
  const words = name
    .normalize("NFC")
    .trim()
    .split(/[\s\-_./\\]+/)
    .filter(Boolean);
  if (!words.length) return "?";
  const first = graphemes(words[0]);
  if (words.length >= 2) return first[0] + graphemes(words[1])[0];
  return first.slice(0, 2).join("");
}

const segmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter("ko", { granularity: "grapheme" }) : null;
/** 눈에 보이는 글자(자소 결합·이모지 포함) 단위로 나눈다. */
function graphemes(s: string): string[] {
  return segmenter ? Array.from(segmenter.segment(s), (x) => x.segment) : Array.from(s);
}

const DAY = 86_400_000;

const fullFormats = new Map<string, Intl.DateTimeFormat>();
/** 날짜와 시각을 길게 (마우스를 올렸을 때 보이는 정확한 때). 화면 언어를 따른다. */
export function fullTime(at: number): string {
  const loc = intlLocale();
  let f = fullFormats.get(loc);
  if (!f) fullFormats.set(loc, (f = new Intl.DateTimeFormat(loc, { dateStyle: "long", timeStyle: "short" })));
  return f.format(at);
}

/** 오늘이면 시각만, 아니면 날짜까지 (적용한 때 · 한도가 풀리는 때). now 는 '오늘'의 기준. */
export function shortTime(at: number, now = Date.now()): string {
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(
    intlLocale(),
    sameDay
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  ).format(at);
}

/** 마지막 질문이 언제였는지: 방금 · N분 전 · N시간 전 · N일 전 · 그보다 오래면 날짜. */
export function relativeTime(at: number, now: number): string {
  const d = Math.max(0, now - at);
  if (d < 60_000) return t("time.justNow");
  if (d < 3_600_000) return t("time.minutes", { n: Math.floor(d / 60_000) });
  if (d < DAY) return t("time.hours", { n: Math.floor(d / 3_600_000) });
  if (d < 7 * DAY) return t("time.days", { n: Math.floor(d / DAY) });
  // 한국어는 "11월 30일", 영어는 "Nov 30" — 좁은 칸에 들어가게 영어는 짧은 달 이름.
  return new Intl.DateTimeFormat(intlLocale(), {
    month: getLocale() === "ko" ? "long" : "short",
    day: "numeric",
  }).format(at);
}

/** 여러 줄 질문을 한 줄 미리보기로. */
export function oneLine(text: string, max = 120): string {
  // 긴 붙여넣기(로그 등)를 통째로 훑지 않게 앞부분만 본다 — 공백이 접혀도 max 보다 넉넉한 길이.
  const src = text.trimStart();
  const head = src.slice(0, max * 4);
  const s = head.replace(/\s+/g, " ").trim();
  const chars = graphemes(s);
  if (chars.length > max) return `${chars.slice(0, max).join("")}…`;
  return head.length < src.length ? `${s}…` : s; // 본 부분 뒤에 더 있었으면 잘렸다고 알린다
}
