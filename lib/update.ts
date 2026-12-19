"use client";

/**
 * 자동 업데이트 상태. 앱을 켤 때 한 번, 켜 둔 동안은 6시간에 한 번 새 버전을 확인한다.
 * 새 버전이 있으면 상단 바에 조용한 알림만 띄우고, 설치는 사용자가 누를 때만 한다
 * (설치하면 앱이 다시 시작되므로 받고 있던 답변이 끊긴다).
 */
import { create } from "zustand";
import { appVersion, checkForUpdate, installUpdate, isTauri, type UpdateInfo } from "./bridge";
import { runningChatIds, useApp, type InstallState } from "./store";

/** 켜 둔 동안 다시 확인하는 간격. */
export const UPDATE_CHECK_INTERVAL = 6 * 60 * 60 * 1000;
/** 자동 확인이 실패했을 때(오프라인으로 켠 경우 등) 다시 확인하기까지 — 6시간을 기다리지 않게. */
export const UPDATE_RETRY_INTERVAL = 30 * 60 * 1000;

/** 마지막 확인에서 충분히 지났는지 (한 번도 확인하지 않았으면 지금). 마지막 확인이 실패였으면 30분 뒤. */
export const dueForCheck = (checkedAt: number | null, now: number, failed = false) =>
  checkedAt == null || now - checkedAt >= (failed ? UPDATE_RETRY_INTERVAL : UPDATE_CHECK_INTERVAL);

/**
 * 확인 결과. unsupported = 데모(브라우저)라 확인할 수 없음.
 * failed 는 사용자가 직접 누른 확인에서만 드러낸다 — 자동 확인이 실패한 것은 조용히 넘어간다.
 */
export type CheckState = "idle" | "checking" | "latest" | "available" | "failed" | "unsupported";
/** 설치 단계. downloading 의 진행률은 progress (전체 크기를 모르면 null). */
export type InstallPhase = "idle" | "preparing" | "downloading" | "installing" | "failed";

interface UpdateState {
  /** 지금 앱 버전. */
  version: string | null;
  /** 찾은 새 버전. */
  info: UpdateInfo | null;
  check: CheckState;
  checkedAt: number | null;
  /** 마지막 확인이 실패했는지 — 그러면 다음 자동 확인을 앞당긴다. */
  checkFailed: boolean;
  phase: InstallPhase;
  progress: number | null;
  error: string | null;
  /** 업데이트 대화상자가 열려 있는지. */
  dialog: boolean;
  loadVersion: () => Promise<void>;
  /** manual = 사용자가 "업데이트 확인"을 누름 (결과를 '최신'·'확인 실패'까지 보여 준다). */
  checkNow: (manual?: boolean) => Promise<void>;
  openDialog: (open: boolean) => void;
  /** 받던 답변을 멈추고 저장한 뒤 새 버전을 내려받아 설치한다. 끝나면 앱이 다시 시작된다. */
  install: () => Promise<void>;
}

/** 응답 중인 대화 수 — 업데이트하면 끊기므로 미리 알린다. */
export const runningChatCount = () => runningChatIds(useApp.getState()).length;

/** 돌고 있는 에이전트 설치 수 — 업데이트하면 설치도 끊긴다. */
export const runningInstallCount = (installs: Record<string, InstallState> = useApp.getState().installs) =>
  Object.values(installs).filter((i) => i.status === "running").length;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const useUpdate = create<UpdateState>()((set, get) => ({
  version: null,
  info: null,
  check: "idle",
  checkedAt: null,
  checkFailed: false,
  phase: "idle",
  progress: null,
  error: null,
  dialog: false,

  loadVersion: async () => {
    try {
      set({ version: await appVersion() });
    } catch {
      /* 버전을 못 읽어도 나머지는 그대로 쓴다 */
    }
  },

  checkNow: async (manual = false) => {
    const s = get();
    if (s.check === "checking" || (s.phase !== "idle" && s.phase !== "failed")) return;
    if (!isTauri()) {
      // 데모에서는 확인할 곳이 없다 — 누른 사람에게만 그렇게 알린다.
      if (manual) set({ check: "unsupported" });
      return;
    }
    const before = s.check;
    set({ check: "checking" });
    try {
      // strict: 확인 자체가 실패하면 던진다 — '새 버전 없음'과 '확인 실패'를 가려낸다.
      const info = await checkForUpdate({ strict: true });
      set({ info, check: info ? "available" : "latest", checkedAt: Date.now(), checkFailed: false });
    } catch {
      // 자동 확인이 실패하면 이전 표시(새 버전 알림 등)를 그대로 두고 30분 뒤에 다시 본다.
      set({ check: manual ? "failed" : before, checkedAt: Date.now(), checkFailed: true });
    }
  },

  openDialog: (dialog) => set({ dialog }),

  install: async () => {
    const s = get();
    if (!s.info || (s.phase !== "idle" && s.phase !== "failed")) return;
    set({ phase: "preparing", progress: null, error: null });
    // 곧 앱이 다시 시작된다 — 그동안 새 질문·설치를 받지 않는다 (전송창이 이유를 보여 준다).
    useApp.setState({ updating: true });
    try {
      // 설치가 시작되면 앱이 닫힌다 — 받던 답변을 먼저 멈추고, 지금까지 받은 내용을 파일에 남긴다.
      const app = useApp.getState();
      app.cancelEverywhere();
      for (let i = 0; i < 20 && runningChatCount() > 0; i++) await sleep(100);
      await app.flushChats();
      set({ phase: "downloading", progress: 0 });
      await installUpdate((ratio) => {
        if (ratio === 1) set({ phase: "installing", progress: 1 });
        else set({ phase: "downloading", progress: ratio });
      });
      // 여기까지 오면 곧 앱이 다시 시작된다.
      set({ phase: "installing", progress: 1 });
    } catch (err) {
      useApp.setState({ updating: false });
      set({ phase: "failed", error: err instanceof Error ? err.message : String(err) });
    }
  },
}));
