import type { TurnTest } from "@/lib/store";

/** 질문 띠의 테스트 요약(RoundTests)이 쓰는 셈 — 순수 함수. */

/** 요약에 세는 끝난 상태. */
export type TestOutcome = Exclude<TurnTest["status"], "running">;

/** 테스트 대상 하나: 그 턴의 기록 상태("" = 기록 없음)와 시작 시각. 테스트하는 순서(testTargets)로 넘긴다. */
export interface TestRow {
  status: TurnTest["status"] | "";
  at: number;
}

/**
 * 가장 최근 실행의 결과 수와, 그 실행이 닿지 못한 대상에 남아 있는 앞선 실행의 결과 수(earlier).
 * 테스트는 대상 순서대로 하나씩 돌고 중지하면 남은 대상은 돌지 않는다 — 그래서 가장 늦게 시작한 기록이 최근 실행의
 * 끝이고, 그 뒤의 대상에 남은 기록은 앞선 실행의 것이다. 요약이 둘을 섞어 "통과 3 · 중지 1"처럼 보이지 않게 가른다.
 * 도는 중인 기록은 세지 않는다 (진행은 따로 적는다).
 */
export function summarizeTests(rows: readonly TestRow[]): { counts: Record<TestOutcome, number>; earlier: number } {
  const old = earlierRows(rows);
  const counts: Record<TestOutcome, number> = { passed: 0, failed: 0, error: 0, cancelled: 0 };
  let earlier = 0;
  rows.forEach((row, i) => {
    if (!row.status || row.status === "running") return;
    if (old[i]) earlier += 1;
    else counts[row.status] += 1;
  });
  return { counts, earlier };
}

/**
 * 대상마다 앞선 실행의 결과인지 — 가장 최근 실행이 닿지 못한 대상(가장 늦게 시작한 기록보다 뒤)에 남은 끝난 기록이면 true.
 * 띠의 "이전 결과 N"과 칸마다의 "이전 결과" 표시가 같은 판정을 쓴다.
 */
export function earlierRows(rows: readonly TestRow[]): boolean[] {
  let last = -1;
  let lastAt = -Infinity;
  rows.forEach((row, i) => {
    if (row.status && row.at >= lastAt) {
      last = i;
      lastAt = row.at;
    }
  });
  return rows.map((row, i) => !!row.status && row.status !== "running" && i > last);
}
