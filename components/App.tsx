"use client";

import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { CircleCheck, CircleX, Info, X } from "lucide-react";
import { cancelStaleRuns, isTauri, onAppClose } from "@/lib/bridge";
import { useT } from "@/lib/i18n";
import { computeRace } from "@/lib/race";
import { convOf, isBusy, useAgents, useApp, useEnabledAgents, visibleAgents } from "@/lib/store";
import { dueForCheck, useUpdate } from "@/lib/update";
import { useNow } from "@/lib/useNow";
import { ChangesDialog } from "./ChangesDialog";
import { Composer } from "./Composer";
import { DiffDialog } from "./DiffDialog";
import { DropOverlay } from "./DropOverlay";
import { InstallDialog } from "./InstallDialog";
import { ProjectSidebar } from "./ProjectSidebar";
import { SettingsDialog } from "./SettingsDialog";
import { ChatLoading, Setup, Stage, Welcome, useStageMode } from "./Stage";
import { Banner, TopBar } from "./TopBar";
import { UpdateDialog } from "./UpdateDialog";
import { floatClass } from "./ui";

function Toasts() {
  const t = useT();
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  useEffect(() => {
    if (!toasts.length) return;
    const h = window.setTimeout(() => dismiss(toasts[0].id), 6000);
    return () => window.clearTimeout(h);
  }, [toasts, dismiss]);
  return (
    <div className="pointer-events-none fixed top-14 right-4 z-40 flex flex-col gap-2" aria-live="polite">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          // 저장한 파일 경로처럼 긴 글도 화면 밖으로 나가지 않게 폭을 묶고 줄을 바꾼다.
          className={clsx(
            "pointer-events-auto ml-auto flex w-fit max-w-[min(480px,calc(100vw-2rem))] items-start gap-2 py-2 pr-1.5 pl-3 text-[13px] leading-5 text-fg",
            floatClass,
          )}
        >
          {toast.tone === "ok" ? (
            <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" />
          ) : toast.tone === "info" ? (
            <Info className="mt-0.5 size-4 shrink-0 text-fg-3" />
          ) : (
            <CircleX className="mt-0.5 size-4 shrink-0 text-danger" />
          )}
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{toast.text}</span>
          <button
            type="button"
            aria-label={t("common.close")}
            onClick={() => dismiss(toast.id)}
            className="-my-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded text-fg-3 hover:bg-raised hover:text-fg"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}

export default function App() {
  const t = useT();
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
    // 설치된 에이전트를 알아낸 뒤 로그인 상태를 한 번 확인한다 — 로그인이 필요한 에이전트는 보내기 전에 배지로 알린다.
    // 둘 중 하나가 실패해도 배지가 없을 뿐이다 — 처리되지 않은 거절로 남기지 않는다.
    void detect()
      .then(() => useApp.getState().checkLogins())
      .catch(() => {});
    void refreshSecrets();
  }, [detect, refreshSecrets]);

  // 마지막으로 열려 있던 대화를 파일에서 읽어 오고, 창을 닫기 전에는 저장을 마친다.
  useEffect(() => {
    // 새로고침 전 화면이 띄운 CLI 가 남아 있으면 끝낸다 — 결과를 받을 곳이 없어 보이지 않는 채로 파일을 고칠 수 있다.
    void cancelStaleRuns().catch(() => {});
    void useApp.getState().restoreChat();
    // 새로고침 전 화면이 시작한 설치가 아직 돌고 있으면 "설치 중"으로 되살린다 (같은 설치를 또 띄우지 않게).
    void useApp.getState().restoreInstalls();
    let off: (() => void) | undefined;
    let unmounted = false;
    void onAppClose(() => useApp.getState().flushChats()).then((u) => (unmounted ? u() : (off = u)));
    return () => {
      unmounted = true;
      off?.();
    };
  }, []);

  // 새 버전 확인: 켤 때 한 번, 켜 둔 동안은 6시간에 한 번 — 실패했으면 30분 뒤 (때가 됐는지는 15분마다 본다).
  // 찾으면 상단 바에 조용히 알린다.
  useEffect(() => {
    const update = useUpdate.getState();
    void update.loadVersion();
    void update.checkNow();
    const timer = window.setInterval(
      () => {
        const u = useUpdate.getState();
        if (dueForCheck(u.checkedAt, Date.now(), u.checkFailed)) void u.checkNow();
      },
      15 * 60 * 1000,
    );
    return () => window.clearInterval(timer);
  }, []);

  // 선택 ∩ 표시 ∩ 설치됨 — 미설치 에이전트는 답변 칸을 받지 않는다.
  // 단, 응답 중인 에이전트는 어떤 경우에도 칸을 남긴다 (보이지 않는 채로 돌며 중지할 수 없게 되는 일 방지).
  const agents = useAgents();
  // 응답 중인 에이전트 목록이 바뀔 때만 다시 계산한다 (출력 한 줄마다 바뀌는 conversations 를 직접 의존하지 않게).
  const runningKey = useMemo(
    () =>
      agents
        .filter((a) => isBusy(convOf(conversations, a.id)))
        .map((a) => a.id)
        .join(","),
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
  // 질문 띠의 숫자("3개 중 2개 완료")와 도착 막대는 칸이 보이는 에이전트만 센다.
  const visibleIds = useMemo(() => visible.map((a) => a.id), [visible]);
  const race = useMemo(
    () => computeRace(lastRound, conversations, now, visibleIds),
    [lastRound, conversations, now, visibleIds],
  );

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
                {t("app.switchSafe")}
              </button>
            }
          >
            {t("app.fullBanner")}
          </Banner>
        )}
        {demo && <Banner tone="warn">{t("app.demoBanner")}</Banner>}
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
      <DiffDialog visible={visible} />
      <ChangesDialog />
      <UpdateDialog />
      <Toasts />
      <DropOverlay />
    </div>
  );
}
