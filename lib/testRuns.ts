/**
 * 에이전트별 테스트 비교의 실행부 — 스토어의 runTests·stopTests 가 쓴다.
 * 한 질문(라운드)에서 에이전트 작업 폴더(사본)로 실행한 답마다, 그 사본에서 프로젝트의 테스트 명령을 차례로 돌린다
 * (동시에 돌리지 않는다). 거절 조건 확인, 턴 읽기·고치기, 저장은 스토어가 훅으로 넘긴다. 이 모듈은 실행 순서·중지와
 * 도는 테스트 목록만 맡는다. 그 목록은 스토어의 사본 작업 기다리기(workspaceIdle)·메모리 사본 비우기(persistChat)·
 * 대화 지우기·모두 중지가 함께 본다.
 */
import { cancelRun, workspaceLink, workspaceSettle, workspaceTest } from "./bridge";
import { TEST_OUTPUT_KEEP } from "./chats";
import { t as tr } from "./i18n";
import { stripAnsi } from "./parsers";
import type { Turn, TurnTest } from "./store";
import { newId, safeSlice } from "./text";
import { APP_NOTICE, untag, type RunEvent } from "./tools";

/** 테스트 출력 한 줄의 최대 길이 (글자) — 진행 막대 같은 아주 긴 줄이 저장 파일을 키우지 않게. */
export const TEST_LINE_MAX = 2000;

/** 도는 테스트 하나 (한 질문). */
interface TestJob {
  chatId: string;
  /**
   * 아직 테스트가 끝나지 않은 에이전트 → 그 사본의 테스트가 끝나면 풀리는 기다림. 그 에이전트의 다음 질문은 이것만
   * 기다린다 (testWaits) — 테스트가 끝난 사본, 테스트하지 않는 사본은 기다리지 않는다.
   */
  pending: Map<string, { done: Promise<void>; release: () => void }>;
  /** 지금 돌고 있는 테스트의 실행 id (cancelRun 으로 끝낸다). */
  runId: string | null;
  stopped: boolean;
  /** 이 질문의 테스트가 다 끝남. */
  done: Promise<void>;
  /** 지금 테스트의 종료를 기다리지 않고 '중지됨'으로 끝낸다 — 백엔드가 그 실행을 모를 때 (종료 알림을 잃음). */
  abandon?: () => void;
}

/** 라운드 id → 도는 테스트. */
const jobs = new Map<string, TestJob>();

/**
 * 테스트가 남긴 것을 기록하지 못한(workspaceSettle 실패) 에이전트 작업 폴더 — 그 파일들은 다음 턴의 변경에 섞인다. 그 사본의
 * 다음 준비가 '기록하지 못한 변경'을 알릴 때 앞 턴이 아니라 테스트가 남긴 파일이라고 알리게 한다 (takeTestLeftovers).
 */
const unsettled = new Set<string>();

/** 그 사본에 테스트가 남긴, 기록하지 못한 파일이 있었는가 — 물으면 잊는다 (다음 턴의 기록에 들어가니 한 번만 알린다). */
export const takeTestLeftovers = (root: string) => unsettled.delete(root);

/**
 * 그 에이전트 작업 폴더의 지금 커밋 — 앱이 마지막으로 안 것: 턴의 기록(workspace.head)과 테스트 뒤의 정리(test.head) 가운데
 * 나중 것. 한 사본에서 턴과 테스트는 겹쳐 돌지 않으므로(테스트는 앞 턴의 기록을, 다음 턴은 그 사본의 테스트를 기다린다) 끝난
 * 시각으로 가른다. 테스트 결과가 지금 상태의 것인지(head 가 같은지) 볼 때와 테스트할 사본의 head 를 정할 때 쓴다.
 */
export function copyHead(turns: readonly Turn[], root: string): string | undefined {
  let head: string | undefined;
  let at = -Infinity;
  const seen = (when: number, h: string) => {
    if (when >= at) [at, head] = [when, h];
  };
  for (const t of turns) {
    if (t.workspace?.root !== root) continue;
    if (t.workspace.head) seen(t.endedAt ?? t.startedAt, t.workspace.head);
    const test = t.test;
    if (test?.head && test.status !== "running") seen(test.endedAt ?? test.startedAt, test.head);
  }
  return head;
}

/** 그 질문의 테스트가 도는지. */
export const testRunning = (roundId: string) => jobs.has(roundId);

/** 그 대화에서 테스트가 도는지. */
export const chatTesting = (chatId: string) => [...jobs.values()].some((j) => j.chatId === chatId);

/**
 * 그 대화들에서 도는 테스트가 끝날 때까지 기다릴 것들. agentId 를 주면 그 에이전트 사본의 테스트만 — 이미 끝났거나
 * 테스트하지 않는 사본이면 기다리지 않는다 (다른 에이전트의 사본은 그 테스트와 무관하다).
 */
