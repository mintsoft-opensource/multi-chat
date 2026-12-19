"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { CircleCheck, CircleX, ExternalLink, LoaderCircle, TriangleAlert } from "lucide-react";
import { installCommand } from "@/lib/agents";
import { openExternal } from "@/lib/bridge";
import { rich, t as tr, useT } from "@/lib/i18n";
import { findAgent, useApp } from "@/lib/store";
import { useNow } from "@/lib/useNow";
import { BROADCAST_INPUT_ID } from "./Composer";
import { CopyButton } from "./Markdown";
import { AgentTip, Button, Dialog } from "./ui";

const mmss = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/** 설치 출력에서 흔한 실패를 알아본다. 한국어 Windows 의 오류 문구("권한", "인식되지" 등)도 함께 찾는다. */
function hintFor(log: string[]): string | null {
  const text = log.join("\n");
  if (/EACCES|EPERM|permission denied|access is denied|권한/i.test(text)) return tr("install.hintPerm");
  if (
    /(npm|node|pip|curl)\S*.*(not (found|recognized)|인식되지|찾을 수 없)/i.test(text) ||
    /is not recognized/i.test(text)
  )
    return tr("install.hintTool");
  if (/ETIMEDOUT|ENOTFOUND|ECONNRESET|network/i.test(text)) return tr("install.hintNet");
  return null;
}

function CommandBlock({ command }: { command: string }) {
  const t = useT();
  return (
    <div className="flex items-start gap-2 rounded-lg bg-chassis py-2 pr-1.5 pl-3">
      <code className="min-w-0 flex-1 py-0.5 font-mono text-[12.5px] leading-5 break-all text-fg">{command}</code>
      <CopyButton text={command} label={t("install.copyCmd")} />
    </div>
  );
}

function LiveLog({ log }: { log: string[] }) {
  const t = useT();
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log.length]);
  return (
    <pre
      ref={ref}
      aria-live="polite"
      className="h-64 overflow-auto rounded-lg bg-chassis p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap break-all text-fg-2"
    >
      {log.length ? log.join("\n") : t("install.waiting")}
    </pre>
  );
}

