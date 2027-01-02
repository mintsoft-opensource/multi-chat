/**
 * "합쳐 정리하기"·"서로 검토시키기" — 한 에이전트에게 같은 질문의 다른 답변들을 보내 비교·정리나 검토를 맡길 때
 * 쓰는 프롬프트. 화면에는 이 긴 글 대신 짧은 표시말(synthesisLabel·reviewLabel)이 질문 자리에 보인다.
 */
import { formatNumber, t as tr } from "./i18n";
import {
  CHANGES_AGENT_MAX,
  CHANGES_TOTAL_MAX,
  changesLength,
  formatChanges,
  shareBudget,
  type PromptChanges,
} from "./promptChanges";
import { formatTests, TESTS_AGENT_MAX, testsLength, TESTS_TOTAL_MAX, type PromptTests } from "./promptTests";
import { safeSlice } from "./text";

export interface SynthesisSource {
  /** 답한 에이전트 이름. */
  name: string;
  text: string;
  /** 그 답을 내며 바꾼 코드 (작업 폴더 분리로 실행했고 바뀐 파일이 있을 때만). */
  changes?: PromptChanges;
  /** 그 변경에 프로젝트의 테스트를 돌린 결과 (통과·실패로 끝났을 때만). */
  tests?: PromptTests;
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

/** 답변마다 보낼 글자 수 (shareBudget). */
export const answerBudgets = (lengths: number[], perMax = SYNTH_ANSWER_MAX, totalMax = SYNTH_TOTAL_MAX) =>
  shareBudget(lengths, perMax, totalMax);

/** 꺾쇠 태그 안에 넣는 이름 — 따옴표·꺾쇠가 태그를 깨지 않게. */
const attr = (name: string) => name.replace(/["<>]/g, "'");

/** 합쳐 정리하기·서로 검토 프롬프트가 같이 받는 입력. */
export interface AnswersPromptInput {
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
  /**
   * 자기 답은 세션에 있을 때(own 없이) 그 변경의 테스트 결과 — 테스트는 앱이 돌려서 그 에이전트는 결과를 모른다.
   */
  ownTests?: { name: string; tests: PromptTests };
  answerMax?: number;
  totalMax?: number;
  questionMax?: number;
  /** 코드 변경을 모두 합쳐 보내는 최대 글자 수. */
  changesMax?: number;
  /** 실패한 테스트의 출력을 모두 합쳐 보내는 최대 글자 수. */
  testsMax?: number;
}

const withOwn = (input: AnswersPromptInput) => (input.own ? [input.own, ...input.answers] : input.answers);

/** 답변들 가운데 코드 변경이 함께 있는 것이 있으면 할 일에 덧붙일 줄 — 없으면 프롬프트는 답변 글만으로 만든다. */
const changesStep = (input: AnswersPromptInput) =>
  withOwn(input).some((a) => a.changes) ? [tr("synth.stepChanges")] : [];
const changesNote = (input: AnswersPromptInput) =>
  withOwn(input).some((a) => a.changes) ? [tr("synth.changesNote"), ""] : [];
const ownTestsOf = (input: AnswersPromptInput) => (input.own ? undefined : input.ownTests);
const testsNote = (input: AnswersPromptInput) =>
  ownTestsOf(input) || withOwn(input).some((a) => a.tests) ? [tr("synth.testsNote"), ""] : [];

/** 질문 블록과 (자기 답변이 있으면 맨 앞에 둔) 답변 블록들 — 답변은 몫 나누기로 자른다. */
function questionAndAnswers(input: AnswersPromptInput): string[] {
  const answers = withOwn(input);
  const budgets = answerBudgets(
    answers.map((a) => a.text.trim().length),
    input.answerMax,
    input.totalMax,
  );
  const changeBudgets = shareBudget(
    answers.map((a) => (a.changes ? changesLength(a.changes) : 0)),
    CHANGES_AGENT_MAX,
    input.changesMax ?? CHANGES_TOTAL_MAX,
  );
  const mine = ownTestsOf(input);
  const testBudgets = shareBudget(
    [...answers, mine].map((a) => (a?.tests ? testsLength(a.tests) : 0)),
    TESTS_AGENT_MAX,
    input.testsMax ?? TESTS_TOTAL_MAX,
  );
  const blocks = answers.map((a, i) => {
    const name = attr(a.name);
    const parts = [`<answer agent="${name}">\n${clipText(a.text, budgets[i])}\n</answer>`];
    if (a.changes)
      parts.push(`<changes agent="${name}">\n${formatChanges(a.changes, changeBudgets[i])}\n</changes>`);
    if (a.tests) parts.push(`<tests agent="${name}">\n${formatTests(a.tests, testBudgets[i])}\n</tests>`);
    return parts.join("\n");
  });
  if (mine)
    blocks.unshift(
      `<tests agent="${attr(mine.name)} (you)">\n${formatTests(mine.tests, testBudgets[answers.length])}\n</tests>`,
    );
  return [
    `<question>\n${clipText(input.question, input.questionMax ?? SYNTH_QUESTION_MAX)}\n</question>`,
    "",
    blocks.join("\n\n"),
  ];
}

export function buildSynthesisPrompt(input: AnswersPromptInput): string {
  const { own, includeOwn } = input;
  return [
    own ? tr("synth.whoOwnBelow", { name: own.name }) : tr(includeOwn ? "synth.whoOwn" : "synth.whoAll"),
    "",
    tr("synth.todo"),
    tr("synth.step1"),
    tr("synth.step2"),
    tr("synth.step3"),
    ...changesStep(input),
    "",
    tr("synth.rules"),
    "",
    ...changesNote(input),
    ...testsNote(input),
    ...questionAndAnswers(input),
  ].join("\n");
}

/**
 * "서로 검토시키기" — 한 에이전트에게 같은 질문의 다른 에이전트 답변을 보여 주고, 그 답변들의 틀린 곳·빠진 곳을
 * 짚게 한 뒤 자기 답변과 견줘 고친 최종 답변을 쓰게 한다. 자기 답변이 없는 에이전트는 답변들끼리 견주게 한다.
 * 자기 답변을 어떻게 전하는지(세션·직접 첨부)는 합쳐 정리하기와 같다 (includeOwn / own).
 */
export function buildReviewPrompt(input: AnswersPromptInput): string {
  const { own } = input;
  const hasOwn = !!own || !!input.includeOwn;
  return [
    own ? tr("review.whoOwnBelow", { name: own.name }) : tr(hasOwn ? "review.whoOwn" : "review.whoNone"),
    "",
    tr("synth.todo"),
    tr("review.step1"),
    tr(hasOwn ? "review.step2" : "review.step2None"),
    tr(hasOwn ? "review.step3" : "review.step3None"),
    ...changesStep(input),
    "",
    tr("synth.rules"),
    "",
    ...changesNote(input),
    ...testsNote(input),
    ...questionAndAnswers(input),
  ].join("\n");
}

/**
 * 길이 제한(limit, measure 의 단위) 안에 들도록 프롬프트를 만든다. build(room) 은 room 몫으로 나눠 만든 프롬프트.
 * 몫은 글자 수로 나누므로 명령줄 이스케이프로 길어지는 글자(따옴표·%)나 여러 바이트 글자가 많아 넘치면,
 * 넘친 만큼 몫을 줄여 다시 만든다 (최대 8번). 그래도 넘치면 그대로 돌려준다 — 보낼 때(ask) 길이 초과로 알린다.
 */
export function fitPrompt(
  build: (room: number | null) => string,
  limit: number | null,
  measure: (text: string) => number,
): string {
  let prompt = build(limit);
  if (limit === null) return prompt;
  for (let room = limit, i = 0; i < 8; i++) {
    const over = measure(prompt) - limit;
    if (over <= 0) break;
    room = Math.max(0, room - Math.ceil(over * 1.25));
    prompt = build(room);
  }
  return prompt;
}

/**
 * 받는 에이전트의 질문 길이 제한(명령줄 인자로 받는 에이전트) 안에 들도록 나눈 몫. 제한이 없으면 기본값.
 * 안내문(약 600자)과 태그 몫을 남기고 질문 15%, 답변 합계 65%, 답변 하나는 40% 까지. 코드 변경도 보내면 답변 합계에서
 * 35% 를, 테스트 결과도 보내면 10% 를 떼어 준다.
 */
export function synthesisBudget(
  limit: number | null,
  { changes = false, tests = false }: { changes?: boolean; tests?: boolean } = {},
): Pick<AnswersPromptInput, "questionMax" | "totalMax" | "answerMax" | "changesMax" | "testsMax"> {
  if (limit === null) return {};
  const changesMax = changes ? Math.min(CHANGES_TOTAL_MAX, Math.floor(limit * 0.35)) : 0;
  const testsMax = tests ? Math.min(TESTS_TOTAL_MAX, Math.floor(limit * 0.1)) : 0;
  return {
    questionMax: Math.min(SYNTH_QUESTION_MAX, Math.floor(limit * 0.15)),
    totalMax: Math.min(SYNTH_TOTAL_MAX, Math.floor(limit * 0.65) - changesMax - testsMax),
    answerMax: Math.min(SYNTH_ANSWER_MAX, Math.floor(limit * 0.4)),
    ...(changes ? { changesMax } : {}),
    ...(tests ? { testsMax } : {}),
  };
}

/** 질문 자리에 보이는 짧은 표시말. */
export function synthesisLabel(names: string[], includeOwn?: boolean): string {
  const others = names.join(" · ");
  return tr(includeOwn ? "synth.labelOwn" : "synth.labelAll", { names: others });
}

/** 서로 검토 라운드의 질문 자리 표시말 — 예: "R3 답변 서로 검토". seq 는 검토한(원래) 라운드 번호. */
export function reviewRoundLabel(seq: number): string {
  return tr("review.roundLabel", { n: seq });
}

/** 서로 검토 턴(에이전트 칸)의 표시말 — 누구의 답변을 검토했는지까지. */
export function reviewLabel(seq: number, names: string[], includeOwn?: boolean): string {
  return tr(includeOwn ? "review.labelOwn" : "review.labelAll", { n: seq, names: names.join(" · ") });
}
