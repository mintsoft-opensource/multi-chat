/**
 * "합쳐 정리하기" — 한 에이전트에게 같은 질문의 다른 답변들을 보내 비교·정리를 맡길 때 쓰는 프롬프트.
 * 화면에는 이 긴 글 대신 짧은 표시말(synthesisLabel)이 질문 자리에 보인다.
 */
import { formatNumber, t as tr } from "./i18n";
import { safeSlice } from "./text";

export interface SynthesisSource {
  /** 답한 에이전트 이름. */
  name: string;
  text: string;
}

/** 답변 하나에서 보내는 최대 글자 수. */
export const SYNTH_ANSWER_MAX = 8000;
/** 답변을 모두 합쳐 보내는 최대 글자 수 — 에이전트가 많으면 답변마다 몫이 줄어든다. */
export const SYNTH_TOTAL_MAX = 24_000;
/** 질문에서 보내는 최대 글자 수. */
export const SYNTH_QUESTION_MAX = 4000;

/** max 글자까지만 남기고, 잘랐으면 몇 자를 뺐는지 끝에 적는다. */
export function clipText(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const kept = safeSlice(t, 0, max);
  return `${kept.trimEnd()}\n${tr("synth.clipped", { n: formatNumber(t.length - kept.length) })}`;
}

/**
 * 답변마다 보낼 글자 수. 짧은 답변이 남긴 몫은 긴 답변이 나눠 쓴다 (물 채우기).
 * 어느 답변도 perMax 를 넘지 않고, 합은 totalMax 를 넘지 않는다.
 */
export function answerBudgets(lengths: number[], perMax = SYNTH_ANSWER_MAX, totalMax = SYNTH_TOTAL_MAX): number[] {
  const out = lengths.map(() => 0);
  const order = lengths.map((len, i) => ({ len: Math.min(len, perMax), i })).sort((a, b) => a.len - b.len);
  let left = totalMax;
  order.forEach(({ len, i }, k) => {
    const share = Math.floor(left / (order.length - k));
    out[i] = Math.min(len, share);
    left -= out[i];
  });
  return out;
}

/** 꺾쇠 태그 안에 넣는 이름 — 따옴표·꺾쇠가 태그를 깨지 않게. */
const attr = (name: string) => name.replace(/["<>]/g, "'");

export function buildSynthesisPrompt(input: {
  question: string;
  /** 다른 에이전트들의 끝난 답변 (보낼 순서대로). */
  answers: SynthesisSource[];
  /** 받는 에이전트도 같은 질문에 이미 답했는지 — 그 답변은 대화(세션)에 있으므로 다시 붙이지 않는다. */
  includeOwn?: boolean;
  /**
   * 받는 에이전트 자신의 답변 — 세션이 없어 대화로는 볼 수 없을 때, 다른 답변과 같은 몫 나누기로 맨 앞에 붙인다.
   * 있으면 includeOwn 보다 앞선다.
   */
  own?: SynthesisSource;
  answerMax?: number;
  totalMax?: number;
  questionMax?: number;
}): string {
  const { question, own, includeOwn } = input;
  const answers = own ? [own, ...input.answers] : input.answers;
  const budgets = answerBudgets(
    answers.map((a) => a.text.trim().length),
    input.answerMax,
    input.totalMax,
  );
  const blocks = answers.map((a, i) => `<answer agent="${attr(a.name)}">\n${clipText(a.text, budgets[i])}\n</answer>`);
  return [
    own ? tr("synth.whoOwnBelow", { name: own.name }) : tr(includeOwn ? "synth.whoOwn" : "synth.whoAll"),
    "",
    tr("synth.todo"),
    tr("synth.step1"),
    tr("synth.step2"),
    tr("synth.step3"),
    "",
    tr("synth.rules"),
    "",
    `<question>\n${clipText(question, input.questionMax ?? SYNTH_QUESTION_MAX)}\n</question>`,
    "",
    blocks.join("\n\n"),
  ].join("\n");
}

/**
 * 받는 에이전트의 질문 길이 제한(명령줄 인자로 받는 에이전트) 안에 들도록 나눈 몫. 제한이 없으면 기본값.
 * 안내문(약 600자)과 태그 몫을 남기고 질문 15%, 답변 합계 65%, 답변 하나는 40% 까지.
 */
export function synthesisBudget(limit: number | null): { questionMax?: number; totalMax?: number; answerMax?: number } {
  if (limit === null) return {};
  return {
    questionMax: Math.min(SYNTH_QUESTION_MAX, Math.floor(limit * 0.15)),
    totalMax: Math.min(SYNTH_TOTAL_MAX, Math.floor(limit * 0.65)),
    answerMax: Math.min(SYNTH_ANSWER_MAX, Math.floor(limit * 0.4)),
  };
}

/** 질문 자리에 보이는 짧은 표시말. */
export function synthesisLabel(names: string[], includeOwn?: boolean): string {
  const others = names.join(" · ");
  return tr(includeOwn ? "synth.labelOwn" : "synth.labelAll", { names: others });
}
