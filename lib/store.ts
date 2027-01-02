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
import { classifyFailure, type AgentAlert } from "./agentAlerts";
import { MAX_ATTACHMENTS, attachmentsPreamble, imagePaths } from "./attachments";
import {
  agentAuthStatus,
  attachFiles,
  attachmentsDir,
  attachmentsSweep,
  cancelRun,
  defaultCwd,
  deleteChats,
  deleteSecret,
  detectAgents,
  discardAttachments,
  existingDirs,
  exportMarkdown,
  getPlatform,
  loadChat,
  runInstall,
  runningInstalls,
  runProcess,
  saveChat,
  savePastedImage,
  secretStatus,
  setSecret,
  workspaceApply,
  workspaceCompare,
  workspaceCapture,
  workspaceDiff,
  workspacePrepare,
  workspaceProbe,
  workspaceRemove,
  workspaceSync,
  workspaceUnapply,
} from "./bridge";
import {
  appliedPaths,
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
import { notifyTurnEnd } from "./notify";
import { createParser, stripAnsi, type ParsedEvent } from "./parsers";
import {
  cleanLinkDirs,
  dirsPreamble,
  findProject,
  makeProject,
  mergeDirs,
  projectLinkDirs,
  samePath,
  splitDirsForFlag,
  type Project,
} from "./projects";
import type { PromptChanges } from "./promptChanges";
import type { PromptTests } from "./promptTests";
import { isFinished, roundTurn } from "./race";
import {
  buildReviewPrompt,
  buildSynthesisPrompt,
  fitPrompt,
  reviewLabel,
  reviewRoundLabel,
  synthesisBudget,
  synthesisLabel,
  type SynthesisSource,
} from "./synthesis";
import {
  chatTesting,
  copyHead,
  runTestRound,
  stopAllTests,
  stopChatTests,
  stopTestRound,
  takeTestLeftovers,
  testRunning,
  testWaits,
} from "./testRuns";
import { newId, safeSlice } from "./text";
import {
  APP_NOTICE,
  WORKSPACE_SKIP_LIMIT,
  untag,
  type AgentStatus,
  type Attachment,
  type FileChange,
  type Permission,
  type RunEvent,
  type SecretStatus,
  type WorkspaceCompare,
  type WorkspaceDiff,
  type WorkspaceInfo,
} from "./tools";

export type { Attachment, FileChange, WorkspaceDiff } from "./tools";
export type { AgentAlert } from "./agentAlerts";
export { appliedPaths } from "./chats";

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
  /**
   * 세션이 없어도 이전 문답을 붙이지 않고 보낸 턴 (ask 의 history: false — 필요한 내용을 프롬프트에 이미 담은
   * 합쳐 정리하기·서로 검토). 다시 보내기도 그대로 보낸다.
   */
  noHistory?: boolean;
  /**
   * 세션을 이어 가는 프롬프트로 보낸 합쳐 정리하기·서로 검토 턴: 세션이 없을 때 대신 보낼 프롬프트(자기 답을 직접
   * 담는다)를 다시 만들 재료 — ask 의 opts.fresh. 프롬프트 전문은 저장하지 않는다. 다시 보낼 때 세션이 없어졌으면
   * 이것으로 다시 만들어 보낸다.
   */
  fresh?: FreshRecipe;
  /** 작업 폴더 분리로 실행한 턴 — 에이전트 worktree 와 이 턴에서 바뀐 파일. 공유 폴더에서 실행했으면 없다. */
  workspace?: TurnWorkspace;
  /** 이 질문에 함께 보낸 첨부 (전송창에서 보낸 동시 질문만). */
  attachments?: Attachment[];
  /** 이 턴의 에이전트 작업 폴더에서 돌린 테스트 (에이전트별 테스트 비교, runTests) — 가장 최근 것 하나. */
  test?: TurnTest;
}

/**
 * 에이전트 작업 폴더에서 프로젝트의 테스트 명령을 돌린 결과.
 * - running: 도는 중 (그대로 저장된 채 앱이 닫혔으면 다시 열 때 cancelled 로 닫는다).
 * - passed / failed: 종료 코드 0 / 그 밖. error: 시작하지 못함 (output 끝 줄에 이유). cancelled: 중지됨.
 * - output: 표준 출력·오류를 섞은 끝 TEST_OUTPUT_KEEP 줄 (ANSI 색 코드는 뗀다).
 * - head: 테스트한 사본의 커밋 — 그 뒤 같은 에이전트가 사본을 더 바꿨는지 알아볼 때.
 */
export interface TurnTest {
  command: string;
  status: "running" | "passed" | "failed" | "error" | "cancelled";
  exitCode?: number | null;
  output: string[];
  startedAt: number;
  endedAt?: number;
  head?: string;
}

/** 자주 쓰는 질문 (모든 프로젝트 공통). 목록은 최근에 쓰거나 저장한 순서. */
export interface SavedPrompt {
  id: string;
  text: string;
  createdAt: number;
  /** 마지막으로 전송창에 넣은 시각. */
  usedAt?: number;
}

/**
 * 세션 없이 보낼 합쳐 정리하기·서로 검토 프롬프트(자기 답을 직접 담는다)를 다시 만들 재료 — 지금 대화의 라운드·답에서
 * 다시 만든다 (freshPrompt).
 * - synthesis: round 라운드의 sources 답변들을 합쳐 정리한다.
 * - review: round 라운드에서 peers 가 낸 답을 서로 검토한다 (자기 것은 빼고 본다).
 */
export type FreshRecipe =
  | { kind: "synthesis"; round: string; sources: string[] }
  | { kind: "review"; round: string; peers: string[] };

/**
 * 작업 폴더 분리(git worktree)로 실행한 턴의 기록. base..head 가 이 턴에서 에이전트가 바꾼 내용이다.
 * - pending: 턴이 끝나 바뀐 내용을 확인(capture)하는 중 — 끝나면 head·files 가 채워지거나 error 가 남는다.
 * - head 가 없으면 바뀐 내용을 확인하지 못한 것 (error 에 이유). files 가 [] 면 바뀐 파일이 없다.
 * - skipped: 너무 커서 기록(files)에서 빠진 새 파일 — worktree 에만 남고 적용되지 않는다. 없으면 필드도 없다.
 * - appliedAt: 원래 작업 폴더에 마지막으로 적용한 시각.
 * - applied: 원래 작업 폴더에 적용한 파일 (FileChange.path, files 순서). 고른 파일만 적용할 수 있어 일부일 수 있다.
 *   예전 기록은 appliedAt 만 있다 — 파일에서 읽을 때 전부로 채운다 (appliedPaths 도 같은 규칙).
 */
export interface TurnWorkspace {
  /** 원래 작업 폴더 (적용할 곳). */
  source: string;
  /** 이 대화·에이전트의 worktree 루트. */
  root: string;
  /** 실행 직전 worktree 의 커밋. */
  base: string;
  head?: string;
  files?: FileChange[];
  skipped?: string[];
  pending?: boolean;
  error?: string;
  appliedAt?: number;
  applied?: string[];
}

export interface Conversation {
  sessionId: string | null;
  turns: Turn[];
  /**
   * 세션이 만들어질 때 작업 폴더 분리로 실행했는지 — CLI 세션은 폴더에 묶이므로, 분리 여부가 지금과 다르면
   * 그 세션은 이어 가지 않고 앞선 문답을 붙여 새로 시작한다. 없으면 false (공유 폴더).
   */
  isolated?: boolean;
}

