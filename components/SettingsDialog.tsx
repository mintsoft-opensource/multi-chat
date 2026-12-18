"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowLeft,
  ChevronDown,
  Download,
  ExternalLink,
  FolderOpen,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  CUSTOM_COLORS,
  PRESETS,
  customToDef,
  envCatalog,
  installCommand,
  splitArgs,
  validEnvName,
  type AgentDef,
  type CustomAgent,
  type ParserKind,
} from "@/lib/agents";
import { detectAgents, openExternal, pickFile } from "@/lib/bridge";
import { splitDirsForFlag } from "@/lib/projects";
import { isEnabled, useAgents, useApp, type SettingsTab } from "@/lib/store";
import type { Permission } from "@/lib/tools";
import { SecretField } from "./SecretField";
import { PERMISSIONS } from "./TopBar";
import { AgentTip, Badge, Button, Dialog, IconButton, Segmented, Switch, fieldClass } from "./ui";

/** 명령 미리보기 등 한 단계 가라앉은 mono 블록. */
const wellClass = "rounded-lg bg-chassis px-3 py-2 font-mono text-[12.5px] leading-5 whitespace-pre-wrap break-all text-fg-2";

const quote = (a: string) => (/[\s"]/.test(a) || a === "" ? `"${a.replace(/"/g, '\\"')}"` : a);

/** 실제로 실행될 명령 한 줄. */
function commandPreview(
  def: AgentDef,
  opts: { model?: string; extraArgs?: string; permission: Permission; addDirs?: string[]; env?: string[] },
) {
  const built = def.build({
    prompt: "<질문>",
    sessionId: null,
    model: opts.model?.trim() || null,
    permission: opts.permission,
    extraArgs: splitArgs(opts.extraArgs ?? ""),
    addDirs: splitDirsForFlag(def.addDirFlag, opts.addDirs ?? []).flagged,
    env: opts.env,
  });
  return { line: [def.program, ...built.args].map(quote).join(" "), stdin: built.stdin != null };
}

/** 명령 미리보기 한 줄. 한글 자리표시(<질문> 등)는 mono 가 아니라 본문 서체로 보인다. */
function PreviewLine({ line }: { line: string }) {
  return (
    <>
      {line.split(/(<[^<>\s]*[가-힣][^<>]*>)/).map((part, i) =>
        /^<.*[가-힣].*>$/.test(part) ? (
          <span key={i} className="font-sans text-[13px] text-fg-3">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** 권한 단계별로 추가되는 플래그: 읽기 전용 대비 앞뒤 공통 부분을 걷어낸 가운데. */
function permissionFlags(def: AgentDef, p: Permission): string {
  const mk = (perm: Permission) =>
    def.build({ prompt: "<질문>", sessionId: null, model: null, permission: perm, extraArgs: [] }).args;
  const a = mk("safe");
  const b = mk(p);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return b.slice(i, b.length - j).join(" ");
}

/** blur·Enter 에 커밋하고 "저장됨"을 1.5초 표시. */
function CommitField({
  label,
  value,
  onCommit,
  placeholder,
  mono,
  hint,
  trailing,
}: {
  label: string;
  value: string;
  onCommit: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
  hint?: ReactNode;
  trailing?: ReactNode;
}) {
  const [draft, setDraft] = useState(value);
  const [saved, setSaved] = useState(false);
  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    if (!saved) return;
    const h = window.setTimeout(() => setSaved(false), 1500);
    return () => window.clearTimeout(h);
  }, [saved]);
  const commit = () => {
    if (draft.trim() === value.trim()) return;
    onCommit(draft.trim());
    setSaved(true);
  };
  return (
    <label className="block space-y-1.5">
      <span className="flex items-center gap-2 text-xs text-fg-2">
        {label}
        {saved && <span className="text-ok">저장됨</span>}
      </span>
      <span className="flex gap-1.5">
        <input
          value={draft}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && (e.currentTarget.blur(), commit())}
          className={clsx(fieldClass, mono && "font-mono text-[12.5px] placeholder:font-sans")}
        />
        {trailing}
      </span>
      {hint && <span className="block text-xs leading-4 text-fg-3">{hint}</span>}
    </label>
  );
}

function AgentDetail({ def, onEdit }: { def: AgentDef; onEdit: () => void }) {
  const prefs = useApp((s) => s.settings.agents[def.id]) ?? {};
  const status = useApp((s) => s.statuses[def.id]);
  const permission = useApp((s) => s.settings.permission);
  const { setAgentPrefs, detect, removeCustom } = useApp.getState();
  const [confirmDelete, setConfirmDelete] = useState(false);
  // 미리보기도 실제 실행과 같게: 활성 프로젝트의 추가 폴더와 저장된 키 이름을 반영한다.
  const projects = useApp((s) => s.projects);
  const activeProject = useApp((s) => s.activeProject);
  const secrets = useApp((s) => s.secrets);
  const addDirs = useMemo(
    () => projects.find((p) => p.id === activeProject)?.dirs.slice(1) ?? [],
    [projects, activeProject],
  );
  const storedEnv = useMemo(
    () => (def.env ?? []).map((e) => e.name).filter((n) => secrets[n]?.stored),
    [def.env, secrets],
  );
  const preview = commandPreview(def, { model: prefs.model, extraArgs: prefs.extraArgs, permission, addDirs, env: storedEnv });
  // 같은 이름의 변수를 쓰는 다른 에이전트 — 키 하나가 여러 에이전트의 인증을 바꾼다는 걸 여기서도 보여 준다.
  const allDefs = useAgents();
  const catalog = useMemo(() => envCatalog(allDefs), [allDefs]);
  const setPath = (path: string) => {
    setAgentPrefs(def.id, { path });
    void detect();
  };

  return (
    <div className="space-y-4 border-b border-line bg-chassis/45 pt-4 pr-5 pb-5 pl-[64px]">
      {def.env && def.env.length > 0 && (
        <div className="space-y-3 border-b border-line pb-5">
          <p className="text-xs text-fg-3">API 키를 넣으면 CLI 로그인 대신 그 키로 실행합니다. 같은 이름의 변수는 다른 에이전트와 함께 씁니다.</p>
          {def.env.map((e) => (
            <SecretField
              key={e.name}
              spec={e}
              compact
              agents={(() => {
                const users = catalog.find((c) => c.spec.name === e.name)?.agents ?? [];
                return users.length > 1 ? users : undefined;
              })()}
            />
          ))}
        </div>
      )}
      <div className="grid grid-cols-2 gap-4">
        <CommitField
          label="모델"
          value={prefs.model ?? ""}
          placeholder={def.modelHint ? `CLI 기본값 (예: ${def.modelHint})` : "CLI 기본값"}
          onCommit={(model) => setAgentPrefs(def.id, { model })}
        />
        <CommitField
          label="실행 파일 경로"
          value={prefs.path ?? ""}
          mono
          placeholder={status?.path ?? `PATH 에서 ${def.program} 검색`}
          onCommit={setPath}
          trailing={
            <IconButton
              label="찾아보기"
              className="size-8"
              onClick={async () => {
                const p = await pickFile(prefs.path || status?.path || null);
                if (p) setPath(p);
              }}
            >
              <FolderOpen />
            </IconButton>
          }
        />
      </div>
      <CommitField
        label="추가 인자"
        value={prefs.extraArgs ?? ""}
        mono
        placeholder="--max-turns 5"
        hint="공백 구분, 따옴표 지원. 기본 인자 뒤에 붙습니다."
        onCommit={(extraArgs) => setAgentPrefs(def.id, { extraArgs })}
      />
      <div className="space-y-1.5">
        <span className="text-xs text-fg-2">실행 명령 미리보기</span>
        <pre className={clsx(wellClass, "overflow-x-auto")}>
          <PreviewLine line={preview.line} />
        </pre>
        {preview.stdin && <p className="text-xs text-fg-3">질문은 표준 입력(stdin)으로 전달합니다.</p>}
      </div>
      <div className="flex items-center gap-2">
        {def.homepage && (
          <Button size="sm" variant="ghost" onClick={() => void openExternal(def.homepage!)}>
            <ExternalLink className="size-3.5" />
            홈페이지
          </Button>
        )}
        {def.custom && (
          <>
            <span className="ml-auto" />
            {confirmDelete ? (
              <>
                <span className="text-xs text-danger-fg">{def.name}을(를) 삭제할까요?</span>
                <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                  취소
                </Button>
                <Button size="sm" variant="danger" onClick={() => removeCustom(def.id)}>
                  삭제
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" onClick={onEdit}>
                  <Pencil className="size-3.5" />
                  편집
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)}>
                  <Trash2 className="size-3.5" />
                  삭제
                </Button>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function AgentRow({
  def,
  expanded,
  onToggleExpand,
  onEdit,
}: {
  def: AgentDef;
  expanded: boolean;
  onToggleExpand: () => void;
  onEdit: () => void;
}) {
  const settings = useApp((s) => s.settings);
  const statuses = useApp((s) => s.statuses);
  const install = useApp((s) => s.installs[def.id]);
  const platform = useApp((s) => s.platform);
  const { setAgentPrefs, openInstall } = useApp.getState();
  const status = statuses[def.id];
  const enabled = isEnabled({ settings, statuses }, def);
  const cmd = installCommand(def, platform);

  let state: ReactNode;
  if (install?.status === "running")
    state = (
      <span className="flex items-center gap-1.5 text-xs text-fg-2">
        <LoaderCircle className="size-3.5 animate-spin" />
        설치 중
      </span>
    );
  else if (!status) state = <span className="text-xs text-fg-3">확인 중</span>;
  else if (status.installed)
    state = (
      <span className="truncate font-mono text-[12px] text-fg-2 tabular-nums" title={status.path ?? undefined}>
        {status.version ? (status.version.match(/\d+\.\d+[\w.-]*/)?.[0] ?? status.version) : "설치됨"}
      </span>
    );
  else state = <span className="text-xs text-fg-3">미설치</span>;

  return (
    <>
      <div
        className={clsx(
          "flex h-[52px] items-center gap-3 border-b border-line pr-3 pl-5",
          expanded ? "bg-chassis/45" : "hover:bg-raised/40",
        )}
      >
        <Switch
          checked={enabled}
          onChange={(v) => setAgentPrefs(def.id, { enabled: v })}
          label={`${def.name} 전송창에 표시`}
        />
        <AgentTip color={def.color} hollow={status?.installed === false} className="ml-1" />
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className={clsx("truncate text-[13.5px] font-medium", status?.installed === false ? "text-fg-2" : "text-fg")}>
            {def.name}
          </span>
          <span className="truncate text-xs text-fg-3">{def.vendor}</span>
          {def.custom ? (
            <Badge>커스텀</Badge>
          ) : def.verified ? (
            <span
              className="inline-flex shrink-0 items-center gap-1 text-xs text-fg-3"
              title="실제 CLI 로 출력 형식·세션 이어가기를 확인했습니다"
            >
              <ShieldCheck className="size-3.5" />
              검증됨
            </span>
          ) : (
            <span className="shrink-0 text-xs text-fg-3" title="공식 문서 기준 플래그라 버전에 따라 다를 수 있습니다">
              미검증
            </span>
          )}
        </div>
        <div className="w-28 text-right">{state}</div>
        <div className="flex w-[104px] items-center justify-end gap-1">
          {status?.installed === false && install?.status !== "running" && (
            <Button size="sm" variant="ghost" onClick={() => openInstall(def.id)}>
              {cmd ? (
                <>
                  <Download className="size-3.5" />
                  설치
                </>
              ) : (
                "안내"
              )}
            </Button>
          )}
          <IconButton label={expanded ? "접기" : "상세 설정"} onClick={onToggleExpand} aria-expanded={expanded}>
            <ChevronDown className={clsx("transition-transform duration-150", expanded && "rotate-180")} />
          </IconButton>
        </div>
      </div>
      {expanded && <AgentDetail def={def} onEdit={onEdit} />}
    </>
  );
}

const PARSERS: { kind: ParserKind; label: string; desc: string }[] = [
  { kind: "text", label: "일반 텍스트", desc: "출력을 그대로 마크다운으로 표시합니다." },
  { kind: "claude", label: "Claude stream-json", desc: "Claude Code, Qwen Code, Amp 와 같은 줄 단위 JSON." },
  { kind: "codex", label: "Codex JSON", desc: "codex exec --json 형식 (thread / item 이벤트)." },
  { kind: "gemini", label: "Gemini stream-json", desc: "gemini -o stream-json 형식." },
];

function CustomForm({ initial, prefill, onDone }: { initial?: CustomAgent; prefill?: string; onDone: () => void }) {
  const count = useApp((s) => s.settings.custom.length);
  const permission = useApp((s) => s.settings.permission);
  const { saveCustom, setAgentPrefs, detect } = useApp.getState();
  const [form, setForm] = useState<CustomAgent>(
    () =>
      initial ?? {
        id: `custom-${Date.now().toString(36)}`,
        name: prefill ?? "",
        program: prefill ? prefill.toLowerCase().replace(/\s+/g, "-") : "",
        argsTemplate: "{prompt}",
        parser: "text",
        install: "",
        color: CUSTOM_COLORS[count % CUSTOM_COLORS.length],
      },
  );
  const [check, setCheck] = useState<{ state: "idle" | "checking" | "ok" | "missing"; text?: string }>({ state: "idle" });
  const [tried, setTried] = useState(false);
  const set = (patch: Partial<CustomAgent>) => setForm((f) => ({ ...f, ...patch }));
  const def = customToDef({ ...form, name: form.name || "새 에이전트", program: form.program || "<명령>" });
  const preview = commandPreview(def, { permission });
  const badEnv = (form.envKeys ?? "").split(/[\s,]+/).filter((n) => n && !validEnvName(n));
  const valid = form.name.trim() && form.program.trim() && !badEnv.length;

  const verify = async (program = form.program) => {
    if (!program.trim()) return setCheck({ state: "idle" });
    setCheck({ state: "checking" });
    const [r] = await detectAgents([{ id: "__probe", program: program.trim(), exePath: null, versionArgs: null }]);
    setCheck(r?.installed ? { state: "ok", text: r.path ?? "" } : { state: "missing", text: r?.error ?? "" });
  };

  const submit = () => {
    setTried(true);
    if (!valid) return;
    saveCustom({
      ...form,
      name: form.name.trim(),
      program: form.program.trim(),
      install: form.install?.trim() || undefined,
      envKeys: form.envKeys?.trim() || undefined,
    });
    setAgentPrefs(form.id, { enabled: true });
    void detect();
    void useApp.getState().refreshSecrets();
    onDone();
  };

  const label = (text: string, required?: boolean) => (
    <span className="text-xs text-fg-2">
      {text}
      {required && <span className="text-danger-fg"> *</span>}
    </span>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line pr-5 pl-3.5">
        <IconButton label="목록으로" onClick={onDone}>
          <ArrowLeft />
        </IconButton>
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">{initial ? "커스텀 에이전트 편집" : "커스텀 에이전트 추가"}</h3>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
        <div className="grid grid-cols-2 gap-4">
          <label className="block space-y-1">
            {label("이름", true)}
            <input
              value={form.name}
              data-autofocus
              onChange={(e) => set({ name: e.target.value })}
              placeholder="예: My Agent"
              aria-invalid={tried && !form.name.trim()}
              className={fieldClass}
            />
            {tried && !form.name.trim() && <span className="block text-xs text-danger-fg">이름을 입력하세요.</span>}
          </label>
          <label className="block space-y-1">
            {label("실행 명령", true)}
            <span className="flex gap-1.5">
              <input
                value={form.program}
                spellCheck={false}
                onChange={(e) => set({ program: e.target.value })}
                onBlur={() => void verify()}
                placeholder="예: my-cli 또는 전체 경로"
                aria-invalid={tried && !form.program.trim()}
                className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans")}
              />
              <IconButton
                label="찾아보기"
                className="size-8"
                onClick={async () => {
                  const p = await pickFile(form.program || null);
                  if (p) {
                    set({ program: p });
                    void verify(p);
                  }
                }}
              >
                <FolderOpen />
              </IconButton>
            </span>
            {tried && !form.program.trim() ? (
              <span className="block min-h-4 text-xs text-danger-fg">실행 명령을 입력하세요.</span>
            ) : (
              <span
                className={clsx(
                  "block min-h-4 truncate text-xs",
                  check.state === "ok" ? "text-fg-2" : check.state === "missing" ? "text-warn" : "text-fg-3",
                )}
              >
                {check.state === "checking" && "확인 중…"}
                {check.state === "ok" && `PATH 에서 찾음: ${check.text}`}
                {check.state === "missing" && "찾을 수 없음. 설치하거나 전체 경로를 입력하세요"}
              </span>
            )}
          </label>
        </div>

        <label className="block space-y-1">
          {label("인자 템플릿")}
          <input
            value={form.argsTemplate}
            spellCheck={false}
            onChange={(e) => set({ argsTemplate: e.target.value })}
            placeholder="예: chat --json {prompt}"
            className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans")}
          />
          <span className="flex items-center gap-1.5 pt-0.5 text-xs text-fg-3">
            {["{prompt}", "{model}"].map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => set({ argsTemplate: `${form.argsTemplate.trim()} ${t}`.trim() })}
                className="rounded bg-raised px-1.5 py-0.5 font-mono text-[12px] text-fg-2 hover:bg-raised-2 hover:text-fg"
              >
                + {t}
              </button>
            ))}
            <span className="ml-1">
              <code className="font-mono">{"{prompt}"}</code>가 없으면 질문을 stdin 으로 전달합니다.
            </span>
          </span>
        </label>

        <fieldset className="space-y-1.5">
          <legend className="mb-1 text-xs text-fg-2">출력 형식</legend>
          <div className="grid grid-cols-2 gap-2">
            {PARSERS.map((p) => (
              <label
                key={p.kind}
                className={clsx(
                  "flex cursor-pointer gap-2.5 rounded-md px-2.5 py-2",
                  form.parser === p.kind ? "bg-raised-2" : "hover:bg-raised",
                )}
              >
                <input
                  type="radio"
                  name="parser"
                  checked={form.parser === p.kind}
                  onChange={() => set({ parser: p.kind })}
                  className="mt-0.5 accent-[var(--color-fg)]"
                />
                <span>
                  <span className="block text-[13px] text-fg">{p.label}</span>
                  <span className="block text-xs leading-4 text-fg-3">{p.desc}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <label className="block space-y-1">
          {label("API 키 환경 변수 (선택)")}
          <input
            value={form.envKeys ?? ""}
            spellCheck={false}
            onChange={(e) => set({ envKeys: e.target.value })}
            placeholder="MY_API_KEY, OTHER_TOKEN"
            aria-invalid={badEnv.length > 0}
            className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans")}
          />
          <span className={clsx("block text-xs", badEnv.length ? "text-danger-fg" : "text-fg-3")}>
            {badEnv.length
              ? `올바르지 않은 이름: ${badEnv.join(", ")} (영문·숫자·밑줄만)`
              : "쉼표로 구분. 값은 저장 후 'API 키' 탭에서 넣으며, 이 에이전트를 실행할 때만 전달됩니다."}
          </span>
        </label>

        <div className="grid grid-cols-2 gap-4">
          <label className="block space-y-1">
            {label("설치 명령 (선택)")}
            <input
              value={form.install ?? ""}
              spellCheck={false}
              onChange={(e) => set({ install: e.target.value })}
              placeholder="예: npm install -g my-cli"
              className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans")}
            />
          </label>
          <fieldset className="space-y-1">
            <legend className="mb-1 text-xs text-fg-2">색</legend>
            <div className="flex h-8 items-center gap-2">
              {CUSTOM_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`색 ${c}`}
                  aria-pressed={form.color === c}
                  onClick={() => set({ color: c })}
                  style={{ background: c }}
                  className={clsx("size-5 rounded-[5px]", form.color === c && "outline-2 outline-offset-2 outline-fg")}
                />
              ))}
            </div>
          </fieldset>
        </div>

        <div className="space-y-1.5">
          <span className="flex items-center gap-2 text-xs text-fg-2">
            실행될 명령
            <span className="flex items-center gap-1.5 text-fg-3">
              <AgentTip color={form.color} size={8} />
              {form.name.trim() || "새 에이전트"}
            </span>
          </span>
          <pre className={wellClass}>
            <PreviewLine line={preview.line} />
          </pre>
          {preview.stdin && <p className="text-xs text-fg-3">질문은 표준 입력(stdin)으로 전달합니다.</p>}
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-5 py-3">
        {tried && !valid && (
          <span className="mr-auto text-xs text-danger-fg">
            {badEnv.length ? "환경 변수 이름을 고쳐 주세요." : "이름과 실행 명령은 필수입니다."}
          </span>
        )}
        <Button variant="ghost" onClick={onDone}>
          취소
        </Button>
        <Button variant="primary" onClick={submit}>
          {initial ? "저장" : "에이전트 추가"}
        </Button>
      </div>
    </div>
  );
}

type Filter = "all" | "installed" | "missing" | "custom";

function AgentsPane() {
  const agents = useAgents();
  const settings = useApp((s) => s.settings);
  const statuses = useApp((s) => s.statuses);
  const focus = useApp((s) => s.settingsFocus);
  const detecting = useApp((s) => s.detecting);
  const detect = useApp((s) => s.detect);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState<string | null>(focus);
  const [editing, setEditing] = useState<CustomAgent | "new" | null>(null);

  useEffect(() => setExpanded(focus), [focus]);

  const sorted = useMemo(() => {
    const rank = (a: AgentDef) => {
      const installed = statuses[a.id]?.installed === true;
      const group = installed && isEnabled({ settings, statuses }, a) ? 0 : installed ? 1 : 2;
      return group * 10 + (a.verified ? 0 : a.custom ? 1 : 2);
    };
    return agents
      .map((a, i) => ({ a, i }))
      .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
      .map((x) => x.a);
  }, [agents, settings, statuses]);

  const counts = {
    all: agents.length,
    installed: agents.filter((a) => statuses[a.id]?.installed).length,
    missing: agents.filter((a) => statuses[a.id]?.installed === false).length,
    custom: agents.filter((a) => a.custom).length,
  };
  const needle = q.trim().toLowerCase();
  const list = sorted.filter((a) => {
    if (filter === "installed" && !statuses[a.id]?.installed) return false;
    if (filter === "missing" && statuses[a.id]?.installed !== false) return false;
    if (filter === "custom" && !a.custom) return false;
    return !needle || `${a.name} ${a.program} ${a.vendor}`.toLowerCase().includes(needle);
  });

  if (editing) {
    return (
      <CustomForm
        key={editing === "new" ? "new" : editing.id}
        initial={editing === "new" ? undefined : editing}
        prefill={editing === "new" ? q.trim() || undefined : undefined}
        onDone={() => setEditing(null)}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center gap-3 border-b border-line pr-3.5 pl-5">
        <div className="relative w-52">
          <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-fg-3" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="에이전트 검색"
            placeholder="이름·명령어 검색"
            data-autofocus
            className={clsx(fieldClass, "pl-8")}
          />
        </div>
        <Segmented
          label="필터"
          value={filter}
          onChange={setFilter}
          options={(
            [
              ["all", "전체"],
              ["installed", "설치됨"],
              ["missing", "미설치"],
              ["custom", "커스텀"],
            ] as const
          ).map(([k, label]) => ({
            value: k,
            label: (
              <>
                {label}
                <span className="text-fg-3 tabular-nums">{counts[k]}</span>
              </>
            ),
          }))}
        />
        <span className="ml-auto" />
        <IconButton label="설치된 에이전트 다시 찾기" className="size-8" onClick={() => void detect()} disabled={detecting}>
          <RefreshCw className={clsx(detecting && "animate-spin")} />
        </IconButton>
        <Button onClick={() => setEditing("new")}>
          <Plus className="size-4" />
          커스텀 에이전트
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {list.length ? (
          list.map((def) => (
            <AgentRow
              key={def.id}
              def={def}
              expanded={expanded === def.id}
              onToggleExpand={() => setExpanded((e) => (e === def.id ? null : def.id))}
              onEdit={() => setEditing(settings.custom.find((c) => c.id === def.id) ?? null)}
            />
          ))
        ) : (
          <div className="flex flex-col items-center gap-3 py-16 text-center">
            <p className="text-[13px] text-fg-2">
              {needle ? `'${q.trim()}'와 일치하는 에이전트가 없습니다.` : "이 필터에 해당하는 에이전트가 없습니다."}
            </p>
            <Button onClick={() => setEditing("new")}>
              <Plus className="size-4" />
              커스텀 에이전트로 추가
            </Button>
          </div>
        )}
      </div>
      <p className="shrink-0 border-t border-line px-5 py-2.5 text-xs leading-5 text-fg-3">
        스위치를 켠 에이전트만 전송창에 나타납니다. 미검증 프리셋은 버전에 따라 플래그가 다를 수 있으니 상세 설정의 추가
        인자로 맞추세요.
      </p>
    </div>
  );
}

function KeysPane() {
  const agents = useAgents();
  const settings = useApp((s) => s.settings);
  const statuses = useApp((s) => s.statuses);
  const [all, setAll] = useState(false);
  // 기본은 전송창에 보이는 에이전트가 쓰는 변수만. '모두 보기'로 16종 전체.
  const shown = all ? agents : agents.filter((a) => isEnabled({ settings, statuses }, a));
  const catalog = envCatalog(shown);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-1.5 border-b border-line px-6 pt-5 pb-4">
        <div className="flex items-center gap-3">
          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">API 키</h3>
          <span className="flex-1" />
          <label className="flex items-center gap-2 text-xs text-fg-2">
            <Switch checked={all} onChange={setAll} label="모든 에이전트의 변수 보기" />
            모든 에이전트
          </label>
        </div>
        <p className="max-w-[70ch] text-[13px] leading-5 text-fg-3">
          키는 이 PC의 OS 자격 증명 저장소(Windows 자격 증명 관리자)에 저장되고, 그 키를 쓰는 에이전트를 실행할 때만 환경
          변수로 전달됩니다. 비워 두면 각 CLI 의 로그인 상태나 시스템 환경 변수를 그대로 씁니다.
        </p>
      </div>
      <div className="min-h-0 flex-1 divide-y divide-line overflow-y-auto px-6">
        {catalog.length ? (
          catalog.map(({ spec, agents: users }) => <SecretField key={spec.name} spec={spec} agents={users} />)
        ) : (
          <p className="py-10 text-center text-[13px] text-fg-3">표시 중인 에이전트가 쓰는 API 키가 없습니다.</p>
        )}
      </div>
    </div>
  );
}

function PermissionPane() {
  const permission = useApp((s) => s.settings.permission);
  const setPermission = useApp((s) => s.setPermission);
  // 상단 권한 메뉴에서 '전체 자동 승인'을 골라 들어왔으면 확인 단계부터 보여 준다.
  const focus = useApp((s) => s.settingsFocus);
  const [pending, setPending] = useState(() => focus === "full" && permission !== "full");
  const [ack, setAck] = useState(false);
  // 커스텀 에이전트는 권한 단계를 인자로 바꾸지 않는다 (템플릿 그대로).
  const shown = PRESETS;

  const option = (k: Permission, danger?: boolean) => {
    const item = PERMISSIONS[k];
    // 확인 대기 중엔 '전체 자동 승인'만 선택된 것으로 보인다 (적용은 확인 후).
    const checked = pending ? k === "full" : permission === k;
    return (
      <label
        className={clsx(
          "flex cursor-pointer items-start gap-3 rounded-lg px-3.5 py-3",
          checked ? (danger ? "bg-danger/12" : "bg-raised-2") : danger ? "hover:bg-danger/8" : "hover:bg-raised",
        )}
      >
        <input
          type="radio"
          name="permission"
          checked={checked}
          onChange={() => {
            if (k === "full") {
              setPending(true);
              setAck(false);
            } else {
              setPending(false);
              setPermission(k);
            }
          }}
          className="mt-1 accent-[var(--color-fg)]"
        />
        <span className={clsx("mt-0.5 [&_svg]:size-4", item.tone)}>{item.icon}</span>
        <span className="min-w-0">
          <span className="block text-[13px] font-medium text-fg">
            {item.label}
            {k === "safe" && <span className="font-normal text-fg-3"> (기본)</span>}
          </span>
          <span className="block text-xs leading-5 text-fg-3">{item.desc}</span>
        </span>
      </label>
    );
  };

  return (
    <div className="h-full overflow-y-auto px-6 pt-5 pb-6">
      <div className="max-w-2xl space-y-3">
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">권한</h3>
        <p className="text-[13px] leading-5 text-fg-3">
          모든 에이전트에 같은 단계가 적용됩니다. 각 CLI 의 해당 플래그로 바뀌어 전달됩니다.
        </p>
        <div className="-mx-3.5 space-y-1 pt-1">
          {option("safe")}
          {option("edit")}
          <div className="mx-3.5 my-2 border-t border-line" />
          {option("full", true)}
        </div>

        {pending && permission !== "full" && (
          <div className="space-y-3 rounded-lg bg-danger/10 p-4">
            <p className="flex gap-2 text-[13px] leading-5 text-danger-fg">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" />
              모든 에이전트가 파일 삭제·명령 실행을 포함한 모든 작업을 확인 없이 수행합니다. 작업 폴더 밖의 파일도 바뀔 수
              있습니다. 신뢰하는 폴더에서만 쓰세요.
            </p>
            <label className="flex items-center gap-2 text-[13px] text-fg">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="accent-[var(--color-danger)]" />
              이해했습니다
            </label>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setPending(false)}>
                취소
              </Button>
              <Button
                variant="danger"
                disabled={!ack}
                onClick={() => {
                  setPermission("full");
                  setPending(false);
                }}
              >
                전체 자동 승인 켜기
              </Button>
            </div>
          </div>
        )}

        <details className="group pt-2">
          <summary className="cursor-pointer text-[13px] text-fg-2 hover:text-fg">에이전트별 적용 플래그 보기</summary>
          <table className="mt-3 w-full text-left text-xs">
            <thead className="text-fg-3">
              <tr className="border-b border-line">
                <th className="py-1.5 font-normal">에이전트</th>
                <th className="py-1.5 font-normal">편집 허용</th>
                <th className="py-1.5 font-normal">전체 자동 승인</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((a) => (
                <tr key={a.id} className="border-b border-line">
                  <td className="py-1.5 pr-3 text-fg-2">{a.name}</td>
                  {(["edit", "full"] as const).map((p) => (
                    <td key={p} className="py-1.5 pr-3 font-mono text-[12px] text-fg-2">
                      {permissionFlags(a, p) || <span className="font-sans text-fg-4">없음</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      </div>
    </div>
  );
}

export function SettingsDialog() {
  const tab = useApp((s) => s.settingsTab);
  const openSettings = useApp((s) => s.openSettings);
  const agentCount = useAgents().length;
  const storedCount = useApp((s) => Object.values(s.secrets).filter((x) => x.stored).length);
  const refreshSecrets = useApp((s) => s.refreshSecrets);
  const close = () => openSettings(null);
  useEffect(() => {
    if (tab) void refreshSecrets();
  }, [tab, refreshSecrets]);

  const nav: [SettingsTab, string, ReactNode][] = [
    ["agents", "에이전트", <span key="n" className="text-fg-3 tabular-nums">{agentCount}</span>],
    ["keys", "API 키", storedCount ? <span key="k" className="text-fg-3 tabular-nums">{storedCount}</span> : null],
    ["permission", "권한", null],
  ];

  return (
    <Dialog
      open={tab !== null}
      onClose={close}
      labelledBy="settings-title"
      className="grid h-[min(720px,calc(100vh-48px))] w-[min(1000px,calc(100vw-48px))] grid-cols-[180px_1fr]"
    >
      <nav className="flex flex-col gap-0.5 border-r border-line bg-chassis p-2.5">
        <h2 id="settings-title" className="px-2.5 pt-2 pb-3 text-[17px] font-semibold tracking-[-0.01em] text-fg">
          설정
        </h2>
        {nav.map(([k, label, extra]) => (
          <button
            key={k}
            type="button"
            aria-current={tab === k ? "page" : undefined}
            onClick={() => openSettings(k)}
            className={clsx(
              "flex h-8 items-center justify-between rounded-md px-2.5 text-[13px]",
              tab === k ? "bg-raised font-medium text-fg" : "text-fg-2 hover:bg-raised/60 hover:text-fg",
            )}
          >
            {label}
            {extra}
          </button>
        ))}
        <span className="mt-auto" />
        <Button variant="ghost" onClick={close} className="justify-start">
          <X className="size-4" />
          닫기
        </Button>
      </nav>
      <div className="min-h-0 min-w-0">
        {tab === "permission" ? <PermissionPane /> : tab === "keys" ? <KeysPane /> : <AgentsPane />}
      </div>
    </Dialog>
  );
}
