/**
 * 대화 하나를 마크다운 문서로 바꾼다 (내보내기). 화면·저장소와 무관한 순수 함수.
 *
 * 문서 순서: 제목 · 날짜 · 프로젝트 폴더 → 질문(모두에게 보낸 것)마다 에이전트별 답변 →
 * 그 질문 뒤에 한 에이전트에게만 이어서 물은 것. 시간 순서를 그대로 따른다.
 */
import { appliedPaths, type ChatSession } from "./chats";
import { formatNumber, t as tr, tn } from "./i18n";
import type { Round, Turn } from "./store";
import { safeSlice } from "./text";
import type { Attachment } from "./tools";

export interface ExportInput {
  title: string;
  createdAt: number;
  /** 마지막으로 질문한 시각. */
  updatedAt: number;
  project: { name: string; dirs: string[] } | null;
  session: Pick<ChatSession, "conversations" | "rounds">;
  agentName: (agentId: string) => string;
  /** 시각 표기 — 테스트에서 고정하려고 바꿀 수 있다. 기본은 이 PC 시간대의 `YYYY-MM-DD HH:mm`. */
  formatTime?: (ms: number) => string;
}

const pad = (n: number) => String(n).padStart(2, "0");

export function localTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const seconds = (ms: number) => tr("export.seconds", { s: (Math.max(0, ms) / 1000).toFixed(1) });
const quote = (text: string) =>
  text
    .trim()
    .split(/\r?\n/)
    .map((l) => (l ? `> ${l}` : ">"))
    .join("\n");
