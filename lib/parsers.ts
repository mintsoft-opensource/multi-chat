/**
 * CLI 별 stdout(JSONL) → 공통 이벤트 변환기.
 *
 * - claude / qwen : Claude Code `stream-json` 형식 (qwen 은 호환 형식)
 * - codex         : `codex exec --json` 이벤트 (thread.started / item.* / turn.*)
 * - gemini        : `gemini -o stream-json` 이벤트 (init / message / tool_use / result)
 *
 * - text          : 형식 없는 일반 출력 (줄 단위로 그대로 본문)
 *
 * JSON 이 아닌 줄은 `raw` 로 넘겨, 형식이 바뀐 버전에서도 출력이 사라지지 않게 한다.
 */
import type { ParserKind } from "./agents";
import { safeSlice } from "./text";
import { t as tr, type MessageKey } from "./i18n";

/** 파서가 붙이는 활동 이름 — 대화 파일에 저장된 이름을 화면 언어로 바꿔 보여 줄 때 쓴다. */
export const ACTIVITY_KEYS: readonly MessageKey[] = [
  "activity.thinking",
  "activity.shell",
  "activity.fileChange",
  "activity.webSearch",
  "activity.reasoning",
];

export type ParsedEvent =
  | { kind: "text"; text: string }
  | { kind: "session"; id: string }
  | { kind: "model"; name: string }
  | { kind: "activity"; label: string; detail?: string }
  | { kind: "warning"; message: string }
  | { kind: "error"; message: string }
  /** 앞서 낸 오류를 CLI 가 스스로 이겨 내고 끝까지 답했다 (재접속 등) — 오류를 경고로 내린다. */
  | { kind: "recovered" }
  | { kind: "final"; text?: string; outputTokens?: number; costUsd?: number }
  | { kind: "raw"; text: string };

interface State {
  /** 현재 메시지에서 델타로 이미 받은 글자 수 — 전체 메시지 이벤트의 중복 출력을 막는다. */
  deltaChars: number;
  hasText: boolean;
  /** 다음 텍스트 앞에 문단 구분을 넣어야 하는지 (도구 사용·새 메시지 뒤). */
  gap: boolean;
  seenItems: Set<string>;
  /** 실패로 확정하지 않은 오류를 냈는지 (`recovered` 를 낼지 정한다). */
  errored: boolean;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
export const stripAnsi = (s: string) => s.replace(ANSI, "");

const clip = (s: string, n = 160) => (s.length > n ? `${safeSlice(s, 0, n - 1)}…` : s);

const POWERSHELL =
  /^"?[^"\s]*?(?:powershell|pwsh)(?:\.exe)?"?(?:\s+-(?:NoProfile|NoLogo|NonInteractive|ExecutionPolicy\s+\S+))*\s+-Command\s+([\s\S]+)$/i;
const POSIX_SHELL = /^"?(?:\S*\/)?(?:bash|zsh|sh)"?\s+-l?c\s+([\s\S]+)$/;

/**
 * 셸 명령을 사람이 읽을 모양으로. Codex 는 실행 명령을 셸 따옴표로 감싸 보낸다 —
 * Windows: `"C:\\WINDOWS\\...\\powershell.exe" -Command 'Get-ChildItem'` (경로의 역슬래시가 두 번씩),
 * macOS·Linux: `/bin/bash -lc 'ls -la'`. 감싼 셸을 벗겨 실제로 돈 명령만 남긴다.
 */
