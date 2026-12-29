/**
 * 브라우저 데모 모드: 각 CLI 의 **실제 출력 형식**으로 가짜 줄을 흘려 파서·UI 를 그대로 태운다.
 * Tauri 앱 안에서는 쓰이지 않는다.
 */
import { PRESETS } from "./agents";
import type { Probe } from "./bridge";
import { t } from "./i18n";
import type {
  AgentStatus,
  Attachment,
  AuthProbeResult,
  ProcessRequest,
  RunEvent,
  SecretStatus,
  TestRequest,
  WorkspaceCapture,
  WorkspaceCompare,
  WorkspaceDiff,
  WorkspaceInfo,
  WorkspaceLinks,
  WorkspaceSide,
  WorkspaceSync,
} from "./tools";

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

// ── 작업 폴더 분리 (데모): 실제 git 없이 바뀐 파일·차이를 흉내 낸다 ─────────────
/** 대화 id → worktree 를 만든 에이전트들 (맞추기·지우기의 개수를 돌려주려고). */
const demoTrees = new Map<string, Set<string>>();
let demoCommit = 0;
const nextCommit = () => `demo${(++demoCommit).toString(16).padStart(7, "0")}`;

export async function mockWorkspacePrepare(source: string, chatId: string, agentId: string): Promise<WorkspaceInfo> {
  const agents = demoTrees.get(chatId) ?? new Set<string>();
  agents.add(agentId);
  demoTrees.set(chatId, agents);
  // 데모 실행(mockRun)은 폴더를 쓰지 않으므로 원래 폴더를 그대로 cwd 로 둔다.
  return { root: `${source}\\.multi-chat\\${chatId.slice(0, 8)}\\${agentId}`, dir: source, head: nextCommit() };
}

const isCodex = (root: string) => /[\\/]codex$/.test(root);

export async function mockWorkspaceCapture(root: string, _base: string): Promise<WorkspaceCapture> {
  // 견주기를 데모에서도 볼 수 있게: app.ts 는 모두 같고, README 는 에이전트마다 다르고, 로고는 Codex 만 만들지 않는다.
  return {
    head: nextCommit(),
    // 한 에이전트(Codex)만 큰 새 파일을 만든 것으로 친다 — 적용에서 빠진 파일 안내를 데모에서도 볼 수 있게.
    ...(isCodex(root) ? { skipped: ["data/embeddings.bin", "build/app-debug.apk"] } : {}),
    files: [
      // 줄 수는 mockWorkspaceDiff 의 차이와 맞춘다.
      { path: "src/app.ts", status: "M", added: 6, removed: 1, blob: "app" },
      { path: "src/feature/new-file.ts", status: "A", added: 3, removed: 0, blob: `feature:${root}` },
      { path: "README.md", status: "M", added: 2, removed: 1, blob: `readme:${root}` },
      ...(isCodex(root)
        ? []
        : [{ path: "docs/logo.png", status: "A" as const, added: null, removed: null, blob: "logo" }]),
    ],
  };
}

export async function mockWorkspaceCompare(
  left: WorkspaceSide,
  right: WorkspaceSide,
  path: string,
): Promise<WorkspaceCompare> {
  const name = (side: WorkspaceSide) => side.root.split(/[\\/]/).pop();
  const text = [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,3 +1,3 @@",
    " # Demo",
    `-Line by ${name(left)}`,
    `+Line by ${name(right)}`,
    " Another line",
  ].join("\n");
  return { text, truncated: false, sameBase: true };
}

export async function mockWorkspaceDiff(root: string, base: string, head: string): Promise<WorkspaceDiff> {
  const text = [
    `diff --git a/src/app.ts b/src/app.ts`,
    `index ${base.slice(0, 7)}..${head.slice(0, 7)} 100644`,
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,4 +1,9 @@",
    ' import { run } from "./run";',
    "-const retries = 1;",
    "+const retries = 3;",
    "+",
    "+/** demo: added by the agent */",
    "+export function withRetry<T>(fn: () => Promise<T>): Promise<T> {",
    "+  return fn().catch(() => fn());",
    "+}",
    " ",
    " export default run;",
    "diff --git a/src/feature/new-file.ts b/src/feature/new-file.ts",
    "new file mode 100644",
    `index 0000000..${head.slice(0, 7)}`,
    "--- /dev/null",
    "+++ b/src/feature/new-file.ts",
    "@@ -0,0 +1,3 @@",
    '+export const feature = "demo";',
    "+",
    "+export default feature;",
    "diff --git a/README.md b/README.md",
    `index ${base.slice(0, 7)}..${head.slice(0, 7)} 100644`,
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1,2 +1,3 @@",
    " # Demo",
    "-Old line",
    "+New line",
    "+Another line",
    ...(isCodex(root)
      ? []
      : [
          "diff --git a/docs/logo.png b/docs/logo.png",
          "new file mode 100644",
          "Binary files /dev/null and b/docs/logo.png differ",
        ]),
  ].join("\n");
  return { text, truncated: false };
}

/** 데모의 연결: 넘긴 설치 폴더를 모두 연결한 것으로 친다 (실제 폴더를 만들지 않는다). */
export async function mockWorkspaceLink(_source: string, _root: string, linkDirs: string[]): Promise<WorkspaceLinks> {
  return { linked: [...linkDirs] };
}

