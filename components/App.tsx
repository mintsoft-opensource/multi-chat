"use client";

import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { CircleCheck, CircleX, X } from "lucide-react";
import { cancelStaleRuns, isTauri, onAppClose } from "@/lib/bridge";
import { computeRace } from "@/lib/race";
import { convOf, isBusy, useAgents, useApp, useEnabledAgents, visibleAgents } from "@/lib/store";
import { useNow } from "@/lib/useNow";
import { Composer } from "./Composer";
import { DropOverlay } from "./DropOverlay";
import { InstallDialog } from "./InstallDialog";
import { ProjectSidebar } from "./ProjectSidebar";
import { SettingsDialog } from "./SettingsDialog";
import { ChatLoading, Setup, Stage, Welcome, useStageMode } from "./Stage";
import { Banner, TopBar } from "./TopBar";
import { floatClass } from "./ui";

function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  useEffect(() => {
    if (!toasts.length) return;
    const h = window.setTimeout(() => dismiss(toasts[0].id), 6000);
    return () => window.clearTimeout(h);
  }, [toasts, dismiss]);
  return (
    <div className="pointer-events-none fixed top-14 right-4 z-40 flex flex-col gap-2" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={clsx("pointer-events-auto flex items-center gap-2 py-2 pr-1.5 pl-3 text-[13px] text-fg", floatClass)}
        >
          {t.tone === "ok" ? <CircleCheck className="size-4 text-ok" /> : <CircleX className="size-4 text-danger" />}
          {t.text}
          <button
            type="button"
            aria-label="닫기"
            onClick={() => dismiss(t.id)}
            className="inline-flex size-6 items-center justify-center rounded text-fg-3 hover:bg-raised hover:text-fg"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}

export default function App() {
  const detect = useApp((s) => s.detect);
  const refreshSecrets = useApp((s) => s.refreshSecrets);
  const permission = useApp((s) => s.settings.permission);
  const setPermission = useApp((s) => s.setPermission);
  const selected = useApp((s) => s.selected);
  const statuses = useApp((s) => s.statuses);
  const rounds = useApp((s) => s.rounds);
  const conversations = useApp((s) => s.conversations);
  const chatLoading = useApp((s) => s.chatLoading);
  const enabled = useEnabledAgents();
  const [demo] = useState(() => !isTauri());

  useEffect(() => {
    void detect();
    void refreshSecrets();
  }, [detect, refreshSecrets]);

  // 마지막으로 열려 있던 대화를 파일에서 읽어 오고, 창을 닫기 전에는 저장을 마친다.
  useEffect(() => {
    // 새로고침 전 화면이 띄운 CLI 가 남아 있으면 끝낸다 — 결과를 받을 곳이 없어 보이지 않는 채로 파일을 고칠 수 있다.
    void cancelStaleRuns().catch(() => {});
    void useApp.getState().restoreChat();
    let off: (() => void) | undefined;
    let unmounted = false;
    void onAppClose(() => useApp.getState().flushChats()).then((u) => (unmounted ? u() : (off = u)));
    return () => {
      unmounted = true;
      off?.();
    };
  }, []);

  // 선택 ∩ 표시 ∩ 설치됨 — 미설치 에이전트는 답변 칸을 받지 않는다.
  // 단, 응답 중인 에이전트는 어떤 경우에도 칸을 남긴다 (보이지 않는 채로 돌며 중지할 수 없게 되는 일 방지).
  const agents = useAgents();
  // 응답 중인 에이전트 목록이 바뀔 때만 다시 계산한다 (출력 한 줄마다 바뀌는 conversations 를 직접 의존하지 않게).
  const runningKey = useMemo(
    () => agents.filter((a) => isBusy(convOf(conversations, a.id))).map((a) => a.id).join(","),
    [agents, conversations],
  );
  const visible = useMemo(
    () => visibleAgents(agents, enabled, selected, statuses, conversations),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runningKey 가 conversations 의 필요한 부분을 대신한다
    [agents, enabled, selected, statuses, runningKey],
  );
  const mode = useStageMode(visible);

  const lastRound = rounds.at(-1);
  const anyRunning = useMemo(
    () => Object.values(conversations).some((c) => c.turns.at(-1)?.status === "running"),
    [conversations],
  );
  const now = useNow(anyRunning);
  const race = useMemo(() => computeRace(lastRound, conversations, now), [lastRound, conversations, now]);

  return (
    <div className="flex h-screen">
      <ProjectSidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        {permission === "full" && (
          <Banner
            tone="danger"
            action={
              <button
                type="button"
                onClick={() => setPermission("safe")}
                className="h-6 rounded px-2 text-xs font-medium text-fg-2 hover:bg-raised-2 hover:text-fg"
              >
                읽기 전용으로 전환
              </button>
            }
          >
            전체 자동 승인 켜짐: 모든 에이전트가 확인 없이 명령을 실행합니다
          </Banner>
        )}
        {demo && (
          <Banner tone="warn">
            브라우저 데모 모드입니다. 응답은 흉내 낸 출력이고, 실제 CLI 는 데스크톱 앱(npm run app:dev)에서 실행됩니다.
          </Banner>
        )}
        <main className="flex min-h-0 flex-1 flex-col bg-screen">
          {mode === "setup" ? (
            <Setup />
          ) : chatLoading ? (
            // 저장된 대화를 읽는 동안은 시작 화면 대신 빈 면 — 읽히면 곧바로 답변 칸으로 바뀐다.
            <ChatLoading />
          ) : mode === "welcome" ? (
            <Welcome agents={visible} composer={<Composer visible={visible} variant="hero" />} />
          ) : (
            <>
              <Stage visible={visible} race={race} now={now} />
              <Composer visible={visible} />
            </>
          )}
        </main>
      </div>
      <SettingsDialog />
      <InstallDialog />
      <Toasts />
      <DropOverlay />
    </div>
  );
}
