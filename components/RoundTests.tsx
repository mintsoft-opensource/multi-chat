"use client";

import { Fragment, useEffect, useId, useRef, type ComponentType } from "react";
import clsx from "clsx";
import {
  ChevronDown,
  CircleCheck,
  CircleSlash,
  CircleX,
  Clock,
  FlaskConical,
  History,
  LoaderCircle,
  Square,
  TriangleAlert,
} from "lucide-react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { AgentDef } from "@/lib/agents";
import { TEST_OUTPUT_KEEP } from "@/lib/chats";
import { useT, type MessageKey } from "@/lib/i18n";
import { roundTurn } from "@/lib/race";
import {
  convOf,
  isBusy,
  roundTesting,
  testTargets,
  useAgents,
  useApp,
  type Round,
  type Turn,
  type TurnTest,
} from "@/lib/store";
import { copyHead } from "@/lib/testRuns";
import { APP_NOTICE } from "@/lib/tools";
import { fmtSec, useNow } from "@/lib/useNow";
import { openTestSettings } from "./IsolationMenu";
import { CopyButton } from "./Markdown";
import { stripButton, stripOff, stripOn } from "./Round";
import { earlierRows, summarizeTests, type TestOutcome } from "./testSummary";

/**
 * 에이전트별 테스트 비교의 화면 — 질문 띠의 "테스트 실행/중지"(RoundTests), 답변 아래의 결과와 출력(TurnTestResult),
 * 칸 머리줄의 한 조각(PanelTest). 실행·중지·기록은 스토어(runTests·stopTests·turn.test)가 맡고, 여기는 보이는 것만 둔다.
 * 결과는 그림과 글로 말한다 (통과 ✓ · 실패 ✕ · 오류 △ · 중지됨 ⊘) — 색만으로 가르지 않고, 가장자리에 색을 긋지 않는다.
 */

type AppState = ReturnType<typeof useApp.getState>;

/** 화면만 아는 상태: 지금 도는 테스트를 누른 시각(차례를 기다리는 칸을 가린다), 출력을 펼친 턴. */
const useTestUi = create<{ runs: Record<string, number>; open: string[] }>(() => ({ runs: {}, open: [] }));

// 저절로 시작한 테스트(프로젝트의 autoTest)는 누른 적이 없다 — 스토어의 목록에 오를 때 시작 시각을 적어, 차례를 기다리는 칸이
// 똑같이 보이게 한다.
useApp.subscribe((s, prev) => {
  if (s.testing === prev.testing) return;
  const { runs } = useTestUi.getState();
  const fresh = s.testing.filter((id) => !prev.testing.includes(id) && !(id in runs));
  const gone = prev.testing.filter((id) => !s.testing.includes(id) && id in runs);
  if (!fresh.length && !gone.length) return;
  const next = Object.fromEntries(Object.entries(runs).filter(([id]) => !gone.includes(id)));
  for (const id of fresh) next[id] = Date.now();
  useTestUi.setState({ runs: next });
});

/**
 * "테스트 실행" — 프로젝트에 테스트 명령이 없으면 테스트 설정을 연다. 못 돌리는 다른 이유는 스토어가 알림으로 알린다.
 * 다 끝날 때까지(또는 거절될 때까지) 기다린다.
 */
export async function startTests(roundId: string) {
  if (roundTesting(useApp.getState(), roundId)) return;
  useTestUi.setState((s) => ({ runs: { ...s.runs, [roundId]: Date.now() } }));
  try {
    if (!(await useApp.getState().runTests(roundId))) openTestSettings();
  } finally {
    useTestUi.setState((s) => ({ runs: Object.fromEntries(Object.entries(s.runs).filter(([id]) => id !== roundId)) }));
  }
}

/** 이번 실행에서 아직 테스트가 끝나지 않았는가 — 기록이 없거나, 도는 중이거나, 앞선 실행의 기록만 있다. */
function unfinished(test: TurnTest | undefined, started: number | undefined): boolean {
  if (!test || test.status === "running") return true;
  return started !== undefined && test.startedAt < started;
}

