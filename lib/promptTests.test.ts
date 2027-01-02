import { describe, expect, it } from "vitest";
import { formatTests } from "./promptTests";
import { synthesisBudget } from "./synthesis";

const failed = (output: string[]) => ({ command: "npm test", passed: false, exitCode: 1, output });

describe("프롬프트에 넣는 테스트 결과", () => {
  it("길면 출력의 끝줄부터 담고 뺀 줄 수를 적는다", () => {
    const out = formatTests(failed(Array.from({ length: 100 }, (_, i) => `line ${i}`)), 40);
    expect(out).toMatch(/앞의 출력 9\d줄 생략/);
    expect(out.endsWith("line 98\nline 99")).toBe(true);
    expect(out).not.toContain("line 10\n");
  });

  it("마지막 한 줄이 몫보다 길면 그 줄을 자르고, 몫이 없으면 결과만 적는다", () => {
    expect(formatTests(failed(["a", "x".repeat(500)]), 50)).toMatch(/1줄 생략\)\nx{50}$/);
    expect(formatTests(failed(["출력"]), 0)).toBe("$ npm test\nFAILED (exit code 1)");
  });

  it("길이 제한이 있으면 답변·변경·테스트의 합이 65% 를 넘지 않는다", () => {
    for (const limit of [7000, 120_000]) {
      const b = synthesisBudget(limit, { changes: true, tests: true });
      expect(b.totalMax! + b.changesMax! + b.testsMax!).toBeLessThanOrEqual(Math.floor(limit * 0.65));
      expect(b.totalMax).toBeGreaterThan(0);
    }
  });
});
