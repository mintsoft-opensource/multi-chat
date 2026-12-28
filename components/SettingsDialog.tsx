"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowLeft,
  ChevronDown,
  CircleCheck,
  CircleX,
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
  honorsPermission,
  installCommand,
  splitArgs,
  validEnvName,
  type AgentDef,
  type CustomAgent,
  type ParserKind,
} from "@/lib/agents";
import { detectAgents, openExternal, pickFile } from "@/lib/bridge";
import { intlLocale, rich, t as tr, useT, type LanguagePref, type MessageKey } from "@/lib/i18n";
import { splitDirsForFlag } from "@/lib/projects";
import { isEnabled, useAgents, useApp, useEnabledAgents, type SettingsTab } from "@/lib/store";
import type { Permission } from "@/lib/tools";
import { useUpdate } from "@/lib/update";
import { SecretField } from "./SecretField";
import { PERMISSIONS } from "./TopBar";
import { AgentTip, AppMark, Badge, Button, Dialog, IconButton, Segmented, Switch, fieldClass } from "./ui";

/** 명령 미리보기 등 한 단계 가라앉은 mono 블록. */
const wellClass =
  "rounded-lg bg-chassis px-3 py-2 font-mono text-[12.5px] leading-5 whitespace-pre-wrap break-all text-fg-2";

