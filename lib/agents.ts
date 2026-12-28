/**
 * 에이전트 레지스트리.
 *
 * 각 CLI 를 "어떤 명령 + 어떤 인자로 띄우고, 프롬프트를 어디로 넘기고(stdin/인자), 출력을 어떤 형식으로 읽는지"
 * 데이터로 정의한다. 백엔드는 여기서 만든 인자를 그대로 실행할 뿐이다.
 *
 * `verified: true` 는 실제 CLI 로 출력 형식·세션 이어가기를 확인한 프리셋.
 * 나머지는 공식 문서 기준 플래그라 버전에 따라 다를 수 있다 — 설정의 '추가 인자'나 커스텀 에이전트로 보정한다.
 */
import type { Permission } from "./tools";
import { t, type MessageKey } from "./i18n";
import { dirFlags } from "./projects";
import { utf8Length } from "./text";

export type ParserKind = "claude" | "codex" | "gemini" | "text";

export interface BuildOpts {
  prompt: string;
  sessionId: string | null;
  model: string | null;
  permission: Permission;
  extraArgs: string[];
  /** 앱에 값이 저장돼 이번 실행에 넣어 줄 환경 변수 이름들 (인증 방식 전환용). */
  env?: string[];
  /** 프로젝트의 추가 폴더 (작업 폴더 제외). addDirFlag 가 있는 에이전트만 인자로 받는다. */
  addDirs?: string[];
  /**
   * 첨부한 이미지의 절대 경로. 이미지를 인자로 받는 CLI(Codex 의 --image)만 쓴다 —
   * 다른 에이전트는 프롬프트 머리말의 첨부 목록과 addDirs 로 파일을 직접 읽는다.
   */
  images?: string[];
}

/** 에이전트가 읽는 환경 변수 (API 키·엔드포인트). 값은 OS 자격 증명 저장소에 보관된다. */
export interface EnvSpec {
  name: string;
  label: string;
  /** true 면 값을 가려서 보여 준다. */
  secret: boolean;
  hint?: string;
}

export interface BuiltRun {
  args: string[];
  stdin: string | null;
}

export interface InstallSpec {
  windows?: string;
  unix?: string;
}

export interface AgentDef {
  id: string;
  name: string;
  /** 2글자 모노그램 — 16색을 색만으로 구분할 수 없어 타일에 항상 함께 쓴다. */
  mono: string;
  vendor: string;
  color: string;
  program: string;
  parser: ParserKind;
  /** 세션 id 로 이어서 질문할 수 있는지. 아니면 이전 대화를 프롬프트에 붙여 보낸다. */
  resume: boolean;
  build: (o: BuildOpts) => BuiltRun;
  install?: InstallSpec;
  homepage?: string;
  modelHint?: string;
  verified?: boolean;
  custom?: boolean;
  versionArgs?: string[];
  env?: EnvSpec[];
  /** 추가 폴더를 넘기는 플래그 (반복형). 없으면 프롬프트 머리말로 폴더 목록을 알려 준다. */
  addDirFlag?: string;
  /**
   * 로그인 상태 확인 — 앱을 켤 때 `program ...args` 를 짧은 시간 제한으로 실행하고, 종료 코드와 표준 출력으로
   * 로그인돼 있는지 판단한다 (true·false, 모르면 null — null 이면 아무 표시도 하지 않는다). 없으면 확인하지 않는다.
   */
  authCheck?: { args: string[]; loggedIn: (code: number | null, stdout: string) => boolean | null };
}

/** 출력에서 JSON 객체 하나를 꺼내 loggedIn 값을 읽는다 (앞뒤에 다른 줄이 섞여도). 없거나 모양이 다르면 null. */
function jsonLoggedIn(stdout: string): boolean | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = (JSON.parse(stdout.slice(start, end + 1)) as { loggedIn?: unknown }).loggedIn;
    return typeof v === "boolean" ? v : null;
  } catch {
    return null;
  }
}

