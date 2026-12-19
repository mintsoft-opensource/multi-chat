"use client";

import { useMemo } from "react";
import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";
import {
  DEFAULT_ENABLED,
  allAgents,
  envCatalog,
  installCommand,
  promptCost,
  promptCostInBytes,
  promptLimit,
  splitArgs,
  type AgentDef,
  type CustomAgent,
} from "./agents";
import {
  cancelRun,
  defaultCwd,
  deleteChats,
  deleteSecret,
  detectAgents,
  existingDirs,
  exportMarkdown,
  getPlatform,
  loadChat,
  runInstall,
  runningInstalls,
  runProcess,
  saveChat,
  secretStatus,
  setSecret,
} from "./bridge";
import {
  chatTitle,
  clipPrompt,
  emptySession,
  parseChat,
  projectChats,
  serializeChat,
  type ChatMeta,
  type ChatSession,
} from "./chats";
import { chatToMarkdown, exportFileName } from "./exportChat";
import {
  formatNumber,
  relocalize,
  resolveLanguage,
  setLocale,
  t as tr,
  tn,
  useLocale,
  type LanguagePref,
  type MessageKey,
} from "./i18n";
import { createParser, stripAnsi, type ParsedEvent } from "./parsers";
import {
  dirsPreamble,
  findProject,
  makeProject,
  mergeDirs,
  samePath,
  splitDirsForFlag,
  type Project,
} from "./projects";
import { isFinished, roundTurn } from "./race";
import { buildSynthesisPrompt, synthesisBudget, synthesisLabel } from "./synthesis";
import { safeSlice } from "./text";
import type { AgentStatus, Permission, RunEvent, SecretStatus } from "./tools";

export type TurnStatus = "running" | "done" | "error" | "cancelled";

export interface Activity {
  label: string;
  detail?: string;
}

export interface Turn {
  id: string;
  agentId: string;
  /** 동시 질문으로 보낸 턴이면 그 라운드 id 와 번호(R1, R2 …). */
  roundId?: string;
  roundSeq?: number;
  prompt: string;
  /**
   * 질문 자리에 prompt 대신 보여 줄 짧은 표시말 — 앱이 만든 긴 프롬프트("합쳐 정리하기")를 보낸 턴.
   * 있으면 목록·기록 첨부·내보내기에서도 이 말이 질문을 대신한다.
   */
  label?: string;
  text: string;
  activities: Activity[];
  warnings: string[];
  stderr: string[];
  raw: string[];
  status: TurnStatus;
  error?: string;
  startedAt: number;
  /** 첫 텍스트·활동을 받은 시각 — 레인의 '첫 출력 전/후' 2톤 경계. */
  firstOutputAt?: number;
  endedAt?: number;
  outputTokens?: number;
  costUsd?: number;
  model?: string;
  command?: string;
  /** 세션이 없어서 이전 대화를 프롬프트에 붙여 보냈는지. */
  usedHistoryFallback?: boolean;
}

export interface Conversation {
  sessionId: string | null;
  turns: Turn[];
}

export interface Round {
  id: string;
  seq: number;
  prompt: string;
  agentIds: string[];
  startedAt: number;
  /** 이 질문에서 '좋은 답'으로 표시한 에이전트 (하나만). */
  best?: string;
}

export interface AgentPrefs {
  /** 상단 목록에 표시할지. 미지정이면 기본값(기본 4종 + 설치된 프리셋 + 커스텀). */
  enabled?: boolean;
  model?: string;
  path?: string;
  extraArgs?: string;
}

export interface Settings {
  permission: Permission;
  agents: Record<string, AgentPrefs>;
  custom: CustomAgent[];
  /** 화면 언어. 없으면 auto (시스템 언어). */
  language?: LanguagePref;
}

export interface InstallState {
  runId: string;
  command: string;
  /** missing = 명령은 성공(exit 0)했지만 실행 파일을 찾지 못함. */
  status: "running" | "done" | "error" | "cancelled" | "missing";
  log: string[];
  code?: number | null;
  startedAt: number;
  endedAt?: number;
  /**
   * 이전 화면(새로고침 전)이 시작해 아직 돌고 있는 설치 — 출력과 종료 코드는 이어 받을 수 없다.
   * 끝났는지는 백엔드의 진행 중 목록을 다시 물어 알아낸다.
   */
  restored?: boolean;
  /**
   * 중지를 눌렀다 — 이어 받은 설치는 종료 알림이 없어서, 목록에서 사라지면 이것으로 '중지됨'을 가린다
   * (그래도 실행 파일이 보이면 중지 직전에 끝난 것이므로 '완료'). 중지하지 못했으면 다시 거둔다.
   */
  cancelling?: boolean;
}

export interface Toast {
  id: string;
  text: string;
  tone: "ok" | "danger";
}

export type LayoutMode = "auto" | "columns";

export type SettingsTab = "agents" | "keys" | "permission" | "about";

/** "차이 보기" 대화상자가 비교하는 것: 한 질문(라운드)의 두 에이전트 답변. */
export interface CompareTarget {
  roundId: string;
  left: string;
  right: string;
}

interface AppState {
  statuses: Record<string, AgentStatus>;
  detecting: boolean;
  platform: string;
  selected: string[];
  /** 활성 프로젝트의 작업 폴더 (= projects[active].dirs[0]). */
  cwd: string | null;
  projects: Project[];
  activeProject: string | null;
  /** 열려 있지 않은 대화의 메모리 사본 (대화 id → 상태). 파일에 저장되면 비운다. */
  stash: Record<string, ChatSession>;
  /** 저장된 대화 목록 (모든 프로젝트). 본문은 파일에 있다. */
  chats: ChatMeta[];
  /** 지금 열린 대화. null = 아직 질문하지 않은 새 대화. */
  activeChat: string | null;
  /** 열린 대화를 파일에서 읽는 중 — 그동안은 질문을 보내지 않는다. */
  chatLoading: boolean;
  /** 지우기로 했지만 아직 파일을 지우지 못한 대화 id (다음 실행 때 다시 지운다). */
  chatTrash: string[];
  settings: Settings;
  conversations: Record<string, Conversation>;
  rounds: Round[];
  focused: string | null;
  installs: Record<string, InstallState>;
  roundSeq: number;
  layout: LayoutMode;
  /** 프로젝트 사이드바 접힘. null = 창 폭에 따라 자동 (좁으면 접힘). */
  sidebarCollapsed: boolean | null;
  installDialog: string | null;
  /** 열려 있는 "차이 보기". */
  compare: CompareTarget | null;
  settingsTab: SettingsTab | null;
  /** 설정 카탈로그에서 펼쳐 둘 에이전트. */
  settingsFocus: string | null;
  toasts: Toast[];
  /** 환경 변수 이름 → 저장 상태 (값 자체는 갖고 있지 않다). */
  secrets: Record<string, SecretStatus>;
  /** 동시 전송창 입력 (추천 질문 칩이 채운다). */
  draft: string;
  /** 칸별 이어서 묻기 입력 — 배치가 바뀌어 칸이 다시 그려져도 남게 스토어에 둔다. */
  panelDrafts: Record<string, string>;
  /** 앱 업데이트를 받는 중 (lib/update.ts 가 켠다) — 곧 앱이 다시 시작되므로 새 질문·설치를 받지 않는다. */
  updating: boolean;
  setPanelDraft: (id: string, v: string) => void;

