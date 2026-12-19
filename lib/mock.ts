/**
 * 브라우저 데모 모드: 각 CLI 의 **실제 출력 형식**으로 가짜 줄을 흘려 파서·UI 를 그대로 태운다.
 * Tauri 앱 안에서는 쓰이지 않는다.
 */
import { PRESETS } from "./agents";
import type { Probe } from "./bridge";
import { t } from "./i18n";
import type { AgentStatus, ProcessRequest, RunEvent, SecretStatus } from "./tools";

const timers = new Map<string, { handles: number[]; emit: (e: RunEvent) => void }>();
const DEMO_INSTALLED = new Set(["claude", "codex", "qwen", "cursor", "opencode"]);
const installedNow = new Set<string>();

export async function mockDetect(probes: Probe[]): Promise<AgentStatus[]> {
  return probes.map((p) => {
    const ok = DEMO_INSTALLED.has(p.id) || installedNow.has(p.id) || !PRESETS.some((x) => x.id === p.id);
    return {
      id: p.id,
      installed: ok,
      path: ok ? `(demo)/${p.program}` : null,
      version: ok ? "1.0.0-demo" : null,
      error: ok ? null : t("mock.notFound", { program: p.program }),
    };
  });
}

function answer(program: string, prompt: string): string {
  const q = prompt.split("\n").filter(Boolean).at(-1)?.slice(0, 80) ?? "";
  return [
    t("mock.answer", { program }),
    "",
    `> ${q}`,
    "",
    t("mock.point1"),
    t("mock.point2"),
    "",
    "```ts",
    `const agent = "${program}";`,
    "```",
  ].join("\n");
}

function script(req: ProcessRequest): string[] {
  const prompt = req.stdin ?? req.args.at(-1) ?? "";
  const sid = `demo-${req.program}-${Math.random().toString(36).slice(2, 8)}`;
  const text = answer(req.program, prompt);
  const chunks = text.match(/[\s\S]{1,24}/g) ?? [];
  const j = (o: unknown) => JSON.stringify(o);
  switch (req.program) {
    case "codex":
      return [
        j({ type: "thread.started", thread_id: sid }),
        j({ type: "item.started", item: { id: "i1", type: "command_execution", command: "rg --files | head" } }),
        j({ type: "item.completed", item: { id: "i2", type: "agent_message", text } }),
        j({ type: "turn.completed", usage: { output_tokens: 120 } }),
      ];
    case "gemini":
      return [
        j({ type: "init", session_id: sid, model: "demo" }),
        ...chunks.map((c) => j({ type: "message", role: "assistant", content: c, delta: true })),
        j({ type: "result", status: "success", stats: { output_tokens: 98 } }),
      ];
    case "claude":
    case "qwen":
    case "cursor-agent":
    case "amp":
      return [
        j({ type: "system", subtype: "init", session_id: sid, model: "demo" }),
        j({
          type: "assistant",
          message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "README.md" } }] },
        }),
        j({ type: "stream_event", event: { type: "message_start" } }),
        ...chunks.map((c) =>
          j({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: c } } }),
        ),
        j({
          type: "result",
          subtype: "success",
          is_error: false,
          result: text,
          session_id: sid,
          total_cost_usd: 0.0123,
          usage: { output_tokens: 87 },
        }),
      ];
    default:
      return text.split("\n");
  }
}

function play(runId: string, command: string, lines: string[], speed: number, emit: (e: RunEvent) => void, code = 0) {
  const handles: number[] = [];
  timers.set(runId, { handles, emit });
  emit({ event: "started", data: { pid: null, command } });
  lines.forEach((line, i) => {
    handles.push(window.setTimeout(() => emit({ event: "stdout", data: { line } }), 300 + i * speed));
  });
  handles.push(
    window.setTimeout(
      () => {
        timers.delete(runId);
        emit({ event: "exit", data: { code, cancelled: false } });
      },
      400 + lines.length * speed,
    ),
  );
}

export async function mockRun(req: ProcessRequest, emit: (e: RunEvent) => void): Promise<void> {
  const speed = 40 + ((req.program.length * 37) % 180);
  play(req.runId, `${req.program} ${req.args.join(" ")}`, script(req), speed, emit);
}

export async function mockInstall(req: { runId: string; command: string }, emit: (e: RunEvent) => void): Promise<void> {
  const id = PRESETS.find((p) => p.install && Object.values(p.install).includes(req.command))?.id;
  const lines = [t("mock.installing"), `> ${req.command}`, "added 1 package in 2s", t("mock.done")];
  play(req.runId, req.command, lines, 350, (e) => {
    if (e.event === "exit" && id) installedNow.add(id);
    emit(e);
  });
}

export async function mockCancel(runId: string): Promise<boolean> {
  const t = timers.get(runId);
  if (!t) return false;
  t.handles.forEach((h) => window.clearTimeout(h));
  timers.delete(runId);
  t.emit({ event: "exit", data: { code: null, cancelled: true } });
  return true;
}

/** 데모 모드의 비밀 값은 메모리에만 (새로고침하면 사라짐). */
const demoSecrets = new Map<string, string>();

export async function mockSecretStatus(queries: { name: string; reveal: boolean }[]): Promise<SecretStatus[]> {
  return queries.map(({ name, reveal }) => {
    const v = demoSecrets.get(name);
    return {
      name,
      stored: !!v,
      preview: v ? (reveal ? v : v.length < 12 ? "••••" : `••••${v.slice(-4)}`) : null,
      system: false,
    };
  });
}

export async function mockSetSecret(name: string, value: string) {
  if (!value.trim()) throw new Error(t("mock.emptySecret"));
  demoSecrets.set(name, value.trim());
}

export async function mockDeleteSecret(name: string) {
  demoSecrets.delete(name);
}