export interface Round {
  id: string;
  seq: number;
  /** 질문 — 서로 검토 라운드면 짧은 표시말 ("R3 답변 서로 검토"). */
  prompt: string;
  agentIds: string[];
  startedAt: number;
  /** 이 질문에서 '좋은 답'으로 표시한 에이전트 (하나만). */
  best?: string;
  /** "review" = 다른 라운드의 답변을 에이전트끼리 서로 검토하게 한 라운드 (crossReview). */
  kind?: "review";
  /** 서로 검토 라운드가 검토한 원래 라운드 id. */
  source?: string;
  /**
   * 서로 검토 라운드가 검토한 원래 질문 (prompt 는 표시말). 원래 라운드가 오래돼 목록에서 빠져도 이 라운드를
   * 다시 검토할 수 있게 담아 둔다.
   */
  question?: string;
  /** 이 질문에 함께 보낸 첨부. */
  attachments?: Attachment[];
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
  /** 창을 보고 있지 않을 때 답이 다 오면 OS 알림을 띄울지. 없으면 켜짐. */
  notify?: boolean;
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
  /** ok 성공 · danger 실패 · info 알아 둘 것 (실패가 아닌 정보). */
  tone: "ok" | "danger" | "info";
  /** 알림 안의 단추 하나 ("되돌리기"). 누르면 알림도 닫힌다. */
  action?: { label: string; run: () => void };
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
  /** 사용자의 홈 폴더 — 프로젝트를 고르지 않고 홈에서 실행하려는지 알아볼 때 쓴다. 아직 모르면 null. */
  home: string | null;
  /** 앱에 값을 저장해 둔 환경 변수 이름 (값은 아니다) — 저장소를 못 읽을 때 "저장한 적 없음"과 구분한다. */
  savedSecrets: string[];
  /** 동시 전송창 입력 (추천 질문 칩이 채운다). */
  draft: string;
  /** 칸별 이어서 묻기 입력 — 배치가 바뀌어 칸이 다시 그려져도 남게 스토어에 둔다. */
  panelDrafts: Record<string, string>;
  /** 앱 업데이트를 받는 중 (lib/update.ts 가 켠다) — 곧 앱이 다시 시작되므로 새 질문·설치를 받지 않는다. */
  updating: boolean;
  /**
   * 동시 전송창에 넣어 둔 첨부 (최대 MAX_ATTACHMENTS 개, 앱을 다시 켜도 남는다).
   * 보내면(broadcast 가 true) 비워지고, 빼면(removeAttachment) 사본 파일도 지운다.
   */
  attachments: Attachment[];
  /**
   * 에이전트별 상태 알림 (에이전트 id → 알림, 앱 설정과 함께 저장된다). 턴이 사용 한도·로그인 문제로 실패하면
   * 남기고, 그 에이전트의 다음 턴이 성공하면 지운다. 로그인 확인(checkLogins)도 auth 알림을 남기거나 지운다.
   * limit 의 until 이 지나면 화면이 숨긴다 (alertVisible) — 지우지는 않는다.
   */
  agentAlerts: Record<string, AgentAlert>;
  /** 자주 쓰는 질문 (모든 프로젝트 공통, 최대 SAVED_PROMPTS_MAX 개, 최근에 쓰거나 저장한 순). */
  savedPrompts: SavedPrompt[];
  /** 테스트가 도는 질문(라운드 id) — 어느 대화에서든 (runTests 가 끝날 때까지, 저장하지 않는다). roundTesting 으로 본다. */
  testing: string[];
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
  /**
   * 작업 폴더 분리를 켜고 끈다 (프로젝트마다). 그 프로젝트에 응답 중인 대화가 있으면 알리고 바꾸지 않는다.
   * 켜면 다음 질문부터 에이전트마다 자기 git worktree 에서 실행한다 (git 저장소가 아니면 공유 폴더에서, 턴에 경고).
   */
  setIsolation: (projectId: string, on: boolean) => void;
  /**
   * 프로젝트의 테스트 설정을 바꾼다. 넘긴 칸만 바꾼다.
   * testCommand: 앞뒤 공백을 떼고, 비면 지운다 (테스트 단추가 설정을 연다).
   * linkDirs: 연결할 설치 폴더 — cleanLinkDirs 로 정리해 담는다 ([] = 아무것도 연결하지 않음).
   * autoTest: 답이 모두 끝나면 테스트를 저절로 돌릴지 (autoTestRound).
   */
  setProjectTesting: (projectId: string, patch: { testCommand?: string; linkDirs?: string[]; autoTest?: boolean }) => void;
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
  /** 완료 알림 켜기·끄기. */
  setNotify: (on: boolean) => void;
  setAgentPrefs: (id: string, patch: AgentPrefs) => void;
  saveCustom: (agent: CustomAgent) => void;
  removeCustom: (id: string) => void;
  setFocused: (id: string | null) => void;
  /**
   * 받는 에이전트들에게 한 번에 묻는다. 전송창의 첨부(attachments)도 함께 보낸다.
   * 한 곳에도 보내지 못했으면 false — 화면은 그때 입력과 첨부를 비우지 않는다. 질문 글이 비어 있으면 첨부만으로는 보내지 않는다.
   */
  broadcast: (prompt: string) => boolean;
  /**
   * 한 에이전트에게 묻는다. 보내지 못했으면(응답 중·불러오는 중·업데이트 중·길이 초과) 곧바로 false,
   * 보냈으면 실행이 시작될 때까지 기다릴 수 있는 Promise.
   * opts.label: 질문 자리에 prompt 대신 보일 짧은 표시말 (앱이 만든 긴 프롬프트를 보낼 때).
   * opts.history: false 면 세션이 없어도 이전 문답을 붙이지 않는다 (필요한 내용을 프롬프트에 이미 담은 경우).
   * opts.attachments: 함께 보낼 첨부 — 프롬프트 앞에 경로 목록을 붙이고(길이 검사에 포함), 턴에 기록한다.
   * opts.fresh: 세션을 이어 갈 줄 알고 만든 prompt 를, 세션을 못 쓰게 되면(보낼 때 이미 없음·실행 직전에 분리할 수
   * 없게 됨) 대신 보낼 프롬프트의 재료 — 세션이 기억할 내용(자기 답)을 직접 담아 이전 문답 없이 보낸다 (합쳐
   * 정리하기·서로 검토). 재료가 사라졌으면(라운드가 빠짐) prompt 를 그대로 보낸다.
   */
  ask: (
    id: string,
    prompt: string,
    roundId?: string,
    opts?: { label?: string; history?: boolean; attachments?: Attachment[]; fresh?: FreshRecipe },
  ) => false | Promise<void>;
  /**
   * 서로 검토시키기: roundId 라운드의 끝난 답변들을 참여 에이전트끼리 서로 검토하게 한다. 각 에이전트는 다른 참여
   * 에이전트들의 답변에서 틀린 곳·빠진 곳을 짚고 자기 답변과 견줘 고친 최종 답변을 쓴다. 결과는 새 라운드
   * (kind "review", source = roundId)로 나란히 나온다.
   * 작업 폴더 분리로 실행한 답이면 바꾼 코드의 차이도 읽어 함께 보낸다.
   * agentIds: 참여 에이전트 (없으면 reviewCandidates). 끝난 답변이 2개 이상이어야 한다. 보냈으면 true.
   */
  crossReview: (roundId: string, agentIds?: string[]) => Promise<boolean>;
  /**
   * 작업 폴더 분리로 실행한 턴의 차이 (unified diff). 아직 확인 중이거나 확인하지 못했으면 지금 언어의 오류로 거절된다.
   * 바뀐 파일이 없으면 빈 글.
   */
  loadWorkspaceDiff: (agentId: string, turnId: string) => Promise<WorkspaceDiff>;
  /**
   * 같은 질문(roundId)에서 두 에이전트가 같은 파일(path)을 어떻게 다르게 남겼는지 (left 의 결과 → right 의 결과).
   * 어느 한쪽이라도 아직 확인 중이거나 확인하지 못했으면 loadWorkspaceDiff 처럼 거절된다.
   */
  loadWorkspaceCompare: (roundId: string, left: string, right: string, path: string) => Promise<WorkspaceCompare>;
  /**
   * 그 턴의 변경을 원래 작업 폴더에 적용한다 (열린 대화의 턴). 결과는 알림으로도 알린다. 적용했으면 true.
   * paths: 적용할 파일 (FileChange.path). 없으면 아직 적용하지 않은 파일 전부. 그 턴의 바뀐 파일이 아닌 경로는 뺀다.
   * 이미 적용한 파일은 다시 적용하지 않는다 — 적용한 파일은 workspace.applied 에 쌓인다.
   */
  applyWorkspace: (agentId: string, turnId: string, paths?: string[]) => Promise<boolean>;
  /**
   * 원래 작업 폴더에 적용한 그 턴의 변경을 걷어낸다. 하나라도 걷어낼 수 없으면(적용한 뒤 같은 곳이 바뀜) 아무것도 바꾸지
   * 않는다. 결과는 알림으로도 알린다. 되돌렸으면 true — 되돌린 파일은 workspace.applied 에서 빠져 다시 적용할 수 있다.
   * paths: 되돌릴 파일. 없으면 적용한 파일 전부. chatId: 그 턴의 대화 (없으면 열린 대화) — 알림의 "되돌리기"가 쓴다.
   */
  undoApply: (agentId: string, turnId: string, paths?: string[], chatId?: string | null) => Promise<boolean>;
  /** 열린 대화의 에이전트 worktree 를 모두 지금 작업 폴더 상태로 맞춘다 (응답 중·테스트 중이면 알리고 하지 않는다). */
  syncWorkspaces: () => Promise<void>;
  /**
   * 에이전트별 테스트 비교: 열린 대화의 roundId 질문에서 에이전트 작업 폴더로 실행한 답마다(testTargets) 그 사본에서
   * 프로젝트의 테스트 명령을 차례로 돌린다 (동시에 돌리지 않는다). 각 사본에 설치 폴더를 먼저 연결한다. 결과는 그
   * 에이전트의 그 질문 턴(test)에 담고 대화 파일에 저장한다. 테스트가 다 끝나면 돌아온다.
   * 테스트 명령이 없으면 아무것도 하지 않고 false (화면이 프로젝트 설정을 연다). 그 밖에는 true — 돌릴 수 없으면
   * (응답 중·이미 테스트 중·사본이 없음) 알림으로 알린다.
   */
  runTests: (roundId: string) => Promise<boolean>;
  /** 그 질문의 테스트를 멈춘다 — 지금 테스트는 '중지됨'으로 남고 남은 에이전트는 돌리지 않는다. */
  stopTests: (roundId: string) => void;
  /** 그 에이전트의 상태 알림을 지운다 (사용자가 닫음). */
  dismissAlert: (agentId: string) => void;
  /**
   * 설치된 에이전트 중 로그인 확인 명령이 있는 것(AgentDef.authCheck)의 로그인 상태를 확인한다 — 앱을 켤 때 한 번
   * (감지가 끝난 뒤). 로그인돼 있지 않으면 auth 알림을 남기고(그 에이전트의 API 키를 저장해 뒀거나 시스템에 있으면
   * 남기지 않는다), 로그인돼 있으면 auth 알림을 지운다. 확인하지 못했으면(결과 없음·모름) 그대로 둔다.
   */
  checkLogins: () => Promise<void>;
  /**
   * 자주 쓰는 질문에 저장한다 (앞뒤 공백을 뗀다, 빈 글은 무시). 같은 글이 이미 있으면 하나로 합쳐 맨 앞으로 올린다.
   * 넘치면 가장 오래 쓰지 않은 것부터 뺀다.
   */
  savePrompt: (text: string) => void;
  deleteSavedPrompt: (id: string) => void;
  /**
   * 저장한 질문을 쓴다 — 쓴 시각을 남겨 맨 앞으로 올리고 그 글을 돌려준다 (없으면 null). 화면이 전송창에 넣는다.
   * (훅이 아니다 — 컴포넌트에서 `const useX = ...` 로 꺼내 쓰지 말 것: 훅 규칙 린트가 오해한다.)
   */
  useSavedPrompt: (id: string) => string | null;