/** 데모의 테스트는 폴더에 아무것도 남기지 않는다 — 정리할 것이 없다. */
export async function mockWorkspaceSettle(_root: string): Promise<string | null> {
  return null;
}

/**
 * 데모의 테스트 실행: 테스트 도구 같은 출력 몇 줄을 흘린 뒤 끝난다. Codex 사본만 실패(종료 코드 1)로 끝나 통과·실패를
 * 화면에서 함께 볼 수 있다. 실행 id 로 mockCancel 하면 중지된다.
 */
export async function mockWorkspaceTest(req: TestRequest, emit: (e: RunEvent) => void): Promise<void> {
  const fails = /[\\/]codex$/.test(req.root);
  const lines = fails
    ? [
        `> ${req.command}`,
        " ✓ src/app.test.ts (3 tests)",
        " × src/feature/new-file.test.ts (2 tests | 1 failed)",
        "   → expected 'demo' to be 'feature'",
        " Test Files  1 failed | 1 passed (2)",
        "      Tests  1 failed | 4 passed (5)",
      ]
    : [
        `> ${req.command}`,
        " ✓ src/app.test.ts (3 tests)",
        " ✓ src/feature/new-file.test.ts (2 tests)",
        " Test Files  2 passed (2)",
        "      Tests  5 passed (5)",
      ];
  play(req.runId, req.command, lines, 260, emit, fails ? 1 : 0);
}

/**
 * 데모의 로그인 상태 확인 — 각 CLI 가 실제로 내는 모양으로 답한다. Qwen 은 로그인하지 않은 것으로 쳐서 '로그인 필요'
 * 표시를 데모에서도 볼 수 있게 한다. 확인 명령이 없는 CLI 는 null.
 */
export async function mockAgentAuthStatus(program: string): Promise<AuthProbeResult | null> {
  switch (program) {
    case "claude":
      return { code: 0, stdout: '{\n  "loggedIn": true,\n  "authMethod": "claude.ai"\n}\n' };
    case "codex":
      return { code: 0, stdout: "" }; // "Logged in using ChatGPT" 는 stderr 로 나온다
    case "qwen":
      return { code: 0, stdout: "\n=== Authentication Status ===\n✗ No authentication method configured.\n" };
    default:
      return null;
  }
}

export async function mockWorkspaceSync(_source: string, chatId: string): Promise<WorkspaceSync> {
  return { synced: demoTrees.get(chatId)?.size ?? 0 };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";

/** 저장된 대화 기록에 작업 폴더 분리로 실행한 흔적(분리해서 만든 세션, 또는 변경 기록이 붙은 답변)이 있는지. */
function recordHasCopy(body: string | null): boolean {
  if (!body) return false;
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return false;
  }
  const conversations = isRecord(data) ? data.conversations : undefined;
  if (!isRecord(conversations)) return false;
  return Object.values(conversations).some(
    (c) =>
      isRecord(c) &&
      (c.isolated === true || (Array.isArray(c.turns) && c.turns.some((t) => isRecord(t) && isRecord(t.workspace)))),
  );
}

/**
 * 넘긴 대화 가운데 에이전트 작업 폴더(사본)가 있는 것. 데모의 사본은 메모리에만 있어 새로 고치면 사라지므로,
 * 그때는 저장된 대화 기록(savedChat 이 돌려주는 글)으로 대신 답한다 — 실제 앱은 디스크의 폴더를 본다.
 */
export async function mockWorkspaceCopies(
  chatIds: string[],
  savedChat: (chatId: string) => string | null,
): Promise<string[]> {
  return chatIds.filter((id) => (demoTrees.get(id)?.size ?? 0) > 0 || recordHasCopy(savedChat(id)));
}

export async function mockWorkspaceRemove(chatIds: string[]): Promise<number> {
  let n = 0;
  for (const id of chatIds) {
    n += demoTrees.get(id)?.size ?? 0;
    demoTrees.delete(id);
  }
  return n;
}

// ── 첨부 (데모): 복사하지 않고 경로만 흉내 낸다 ──────────────────────────
export const DEMO_ATTACHMENTS_DIR = "C:\\demo\\attachments";
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
let demoPasted = 0;

const fileName = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;

export async function mockAttachFiles(paths: string[]): Promise<{ files: Attachment[]; errors: string[] }> {
  const files = paths.map((p, i) => {
    const name = fileName(p);
    return {
      path: `${DEMO_ATTACHMENTS_DIR}\\${Date.now().toString(36)}-${i}-${name}`,
      name,
      size: 1024 * (3 + ((name.length * 37) % 400)),
      kind: IMAGE_EXT.test(name) ? "image" : "file",
    } satisfies Attachment;
  });
  return { files, errors: [] };
}

export async function mockSavePastedImage(bytes: Uint8Array, ext: string): Promise<Attachment> {
  const name = `pasted-${++demoPasted}.${ext.replace(/^\./, "") || "png"}`;
  return { path: `${DEMO_ATTACHMENTS_DIR}\\${name}`, name, size: bytes.length, kind: "image" };
}

export async function mockDiscardAttachments(paths: string[]): Promise<number> {
  return paths.filter((p) => p.startsWith(DEMO_ATTACHMENTS_DIR)).length;
}