/** 사용자가 설정에서 만드는 에이전트. */
export interface CustomAgent {
  id: string;
  name: string;
  program: string;
  /** 공백 구분 인자. `{prompt}` 가 있으면 그 자리에 프롬프트, 없으면 stdin 으로 넘긴다. `{model}` 도 쓸 수 있다. */
  argsTemplate: string;
  parser: ParserKind;
  install?: string;
  color: string;
  /** 이 에이전트에 넘길 환경 변수 이름 (공백·쉼표 구분). 값은 'API 키' 설정에 저장. */
  envKeys?: string;
}

/** 이름·설명은 읽을 때마다 지금 화면 언어로 옮긴다 (언어를 바꾸면 바로 따라간다). */
function envSpec(name: string, secret: boolean, label: () => string, hint?: () => string): EnvSpec {
  const spec = { name, secret } as EnvSpec;
  Object.defineProperty(spec, "label", { get: label, enumerable: true });
  if (hint) Object.defineProperty(spec, "hint", { get: hint, enumerable: true });
  return spec;
}
/** `{brand} API 키` 형태의 비밀 값. */
const key = (name: string, brand: string, hint?: MessageKey): EnvSpec =>
  envSpec(name, true, () => t("env.apiKey", { name: brand }), hint && (() => t(hint)));
/** 이름이 문구 키인 비밀 값. */
const keyOf = (name: string, label: MessageKey, hint?: MessageKey): EnvSpec =>
  envSpec(name, true, () => t(label), hint && (() => t(hint)));
/** 비밀이 아닌 설정 값 — 설명은 예시 값. */
const plain = (name: string, label: MessageKey, example: string): EnvSpec =>
  envSpec(
    name,
    false,
    () => t(label),
    () => t("env.example", { value: example }),
  );

export const ENV = {
  anthropic: key("ANTHROPIC_API_KEY", "Anthropic"),
  openai: key("OPENAI_API_KEY", "OpenAI"),
  gemini: key("GEMINI_API_KEY", "Gemini", "env.geminiHint"),
};

const npm = (pkg: string): InstallSpec => ({ windows: `npm install -g ${pkg}`, unix: `npm install -g ${pkg}` });

/** 프롬프트를 인자로 넘기는 에이전트용: 옵션 뒤, 맨 끝에 프롬프트. */
const withPrompt = (args: string[], o: BuildOpts): BuiltRun => ({
  args: [...args, ...o.extraArgs, o.prompt],
  stdin: null,
});
const viaStdin = (args: string[], o: BuildOpts): BuiltRun => ({ args: [...args, ...o.extraArgs], stdin: o.prompt });

/** 질문을 stdin 이 아니라 명령줄 인자로 받는 에이전트인지. */
export function promptViaArgs(def: AgentDef): boolean {
  return def.build({ prompt: "probe", sessionId: null, model: null, permission: "safe", extraArgs: [] }).stdin === null;
}

/**
 * 명령줄 인자로 보낼 수 있는 질문 길이 (promptCost 의 단위 — Windows 는 글자, 그 밖은 UTF-8 바이트).
 * npm 으로 깐 CLI 는 Windows 에서 cmd.exe 를 거쳐 실행돼 명령줄 전체가 8191자를 넘을 수 없다 — 실행 파일 경로·
 * 다른 인자·폴더 안내 몫을 빼고 7000자로 잡는다. Linux 는 인자 하나가 131072바이트(MAX_ARG_STRLEN)를 넘을 수 없어
 * 여유를 두고 120,000바이트로 잡는다 (macOS 는 인자 전체 합의 제한만 있고 이보다 넉넉하다).
 * stdin 으로 받는 에이전트는 제한 없음(null).
 */
export function promptLimit(def: AgentDef, platform: string): number | null {
  if (!promptViaArgs(def)) return null;
  return platform === "windows" ? 7000 : 120_000;
}

/** promptLimit·promptCost 의 단위가 바이트인 플랫폼인지 (알림 문구를 고를 때). */
export const promptCostInBytes = (platform: string) => platform !== "windows";