  detect: () => Promise<void>;
  setDraft: (v: string) => void;
  refreshSecrets: () => Promise<void>;
  saveSecret: (name: string, value: string) => Promise<void>;
  removeSecret: (name: string) => Promise<void>;
  toggleAgent: (id: string) => void;
  /** 폴더 하나를 프로젝트로 연다 (폴더 선택 대화상자·드롭). */
  setCwd: (cwd: string) => void;
  /** open: 같은 구성의 프로젝트가 있으면 전환, 없으면 새로 만든다. add: 활성 프로젝트에 추가 폴더로 넣는다. */
  openFolders: (dirs: string[], mode?: "open" | "add") => void;
  switchProject: (id: string) => boolean;
  addProjectDirs: (id: string, dirs: string[]) => void;
  removeProjectDir: (id: string, dir: string) => void;
  setProjectRoot: (id: string, dir: string) => void;
  renameProject: (id: string, name: string) => void;
  removeProject: (id: string) => void;
  /** 지금 프로젝트에서 빈 새 대화를 연다. */
  newChat: () => void;
  /** 저장된 대화를 연다 (다른 프로젝트의 대화면 프로젝트도 바뀐다). */
  openChat: (id: string) => boolean;
  renameChat: (id: string, title: string) => void;
  deleteChat: (id: string) => void;
  /** 앱을 켤 때 마지막으로 열려 있던 대화를 파일에서 읽는다. */
  restoreChat: () => Promise<void>;
  /** 열린 대화를 저장하고 진행 중인 저장이 끝날 때까지 기다린다 (창을 닫기 전). */
  flushChats: () => Promise<void>;
  setPermission: (p: Permission) => void;
  setLanguage: (language: LanguagePref) => void;
  setAgentPrefs: (id: string, patch: AgentPrefs) => void;
  saveCustom: (agent: CustomAgent) => void;
  removeCustom: (id: string) => void;
  setFocused: (id: string | null) => void;
  /** 받는 에이전트들에게 한 번에 묻는다. 한 곳에도 보내지 못했으면 false — 화면은 그때 입력을 비우지 않는다. */
  broadcast: (prompt: string) => boolean;
  /**
   * 한 에이전트에게 묻는다. 보내지 못했으면(응답 중·불러오는 중·업데이트 중·길이 초과) 곧바로 false,
   * 보냈으면 실행이 시작될 때까지 기다릴 수 있는 Promise.
   * opts.label: 질문 자리에 prompt 대신 보일 짧은 표시말 (앱이 만든 긴 프롬프트를 보낼 때).
   * opts.history: false 면 세션이 없어도 이전 문답을 붙이지 않는다 (필요한 내용을 프롬프트에 이미 담은 경우).
   */
  ask: (
    id: string,
    prompt: string,
    roundId?: string,
    opts?: { label?: string; history?: boolean },
  ) => false | Promise<void>;
  /** 그 질문(라운드)에서 '좋은 답'을 표시한다. 이미 표시된 에이전트를 다시 고르면 지운다. */
  setBest: (roundId: string, agentId: string) => void;
  /**
   * 합쳐 정리하기: agentId 에게 그 질문과 sourceIds 에이전트들의 끝난 답변을 보내 비교·정리를 맡긴다.
   * 결과는 agentId 칸의 다음 답변으로 나타난다. 보냈으면 true.
   */
  synthesize: (agentId: string, roundId: string, sourceIds: string[]) => boolean;
  openCompare: (target: CompareTarget | null) => void;
  /** 대화를 마크다운 파일로 내보낸다 (열려 있지 않은 대화는 파일에서 읽는다). */
  exportChat: (id: string) => Promise<void>;
  cancel: (id: string) => void;
  cancelAll: () => void;
  /** 열린 대화뿐 아니라 뒤에서 답을 받는 대화까지 모두 중지한다 (업데이트로 앱을 다시 띄우기 전). */
  cancelEverywhere: () => void;
  resetConversation: (id: string) => void;
  install: (id: string) => Promise<void>;
  /** 앱(화면)을 켤 때: 이전 화면이 시작해 아직 돌고 있는 설치를 "설치 중"으로 되살린다. */
  restoreInstalls: () => Promise<void>;
  cancelInstall: (id: string) => void;
  clearInstall: (id: string) => void;
  retry: (id: string) => void;
  setLayout: (l: LayoutMode) => void;
  setSidebarCollapsed: (v: boolean | null) => void;
  openInstall: (id: string | null) => void;
  openSettings: (tab: SettingsTab | null, focus?: string | null) => void;
  dismissToast: (id: string) => void;
}

const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

const anyRunning = (s: Pick<AppState, "conversations">) => Object.values(s.conversations).some((c) => isBusy(c));
type SetState = (fn: (s: AppState) => Partial<AppState>) => void;
const toast = (set: SetState, text: string, tone: Toast["tone"]) =>
  set((s) => ({ toasts: [...s.toasts, { id: newId(), text, tone }] }));
/**
 * persist 는 상태가 바뀔 때마다(답변 한 줄마다) 저장을 부른다. 저장 대상 조각(설정·프로젝트 등)은
 * 답변이 들어오는 동안 참조가 그대로이므로, 조각 중 하나라도 실제로 바뀌었을 때만 곧바로 쓴다.
 * 미뤘다 쓰는 방식과 달리 창을 바로 닫아도 마지막 변경이 빠지지 않는다.
 */
function changedOnlyStorage<S extends object>(): PersistStorage<S> | undefined {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return undefined;
  let last: StorageValue<S> | null = null;
  const same = (a: StorageValue<S>, b: StorageValue<S>) =>
    a.version === b.version &&
    Object.keys(a.state).length === Object.keys(b.state).length &&
    (Object.keys(a.state) as (keyof S)[]).every((k) => Object.is(a.state[k], b.state[k]));
  return {
    getItem: (name) => {
      const raw = localStorage.getItem(name);
      return raw ? (JSON.parse(raw) as StorageValue<S>) : null;
    },
    setItem: (name, value) => {
      if (last && same(last, value)) return;
      localStorage.setItem(name, JSON.stringify(value));
      last = value; // 쓰기가 실패(용량 초과 등)하면 기록하지 않아 다음 변경 때 다시 시도한다
    },
    removeItem: (name) => {
      last = null;
      localStorage.removeItem(name);
    },
  };
}

/** 백엔드가 보내는 앱 알림 줄 머리 (runner.rs 와 같음). */
const APP_NOTICE = "[multi-chat] ";

/** 프로세스 시작 전에 들어온 중지 요청 (턴 id). */
const cancelRequested = new Set<string>();
/** 백엔드가 같은 설치 명령을 거절할 때 오류 앞에 붙이는 표식 (runner.rs 의 INSTALL_BUSY 와 같음). 언어와 무관하다. */
export const INSTALL_BUSY = "[install-busy]";
/** 이전 화면이 시작한 설치가 끝났는지 다시 묻는 간격. */
export const RESTORE_POLL_MS = 3000;

// ── 대화 저장 ─────────────────────────────────────────────
/** 대화 id → 진행 중인 저장. */
const saving = new Map<string, Promise<void>>();
/** 저장하는 동안 또 바뀐 대화 — 끝나면 최신 상태로 한 번 더 쓴다. */
const dirty = new Set<string>();

/**
 * 대화를 파일에 쓴다. 미뤘다 쓰는 타이머 없이 곧바로 쓰고, 쓰는 중에 들어온 요청은 끝난 뒤 한 번으로 모은다.
 * 열려 있지 않은 대화는 저장이 끝나면 메모리 사본을 비운다 (다시 열 때 파일에서 읽는다).
 */
function persistChat(id: string): Promise<void> {
  const cur = saving.get(id);
  if (cur) {
    dirty.add(id);
    return cur;
  }
  const run = (async () => {
    let ok = false;
    try {
      do {
        await null; // 같은 틱에 연달아 바뀐 것(동시 질문의 여러 턴)을 한 번에 담는다
        dirty.delete(id); // 기다린 뒤에 지워야 같은 틱의 요청이 두 번째 쓰기를 만들지 않는다
        const s = useApp.getState();
        const meta = s.chats.find((c) => c.id === id);
        if (!meta) return; // 그 사이 지워졌다
        if (id === s.activeChat && s.chatLoading) return; // 아직 읽는 중인 빈 상태로 덮어쓰지 않는다
        const session = id === s.activeChat ? s : s.stash[id];
        if (!session) return;
        const root = s.projects.find((p) => p.id === meta.projectId)?.dirs[0] ?? null;
        await saveChat(id, serializeChat(session, root));
      } while (dirty.has(id));
      ok = true;
    } catch (err) {
      useApp.setState((s) => ({
        toasts: [
          ...s.toasts,
          {
            id: newId(),
            text: tr("store.saveFailed", { error: String(err) }),
            tone: "danger" as const,
          },
        ],
      }));
    } finally {
      saving.delete(id);
      dirty.delete(id);
    }
    if (ok)
      useApp.setState((s) => {
        // 열린 대화와 뒤에서 아직 답변을 받는 대화는 메모리에 둔다.
        if (s.activeChat === id || !s.stash[id] || chatBusy(s.stash[id])) return {};
        const stash = { ...s.stash };
        delete stash[id];
        return { stash };
      });
  })();
  saving.set(id, run);
  return run;
}

/**
 * 대화 파일을 지운다 — 진행 중인 저장이 끝난 뒤에 지워서 되살아나지 않게 한다.
 * 지울 id 는 먼저 휴지통(chatTrash, 저장됨)에 넣고 지운 뒤에 뺀다. 그 사이 앱이 닫히거나 실패하면 다음 실행 때 다시 지운다.
 */
function removeChatFiles(ids: string[]) {
  if (!ids.length) return;
  useApp.setState((s) => ({ chatTrash: [...new Set([...s.chatTrash, ...ids])] }));
  void Promise.all(ids.map((id) => saving.get(id)))
    .then(() => deleteChats(ids))
    .then(() => useApp.setState((s) => ({ chatTrash: s.chatTrash.filter((x) => !ids.includes(x)) })))
    .catch((err) =>
      useApp.setState((s) => ({
        toasts: [
          ...s.toasts,
          {
            id: newId(),
            text: tr("store.deleteFailed", { error: String(err) }),
            tone: "danger" as const,
          },
        ],
      })),
    );
}

const chatBusy = (c: Pick<ChatSession, "conversations"> | undefined) =>
  !!c && Object.values(c.conversations).some((x) => isBusy(x));

/** 그 대화에 응답 중인 에이전트가 있는지 — 열린 대화든, 다른 곳으로 옮겨 뒤에서 답변을 받는 대화든. */
export function chatRunning(s: Pick<AppState, "activeChat" | "conversations" | "stash">, chatId: string): boolean {
  return chatId === s.activeChat ? anyRunning(s) : chatBusy(s.stash[chatId]);
}

/** 그 프로젝트의 대화 중 하나라도 응답 중인지. */
export function projectRunning(
  s: Pick<AppState, "activeChat" | "activeProject" | "conversations" | "stash" | "chats">,
  projectId: string,
): boolean {
  if (projectId === s.activeProject && anyRunning(s)) return true;
  return s.chats.some((c) => c.projectId === projectId && c.id !== s.activeChat && chatBusy(s.stash[c.id]));
}

/** 에이전트가 어느 대화에서든 응답 중인지. */
const agentRunningAnywhere = (s: Pick<AppState, "conversations" | "stash">, agentId: string) =>
  isBusy(convOf(s.conversations, agentId)) || Object.values(s.stash).some((k) => isBusy(k.conversations[agentId]));

