import { describe, expect, it } from "vitest";
import {
  SYNTH_ANSWER_MAX,
  SYNTH_QUESTION_MAX,
  SYNTH_TOTAL_MAX,
  answerBudgets,
  buildSynthesisPrompt,
  clipText,
  synthesisLabel,
} from "./synthesis";

describe("합쳐 정리하기 프롬프트", () => {
  it("질문과 다른 에이전트들의 답변을 이름표와 함께 담는다", () => {
    const p = buildSynthesisPrompt({
      question: "테스트는 어떻게 실행해?",
      answers: [
        { name: "Codex", text: "npm test 입니다" },
        { name: "Qwen Code", text: "npx vitest run 입니다" },
      ],
    });
    expect(p).toContain("<question>\n테스트는 어떻게 실행해?\n</question>");
    expect(p).toContain('<answer agent="Codex">\nnpm test 입니다\n</answer>');
    expect(p).toContain('<answer agent="Qwen Code">\nnpx vitest run 입니다\n</answer>');
    // 순서: 지시 → 질문 → 답변들 (보낸 순서 그대로)
    expect(p.indexOf("<question>")).toBeLessThan(p.indexOf('agent="Codex"'));
    expect(p.indexOf('agent="Codex"')).toBeLessThan(p.indexOf('agent="Qwen Code"'));
    // 비교·오류 지적·하나로 합치기를 모두 요청한다
    expect(p).toMatch(/다르게 말하는 곳/);
    expect(p).toMatch(/오류/);
    expect(p).toMatch(/최종 답변 하나/);
    expect(p).toMatch(/같은 언어/);
  });

  it("받는 에이전트가 이미 답했으면 자기 답변도 비교하라고 말한다", () => {
    const base = { question: "q", answers: [{ name: "Codex", text: "a" }] };
    expect(buildSynthesisPrompt({ ...base, includeOwn: true })).toMatch(/방금 당신이 한 답변과 함께/);
    expect(buildSynthesisPrompt(base)).not.toMatch(/당신이 한 답변/);
  });

  it("긴 답변은 잘라 보내고 몇 자를 뺐는지 적는다", () => {
    const p = buildSynthesisPrompt({
      question: "q",
      answers: [{ name: "Codex", text: "가".repeat(SYNTH_ANSWER_MAX + 500) }],
    });
    expect(p).toContain("…(이하 500자 생략)");
    expect(p).not.toContain("가".repeat(SYNTH_ANSWER_MAX + 1));
  });

  it("답변이 많으면 합이 전체 한도를 넘지 않게 답변마다 몫을 줄인다", () => {
    const answers = Array.from({ length: 6 }, (_, i) => ({ name: `A${i}`, text: String(i).repeat(SYNTH_ANSWER_MAX) }));
    const p = buildSynthesisPrompt({ question: "q", answers });
    for (let i = 0; i < 6; i++) {
      const run = p.match(new RegExp(`${i}{100,}`))?.[0].length ?? 0;
      expect(run).toBe(SYNTH_TOTAL_MAX / 6);
    }
    expect(p.length).toBeLessThan(SYNTH_TOTAL_MAX + 2000);
  });

  it("긴 질문도 잘라 보낸다", () => {
    const p = buildSynthesisPrompt({
      question: "질".repeat(SYNTH_QUESTION_MAX + 10),
      answers: [{ name: "Codex", text: "a" }],
    });
    expect(p).toContain("…(이하 10자 생략)");
  });

  it("에이전트 이름의 따옴표·꺾쇠가 이름표를 깨지 않는다", () => {
    const p = buildSynthesisPrompt({ question: "q", answers: [{ name: 'My "best" <agent>', text: "a" }] });
    expect(p).toContain(`<answer agent="My 'best' 'agent'">`);
  });
});

describe("답변 몫 나누기", () => {
  it("모두 한도 안이면 그대로 보낸다", () => {
    expect(answerBudgets([100, 200], 8000, 24_000)).toEqual([100, 200]);
  });

  it("답변 하나는 개별 한도를 넘지 않는다", () => {
    expect(answerBudgets([20_000], 8000, 24_000)).toEqual([8000]);
  });

  it("짧은 답변이 남긴 몫은 긴 답변이 나눠 쓴다", () => {
    // 한도 9000: 짧은 것(1000)은 그대로, 남은 8000 을 긴 둘이 4000 씩.
    expect(answerBudgets([7000, 1000, 7000], 8000, 9000)).toEqual([4000, 1000, 4000]);
    const all = answerBudgets([9000, 9000, 9000, 9000], 8000, 24_000);
    expect(all).toEqual([6000, 6000, 6000, 6000]);
    expect(all.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(24_000);
  });
});

describe("자르기·표시말", () => {
  it("한도 안의 글은 앞뒤 공백만 정리한다", () => {
    expect(clipText("  안녕  ", 10)).toBe("안녕");
  });

  it("질문 자리에 보일 짧은 표시말을 만든다", () => {
    expect(synthesisLabel(["Codex", "Qwen Code"])).toBe("합쳐 정리하기: Codex · Qwen Code 답변 비교");
    expect(synthesisLabel(["Codex"], true)).toBe("합쳐 정리하기: 내 답변과 Codex 답변 비교");
  });
});