/**
 * 질문 인자가 명령줄에서 차지하는 길이 (promptLimit 과 견줄 값).
 * Windows 에서 .cmd/.bat 로 띄우는 CLI 는 Rust 표준 라이브러리가 인자를 cmd.exe 용으로 바꿔 적는다
 * (std `make_bat_command_line`): 앞뒤 따옴표, `"` → `""`(바로 앞 `\` 도 두 배로), `%` → `%%cd:~,%`,
 * 끝의 `\` 두 배. 어느 실행 파일로 뜰지 미리 알 수 없으니 Windows 에서는 늘 바뀐 길이(UTF-16 글자)로 센다.
 * 그 밖에서는 커널이 인자를 바이트로 재므로 UTF-8 바이트 수 (한글은 한 글자에 3바이트).
 */
export function promptCost(prompt: string, platform: string): number {
  if (promptCostInBytes(platform)) return utf8Length(prompt);
  let n = prompt.length + 2;
  let slashes = 0;
  for (let i = 0; i < prompt.length; i++) {
    const c = prompt.charCodeAt(i);
    if (c === 0x5c) {
      slashes++;
      continue;
    }
    if (c === 0x22) n += slashes + 1;
    else if (c === 0x25) n += 7;
    slashes = 0;
  }
  return n + slashes;
}
const opt = (cond: unknown, ...items: string[]) => (cond ? items : []);

/** 추가 인자가 Codex 의 샌드박스를 직접 정하는지 (`-s x`·`-sx`·`--sandbox[=x]`·승인 없이 실행·`sandbox_mode=` 설정). */
const setsCodexSandbox = (a: string) =>
  /^(?:-s|--sandbox(?:=|$)|--approve-for-me$|--full-auto$|--dangerously-bypass-approvals-and-sandbox$|--yolo$)/.test(a) ||
  /^(?:-c|--config=)?sandbox_mode\s*=/.test(a);

const FULL_CODEX = "--dangerously-bypass-approvals-and-sandbox";

