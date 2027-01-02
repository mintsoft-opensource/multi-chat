import { describe, expect, it } from "vitest";
import { changesLength, formatChanges, splitDiff, type PromptChanges } from "./promptChanges";
import { buildReviewPrompt, buildSynthesisPrompt, synthesisBudget } from "./synthesis";

const section = (path: string, lines: string[]) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", ...lines].join("\n");
const changes = (files: [string, string[]][]): PromptChanges => ({
  files: files.map(([path, l]) => ({ path, status: "M", added: l.length, removed: 0 })),
  diff: `${files.map(([p, l]) => section(p, l)).join("\n")}\n`,
});

describe("프롬프트에 넣는 코드 변경", () => {
  it("파일마다 나눈다 — 내용에 든 'diff --git' 은 경계가 아니다", () => {
    const c = changes([
      ["a.ts", ["+x", "+diff --git a/z b/z", " diff --git a/z b/z"]],
      ["b.ts", ["-y"]],
    ]);
    const parts = splitDiff(c.diff!);
    expect(parts).toHaveLength(2);
    expect(parts[1]).toContain("b.ts");
    expect(splitDiff("")).toEqual([]);
  });

  it("몫 안이면 목록과 차이를 그대로 담는다", () => {
    const c = changes([["a.ts", ["+x"]]]);
    expect(formatChanges(c, changesLength(c))).toBe(`M a.ts (+1 -0)\n\n${section("a.ts", ["+x"])}`);
  });

  it("긴 파일만 줄 단위로 자르고 짧은 파일은 통째로 남긴다", () => {
    const c = changes([
      ["package-lock.json", Array.from({ length: 2000 }, (_, i) => `+lock line ${i}`)],
      ["src/fix.ts", ["-const a = 1;", "+const a = 2;"]],
    ]);
    const out = formatChanges(c, 4000);
    expect(out.length).toBeLessThan(4200);
    expect(out).toContain("-const a = 1;\n+const a = 2;");
    const m = out.match(/\+lock line (\d+)\n…\(이 파일의 차이 ([\d,]+)줄 생략\)/)!;
    expect(Number(m[1]) + 1 + Number(m[2].replace(",", ""))).toBe(2000);
  });

  it("파일이 아주 많으면 앞쪽 파일의 차이만 담고 몇 개를 뺐는지 적는다", () => {
    const c = changes(Array.from({ length: 200 }, (_, i) => [`f${i}.ts`, ["+".padEnd(300, "x")]]));
    const out = formatChanges(c, 3000);
    expect(out.length).toBeLessThan(3600);
    expect(out).toMatch(/파일 \d+개 더 있음/);
    expect(out).toMatch(/나머지 파일 \d+개의 차이 생략/);
  });

  it("이름 바꾸기·바이너리, 차이를 읽지 못한 것", () => {
    const out = formatChanges(
      {
        files: [
          { path: "b.ts", oldPath: "a.ts", status: "R", added: 0, removed: 0 },
          { path: "logo.png", status: "A", added: null, removed: null },
        ],
        diff: null,
      },
      1000,
    );
    expect(out).toContain("R a.ts → b.ts (+0 -0)\nA logo.png (binary)");
    expect(out).toContain("차이를 읽지 못해");
  });

  it("변경이 있는 답에만 <changes> 를 붙이고, 그때만 검토하라고 말한다", () => {
    const plain = { question: "q", answers: [{ name: "Codex", text: "고쳤다" }] };
    const c = { ...plain, answers: [{ ...plain.answers[0], changes: changes([["a.ts", ["+x"]]]) }, { name: "Gemini", text: "안 고침" }] };
    for (const build of [buildReviewPrompt, buildSynthesisPrompt]) {
      expect(build(plain)).not.toMatch(/<changes|4\. /);
      const p = build(c);
      expect(p).toContain('</answer>\n<changes agent="Codex">\nM a.ts (+1 -0)');
      expect(p).not.toContain('<changes agent="Gemini">');
      expect(p).toMatch(/4\. 코드 변경은/);
    }
  });

  it("길이 제한이 있으면 답변과 변경의 합이 65% 를 넘지 않는다", () => {
    for (const limit of [7000, 120_000]) {
      const b = synthesisBudget(limit, { changes: true });
      expect(b.totalMax! + b.changesMax!).toBeLessThanOrEqual(Math.floor(limit * 0.65));
      expect(b.totalMax).toBeGreaterThan(0);
    }
    expect(synthesisBudget(7000)).not.toHaveProperty("changesMax");
  });
});