export function testWaits(chatIds: string[], agentId?: string): Promise<unknown>[] {
  const mine = [...jobs.values()].filter((j) => chatIds.includes(j.chatId));
  if (agentId === undefined) return mine.map((j) => j.done);
  return mine.flatMap((j) => {
    const p = j.pending.get(agentId);
    return p ? [p.done] : [];
  });
}

/**
 * 테스트를 멈춘다 — 돌고 있으면 프로세스를 끝내고, 아직 띄우기 전이면 띄우지 않는다 (남은 에이전트도).
 * 백엔드가 그 실행을 모르면 종료 알림이 오지 않으므로 기다리지 않고 끝낸다 — 기다리면 그 대화의 사본 작업(다음 질문의
 * 준비 등)이 영영 막힌다. 아직 등록되기 전이었으면 뒤늦게 뜬 프로세스는 시작 알림 때 다시 끝낸다.
 */
function stopJob(job: TestJob) {
  job.stopped = true;
  const runId = job.runId;
  if (!runId) return;
  const lost = () => {
    if (job.runId === runId) job.abandon?.();
  };
  void cancelRun(runId).then((ok) => {
    if (!ok) lost();
  }, lost);
}

export function stopTestRound(roundId: string) {
  const job = jobs.get(roundId);
  if (job) stopJob(job);
}

/** 그 대화들의 테스트를 멈춘다 (대화를 지울 때). */
export function stopChatTests(chatIds: string[]) {
  for (const job of jobs.values()) if (chatIds.includes(job.chatId)) stopJob(job);
}

/** 모든 테스트를 멈춘다 (업데이트로 앱을 다시 띄우기 전). */
export function stopAllTests() {
  for (const job of jobs.values()) stopJob(job);
}

/** 테스트할 사본 — 스토어가 그 순간의 상태에서 읽어 준다. */
export interface TestTarget {
  /** 결과를 담을 턴 (그 에이전트의 그 질문 턴). */
  turnId: string;
  /** 원래 작업 폴더 (설치 폴더를 연결해 올 곳). */
  source: string;
  /** 그 에이전트의 사본 루트. */
  root: string;
  /** 사본의 지금 커밋 — 같은 사본에서 마지막으로 확인한 head (copyHead). */
  head?: string;
}

export interface TestHooks {
  /** 그 에이전트의 테스트할 사본. 대화가 없어졌으면 "gone" (남은 테스트를 그만둔다), 사본이 없으면 null (건너뛴다). */
  target: (agentId: string) => TestTarget | "gone" | null;
  /** 그 턴의 테스트 기록을 바꾼다. fn 은 지금 기록(없으면 undefined)을 받아 새 기록을 돌려준다. */
  update: (agentId: string, turnId: string, fn: (prev: TurnTest | undefined) => TurnTest | undefined) => void;
  /** 대화 파일에 저장한다. */
  save: () => void;
}

export interface TestRound {
  roundId: string;
  chatId: string;
  /** 테스트할 에이전트 (이 순서로 하나씩). */
  targets: string[];
  command: string;
  /** 테스트 전에 사본에 연결할 설치 폴더 (비면 연결하지 않는다). */
  linkDirs: string[];
  /** 먼저 끝나기를 기다릴 사본 작업 (앞 턴의 바뀐 내용 확인·다시 맞추기·적용·다른 테스트). */
  idle: Promise<unknown>;
  hooks: TestHooks;
}

/**
 * 그 질문의 테스트를 돌린다. 부르는 즉시(첫 기다림 전에) 도는 테스트 목록에 오른다 — 부르는 쪽은 그 전에 idle 을
 * 모아야 자기를 기다리지 않는다. idle 을 기다린 뒤 targets 순서대로 한 사본씩 (testOne). 중지하면 지금 테스트를
 * '중지됨'으로 끝내고 남은 에이전트는 돌리지 않는다. 다 끝나면 목록에서 빠진다.
 */
export async function runTestRound(round: TestRound): Promise<void> {
  const { roundId, chatId, targets, idle } = round;
  let finish!: () => void;
  const job: TestJob = {
    chatId,
    pending: new Map(),
    runId: null,
    stopped: false,
    done: new Promise<void>((r) => (finish = r)),
  };
  for (const agentId of targets) {
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    job.pending.set(agentId, { done, release });
  }
  const release = (agentId: string) => {
    job.pending.get(agentId)?.release();
    job.pending.delete(agentId);
  };
  jobs.set(roundId, job);
  try {
    await idle;
    for (const agentId of targets) {
      if (job.stopped) break;
      const status = await testOne(job, agentId, round);
      release(agentId); // 이제 그 사본을 쓰지 않는다 — 그 에이전트의 다음 질문이 준비해도 된다
      if (status === "cancelled") break;
    }
  } finally {
    jobs.delete(roundId);
    for (const agentId of [...job.pending.keys()]) release(agentId);
    finish();
  }
}