/** 경로에 백틱이 들어 있어도 깨지지 않게 감싼다. */
const code = (text: string) => (text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

interface RoundItem {
  kind: "round";
  at: number;
  prompt: string;
  best?: string;
  /** 서로 검토 라운드인지. */
  review?: boolean;
  attachments?: Attachment[];
  /** 답한 에이전트 순서. */
  agentIds: string[];
  answers: Map<string, Turn>;
  /** 이 질문 뒤(다음 질문 전)에 한 에이전트에게만 이어서 물은 것. */
  followUps: Turn[];
}

/** 답변 한 개의 머리말 아래 한 줄: 모델 · 걸린 시간 · 토큰 · 비용 (아는 것만). */
function metaLine(t: Turn): string {
  const parts: string[] = [];
  if (t.model) parts.push(tr("export.model", { model: t.model }));
  if (t.endedAt != null) parts.push(seconds(t.endedAt - t.startedAt));
  if (t.outputTokens != null) parts.push(tr("export.tokens", { n: formatNumber(t.outputTokens) }));
  if (t.costUsd != null && t.costUsd > 0) parts.push(`$${t.costUsd.toFixed(4)}`);
  return parts.length ? `_${parts.join(" · ")}_` : "";
}

/** 답변 본문과 끝난 상태 (오류·중지·아직 받는 중). */
function answerBody(t: Turn): string {
  const out: string[] = [];
  const text = t.text.trim();
  if (text) out.push(text);
  if (t.status === "error")
    out.push(quote(tr("export.error", { error: t.error?.trim() || tr("parser.unknownError") })));
  else if (t.status === "cancelled") out.push(tr("export.cancelled"));
  else if (t.status === "running") out.push(tr("export.stillRunning"));
  else if (!text) out.push(tr("export.noAnswer"));
  return out.join("\n\n");
}

/** 바뀐 파일 목록에 적는 최대 수 — 나머지는 "외 n개". */
const CHANGED_MAX = 10;

/** 작업 폴더 분리로 실행한 턴에서 바뀐 파일 한 줄 (없으면 빈 글). */
function changedLine(t: Turn): string {
  const files = t.workspace?.files;
  if (!files?.length) return "";
  const shown = files.slice(0, CHANGED_MAX).map((f) => code(f.path));
  if (files.length > CHANGED_MAX) shown.push(tr("common.more", { n: files.length - CHANGED_MAX }));
  const n = appliedPaths(t.workspace!).length;
  const applied = !n ? "" : n >= files.length ? tr("export.applied") : tr("export.appliedSome", { n, total: files.length });
  return `_${tn("export.changed", files.length, { files: shown.join(", ") })}${applied}_`;
}

function answerBlock(heading: string, t: Turn): string {
  return [heading, metaLine(t), answerBody(t), changedLine(t)].filter(Boolean).join("\n\n");
}

/** 질문에 함께 보낸 첨부 이름 한 줄 (없으면 빈 글). */
const attachmentsLine = (list: Attachment[] | undefined) =>
  list?.length ? tr("export.attachments", { names: list.map((a) => code(a.name)).join(", ") }) : "";

/** 긴 프롬프트를 앱이 만든 턴("합쳐 정리하기")은 표시말만 적는다. */
const questionOf = (t: Turn) => (t.label ? `${t.label}\n${tr("export.synthNote")}` : t.prompt);

export function chatToMarkdown(input: ExportInput): string {
  const { session, agentName } = input;
  const time = input.formatTime ?? localTime;
  const known = new Map<string, Round>(session.rounds.map((r) => [r.id, r]));

  // 턴을 질문(라운드)별로 모은다. 라운드 목록에서 밀려난 오래된 질문은 턴에 남은 정보로 되살린다.
  const rounds = new Map<string, RoundItem>();
  const solo: Turn[] = [];
  for (const [agentId, conv] of Object.entries(session.conversations)) {
    for (const t of conv.turns) {
      if (!t.roundId) {
        solo.push(t);
        continue;
      }
      let item = rounds.get(t.roundId);
      if (!item) {
        const r = known.get(t.roundId);
        item = {
          kind: "round",
          at: r?.startedAt ?? t.startedAt,
          // 라운드 기록이 밀려났으면 턴에서 되살린다 — 앱이 만든 긴 프롬프트(서로 검토)는 표시말로.
          prompt: r?.prompt ?? t.label ?? t.prompt,
          best: r?.best,
          review: r?.kind === "review",
          attachments: r?.attachments ?? t.attachments,
          agentIds: [],
          answers: new Map(),
          followUps: [],
        };
        rounds.set(t.roundId, item);
      }
      if (!known.has(t.roundId)) item.at = Math.min(item.at, t.startedAt);
      // 같은 질문을 다시 시도했으면 마지막 시도가 그 에이전트의 답이다.
      item.answers.set(agentId, t);
    }
  }
  for (const [id, item] of rounds) {
    const order = known.get(id)?.agentIds ?? [];
    const rest = [...item.answers.keys()].filter((a) => !order.includes(a));
    item.agentIds = [...order.filter((a) => item.answers.has(a)), ...rest];
  }

  const ordered = [...rounds.values()].sort((a, b) => a.at - b.at);
  solo.sort((a, b) => a.startedAt - b.startedAt);
  // 한 에이전트에게만 물은 것은 바로 앞 질문 아래에 둔다. 첫 질문보다 앞선 것은 따로 모은다.
  const before: Turn[] = [];
  for (const t of solo) {
    const host = ordered.findLast((r) => r.at <= t.startedAt);
    (host ? host.followUps : before).push(t);
  }

  const agents = [
    ...new Set(Object.keys(session.conversations).filter((id) => session.conversations[id].turns.length)),
  ];
  const head: string[] = [`# ${oneLine(input.title) || tr("export.untitled")}`, ""];
  head.push(tr("export.created", { time: time(input.createdAt) }));
  head.push(tr("export.lastAsked", { time: time(input.updatedAt) }));
  if (input.project) {
    head.push(tr("export.project", { name: input.project.name }));
    if (input.project.dirs[0]) head.push(tr("export.workDir", { dir: code(input.project.dirs[0]) }));
    if (input.project.dirs.length > 1)
      head.push(tr("export.extraDirs", { dirs: input.project.dirs.slice(1).map(code).join(", ") }));
  }
  if (agents.length) head.push(tr("export.agents", { names: agents.map(agentName).join(", ") }));

  const followBlock = (t: Turn, level: string) =>
    [
      `${level} ${tr("export.followUp", { name: agentName(t.agentId) })}`,
      quote(questionOf(t)),
      [metaLine(t), answerBody(t), changedLine(t)].filter(Boolean).join("\n\n"),
    ].join("\n\n");

  const sections: string[] = [];
  if (before.length)
    sections.push([tr("export.soloSection"), ...before.map((t) => followBlock(t, "###"))].join("\n\n"));
  ordered.forEach((r, i) => {
    const parts = [tr("export.question", { n: i + 1 }), quote(r.prompt)];
    if (r.review) parts.push(tr("export.reviewNote"));
    const attached = attachmentsLine(r.attachments);
    if (attached) parts.push(attached);
    for (const id of r.agentIds) {
      const t = r.answers.get(id)!;
      parts.push(answerBlock(`### ${agentName(id)}${r.best === id ? tr("export.best") : ""}`, t));
    }
    for (const t of r.followUps) parts.push(followBlock(t, "###"));
    sections.push(parts.join("\n\n"));
  });
  if (!sections.length) sections.push(tr("export.empty"));

  return `${head.join("\n")}\n\n---\n\n${sections.join("\n\n---\n\n")}\n`;
}

/** 저장 창에 넣어 줄 파일 이름 — 제목에서 파일 이름에 못 쓰는 글자를 빼고 날짜를 붙인다. */
export function exportFileName(title: string, at: number): string {
  const d = new Date(at);
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const safe = safeSlice(oneLine(title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")), 0, 60).replace(/[. ]+$/, "");
  return `${safe || tr("export.fileName")}-${date}.md`;
}
