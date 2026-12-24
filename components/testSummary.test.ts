import { describe, expect, it } from "vitest";
import { earlierRows, summarizeTests } from "./testSummary";

describe("earlierRows — 칸마다의 '이전 결과' 표시", () => {
  it("최근 실행이 닿지 못한 대상의 끝난 기록만 앞선 결과다 — 띠의 수와 같다", () => {
    const rows = [
      { status: "passed" as const, at: 1000 },
      { status: "cancelled" as const, at: 1100 },
      { status: "passed" as const, at: 300 },
      { status: "" as const, at: 0 },
    ];
    expect(earlierRows(rows)).toEqual([false, false, true, false]);
    expect(earlierRows(rows).filter(Boolean).length).toBe(summarizeTests(rows).earlier);
  });

  it("끝까지 돈 실행·도는 중인 기록에는 표시가 없다", () => {
    expect(
      earlierRows([
        { status: "passed", at: 100 },
        { status: "failed", at: 200 },
      ]),
    ).toEqual([false, false]);
    expect(
      earlierRows([
        { status: "running", at: 1000 },
        { status: "running", at: 100 },
      ]),
    ).toEqual([false, false]);
  });
});

describe("summarizeTests — 질문 띠의 테스트 요약", () => {
  it("끝까지 돈 실행은 전부 이번 결과로 센다", () => {
    expect(
      summarizeTests([
        { status: "passed", at: 100 },
        { status: "failed", at: 200 },
        { status: "passed", at: 300 },
        { status: "error", at: 400 },
      ]),
    ).toEqual({ counts: { passed: 2, failed: 1, error: 1, cancelled: 0 }, earlier: 0 });
  });

  it("도중에 중지하면 돌지 않은 대상의 앞선 결과는 따로 센다", () => {
    // 앞선 실행(100~400)은 넷 다 통과. 다시 돌리다 둘째에서 중지 — 셋째·넷째의 통과는 앞선 실행의 것이다.
    expect(
      summarizeTests([
        { status: "passed", at: 1000 },
        { status: "cancelled", at: 1100 },
        { status: "passed", at: 300 },
        { status: "passed", at: 400 },
      ]),
    ).toEqual({ counts: { passed: 1, failed: 0, error: 0, cancelled: 1 }, earlier: 2 });
  });

  it("첫 대상에서 중지하면 나머지는 모두 앞선 결과다", () => {
    expect(
      summarizeTests([
        { status: "cancelled", at: 1000 },
        { status: "failed", at: 200 },
        { status: "passed", at: 300 },
      ]),
    ).toEqual({ counts: { passed: 0, failed: 0, error: 0, cancelled: 1 }, earlier: 2 });
  });

  it("처음 돌리다 중지하면 뒤의 대상에는 기록이 없다 — 앞선 결과도 없다", () => {
    expect(
      summarizeTests([
        { status: "passed", at: 100 },
        { status: "cancelled", at: 200 },
        { status: "", at: 0 },
        { status: "", at: 0 },
      ]),
    ).toEqual({ counts: { passed: 1, failed: 0, error: 0, cancelled: 1 }, earlier: 0 });
  });

  it("기록이 하나도 없으면 전부 0", () => {
    expect(summarizeTests([{ status: "", at: 0 }])).toEqual({
      counts: { passed: 0, failed: 0, error: 0, cancelled: 0 },
      earlier: 0,
    });
    expect(summarizeTests([]).earlier).toBe(0);
  });

  it("도는 중인 기록은 세지 않는다", () => {
    expect(
      summarizeTests([
        { status: "passed", at: 1000 },
        { status: "running", at: 1100 },
        { status: "failed", at: 300 },
      ]),
    ).toEqual({ counts: { passed: 1, failed: 0, error: 0, cancelled: 0 }, earlier: 1 });
  });
});