/**
 * 한 에이전트의 사본에서 테스트한다: 기록을 running 으로 두고, 설치 폴더를 원래 폴더의 것으로 연결하고(못 한 것·건너뛴 항목은
 * 출력에 알리고 계속), 테스트 명령을 돌린다. 출력은 ANSI 색을 떼고 한 줄 TEST_LINE_MAX 자, 끝 TEST_OUTPUT_KEEP 줄만 둔다.
 * 시작한 테스트가 끝나면(중지 포함) 사본에 남은 것을 어느 턴에도 속하지 않는 커밋으로 남기고(workspaceSettle) 그 커밋을 기록의
 * head 로 둔다 — 테스트가 만든 파일이 다음 턴의 변경에 섞이지 않게. 그다음 passed(0)·failed·cancelled·error(시작하지 못함) 로
 * 닫고 저장한다. 사본이 없으면 null, 중지했으면 "cancelled".
 */
async function testOne(job: TestJob, agentId: string, round: TestRound): Promise<TurnTest["status"] | null> {
  const { command, linkDirs, hooks } = round;
  const target = hooks.target(agentId);
  if (target === "gone") return "cancelled";
  if (!target) return null;
  const { turnId, source, root, head } = target;
  const put = (fn: (x: TurnTest) => TurnTest) => hooks.update(agentId, turnId, (x) => (x ? fn(x) : x));
  // 닫은 뒤(종료를 기다리지 않고 끝냈을 때)에 뒤늦게 온 출력은 닫힌 기록에 붙이지 않는다.
  const note = (line: string) =>
    put((x) =>
      x.status !== "running"
        ? x
        : { ...x, output: [...x.output, safeSlice(line, 0, TEST_LINE_MAX)].slice(-TEST_OUTPUT_KEEP) },
    );
  const close = (status: TurnTest["status"], exitCode?: number | null, endedAt = Date.now()) => {
    put((x) => ({ ...x, status, ...(exitCode !== undefined ? { exitCode } : {}), endedAt }));
    hooks.save();
    return status;
  };
  hooks.update(agentId, turnId, () => ({
    command,
    status: "running",
    output: [],
    startedAt: Date.now(),
    ...(head ? { head } : {}),
  }));
  hooks.save();
  if (linkDirs.length)
    try {
      // 올바르지 않은 항목은 백엔드가 건너뛰고 나머지를 잇는다 — 건너뛴 까닭을 한 줄씩 알린다.
      const { skipped } = await workspaceLink(source, root, linkDirs);
      for (const why of skipped ?? []) note(`${APP_NOTICE}${tr("store.testLinkFailed", { error: why })}`);
    } catch (err) {
      note(`${APP_NOTICE}${tr("store.testLinkFailed", { error: untag(String(err)) })}`);
    }
  if (job.stopped) return close("cancelled");

  const runId = newId();
  let exited!: (r: { code: number | null; cancelled: boolean }) => void;
  const exit = new Promise<{ code: number | null; cancelled: boolean }>((r) => (exited = r));
  const onEvent = (e: RunEvent) => {
    switch (e.event) {
      case "started":
        // 프로세스 등록 직전에 눌린 중지는 백엔드가 몰랐을 수 있으니 여기서 한 번 더 보낸다.
        if (job.stopped) void cancelRun(runId);
        break;
      case "stdout":
      case "stderr":
        note(stripAnsi(e.data.line));
        break;
      case "exit":
        exited(e.data);
        break;
    }
  };
  job.runId = runId;
  job.abandon = () => exited({ code: null, cancelled: true });
  try {
    await workspaceTest({ runId, source, root, command }, onEvent);
  } catch (err) {
    job.runId = null;
    job.abandon = undefined;
    note(`${APP_NOTICE}${tr("store.testStartFailed", { error: untag(String(err)) })}`);
    return close("error");
  }
  const r = await exit;
  // 걸린 시간은 테스트 프로세스의 것 — 끝난 시각을 정리 전에 찍는다.
  const endedAt = Date.now();
  job.runId = null;
  job.abandon = undefined;
  // 테스트가 남긴 것을 앱의 커밋으로 남긴다 (그 사본의 다음 질문은 이 테스트가 끝나기를 — 이 정리까지 — 기다린다).
  try {
    const settled = await workspaceSettle(root);
    unsettled.delete(root);
    if (settled) put((x) => ({ ...x, head: settled }));
  } catch (err) {
    unsettled.add(root);
    note(`${APP_NOTICE}${tr("store.testSettleFailed", { error: untag(String(err)) })}`);
  }
  return close(r.cancelled ? "cancelled" : r.code === 0 ? "passed" : "failed", r.code, endedAt);
}