/**
 * 그 에이전트의 에이전트 작업 폴더가 도는 테스트를 기다리는가 — 그동안 그 에이전트에게 보낸 질문은 테스트가 끝난 뒤에
 * 시작한다 (다른 에이전트는 기다리지 않는다). 답변 칸의 "기다리는 중" 글이 그 이유를 밝힐 때 쓴다.
 */
export function agentTestPending(s: AppState, agentId: string): boolean {
  const { runs } = useTestUi.getState();
  return s.testing.some(
    (roundId) =>
      testTargets(s, roundId).includes(agentId) &&
      unfinished(roundTurn(s.conversations[agentId], roundId)?.test, runs[roundId]),
  );
}

/** 지금 대화에서 테스트가 도는 질문 (없으면 undefined) — 전송창이 "테스트 중"을 알릴 때 쓴다. */
export const useTestingRound = (): Round | undefined =>
  useApp((s) => (s.testing.length ? s.rounds.find((r) => s.testing.includes(r.id)) : undefined));

type Phase = TurnTest["status"] | "queued";
type Icon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;

const PHASE: Record<Phase, { Icon: Icon; tone: string; label: MessageKey; chip: MessageKey; spin?: boolean }> = {
  passed: { Icon: CircleCheck, tone: "text-ok", label: "tests.passed", chip: "tests.chipPassed" },
  failed: { Icon: CircleX, tone: "text-danger", label: "tests.failed", chip: "tests.chipFailed" },
  error: { Icon: TriangleAlert, tone: "text-warn", label: "tests.error", chip: "tests.chipError" },
  cancelled: { Icon: CircleSlash, tone: "text-fg-3", label: "tests.cancelled", chip: "tests.chipCancelled" },
  running: { Icon: LoaderCircle, tone: "text-fg-2", label: "tests.running", chip: "tests.chipRunning", spin: true },
  queued: { Icon: Clock, tone: "text-fg-3", label: "tests.queued", chip: "tests.chipQueued" },
};

/** 그 턴의 테스트가 지금 어디쯤인가 — 기록의 상태, 또는 이번 실행에서 차례를 기다리는 중(queued). 테스트와 무관하면 null. */
function useTestPhase(turn: Turn | undefined): Phase | null {
  const started = useTestUi((s) => (turn?.roundId ? s.runs[turn.roundId] : undefined));
  // 도는 테스트의 대상인가 — 그 질문에서 이 에이전트의 (마지막) 턴이고 에이전트 작업 폴더에서 실행했다.
  const inRun = useApp((s) => {
    if (!turn?.roundId || !turn.workspace?.root || !s.testing.includes(turn.roundId)) return false;
    return roundTurn(s.conversations[turn.agentId], turn.roundId)?.id === turn.id;
  });
  if (!turn) return null;
  const test = turn.test;
  if (inRun && test?.status !== "running" && unfinished(test, started)) return "queued";
  return test?.status ?? null;
}

/**
 * 그 턴의 테스트 기록이 앞선 실행의 것인가 — 가장 최근 실행이 이 에이전트까지 닿지 못해(도중에 중지) 남아 있는 결과.
 * 띠의 "이전 결과 N"과 같은 판정(earlierRows)이다. 도는 동안에는 차례를 기다리는 것으로 보이니 따지지 않는다.
 */
function useEarlierRun(turn: Turn | undefined): boolean {
  return useApp((s) => {
    const roundId = turn?.roundId;
    const test = turn?.test;
    if (!turn || !roundId || !test || test.status === "running" || s.testing.includes(roundId)) return false;
    if (roundTurn(s.conversations[turn.agentId], roundId)?.id !== turn.id) return false;
    const targets = testTargets(s, roundId);
    const i = targets.indexOf(turn.agentId);
    if (i < 0) return false;
    const rows = targets.map((id) => {
      const x = roundTurn(s.conversations[id], roundId)?.test;
      return { status: x?.status ?? ("" as const), at: x?.startedAt ?? 0 };
    });
    return earlierRows(rows)[i];
  });
}