const quote = (a: string) => (/[\s"]/.test(a) || a === "" ? `"${a.replace(/"/g, '\\"')}"` : a);

/** 실제로 실행될 명령 한 줄. */
function commandPreview(
  def: AgentDef,
  opts: { model?: string; extraArgs?: string; permission: Permission; addDirs?: string[]; env?: string[] },
) {
  const built = def.build({
    prompt: `<${tr("settings.phPrompt")}>`,
    sessionId: null,
    model: opts.model?.trim() || null,
    permission: opts.permission,
    extraArgs: splitArgs(opts.extraArgs ?? ""),
    addDirs: splitDirsForFlag(def.addDirFlag, opts.addDirs ?? []).flagged,
    env: opts.env,
  });
  return { line: [def.program, ...built.args].map(quote).join(" "), stdin: built.stdin != null };
}

/** 명령 미리보기 한 줄. 자리표시(<질문>·<명령>)는 mono 가 아니라 본문 서체로 보인다. */
function PreviewLine({ line }: { line: string }) {
  const t = useT();
  const marks = [`<${t("settings.phPrompt")}>`, `<${t("settings.phCommand")}>`];
  return (
    <>
      {line.split(/(<[^<>\s]+>)/).map((part, i) =>
        marks.includes(part) ? (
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
    def.build({ prompt: `<${tr("settings.phPrompt")}>`, sessionId: null, model: null, permission: perm, extraArgs: [] })
      .args;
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
  const t = useT();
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
        {saved && <span className="text-ok">{t("secret.saved")}</span>}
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
  const t = useT();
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
  const preview = commandPreview(def, {
    model: prefs.model,
    extraArgs: prefs.extraArgs,
    permission,
    addDirs,
    env: storedEnv,
  });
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
          <p className="text-xs text-fg-3">{t("settings.keysNote")}</p>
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
          label={t("info.model")}
          value={prefs.model ?? ""}
          placeholder={
            def.modelHint ? t("settings.modelDefaultEg", { hint: def.modelHint }) : t("settings.modelDefault")
          }
          onCommit={(model) => setAgentPrefs(def.id, { model })}
        />
        <CommitField
          label={t("settings.exePath")}
          value={prefs.path ?? ""}
          mono
          placeholder={status?.path ?? t("settings.searchPath", { program: def.program })}
          onCommit={setPath}
          trailing={
            <IconButton
              label={t("settings.browse")}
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
        label={t("settings.extraArgs")}
        value={prefs.extraArgs ?? ""}
        mono
        placeholder="--max-turns 5"
        hint={t("settings.extraArgsHint")}
        onCommit={(extraArgs) => setAgentPrefs(def.id, { extraArgs })}
      />
      <div className="space-y-1.5">
        <span className="text-xs text-fg-2">{t("settings.preview")}</span>
        <pre className={clsx(wellClass, "overflow-x-auto")}>
          <PreviewLine line={preview.line} />
        </pre>
        {preview.stdin && <p className="text-xs text-fg-3">{t("settings.stdin")}</p>}
      </div>
      <div className="flex items-center gap-2">
        {def.homepage && (
          <Button size="sm" variant="ghost" onClick={() => void openExternal(def.homepage!)}>
            <ExternalLink className="size-3.5" />
            {t("install.homepage")}
          </Button>
        )}
        {def.custom && (
          <>
            <span className="ml-auto" />
            {confirmDelete ? (
              <>
                <span className="text-xs text-danger-fg">{t("settings.confirmDelete", { name: def.name })}</span>
                <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                  {t("common.cancel")}
                </Button>
                <Button size="sm" variant="danger" onClick={() => removeCustom(def.id)}>
                  {t("settings.delete")}
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" onClick={onEdit}>
                  <Pencil className="size-3.5" />
                  {t("settings.edit")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)}>
                  <Trash2 className="size-3.5" />
                  {t("settings.delete")}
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
  const t = useT();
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
        {t("install.installing")}
      </span>
    );
  else if (!status) state = <span className="text-xs text-fg-3">{t("settings.checking")}</span>;
  else if (status.installed)
    state = (
      <span className="truncate font-mono text-[12px] text-fg-2 tabular-nums" title={status.path ?? undefined}>
        {status.version ? (status.version.match(/\d+\.\d+[\w.-]*/)?.[0] ?? status.version) : t("settings.installed")}
      </span>
    );
  else state = <span className="text-xs text-fg-3">{t("settings.notInstalled")}</span>;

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
          label={t("settings.showInComposer", { name: def.name })}
        />
        <AgentTip color={def.color} hollow={status?.installed === false} className="ml-1" />
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            className={clsx(
              "truncate text-[13.5px] font-medium",
              status?.installed === false ? "text-fg-2" : "text-fg",
            )}
          >
            {def.name}
          </span>
          <span className="truncate text-xs text-fg-3">{def.vendor}</span>
          {def.custom ? (
            <Badge>{t("agents.custom")}</Badge>
          ) : def.verified ? (
            <span
              className="inline-flex shrink-0 items-center gap-1 text-xs text-fg-3"
              title={t("settings.verifiedTitle")}
            >
              <ShieldCheck className="size-3.5" />
              {t("settings.verified")}
            </span>
          ) : (
            <span className="shrink-0 text-xs text-fg-3" title={t("settings.unverifiedTitle")}>
              {t("settings.unverified")}
            </span>
          )}
        </div>
        <div className="w-28 text-right">{state}</div>
        <div className="flex w-[112px] items-center justify-end gap-1">
          {install?.status === "running" && (
            <Button size="sm" variant="ghost" onClick={() => openInstall(def.id)}>
              {t("settings.viewProgress")}
            </Button>
          )}
          {status?.installed === false && install?.status !== "running" && (
            <Button
              size="sm"
              variant="ghost"
              aria-label={`${def.name} — ${cmd ? t("common.install") : t("settings.howTo")}`}
              onClick={() => openInstall(def.id)}
            >
              {cmd ? (
                <>
                  <Download className="size-3.5" />
                  {t("common.install")}
                </>
              ) : (
                t("settings.howTo")
              )}
            </Button>
          )}
          <IconButton
            label={`${def.name} — ${expanded ? t("common.collapse") : t("settings.details")}`}
            onClick={onToggleExpand}
            aria-expanded={expanded}
          >
            <ChevronDown className={clsx("transition-transform duration-150", expanded && "rotate-180")} />
          </IconButton>
        </div>
      </div>
      {expanded && <AgentDetail def={def} onEdit={onEdit} />}
    </>
  );
}

/** 이름(label)이 사전 키가 아니면 형식 이름 그대로 보인다. */
const PARSERS: { kind: ParserKind; label: string; key?: MessageKey; desc: MessageKey }[] = [
  { kind: "text", label: "", key: "custom.parserText", desc: "custom.parserTextDesc" },
  { kind: "claude", label: "Claude stream-json", desc: "custom.parserClaudeDesc" },
  { kind: "codex", label: "Codex JSON", desc: "custom.parserCodexDesc" },
  { kind: "gemini", label: "Gemini stream-json", desc: "custom.parserGeminiDesc" },
];

function CustomForm({ initial, prefill, onDone }: { initial?: CustomAgent; prefill?: string; onDone: () => void }) {
  const t = useT();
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
  const [check, setCheck] = useState<{ state: "idle" | "checking" | "ok" | "missing"; text?: string }>({
    state: "idle",
  });
  const [tried, setTried] = useState(false);
  const set = (patch: Partial<CustomAgent>) => setForm((f) => ({ ...f, ...patch }));
  const def = customToDef({
    ...form,
    name: form.name || t("custom.newAgent"),
    program: form.program || `<${t("settings.phCommand")}>`,
  });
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
        <IconButton label={t("custom.back")} onClick={onDone}>
          <ArrowLeft />
        </IconButton>
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">
          {initial ? t("custom.editTitle") : t("custom.addTitle")}
        </h3>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
        <div className="grid grid-cols-2 gap-4">
          <label className="block space-y-1">
            {label(t("custom.name"), true)}
            <input
              value={form.name}
              data-autofocus
              onChange={(e) => set({ name: e.target.value })}
              placeholder={t("custom.namePh")}
              aria-invalid={tried && !form.name.trim()}
              className={fieldClass}
            />
            {tried && !form.name.trim() && (
              <span className="block text-xs text-danger-fg">{t("custom.nameRequired")}</span>
            )}
          </label>
          <label className="block space-y-1">
            {label(t("custom.program"), true)}
            <span className="flex gap-1.5">
              <input
                value={form.program}
                spellCheck={false}
                onChange={(e) => set({ program: e.target.value })}
                onBlur={() => void verify()}
                placeholder={t("custom.programPh")}
                aria-invalid={tried && !form.program.trim()}
                className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans")}
              />
              <IconButton
                label={t("settings.browse")}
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
              <span className="block min-h-4 text-xs text-danger-fg">{t("custom.programRequired")}</span>
            ) : (
              <span
                className={clsx(
                  "block min-h-4 truncate text-xs",
                  check.state === "ok" ? "text-fg-2" : check.state === "missing" ? "text-warn" : "text-fg-3",
                )}
              >
                {check.state === "checking" && t("custom.checking")}
                {check.state === "ok" && t("custom.found", { path: check.text ?? "" })}
                {check.state === "missing" && t("custom.notFound")}
              </span>
            )}
          </label>
        </div>

        <label className="block space-y-1">
          {label(t("custom.args"))}
          <input
            value={form.argsTemplate}
            spellCheck={false}
            onChange={(e) => set({ argsTemplate: e.target.value })}
            placeholder={t("custom.argsPh")}
            className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans")}
          />
          <span className="flex items-center gap-1.5 pt-0.5 text-xs text-fg-3">
            {["{prompt}", "{model}"].map((token) => (
              <button
                key={token}
                type="button"
                onClick={() => set({ argsTemplate: `${form.argsTemplate.trim()} ${token}`.trim() })}
                className="rounded bg-raised px-1.5 py-0.5 font-mono text-[12px] text-fg-2 hover:bg-raised-2 hover:text-fg"
              >
                + {token}
              </button>
            ))}
            <span className="ml-1">
              {rich("custom.argsHint", { token: <code className="font-mono">{"{prompt}"}</code> })}
            </span>
          </span>
        </label>

        <fieldset className="space-y-1.5">
          <legend className="mb-1 text-xs text-fg-2">{t("custom.parser")}</legend>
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
                  <span className="block text-[13px] text-fg">{p.key ? t(p.key) : p.label}</span>
                  <span className="block text-xs leading-4 text-fg-3">{t(p.desc)}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <label className="block space-y-1">
          {label(t("custom.envKeys"))}
          <input
            value={form.envKeys ?? ""}
            spellCheck={false}
            onChange={(e) => set({ envKeys: e.target.value })}
            placeholder="MY_API_KEY, OTHER_TOKEN"
            aria-invalid={badEnv.length > 0}
            className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans")}
          />
          <span className={clsx("block text-xs", badEnv.length ? "text-danger-fg" : "text-fg-3")}>
            {badEnv.length ? t("custom.envBad", { names: badEnv.join(", ") }) : t("custom.envHint")}
          </span>
        </label>

        <div className="grid grid-cols-2 gap-4">
          <label className="block space-y-1">
            {label(t("custom.install"))}
            <input
              value={form.install ?? ""}
              spellCheck={false}
              onChange={(e) => set({ install: e.target.value })}
              placeholder={t("custom.installPh")}
              className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans")}
            />
          </label>
          <fieldset className="space-y-1">
            <legend className="mb-1 text-xs text-fg-2">{t("custom.color")}</legend>
            <div className="flex h-8 items-center gap-2">
              {CUSTOM_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={t("custom.colorAria", { color: c })}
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
            {t("custom.willRun")}
            <span className="flex items-center gap-1.5 text-fg-3">
              <AgentTip color={form.color} size={8} />
              {form.name.trim() || t("custom.newAgent")}
            </span>
          </span>
          <pre className={wellClass}>
            <PreviewLine line={preview.line} />
          </pre>
          {preview.stdin && <p className="text-xs text-fg-3">{t("settings.stdin")}</p>}
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-5 py-3">
        {tried && !valid && (
          <span className="mr-auto text-xs text-danger-fg">
            {badEnv.length ? t("custom.fixEnv") : t("custom.required")}
          </span>
        )}
        <Button variant="ghost" onClick={onDone}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" onClick={submit}>
          {initial ? t("common.save") : t("custom.add")}
        </Button>
      </div>
    </div>
  );
}

type Filter = "all" | "installed" | "missing" | "custom";

function AgentsPane() {
  const t = useT();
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
            aria-label={t("settings.searchAgents")}
            placeholder={t("settings.searchPh")}
            data-autofocus
            className={clsx(fieldClass, "pl-8")}
          />
        </div>
        <Segmented
          label={t("settings.filter")}
          value={filter}
          onChange={setFilter}
          options={(
            [
              ["all", t("settings.filterAll")],
              ["installed", t("settings.installed")],
              ["missing", t("settings.notInstalled")],
              ["custom", t("agents.custom")],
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
        <IconButton
          label={t("settings.redetect")}
          className="size-8"
          onClick={() => void detect()}
          disabled={detecting}
        >
          <RefreshCw className={clsx(detecting && "animate-spin")} />
        </IconButton>
        <Button onClick={() => setEditing("new")}>
          <Plus className="size-4" />
          {t("settings.customAgent")}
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
              {needle ? t("settings.noMatch", { q: q.trim() }) : t("settings.noFilterMatch")}
            </p>
            <Button onClick={() => setEditing("new")}>
              <Plus className="size-4" />
              {t("settings.addAsCustom")}
            </Button>
          </div>
        )}
      </div>
      <p className="shrink-0 border-t border-line px-5 py-2.5 text-xs leading-5 text-fg-3">
        {t("settings.agentsFootnote")}
      </p>
    </div>
  );
}

const CREDENTIAL_STORE: Record<string, MessageKey> = {
  macos: "settings.storeMac",
  windows: "settings.storeWindows",
};

function KeysPane() {
  const t = useT();
  const platform = useApp((s) => s.platform);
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
          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">{t("settings.tabKeys")}</h3>
          <span className="flex-1" />
          <label className="flex items-center gap-2 text-xs text-fg-2">
            <Switch checked={all} onChange={setAll} label={t("settings.allAgentsAria")} />
            {t("settings.allAgents")}
          </label>
        </div>
        <p className="max-w-[70ch] text-[13px] leading-5 text-fg-3">{t("settings.keysIntro", { store: t(CREDENTIAL_STORE[platform] ?? "settings.storeLinux") })}
        </p>
      </div>
      <div className="min-h-0 flex-1 divide-y divide-line overflow-y-auto px-6">
        {catalog.length ? (
          catalog.map(({ spec, agents: users }) => <SecretField key={spec.name} spec={spec} agents={users} />)
        ) : (
          <p className="py-10 text-center text-[13px] text-fg-3">{t("settings.noKeys")}</p>
        )}
      </div>
    </div>
  );
}

function PermissionPane() {
  const t = useT();
  const permission = useApp((s) => s.settings.permission);
  const setPermission = useApp((s) => s.setPermission);
  // 상단 권한 메뉴에서 '전체 자동 승인'을 골라 들어왔으면 확인 단계부터 보여 준다.
  const focus = useApp((s) => s.settingsFocus);
  const [pending, setPending] = useState(() => focus === "full" && permission !== "full");
  const [ack, setAck] = useState(false);
  // 커스텀 에이전트는 권한 단계를 인자로 바꾸지 않는다 (템플릿 그대로).
  const shown = PRESETS;
  // 지금 쓰는(표시 중이고 설치된) 에이전트 가운데 권한 단계가 전달되지 않는 것.
  const enabled = useEnabledAgents();
  const statuses = useApp((s) => s.statuses);
  const ignoring = enabled.filter((a) => statuses[a.id]?.installed && !honorsPermission(a));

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
            {t(item.label)}
            {k === "safe" && <span className="font-normal text-fg-3"> {t("settings.default")}</span>}
          </span>
          <span className="block text-xs leading-5 text-fg-3">{t(item.desc)}</span>
        </span>
      </label>
    );
  };

  return (
    <div className="h-full overflow-y-auto px-6 pt-5 pb-6">
      <div className="max-w-2xl space-y-3">
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">{t("settings.tabPermission")}</h3>
        <p className="text-[13px] leading-5 text-fg-3">{t("settings.permIntro")}</p>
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
              {t("settings.fullWarn")}
            </p>
            <label className="flex items-center gap-2 text-[13px] text-fg">
              <input
                type="checkbox"
                checked={ack}
                onChange={(e) => setAck(e.target.checked)}
                className="accent-[var(--color-danger)]"
              />
              {t("settings.understand")}
            </label>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setPending(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                disabled={!ack}
                onClick={() => {
                  setPermission("full");
                  setPending(false);
                }}
              >
                {t("settings.fullEnable")}
              </Button>
            </div>
          </div>
        )}

        {ignoring.length > 0 && (
          <p className="flex gap-2 pt-1 text-[13px] leading-5 break-keep text-fg-2">
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warn" />
            {t("settings.permIgnored", { names: ignoring.map((a) => a.name).join(", ") })}
          </p>
        )}

        <details className="group pt-2">
          <summary className="cursor-pointer text-[13px] text-fg-2 hover:text-fg">{t("settings.flagsSummary")}</summary>
          <table className="mt-3 w-full text-left text-xs">
            <thead className="text-fg-3">
              <tr className="border-b border-line">
                <th className="py-1.5 font-normal">{t("settings.colAgent")}</th>
                <th className="py-1.5 font-normal">{t("perm.edit")}</th>
                <th className="py-1.5 font-normal">{t("perm.full")}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((a) => (
                <tr key={a.id} className="border-b border-line">
                  <td className="py-1.5 pr-3 text-fg-2">{a.name}</td>
                  {!honorsPermission(a) ? (
                    <td colSpan={2} className="py-1.5 pr-3 text-warn">
                      {t("settings.permNotApplied")}
                    </td>
                  ) : (["edit", "full"] as const).map((p) => (
                    <td key={p} className="py-1.5 pr-3 font-mono text-[12px] text-fg-2">
                      {permissionFlags(a, p) || <span className="font-sans text-fg-4">{t("settings.none")}</span>}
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

/** 앱 버전과 업데이트 확인. 확인 결과는 버튼 옆에 그대로 적는다 — 최신인지, 새 버전이 있는지, 확인하지 못했는지. */
const SHORTCUTS: [string, MessageKey][] = [
  ["Mod+L", "about.keyComposer"],
  ["F6", "about.keyPane"],
  ["Mod+K", "about.keySearch"],
  ["Mod+E", "about.keyExport"],
  ["Esc", "about.keyEsc"],
];

function AboutPane() {
  const t = useT();
  const platform = useApp((s) => s.platform);
  const language = useApp((s) => s.settings.language) ?? "auto";
  const setLanguage = useApp((s) => s.setLanguage);
  // 완료 알림은 기본으로 켜져 있다 (설정에 값이 없으면 켬).
  const notify = useApp((s) => s.settings.notify !== false);
  const setNotify = useApp((s) => s.setNotify);
  const version = useUpdate((s) => s.version);
  const info = useUpdate((s) => s.info);
  const check = useUpdate((s) => s.check);
  const checkedAt = useUpdate((s) => s.checkedAt);
  const phase = useUpdate((s) => s.phase);
  const { checkNow, loadVersion, openDialog } = useUpdate.getState();
  useEffect(() => {
    if (!version) void loadVersion();
  }, [version, loadVersion]);
  const installing = phase === "preparing" || phase === "downloading" || phase === "installing";

  let result: ReactNode;
  if (check === "checking")
    result = (
      <span className="flex items-center gap-2 text-fg-2">
        <LoaderCircle aria-hidden className="size-4 animate-spin" />
        {t("about.checking")}
      </span>
    );
  else if (check === "available" && info)
    result = (
      <span className="flex flex-wrap items-center gap-x-3 gap-y-2 text-fg">
        {t("about.available", { version: info.version })}
        <Button size="sm" onClick={() => openDialog(true)}>
          {installing ? t("about.viewProgress") : t("about.seeChanges")}
        </Button>
      </span>
    );
  else if (check === "latest")
    result = (
      <span className="flex items-center gap-2 text-fg">
        <CircleCheck aria-hidden className="size-4 shrink-0 text-ok" />
        {t("about.latest")}
      </span>
    );
  else if (check === "failed")
    result = (
      <span className="flex items-start gap-2 text-danger-fg">
        <CircleX aria-hidden className="mt-0.5 size-4 shrink-0 text-danger" />
        {t("about.failed")}
      </span>
    );
  else if (check === "unsupported") result = <span className="text-fg-2">{t("about.unsupported")}</span>;
  else result = null;

  return (
    <div className="h-full overflow-y-auto px-6 pt-5 pb-6">
      <div className="max-w-2xl">
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">{t("settings.tabAbout")}</h3>
        <div className="mt-4 flex items-center gap-3.5">
          {/* AppMark 의 기본 크기(22px)보다 크게 — 자식 선택자로 덮는다 */}
          <span className="shrink-0 [&>svg]:size-11">
            <AppMark />
          </span>
          <div className="min-w-0">
            <p className="text-[15px] font-semibold text-fg">Multi Chat</p>
            <p className="mt-0.5 text-[13px] text-fg-3">
              {rich("about.version", {
                version: (
                  <span className="font-mono text-[12.5px] text-fg-2 tabular-nums">
                    {version ?? t("settings.checking")}
                  </span>
                ),
              })}
            </p>
          </div>
        </div>

        <h4 className="mt-8 text-[13px] font-semibold text-fg">{t("about.language")}</h4>
        <p className="mt-1.5 text-[13px] leading-5 break-keep text-fg-3">{t("about.languageNote")}</p>
        <div className="mt-4 flex">
          <Segmented<LanguagePref>
            label={t("about.language")}
            value={language}
            onChange={setLanguage}
            options={[
              { value: "auto", label: t("about.languageAuto") },
              { value: "ko", label: <span lang="ko">한국어</span> },
              { value: "en", label: <span lang="en">English</span> },
            ]}
          />
        </div>

        <h4 className="mt-8 text-[13px] font-semibold text-fg">{t("about.notify")}</h4>
        <p className="mt-1.5 text-[13px] leading-5 break-keep text-fg-3">{t("about.notifyNote")}</p>
        {/* 글을 눌러도 켜고 끌 수 있게 label 로 묶는다 (스위치의 이름은 같은 글이다). */}
        <label className="mt-4 flex w-fit cursor-pointer items-center gap-3">
          <Switch checked={notify} onChange={setNotify} label={t("about.notifyLabel")} />
          <span className="text-[13px] leading-5 break-keep text-fg">{t("about.notifyLabel")}</span>
        </label>

        <h4 className="mt-8 text-[13px] font-semibold text-fg">{t("about.keys")}</h4>
        <dl className="mt-3 grid w-fit grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 text-[13px] leading-5">
          {SHORTCUTS.map(([keys, label]) => (
            <div key={keys} className="contents">
              <dt className="font-mono text-[12.5px] text-fg-2">
                {keys.replace("Mod+", platform === "macos" ? "⌘" : "Ctrl+")}
              </dt>
              <dd className="text-fg-3">{t(label)}</dd>
            </div>
          ))}
        </dl>

        <h4 className="mt-8 text-[13px] font-semibold text-fg">{t("about.update")}</h4>
        <p className="mt-1.5 text-[13px] leading-5 break-keep text-fg-3">{t("about.updateNote")}</p>
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-3">
          <Button disabled={check === "checking" || installing} onClick={() => void checkNow(true)}>
            <RefreshCw className={clsx("size-3.5", check === "checking" && "animate-spin")} />
            {t("about.check")}
          </Button>
          <div role="status" aria-live="polite" className="min-w-0 text-[13px] leading-5">
            {result}
          </div>
        </div>
        {checkedAt != null && check !== "checking" && (
          <p className="mt-3 text-xs text-fg-3 tabular-nums">
            {t("about.lastChecked", {
              time: new Intl.DateTimeFormat(intlLocale(), { hour: "numeric", minute: "2-digit" }).format(checkedAt),
            })}
          </p>
        )}
      </div>
    </div>
  );
}

export function SettingsDialog() {
  const t = useT();
  const tab = useApp((s) => s.settingsTab);
  const openSettings = useApp((s) => s.openSettings);
  const agentCount = useAgents().length;
  const storedCount = useApp((s) => Object.values(s.secrets).filter((x) => x.stored).length);
  const refreshSecrets = useApp((s) => s.refreshSecrets);
  const newVersion = useUpdate((s) => s.info?.version);
  const close = () => openSettings(null);
  useEffect(() => {
    if (tab) void refreshSecrets();
  }, [tab, refreshSecrets]);

  const nav: [SettingsTab, string, ReactNode][] = [
    [
      "agents",
      t("settings.tabAgents"),
      <span key="n" className="text-fg-3 tabular-nums">
        {agentCount}
      </span>,
    ],
    [
      "keys",
      t("settings.tabKeys"),
      storedCount ? (
        <span key="k" className="text-fg-3 tabular-nums">
          {storedCount}
        </span>
      ) : null,
    ],
    ["permission", t("settings.tabPermission"), null],
    [
      "about",
      t("settings.tabAbout"),
      newVersion ? (
        <span key="u" className="text-xs text-fg-3">
          {t("topbar.newVersion")}
        </span>
      ) : null,
    ],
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
          {t("common.settings")}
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
          {t("common.close")}
        </Button>
      </nav>
      <div className="min-h-0 min-w-0">
        {tab === "about" ? (
          <AboutPane />
        ) : tab === "permission" ? (
          <PermissionPane />
        ) : tab === "keys" ? (
          <KeysPane />
        ) : (
          <AgentsPane />
        )}
      </div>
    </Dialog>
  );
}