/** 열린 대화를 저장한다 (없거나 읽는 중이면 아무것도 안 함). */
const persistActive = () => {
  const id = useApp.getState().activeChat;
  if (id) void persistChat(id);
};

/** 프로젝트가 정해지기 전에 만든 대화(projectId "")를 그 프로젝트로 데려온다. */
const adoptOrphans = (chats: ChatMeta[], projectId: string) =>
  chats.some((c) => c.projectId === "") ? chats.map((c) => (c.projectId === "" ? { ...c, projectId } : c)) : chats;

/** 작업 폴더가 바뀌면 CLI 세션(폴더에 묶임)을 이어갈 수 없다 → 다음 질문은 기록 첨부 방식으로. */
const dropSessions = (convs: Record<string, Conversation>) =>
  Object.fromEntries(Object.entries(convs).map(([id, c]) => [id, { ...c, sessionId: null }]));

/**
 * 프로젝트 작업 폴더 변경: 그 프로젝트의 열린 대화와 메모리에 있는 대화의 세션을 끊고, 활성이면 cwd 를 바꾼다.
 * 파일에만 있는 대화는 읽을 때 저장 당시 폴더와 비교해 끊는다 (parseChat).
 */
function rootChanged(st: AppState, id: string, root: string): Partial<AppState> {
  const mine = new Set(st.chats.filter((c) => c.projectId === id).map((c) => c.id));
  const stash = Object.fromEntries(
    Object.entries(st.stash).map(([cid, k]) => [
      cid,
      mine.has(cid) ? { ...k, conversations: dropSessions(k.conversations) } : k,
    ]),
  );
  if (id === st.activeProject) return { cwd: root, conversations: dropSessions(st.conversations), stash };
  return { stash };
}

/** 그 에이전트에 붙은 '좋은 답' 표시를 지운다 (칸을 비우거나 에이전트를 지울 때). 바뀐 것이 없으면 같은 배열을 돌려준다. */
function dropBest(rounds: Round[], agentId: string): Round[] {
  if (!rounds.some((r) => r.best === agentId)) return rounds;
  return rounds.map((r) => {
    if (r.best !== agentId) return r;
    const { best: _gone, ...rest } = r;
    return rest;
  });
}

/** 질문(라운드) 목록에 두는 수. */
const ROUND_KEEP = 20;

/**
 * 새 질문을 넣기 전에 오래된 질문을 덜어 낸다 (최근 ROUND_KEEP-1 개를 남김).
 * '좋은 답'으로 표시한 질문은 오래돼도 남긴다 — 표시가 소리 없이 사라지면 내보내기의 ★ 와 칸의 표시·해제도 함께 사라진다.
 */
export function keepRounds(rounds: Round[]): Round[] {
  const cut = rounds.length - (ROUND_KEEP - 1);
  return cut > 0 ? rounds.filter((r, i) => i >= cut || r.best) : rounds;
}

const EMPTY: Conversation = Object.freeze({
  sessionId: null,
  turns: [],
}) as Conversation;
export const convOf = (convs: Record<string, Conversation>, id: string) => convs[id] ?? EMPTY;
export const isBusy = (c: Conversation | undefined) => c?.turns.at(-1)?.status === "running";

export function findAgent(custom: CustomAgent[], id: string): AgentDef | undefined {
  return allAgents(custom).find((a) => a.id === id);
}

export function isEnabled(s: Pick<AppState, "settings" | "statuses">, def: AgentDef): boolean {
  const pref = s.settings.agents[def.id]?.enabled;
  if (pref !== undefined) return pref;
  return DEFAULT_ENABLED.includes(def.id) || s.statuses[def.id]?.installed === true || !!def.custom;
}

/**
 * 세션 이어가기가 안 될 때(세션 없음·유실·폴더 변경) 이전 문답을 프롬프트 앞에 붙인다.
 * maxChars 가 있으면(명령줄 인자로 받는 에이전트) 오래된 문답부터 빼고, 그래도 넘으면 남은 답을 잘라 맞춘다.
 * measure: 그 길이를 재는 방법 — 보낼 때 붙는 머리말·명령줄 이스케이프까지 센다 (preparePrompt 참고).
 * maxChars 는 measure 의 단위다 (Windows 는 이스케이프된 글자, 그 밖은 UTF-8 바이트).
 */
export function withHistory(
  turns: Turn[],
  prompt: string,
  maxChars = Infinity,
  measure: (text: string) => number = (text) => text.length,
): { prompt: string; used: boolean } {
  let past = turns.filter((t) => t.status === "done" && t.text.trim()).slice(-6);
  // 앱이 만든 긴 프롬프트(합쳐 정리하기)는 표시말로 줄여 붙인다 — 다른 답변 전문을 매번 다시 보내지 않게.
  const entry = (t: Turn, answer = t.text.trim()) => `User:\n${t.label ?? t.prompt}\n\nAssistant:\n${answer}`;
  const wrap = (history: string) =>
    `Previous conversation (for context only):\n\n${history}\n\n---\n\nCurrent question:\n${prompt}`;
  const build = (list: Turn[]) => wrap(list.map((t) => entry(t)).join("\n\n---\n\n"));
  while (past.length && measure(build(past)) > maxChars) {
    if (past.length > 1) {
      past = past.slice(1);
      continue;
    }
    // 하나 남은 문답의 답을 남는 자리만큼 자른다. 재는 단위가 글자 수와 다르면(이스케이프로 길어지는 글자,
    // 한 글자에 여러 바이트인 한글) 넘친 비율만큼 줄여 다시 잰다. 자리가 거의 없으면 붙이지 않는다.
    const answer = past[0].text.trim();
    const base = measure(wrap(entry(past[0], "…")));
    let room = Math.min(answer.length, maxChars - base);
    for (let i = 0; i < 12 && room >= 200; i++) {
      const cut = wrap(entry(past[0], `${safeSlice(answer, 0, room)}…`));
      const cost = measure(cut);
      if (cost <= maxChars) return { prompt: cut, used: true };
      room = Math.min(room - 1, Math.floor((room * (maxChars - base)) / (cost - base)));
    }
    return { prompt, used: false };
  }
  if (!past.length) return { prompt, used: false };
  return { used: true, prompt: build(past) };
}

/** 보낼 때 프롬프트 앞에 붙는 추가 폴더 머리말 — 실행 직전에 남아 있는 폴더로만 붙이므로, 여기서는 모두 남았다고 본(가장 긴) 것. */
function worstPreamble(s: Pick<AppState, "projects" | "activeProject">, def: AgentDef, sessionId: string | null) {
  if (sessionId) return "";
  const extraDirs = s.projects.find((p) => p.id === s.activeProject)?.dirs.slice(1) ?? [];
  return dirsPreamble(splitDirsForFlag(def.addDirFlag, extraDirs).other);
}

/** 이 에이전트에게 보낼 때의 길이 제한과, 그 제한과 견줄 길이를 재는 방법 (머리말·명령줄 이스케이프 포함). */
export function promptRoom(
  s: Pick<AppState, "conversations" | "platform" | "projects" | "activeProject">,
  def: AgentDef,
) {
  const sessionId = def.resume ? convOf(s.conversations, def.id).sessionId : null;
  const pre = worstPreamble(s, def, sessionId);
  return {
    sessionId,
    limit: promptLimit(def, s.platform),
    measure: (text: string) => promptCost(pre + text, s.platform),
  };
}

/**
 * 보내기 전 검사 (동기·부작용 없음) — broadcast 와 ask 가 같이 쓴다.
 * 세션이 없으면 이전 문답을 붙인 실제 프롬프트를 정하고, 명령줄 인자로 받는 에이전트면 길이 제한을 따진다.
 * 못 보내면 그 이유(알림 문구).
 */
export function preparePrompt(
  s: Pick<AppState, "conversations" | "platform" | "projects" | "activeProject">,
  def: AgentDef,
  prompt: string,
  history = true,
): { ok: true; prompt: string; used: boolean; sessionId: string | null } | { ok: false; error: string } {
  const { sessionId, limit, measure } = promptRoom(s, def);
  const sent =
    sessionId || !history
      ? { prompt, used: false }
      : withHistory(convOf(s.conversations, def.id).turns, prompt, limit ?? Infinity, measure);
  // 질문을 명령줄 인자로 받는 에이전트는 길이 제한이 있다 (Windows: cmd.exe 8191자).
  if (limit !== null && measure(sent.prompt) > limit)
    return {
      ok: false,
      // 단위를 밝힌다 — Windows 는 글자, 그 밖은 바이트 (한글은 한 글자가 3바이트라 글자 수로 알리면 헷갈린다).
      error: tr(promptCostInBytes(s.platform) ? "store.promptTooLongBytes" : "store.promptTooLong", {
        name: def.name,
        limit: formatNumber(limit),
        count: formatNumber(measure(sent.prompt)),
      }),
    };
  return { ok: true, ...sent, sessionId };
}

export function applyEvent(t: Turn, ev: ParsedEvent): Turn {
  switch (ev.kind) {
    case "text":
      return {
        ...t,
        text: t.text + ev.text,
        firstOutputAt: t.firstOutputAt ?? Date.now(),
      };
    case "activity": {
      const last = t.activities.at(-1);
      if (last && last.label === ev.label && last.detail === ev.detail) return t;
      return {
        ...t,
        activities: [...t.activities, { label: ev.label, detail: ev.detail }].slice(-60),
        firstOutputAt: t.firstOutputAt ?? Date.now(),
      };
    }
    case "warning":
      return t.warnings.includes(ev.message) ? t : { ...t, warnings: [...t.warnings, ev.message] };
    case "error":
      return {
        ...t,
        error: t.error ? `${t.error}\n${ev.message}` : ev.message,
      };
    case "final":
      return {
        ...t,
        text: t.text || ev.text || "",
        outputTokens: ev.outputTokens ?? t.outputTokens,
        costUsd: ev.costUsd ?? t.costUsd,
      };
    case "model":
      return { ...t, model: ev.name };
    case "raw":
      return { ...t, raw: [...t.raw.slice(-199), ev.text] };
    case "session":
      return t;
  }
}

