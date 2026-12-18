"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { CircleCheck, CircleX, ExternalLink, LoaderCircle, TriangleAlert } from "lucide-react";
import { installCommand } from "@/lib/agents";
import { openExternal } from "@/lib/bridge";
import { findAgent, useApp } from "@/lib/store";
import { useNow } from "@/lib/useNow";
import { BROADCAST_INPUT_ID } from "./Composer";
import { CopyButton } from "./Markdown";
import { AgentTip, Button, Dialog } from "./ui";

const mmss = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

function hintFor(log: string[]): string | null {
  const text = log.join("\n");
  if (/EACCES|EPERM|permission denied|access is denied|권한/i.test(text))
    return "권한 오류입니다. 관리자 권한 터미널에서 같은 명령을 실행하거나, npm 전역 경로를 사용자 폴더로 바꾸세요.";
  if (/(npm|node|pip|curl)\S*.*(not (found|recognized)|인식되지|찾을 수 없)/i.test(text) || /is not recognized/i.test(text))
    return "설치 도구(npm 등)를 찾지 못했습니다. Node.js(https://nodejs.org)를 먼저 설치하고 앱을 다시 시작하세요.";
  if (/ETIMEDOUT|ENOTFOUND|ECONNRESET|network/i.test(text)) return "네트워크 오류입니다. 연결·프록시 설정을 확인하고 다시 시도하세요.";
  return null;
}

function CommandBlock({ command }: { command: string }) {
  return (
    <div className="flex items-start gap-2 rounded-lg bg-chassis py-2 pr-1.5 pl-3">
      <code className="min-w-0 flex-1 py-0.5 font-mono text-[12.5px] leading-5 break-all text-fg">{command}</code>
      <CopyButton text={command} label="명령 복사" />
    </div>
  );
}

function LiveLog({ log }: { log: string[] }) {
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
      {log.length ? log.join("\n") : "출력을 기다리는 중…"}
    </pre>
  );
}

export function InstallDialog() {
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

  let body: ReactNode;
  let actions: ReactNode;

  if (!install) {
    body = command ? (
      <>
        <p className="text-[13px] text-fg-2">아래 명령을 이 PC에서 실행합니다.</p>
        <CommandBlock command={command} />
        {!def.verified && (
          <p className="flex gap-1.5 text-xs leading-5 text-warn">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
            미검증 프리셋입니다. 설치 후 출력 형식이 버전에 따라 다를 수 있습니다.
          </p>
        )}
      </>
    ) : (
      <p className="text-[13px] leading-5 text-fg-2">
        이 운영체제용 자동 설치 명령이 없습니다. 홈페이지 안내대로 설치한 뒤 설정에서 다시 찾거나, 실행 파일 경로를 직접
        지정하세요.
      </p>
    );
    actions = command ? (
      <>
        <Button variant="ghost" onClick={close}>
          취소
        </Button>
        <Button variant="primary" onClick={() => void store.install(id)} data-autofocus>
          설치 실행
        </Button>
      </>
    ) : (
      <>
        <Button variant="ghost" onClick={choosePath}>
          경로 직접 지정
        </Button>
        {homepage && (
          <Button variant="primary" onClick={() => void openExternal(homepage)} data-autofocus>
            <ExternalLink className="size-3.5" />
            홈페이지 열기
          </Button>
        )}
      </>
    );
  } else if (install.status === "running") {
    body = (
      <>
        <div className="flex items-center justify-between text-[13px]">
          <span className="flex items-center gap-2 text-fg">
            <LoaderCircle aria-hidden className="size-4 animate-spin text-fg-2" />
            설치 중
          </span>
          <span className="text-fg-3 tabular-nums">{mmss(now - install.startedAt)}</span>
        </div>
        <LiveLog log={install.log} />
        <p className="text-xs text-fg-3">창을 닫아도 설치는 계속됩니다. 전송창의 에이전트 줄에서 진행 상태를 볼 수 있습니다.</p>
      </>
    );
    actions = (
      <>
        <Button variant="danger" onClick={() => store.cancelInstall(id)}>
          중지
        </Button>
        <Button variant="primary" onClick={() => store.openInstall(null)} data-autofocus>
          백그라운드로
        </Button>
      </>
    );
  } else if (install.status === "done") {
    body = (
      <>
        <p className="flex items-start gap-2 text-[13px] leading-5 text-fg">
          <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" />
          <span>
            설치 완료: <code className="font-mono text-[12.5px]">{def.program}</code> {status?.version ?? ""} 감지됨.
            받는 에이전트에 추가했습니다.
          </span>
        </p>
        <LiveLog log={install.log} />
      </>
    );
    actions = (
      <>
        <Button variant="ghost" onClick={close}>
          닫기
        </Button>
        <Button
          variant="primary"
          data-autofocus
          onClick={() => {
            close();
            window.setTimeout(() => document.getElementById(BROADCAST_INPUT_ID)?.focus(), 0);
          }}
        >
          바로 질문하기
        </Button>
      </>
    );
  } else if (install.status === "missing") {
    body = (
      <>
        <p className="flex items-start gap-2 text-[13px] leading-5 text-warn">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          설치는 끝났지만 실행 파일을 찾지 못했습니다. PATH 반영에 새 터미널(앱 재시작)이 필요할 수 있습니다.
        </p>
        <LiveLog log={install.log} />
      </>
    );
    actions = (
      <>
        <Button variant="ghost" onClick={choosePath}>
          경로 지정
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
          다시 찾기
        </Button>
      </>
    );
  } else {
    const hint = install.status === "error" ? hintFor(install.log) : null;
    body = (
      <>
        <p className="flex items-start gap-2 text-[13px] leading-5 text-danger-fg">
          <CircleX className="mt-0.5 size-4 shrink-0 text-danger" />
          {install.status === "cancelled" ? "설치를 중지했습니다." : `설치 실패 (exit ${install.code ?? "?"})`}
        </p>
        {hint && <p className="text-[13px] leading-5 text-fg-2">{hint}</p>}
        <LiveLog log={install.log} />
      </>
    );
    actions = (
      <>
        <Button variant="ghost" onClick={choosePath}>
          경로 직접 지정
        </Button>
        <CopyButton text={install.command} label="명령 복사" />
        <Button variant="primary" data-autofocus onClick={() => void store.install(id)}>
          다시 시도
        </Button>
      </>
    );
  }

  return (
    <Dialog open onClose={running ? () => store.openInstall(null) : close} labelledBy="install-title" className="w-[520px] max-w-full">
      <div className="space-y-4 p-5">
        <div>
          <h2 id="install-title" className="flex items-center gap-2.5 text-[17px] leading-6 font-semibold tracking-[-0.01em] text-fg">
            <AgentTip color={def.color} size={12} />
            {def.name} 설치
          </h2>
          <p className="mt-1 flex items-center gap-3 text-xs text-fg-3">
            {def.vendor}
            {homepage && (
              <button
                type="button"
                onClick={() => void openExternal(homepage)}
                className="inline-flex items-center gap-1 rounded underline decoration-line-strong underline-offset-4 hover:text-fg"
              >
                홈페이지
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