/** 앞선 실행의 결과라는 표시 — 띠의 "이전 결과"와 같은 그림, 글은 title 과 화면 낭독기로. */
function EarlierMark({ className }: { className?: string }) {
  const t = useT();
  return (
    <span title={t("tests.earlierTitle")} className={clsx("inline-flex shrink-0 items-center text-fg-3", className)}>
      <History aria-hidden className="size-3.5" />
      <span className="sr-only">{t("tests.earlier")}</span>
    </span>
  );
}

/** 결과 옆에 붙는 숫자: 실패면 종료 코드, 그리고 걸린 시간. */
function useTestDetail(test: TurnTest | undefined) {
  const t = useT();
  const now = useNow(test?.status === "running", 500);
  if (!test) return "";
  const parts = [fmtSec(Math.max(0, (test.endedAt ?? now) - test.startedAt))];
  if (test.status === "failed" && test.exitCode != null) parts.unshift(t("store.exitCode", { code: test.exitCode }));
  return parts.join(" · ");
}

/**
 * 질문 띠의 테스트 조각 — 그 질문에 에이전트 작업 폴더에서 실행한 답이 있을 때만 나온다.
 * "테스트 실행"은 도는 동안 "테스트 중지"로 바뀌고, 옆에 지금 누구를 테스트하는지(끝나면 통과·실패 수)를 적는다.
 * 끝난 뒤의 수는 가장 최근 실행의 것만 센다 — 도중에 중지해 돌지 않은 에이전트의 앞선 결과는 "이전 결과 N"으로 따로 적는다.
 * 돌릴 수 없을 때는 그 까닭을 단추 옆에 글로 적는다 (꺼진 단추의 title 은 키보드와 화면 낭독기로 닿지 않는다).
 * 한 덩어리로 묶여 있어, 자리가 모자라면 단추와 결과가 함께 다음 줄로 넘어간다.
 */