export function InstallDialog() {
  const t = useT();
  const id = useApp((s) => s.installDialog);
  const custom = useApp((s) => s.settings.custom);
  const platform = useApp((s) => s.platform);
  const install = useApp((s) => (id ? s.installs[id] : undefined));
  const status = useApp((s) => (id ? s.statuses[id] : undefined));
  const store = useApp.getState();
  const running = install?.status === "running";
  const now = useNow(running, 500);

  const def = id ? findAgent(custom, id) : undefined;
  if (!id || !def) return null;
  const command = installCommand(def, platform);
  const close = () => {
    store.openInstall(null);
    // 끝난 설치 기록은 닫을 때 정리 (진행 중이면 백그라운드로 계속).
    if (install && install.status !== "running") store.clearInstall(id);
  };
  const choosePath = () => {
    close();
    store.openSettings("agents", id);
  };
  const homepage = def.homepage;
  // 되살린 설치는 받아 둔 출력이 없다 — 빈 로그 상자("출력을 기다리는 중")를 보여 주지 않는다.
  const log = install && !(install.restored && !install.log.length) ? <LiveLog log={install.log} /> : null;

  let body: ReactNode;
  let actions: ReactNode;

  if (!install) {
    body = command ? (
      <>
        <p className="text-[13px] text-fg-2">{t("install.willRun")}</p>
        <CommandBlock command={command} />
        {!def.verified && (
          <p className="flex gap-1.5 text-xs leading-5 text-warn">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
            {t("install.unverified")}
          </p>
        )}
      </>
    ) : (
      <p className="text-[13px] leading-5 text-fg-2">{t("install.noCommand")}</p>
    );
    actions = command ? (
      <>
        <Button variant="ghost" onClick={close}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" onClick={() => void store.install(id)} data-autofocus>
          {t("install.run")}
        </Button>
      </>
    ) : (
      <>
        <Button variant="ghost" onClick={choosePath}>
          {t("install.setPath")}
        </Button>
        {homepage && (
          <Button variant="primary" onClick={() => void openExternal(homepage)} data-autofocus>
            <ExternalLink className="size-3.5" />
            {t("install.openHome")}
          </Button>
        )}
      </>
    );
  } else if (install.status === "running" && install.restored) {
    // 이 화면이 다시 그려지기 전에 시작한 설치 — 출력은 이어 받지 못하지만, 실행 id 를 알면 중지할 수 있다.
    body = (
      <>
        <p className="flex items-center gap-2 text-[13px] text-fg">
          <LoaderCircle aria-hidden className="size-4 animate-spin text-fg-2" />
          {t("install.installing")}
        </p>
        <CommandBlock command={install.command} />
        <p className="text-[13px] leading-5 break-keep text-fg-2">{t("install.restored")}</p>
      </>
    );
    actions = (
      <>
        {install.runId && (
          // 이어 받은 설치는 종료 알림이 오지 않는다 — 진행 중 목록에서 사라질 때까지 '중지하는 중'.
          <Button variant="danger" disabled={install.cancelling} onClick={() => store.cancelInstall(id)}>
            {install.cancelling ? t("install.stopping") : t("panel.stop")}
          </Button>
        )}
        <Button variant="primary" onClick={() => store.openInstall(null)} data-autofocus>
          {t("install.closeWait")}
        </Button>
      </>
    );
  } else if (install.status === "running") {
    body = (
      <>
        <div className="flex items-center justify-between text-[13px]">
          <span className="flex items-center gap-2 text-fg">
            <LoaderCircle aria-hidden className="size-4 animate-spin text-fg-2" />
            {t("install.installing")}
          </span>
          <span className="text-fg-3 tabular-nums">{mmss(now - install.startedAt)}</span>
        </div>
        <LiveLog log={install.log} />
        <p className="text-xs leading-[18px] break-keep text-fg-3">{t("install.bgNote")}</p>
      </>
    );
    actions = (
      <>
        <Button variant="danger" onClick={() => store.cancelInstall(id)}>
          {t("panel.stop")}
        </Button>
        <Button variant="primary" onClick={() => store.openInstall(null)} data-autofocus>
          {t("install.background")}
        </Button>
      </>
    );
  } else if (install.status === "done") {
    body = (
      <>
        <p className="flex items-start gap-2 text-[13px] leading-5 text-fg">
          <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" />
          <span>
            {rich("install.done", {
              program: <code className="font-mono text-[12.5px]">{def.program}</code>,
              version: status?.version ?? "",
            })}
          </span>
        </p>
        {log}
      </>
    );
    actions = (
      <>
        <Button variant="ghost" onClick={close}>
          {t("common.close")}
        </Button>
        <Button
          variant="primary"
          data-autofocus
          onClick={() => {
            close();
            window.setTimeout(() => document.getElementById(BROADCAST_INPUT_ID)?.focus(), 0);
          }}
        >
          {t("install.askNow")}
        </Button>
      </>
    );
  } else if (install.status === "missing") {
    body = (
      <>
        <p className="flex items-start gap-2 text-[13px] leading-5 text-warn">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          {t("install.missing")}
        </p>
        {log}
      </>
    );
    actions = (
      <>
        <Button variant="ghost" onClick={choosePath}>
          {t("install.setPathShort")}
        </Button>
        <Button
          variant="primary"
          data-autofocus
          onClick={async () => {
            await store.detect();
            if (useApp.getState().statuses[id]?.installed) {
              store.setAgentPrefs(id, { enabled: true });
              if (!useApp.getState().selected.includes(id)) store.toggleAgent(id);
              close();
            }
          }}
        >
          {t("stage.redetect")}
        </Button>
      </>
    );
  } else {
    const hint = install.status === "error" ? hintFor(install.log) : null;
    body = (
      <>
        <p className="flex items-start gap-2 text-[13px] leading-5 text-danger-fg">
          <CircleX className="mt-0.5 size-4 shrink-0 text-danger" />
          {install.status === "cancelled" ? t("install.cancelled") : t("install.failed", { code: install.code ?? "?" })}
        </p>
        {hint && <p className="text-[13px] leading-5 text-fg-2">{hint}</p>}
        <LiveLog log={install.log} />
      </>
    );
    actions = (
      <>
        <Button variant="ghost" onClick={choosePath}>
          {t("install.setPath")}
        </Button>
        <CopyButton text={install.command} label={t("install.copyCmd")} />
        <Button variant="primary" data-autofocus onClick={() => void store.install(id)}>
          {t("turn.retry")}
        </Button>
      </>
    );
  }

  return (
    <Dialog
      open
      onClose={running ? () => store.openInstall(null) : close}
      labelledBy="install-title"
      className="w-[520px] max-w-full"
    >
      <div className="space-y-4 p-5">
        <div>
          <h2
            id="install-title"
            className="flex items-center gap-2.5 text-[17px] leading-6 font-semibold tracking-[-0.01em] text-fg"
          >
            <AgentTip color={def.color} size={12} />
            {t("install.title", { name: def.name })}
          </h2>
          <p className="mt-1 flex items-center gap-3 text-xs text-fg-3">
            {def.vendor}
            {homepage && (
              <button
                type="button"
                onClick={() => void openExternal(homepage)}
                className="inline-flex items-center gap-1 rounded underline decoration-line-strong underline-offset-4 hover:text-fg"
              >
                {t("install.homepage")}
                <ExternalLink className="size-3" />
              </button>
            )}
          </p>
        </div>
        {body}
        <div className="flex items-center justify-end gap-2 pt-1">{actions}</div>
      </div>
    </Dialog>
  );
}