/** 턴 오류 글의 첫 줄에 앱이 쓰는 종료 머리줄 (finalizeTurn). */
const ERROR_HEAD_KEYS: MessageKey[] = ["store.exitCode", "store.exitAbnormal"];
/** 파서가 CLI 메시지가 없을 때 대신 채우는 문구 — CLI 가 같은 글을 낼 수도 있어, 오류 글 전체가 이것 하나일 때만 바꾼다. */
const ERROR_FALLBACK_KEYS: MessageKey[] = ["parser.unknownError", "parser.requestFailed", "parser.error"];

/**
 * 저장된 턴 오류 글을 지금 언어로 바꿔 보인다. 앱이 쓴 부분만 바꾸고, CLI 가 낸 글(stderr·오류 메시지)은 어떤 글이든
 * 그대로 둔다 — 종료 머리줄(첫 줄, 코드는 숫자만)과, 글 전체가 파서의 대체 문구 하나인 경우뿐.
 */
export function relocalizeTurnError(error: string): string {
  const whole = relocalize(error, ERROR_FALLBACK_KEYS);
  if (whole !== error) return whole;
  const nl = error.indexOf("\n");
  if (nl < 0) return relocalize(error, ERROR_HEAD_KEYS);
  return relocalize(error.slice(0, nl), ERROR_HEAD_KEYS) + error.slice(nl);
}

/** 프로세스 종료 시 턴 상태 확정. 0 이 아닌 종료 코드는 본문이 있어도 오류로 표시한다. */
export function finalizeTurn(t: Turn, code: number | null, cancelled: boolean): Turn {
  const endedAt = Date.now();
  if (cancelled) return { ...t, status: "cancelled", endedAt };
  const text = (t.text || t.raw.join("\n")).replace(/\s+$/, "");
  if (t.error) return { ...t, text, status: "error", endedAt };
  if (code !== 0) {
    const tail = t.stderr.slice(-8).join("\n").trim();
    const head = code === null ? tr("store.exitAbnormal") : tr("store.exitCode", { code });
    return {
      ...t,
      text,
      status: "error",
      error: tail ? `${head}\n${tail}` : head,
      endedAt,
    };
  }
  return { ...t, text, status: "done", endedAt };
}

function patchConv(
  convs: Record<string, Conversation>,
  id: string,
  fn: (c: Conversation) => Conversation,
): Record<string, Conversation> {
  return { ...convs, [id]: fn(convOf(convs, id)) };
}

function updateTurn(
  convs: Record<string, Conversation>,
  agentId: string,
  turnId: string,
  fn: (t: Turn) => Turn,
): Record<string, Conversation> {
  const conv = convOf(convs, agentId);
  const idx = conv.turns.findIndex((t) => t.id === turnId);
  if (idx < 0) return convs;
  const turns = conv.turns.slice();
  turns[idx] = fn(turns[idx]);
  return { ...convs, [agentId]: { ...conv, turns } };
}

