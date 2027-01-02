/**
 * 합쳐 정리하기·서로 검토 프롬프트에 넣는 테스트 결과 — 명령과 통과·실패. 실패했으면 출력의 끝부분도 (요약이 끝에 온다).
 */
import { formatNumber, t as tr } from "./i18n";
import { safeSlice } from "./text";
import { APP_NOTICE } from "./tools";

export interface PromptTests {
  command: string;
  passed: boolean;
  exitCode?: number | null;
  /** 테스트 출력의 줄들 (저장해 둔 끝부분). */
  output: string[];
}

/** 에이전트 하나의 테스트 출력에서 보내는 최대 글자 수. */
export const TESTS_AGENT_MAX = 3000;
/** 테스트 출력을 모두 합쳐 보내는 최대 글자 수. */
export const TESTS_TOTAL_MAX = 8000;

/** 보낼 출력 — 통과했으면 없다. 앱이 덧붙인 알림 줄과 앞뒤 빈 줄은 뺀다. */
const outputOf = (t: PromptTests) =>
  t.passed
    ? ""
    : t.output
        .filter((l) => !l.startsWith(APP_NOTICE))
        .join("\n")
        .trim();

export const testsLength = (t: PromptTests) => outputOf(t).length;

/** 끝에서부터 max 글자 안에 드는 줄들만 — 뺀 줄 수를 맨 앞에 적는다. 한 줄도 들지 않으면 마지막 줄의 앞부분. */
function tailLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  let from = lines.length;
  for (let left = max; from > 0 && lines[from - 1].length + 1 <= left; from--) left -= lines[from - 1].length + 1;
  const kept = from < lines.length ? lines.slice(from) : [safeSlice(lines[--from], 0, max)];
  return [...(from > 0 ? [tr("synth.clippedOutput", { n: formatNumber(from) })] : []), ...kept].join("\n");
}

/** 테스트 결과 하나 — 출력은 max 글자 안팎으로. */
export function formatTests(t: PromptTests, max: number): string {
  const code = t.exitCode != null ? ` (exit code ${t.exitCode})` : "";
  const head = `$ ${t.command}\n${t.passed ? "PASSED" : `FAILED${code}`}`;
  const out = max > 0 ? tailLines(outputOf(t), max) : "";
  return out ? `${head}\n\n${out}` : head;
}