  /** 파일들을 전송창 첨부로 넣는다 (앱의 첨부 폴더로 복사). 넘치는 것·실패한 것은 알린다. */
  attachPaths: (paths: string[]) => Promise<void>;
  /** 붙여 넣은 이미지를 첨부로 넣는다. ext: 확장자 (점 없이, 예: png). */
  attachPasted: (bytes: Uint8Array, ext: string) => Promise<void>;
  /** 전송창 첨부 하나를 뺀다 (사본 파일도 지운다). path 는 Attachment.path. */
  removeAttachment: (path: string) => void;
  /** 그 질문(라운드)에서 '좋은 답'을 표시한다. 이미 표시된 에이전트를 다시 고르면 지운다. */
  setBest: (roundId: string, agentId: string) => void;
  /**
   * 합쳐 정리하기: agentId 에게 그 질문과 sourceIds 에이전트들의 끝난 답변을 보내 비교·정리를 맡긴다.
   * 결과는 agentId 칸의 다음 답변으로 나타난다. 바꾼 코드의 차이도 함께 보낸다 (crossReview 와 같음). 보냈으면 true.
   */
  synthesize: (agentId: string, roundId: string, sourceIds: string[]) => Promise<boolean>;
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

const anyRunning = (s: Pick<AppState, "conversations">) => Object.values(s.conversations).some((c) => isBusy(c));
type SetState = (fn: (s: AppState) => Partial<AppState>) => void;
const toast = (set: SetState, text: string, tone: Toast["tone"], action?: Toast["action"]) =>
  set((s) => ({ toasts: [...s.toasts, { id: newId(), text, tone, ...(action ? { action } : {}) }] }));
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

/** 프로세스 시작 전에 들어온 중지 요청 (턴 id). */
const cancelRequested = new Set<string>();
/** 프로세스를 띄우기 전 기다리는 중인 턴 id → 그 기다림을 끝내는 함수 — 중지를 누르면 바로 끝낸다 (ask 의 run). */
const stopWaiting = new Map<string, () => void>();

/** 프로세스가 뜨기 전에 누른 중지를 남기고, 그 턴이 무엇을 기다리고 있으면 바로 끝낸다. */
function requestEarlyStop(turnId: string) {
  cancelRequested.add(turnId);
  stopWaiting.get(turnId)?.();
}
/** 기다리던 중에 중지를 눌렀다는 표시 (ask 의 untilStopped). */
const STOPPED = Symbol("stopped");
/** 백엔드 호출 결과를 오류까지 값으로 받는다 — 중지와 견줄 때 try 없이 가르려고. */
const settled = <T>(job: Promise<T>): Promise<{ value: T } | { error: string }> =>
  job.then(
    (value) => ({ value }),
    (err: unknown) => ({ error: String(err) }),
  );
/** git 이 없거나 저장소가 아니라는 백엔드 오류면 그 알림 키, 아니면 null. */
const gitMissing = (msg: string): MessageKey | null =>
  msg.includes("[no-git]") ? "store.isolateNoGit" : msg.includes("[not-git]") ? "store.isolateNotGit" : null;
/** 백엔드가 같은 설치 명령을 거절할 때 오류 앞에 붙이는 표식 (runner.rs 의 INSTALL_BUSY 와 같음). 언어와 무관하다. */
export const INSTALL_BUSY = "[install-busy]";
/** 이전 화면이 시작한 설치가 끝났는지 다시 묻는 간격. */
export const RESTORE_POLL_MS = 3000;

// ── 작업 폴더 분리 ─────────────────────────────────────────
/**
 * 적용 중이거나 적용을 되돌리는 중인 턴 id → 그 턴의 대화 id 와 적용 작업. 단추를 연달아 눌러 같은 변경을 두 번 적용하지 않게 하고, 적용하는
 * 동안 다른 대화로 옮겨도 그 대화의 메모리 사본을 비우지 않는다 (적용 시각을 담을 곳). 대화를 지울 때도 기다린다.
 */
const applying = new Map<string, { chatId: string; job: Promise<unknown> }>();
/**
 * 진행 중인 worktree 작업 — 끝난 턴의 바뀐 내용 확인(`대화id:에이전트id`)과 대화의 다시 맞추기(대화 id).
 * 같은 worktree 를 다시 준비·맞추기·지우기 전에 끝나기를 기다린다 — 백엔드 잠금에 기대지 않고, 다음 턴의
 * 기준(base)이 확인을 마친 상태 위에 서게.
 */
const captures = new Map<string, Promise<void>>();
const syncs = new Map<string, Promise<unknown>>();

/**
 * 그 대화들의 진행 중인 worktree 작업(바뀐 내용 확인·다시 맞추기·적용·테스트)이 모두 끝날 때까지. 실패해도 끝난 것으로
 * 본다. agentId 를 주면 테스트는 그 에이전트 사본의 것만 기다린다 (그 에이전트의 다음 질문 — 다른 사본의 테스트와는
 * 무관하다). 도는 테스트는 lib/testRuns.ts 가 갖고 있다 — 테스트하는 동안 그 대화의 메모리 사본은 비우지 않는다
 * (persistChat).
 */
function workspaceIdle(chatIds: string[], agentId?: string): Promise<unknown> {
  const mine = (key: string) => chatIds.some((id) => key === id || key.startsWith(`${id}:`));
  const jobs = [
    ...[...captures, ...syncs].filter(([key]) => mine(key)).map(([, job]) => job),
    ...[...applying.values()].filter((a) => chatIds.includes(a.chatId)).map((a) => a.job),
    ...testWaits(chatIds, agentId),
  ];
  return Promise.all(jobs.map((job) => job.catch(() => {})));
}

/**
 * 끝난 턴으로 그 에이전트의 상태 알림을 고친다: 사용 한도·로그인 문제로 실패했으면 남기고(classifyFailure), 성공했으면
 * 지운다. 중지했거나 다른 이유로 실패했으면 그대로 둔다.
 */
function noteTurnAlert(agentId: string, t: Turn) {
  if (t.status === "done") {
    useApp.setState((st) => (st.agentAlerts[agentId] ? { agentAlerts: omitKey(st.agentAlerts, agentId) } : {}));
    return;
  }
  if (t.status !== "error") return;
  const alert = classifyFailure(t.error ?? "", Date.now());
  if (alert) useApp.setState((st) => ({ agentAlerts: { ...st.agentAlerts, [agentId]: alert } }));
}

const omitKey = <T>(rec: Record<string, T>, key: string): Record<string, T> => {
  const next = { ...rec };
  delete next[key];
  return next;
};

/** 자주 쓰는 질문을 두는 최대 수. */
export const SAVED_PROMPTS_MAX = 100;

/** 최근에 쓰거나 저장한 순 (같으면 원래 순서). */
const byRecent = (list: SavedPrompt[]) =>
  [...list].sort((a, b) => (b.usedAt ?? b.createdAt) - (a.usedAt ?? a.createdAt));

/**
 * 중지로 결과를 버린 worktree 준비에서 원래 폴더에서 옮기지 못한 큰 새 파일 (`대화id:에이전트id`). 그 사본은 남아
 * 다음 턴이 이어 쓰는데, 이어 쓸 때는 백엔드가 다시 알리지 않는다 — 다음 턴에 한 번 알리고 지운다.
 */
const lostSkipped = new Map<string, string[]>();

/** 그 대화들의 lostSkipped 를 지운다 (대화를 지우거나 원래 폴더 상태로 다시 맞춘 뒤). */
function forgetLostSkipped(chatIds: string[]) {
  for (const key of [...lostSkipped.keys()]) if (chatIds.some((id) => key.startsWith(`${id}:`))) lostSkipped.delete(key);
}

/**
 * 중지로 결과를 버린 worktree 준비도 끝날 때까지 그 대화·에이전트의 worktree 작업으로 친다 (workspaceIdle) — 먼저
 * 지우면 사본과 저장소의 worktree 등록이 고아로 남는다. 새로 만든 사본이 옮기지 못한 파일은 남겨 둔다 (lostSkipped).
 */
function abandonPrepare(key: string, job: Promise<WorkspaceInfo>) {
  const done: Promise<void> = job
    .then(
      (info) => {
        if (info.skipped?.length) lostSkipped.set(key, info.skipped);
      },
      () => {},
    )
    .finally(() => {
      if (captures.get(key) === done) captures.delete(key);
    });
  captures.set(key, done);
}

/** 원래 폴더에서 worktree 로 옮기지 못한 큰 새 파일 알림 (몇 개만 적는다). 없으면 null. */
function copySkippedNote(paths: string[] | undefined): string | null {
  if (!paths?.length) return null;
  const SHOWN = 3;
  const files = [
    ...paths.slice(0, SHOWN),
    ...(paths.length > SHOWN ? [tr("common.more", { n: paths.length - SHOWN })] : []),
  ].join(", ");
  const limit = `${formatNumber(WORKSPACE_SKIP_LIMIT / (1024 * 1024))} MB`;
  return tn("store.wsCopySkipped", paths.length, { limit, files });
}

/** 메모리에 있는 첨부 경로 — 전송창, 열린 대화와 뒤에 둔 대화(stash)의 턴·라운드. */
function attachmentsInMemory(s: Pick<AppState, "attachments" | "conversations" | "rounds" | "stash">): string[] {
  const sessions = [s, ...Object.values(s.stash)];
  const lists = [
    s.attachments,
    ...sessions.flatMap((k) => [
      ...Object.values(k.conversations).flatMap((c) => c.turns.map((t) => t.attachments ?? [])),
      ...k.rounds.map((r) => r.attachments ?? []),
    ]),
  ];
  return [...new Set(lists.flat().map((a) => a.path))];
}

/** 앱을 켠 뒤 첨부 사본 정리를 이미 했는지 (한 번만). */
let attachmentsSwept = false;

/** 지금 프로젝트에서 보내는 질문을 작업 폴더 분리로 실행할지 (분리를 켰고, 분리할 수 없다고 알려진 폴더가 아님). */
function isolating(s: Pick<AppState, "projects" | "activeProject">): boolean {
  const p = s.projects.find((x) => x.id === s.activeProject);
  return !!p?.isolate && !!p.dirs[0] && !p.isolateUnavailable;
}

/** 작업 폴더가 바뀐 프로젝트 — 분리할 수 있는지 알아낸 결과는 예전 폴더의 것이라 버린다. */
function withRoot(p: Project, dirs: string[]): Project {
  const { isolateUnavailable: _stale, ...rest } = p;
  return { ...rest, dirs };
}

/** 그 폴더를 작업 폴더로 쓰는 프로젝트에 분리할 수 있는지 알아낸 결과를 적는다 (바뀌는 것이 없으면 그대로). */
function markIsolateUnavailable(source: string, unavailable: boolean) {
  const stale = (p: Project) => !!p.dirs[0] && samePath(p.dirs[0], source) && !!p.isolateUnavailable !== unavailable;
  useApp.setState((st) =>
    st.projects.some(stale)
      ? {
          projects: st.projects.map((p) =>
            !stale(p) ? p : unavailable ? { ...p, isolateUnavailable: true } : withRoot(p, p.dirs),
          ),
        }
      : {},
  );
}

/** 바뀐 내용을 아직 확인(capture)하는 턴이 있는 대화 — 결과를 담을 때까지 메모리 사본을 비우지 않는다. */
const workspacePending = (c: Pick<ChatSession, "conversations">) =>
  Object.values(c.conversations).some((x) => x.turns.some((t) => t.workspace?.pending));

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
        // 열린 대화와 뒤에서 아직 답변을 받는(또는 바뀐 내용을 확인하거나 적용하거나 테스트하는) 대화는 메모리에 둔다.
        if (
          s.activeChat === id ||
          !s.stash[id] ||
          chatBusy(s.stash[id]) ||
          workspacePending(s.stash[id]) ||
          [...applying.values()].some((a) => a.chatId === id) ||
          chatTesting(id)
        )
          return {};
        const stash = { ...s.stash };
        delete stash[id];
        return { stash };
      });
  })();
  saving.set(id, run);
  return run;
}

/**
 * 대화 파일과 그 대화의 에이전트 worktree 를 지운다 — 진행 중인 바뀐 내용 확인·다시 맞추기·테스트와 저장이 끝난 뒤에
 * 지워서 되살아나거나 지우는 도중의 worktree 를 건드리지 않게 한다.
 * 지울 id 는 먼저 휴지통(chatTrash, 저장됨)에 넣고 둘 다 지운 뒤에 뺀다. 그 사이 앱이 닫히거나 하나라도 실패하면
 * 알리고, 다음 실행 때 다시 지운다 (restoreChat).
 */