export const useApp = create<AppState>()(
  persist(
    (set, get) => {
      /**
       * 프로젝트·대화 전환의 공통 경로. 떠나는 대화는 메모리에 보관하고 파일에 저장한다.
       * 들어갈 대화가 메모리에 없으면 빈 상태로 먼저 열고 파일에서 읽어 채운다.
       */
      const enter = (projectId: string, chatId: string | null) => {
        const s = get();
        const target = s.projects.find((p) => p.id === projectId);
        if (!target) return;
        const out = s.activeChat;
        const stash = { ...s.stash };
        // 아직 읽는 중이던 대화는 빈 상태라 보관·저장하지 않는다.
        const keepOut = out && !s.chatLoading;
        if (keepOut)
          stash[out] = {
            conversations: s.conversations,
            rounds: s.rounds,
            roundSeq: s.roundSeq,
            focused: s.focused,
          };
        const cached = chatId ? stash[chatId] : undefined;
        if (chatId) delete stash[chatId];
        set({
          stash,
          activeProject: projectId,
          cwd: target.dirs[0],
          activeChat: chatId,
          chatLoading: !!chatId && !cached,
          ...(cached ?? emptySession()),
        });
        if (keepOut) void persistChat(out);
        if (chatId && !cached) void loadInto(chatId);
      };

      /** 파일에서 대화를 읽어 연다. 그 사이 다른 대화로 옮겼으면 버린다. 실패하면 파일은 두고 새 대화로. */
      const loadInto = async (chatId: string) => {
        try {
          const body = await loadChat(chatId);
          const s = get();
          if (s.activeChat !== chatId) return;
          const meta = s.chats.find((c) => c.id === chatId);
          const root = s.projects.find((p) => p.id === meta?.projectId)?.dirs[0] ?? null;
          const known = new Set(allAgents(s.settings.custom).map((a) => a.id));
          const data = body ? parseChat(body, { known: (id) => known.has(id), root, samePath }) : emptySession();
          set({ ...data, chatLoading: false });
        } catch (err) {
          if (get().activeChat !== chatId) return;
          set({ activeChat: null, chatLoading: false, ...emptySession() });
          toast(set, tr("store.loadFailed", { error: String(err) }), "danger");
        }
      };

      /**
       * 대화 하나의 에이전트별 대화를 고친다 — 열려 있으면 화면 상태, 다른 곳으로 옮겼으면 메모리 사본.
       * (응답 중인 대화는 메모리 사본을 비우지 않으므로 답변이 사라지지 않는다.)
       */
      const patchChat = (
        chatId: string | null,
        fn: (convs: Record<string, Conversation>) => Record<string, Conversation>,
      ) =>
        set((st) => {
          if (!chatId || chatId === st.activeChat) return { conversations: fn(st.conversations) };
          const kept = st.stash[chatId];
          return kept ? { stash: { ...st.stash, [chatId]: { ...kept, conversations: fn(kept.conversations) } } } : {};
        });

      /** 질문을 보낼 때 열린 대화의 목록 정보를 갱신한다 — 새 대화면 이때 목록에 생긴다. */
      const touchChat = (prompt: string, countAsk: boolean) => {
        const s = get();
        const now = Date.now();
        if (s.activeChat && s.chats.some((c) => c.id === s.activeChat)) {
          set((st) => ({
            chats: st.chats.map((c) =>
              c.id === st.activeChat
                ? {
                    ...c,
                    updatedAt: now,
                    lastPrompt: clipPrompt(prompt),
                    asks: c.asks + (countAsk ? 1 : 0),
                  }
                : c,
            ),
          }));
          return;
        }
        const meta: ChatMeta = {
          id: newId(),
          projectId: s.activeProject ?? "",
          title: chatTitle(prompt),
          createdAt: now,
          updatedAt: now,
          lastPrompt: clipPrompt(prompt),
          asks: countAsk ? 1 : 0,
        };
        set((st) => ({ chats: [...st.chats, meta], activeChat: meta.id }));
      };

      /** 설치 대화상자를 닫고 백그라운드로 돌린 경우에만 알린다. */
      const installToast = (id: string, text: string, tone: Toast["tone"]) => {
        if (get().installDialog !== id) toast(set, text, tone);
      };

      /**
       * 설치 명령이 끝난 뒤: 다시 감지해서 실행 파일이 보이면 '완료'(받는 에이전트에 추가), 아니면 '찾지 못함'.
       * 성공 판정은 감지까지 끝난 뒤에 한다 — 그 전엔 계속 '설치 중'으로 보인다.
       * cancelled: 중지를 누른 설치 — 실행 파일이 보이면 중지 직전에 끝난 것이므로 '완료', 아니면 '중지됨'.
       */
      const settleInstall = async (id: string, name: string, cancelled = false) => {
        await get().detect();
        const installed = get().statuses[id]?.installed;
        const status: InstallState["status"] = installed ? "done" : cancelled ? "cancelled" : "missing";
        set((st) =>
          st.installs[id]
            ? {
                installs: {
                  ...st.installs,
                  [id]: { ...st.installs[id], ...(cancelled ? {} : { code: 0 }), endedAt: Date.now(), status },
                },
              }
            : st,
        );
        if (installed) {
          get().setAgentPrefs(id, { enabled: true });
          if (!get().selected.includes(id)) get().toggleAgent(id);
          installToast(id, tr("store.installDone", { name }), "ok");
        } else if (!cancelled) {
          installToast(id, tr("store.installMissing", { name }), "danger");
        }
      };

      /**
       * 이어 받은 설치(restored)는 종료 알림이 오지 않는다 — 백엔드의 진행 중 목록에서 사라질 때까지 가끔 묻는다.
       * 사라지면 끝난 것이므로 감지로 결과를 확인한다.
       */
      let restoreTimer: ReturnType<typeof setTimeout> | null = null;
      const setInstallOf = (id: string, fn: (i: InstallState) => InstallState) =>
        set((st) => (st.installs[id] ? { installs: { ...st.installs, [id]: fn(st.installs[id]) } } : st));
      const pendingRestored = () =>
        Object.entries(get().installs).filter(([, i]) => i.restored && i.status === "running");
      const watchRestored = () => {
        if (restoreTimer || !pendingRestored().length) return;
        restoreTimer = setTimeout(async () => {
          restoreTimer = null;
          try {
            const running = new Map((await runningInstalls()).map((r) => [r.command.trim(), r.runId]));
            for (const [id, i] of pendingRestored()) {
              const runId = running.get(i.command.trim());
              if (runId !== undefined) {
                // 실행 id 를 아직 모르면(같은 설치라며 거절된 경우) 채워 둔다 — 그래야 중지할 수 있다.
                if (!i.runId) setInstallOf(id, (x) => ({ ...x, runId }));
                continue;
              }
              // 사라졌다 = 끝났다. 감지로 결과를 확인한다 — 중지를 누른 설치도 바로 전에 끝났을 수 있다.
              await settleInstall(id, findAgent(get().settings.custom, id)?.name ?? id, !!i.cancelling);
            }
          } catch {
            /* 물어보지 못했으면 다음 차례에 다시 묻는다 */
          }
          watchRestored();
        }, RESTORE_POLL_MS);
      };

      return {
        statuses: {},
        detecting: false,
        platform: "windows",
        selected: ["claude", "codex"],
        cwd: null,
        projects: [],
        activeProject: null,
        stash: {},
        chats: [],
        activeChat: null,
        chatLoading: false,
        chatTrash: [],
        settings: { permission: "safe", agents: {}, custom: [] },
        conversations: {},
        rounds: [],
        focused: null,
        installs: {},
        roundSeq: 0,
        layout: "auto",
        sidebarCollapsed: null,
        installDialog: null,
        compare: null,
        settingsTab: null,
        settingsFocus: null,
        toasts: [],
        secrets: {},
        draft: "",
        panelDrafts: {},
        updating: false,
        setPanelDraft: (id, v) => set((s) => ({ panelDrafts: { ...s.panelDrafts, [id]: v } })),

        setDraft: (draft) => set({ draft }),

        refreshSecrets: async () => {
          const catalog = envCatalog(allAgents(get().settings.custom));
          if (!catalog.length) return;
          const list = await secretStatus(catalog.map((c) => ({ name: c.spec.name, reveal: !c.spec.secret })));
          set({ secrets: Object.fromEntries(list.map((x) => [x.name, x])) });
        },

        saveSecret: async (name, value) => {
          await setSecret(name, value);
          await get().refreshSecrets();
        },

        removeSecret: async (name) => {
          await deleteSecret(name);
          await get().refreshSecrets();
        },

        detect: async () => {
          set({ detecting: true });
          try {
            const { settings } = get();
            const probes = allAgents(settings.custom).map((a) => ({
              id: a.id,
              program: a.program,
              exePath: settings.agents[a.id]?.path?.trim() || null,
              versionArgs: a.versionArgs ?? null,
            }));
            const [list, home, platform] = await Promise.all([detectAgents(probes), defaultCwd(), getPlatform()]);
            set({
              statuses: Object.fromEntries(list.map((t) => [t.id, t])),
              platform,
            });
            const st = get();
            if (!st.projects.length && home) {
              const p = makeProject(newId(), [st.cwd ?? home]);
              // 감지하는 동안(첫 실행) 이미 질문했다면 그 대화를 이 프로젝트로 데려온다.
              set((s2) => ({
                projects: [p],
                activeProject: p.id,
                cwd: p.dirs[0],
                chats: adoptOrphans(s2.chats, p.id),
              }));
            } else if (!st.cwd) {
              const p = st.projects.find((x) => x.id === st.activeProject) ?? st.projects[0];
              if (p) set((s2) => ({ activeProject: p.id, cwd: p.dirs[0], chats: adoptOrphans(s2.chats, p.id) }));
            }
          } finally {
            set({ detecting: false });
          }
        },

        toggleAgent: (id) => {
          const cur = get();
          if (cur.selected.includes(id) && isBusy(convOf(cur.conversations, id))) {
            toast(set, tr("store.running"), "danger");
            return;
          }
          set((s) => {
            const on = s.selected.includes(id);
            const order = allAgents(s.settings.custom).map((a) => a.id);
            const selected = on
              ? s.selected.filter((x) => x !== id)
              : order.filter((x) => x === id || s.selected.includes(x));
            return {
              selected,
              focused: on && s.focused === id ? null : s.focused,
            };
          });
        },

        setCwd: (cwd) => get().openFolders([cwd], "open"),

        openFolders: (raw, mode = "open") => {
          const dirs = mergeDirs([], raw);
          if (!dirs.length) return;
          const s = get();
          const active = s.projects.find((p) => p.id === s.activeProject);
          if (mode === "add" && active) {
            get().addProjectDirs(active.id, dirs);
            return;
          }
          const found = findProject(s.projects, dirs);
          if (found) {
            get().switchProject(found.id);
            return;
          }
          const p = makeProject(newId(), dirs);
          set((st) => ({ projects: [...st.projects, p] }));
          get().switchProject(p.id);
        },

        switchProject: (id) => {
          const s = get();
          if (id === s.activeProject) return true;
          const target = s.projects.find((p) => p.id === id);
          if (!target) return false;
          // 응답 중이어도 옮길 수 있다 — 답변은 원래 대화에 계속 쌓인다.
          if (!s.activeProject) {
            // 프로젝트가 정해지기 전에 나눈 대화는 이 프로젝트로 옮긴다. 다른 폴더에서 만든 세션은 이어갈 수 없으니 끊는다.
            set((st) => ({
              activeProject: id,
              cwd: target.dirs[0],
              chats: adoptOrphans(st.chats, id),
              // cwd 가 없었으면(감지 전) CLI 는 홈 폴더에서 세션을 만들었다 — 그것도 다른 폴더다.
              ...(!st.cwd || !samePath(st.cwd, target.dirs[0])
                ? { conversations: dropSessions(st.conversations) }
                : {}),
            }));
            return true;
          }
          // 그 프로젝트에서 가장 최근에 질문한 대화를 연다 (없으면 새 대화).
          enter(id, projectChats(s.chats, id)[0]?.id ?? null);
          return true;
        },

        addProjectDirs: (id, dirs) => {
          const p = get().projects.find((x) => x.id === id);
          if (!p) return;
          const merged = mergeDirs(p.dirs, dirs);
          const added = merged.length - p.dirs.length;
          if (!added) return;
          set((s) => ({
            projects: s.projects.map((x) => (x.id === id ? { ...x, dirs: merged } : x)),
          }));
          toast(set, tn("store.dirsAdded", added, { project: p.name }), "ok");
        },

        removeProjectDir: (id, dir) => {
          const s = get();
          const p = s.projects.find((x) => x.id === id);
          if (!p || p.dirs.length < 2) return;
          const rootChanges = samePath(p.dirs[0], dir);
          if (rootChanges && projectRunning(s, id)) {
            toast(set, tr("store.busyRoot"), "danger");
            return;
          }
          const dirs = p.dirs.filter((d) => !samePath(d, dir));
          set((st) => ({
            projects: st.projects.map((x) => (x.id === id ? { ...x, dirs } : x)),
            ...(rootChanges ? rootChanged(st, id, dirs[0]) : {}),
          }));
        },

        setProjectRoot: (id, dir) => {
          const s = get();
          const p = s.projects.find((x) => x.id === id);
          if (!p || samePath(p.dirs[0], dir)) return;
          if (projectRunning(s, id)) {
            toast(set, tr("store.busyRoot"), "danger");
            return;
          }
          const dirs = mergeDirs([dir], p.dirs);
          set((st) => ({
            projects: st.projects.map((x) => (x.id === id ? { ...x, dirs } : x)),
            ...rootChanged(st, id, dirs[0]),
          }));
        },

        renameProject: (id, name) =>
          set((s) => ({
            projects: s.projects.map((x) => (x.id === id && name.trim() ? { ...x, name: name.trim() } : x)),
          })),

        removeProject: (id) => {
          const s = get();
          if (s.projects.length < 2) return; // 항상 프로젝트 하나는 남긴다
          if (projectRunning(s, id)) {
            toast(set, tr("store.busyRoot"), "danger");
            return;
          }
          if (id === s.activeProject) {
            // 목록에서 바로 아래(없으면 위) 프로젝트로 옮겨 간다.
            const i = s.projects.findIndex((x) => x.id === id);
            const other = s.projects[i + 1] ?? s.projects[i - 1];
            if (!get().switchProject(other.id)) return;
          }
          // 이 프로젝트의 저장된 대화도 함께 지운다 (폴더 자체는 건드리지 않는다).
          const gone = get()
            .chats.filter((c) => c.projectId === id)
            .map((c) => c.id);
          set((st) => {
            const stash = { ...st.stash };
            for (const cid of gone) delete stash[cid];
            return {
              projects: st.projects.filter((x) => x.id !== id),
              chats: st.chats.filter((c) => c.projectId !== id),
              stash,
            };
          });
          removeChatFiles(gone);
        },

        newChat: () => {
          const s = get();
          if (!s.activeChat || !s.activeProject) return; // 이미 새 대화
          enter(s.activeProject, null);
        },

        openChat: (id) => {
          const s = get();
          if (id === s.activeChat) return true;
          const meta = s.chats.find((c) => c.id === id);
          if (!meta || !s.projects.some((p) => p.id === meta.projectId)) return false;
          enter(meta.projectId, id);
          return true;
        },

        renameChat: (id, title) => {
          const t = title.trim();
          if (!t) return;
          set((s) => ({
            chats: s.chats.map((c) => (c.id === id ? { ...c, title: safeSlice(t, 0, 120) } : c)),
          }));
        },

        deleteChat: (id) => {
          const s = get();
          if (!s.chats.some((c) => c.id === id)) return;
          if (chatRunning(s, id)) {
            toast(set, tr("store.busyChat"), "danger");
            return;
          }
          set((st) => {
            const stash = { ...st.stash };
            delete stash[id];
            const chats = st.chats.filter((c) => c.id !== id);
            // 열려 있던 대화를 지우면 빈 새 대화가 된다.
            return id === st.activeChat
              ? {
                  chats,
                  stash,
                  activeChat: null,
                  chatLoading: false,
                  ...emptySession(),
                }
              : { chats, stash };
          });
          removeChatFiles([id]);
        },

        restoreChat: async () => {
          // 지난번에 지우지 못한 대화 파일 — 한 번만 조용히 다시 지운다 (실패해도 매번 알리지 않게 휴지통은 비운다).
          const { chatTrash, chats } = get();
          if (chatTrash.length) {
            const stale = chatTrash.filter((id) => !chats.some((c) => c.id === id));
            set({ chatTrash: [] });
            if (stale.length) void deleteChats(stale).catch(() => {});
          }
          let s = get();
          if (!s.activeChat) return;
          let meta = s.chats.find((c) => c.id === s.activeChat);
          if (meta?.projectId === "" && s.activeProject) {
            set((st) => ({ chats: adoptOrphans(st.chats, st.activeProject!) }));
            s = get();
            meta = s.chats.find((c) => c.id === s.activeChat);
          }
          const project = meta && s.projects.find((p) => p.id === meta.projectId);
          if (!meta || !project) {
            set({ activeChat: null });
            return;
          }
          if (Object.values(s.conversations).some((c) => c.turns.length)) return; // 이미 대화가 열려 있다
          // 열려 있던 대화가 다른 프로젝트 것이면 그 프로젝트로 연다 (버리지 않는다).
          set({ chatLoading: true, activeProject: project.id, cwd: project.dirs[0] });
          await loadInto(meta.id);
        },

        flushChats: async () => {
          const s = get();
          if (s.activeChat && !s.chatLoading) void persistChat(s.activeChat);
          // 뒤에서 답변을 받던 대화도 지금까지 받은 만큼 남긴다.
          for (const id of Object.keys(s.stash)) if (s.chats.some((c) => c.id === id)) void persistChat(id);
          while (saving.size) await Promise.all([...saving.values()]);
        },

        setPermission: (permission) => set((s) => ({ settings: { ...s.settings, permission } })),

        setLanguage: (language) => {
          set((s) => ({ settings: { ...s.settings, language } }));
          setLocale(resolveLanguage(language));
        },

        setAgentPrefs: (id, patch) => {
          if (patch.enabled === false && agentRunningAnywhere(get(), id)) {
            toast(set, tr("store.running"), "danger");
            return;
          }
          set((s) => {
            const prefs = { ...s.settings.agents[id], ...patch };
            const settings = {
              ...s.settings,
              agents: { ...s.settings.agents, [id]: prefs },
            };
            // 목록에서 끄면 선택에서도 뺀다.
            const selected = patch.enabled === false ? s.selected.filter((x) => x !== id) : s.selected;
            return {
              settings,
              selected,
              focused: patch.enabled === false && s.focused === id ? null : s.focused,
            };
          });
        },

        saveCustom: (agent) =>
          set((s) => {
            const exists = s.settings.custom.some((c) => c.id === agent.id);
            const custom = exists
              ? s.settings.custom.map((c) => (c.id === agent.id ? agent : c))
              : [...s.settings.custom, agent];
            return { settings: { ...s.settings, custom } };
          }),

        removeCustom: (id) => {
          if (agentRunningAnywhere(get(), id)) {
            toast(set, tr("store.running"), "danger");
            return;
          }
          set((s) => {
            const agents = { ...s.settings.agents };
            delete agents[id];
            const { [id]: _gone, ...conversations } = s.conversations;
            const stash = Object.fromEntries(
              Object.entries(s.stash).map(([pid, k]) => {
                const { [id]: _old, ...rest } = k.conversations;
                return [pid, { ...k, conversations: rest, rounds: dropBest(k.rounds, id) }];
              }),
            );
            const panelDrafts = { ...s.panelDrafts };
            delete panelDrafts[id];
            return {
              conversations,
              rounds: dropBest(s.rounds, id),
              stash,
              panelDrafts,
              settings: {
                ...s.settings,
                custom: s.settings.custom.filter((c) => c.id !== id),
                agents,
              },
              selected: s.selected.filter((x) => x !== id),
              focused: s.focused === id ? null : s.focused,
            };
          });
          persistActive();
        },

        setFocused: (focused) => set({ focused }),

        broadcast: (prompt) => {
          const s = get();
          const targets = s.selected.filter((id) => {
            const def = findAgent(s.settings.custom, id);
            return (
              def && isEnabled(s, def) && s.statuses[id]?.installed !== false && !isBusy(convOf(s.conversations, id))
            );
          });
          if (!targets.length) return false;
          if (s.chatLoading) {
            toast(set, tr("store.loading"), "danger");
            return false;
          }
          if (s.updating) {
            toast(set, tr("store.updating"), "danger");
            return false;
          }
          // 보낼 수 없는 에이전트(길이 초과)는 빼고 알린다. 아무에게도 못 보내면 대화도 질문 기록도 만들지 않는다.
          const ready = targets.filter((id) => {
            const check = preparePrompt(s, findAgent(s.settings.custom, id)!, prompt);
            if (!check.ok) toast(set, check.error, "danger");
            return check.ok;
          });
          if (!ready.length) return false;
          touchChat(prompt, true);
          const seq = s.roundSeq + 1;
          const round: Round = {
            id: newId(),
            seq,
            prompt,
            agentIds: ready,
            startedAt: Date.now(),
          };
          set({ rounds: [...keepRounds(s.rounds), round], roundSeq: seq });
          for (const id of ready) void get().ask(id, prompt, round.id);
          return true;
        },

        ask: (agentId, prompt, roundId, opts) => {
          const s = get();
          const def = findAgent(s.settings.custom, agentId);
          if (!def) return false;
          if (isBusy(convOf(s.conversations, agentId))) return false;
          if (s.chatLoading) {
            toast(set, tr("store.loading"), "danger");
            return false;
          }
          if (s.updating) {
            toast(set, tr("store.updating"), "danger");
            return false;
          }
          const sent = preparePrompt(s, def, prompt, opts?.history !== false);
          if (!sent.ok) {
            toast(set, sent.error, "danger");
            return false;
          }
          const { sessionId } = sent;
          const prefs = s.settings.agents[agentId] ?? {};

          // 동시 질문(라운드)은 broadcast 가 이미 한 번으로 셌다. 목록에는 긴 프롬프트 대신 표시말을 적는다.
          const label = opts?.label?.trim() || undefined;
          touchChat(label ?? prompt, !roundId);
          // 이 턴이 속한 대화 — 사용자가 다른 대화·프로젝트로 옮겨도 답변은 여기로 간다.
          const chatId = get().activeChat;
          const save = () => {
            if (chatId) void persistChat(chatId);
          };
          // 긴 응답은 출력이 오는 동안에도 10초마다 저장한다 — 앱이 비정상 종료돼도 받은 만큼 남게.
          let savedAt = Date.now();
          const saveNow = () => {
            savedAt = Date.now();
            save();
          };

          const turn: Turn = {
            id: newId(),
            agentId,
            roundId,
            roundSeq: roundId ? s.rounds.find((r) => r.id === roundId)?.seq : undefined,
            prompt,
            ...(label ? { label } : {}),
            text: "",
            activities: [],
            warnings: [],
            stderr: [],
            raw: [],
            status: "running",
            startedAt: Date.now(),
            usedHistoryFallback: sent.used,
          };
          patchChat(chatId, (convs) => patchConv(convs, agentId, (c) => ({ ...c, turns: [...c.turns, turn] })));
          save(); // 앱이 갑자기 닫혀도 질문은 남게

          const patch = (fn: (t: Turn) => Turn) =>
            patchChat(chatId, (convs) => updateTurn(convs, agentId, turn.id, fn));
          const parse = createParser(def.parser);

          const onEvent = (e: RunEvent) => {
            switch (e.event) {
              case "started":
                patch((t) => ({ ...t, command: e.data.command }));
                // 프로세스 등록 직전에 눌린 중지는 백엔드가 몰랐을 수 있으니 여기서 한 번 더 보낸다.
                if (cancelRequested.delete(turn.id)) void cancelRun(turn.id);
                break;
              case "stderr": {
                const line = stripAnsi(e.data.line);
                // 앱(백엔드)이 직접 보낸 알림은 로그에 묻히지 않게 경고로 띄운다.
                if (line.startsWith(APP_NOTICE)) {
                  const msg = line.slice(APP_NOTICE.length);
                  patch((t) => ({ ...t, warnings: [...t.warnings, msg] }));
                } else if (line.trim())
                  patch((t) => ({
                    ...t,
                    stderr: [...t.stderr.slice(-199), line],
                  }));
                break;
              }
              case "stdout": {
                const events = parse(e.data.line);
                if (!events.length) return;
                const session = events.findLast((x) => x.kind === "session");
                patchChat(chatId, (convs) => {
                  let conversations = updateTurn(convs, agentId, turn.id, (t) => events.reduce(applyEvent, t));
                  if (session?.kind === "session" && def.resume) {
                    conversations = patchConv(conversations, agentId, (c) => ({ ...c, sessionId: session.id }));
                  }
                  return conversations;
                });
                if (Date.now() - savedAt > 10_000) saveNow();
                break;
              }
              case "exit":
                // run_process 는 프로세스를 띄우자마자 반환하므로, 보류된 중지 표시는 여기(종료)에서 정리한다.
                cancelRequested.delete(turn.id);
                patchChat(chatId, (convs) => {
                  let conversations = updateTurn(convs, agentId, turn.id, (t) =>
                    finalizeTurn(t, e.data.code, e.data.cancelled),
                  );
                  const done = convOf(conversations, agentId).turns.find((t) => t.id === turn.id);
                  // 세션 이어가기 자체가 실패한 경우(본문 없음) 다음엔 새 세션 + 기록 첨부로 재시도되게 한다.
                  if (done?.status === "error" && sessionId && !done.text.trim()) {
                    conversations = patchConv(conversations, agentId, (c) => ({ ...c, sessionId: null }));
                  }
                  return conversations;
                });
                save();
                break;
            }
          };

          // 앱에 값이 저장된 변수만 넘긴다 (시스템 환경 변수는 원래대로 상속됨).
          const envKeys = (def.env ?? []).map((e) => e.name).filter((n) => s.secrets[n]?.stored);
          // 프로젝트 추가 폴더: 지원 CLI 는 플래그로, 아니면 새 세션 첫 질문 머리말로 알려 준다.
          const extraDirs = s.projects.find((p) => p.id === s.activeProject)?.dirs.slice(1) ?? [];

          const run = async () => {
            try {
              // 사라졌거나 연결이 끊긴 추가 폴더는 빼고 알린다 (CLI 가 경로 오류로 실패하지 않게).
              const live = extraDirs.length ? await existingDirs(extraDirs) : [];
              if (cancelRequested.delete(turn.id)) {
                patch((t) => finalizeTurn(t, null, true));
                save();
                return;
              }
              const missing = extraDirs.filter((d) => !live.includes(d));
              if (missing.length) {
                const note = tr("store.missingDirs", { dirs: missing.join(", ") });
                patch((t) => ({ ...t, warnings: [...t.warnings, note] }));
              }
              const { flagged, other } = splitDirsForFlag(def.addDirFlag, live);
              const built = def.build({
                prompt: other.length && !sessionId ? dirsPreamble(other) + sent.prompt : sent.prompt,
                addDirs: flagged,
                sessionId,
                model: prefs.model?.trim() || null,
                permission: s.settings.permission,
                extraArgs: splitArgs(prefs.extraArgs ?? ""),
                env: envKeys,
              });
              await runProcess(
                {
                  runId: turn.id,
                  program: def.program,
                  exePath: prefs.path?.trim() || null,
                  args: built.args,
                  stdin: built.stdin,
                  cwd: s.cwd,
                  envKeys,
                },
                onEvent,
              );
            } catch (err) {
              cancelRequested.delete(turn.id);
              patch((t) => ({
                ...t,
                status: "error",
                error: String(err),
                endedAt: Date.now(),
              }));
              save();
            }
          };
          return run();
        },

        cancel: (id) => {
          const last = convOf(get().conversations, id).turns.at(-1);
          if (last?.status !== "running") return;
          // 프로세스가 뜨기 전(추가 폴더 확인 중)에 누른 중지도 놓치지 않게 표시해 둔다.
          if (!last.command) cancelRequested.add(last.id);
          void cancelRun(last.id);
        },

        cancelAll: () => {
          for (const id of Object.keys(get().conversations)) get().cancel(id);
        },

        cancelEverywhere: () => {
          const s = get();
          for (const convs of [s.conversations, ...Object.values(s.stash).map((k) => k.conversations)])
            for (const c of Object.values(convs)) {
              const last = c.turns.at(-1);
              if (last?.status !== "running") continue;
              if (!last.command) cancelRequested.add(last.id);
              void cancelRun(last.id);
            }
        },

        setBest: (roundId, agentId) => {
          const s = get();
          const round = s.rounds.find((r) => r.id === roundId);
          if (!round) return;
          // 끝난 답변에만 표시할 수 있다 (지우는 것은 언제든).
          if (round.best !== agentId && !isFinished(roundTurn(s.conversations[agentId], roundId))) return;
          set((st) => ({
            rounds: st.rounds.map((r) => {
              if (r.id !== roundId) return r;
              const { best: was, ...rest } = r;
              return was === agentId ? rest : { ...rest, best: agentId };
            }),
          }));
          persistActive();
        },

        synthesize: (agentId, roundId, sourceIds) => {
          const s = get();
          const round = s.rounds.find((r) => r.id === roundId);
          const def = findAgent(s.settings.custom, agentId);
          if (!round || !def) return false;
          if (isBusy(convOf(s.conversations, agentId))) {
            toast(set, tr("store.agentBusy", { name: def.name }), "danger");
            return false;
          }
          if (s.chatLoading) {
            toast(set, tr("store.loading"), "danger");
            return false;
          }
          if (s.updating) {
            toast(set, tr("store.updating"), "danger");
            return false;
          }
          // 받는 에이전트도 이미 답했는지 — 그 답도 견줄 거리다.
          const mine = roundTurn(s.conversations[agentId], roundId);
          const own = isFinished(mine);
          const sources = [...new Set(sourceIds)]
            .filter((id) => id !== agentId)
            .flatMap((id) => {
              const t = roundTurn(s.conversations[id], roundId);
              const d = findAgent(s.settings.custom, id);
              return d && isFinished(t) ? [{ name: d.name, text: t.text }] : [];
            });
          if (!sources.length || sources.length + (own ? 1 : 0) < 2) {
            toast(set, tr("store.synthNeed"), "danger");
            return false;
          }
          // 세션을 이어 가면 자기 답은 CLI 가 기억하고, 세션이 없어도 길이 제한이 없으면 앞선 문답 첨부로 전해진다.
          // 길이 제한이 있는데 세션이 없으면 첨부한 기록이 잘려 자기 답이 빠지거나 일부만 간다 — 그때는 자기 답도
          // 다른 답변과 같은 몫 나누기로 프롬프트에 직접 넣고, 이전 문답은 붙이지 않는다.
          const { sessionId, limit, measure } = promptRoom(s, def);
          const ownAnswer = own && !sessionId && limit !== null ? { name: def.name, text: mine.text } : undefined;
          const build = (room: number | null) =>
            buildSynthesisPrompt({
              question: round.prompt,
              answers: sources,
              includeOwn: own,
              own: ownAnswer,
              ...synthesisBudget(room),
            });
          let prompt = build(limit);
          // 몫은 글자 수로 나눴다 — 이스케이프로 길어지는 글자(따옴표·%)가 많아 넘치면 넘친 만큼 몫을 줄여 다시 만든다.
          // 그래도 넘치면 ask 가 길이 초과로 알린다.
          if (limit !== null)
            for (let room = limit, i = 0; i < 8; i++) {
              const over = measure(prompt) - limit;
              if (over <= 0) break;
              room = Math.max(0, room - Math.ceil(over * 1.25));
              prompt = build(room);
            }
          const sent = get().ask(agentId, prompt, undefined, {
            label: synthesisLabel(
              sources.map((x) => x.name),
              own,
            ),
            ...(ownAnswer ? { history: false } : {}),
          });
          return sent !== false;
        },

        openCompare: (compare) => set({ compare }),

        exportChat: async (id) => {
          const s = get();
          const meta = s.chats.find((c) => c.id === id);
          if (!meta) return;
          try {
            let session: Pick<ChatSession, "conversations" | "rounds"> | undefined;
            if (id === s.activeChat) {
              if (s.chatLoading) {
                toast(set, tr("store.exportLoading"), "danger");
                return;
              }
              session = s;
            } else session = s.stash[id];
            const project = s.projects.find((p) => p.id === meta.projectId) ?? null;
            const agents = allAgents(s.settings.custom);
            if (!session) {
              // 열려 있지 않은 대화는 파일에서 읽는다.
              const body = await loadChat(id);
              if (!body) {
                toast(set, tr("store.exportEmpty"), "danger");
                return;
              }
              const known = new Set(agents.map((a) => a.id));
              session = parseChat(body, { known: (a) => known.has(a), root: project?.dirs[0] ?? null, samePath });
            }
            const names = new Map(agents.map((a) => [a.id, a.name]));
            const body = chatToMarkdown({
              title: meta.title,
              createdAt: meta.createdAt,
              updatedAt: meta.updatedAt,
              project,
              session,
              agentName: (a) => names.get(a) ?? a,
            });
            const path = await exportMarkdown(exportFileName(meta.title, Date.now()), body);
            if (path) toast(set, tr("store.exportSaved", { path }), "ok");
          } catch (err) {
            toast(set, tr("store.exportFailed", { error: String(err) }), "danger");
          }
        },

        resetConversation: (id) => {
          if (isBusy(convOf(get().conversations, id))) return;
          set((s) => ({
            conversations: {
              ...s.conversations,
              [id]: { sessionId: null, turns: [] },
            },
            // 비운 칸의 답변에 붙어 있던 '좋은 답' 표시도 지운다.
            rounds: dropBest(s.rounds, id),
          }));
          persistActive();
        },

        install: async (id) => {
          const s = get();
          const def = findAgent(s.settings.custom, id);
          const command = def ? installCommand(def, s.platform) : null;
          if (!def || !command || s.installs[id]?.status === "running") return;
          if (s.updating) {
            toast(set, tr("store.updatingInstall"), "danger");
            return;
          }
          // 같은 설치 명령은 한 번만 돌린다 — 같은 명령을 쓰는 다른 에이전트가 설치 중이면 새로 띄우지 않는다.
          const same = (c: string) => c.trim() === command.trim();
          if (Object.values(s.installs).some((i) => i.status === "running" && same(i.command))) {
            toast(set, tr("store.sameInstall"), "danger");
            return;
          }
          const runId = newId();
          const setInstall = (fn: (i: InstallState) => InstallState) =>
            set((st) => (st.installs[id] ? { installs: { ...st.installs, [id]: fn(st.installs[id]) } } : st));
          set((st) => ({
            installs: {
              ...st.installs,
              [id]: {
                runId,
                command,
                status: "running",
                log: [],
                startedAt: Date.now(),
              },
            },
          }));
          const push = (line: string) =>
            setInstall((i) => ({
              ...i,
              log: [...i.log.slice(-499), stripAnsi(line)],
            }));

          try {
            await runInstall({ runId, command }, async (e) => {
              if (e.event === "stdout" || e.event === "stderr") push(e.data.line);
              if (e.event === "exit") {
                const ok = e.data.code === 0 && !e.data.cancelled;
                if (!ok) {
                  setInstall((i) => ({
                    ...i,
                    code: e.data.code,
                    endedAt: Date.now(),
                    status: e.data.cancelled ? "cancelled" : "error",
                  }));
                  if (!e.data.cancelled)
                    installToast(id, tr("store.installFailed", { name: def.name, code: e.data.code ?? "?" }), "danger");
                  return;
                }
                await settleInstall(id, def.name);
              }
            });
          } catch (err) {
            // 이전 화면이 시작한 같은 설치가 아직 돌고 있다 (백엔드가 거절) — 오류가 아니라 그 설치를 이어서 지켜본다.
            if (String(err).includes(INSTALL_BUSY)) {
              // 그 설치의 실행 id 를 물어 채운다 (중지 단추가 보이게). 못 물었으면 지켜보는 동안 채운다.
              const runs = await runningInstalls().catch(() => []);
              const runId = runs.find((r) => r.command.trim() === command.trim())?.runId ?? "";
              setInstall((i) => ({ ...i, runId, restored: true }));
              watchRestored();
              return;
            }
            push(String(err));
            setInstall((i) => ({ ...i, status: "error", endedAt: Date.now() }));
          }
        },

        restoreInstalls: async () => {
          let runs: { runId: string; command: string }[];
          let platform: string;
          try {
            [runs, platform] = await Promise.all([runningInstalls(), getPlatform()]);
          } catch {
            return; // 알아내지 못했으면 그냥 둔다 — 다시 설치를 눌러도 백엔드가 같은 명령은 거절한다
          }
          // 명령 → 실행 id (이어 받은 설치도 중지할 수 있게)
          const running = new Map(runs.map((r) => [r.command.trim(), r.runId]));
          if (!running.size) return;
          const s = get();
          const found: Record<string, InstallState> = {};
          for (const def of allAgents(s.settings.custom)) {
            const command = installCommand(def, platform)?.trim();
            if (!command || !running.has(command) || s.installs[def.id]?.status === "running") continue;
            found[def.id] = {
              runId: running.get(command) ?? "",
              command,
              status: "running",
              log: [],
              startedAt: Date.now(),
              restored: true,
            };
          }
          if (!Object.keys(found).length) return;
          set((st) => ({ installs: { ...st.installs, ...found } }));
          watchRestored();
        },

        cancelInstall: (id) => {
          const i = get().installs[id];
          // 이어 받은 설치도 백엔드가 알려 준 실행 id 로 중지할 수 있다.
          if (i?.status !== "running" || !i.runId) return;
          set((st) => ({ installs: { ...st.installs, [id]: { ...i, cancelling: true } } }));
          // 중지하지 못했으면 '중지하는 중'을 거두고 알린다. 이미 끝나 있었으면(false) 결과를 평소처럼 확인하게 둔다.
          const undo = () => setInstallOf(id, (x) => ({ ...x, cancelling: false }));
          cancelRun(i.runId).then(
            (stopped) => {
              if (!stopped) undo();
            },
            (err) => {
              undo();
              const name = findAgent(get().settings.custom, id)?.name ?? id;
              toast(set, tr("store.installStopFailed", { name, error: String(err) }), "danger");
            },
          );
        },

        retry: (id) => {
          const last = convOf(get().conversations, id).turns.at(-1);
          if (last && last.status !== "running")
            void get().ask(id, last.prompt, last.roundId, last.label ? { label: last.label } : undefined);
        },

        setLayout: (layout) => set({ layout }),
        setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
        openInstall: (installDialog) => set({ installDialog }),
        openSettings: (settingsTab, settingsFocus = null) => set({ settingsTab, settingsFocus }),
        dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

        clearInstall: (id) =>
          set((s) => {
            if (s.installs[id]?.status === "running") return s;
            const installs = { ...s.installs };
            delete installs[id];
            return { installs };
          }),
      };
    },
    {
      name: "multi-chat:v2",
      version: 1,
      storage: changedOnlyStorage(),
      // v0 → v1: 단일 작업 폴더(cwd)를 첫 프로젝트로 옮긴다.
      migrate: (persisted, version) => {
        const st = persisted as Pick<
          AppState,
          | "selected"
          | "cwd"
          | "projects"
          | "activeProject"
          | "settings"
          | "layout"
          | "sidebarCollapsed"
          | "chats"
          | "activeChat"
          | "chatTrash"
        >;
        if (version < 1 && st.cwd && !st.projects?.length) {
          const p = makeProject(newId(), [st.cwd]);
          return { ...st, projects: [p], activeProject: p.id };
        }
        return st;
      },
      // 저장된 언어 설정을 화면 문구와 백엔드 알림에 바로 적용한다.
      onRehydrateStorage: () => (state) => {
        if (state) setLocale(resolveLanguage(state.settings.language));
      },
      partialize: (s) => ({
        selected: s.selected,
        cwd: s.cwd,
        projects: s.projects,
        activeProject: s.activeProject,
        settings: s.settings,
        layout: s.layout,
        sidebarCollapsed: s.sidebarCollapsed,
        chats: s.chats,
        activeChat: s.activeChat,
        chatTrash: s.chatTrash,
      }),
    },
  ),
);