export function prettyCommand(command: string): string {
  const cmd = command.trim();
  const shell = POWERSHELL.exec(cmd) ?? POSIX_SHELL.exec(cmd);
  if (shell) {
    const inner = shell[1].trim();
    if (inner.length >= 2 && inner.startsWith("'") && inner.endsWith("'")) {
      return inner.slice(1, -1).replace(/''/g, "'");
    }
    if (inner.length >= 2 && inner.startsWith('"') && inner.endsWith('"')) {
      return inner.slice(1, -1).replace(/\\(["\\$`])/g, (_m, c: string) => c);
    }
    return inner;
  }
  // 감싼 셸을 못 알아봐도, 따옴표 처리로 두 번 찍힌 역슬래시는 한 번으로.
  return cmd.replace(/\\\\/g, () => "\\");
}

function textEvent(st: State, text: string): ParsedEvent[] {
  if (!text) return [];
  const out = st.gap && st.hasText ? `\n\n${text}` : text;
  st.gap = false;
  st.hasText = true;
  return [{ kind: "text", text: out }];
}

/** 도구 호출을 한 줄 요약으로. */
export function describeToolCall(name: string, input: unknown): ParsedEvent {
  const i = isObj(input) ? input : {};
  const pick =
    str(i.command) ??
    str(i.file_path) ??
    str(i.absolute_path) ??
    str(i.path) ??
    str(i.pattern) ??
    str(i.query) ??
    str(i.url) ??
    str(i.description) ??
    str(i.prompt);
  return { kind: "activity", label: name, detail: pick ? clip(pick.replace(/\s+/g, " ")) : undefined };
}

function claudeLike(o: Json, st: State): ParsedEvent[] {
  const ev: ParsedEvent[] = [];
  // 서브에이전트(Task)의 메시지 — 그 글은 답변이 아니라 내부 보고라 본문에 넣지 않고, 무엇을 하는지만 활동으로 보인다.
  if (typeof o.parent_tool_use_id === "string") {
    const msg = o.type === "assistant" && isObj(o.message) ? o.message : undefined;
    for (const b of Array.isArray(msg?.content) ? (msg.content as unknown[]) : [])
      if (isObj(b) && b.type === "tool_use") ev.push(describeToolCall(str(b.name) ?? "tool", b.input));
    return ev;
  }
  switch (o.type) {
    case "system": {
      if (o.subtype === "init") {
        const sid = str(o.session_id);
        const model = str(o.model);
        if (sid) ev.push({ kind: "session", id: sid });
        if (model) ev.push({ kind: "model", name: model });
      }
      return ev;
    }
    case "stream_event": {
      const e = isObj(o.event) ? o.event : undefined;
      if (!e) return ev;
      if (e.type === "message_start") {
        st.gap = st.hasText;
        st.deltaChars = 0;
      } else if (e.type === "content_block_start") {
        const b = isObj(e.content_block) ? e.content_block : undefined;
        if (b?.type === "thinking") ev.push({ kind: "activity", label: tr("activity.thinking") });
      } else if (e.type === "content_block_delta") {
        const d = isObj(e.delta) ? e.delta : undefined;
        const t = d?.type === "text_delta" ? str(d.text) : undefined;
        if (t) {
          st.deltaChars += t.length;
          ev.push(...textEvent(st, t));
        }
      }
      return ev;
    }
    case "assistant": {
      const msg = isObj(o.message) ? o.message : undefined;
      const content = Array.isArray(msg?.content) ? (msg.content as unknown[]) : [];
      const streamed = st.deltaChars > 0;
      for (const b of content) {
        if (!isObj(b)) continue;
        if (b.type === "text" && !streamed) ev.push(...textEvent(st, str(b.text) ?? ""));
        if (b.type === "tool_use") {
          ev.push(describeToolCall(str(b.name) ?? "tool", b.input));
          st.gap = st.hasText;
        }
      }
      st.deltaChars = 0;
      return ev;
    }
    case "result": {
      const sid = str(o.session_id);
      if (sid) ev.push({ kind: "session", id: sid });
      const isError = o.is_error === true || (str(o.subtype)?.startsWith("error") ?? false);
      const err = isObj(o.error) ? str(o.error.message) : str(o.error);
      const errors = Array.isArray(o.errors) ? o.errors.filter((x): x is string => typeof x === "string") : [];
      if (isError) {
        ev.push({ kind: "error", message: err ?? str(o.result) ?? (errors.join("\n") || tr("parser.unknownError")) });
      }
      const usage = isObj(o.usage) ? o.usage : {};
      ev.push({
        kind: "final",
        text: isError ? undefined : str(o.result),
        outputTokens: num(usage.output_tokens),
        costUsd: num(o.total_cost_usd),
      });
      return ev;
    }
    default:
      return ev;
  }
}

function codex(o: Json, st: State): ParsedEvent[] {
  const ev: ParsedEvent[] = [];
  switch (o.type) {
    case "thread.started": {
      const id = str(o.thread_id);
      if (id) ev.push({ kind: "session", id });
      return ev;
    }
    case "item.started":
    case "item.updated":
    case "item.completed": {
      const item = isObj(o.item) ? o.item : undefined;
      if (!item) return ev;
      const id = str(item.id) ?? "";
      const done = o.type === "item.completed";
      const once = (e: ParsedEvent) => {
        if (id && st.seenItems.has(id)) return;
        if (id) st.seenItems.add(id);
        else if (!done) return; // id 가 없으면 시작·갱신과 짝지을 수 없다 — 끝난 것만 한 번 보인다
        ev.push(e);
        st.gap = st.hasText;
      };
      switch (item.type) {
        case "agent_message":
          if (!done) break;
          ev.push(...textEvent(st, str(item.text) ?? ""));
          st.gap = st.hasText; // 메시지마다 따로 온다 — 이어진 두 메시지가 한 문장으로 붙지 않게
          break;
        case "command_execution":
          once({ kind: "activity", label: tr("activity.shell"), detail: clip(prettyCommand(str(item.command) ?? "")) });
          break;
        case "file_change": {
          if (!done) break;
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const paths = changes.map((c) => (isObj(c) ? str(c.path) : undefined)).filter(Boolean);
          once({ kind: "activity", label: tr("activity.fileChange"), detail: clip(paths.join(", ")) });
          break;
        }
        case "mcp_tool_call":
          once({
            kind: "activity",
            label: "MCP",
            detail: [str(item.server), str(item.tool)].filter(Boolean).join(" · "),
          });
          break;
        case "web_search":
          once({ kind: "activity", label: tr("activity.webSearch"), detail: clip(str(item.query) ?? "") });
          break;
        case "reasoning":
          if (done)
            once({
              kind: "activity",
              label: tr("activity.reasoning"),
              detail: clip(str(item.text) ?? "") || undefined,
            });
          break;
        case "error":
          if (done) ev.push({ kind: "warning", message: str(item.message) ?? tr("parser.warning") });
          break;
      }
      return ev;
    }
    case "turn.completed": {
      const usage = isObj(o.usage) ? o.usage : {};
      // "Reconnecting… 1/5" 같은 오류를 낸 뒤에도 이어서 끝까지 답한다 — 끝났으면 실패가 아니다.
      if (st.errored) ev.push({ kind: "recovered" });
      ev.push({ kind: "final", outputTokens: num(usage.output_tokens) });
      return ev;
    }
    case "turn.failed": {
      const err = isObj(o.error) ? str(o.error.message) : undefined;
      ev.push({ kind: "error", message: err ?? tr("parser.requestFailed") });
      return ev;
    }
    case "error":
      st.errored = true;
      ev.push({ kind: "error", message: str(o.message) ?? tr("parser.error") });
      return ev;
    default:
      return ev;
  }
}

function gemini(o: Json, st: State): ParsedEvent[] {
  const ev: ParsedEvent[] = [];
  switch (o.type) {
    case "init": {
      const sid = str(o.session_id);
      const model = str(o.model);
      if (sid) ev.push({ kind: "session", id: sid });
      if (model) ev.push({ kind: "model", name: model });
      return ev;
    }
    case "message": {
      if (o.role !== "assistant") return ev;
      const content = str(o.content) ?? "";
      if (o.delta === true) {
        st.deltaChars += content.length;
        ev.push(...textEvent(st, content));
      } else if (st.deltaChars === 0) {
        ev.push(...textEvent(st, content));
      }
      return ev;
    }
    case "tool_use":
      ev.push(describeToolCall(str(o.tool_name) ?? "tool", o.parameters));
      st.gap = st.hasText;
      st.deltaChars = 0;
      return ev;
    case "error": {
      const message = str(o.message) ?? tr("parser.error");
      if (o.severity !== "warning") st.errored = true;
      ev.push(o.severity === "warning" ? { kind: "warning", message } : { kind: "error", message });
      return ev;
    }
    case "result": {
      if (o.status === "error") {
        const err = isObj(o.error) ? str(o.error.message) : undefined;
        ev.push({ kind: "error", message: err ?? tr("parser.requestFailed") });
      } else if (o.status === "success" && st.errored) ev.push({ kind: "recovered" });
      const stats = isObj(o.stats) ? o.stats : {};
      ev.push({ kind: "final", outputTokens: num(stats.output_tokens) });
      return ev;
    }
    default:
      return ev;
  }
}

export function createParser(kind: ParserKind): (line: string) => ParsedEvent[] {
  if (kind === "text") return (line: string) => [{ kind: "text", text: `${stripAnsi(line)}\n` }];
  const st: State = { deltaChars: 0, hasText: false, gap: false, seenItems: new Set(), errored: false };
  const handler = kind === "codex" ? codex : kind === "gemini" ? gemini : claudeLike;
  // 같은 오류를 두 번 알리는 CLI 가 있다 (Codex: error 다음 turn.failed 에 같은 글). 마지막으로 낸 오류 글 전체와
  // 같으면 — 그 사이에 본문 등 다른 이벤트가 있었어도 — 다시 내지 않는다. 앞 오류의 마지막 줄과 같을 뿐인 다른 오류는
  // 그대로 낸다.
  let lastError: string | undefined;
  const once = (events: ParsedEvent[]) =>
    events.filter((e) => {
      if (e.kind !== "error") return true;
      if (e.message === lastError) return false;
      lastError = e.message;
      return true;
    });
  return (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return [];
    if (!trimmed.startsWith("{")) return [{ kind: "raw", text: stripAnsi(line) }];
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return [{ kind: "raw", text: stripAnsi(line) }];
    }
    return isObj(obj) ? once(handler(obj, st)) : [];
  };
}
