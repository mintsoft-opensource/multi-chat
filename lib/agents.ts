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
import { dirFlags } from "./projects";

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

const key = (name: string, label: string, hint?: string): EnvSpec => ({ name, label, secret: true, hint });
export const ENV = {
  anthropic: key("ANTHROPIC_API_KEY", "Anthropic API 키"),
  openai: key("OPENAI_API_KEY", "OpenAI API 키"),
  gemini: key("GEMINI_API_KEY", "Gemini API 키", "Google AI Studio 에서 발급"),
};

const npm = (pkg: string): InstallSpec => ({ windows: `npm install -g ${pkg}`, unix: `npm install -g ${pkg}` });

/** 프롬프트를 인자로 넘기는 에이전트용: 옵션 뒤, 맨 끝에 프롬프트. */
const withPrompt = (args: string[], o: BuildOpts): BuiltRun => ({ args: [...args, ...o.extraArgs, o.prompt], stdin: null });
const viaStdin = (args: string[], o: BuildOpts): BuiltRun => ({ args: [...args, ...o.extraArgs], stdin: o.prompt });
const opt = (cond: unknown, ...items: string[]) => (cond ? items : []);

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
    env: [{ ...ENV.anthropic, hint: "설정하면 Claude 구독 대신 API 사용량으로 과금됩니다" }],
    addDirFlag: "--add-dir",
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
    env: [key("CODEX_API_KEY", "Codex(OpenAI) API 키", "codex exec 용. 비워 두면 codex login 상태를 씁니다")],
    addDirFlag: "--add-dir",
    // exec 옵션은 반드시 `resume` 서브커맨드보다 앞. 프롬프트는 `-` 로 stdin.
    build: (o) => ({
      args: [
        "exec",
        "--json",
        "--skip-git-repo-check",
        ...dirFlags("--add-dir", o.addDirs),
        ...opt(o.model, "-m", o.model!),
        ...opt(o.permission === "edit", "-s", "workspace-write"),
        ...opt(o.permission === "full", "--dangerously-bypass-approvals-and-sandbox"),
        ...o.extraArgs,
        ...opt(o.sessionId, "resume", o.sessionId!),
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
      { ...ENV.openai, hint: "저장하면 --auth-type openai 로 실행합니다 (OAuth 대신)" },
      { name: "OPENAI_BASE_URL", label: "OpenAI 호환 엔드포인트", secret: false, hint: "예: https://dashscope-intl.aliyuncs.com/compatible-mode/v1" },
      { name: "OPENAI_MODEL", label: "모델 이름", secret: false, hint: "예: qwen3-coder-plus" },
    ],
    addDirFlag: "--include-directories",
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
    env: [key("CURSOR_API_KEY", "Cursor API 키")],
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
    env: [key("GH_TOKEN", "GitHub 토큰", "Copilot Requests 권한이 있는 fine-grained 토큰")],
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
    env: [key("AMP_API_KEY", "Amp API 키")],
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
    env: [key("AUGMENT_SESSION_AUTH", "Augment 세션 토큰", "auggie tokens print 로 확인")],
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
    env: [key("FACTORY_API_KEY", "Factory API 키")],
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
    env: [key("CONTINUE_API_KEY", "Continue API 키")],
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
    env: [key("GROK_API_KEY", "xAI(Grok) API 키")],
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
    install: { unix: "curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash" },
    homepage: "https://block.github.io/goose",
    env: [ENV.anthropic, ENV.openai, ENV.gemini],
    build: (o) => ({ args: ["run", ...o.extraArgs, "-t", o.prompt], stdin: null }),
  },
];

/** 처음 켰을 때 보이는 에이전트 (설치된 프리셋은 추가로 자동 표시). */
export const DEFAULT_ENABLED = ["claude", "codex", "gemini", "qwen"];

export const CUSTOM_COLORS = ["#FF7FA8", "#C26BBF", "#A8A632", "#1FA5B8", "#CFC2A5"];
export const nextCustomColor = (n: number) => CUSTOM_COLORS[n % CUSTOM_COLORS.length];

/** 따옴표를 존중하는 공백 분리. `-p "a b" 'c d'` → ["-p", "a b", "c d"] */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of text.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** 이름 앞 두 글자 (공백·기호 제외). */
export const monogram = (name: string) => {
  const letters = name.replace(/[^\p{L}\p{N}]/gu, "");
  return (letters.slice(0, 1).toUpperCase() + letters.slice(1, 2).toLowerCase()) || "?";
};

export function customToDef(c: CustomAgent): AgentDef {
  return {
    id: c.id,
    name: c.name || c.program,
    mono: monogram(c.name || c.program),
    vendor: "커스텀",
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
      const args = template
        .flatMap((a) => (a === "{model}" && !o.model ? [] : [a]))
        .map((a) => a.replaceAll("{prompt}", o.prompt).replaceAll("{model}", o.model ?? ""));
      return { args: [...args, ...o.extraArgs], stdin: usesPrompt ? null : o.prompt };
    },
  };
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