export function RoundTests({ roundId }: { roundId: string }) {
  const t = useT();
  const agents = useAgents();
  const reasonId = useId();
  // 테스트할 에이전트와 그 기록의 상태 ("id\n상태\n시작 시각") — 글로 묶어 같은 값이면 다시 그리지 않는다.
  const rows = useApp(
    useShallow((s) =>
      testTargets(s, roundId).map((id) => {
        const test = roundTurn(s.conversations[id], roundId)?.test;
        return `${id}\n${test?.status ?? ""}\n${test?.startedAt ?? 0}`;
      }),
    ),
  );
  const testing = useApp((s) => roundTesting(s, roundId));
  const command = useApp((s) => s.projects.find((p) => p.id === s.activeProject)?.testCommand ?? "");
  // 이 질문에 아직 답하는 에이전트가 있거나, 테스트할 에이전트 작업 폴더에서 뒤의 질문이 도는 중이면 돌릴 수 없다.
  const busy = useApp((s) => {
    const round = s.rounds.find((r) => r.id === roundId);
    if (!round) return false;
    return (
      round.agentIds.some((id) => roundTurn(s.conversations[id], roundId)?.status === "running") ||
      testTargets(s, roundId).some((id) => isBusy(convOf(s.conversations, id)))
    );
  });
  const started = useTestUi((s) => s.runs[roundId]);
  if (!rows.length) return null;

  const targets = rows.map((row) => {
    const [id, status, at] = row.split("\n");
    return { id, status: status as TurnTest["status"] | "", at: Number(at) };
  });
  const current = targets.findIndex((x) => x.status === "running" && (started === undefined || x.at >= started));
  const { counts, earlier } = summarizeTests(targets);
  const sums: [TestOutcome, MessageKey][] = [
    ["passed", "tests.sumPassed"],
    ["failed", "tests.sumFailed"],
    ["error", "tests.sumError"],
    ["cancelled", "tests.sumCancelled"],
  ];

  // 돌릴 수 없는 까닭을 적을 때는 줄의 남는 자리를 받는다 — 그 글이 남는 자리만큼만 보이게 (아래).
  const blocked = !testing && busy;
  return (
    <div className={clsx("flex min-w-0 items-center gap-x-1", blocked && "grow")}>
      {testing ? (
        <button
          type="button"
          onClick={() => useApp.getState().stopTests(roundId)}
          className={clsx(stripButton, stripOn, "text-fg")}
        >
          <Square aria-hidden className="!size-2.5 fill-current" />
          {t("tests.stop")}
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          aria-describedby={busy ? reasonId : undefined}
          title={busy ? t("store.testsBusy") : command ? t("tests.runTitle", { command }) : t("tests.runTitleUnset")}
          onClick={() => void startTests(roundId)}
          className={clsx(stripButton, busy ? stripOff : stripOn)}
        >
          <FlaskConical aria-hidden />
          {t("tests.run")}
        </button>
      )}
      {/*
        왜 못 돌리는지 — 같은 줄의 "차이 보기"처럼 보이는 글로 적고 단추에 잇는다 (aria-describedby).
        이 글 때문에 줄이 넘어가 질문 띠의 높이가 답변 중에만 달라지지 않게, 폭을 0 에서 시작해 남는 자리만큼만 자란다.
        글이 다 들어가지 않으면 잘린 조각을 보이는 대신 통째로 감춘다: 한 줄 높이의 상자 안에서 글이 둘째 줄로 넘어가
        잘린다 (앞의 1px 조각이 첫 줄을 한 줄 높이로 잡아 준다). 낭독기에는 자리와 상관없이 전체 문장을 읽어 준다.
      */}
      {blocked && (
        <span
          id={reasonId}
          title={t("store.testsBusy")}
          className="flex h-[18px] w-0 max-w-max grow flex-wrap overflow-hidden pl-1.5 text-xs leading-[18px] text-fg-3"
        >
          <span aria-hidden className="h-[18px] w-px shrink-0" />
          <span aria-hidden className="shrink-0 whitespace-nowrap">
            {t("tests.busyReason")}
          </span>
          <span className="sr-only">{t("store.testsBusy")}</span>
        </span>
      )}
      {/* 진행과 결과는 한 자리에서 읽어 준다 — 칸마다 따로 알리지 않는다. */}
      <span role="status" className="flex h-7 min-w-0 items-center gap-2.5 pl-1 text-xs whitespace-nowrap text-fg-2">
        {testing ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin text-fg-3" />
            <span className="truncate tabular-nums">
              {current < 0
                ? t("tests.preparing")
                : t("tests.progress", {
                    name: agents.find((a) => a.id === targets[current].id)?.name ?? targets[current].id,
                    i: current + 1,
                    n: targets.length,
                  })}
            </span>
          </span>
        ) : (
          <>
            {sums.map(([status, key]) => {
              const n = counts[status];
              if (!n) return null;
              const { Icon, tone } = PHASE[status];
              return (
                <span key={status} className="flex items-center gap-1 tabular-nums">
                  <Icon aria-hidden className={clsx("size-3.5 shrink-0", tone)} />
                  {t(key, { n })}
                </span>
              );
            })}
            {/* 이번 실행이 닿지 못한 에이전트에 남아 있는 앞선 실행의 결과 — 이번 결과와 섞어 세지 않는다. */}
            {earlier > 0 && (
              <span title={t("tests.sumEarlierTitle")} className="flex items-center gap-1 text-fg-3 tabular-nums">
                <History aria-hidden className="size-3.5 shrink-0" />
                {t("tests.sumEarlier", { n: earlier })}
              </span>
            )}
          </>
        )}
      </span>
    </div>
  );
}

/** 앱이 테스트 출력에 직접 적은 줄(설치 폴더를 연결하지 못함 등)이면 머리말을 뗀 글, 테스트가 낸 줄이면 null. */
const appNotice = (line: string) => (line.startsWith(APP_NOTICE) ? line.slice(APP_NOTICE.length) : null);
/** 화면과 복사에 쓰는 글 — 앱이 적은 줄의 머리말("[multi-chat] ")은 보이지 않는다. */
const plainLine = (line: string) => appNotice(line) ?? line;