/** 레지스트리 전체 (프리셋 + 커스텀). */
/**
 * 답변 칸을 받는 에이전트: 선택 ∩ 표시 ∩ 설치됨, 그리고 응답 중인 에이전트는 무조건 포함.
 * 커스텀 에이전트 정의는 계산할 때마다 새 객체라 반드시 id 로 비교한다.
 */
export function visibleAgents(
  all: AgentDef[],
  enabled: AgentDef[],
  selected: string[],
  statuses: Record<string, { installed?: boolean } | undefined>,
  conversations: Record<string, Conversation>,
): AgentDef[] {
  const base = enabled.filter((a) => selected.includes(a.id) && statuses[a.id]?.installed !== false);
  const ids = new Set(base.map((a) => a.id));
  const running = all.filter((a) => !ids.has(a.id) && isBusy(convOf(conversations, a.id)));
  return [...base, ...running];
}

export interface ProjectSummary {
  /** 가장 최근 대화에서 마지막으로 보낸 질문. */
  lastPrompt: string | null;
  lastAt: number | null;
  /** 이 프로젝트의 대화 중 응답 중인 것이 있는지 (뒤에서 도는 대화 포함). */
  running: boolean;
  /** 저장된 대화 수. */
  chats: number;
}

/** 응답 중인 대화 id — 열린 대화와 메모리에 보관된(뒤에서 도는) 대화만 응답 중일 수 있다. 정렬해서 돌려준다. */
export function runningChatIds(s: Pick<AppState, "activeChat" | "conversations" | "stash">): string[] {
  const ids = [...(s.activeChat ? [s.activeChat] : []), ...Object.keys(s.stash)];
  return [...new Set(ids)].filter((id) => chatRunning(s, id)).sort();
}