export const PRESETS: AgentDef[] = [
  {
    id: "claude",
    name: "Claude Code",
    mono: "Cl",
    vendor: "Anthropic",
    color: "#D97757",
    program: "claude",
    parser: "claude",
    resume: true,
    verified: true,
    modelHint: "sonnet, opus",
    install: npm("@anthropic-ai/claude-code"),
    homepage: "https://docs.anthropic.com/en/docs/claude-code",
    env: [key("ANTHROPIC_API_KEY", "Anthropic", "env.claudeHint")],
    addDirFlag: "--add-dir",
    // `claude auth status` → 표준 출력에 JSON {"loggedIn": true, "authMethod": "claude.ai", …}
    authCheck: { args: ["auth", "status"], loggedIn: (_code, stdout) => jsonLoggedIn(stdout) },
    build: (o) =>
      viaStdin(
        [
          "-p",
          ...dirFlags("--add-dir", o.addDirs),
          "--output-format",
          "stream-json",
          "--verbose",
          "--include-partial-messages",
          ...opt(o.model, "--model", o.model!),
          ...opt(o.sessionId, "--resume", o.sessionId!),
          ...opt(o.permission === "edit", "--permission-mode", "acceptEdits"),
          ...opt(o.permission === "full", "--dangerously-skip-permissions"),
        ],
        o,
      ),
  },
  {
    id: "codex",
    name: "Codex",
    mono: "Cx",
    vendor: "OpenAI",
    color: "#10A37F",
    program: "codex",
    parser: "codex",
    resume: true,
    verified: true,
    modelHint: "gpt-5-codex",
    install: npm("@openai/codex"),
    homepage: "https://github.com/openai/codex",
    env: [keyOf("CODEX_API_KEY", "env.codexLabel", "env.codexHint")],
    addDirFlag: "--add-dir",
    // `codex login status` 는 "Logged in using ChatGPT"·"Not logged in" 을 stderr 로 내고 0·1 로 끝난다. 이 명령을 모르는
    // 예전 버전은 사용법 오류(2)로 끝나므로 그때는 모른다.
    authCheck: { args: ["login", "status"], loggedIn: (code) => (code === 0 ? true : code === 1 ? false : null) },
    // exec 옵션은 반드시 `resume` 서브커맨드보다 앞. 프롬프트는 `-` 로 stdin.
    // 첨부 이미지는 `--image=<경로>` 로 `-` 바로 앞에 (이어 묻기면 `resume <id>` 뒤) 둔다 — `-i` 는 값을 여러 개
    // 받는 옵션이라 띄어 쓰면 뒤따르는 `-` 까지 이미지 경로로 삼켜 버린다. 값은 쉼표로도 나누므로(codex 0.169 확인)
    // 쉼표가 든 경로는 넘기지 않는다 — 그 이미지는 프롬프트 머리말(첨부 목록)로만 알린다.
    build: (o) => ({
      args: [
        "exec",
        "--json",
        "--skip-git-repo-check",
        ...dirFlags("--add-dir", o.addDirs),
        ...opt(o.model, "-m", o.model!),
        // 읽기 전용도 분명히 넘긴다 — 빼면 사용자 config.toml 의 sandbox_mode(쓰기 허용일 수 있다)를 따른다.
        // 추가 인자로 샌드박스를 직접 정했으면 그것을 따른다 (`-s` 를 두 번 쓰면 codex 가 거절한다).
        ...(o.extraArgs.some(setsCodexSandbox)
          ? []
          : { safe: ["-s", "read-only"], edit: ["-s", "workspace-write"], full: [FULL_CODEX] }[o.permission]),
        ...o.extraArgs,
        ...opt(o.sessionId, "resume", o.sessionId!),
        ...(o.images ?? []).filter((p) => !p.includes(",")).map((p) => `--image=${p}`),
        "-",
      ],
      stdin: o.prompt,
    }),
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    mono: "Ge",
    vendor: "Google",
    color: "#4796E3",
    program: "gemini",
    parser: "gemini",
    resume: true,
    modelHint: "gemini-2.5-pro",
    install: npm("@google/gemini-cli"),
    homepage: "https://github.com/google-gemini/gemini-cli",
    env: [ENV.gemini],
    addDirFlag: "--include-directories",
    build: (o) =>
      viaStdin(
        [
          "-o",
          "stream-json",
          ...dirFlags("--include-directories", o.addDirs),
          ...opt(o.model, "-m", o.model!),
          ...opt(o.sessionId, "--resume", o.sessionId!),
          ...opt(o.permission === "edit", "--approval-mode", "auto_edit"),
          ...opt(o.permission === "full", "--approval-mode", "yolo"),
        ],
        o,
      ),
  },
  {
    id: "qwen",
    name: "Qwen Code",
    mono: "Qw",
    vendor: "Alibaba",
    color: "#7570F1",
    program: "qwen",
    parser: "claude",
    resume: true,
    verified: true,
    modelHint: "qwen3-coder-plus",
    install: npm("@qwen-code/qwen-code@latest"),
    homepage: "https://github.com/QwenLM/qwen-code",
    env: [
      key("OPENAI_API_KEY", "OpenAI", "env.qwenHint"),
      plain("OPENAI_BASE_URL", "env.baseUrl", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
      plain("OPENAI_MODEL", "env.model", "qwen3-coder-plus"),
    ],
    addDirFlag: "--include-directories",
    // `qwen auth status` → "=== Authentication Status ===\n✓ Authentication Method: Qwen OAuth …" (로그인됨, 실제 확인).
    // 로그인하지 않았을 때의 글은 확인하지 못했다 — 분명히 "인증 없음"이라고 할 때만 false, 그 밖은 모른다.
    authCheck: {
      args: ["auth", "status"],
      loggedIn: (_code, stdout) =>
        /✓\s*Authentication Method/i.test(stdout)
          ? true
          : /no authentication|not authenticated|not logged in/i.test(stdout)
            ? false
            : null,
    },
    build: (o) =>
      viaStdin(
        [
          "-o",
          "stream-json",
          "--include-partial-messages",
          ...dirFlags("--include-directories", o.addDirs),
          ...opt(o.env?.includes("OPENAI_API_KEY"), "--auth-type", "openai"),
          ...opt(o.model, "-m", o.model!),
          ...opt(o.sessionId, "--resume", o.sessionId!),
          ...opt(o.permission === "edit", "--approval-mode", "auto-edit"),
          ...opt(o.permission === "full", "--approval-mode", "yolo"),
        ],
        o,
      ),
  },
  {
    id: "cursor",
    name: "Cursor CLI",
    mono: "Cu",
    vendor: "Cursor",
    color: "#D5D8DD",
    program: "cursor-agent",
    parser: "claude",
    resume: true,
    modelHint: "gpt-5, sonnet-4.5",
    install: { unix: "curl https://cursor.com/install -fsS | bash" },
    homepage: "https://cursor.com/cli",
    env: [key("CURSOR_API_KEY", "Cursor")],
    build: (o) =>
      withPrompt(
        [
          "-p",
          "--output-format",
          "stream-json",
          ...opt(o.model, "--model", o.model!),
          ...opt(o.sessionId, "--resume", o.sessionId!),
          ...opt(o.permission === "full", "--force"),
        ],
        o,
      ),
  },
  {
    id: "copilot",
    name: "Copilot CLI",
    mono: "Co",
    vendor: "GitHub",
    color: "#B07CFA",
    program: "copilot",
    parser: "text",
    resume: false,
    modelHint: "claude-sonnet-4.5, gpt-5",
    install: npm("@github/copilot"),
    homepage: "https://github.com/github/copilot-cli",
    env: [keyOf("GH_TOKEN", "env.githubToken", "env.githubHint")],
    build: (o) => ({
      args: [
        ...opt(o.model, "--model", o.model!),
        ...opt(o.permission === "edit", "--allow-tool", "write"),
        ...opt(o.permission === "full", "--allow-all-tools"),
        ...o.extraArgs,
        "-p",
        o.prompt,
      ],
      stdin: null,
    }),
  },
  {
    id: "opencode",
    name: "OpenCode",
    mono: "Oc",
    vendor: "SST",
    color: "#FAB283",
    program: "opencode",
    parser: "text",
    resume: false,
    modelHint: "anthropic/claude-sonnet-4-5",
    install: npm("opencode-ai"),
    homepage: "https://opencode.ai",
    env: [ENV.anthropic, ENV.openai, ENV.gemini],
    build: (o) => withPrompt(["run", ...opt(o.model, "-m", o.model!)], o),
  },
  {
    id: "amp",
    name: "Amp",
    mono: "Am",
    vendor: "Sourcegraph",
    color: "#F34E3F",
    program: "amp",
    parser: "claude",
    resume: false,
    install: npm("@sourcegraph/amp"),
    homepage: "https://ampcode.com",
    env: [key("AMP_API_KEY", "Amp")],
    build: (o) => viaStdin(["-x", "--stream-json", ...opt(o.permission === "full", "--dangerously-allow-all")], o),
  },
  {
    id: "crush",
    name: "Crush",
    mono: "Cr",
    vendor: "Charm",
    color: "#F466E6",
    program: "crush",
    parser: "text",
    resume: false,
    install: npm("@charmland/crush"),
    homepage: "https://github.com/charmbracelet/crush",
    env: [ENV.anthropic, ENV.openai, ENV.gemini],
    build: (o) => withPrompt([...opt(o.permission === "full", "--yolo"), "run", "--quiet"], o),
  },
  {
    id: "auggie",
    name: "Auggie",
    mono: "Au",
    vendor: "Augment",
    color: "#2DD4BF",
    program: "auggie",
    parser: "text",
    resume: false,
    install: npm("@augmentcode/auggie"),
    homepage: "https://docs.augmentcode.com/cli/overview",
    env: [keyOf("AUGMENT_SESSION_AUTH", "env.augmentToken", "env.augmentHint")],
    build: (o) => withPrompt(["--print", ...opt(o.model, "--model", o.model!)], o),
  },
  {
    id: "iflow",
    name: "iFlow CLI",
    mono: "iF",
    vendor: "iFlow",
    color: "#38BDF8",
    program: "iflow",
    parser: "text",
    resume: false,
    install: npm("@iflow-ai/iflow-cli"),
    homepage: "https://github.com/iflow-ai/iflow-cli",
    build: (o) => ({
      args: [...opt(o.model, "-m", o.model!), ...opt(o.permission === "full", "-y"), ...o.extraArgs, "-p", o.prompt],
      stdin: null,
    }),
  },
  {
    id: "droid",
    name: "Droid",
    mono: "Dr",
    vendor: "Factory",
    color: "#FF8A1F",
    program: "droid",
    parser: "text",
    resume: false,
    install: npm("@factory/cli"),
    homepage: "https://docs.factory.ai/cli",
    env: [key("FACTORY_API_KEY", "Factory")],
    build: (o) =>
      withPrompt(
        [
          "exec",
          ...opt(o.model, "-m", o.model!),
          ...opt(o.permission === "edit", "--auto", "low"),
          ...opt(o.permission === "full", "--skip-permissions-unsafe"),
        ],
        o,
      ),
  },
  {
    id: "continue",
    name: "Continue",
    mono: "cn",
    vendor: "Continue",
    color: "#A3E635",
    program: "cn",
    parser: "text",
    resume: false,
    install: npm("@continuedev/cli"),
    homepage: "https://docs.continue.dev/guides/cli",
    env: [key("CONTINUE_API_KEY", "Continue")],
    build: (o) => ({ args: [...o.extraArgs, "-p", o.prompt], stdin: null }),
  },
  {
    id: "grok",
    name: "Grok CLI",
    mono: "Gk",
    vendor: "Vibe Kit",
    color: "#9FB4D9",
    program: "grok",
    parser: "text",
    resume: false,
    install: npm("@vibe-kit/grok-cli"),
    homepage: "https://github.com/superagent-ai/grok-cli",
    env: [key("GROK_API_KEY", "xAI (Grok)")],
    build: (o) => ({ args: [...opt(o.model, "-m", o.model!), ...o.extraArgs, "-p", o.prompt], stdin: null }),
  },
  {
    id: "aider",
    name: "Aider",
    mono: "Ai",
    vendor: "Aider",
    color: "#1FB71F",
    program: "aider",
    parser: "text",
    resume: false,
    modelHint: "sonnet, gpt-4o",
    install: { windows: "python -m pip install -U aider-chat", unix: "python3 -m pip install -U aider-chat" },
    homepage: "https://aider.chat",
    env: [ENV.anthropic, ENV.openai, ENV.gemini],
    build: (o) => ({
      args: [
        "--no-pretty",
        "--no-auto-commits",
        "--yes-always",
        ...opt(o.permission === "safe", "--chat-mode", "ask"),
        ...opt(o.model, "--model", o.model!),
        ...o.extraArgs,
        "--message",
        o.prompt,
      ],
      stdin: null,
    }),
  },
  {
    id: "goose",
    name: "Goose",
    mono: "Go",
    vendor: "Block",
    color: "#EFD345",
    program: "goose",
    parser: "text",
    resume: false,
    install: {
      unix: "curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash",
    },
    homepage: "https://block.github.io/goose",
    env: [ENV.anthropic, ENV.openai, ENV.gemini],
    build: (o) => ({ args: ["run", ...o.extraArgs, "-t", o.prompt], stdin: null }),
  },
];

/** 처음 켰을 때 보이는 에이전트 (설치된 프리셋은 추가로 자동 표시). */
export const DEFAULT_ENABLED = ["claude", "codex", "gemini", "qwen"];

export const CUSTOM_COLORS = ["#FF7FA8", "#C26BBF", "#A8A632", "#1FA5B8", "#CFC2A5"];
export const nextCustomColor = (n: number) => CUSTOM_COLORS[n % CUSTOM_COLORS.length];

/**
 * 따옴표를 존중하는 공백 분리. `-p "a b" 'c d'` → ["-p", "a b", "c d"], `--x="a b"` → ["--x=a b"].
 * 띄어쓰기가 없는 가운데 따옴표(`{"a":"b"}`, `-c x="1"`)는 값의 일부일 수 있어 그대로 둔다.
 */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /([^\s"'=]+=)(?:"([^"]*\s[^"]*)"|'([^']*\s[^']*)')(?=\s|$)|"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of text.matchAll(re)) out.push(m[1] ? m[1] + (m[2] ?? m[3]) : (m[4] ?? m[5] ?? m[6]));
  return out;
}

/** 이름 앞 두 글자 (공백·기호 제외). */
export const monogram = (name: string) => {
  const letters = name.replace(/[^\p{L}\p{N}]/gu, "");
  return letters.slice(0, 1).toUpperCase() + letters.slice(1, 2).toLowerCase() || "?";
};

export function customToDef(c: CustomAgent): AgentDef {
  return {
    id: c.id,
    name: c.name || c.program,
    mono: monogram(c.name || c.program),
    vendor: t("agents.custom"),
    color: c.color,
    program: c.program,
    parser: c.parser,
    resume: false,
    custom: true,
    install: c.install ? { windows: c.install, unix: c.install } : undefined,
    env: (c.envKeys ?? "")
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((name) => ({ name, label: name, secret: true })),
    build: (o) => {
      const template = splitArgs(c.argsTemplate);
      const usesPrompt = template.some((a) => a.includes("{prompt}"));
      // 모델이 비면 {model} 과 그 옵션 이름(-m·--model)을 함께 뺀다 — 이름만 남으면 다음 인자를 모델로 삼킨다.
      const noModel = (a: string, next?: string) =>
        a === "{model}" || /^-[^=]*=\{model\}$/.test(a) || (next === "{model}" && /^(?:-m|--model)$/.test(a));
      // 한 번에, 함수로 바꾼다 — 질문 속의 "$&"·"$$" 나 "{model}" 이 다시 바뀌지 않게.
      const args = template
        .filter((a, i) => o.model || !noModel(a, template[i + 1]))
        .map((a) => a.replace(/\{(prompt|model)\}/g, (_m, k: string) => (k === "prompt" ? o.prompt : (o.model ?? ""))));
      return { args: [...args, ...o.extraArgs], stdin: usesPrompt ? null : o.prompt };
    },
  };
}

/**
 * 앱의 권한 단계가 이 CLI 의 명령을 바꾸는지. 아니면 "읽기 전용"을 골라도 CLI 자신의 설정대로 돈다 (비대화형 실행에서
 * 편집·명령을 기본으로 허용하는 CLI 도 있다) — 화면이 그렇다고 알린다.
 */
export function honorsPermission(def: AgentDef): boolean {
  const args = (permission: Permission) =>
    def.build({ prompt: "", sessionId: null, model: null, permission, extraArgs: [] }).args.join("\0");
  return args("safe") !== args("full");
}

/** 환경 변수 이름 규칙 (백엔드와 같음). */
export const validEnvName = (n: string) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(n);

/** 여러 에이전트가 같은 변수를 공유할 수 있어 이름 기준으로 모은다. */
export function envCatalog(agents: AgentDef[]): { spec: EnvSpec; agents: AgentDef[] }[] {
  const map = new Map<string, { spec: EnvSpec; agents: AgentDef[] }>();
  for (const a of agents)
    for (const e of a.env ?? []) {
      if (!validEnvName(e.name)) continue;
      const cur = map.get(e.name);
      if (cur) cur.agents.push(a);
      else map.set(e.name, { spec: { ...e, hint: e.hint }, agents: [a] });
    }
  return [...map.values()];
}

export function allAgents(custom: CustomAgent[]): AgentDef[] {
  return [...PRESETS, ...custom.map(customToDef)];
}

export function installCommand(def: AgentDef, platform: string): string | null {
  if (!def.install) return null;
  return (platform === "windows" ? def.install.windows : def.install.unix) ?? null;
}