/**
 * 답변 아래의 테스트 결과 — 통과·실패·오류·중지됨과 걸린 시간, 접힌 채로는 출력의 끝 줄 하나.
 * 누르면 출력(끝 TEST_OUTPUT_KEEP 줄)을 펼친다. 이번 실행에서 아직 차례가 오지 않았으면 기다리는 중이라고만 적는다.
 * 앱이 적은 줄은 머리말을 떼고 테스트의 출력보다 또렷한 글로 보인다.
 */
export function TurnTestResult({ turn, def }: { turn: Turn; def: AgentDef }) {
  const t = useT();
  const phase = useTestPhase(turn);
  const earlier = useEarlierRun(turn);
  const open = useTestUi((s) => s.open.includes(turn.id));
  const test = turn.test;
  const detail = useTestDetail(test);
  // 테스트한 뒤에 같은 에이전트 작업 폴더가 더 바뀌었는가 (뒤의 답변이 고쳤다) — 결과가 지금 상태의 것이 아니다.
  // 테스트가 남긴 것을 기록한 커밋(test.head)도 사본의 상태로 친다 — 그 기록만으로는 결과가 낡지 않는다.
  const stale = useApp((s) => {
    const root = turn.workspace?.root;
    if (!test?.head || !root || test.status === "running") return false;
    const head = copyHead(convOf(s.conversations, turn.agentId).turns, root);
    return !!head && head !== test.head;
  });
  const pre = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  // 줄 수가 아니라 출력 배열을 본다 — 남기는 줄 수(TEST_OUTPUT_KEEP)에 닿으면 줄 수는 그대로인 채 내용만 밀려 올라간다.
  const output = test?.output;
  useEffect(() => {
    // 도는 동안에는 새 줄을 따라 내려간다 (위로 올려 읽는 중이면 그대로).
    const el = pre.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [output, open]);

  if (!phase) return null;
  const { Icon, tone, label, spin } = PHASE[phase];
  if (phase === "queued" || !test)
    return (
      <p className="flex items-center gap-2 text-[13px] text-fg-3">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        {t(label)}
      </p>
    );

  const lastLine = test.output.findLast((l) => l.trim());
  const last = lastLine === undefined ? undefined : plainLine(lastLine).trim();
  const text = [`$ ${test.command}`, ...test.output.map(plainLine)].join("\n");
  const toggle = () =>
    useTestUi.setState((s) => ({ open: open ? s.open.filter((id) => id !== turn.id) : [...s.open, turn.id] }));
  return (
    <section aria-label={t("tests.aria", { name: def.name })} data-test-of={turn.id} className="rounded-lg bg-raised">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        title={open ? t("tests.outputHide") : t("tests.outputShow")}
        className="flex w-full items-start gap-2.5 rounded-lg px-3 py-2.5 text-left"
      >
        <Icon aria-hidden className={clsx("mt-0.5 size-4 shrink-0", tone, spin && "animate-spin")} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2.5 text-[13px] leading-5 whitespace-nowrap">
            <span className="font-medium text-fg">{t(label)}</span>
            <span className="text-xs text-fg-3 tabular-nums">{detail}</span>
            {earlier && <EarlierMark className="self-center" />}
          </span>
          {/* 접힌 채로도 무슨 일이 있었는지 짐작하게 출력의 끝 줄 하나 — 없으면 돌린 명령. */}
          {!open && (
            <span className="block truncate font-mono text-[12px] leading-5 text-fg-3">
              {last ?? `$ ${test.command}`}
            </span>
          )}
        </span>
        <ChevronDown
          aria-hidden
          className={clsx(
            "mt-[3px] size-3.5 shrink-0 text-fg-3 transition-transform duration-[120ms]",
            open && "rotate-180",
          )}
        />
      </button>
      {open && (
        <div className="px-3 pb-3">
          <div className="relative rounded-lg bg-chassis">
            <div className="absolute top-1.5 right-1.5">
              <CopyButton text={text} label={t("tests.outputCopy")} />
            </div>
            <pre
              ref={pre}
              onScroll={(e) => {
                const el = e.currentTarget;
                pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
              }}
              // 좁은 칸에서는 낱말 사이에서 먼저 접고, 아주 긴 낱말(경로)만 중간에서 자른다.
              className="max-h-72 overflow-auto p-3 pr-10 font-mono text-[12px] leading-5 [overflow-wrap:anywhere] whitespace-pre-wrap text-fg-2"
            >
              <span className="text-fg-3">$ {test.command}</span>
              {"\n"}
              {test.output.length
                ? test.output.map((line, i) => {
                    const notice = appNotice(line);
                    return (
                      <Fragment key={i}>
                        {i > 0 && "\n"}
                        {notice === null ? line : <span className="text-fg">{notice}</span>}
                      </Fragment>
                    );
                  })
                : phase === "running"
                  ? ""
                  : t("turn.noOutput")}
            </pre>
          </div>
          {test.output.length >= TEST_OUTPUT_KEEP && (
            <p className="mt-1.5 text-xs leading-[18px] text-fg-3">{t("tests.outputCapped", { n: TEST_OUTPUT_KEEP })}</p>
          )}
        </div>
      )}
      {stale && (
        <p className="flex gap-2 px-3 pb-2.5 text-xs leading-[18px] break-keep text-fg-3">
          <History aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0">{t("tests.stale")}</span>
        </p>
      )}
    </section>
  );
}

/**
 * 칸 머리줄의 테스트 한 조각 — 칸을 나란히 놓고 훑으면 누구의 변경이 테스트를 통과했는지 견줄 수 있다.
 * 누르면 그 칸의 테스트 출력을 펼쳐 보인다. 좁은 칸에서는 그림만 남기고, 가장 좁은 칸에서는 옆 여백도 뺀다 (칸이 @container/panel).
 */
export function PanelTest({ turn }: { turn: Turn | undefined }) {
  const t = useT();
  const phase = useTestPhase(turn);
  const detail = useTestDetail(turn?.test);
  const earlier = useEarlierRun(turn);
  if (!turn || !phase) return null;
  const { Icon, tone, label, chip, spin } = PHASE[phase];
  const body = (
    <>
      <Icon aria-hidden className={clsx("size-3.5 shrink-0", tone, spin && "animate-spin")} />
      <span className="@max-[440px]/panel:sr-only">{t(chip)}</span>
      {/* 앞선 실행의 결과 — 그림은 남기고 글은 화면 낭독기로 (칸 머리줄은 좁다). 설명은 단추의 title 에 잇는다. */}
      {earlier && (
        <>
          <History aria-hidden className="size-3.5 shrink-0 text-fg-3" />
          <span className="sr-only">{t("tests.earlier")}</span>
        </>
      )}
    </>
  );
  const shape =
    "inline-flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-xs whitespace-nowrap text-fg-2 @max-[400px]/panel:px-0";
  if (phase === "queued" || !turn.test)
    return (
      <span title={t(label)} className={shape}>
        {body}
      </span>
    );
  const reveal = () => {
    useTestUi.setState((s) => (s.open.includes(turn.id) ? s : { open: [...s.open, turn.id] }));
    // 펼쳐진 뒤의 크기로 보이는 자리까지 굴린다.
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        document.querySelector(`[data-test-of="${CSS.escape(turn.id)}"]`)?.scrollIntoView({ block: "nearest" }),
      ),
    );
  };
  return (
    <button
      type="button"
      title={[
        t("tests.chipTitle", { status: [t(label), detail].filter(Boolean).join(" · ") }),
        earlier ? t("tests.earlierTitle") : "",
      ]
        .filter(Boolean)
        .join("\n")}
      onClick={reveal}
      className={clsx(shape, "transition-colors duration-[120ms] hover:bg-raised hover:text-fg")}
    >
      {body}
    </button>
  );
}