/** 사이드바용 프로젝트 요약 — 대화 목록(메타)과 응답 중인 대화 id 에서 만든다 (출력 한 줄마다 다시 계산하지 않게 순수 함수). */
export function summarizeProjects(
  projectIds: string[],
  chats: ChatMeta[],
  running: ReadonlySet<string>,
): ProjectSummary[] {
  return projectIds.map((id) => {
    const list = projectChats(chats, id);
    const latest = list[0];
    return {
      lastPrompt: latest?.lastPrompt || null,
      lastAt: latest?.updatedAt ?? null,
      running: list.some((c) => running.has(c.id)),
      chats: list.length,
    };
  });
}

export function useAgents(): AgentDef[] {
  const custom = useApp((s) => s.settings.custom);
  const locale = useLocale();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 커스텀 에이전트의 분류 이름이 화면 언어를 따르므로 언어가 바뀌면 다시 만든다
  return useMemo(() => allAgents(custom), [custom, locale]);
}

export function useAgent(id: string): AgentDef | undefined {
  const agents = useAgents();
  return useMemo(() => agents.find((a) => a.id === id), [agents, id]);
}

/** 상단 목록에 보이는 에이전트. */
export function useEnabledAgents(): AgentDef[] {
  const agents = useAgents();
  const settings = useApp((s) => s.settings);
  const statuses = useApp((s) => s.statuses);
  return useMemo(() => agents.filter((a) => isEnabled({ settings, statuses }, a)), [agents, settings, statuses]);
}