function removeChatFiles(ids: string[]) {
  if (!ids.length) return;
  useApp.setState((s) => ({ chatTrash: [...new Set([...s.chatTrash, ...ids])] }));
  // 지울 사본에서 도는 테스트는 멈춘다 — 끝난 뒤에 지운다 (workspaceIdle 이 기다린다).
  stopChatTests(ids);
  const warn = (key: MessageKey) => (err: unknown) => {
    useApp.setState((s) => ({
      toasts: [...s.toasts, { id: newId(), text: tr(key, { error: untag(String(err)) }), tone: "danger" as const }],
    }));
    return false;
  };
  void workspaceIdle(ids)
    .then(() => {
      forgetLostSkipped(ids); // 기다린 사이 끝난 포기한 준비가 남긴 것까지
      return Promise.all(ids.map((id) => saving.get(id)));
    })
    .then(() =>
      Promise.all([
        deleteChats(ids).then(() => true, warn("store.deleteFailed")),
        workspaceRemove(ids).then(() => true, warn("store.wsRemoveFailed")),
      ]),
    )
    .then((done) => {
      if (done.every(Boolean)) useApp.setState((s) => ({ chatTrash: s.chatTrash.filter((x) => !ids.includes(x)) }));
    });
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

/**
 * 그 질문(라운드)에서 테스트할 에이전트 — 에이전트 작업 폴더(사본)에서 실행한 답이 있는 에이전트 (라운드에 보낸 순서).
 * 비면 runTests 가 테스트할 것이 없다고 알린다.
 */
export function testTargets(s: Pick<AppState, "rounds" | "conversations">, roundId: string): string[] {
  const round = s.rounds.find((r) => r.id === roundId);
  if (!round) return [];
  return round.agentIds.filter((id) => !!roundTurn(s.conversations[id], roundId)?.workspace?.root);
}

/** 그 질문의 테스트가 도는지 (runTests 를 부른 뒤 다 끝날 때까지). */
export const roundTesting = (s: Pick<AppState, "testing">, roundId: string) => s.testing.includes(roundId);

export function isEnabled(s: Pick<AppState, "settings" | "statuses">, def: AgentDef): boolean {
  const pref = s.settings.agents[def.id]?.enabled;
  if (pref !== undefined) return pref;
  return DEFAULT_ENABLED.includes(def.id) || s.statuses[def.id]?.installed === true || !!def.custom;
}

/**
 * 서로 검토에 기본으로 참여할 에이전트 — 그 라운드에 끝난 답변이 있고, 켜져 있고, 설치돼 있고, 지금 응답 중이 아닌
 * 에이전트 (라운드에 보낸 순서). 2개 이상이면 crossReview(roundId) 를 보낼 수 있다.
 */
export function reviewCandidates(
  s: Pick<AppState, "rounds" | "conversations" | "settings" | "statuses">,
  roundId: string,
): string[] {
  const round = s.rounds.find((r) => r.id === roundId);
  if (!round) return [];
  return round.agentIds.filter((id) => {
    const def = findAgent(s.settings.custom, id);
    return (
      !!def &&
      isEnabled(s, def) &&
      s.statuses[id]?.installed !== false &&
      !isBusy(convOf(s.conversations, id)) &&
      isFinished(roundTurn(s.conversations[id], roundId))
    );
  });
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

/**
 * 이번 질문에 이어 갈 CLI 세션. 이어 가기를 못 하는 에이전트이거나, 세션이 만들어질 때와 작업 폴더 분리 여부가
 * 달라졌으면(세션은 폴더에 묶인다) null — 그때는 앞선 문답을 붙여 새로 시작한다.
 */
export function resumableSession(
  s: Pick<AppState, "conversations" | "projects" | "activeProject">,
  def: AgentDef,
): string | null {
  const conv = convOf(s.conversations, def.id);
  if (!def.resume || !conv.sessionId) return null;
  return !!conv.isolated === isolating(s) ? conv.sessionId : null;
}

/** 이 에이전트에게 보낼 때의 길이 제한과, 그 제한과 견줄 길이를 재는 방법 (머리말·명령줄 이스케이프 포함). */
export function promptRoom(
  s: Pick<AppState, "conversations" | "platform" | "projects" | "activeProject">,
  def: AgentDef,
  /** true 면 세션이 있어도 없는 것으로 (새 세션으로 보낼 때의 길이). */
  fresh = false,
) {
  const sessionId = fresh ? null : resumableSession(s, def);
  const pre = worstPreamble(s, def, sessionId);
  return {
    sessionId,
    limit: promptLimit(def, s.platform),
    measure: (text: string) => promptCost(pre + text, s.platform),
  };
}

/**
 * 프롬프트에 넣으려고 읽어 둔 차이 (기록한 커밋마다). 프롬프트는 보낼 때·세션을 못 쓰게 됐을 때 바로(동기) 만들어야
 * 해서, 보내기 전에 loadChanges 로 채운다. 커밋의 차이는 바뀌지 않으니 오래된 것부터 버리기만 한다.
 */
const diffTexts = new Map<string, string>();
const DIFF_TEXTS_MAX = 24;
const diffKey = (ws: TurnWorkspace) => `${ws.root}\n${ws.base}\n${ws.head}`;
const hasChanges = (ws?: TurnWorkspace): ws is TurnWorkspace => !!ws?.head && !!ws.files?.length;

/** 그 턴이 바꾼 코드 — 프롬프트에 넣을 꼴. 바꾼 것이 없으면 undefined, 차이를 읽지 못했으면 파일 목록만. */
const turnChanges = (t?: Turn): PromptChanges | undefined =>
  hasChanges(t?.workspace)
    ? { files: t.workspace.files!, diff: diffTexts.get(diffKey(t.workspace)) ?? null }
    : undefined;
/**
 * 그 답의 코드에 돌린 테스트 결과 — 통과·실패로 끝난 것만. 답과 테스트 사이에 같은 사본에서 다른 턴이 돌았으면 이 답의
 * 결과가 아니다 (테스트는 사본의 그때 상태로 돈다).
 */
export const turnTests = (conv: Conversation, t: Turn): PromptTests | undefined => {
  const { test, workspace: ws } = t;
  if (!test || !ws || (test.status !== "passed" && test.status !== "failed")) return undefined;
  const moved = conv.turns
    .slice(conv.turns.indexOf(t) + 1)
    .some((x) => x.workspace?.root === ws.root && x.startedAt <= test.startedAt);
  if (moved) return undefined;
  return { command: test.command, passed: test.status === "passed", exitCode: test.exitCode, output: test.output };
};
/** 합쳐 정리하기·서로 검토에 넣을 답 — 글과, 있으면 바꾼 코드와 그 테스트 결과. */
const answerSource = (name: string, conv: Conversation, t: Turn): SynthesisSource => {
  const changes = turnChanges(t);
  const tests = turnTests(conv, t);
  return { name, text: t.text, ...(changes ? { changes } : {}), ...(tests ? { tests } : {}) };
};
/** 프롬프트에 코드 변경·테스트 결과가 들어가는지 — 길이 제한을 나눌 때 본다 (synthesisBudget). */
const extrasOf = (list: (SynthesisSource | undefined)[], ownTests?: PromptTests) => ({
  changes: list.some((a) => a?.changes),
  tests: !!ownTests || list.some((a) => a?.tests),
});

/** 그 라운드에서 에이전트들이 바꾼 코드의 차이를 읽어 둔다 (바뀐 내용을 확인하는 중이면 기다린다). 못 읽은 것은 넘어간다. */
async function loadChanges(get: () => AppState, roundId: string, agentIds: string[]): Promise<void> {
  const chatId = get().activeChat;
  await Promise.all(
    agentIds.map(async (id) => {
      await captures.get(`${chatId}:${id}`);
      const ws = roundTurn(get().conversations[id], roundId)?.workspace;
      if (!hasChanges(ws) || diffTexts.has(diffKey(ws))) return;
      try {
        const { text } = await workspaceDiff(ws.root, ws.base, ws.head!);
        diffTexts.set(diffKey(ws), text);
        if (diffTexts.size > DIFF_TEXTS_MAX) diffTexts.delete(diffTexts.keys().next().value!);
      } catch (err) {
        console.warn("workspace_diff", err);
      }
    }),
  );
}

/** 합쳐 정리하기·서로 검토 프롬프트를 만들 때 보는 상태. */
type PromptState = Pick<AppState, "conversations" | "platform" | "projects" | "activeProject" | "rounds" | "settings">;

/** 합쳐 정리하기의 재료: 받는 에이전트의 그 라운드 답(끝났으면)과 고른 다른 에이전트들의 끝난 답 (고른 순서). */
function synthesisParts(s: PromptState, agentId: string, roundId: string, sourceIds: string[]) {
  const mine = roundTurn(s.conversations[agentId], roundId);
  const sources = [...new Set(sourceIds)]
    .filter((id) => id !== agentId)
    .flatMap((id) => {
      const t = roundTurn(s.conversations[id], roundId);
      const d = findAgent(s.settings.custom, id);
      return d && isFinished(t) ? [{ id, ...answerSource(d.name, s.conversations[id], t) }] : [];
    });
  return { mine: isFinished(mine) ? mine : undefined, sources };
}

/**
 * 합쳐 정리하기 프롬프트 — 길이 제한 안에 들게 몫을 맞춘다 (그래도 넘치면 ask 가 길이 초과로 알린다).
 * embed: 자기 답을 직접 넣고 세션 없이 보낼 때의 길이로 잰다. 아니면 자기 답은 세션(CLI)이 기억한다.
 */
function synthesisText(
  s: PromptState,
  def: AgentDef,
  round: Round,
  parts: ReturnType<typeof synthesisParts>,
  embed: boolean,
) {
  const { limit, measure } = promptRoom(s, def, embed);
  const own = embed && parts.mine ? answerSource(def.name, s.conversations[def.id], parts.mine) : undefined;
  const answers: SynthesisSource[] = parts.sources;
  const mineTests = !embed && parts.mine ? turnTests(s.conversations[def.id], parts.mine) : undefined;
  const ownTests = mineTests && { name: def.name, tests: mineTests };
  const extras = extrasOf([own, ...answers], ownTests?.tests);
  // 서로 검토 라운드의 답을 합칠 때는 그 라운드가 담아 둔 원래 질문을 쓴다 (prompt 는 표시말).
  const question = round.question ?? round.prompt;
  return fitPrompt(
    (room) =>
      buildSynthesisPrompt({ question, answers, includeOwn: !!parts.mine, own, ownTests, ...synthesisBudget(room, extras) }),
    limit,
    measure,
  );
}

/** 서로 검토의 재료: 참여 에이전트들의 그 라운드 끝난 답 중 자기 것과 나머지 (참여 순서). */
function reviewParts(s: PromptState, agentId: string, roundId: string, peers: string[]) {
  const pool = peers.flatMap((id) => {
    const d = findAgent(s.settings.custom, id);
    const t = roundTurn(s.conversations[id], roundId);
    return d && isFinished(t) ? [{ id, ...answerSource(d.name, s.conversations[id], t) }] : [];
  });
  return { mine: pool.find((p) => p.id === agentId), others: pool.filter((p) => p.id !== agentId) };
}

/** 서로 검토 프롬프트 — embed 는 합쳐 정리하기(synthesisText)와 같다. */
function reviewText(s: PromptState, def: AgentDef, round: Round, parts: ReturnType<typeof reviewParts>, embed: boolean) {
  const { limit, measure } = promptRoom(s, def, embed);
  // 서로 검토 라운드를 다시 검토하면 그 라운드가 담아 둔 원래 질문을 쓴다 (prompt 는 표시말).
  const question = round.question ?? round.prompt;
  const own: SynthesisSource | undefined = embed ? parts.mine : undefined;
  const answers: SynthesisSource[] = parts.others;
  const mineTests = embed ? undefined : parts.mine?.tests;
  const ownTests = mineTests && { name: def.name, tests: mineTests };
  const extras = extrasOf([own, ...answers], ownTests?.tests);
  return fitPrompt(
    (room) => buildReviewPrompt({ question, answers, includeOwn: !!parts.mine, own, ownTests, ...synthesisBudget(room, extras) }),
    limit,
    measure,
  );
}

/**
 * 재료(FreshRecipe)로 자기 답을 직접 담은 프롬프트를 지금 대화에서 다시 만든다. 라운드가 빠졌거나(오래돼 잘림) 자기
 * 답·다른 답이 없어 만들 수 없으면 undefined — 그때는 처음 만든 프롬프트를 그대로 보낸다.
 */
function freshPrompt(s: PromptState, agentId: string, recipe: FreshRecipe): string | undefined {
  const def = findAgent(s.settings.custom, agentId);
  const round = s.rounds.find((r) => r.id === recipe.round);
  if (!def || !round) return undefined;
  if (recipe.kind === "synthesis") {
    const parts = synthesisParts(s, agentId, round.id, recipe.sources);
    return parts.mine && parts.sources.length ? synthesisText(s, def, round, parts, true) : undefined;
  }
  const parts = reviewParts(s, agentId, round.id, recipe.peers);
  return parts.mine && parts.others.length ? reviewText(s, def, round, parts, true) : undefined;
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

const PERMISSION_ORDER: Permission[] = ["safe", "edit", "full"];
const lowerPermission = (a: Permission, b: Permission): Permission =>
  PERMISSION_ORDER.indexOf(a) <= PERMISSION_ORDER.indexOf(b) ? a : b;

/**
 * 이 변수를 앱의 저장 값으로 넣어야 하는지. 저장했던 값인데 지금 저장소를 읽지 못하는 것도 포함한다 — 빼면 CLI 가 로그인
 * 상태(구독)로 조용히 돈다. 넣어 두면 백엔드가 다시 읽어 보고, 그래도 안 되면 답변 칸에 경고한다.
 */
const usesSecret = (s: Pick<AppState, "secrets" | "savedSecrets">, name: string) =>
  !!s.secrets[name]?.stored || (!!s.secrets[name]?.error && s.savedSecrets.includes(name));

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
    case "recovered":
      return t.error ? { ...t, error: undefined, warnings: [...t.warnings, t.error] } : t;
    case "warning":
      return t.warnings.includes(ev.message) ? t : { ...t, warnings: [...t.warnings, ev.message] };
    case "error":
      // 같은 오류를 잇달아 두 번 알리는 CLI 는 파서가 한 번만 낸다 (createParser).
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
      const panelStash = new Map<string, Record<string, string>>();
      /** 칸마다 쓰던 글은 대화에 딸린다 — 다른 대화의 같은 칸으로 따라가 잘못 보내지 않게 바꿔 둔다. */
      const swapPanelDrafts = (out: string | null, into: string | null, drafts: Record<string, string>) => {
        if (out) panelStash.set(out, drafts);
        return (into && panelStash.get(into)) || {};
      };

      /**
       * 연 대화에 지금 고른 에이전트의 답이 하나도 없으면, 그 대화에서 물었던 에이전트를 고른다 — 그대로 두면 답이 있는
       * 대화가 빈 새 대화처럼 보인다.
       */
      const selectionFor = (s: AppState, conversations: Record<string, Conversation>) => {
        const shown = allAgents(s.settings.custom).filter(
          (a) => isEnabled(s, a) && s.statuses[a.id]?.installed !== false && conversations[a.id]?.turns.length,
        );
        return !shown.length || shown.some((a) => s.selected.includes(a.id)) ? {} : { selected: shown.map((a) => a.id) };
      };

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
          panelDrafts: swapPanelDrafts(out, chatId, s.panelDrafts),
          ...(cached ? selectionFor(s, cached.conversations) : {}),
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
          set({ ...data, ...selectionFor(s, data.conversations), chatLoading: false });
        } catch (err) {
          if (get().activeChat !== chatId) return;
          set({ activeChat: null, chatLoading: false, ...emptySession() });
          toast(set, tr("store.loadFailed", { error: String(err) }), "danger");
        }
      };

      /** 앱을 켤 때: 지난번에 못 지운 대화를 정리하고, 마지막으로 열려 있던 대화를 파일에서 읽어 연다 (restoreChat). */
      const restoreActive = async () => {
        // 지난번에 지우지 못한 대화 파일 — 한 번만 조용히 다시 지운다 (실패해도 매번 알리지 않게 휴지통은 비운다).
        const { chatTrash, chats } = get();
        if (chatTrash.length) {
          const stale = chatTrash.filter((id) => !chats.some((c) => c.id === id));
          set({ chatTrash: [] });
          if (stale.length) {
            void deleteChats(stale).catch(() => {});
            void workspaceRemove(stale).catch(() => {});
          }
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

      /**
       * 복사가 끝난 첨부를 전송창에 넣는다. 기다리는 사이 다른 첨부로 자리가 찼으면 넘치는 사본은 지우고 알린다.
       */
      const addAttachments = (files: Attachment[]) => {
        if (!files.length) return;
        const room = Math.max(0, MAX_ATTACHMENTS - get().attachments.length);
        const keep = files.slice(0, room);
        const extra = files.slice(room);
        if (keep.length) set((st) => ({ attachments: [...st.attachments, ...keep] }));
        if (extra.length) {
          toast(set, tn("attach.tooMany", extra.length, { max: MAX_ATTACHMENTS }), "danger");
          void discardAttachments(extra.map((f) => f.path)).catch(() => {});
        }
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

      /** 그 대화의 그 질문을 테스트한다 (거절 조건은 부르는 쪽이 먼저 본다). 첫 기다림 전에 도는 테스트로 오른다. */
      const testRound = async (
        chatId: string,
        roundId: string,
        targets: string[],
        command: string,
        linkDirs: string[],
      ): Promise<void> => {
        // 앞 턴의 바뀐 내용 확인·다시 맞추기·적용·다른 테스트가 끝난 뒤에 돌린다. 자기를 기다리지 않게 등록하기 전에 모은다.
        const idle = workspaceIdle([chatId]);
        const running = runTestRound({
          roundId,
          chatId,
          targets,
          command,
          linkDirs,
          idle,
          hooks: {
            target: (agentId) => {
              const st = get();
              const session = chatId === st.activeChat ? st : st.stash[chatId];
              if (!session || !st.chats.some((c) => c.id === chatId)) return "gone"; // 그 사이 대화를 지웠다
              const conv = convOf(session.conversations, agentId);
              const turn = roundTurn(conv, roundId);
              const ws = turn?.workspace;
              if (!turn || !ws?.root) return null;
              // 사본의 지금 상태 — 같은 에이전트가 뒤에 답을 더 냈으면 그 턴이 확인한 커밋, 그 뒤 테스트가 남긴 것을
              // 기록했으면 그 커밋.
              const head = copyHead(conv.turns, ws.root);
              return { turnId: turn.id, source: ws.source, root: ws.root, ...(head ? { head } : {}) };
            },
            update: (agentId, turnId, fn) =>
              patchChat(chatId, (convs) =>
                updateTurn(convs, agentId, turnId, (t) => {
                  const next = fn(t.test);
                  if (next === t.test) return t;
                  const { test: _was, ...rest } = t;
                  return next ? { ...rest, test: next } : rest;
                }),
              ),
            save: () => void persistChat(chatId),
          },
        });
        set((st) => ({ testing: [...st.testing, roundId] }));
        try {
          await running;
        } finally {
          set((st) => ({ testing: st.testing.filter((x) => x !== roundId) }));
          // 다 끝났다 — 다른 대화로 옮겼으면 이제 메모리 사본을 비울 수 있다.
          void persistChat(chatId);
        }
      };

      /**
       * 답이 끝나면 자동으로 테스트 (프로젝트의 autoTest): 그 질문의 답과 바뀐 내용 확인이 모두 끝났고 코드를 바꾼 답이
       * 있으면 "테스트 실행"을 누른 것과 똑같이 돌린다. 턴이 끝날 때마다 부른다 — 마지막 것에서만 조건이 맞는다. 보고 있지
       * 않은 대화도 돌린다. 돌릴 수 없으면(사본에서 뒤의 질문이 도는 중 등) 알리지 않고 넘어간다 — 단추로 돌릴 수 있다.
       */
      const autoTestRound = (chatId: string, roundId: string) => {
        const s = get();
        const meta = s.chats.find((c) => c.id === chatId);
        const project = s.projects.find((p) => p.id === meta?.projectId);
        const command = project?.testCommand?.trim();
        const session = chatId === s.activeChat ? s : s.stash[chatId];
        const round = session?.rounds.find((r) => r.id === roundId);
        if (!project?.autoTest || !command || !session || !round || s.updating || testRunning(roundId)) return;
        const turns = round.agentIds.map((id) => roundTurn(session.conversations[id], roundId));
        if (turns.some((t) => t?.status === "running" || t?.workspace?.pending)) return;
        if (!turns.some((t) => t?.status === "done" && hasChanges(t.workspace))) return;
        const targets = testTargets(session, roundId);
        if (targets.some((id) => isBusy(convOf(session.conversations, id)))) return;
        void testRound(chatId, roundId, targets, command, projectLinkDirs(project));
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
        savedSecrets: [],
        home: null,
        draft: "",
        panelDrafts: {},
        updating: false,
        attachments: [],
        agentAlerts: {},
        savedPrompts: [],
        testing: [],
        setPanelDraft: (id, v) => set((s) => ({ panelDrafts: { ...s.panelDrafts, [id]: v } })),

        setDraft: (draft) => set({ draft }),

        refreshSecrets: async () => {
          const catalog = envCatalog(allAgents(get().settings.custom));
          if (!catalog.length) return;
          const list = await secretStatus(catalog.map((c) => ({ name: c.spec.name, reveal: !c.spec.secret })));
          set((s) => ({
            secrets: Object.fromEntries(list.map((x) => [x.name, x])),
            // 읽지 못한 이름은 그대로 두고, 분명히 있는 것만 더하고 없는 것만 뺀다.
            savedSecrets: [
              ...s.savedSecrets.filter((n) => !list.some((x) => x.name === n && !x.error)),
              ...list.filter((x) => x.stored).map((x) => x.name),
            ],
          }));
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
            // 버전 확인은 몇 초 걸린다 — 그 사이 보내는 질문의 길이 제한·설치 명령이 다른 OS 것이 되지 않게 먼저 정한다.
            void getPlatform().then(
              (platform) => set({ platform }),
              () => {},
            );
            const [list, home, platform] = await Promise.all([detectAgents(probes), defaultCwd(), getPlatform()]);
            set({
              statuses: Object.fromEntries(list.map((t) => [t.id, t])),
              platform,
              home,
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
            projects: st.projects.map((x) => (x.id !== id ? x : rootChanges ? withRoot(x, dirs) : { ...x, dirs })),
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
            projects: st.projects.map((x) => (x.id === id ? withRoot(x, dirs) : x)),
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

        setIsolation: (id, on) => {
          const s = get();
          const p = s.projects.find((x) => x.id === id);
          if (!p || !!p.isolate === on) return;
          // 응답 중인 에이전트는 이미 정해진 폴더에서 돌고 있다 — 도중에 바꾸면 세션·바뀐 내용 확인이 엇갈린다.
          if (projectRunning(s, id)) {
            toast(set, tr("store.busyIsolate"), "danger");
            return;
          }
          set((st) => ({ projects: st.projects.map((x) => (x.id === id ? { ...x, isolate: on } : x)) }));
        },

        setProjectTesting: (id, patch) =>
          set((st) => {
            if (!st.projects.some((p) => p.id === id)) return {};
            return {
              projects: st.projects.map((p) => {
                if (p.id !== id) return p;
                const next: Project = { ...p };
                if (patch.testCommand !== undefined) {
                  const command = patch.testCommand.trim();
                  if (command) next.testCommand = command;
                  else delete next.testCommand;
                }
                if (patch.linkDirs !== undefined) next.linkDirs = cleanLinkDirs(patch.linkDirs);
                if (patch.autoTest) next.autoTest = true;
                else if (patch.autoTest === false) delete next.autoTest;
                return next;
              }),
            };
          }),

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
          await restoreActive();
          // 앱을 켠 뒤 한 번, 대화를 불러온 다음: 어느 대화에서도 쓰지 않는 첨부 사본을 지운다 — 오래돼 잘려 나간 턴의
          // 첨부, 대화 파일을 지운 뒤 앱이 꺼져 남은 첨부. 메모리에만 있는 첨부는 남기라고 알린다 (파일에 적힌 것은
          // 백엔드가 읽어 남긴다). 못 해도 다음에 켤 때 다시 한다.
          if (attachmentsSwept) return;
          attachmentsSwept = true;
          void attachmentsSweep(attachmentsInMemory(get())).catch((err) => console.warn("attachments_sweep", err));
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

        setNotify: (notify) => set((s) => ({ settings: { ...s.settings, notify } })),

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
          // 첨부만으로는 보내지 않는다 — 무엇을 하라는지 알 수 없다.
          if (!prompt.trim()) {
            if (s.attachments.length) toast(set, tr("attach.needText"), "danger");
            return false;
          }
          const attachments = s.attachments.length ? s.attachments : undefined;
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
          // 첨부 목록 머리말도 프롬프트에 붙으므로 함께 잰다 (ask 와 같은 잣대).
          const ready = targets.filter((id) => {
            const check = preparePrompt(s, findAgent(s.settings.custom, id)!, attachmentsPreamble(attachments) + prompt);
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
            ...(attachments ? { attachments } : {}),
          };
          // 보냈으니 전송창의 첨부를 비운다 (사본 파일은 턴이 쓰므로 지우지 않는다).
          set({ rounds: [...keepRounds(s.rounds), round], roundSeq: seq, ...(attachments ? { attachments: [] } : {}) });
          for (const id of ready) void get().ask(id, prompt, round.id, attachments ? { attachments } : undefined);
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
          // 첨부는 경로 목록을 질문 앞에 붙여 알린다 — 길이 검사(preparePrompt)에도 넣는다.
          const attachments = opts?.attachments?.length ? opts.attachments : undefined;
          const fullPrompt = attachmentsPreamble(attachments) + prompt;
          // 세션에 기대 만든 프롬프트인데 보낼 때 이미 그 세션이 없으면(다시 보내기 등) 자기 답을 직접 담은 쪽을 다시
          // 만들어 처음부터 이전 문답 없이 보낸다 (다시 만들 수 없으면 prompt 그대로). 세션 기준으로 길이를 맞춘
          // 처음 프롬프트는 세션 없이는 머리말이 붙어 길이 검사에 걸릴 수 있으므로, 그것을 재기 전에 정한다.
          const fresh = opts?.fresh;
          const freshNow = fresh && resumableSession(s, def) === null ? freshPrompt(s, agentId, fresh) : undefined;
          const history = freshNow === undefined && opts?.history !== false;
          const first =
            freshNow === undefined
              ? preparePrompt(s, def, fullPrompt, history)
              : preparePrompt(s, def, attachmentsPreamble(attachments) + freshNow, false);
          if (!first.ok) {
            toast(set, first.error, "danger");
            return false;
          }
          /** 보낼 프롬프트와 이어 갈 세션 — 실행 직전에 분리할 수 없다고 알게 되면 다시 정한다 (run 참고). */
          let sent = first;
          const prefs = s.settings.agents[agentId] ?? {};
          // 작업 폴더 분리: 이 대화·에이전트의 worktree 를 준비해 그 폴더에서 실행한다. 분리할 수 없다고 알려진 폴더는
          // 이제 분리할 수 있는지만 다시 본다 (못 하면 그때마다 턴에 경고). split 은 세션·프롬프트를 정할 때(preparePrompt)
          // 따른 분리 여부다.
          const isolate = !!s.projects.find((p) => p.id === s.activeProject)?.isolate && !!s.cwd;
          const split = isolating(s);

          // 동시 질문(라운드)은 broadcast 가 이미 한 번으로 셌다. 목록에는 긴 프롬프트 대신 라운드의 질문(서로 검토면
          // 그 표시말)이나 턴의 표시말을 적는다.
          const label = opts?.label?.trim() || undefined;
          const roundPrompt = roundId ? s.rounds.find((r) => r.id === roundId)?.prompt : undefined;
          touchChat(roundPrompt ?? label ?? prompt, !roundId);
          // 이 턴이 속한 대화 — 사용자가 다른 대화·프로젝트로 옮겨도 답변은 여기로 간다.
          const chatId = get().activeChat;
          const save = () => {
            if (chatId) void persistChat(chatId);
          };
          /** 이 턴을 실제로 worktree 에서 실행했는지 — 새 세션이 오면 그 세션의 분리 여부로 적는다. */
          let ranIsolated = false;
          /** 준비한 worktree — 턴이 끝나면 바뀐 내용을 확인한다 (한 번만). */
          let workspace: TurnWorkspace | undefined;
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
            prompt: freshNow ?? prompt,
            ...(label ? { label } : {}),
            text: "",
            activities: [],
            warnings: [],
            stderr: [],
            raw: [],
            status: "running",
            startedAt: Date.now(),
            usedHistoryFallback: sent.used,
            ...(history ? {} : { noHistory: true }),
            // 세션을 이어 가는 프롬프트로 보냈으면, 다시 보낼 때 세션이 없어졌을 경우를 위해 남겨 둔다 (retry).
            ...(fresh && freshNow === undefined ? { fresh } : {}),
            ...(attachments ? { attachments } : {}),
          };
          patchChat(chatId, (convs) => patchConv(convs, agentId, (c) => ({ ...c, turns: [...c.turns, turn] })));
          save(); // 앱이 갑자기 닫혀도 질문은 남게

          // 프로세스를 띄우기 전의 기다림(worktree 준비 등)은 중지를 누르면 바로 끝낸다 — 늦게 온 결과는 버린다.
          // 이미 눌렀으면(halted) 백엔드를 부르지도 않는다. 둘 다 이미 끝났으면 race 는 앞쪽을 고르니 중지를 앞에 둔다.
          let halted = false;
          let stopNow!: () => void;
          const stopped = new Promise<typeof STOPPED>(
            (resolve) =>
              (stopNow = () => {
                halted = true;
                resolve(STOPPED);
              }),
          );
          stopWaiting.set(turn.id, stopNow);
          const untilStopped = <T>(job: Promise<T>) => Promise.race([stopped, job]);

          const patch = (fn: (t: Turn) => Turn) =>
            patchChat(chatId, (convs) => updateTurn(convs, agentId, turn.id, fn));
          const warn = (text: string) => patch((t) => ({ ...t, warnings: [...t.warnings, text] }));
          const parse = createParser(def.parser);

          /** worktree 에서 실행한 턴이 끝난 뒤(오류·중지 포함 — 고친 데까지는 진짜 변경이다) 바뀐 내용을 확인해 담는다. */
          const captureWorkspace = async () => {
            const ws = workspace;
            if (!ws) return;
            workspace = undefined;
            let next: TurnWorkspace;
            try {
              const r = await workspaceCapture(ws.root, ws.base);
              // 너무 커서 기록에서 빠진 새 파일은 있을 때만 담는다 (화면이 적용되지 않는다고 알린다).
              next = { ...ws, head: r.head, files: r.files, ...(r.skipped?.length ? { skipped: r.skipped } : {}) };
            } catch (err) {
              const msg = String(err);
              next = {
                ...ws,
                error: msg.includes("[gone]") ? tr("store.wsGone") : tr("store.wsCaptureFailed", { error: untag(msg) }),
              };
            }
            patch((t) => ({ ...t, workspace: next }));
            save();
          };
          /**
           * 턴이 어떤 길로든 끝났을 때: 완료 알림·상태 알림을 따지고, 바뀐 내용을 확인한다. 확인은 captures 에 올려 두어 같은
           * worktree 의 다음 준비·다시 맞추기·지우기가 끝나기를 기다리게 한다.
           */
          const ended = (fromProcess = false) => {
            const st = get();
            const session = !chatId || chatId === st.activeChat ? st : st.stash[chatId];
            const done = session && convOf(session.conversations, agentId).turns.find((t) => t.id === turn.id);
            // 상태 알림은 CLI 가 실제로 돌고 끝난 턴으로만 고친다 — 띄우기 전에 앱이 낸 오류(사본 준비 실패 등)는 CLI 의
            // 로그인·한도와 무관하다.
            if (done && fromProcess) noteTurnAlert(agentId, done);
            if (session && done)
              void notifyTurnEnd({
                enabled: st.settings.notify !== false,
                title: st.chats.find((c) => c.id === chatId)?.title,
                session,
                turn: done,
                agentName: (id) => findAgent(st.settings.custom, id)?.name ?? id,
              });
            if (!chatId) return;
            if (!workspace) {
              if (roundId) autoTestRound(chatId, roundId);
              return;
            }
            const key = `${chatId}:${agentId}`;
            const job: Promise<void> = captureWorkspace().finally(() => {
              if (captures.get(key) === job) captures.delete(key);
              // 이 확인을 목록에서 뺀 뒤, 저장이 메모리 사본을 비우기 전에 (같은 틱) 테스트를 올린다.
              if (roundId) autoTestRound(chatId, roundId);
            });
            captures.set(key, job);
          };

          const onEvent = (e: RunEvent) => {
            switch (e.event) {
              case "started":
                stopWaiting.delete(turn.id); // 이제부터 중지는 프로세스를 끝낸다 (cancelRun)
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
                    conversations = patchConv(conversations, agentId, (c) => ({
                      ...c,
                      sessionId: session.id,
                      isolated: ranIsolated,
                    }));
                  }
                  return conversations;
                });
                if (Date.now() - savedAt > 10_000) saveNow();
                break;
              }
              case "exit":
                // run_process 는 프로세스를 띄우자마자 반환하므로, 보류된 중지 표시는 여기(종료)에서 정리한다.
                cancelRequested.delete(turn.id);
                stopWaiting.delete(turn.id);
                patchChat(chatId, (convs) => {
                  let conversations = updateTurn(convs, agentId, turn.id, (t) =>
                    finalizeTurn(t, e.data.code, e.data.cancelled),
                  );
                  const done = convOf(conversations, agentId).turns.find((t) => t.id === turn.id);
                  // 세션 이어가기 자체가 실패한 경우(본문 없음) 다음엔 새 세션 + 기록 첨부로 재시도되게 한다.
                  if (done?.status === "error" && sent.sessionId && !done.text.trim()) {
                    conversations = patchConv(conversations, agentId, (c) => ({ ...c, sessionId: null }));
                  }
                  return conversations;
                });
                save();
                ended(true);
                break;
            }
          };

          // 앱에 값이 저장된 변수만 넘긴다 (시스템 환경 변수는 원래대로 상속됨).
          const envKeys = (def.env ?? []).map((e) => e.name).filter((n) => usesSecret(s, n));
          // 프로젝트 추가 폴더: 지원 CLI 는 플래그로, 아니면 새 세션 첫 질문 머리말로 알려 준다.
          const extraDirs = s.projects.find((p) => p.id === s.activeProject)?.dirs.slice(1) ?? [];

          /** 프로세스를 띄우기 전에 끝난 턴 (중지·준비 실패). */
          const stopEarly = (fn: (t: Turn) => Turn) => {
            cancelRequested.delete(turn.id);
            stopWaiting.delete(turn.id);
            patch(fn);
            save();
            ended();
          };
          const stopCancelled = () => stopEarly((t) => finalizeTurn(t, null, true));

          const run = async () => {
            try {
              // 사라졌거나 연결이 끊긴 추가 폴더는 빼고 알린다 (CLI 가 경로 오류로 실패하지 않게). 연결이 끊긴 드라이브는
              // 확인이 오래 걸릴 수 있으니 이 기다림도 중지하면 바로 끝낸다.
              const live = extraDirs.length ? await untilStopped(existingDirs(extraDirs)) : [];
              if (live === STOPPED) return stopCancelled();
              let cwd = s.cwd;
              if (isolate && chatId && s.cwd && !split) {
                // 보내기 전에 분리할 수 없다고 알던 폴더 — 세션·프롬프트를 원래 폴더 기준으로 정했으니 이번 턴은 원래
                // 폴더에서 실행한다. worktree 는 만들지 않고(쓰지 않을 사본이 다음 턴에 낡은 채 이어지지 않게) 이제
                // 분리할 수 있는지만 본다 (그 사이 git init 등).
                const source = s.cwd;
                if (halted) return stopCancelled();
                const probe = await untilStopped(settled(workspaceProbe(source)));
                if (probe === STOPPED) return stopCancelled();
                if (!("error" in probe)) {
                  markIsolateUnavailable(source, false);
                  warn(tr("store.isolateLater"));
                } else {
                  // 여전히 분리할 수 없으면 알린다. 확인 자체가 실패했으면 알던 대로 둔다 — 원래 폴더에서 실행하는 데는
                  // 지장이 없으니 턴을 실패시키지 않는다.
                  const missing = gitMissing(probe.error);
                  if (missing) warn(tr(missing));
                }
              } else if (isolate && chatId && s.cwd) {
                const source = s.cwd;
                // 앞 턴의 바뀐 내용 확인·이 대화의 다시 맞추기·적용과 이 에이전트 사본의 테스트가 끝난 뒤에 준비한다 —
                // 이번 턴의 기준(base)이 그 결과 위에 서고, 테스트하는 사본을 도중에 바꾸지 않게.
                if ((await untilStopped(workspaceIdle([chatId], agentId))) === STOPPED || halted) return stopCancelled();
                const preparing = workspacePrepare(
                  source,
                  chatId,
                  agentId,
                  projectLinkDirs(s.projects.find((p) => p.id === s.activeProject)),
                );
                const prepared = await untilStopped(settled(preparing));
                if (prepared === STOPPED) {
                  // 결과는 버리지만 백엔드는 사본을 만들고 있다 — 끝날 때까지 기다리게 남긴다 (abandonPrepare).
                  abandonPrepare(`${chatId}:${agentId}`, preparing);
                  return stopCancelled();
                }
                if (!("error" in prepared)) {
                  const info = prepared.value;
                  markIsolateUnavailable(source, false);
                  cwd = info.dir;
                  ranIsolated = true;
                  workspace = { source, root: info.root, base: info.head };
                  const ws = workspace;
                  patch((t) => ({ ...t, workspace: { ...ws, pending: true } }));
                  // 기록하지 못한 변경이 테스트가 남긴 파일이면(테스트 뒤 정리가 실패) 그렇다고 알린다 — 앞 턴 탓이 아니다.
                  const fromTest = takeTestLeftovers(info.root);
                  if (info.carried) warn(tr(fromTest ? "store.wsTestCarried" : "store.wsCarried"));
                  // 중지로 버린 앞 준비가 새로 만든 사본을 이어 쓰면 백엔드는 옮기지 못한 파일을 다시 알리지 않는다 —
                  // 그때 남겨 둔 목록을 이번에 한 번 알린다.
                  const key = `${chatId}:${agentId}`;
                  const skipped = copySkippedNote(info.skipped?.length ? info.skipped : lostSkipped.get(key));
                  lostSkipped.delete(key);
                  if (skipped) warn(skipped);
                } else {
                  const missing = gitMissing(prepared.error);
                  if (!missing) {
                    const error = tr("store.wsPrepareFailed", { error: untag(prepared.error) });
                    stopEarly((t) => ({ ...t, status: "error", error, endedAt: Date.now() }));
                    return;
                  }
                  // git 이 없거나 저장소가 아니면 분리하지 않고 원래 폴더에서 실행한다 (턴에 알린다).
                  markIsolateUnavailable(source, true);
                  warn(tr(missing));
                  // 분리할 줄 알고 worktree 에 묶인 세션을 이어 가려던 턴 — 원래 폴더에서는 그 세션을 이어 갈 수 없으니
                  // 원래 폴더 기준으로 세션·프롬프트를 다시 정한다 (새 세션). 세션이 기억할 자기 답에 기댄 프롬프트면
                  // 자기 답을 직접 담은 쪽(opts.fresh)으로 바꿔 보낸다 — 앞선 문답 첨부로는 길이 제한에서 잘릴 수 있다.
                  if (sent.sessionId) {
                    const now = { ...s, projects: get().projects };
                    const rebuilt = fresh ? freshPrompt(now, agentId, fresh) : undefined;
                    const again =
                      rebuilt !== undefined
                        ? preparePrompt(now, def, attachmentsPreamble(attachments) + rebuilt, false)
                        : preparePrompt(now, def, fullPrompt, history);
                    if (!again.ok) {
                      stopEarly((t) => ({ ...t, status: "error", error: again.error, endedAt: Date.now() }));
                      return;
                    }
                    sent = again;
                    patch((t) => {
                      if (rebuilt === undefined) return { ...t, usedHistoryFallback: again.used };
                      // 다시 보내기도 이 프롬프트로 (이제 자기 답을 담았으니 앞선 문답은 붙이지 않는다).
                      const { fresh: _used, ...rest } = t;
                      return { ...rest, usedHistoryFallback: again.used, prompt: rebuilt, noHistory: true };
                    });
                  }
                }
              }
              // 첨부 폴더를 추가 폴더로 받는 CLI 에 넘긴다 — 샌드박스(작업 폴더 밖 읽기 제한) 안에서도 첨부를 읽게.
              const attachRoot = attachments && def.addDirFlag ? await attachmentsDir().catch(() => null) : null;
              if (cancelRequested.delete(turn.id)) {
                stopEarly((t) => finalizeTurn(t, null, true));
                return;
              }
              const missing = extraDirs.filter((d) => !live.includes(d));
              if (missing.length) {
                const note = tr("store.missingDirs", { dirs: missing.join(", ") });
                patch((t) => ({ ...t, warnings: [...t.warnings, note] }));
              }
              const { flagged, other } = splitDirsForFlag(def.addDirFlag, live);
              const attachDirs = attachRoot ? splitDirsForFlag(def.addDirFlag, [attachRoot]).flagged : [];
              const built = def.build({
                prompt: other.length && !sent.sessionId ? dirsPreamble(other) + sent.prompt : sent.prompt,
                addDirs: [...flagged, ...attachDirs],
                images: imagePaths(attachments),
                sessionId: sent.sessionId,
                model: prefs.model?.trim() || null,
                // 기다리는 동안(작업 폴더 준비·테스트) 권한을 낮췄으면 낮춘 대로, 올렸어도 보낼 때의 권한으로.
                permission: lowerPermission(s.settings.permission, get().settings.permission),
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
                  cwd,
                  envKeys,
                },
                onEvent,
              );
            } catch (err) {
              stopEarly((t) => ({
                ...t,
                status: "error",
                error: String(err),
                endedAt: Date.now(),
              }));
            }
          };
          return run();
        },

        cancel: (id) => {
          const last = convOf(get().conversations, id).turns.at(-1);
          if (last?.status !== "running") return;
          // 프로세스가 뜨기 전(추가 폴더 확인·worktree 준비 중)에 누른 중지도 놓치지 않게 표시하고 기다림을 끝낸다.
          if (!last.command) requestEarlyStop(last.id);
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
              if (!last.command) requestEarlyStop(last.id);
              void cancelRun(last.id);
            }
          stopAllTests();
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

        synthesize: async (agentId, roundId, sourceIds) => {
          const chatId = get().activeChat;
          await loadChanges(get, roundId, [agentId, ...sourceIds]);
          // 읽는 동안 다른 대화로 옮겼으면 보내지 않는다 — 지금 열린 대화에 들어간다.
          if (get().activeChat !== chatId) return false;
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
          const parts = synthesisParts(s, agentId, roundId, sourceIds);
          const own = !!parts.mine;
          if (!parts.sources.length || parts.sources.length + (own ? 1 : 0) < 2) {
            toast(set, tr("store.synthNeed"), "danger");
            return false;
          }
          // 세션을 이어 가면 자기 답은 CLI 가 기억한다. 세션이 없으면 앞선 문답 첨부에 기댈 수 없다 — 최근 몇 턴만
          // 붙으니 오래된 라운드의 답은 조용히 빠지고, 길이 제한이 있으면 잘린다. 그때는 자기 답도 다른 답변과 같은
          // 몫 나누기로 프롬프트에 직접 넣고, 이전 문답은 붙이지 않는다.
          const { sessionId } = promptRoom(s, def);
          const embed = own && !sessionId;
          const prompt = synthesisText(s, def, round, parts, embed);
          const sent = get().ask(agentId, prompt, undefined, {
            label: synthesisLabel(
              parts.sources.map((x) => x.name),
              own,
            ),
            ...(embed ? { history: false } : {}),
            // 세션에 기댄 프롬프트면, 세션을 못 쓰게 될 때 자기 답을 직접 담은 쪽을 다시 만들 재료도 넘긴다.
            ...(own && sessionId
              ? { fresh: { kind: "synthesis" as const, round: roundId, sources: parts.sources.map((x) => x.id) } }
              : {}),
          });
          return sent !== false;
        },

        crossReview: async (roundId, agentIds) => {
          const chatId = get().activeChat;
          await loadChanges(get, roundId, agentIds ?? reviewCandidates(get(), roundId));
          if (get().activeChat !== chatId) return false; // synthesize 와 같음
          const s = get();
          const round = s.rounds.find((r) => r.id === roundId);
          if (!round) return false;
          if (s.chatLoading) {
            toast(set, tr("store.loading"), "danger");
            return false;
          }
          if (s.updating) {
            toast(set, tr("store.updating"), "danger");
            return false;
          }
          const ids = agentIds ? [...new Set(agentIds)] : reviewCandidates(s, roundId);
          // 검토 거리: 참여 에이전트들의 그 라운드 끝난 답변 (보낸 순서). 참여 에이전트는 자기 것을 뺀 나머지를 검토한다.
          const pool = reviewParts(s, "", roundId, ids).others; // 빼는 에이전트 없이 전부
          if (pool.length < 2) {
            toast(set, tr("store.reviewNeed"), "danger");
            return false;
          }
          // 검토를 맡을 수 있는 에이전트 — 끝난 답이 2개 이상이니 누구든 자기 것 말고 하나 이상은 본다.
          const reviewers = ids.filter((id) => {
            const d = findAgent(s.settings.custom, id);
            if (!d || !isEnabled(s, d) || s.statuses[id]?.installed === false) return false;
            if (isBusy(convOf(s.conversations, id))) {
              toast(set, tr("store.agentBusy", { name: d.name }), "danger");
              return false;
            }
            return true;
          });
          if (!reviewers.length) {
            toast(set, tr("store.reviewNobody"), "danger");
            return false;
          }
          // 보낼 프롬프트를 모두 만들어 길이를 먼저 따진다 — 못 보내는 에이전트(길이 초과)는 빼고 알린다 (broadcast 처럼).
          const plans = reviewers.flatMap((id) => {
            const def = findAgent(s.settings.custom, id)!;
            const parts = reviewParts(s, id, roundId, ids);
            // 자기 답을 전하는 방법은 합쳐 정리하기와 같다: 세션이 없으면 프롬프트에 직접 넣는다.
            const { sessionId } = promptRoom(s, def);
            const own = !!parts.mine && !sessionId;
            const prompt = reviewText(s, def, round, parts, own);
            // 세션에 기댄 프롬프트면, 세션을 못 쓰게 될 때 자기 답을 직접 담은 쪽을 다시 만들 재료도 넘긴다.
            const fresh: FreshRecipe | undefined =
              parts.mine && sessionId ? { kind: "review", round: roundId, peers: ids } : undefined;
            const check = preparePrompt(s, def, prompt, !own);
            if (!check.ok) {
              toast(set, check.error, "danger");
              return [];
            }
            const label = reviewLabel(
              round.seq,
              parts.others.map((o) => o.name),
              !!parts.mine,
            );
            return [{ id, prompt, label, own, fresh }];
          });
          if (!plans.length) return false;
          const title = reviewRoundLabel(round.seq);
          touchChat(title, true);
          const seq = s.roundSeq + 1;
          const review: Round = {
            id: newId(),
            seq,
            prompt: title,
            agentIds: plans.map((p) => p.id),
            startedAt: Date.now(),
            kind: "review",
            source: round.id,
            // 이 라운드를 다시 검토할 때 쓸 원래 질문 (prompt 는 표시말)
            question: round.question ?? round.prompt,
          };
          set((st) => ({ rounds: [...keepRounds(st.rounds), review], roundSeq: seq }));
          for (const p of plans)
            void get().ask(p.id, p.prompt, review.id, {
              label: p.label,
              ...(p.own ? { history: false } : {}),
              ...(p.fresh !== undefined ? { fresh: p.fresh } : {}),
            });
          return true;
        },

        loadWorkspaceDiff: async (agentId, turnId) => {
          const ws = convOf(get().conversations, agentId).turns.find((t) => t.id === turnId)?.workspace;
          if (ws?.pending) throw new Error(tr("store.wsPending"));
          if (!ws?.head) throw new Error(ws?.error ?? tr("store.wsNothing"));
          if (ws.files && !ws.files.length) return { text: "", truncated: false };
          return workspaceDiff(ws.root, ws.base, ws.head);
        },

        loadWorkspaceCompare: async (roundId, left, right, path) => {
          const side = (agentId: string) => {
            const ws = roundTurn(get().conversations[agentId], roundId)?.workspace;
            if (ws?.pending) throw new Error(tr("store.wsPending"));
            if (!ws?.head) throw new Error(ws?.error ?? tr("store.wsNothing"));
            return { root: ws.root, base: ws.base, head: ws.head };
          };
          return workspaceCompare(side(left), side(right), path);
        },

        applyWorkspace: async (agentId, turnId, paths) => {
          const s = get();
          const chatId = s.activeChat;
          const ws = convOf(s.conversations, agentId).turns.find((t) => t.id === turnId)?.workspace;
          if (!ws || applying.has(turnId)) return false;
          if (ws.pending) {
            toast(set, tr("store.wsPending"), "danger");
            return false;
          }
          if (!ws.head || !ws.files?.length) {
            toast(set, tr("store.wsNothing"), "danger");
            return false;
          }
          const changed = ws.files.map((f) => f.path);
          // 같은 변경을 두 번 적용하면 이미 들어간 내용 위에 다시 덮어쓰거나 충돌한다 — 이미 적용한 파일은 다시 보내지 않는다.
          // 이 턴의 바뀐 파일이 아닌 경로는 뺀다 (백엔드도 거절한다).
          const done = new Set(appliedPaths(ws));
          const wanted = paths === undefined ? changed : changed.filter((x) => paths.includes(x));
          const todo = wanted.filter((x) => !done.has(x));
          if (!todo.length) {
            toast(set, tr(wanted.length ? "store.wsAlreadyApplied" : "store.wsNothing"), "danger");
            return false;
          }
          const name = findAgent(s.settings.custom, agentId)?.name ?? agentId;
          // 처음에 전부 적용하면 경로를 넘기지 않는다 (턴의 변경 전체). 적용하는 동안 다른 대화로 옮겨도 이 대화의 메모리
          // 사본은 남는다 (persistChat) — 적용한 파일을 그 사본에 담는다. 이 대화를 지우면 적용이 끝난 뒤에 worktree 를
          // 지운다 (workspaceIdle).
          const whole = !done.size && todo.length === changed.length;
          const job = whole
            ? workspaceApply(ws.source, ws.root, ws.base, ws.head)
            : workspaceApply(ws.source, ws.root, ws.base, ws.head, todo);
          applying.set(turnId, { chatId: chatId ?? "", job });
          try {
            await job;
          } catch (err) {
            toast(set, tr("store.wsApplyFailed", { error: untag(String(err)) }), "danger");
            return false;
          } finally {
            applying.delete(turnId);
          }
          const appliedAt = Date.now();
          patchChat(chatId, (convs) =>
            updateTurn(convs, agentId, turnId, (t) => {
              if (!t.workspace) return t;
              const have = new Set([...appliedPaths(t.workspace), ...todo]);
              return { ...t, workspace: { ...t.workspace, appliedAt, applied: changed.filter((x) => have.has(x)) } };
            }),
          );
          if (chatId) void persistChat(chatId);
          toast(set, tn("store.wsApplied", todo.length, { name }), "ok", {
            label: tr("common.undo"),
            run: () => void get().undoApply(agentId, turnId, todo, chatId),
          });
          return true;
        },

        undoApply: async (agentId, turnId, paths, chat) => {
          const s = get();
          const chatId = chat === undefined ? s.activeChat : chat;
          // 알림을 띄운 뒤 다른 대화로 옮겼어도 그 대화가 메모리에 있으면 거기 담는다.
          const convs = chatId === s.activeChat ? s.conversations : s.stash[chatId ?? ""]?.conversations;
          const ws = convs && convOf(convs, agentId).turns.find((t) => t.id === turnId)?.workspace;
          if (!ws) {
            toast(set, tr("store.wsUndoClosed"), "danger");
            return false;
          }
          if (applying.has(turnId)) return false;
          const done = appliedPaths(ws);
          const todo = paths === undefined ? done : done.filter((x) => paths.includes(x));
          if (!ws.head || !todo.length) return false;
          const name = findAgent(s.settings.custom, agentId)?.name ?? agentId;
          // 턴의 변경 전체를 되돌리면 경로를 넘기지 않는다 (applyWorkspace 와 같음).
          const whole = todo.length === ws.files?.length;
          const job = workspaceUnapply(ws.source, ws.root, ws.base, ws.head, ...(whole ? [] : [todo]));
          applying.set(turnId, { chatId: chatId ?? "", job });
          try {
            await job;
          } catch (err) {
            toast(set, tr("store.wsUndoFailed", { error: untag(String(err)) }), "danger");
            return false;
          } finally {
            applying.delete(turnId);
          }
          patchChat(chatId, (all) =>
            updateTurn(all, agentId, turnId, (t) => {
              if (!t.workspace) return t;
              const applied = appliedPaths(t.workspace).filter((x) => !todo.includes(x));
              const { appliedAt, ...rest } = t.workspace;
              // 빈 목록도 남긴다 — applied 가 없으면 적용 시각만 있는 예전 기록으로 읽힐 수 있다.
              return { ...t, workspace: { ...rest, ...(applied.length && appliedAt ? { appliedAt } : {}), applied } };
            }),
          );
          if (chatId) void persistChat(chatId);
          toast(set, tn("store.wsUndone", todo.length, { name }), "ok");
          return true;
        },

        syncWorkspaces: async () => {
          const s = get();
          const chatId = s.activeChat;
          if (!chatId || !s.cwd) return;
          if (s.chatLoading) {
            toast(set, tr("store.loading"), "danger");
            return;
          }
          // 응답 중인 에이전트의 worktree 를 되돌리면 하던 작업이 사라진다.
          if (chatRunning(s, chatId)) {
            toast(set, tr("store.wsSyncBusy"), "danger");
            return;
          }
          // 테스트하는 사본을 되돌리면 테스트 결과가 어느 상태의 것인지 알 수 없게 된다.
          if (chatTesting(chatId)) {
            toast(set, tr("store.wsSyncTesting"), "danger");
            return;
          }
          // 끝난 턴의 바뀐 내용 확인이 아직이면 기다린다 — 확인 전에 되돌리면 그 턴의 변경을 잃는다. 기다리는 사이
          // 새 질문이 시작됐으면 맞추지 않는다. 맞추는 동안 시작한 질문은 끝나기를 기다렸다가 준비한다 (ask).
          await workspaceIdle([chatId]);
          if (chatRunning(get(), chatId)) {
            toast(set, tr("store.wsSyncBusy"), "danger");
            return;
          }
          if (chatTesting(chatId)) {
            toast(set, tr("store.wsSyncTesting"), "danger");
            return;
          }
          const job = workspaceSync(s.cwd, chatId);
          syncs.set(chatId, job);
          try {
            const { synced: n, skipped } = await job;
            // 사본을 지금 원래 폴더 상태로 맞췄다 — 앞서 못 옮긴 파일 목록은 낡았다 (이번 결과가 대신 알린다).
            forgetLostSkipped([chatId]);
            toast(set, n ? tn("store.wsSynced", n) : tr("store.wsSyncNone"), "ok");
            // 원래 폴더의 큰 새 파일은 사본에 옮기지 않았다 — 에이전트가 그 파일을 못 본다는 것을 놓치지 않게.
            const note = copySkippedNote(skipped);
            if (note) toast(set, note, "info");
          } catch (err) {
            toast(set, tr("store.wsSyncFailed", { error: untag(String(err)) }), "danger");
          } finally {
            if (syncs.get(chatId) === job) syncs.delete(chatId);
          }
        },

        runTests: async (roundId) => {
          const s = get();
          const chatId = s.activeChat;
          if (!chatId || !s.rounds.some((r) => r.id === roundId)) return true;
          const targets = testTargets(s, roundId);
          if (!targets.length) {
            toast(set, tr("store.testsNone"), "info");
            return true;
          }
          const project = s.projects.find((p) => p.id === s.activeProject);
          const command = project?.testCommand?.trim();
          if (!command) return false;
          if (s.chatLoading) {
            toast(set, tr("store.loading"), "danger");
            return true;
          }
          // 곧 앱이 다시 시작된다 — 새 프로세스를 띄우지 않는다 (ask 와 같음).
          if (s.updating) {
            toast(set, tr("store.testsUpdating"), "danger");
            return true;
          }
          // 그 질문에 아직 답하는 에이전트가 있으면(사본 없이 도는 것도) 기다린다. 테스트할 사본에서 뒤의 질문이 도는
          // 중이어도 — 사본을 바꾸고 있어 테스트 결과가 어느 상태의 것인지 알 수 없다.
          const round = s.rounds.find((r) => r.id === roundId)!;
          if (
            round.agentIds.some((id) => roundTurn(s.conversations[id], roundId)?.status === "running") ||
            targets.some((id) => isBusy(convOf(s.conversations, id)))
          ) {
            toast(set, tr("store.testsBusy"), "danger");
            return true;
          }
          if (testRunning(roundId)) {
            toast(set, tr("store.testsRunning"), "danger");
            return true;
          }
          await testRound(chatId, roundId, targets, command, projectLinkDirs(project));
          return true;
        },

        stopTests: (roundId) => stopTestRound(roundId),

        dismissAlert: (agentId) =>
          set((st) => (st.agentAlerts[agentId] ? { agentAlerts: omitKey(st.agentAlerts, agentId) } : {})),

        checkLogins: async () => {
          // API 키를 저장했거나 시스템에 있는지 알아야 '로그인 필요'를 잘못 띄우지 않는다. 키 상태를 읽지 못했으면 API 키를
          // 쓸 수 있는 에이전트에는 붙이지 않는다 (로그인돼 있으면 지우기는 한다).
          let secretsKnown = true;
          await get()
            .refreshSecrets()
            .catch(() => {
              secretsKnown = false;
            });
          const s = get();
          const defs = allAgents(s.settings.custom).filter((d) => d.authCheck && s.statuses[d.id]?.installed);
          await Promise.all(
            defs.map(async (def) => {
              const check = def.authCheck!;
              const exePath = s.settings.agents[def.id]?.path?.trim() || null;
              const result = await agentAuthStatus(def.program, exePath, check.args);
              if (!result) return;
              let loggedIn: boolean | null;
              try {
                loggedIn = check.loggedIn(result.code, result.stdout);
              } catch {
                loggedIn = null;
              }
              if (loggedIn === null) return;
              if (loggedIn) {
                set((st) =>
                  st.agentAlerts[def.id]?.kind === "auth" ? { agentAlerts: omitKey(st.agentAlerts, def.id) } : {},
                );
                return;
              }
              const keys = (def.env ?? []).filter((e) => e.secret);
              if (!secretsKnown && keys.length) return;
              const secrets = get().secrets;
              if (keys.some((e) => secrets[e.name]?.stored || secrets[e.name]?.system)) return;
              set((st) => ({ agentAlerts: { ...st.agentAlerts, [def.id]: { kind: "auth", at: Date.now() } } }));
            }),
          );
        },

        savePrompt: (text) => {
          const body = text.trim();
          if (!body) return;
          const now = Date.now();
          const had = get().savedPrompts.some((x) => x.text === body);
          set((st) => ({
            savedPrompts: byRecent(
              had
                ? st.savedPrompts.map((x) => (x.text === body ? { ...x, usedAt: now } : x))
                : [{ id: newId(), text: body, createdAt: now }, ...st.savedPrompts],
            ).slice(0, SAVED_PROMPTS_MAX),
          }));
          toast(set, tr(had ? "store.promptExists" : "store.promptSaved"), had ? "info" : "ok");
        },

        deleteSavedPrompt: (id) => {
          const gone = get().savedPrompts.find((x) => x.id === id);
          if (!gone) return;
          const undo = () =>
            set((st) => (st.savedPrompts.some((x) => x.id === id) ? {} : { savedPrompts: [...st.savedPrompts, gone] }));
          set((st) => ({
            savedPrompts: st.savedPrompts.filter((x) => x.id !== id),
            toasts: [
              ...st.toasts,
              { id: newId(), text: tr("prompts.deleted"), tone: "info", action: { label: tr("common.undo"), run: undo } },
            ],
          }));
        },

        useSavedPrompt: (id) => {
          const found = get().savedPrompts.find((x) => x.id === id);
          if (!found) return null;
          const now = Date.now();
          set((st) => ({ savedPrompts: byRecent(st.savedPrompts.map((x) => (x.id === id ? { ...x, usedAt: now } : x))) }));
          return found.text;
        },

        attachPaths: async (paths) => {
          const list = [...new Set(paths.filter(Boolean))];
          if (!list.length) return;
          const room = MAX_ATTACHMENTS - get().attachments.length;
          if (room <= 0) {
            toast(set, tr("attach.full", { max: MAX_ATTACHMENTS }), "danger");
            return;
          }
          if (list.length > room)
            toast(set, tn("attach.tooMany", list.length - room, { max: MAX_ATTACHMENTS }), "danger");
          try {
            const { files, errors } = await attachFiles(list.slice(0, room));
            if (errors.length) toast(set, tr("attach.failed", { error: errors.join("\n") }), "danger");
            addAttachments(files);
          } catch (err) {
            toast(set, tr("attach.failed", { error: String(err) }), "danger");
          }
        },

        attachPasted: async (bytes, ext) => {
          if (get().attachments.length >= MAX_ATTACHMENTS) {
            toast(set, tr("attach.full", { max: MAX_ATTACHMENTS }), "danger");
            return;
          }
          try {
            addAttachments([await savePastedImage(bytes, ext)]);
          } catch (err) {
            toast(set, tr("attach.failed", { error: String(err) }), "danger");
          }
        },

        removeAttachment: (path) => {
          if (!get().attachments.some((a) => a.path === path)) return;
          set((st) => ({ attachments: st.attachments.filter((a) => a.path !== path) }));
          void discardAttachments([path]).catch(() => {}); // 못 지워도 첨부 폴더에 파일 하나가 남을 뿐이다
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
          if (!last || last.status === "running") return;
          // 표시말·첨부·앞선 문답을 붙이지 않음도 처음 보낸 그대로 다시 보낸다.
          const opts = {
            ...(last.label ? { label: last.label } : {}),
            ...(last.attachments?.length ? { attachments: last.attachments } : {}),
            ...(last.noHistory ? { history: false } : {}),
            ...(last.fresh ? { fresh: last.fresh } : {}),
          };
          const send = () => void get().ask(id, last.prompt, last.roundId, Object.keys(opts).length ? opts : undefined);
          // 세션이 없어져 프롬프트를 다시 만들어야 하면 바꾼 코드의 차이부터 읽는다 (앱을 다시 켰으면 읽어 둔 것이 없다).
          const def = findAgent(get().settings.custom, id);
          if (!last.fresh || !def || resumableSession(get(), def) !== null) return send();
          const { round } = last.fresh;
          const ids = last.fresh.kind === "review" ? last.fresh.peers : [id, ...last.fresh.sources];
          const chatId = get().activeChat;
          void loadChanges(get, round, ids).then(() => {
            // 그 사이 다른 대화로 옮겼거나 새 질문을 보냈으면 다시 보내지 않는다.
            if (get().activeChat === chatId && convOf(get().conversations, id).turns.at(-1)?.id === last.id) send();
          });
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
        // 전송창 첨부는 다시 켜도 남긴다 — 남기지 않으면 복사해 둔 사본이 아무도 모르게 첨부 폴더에 쌓인다.
        attachments: s.attachments,
        agentAlerts: s.agentAlerts,
        savedPrompts: s.savedPrompts,
        savedSecrets: s.savedSecrets,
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
