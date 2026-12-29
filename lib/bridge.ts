/**
 * Tauri 백엔드 호출 래퍼. 브라우저(`npm run dev` 단독)에서는 데모 모드로 대체한다.
 */
import { Channel, invoke as rawInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { getLocale, t, type Locale } from "./i18n";
import {
  DEMO_ATTACHMENTS_DIR,
  mockAttachFiles,
  mockCancel,
  mockDeleteSecret,
  mockDetect,
  mockDiscardAttachments,
  mockInstall,
  mockRun,
  mockSavePastedImage,
  mockSecretStatus,
  mockSetSecret,
  mockAgentAuthStatus,
  mockWorkspaceCapture,
  mockWorkspaceCopies,
  mockWorkspaceCompare,
  mockWorkspaceDiff,
  mockWorkspaceLink,
  mockWorkspacePrepare,
  mockWorkspaceRemove,
  mockWorkspaceSettle,
  mockWorkspaceSync,
  mockWorkspaceTest,
} from "./mock";
import type {
  AgentStatus,
  Attachment,
  AuthProbeResult,
  ProcessRequest,
  RunEvent,
  SecretStatus,
  TestRequest,
  WorkspaceCapture,
  WorkspaceCompare,
  WorkspaceDiff,
  WorkspaceSide,
  WorkspaceInfo,
  WorkspaceLinks,
  WorkspaceSync,
} from "./tools";

/** 이 화면(페이지)이 띄운 실행의 표식 — 새로고침하면 바뀐다. 이전 화면이 남긴 실행을 가려 정리할 때 쓴다. */
const PAGE_TOKEN = `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/**
 * 백엔드에 알린 화면 언어. 언어가 바뀌면 다음 호출 전에 다시 알려, 백엔드 오류·알림도 같은 언어로 온다.
 * 알리기는 앞의 알리기가 끝난 뒤에 보낸다 — 한국어→영어→한국어로 빨리 바꿔도 백엔드에 닿는 순서가 뒤바뀌지 않게.
 * 알리지 못했으면 기록을 지워 다음 호출 때 다시 알린다.
 */
let localeSync: { lang: Locale; done: Promise<void> } | null = null;

function invoke<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  const lang = getLocale();
  let sync = localeSync;
  if (sync?.lang !== lang) {
    const prev = sync?.done ?? Promise.resolve();
    const next: { lang: Locale; done: Promise<void> } = { lang, done: prev };
    next.done = prev
      .then(() => rawInvoke("set_locale", { lang }))
      .then(
        () => undefined,
        () => {
          if (localeSync === next) localeSync = null;
        },
      );
    localeSync = sync = next;
  }
  return sync.done.then(() => rawInvoke<T>(cmd, args, options));
}

export interface Probe {
  id: string;
  program: string;
  exePath: string | null;
  versionArgs: string[] | null;
}

export async function detectAgents(probes: Probe[]): Promise<AgentStatus[]> {
  if (!isTauri()) return mockDetect(probes);
  return invoke<AgentStatus[]>("detect_agents", { probes });
}

/** 프로세스를 띄우고 바로 돌아온다. 이후 출력은 `onEvent` 로 흘러온다. */
export async function runProcess(request: ProcessRequest, onEvent: (e: RunEvent) => void): Promise<void> {
  if (!isTauri()) return mockRun(request, onEvent);
  const channel = new Channel<RunEvent>();
  channel.onmessage = onEvent;
  await invoke("run_process", { request: { ...request, owner: PAGE_TOKEN }, onEvent: channel });
}

export async function runInstall(
  request: { runId: string; command: string },
  onEvent: (e: RunEvent) => void,
): Promise<void> {
  if (!isTauri()) return mockInstall(request, onEvent);
  const channel = new Channel<RunEvent>();
  channel.onmessage = onEvent;
  await invoke("run_install", { request, onEvent: channel });
}

export async function cancelRun(runId: string): Promise<boolean> {
  if (!isTauri()) return mockCancel(runId);
  return invoke<boolean>("cancel_run", { runId });
}

/** 이전 화면(새로고침 전)이 띄운 에이전트 실행을 끝낸다. 이 화면의 실행과 설치 명령은 그대로 둔다. */
export async function cancelStaleRuns(): Promise<number> {
  if (!isTauri()) return 0;
  return invoke<number>("cancel_stale_runs", { owner: PAGE_TOKEN });
}

export async function defaultCwd(): Promise<string | null> {
  if (!isTauri()) return null;
  return invoke<string | null>("default_cwd");
}

export async function getPlatform(): Promise<string> {
  if (!isTauri()) return /Windows/i.test(navigator.userAgent) ? "windows" : "unix";
  return invoke<string>("platform");
}

export async function pickFolder(current: string | null): Promise<string | null> {
  if (!isTauri()) return window.prompt(t("bridge.workDirPrompt"), current ?? "") || null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    directory: true,
    multiple: false,
    defaultPath: current ?? undefined,
  });
  return typeof picked === "string" ? picked : null;
}

/** 폴더 여러 개 선택 (새 프로젝트·추가 폴더). */
export async function pickFolders(current: string | null): Promise<string[]> {
  if (!isTauri()) {
    const v = window.prompt(t("bridge.dirsPrompt"), current ?? "");
    return v
      ? v
          .split(";")
          .map((x) => x.trim())
          .filter(Boolean)
      : [];
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    directory: true,
    multiple: true,
    defaultPath: current ?? undefined,
  });
  return Array.isArray(picked) ? picked : typeof picked === "string" ? [picked] : [];
}

/** 창 위 드래그 앤 드롭. 좌표는 CSS 픽셀. */
export type DropEvent =
  | { type: "enter" | "over"; x: number; y: number; count?: number }
  | { type: "drop"; x: number; y: number; paths: string[] }
  | { type: "leave" };

export async function onDropPaths(handler: (e: DropEvent) => void): Promise<() => void> {
  if (isTauri()) {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    return getCurrentWebview().onDragDropEvent(({ payload: p }) => {
      if (p.type === "leave") return handler({ type: "leave" });
      const r = window.devicePixelRatio || 1;
      const x = p.position.x / r;
      const y = p.position.y / r;
      if (p.type === "drop") handler({ type: "drop", x, y, paths: p.paths });
      else
        handler({
          type: p.type,
          x,
          y,
          count: p.type === "enter" ? p.paths.length : undefined,
        });
    });
  }
  // 브라우저 데모: 실제 경로를 알 수 없어 이름으로 가짜 경로를 만들고, 폴더인지 파일인지 기억해 둔다 (classifyDropped).
  let depth = 0;
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  const enter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (depth++ === 0)
      handler({
        type: "enter",
        x: e.clientX,
        y: e.clientY,
        count: e.dataTransfer?.items.length,
      });
  };
  const over = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    handler({ type: "over", x: e.clientX, y: e.clientY });
  };
  const leave = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    if (--depth <= 0) ((depth = 0), handler({ type: "leave" }));
  };
  const drop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    const names = [...(e.dataTransfer?.items ?? [])]
      .map((it) => it.webkitGetAsEntry?.())
      .filter((en): en is FileSystemEntry => !!en)
      .map((en) => {
        const path = `${DEMO_ROOT}\\${en.name}`;
        demoDropped.set(path, en.isDirectory ? "dir" : "file");
        return path;
      });
    handler({ type: "drop", x: e.clientX, y: e.clientY, paths: names });
  };
  window.addEventListener("dragenter", enter);
  window.addEventListener("dragover", over);
  window.addEventListener("dragleave", leave);
  window.addEventListener("drop", drop);
  return () => {
    window.removeEventListener("dragenter", enter);
    window.removeEventListener("dragover", over);
    window.removeEventListener("dragleave", leave);
    window.removeEventListener("drop", drop);
  };
}

/** 데모 드롭이 만든 가짜 경로의 부모 폴더와, 그 경로가 폴더였는지 파일이었는지. */
const DEMO_ROOT = "C:\\demo";
const demoDropped = new Map<string, "dir" | "file">();

type Classified = { path: string; kind: "dir" | "file" | "missing"; folder: string | null };

/** 드롭한 경로 → 프로젝트 폴더 목록 (파일은 그 부모 폴더, 없는 경로는 제외). */
export async function resolveFolders(paths: string[]): Promise<string[]> {
  if (!isTauri()) return [...new Set(paths.map((p) => (demoDropped.get(p) === "file" ? DEMO_ROOT : p)))];
  const list = await invoke<Classified[]>("classify_paths", { paths });
  return list.map((x) => x.folder).filter((x): x is string => !!x);
}

/**
 * 드롭한 경로를 폴더와 파일로 나눈다 — 폴더는 프로젝트로 열고, 파일은 첨부로 넣는다. 없는 경로는 뺀다.
 * 데모: 드롭 때 기억해 둔 종류로 나누고, 모르는 경로는 폴더로 본다.
 */
export async function classifyDropped(paths: string[]): Promise<{ dirs: string[]; files: string[] }> {
  if (!isTauri())
    return {
      dirs: paths.filter((p) => demoDropped.get(p) !== "file"),
      files: paths.filter((p) => demoDropped.get(p) === "file"),
    };
  const list = await invoke<Classified[]>("classify_paths", { paths });
  return {
    dirs: list.filter((x) => x.kind === "dir").map((x) => x.path),
    files: list.filter((x) => x.kind === "file").map((x) => x.path),
  };
}

/** 지금 존재하는 폴더만 (실행 전 추가 폴더 점검). 확인 자체가 실패하면 그대로 돌려준다. */
export async function existingDirs(dirs: string[]): Promise<string[]> {
  if (!isTauri()) return dirs;
  try {
    const list = await invoke<{ path: string; kind: string }[]>("classify_paths", { paths: dirs });
    return list.filter((x) => x.kind === "dir").map((x) => x.path);
  } catch {
    return dirs;
  }
}

// ── 대화 기록 ─────────────────────────────────────────────
// 데스크톱 앱: 앱 데이터 폴더의 파일. 데모(브라우저): localStorage, 없으면 메모리.
const demoChats = new Map<string, string>();
const demoKey = (id: string) => `multi-chat:chat:${id}`;
const demoStore = () => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

export async function saveChat(id: string, body: string): Promise<void> {
  if (!isTauri()) {
    demoChats.set(id, body);
    try {
      demoStore()?.setItem(demoKey(id), body);
    } catch {
      /* 데모: 용량이 차면 메모리에만 둔다 */
    }
    return;
  }
  await invoke("save_chat", { id, body });
}

export async function loadChat(id: string): Promise<string | null> {
  if (!isTauri()) return demoChats.get(id) ?? demoStore()?.getItem(demoKey(id)) ?? null;
  return invoke<string | null>("load_chat", { id });
}

export async function deleteChats(ids: string[]): Promise<void> {
  if (!ids.length) return;
  if (!isTauri()) {
    for (const id of ids) {
      demoChats.delete(id);
      demoStore()?.removeItem(demoKey(id));
    }
    return;
  }
  await invoke("delete_chats", { ids });
}

/** 창을 닫기 직전에 할 일 (최대 timeoutMs 기다린 뒤 닫는다). 데모에서는 페이지를 떠날 때. */
export async function onAppClose(handler: () => Promise<void>, timeoutMs = 3000): Promise<() => void> {
  const bounded = () => Promise.race([handler().catch(() => {}), new Promise<void>((r) => setTimeout(r, timeoutMs))]);
  // 새로고침·화면 교체에서도 최선을 다해 저장한다 (기다려 주지 않으므로 보장은 못 한다).
  const h = () => void handler();
  window.addEventListener("pagehide", h);
  const offPage = () => window.removeEventListener("pagehide", h);
  if (!isTauri()) return offPage;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const offClose = await getCurrentWindow().onCloseRequested(async () => {
    await bounded();
  });
  return () => {
    offPage();
    offClose();
  };
}

/**
 * 앱 창을 보고 있지 않은지 — 창 API 로 본다 (초점이 없거나 최소화). 데모(브라우저)면 null: document 로 판단한다.
 * WebView2 는 창을 내리거나 다른 창 뒤로 가도 document.hasFocus()·visibilityState 를 그대로 "보는 중"으로 알린다.
 */
export async function windowInBackground(): Promise<boolean | null> {
  if (!isTauri()) return null;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  const [focused, minimized] = await Promise.all([win.isFocused(), win.isMinimized()]);
  return !focused || minimized;
}

export async function secretStatus(queries: { name: string; reveal: boolean }[]): Promise<SecretStatus[]> {
  if (!isTauri()) return mockSecretStatus(queries);
  return invoke<SecretStatus[]>("secret_status", { queries });
}

export async function setSecret(name: string, value: string): Promise<void> {
  if (!isTauri()) return mockSetSecret(name, value);
  await invoke("set_secret", { name, value });
}

export async function deleteSecret(name: string): Promise<void> {
  if (!isTauri()) return mockDeleteSecret(name);
  await invoke("delete_secret", { name });
}

export async function pickFile(current: string | null): Promise<string | null> {
  if (!isTauri()) return window.prompt(t("bridge.exePrompt"), current ?? "") || null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    directory: false,
    multiple: false,
    defaultPath: current ?? undefined,
  });
  return typeof picked === "string" ? picked : null;
}

export async function openExternal(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  if (!isTauri()) {
    window.open(url, "_blank", "noopener");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

// ── 0.0.2: 대화 검색·내보내기, 진행 중인 설치, 자동 업데이트 ─────────────────
// (계약: 화면 쪽은 아래 함수 모양만 믿는다. Tauri 쪽 커맨드 이름·인자는 src-tauri 가 맞춘다.)

/** 대화 본문 전체 검색 결과 — 일치한 곳 앞뒤를 잘라 낸 한 줄. */
export interface ChatHit {
  id: string;
  snippet: string;
}

/** 저장된 대화 파일들에서 질문·답변 본문을 대소문자 구분 없이 찾는다 (최대 limit 개). 빈 검색어는 []. */
export async function searchChats(query: string, limit = 50): Promise<ChatHit[]> {
  const q = query.trim();
  if (!q) return [];
  if (!isTauri()) {
    const needle = q.toLowerCase();
    const ids = new Set<string>(demoChats.keys());
    const store = demoStore();
    if (store)
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k?.startsWith("multi-chat:chat:")) ids.add(k.slice("multi-chat:chat:".length));
      }
    const hits: ChatHit[] = [];
    for (const id of ids) {
      const body = demoChats.get(id) ?? store?.getItem(demoKey(id)) ?? "";
      const text = demoSearchText(body);
      const at = text.toLowerCase().indexOf(needle);
      if (at >= 0) hits.push({ id, snippet: snippetAround(text, at, q.length) });
      if (hits.length >= limit) break;
    }
    return hits;
  }
  return invoke<ChatHit[]>("search_chats", { query: q, limit });
}

/** 데모 검색용: 대화 파일(JSON)에서 질문·답변·표시말만 모은다 (history.rs 의 searchable_text 와 같다). */
function demoSearchText(body: string): string {
  try {
    const parsed = JSON.parse(body) as {
      conversations?: Record<
        string,
        { turns?: { prompt?: string; text?: string; label?: string; attachments?: { name?: string }[] }[] }
      >;
    };
    return Object.values(parsed.conversations ?? {})
      .flatMap((c) => c.turns ?? [])
      .flatMap((t) => [
        ...(t.label ? [t.label] : []),
        t.prompt ?? "",
        t.text ?? "",
        // 첨부 파일 이름으로도 찾는다
        ...(Array.isArray(t.attachments) ? t.attachments.map((a) => a?.name ?? "") : []),
      ])
      .join("\n");
  } catch {
    return "";
  }
}

/** 일치 위치 앞뒤 40자 정도를 한 줄로. */
export function snippetAround(text: string, at: number, len: number, pad = 40): string {
  const start = Math.max(0, at - pad);
  const end = Math.min(text.length, at + len + pad);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

/**
 * 마크다운 파일로 저장한다. 데스크톱: 백엔드가 저장 위치를 묻는 창을 띄우고 고른 경로에 쓴다
 * (화면은 경로를 정하지 않는다 — 아무 경로에나 쓰게 하는 통로를 두지 않으려고). 데모: 브라우저 다운로드.
 * 돌려주는 값: 저장한 경로 (데모는 파일 이름), 취소하면 null.
 */
export async function exportMarkdown(defaultName: string, body: string): Promise<string | null> {
  const name = defaultName.endsWith(".md") ? defaultName : `${defaultName}.md`;
  if (!isTauri()) {
    const url = URL.createObjectURL(new Blob([body], { type: "text/markdown;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return name;
  }
  return invoke<string | null>("export_markdown", { defaultName: name, body });
}

/** 지금 돌고 있는 설치 (새로고침 뒤에도 "설치 중"을 이어 보여 주고, 중지할 수 있고, 같은 설치를 두 번 돌리지 않게). */
export async function runningInstalls(): Promise<{ runId: string; command: string }[]> {
  if (!isTauri()) return [];
  return invoke<{ runId: string; command: string }[]>("running_installs");
}

/** 새 버전 정보. 없으면 null. */
export interface UpdateInfo {
  version: string;
  currentVersion: string;
  notes: string | null;
  date: string | null;
}

/** 새 버전 확인 요청의 제한 시간 — 연결이 멈춰도 '확인하는 중'에 머물지 않게. */
export const UPDATE_CHECK_TIMEOUT_MS = 30_000;
/** 내려받기 제한 시간 (요청 전체) — 느린 연결도 넉넉히 기다리되, 멈춘 연결은 언젠가 끝낸다. */
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

/**
 * 새 버전이 있는지 확인한다 (GitHub 릴리스의 latest.json). 새 버전이 없거나 데모면 null.
 * 확인 자체가 실패하면 기본은 null(자동 확인용), `strict` 면 오류를 던진다(설정의 "업데이트 확인" 버튼용).
 */
export async function checkForUpdate(opts?: { strict?: boolean }): Promise<UpdateInfo | null> {
  if (!isTauri()) return null;
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const u = await check({ timeout: UPDATE_CHECK_TIMEOUT_MS });
    if (!u) return null;
    const info = { version: u.version, currentVersion: u.currentVersion, notes: u.body ?? null, date: u.date ?? null };
    // 백엔드에 남는 업데이트 핸들을 놓는다 — 설치할 때는 다시 확인해 새 핸들을 받는다.
    await u.close().catch(() => {});
    return info;
  } catch (e) {
    if (opts?.strict) throw e instanceof Error ? e : new Error(String(e));
    return null;
  }
}

/**
 * 새 버전을 내려받아 설치하고 앱을 다시 띄운다. onProgress: 0~1 (전체 크기를 모르면 null).
 * 설치 직전에 백엔드가 돌리던 에이전트·설치 프로세스를 모두 끝낸다 — Windows 는 설치를 시작하면 앱이 곧바로
 * 끝나서(std::process::exit) 평소의 종료 정리가 돌지 않는다.
 */
export async function installUpdate(onProgress?: (ratio: number | null) => void): Promise<void> {
  if (!isTauri()) throw new Error(t("bridge.demoNoUpdate"));
  const { check } = await import("@tauri-apps/plugin-updater");
  const u = await check({ timeout: UPDATE_CHECK_TIMEOUT_MS });
  if (!u) throw new Error(t("bridge.noUpdate"));
  let total: number | null = null;
  let got = 0;
  try {
    await u.download(
      (e) => {
        if (e.event === "Started") total = e.data.contentLength ?? null;
        else if (e.event === "Progress") {
          got += e.data.chunkLength;
          onProgress?.(total ? Math.min(1, got / total) : null);
        } else if (e.event === "Finished") onProgress?.(1);
      },
      { timeout: UPDATE_DOWNLOAD_TIMEOUT_MS },
    );
    await invoke("prepare_update");
    await u.install();
  } catch (e) {
    await u.close().catch(() => {});
    throw e;
  }
  const { relaunch } = await import("@tauri-apps/plugin-process");
  await relaunch();
}

// ── 작업 폴더 분리 (git worktree) ─────────────────────────────
// 오류는 글로 온다. 머리 표식: [no-git] git 미설치 · [not-git] 저장소 밖 · [gone] worktree 가 사라짐.

/** 그 폴더를 분리할 수 있는지만 본다 (worktree 는 만들지 않는다). 못 하면 [no-git]·[not-git] 오류. */
export async function workspaceProbe(source: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("workspace_probe", { source });
}

/**
 * 그 대화·에이전트의 worktree 를 준비한다 (경로가 정해져 있어 CLI 세션이 다음 질문에도 이어진다).
 * linkDirs: 준비한 뒤 원래 폴더의 것을 연결할 설치 폴더 (원래 폴더 기준 상대 경로, 예: node_modules) — workspaceLink 와 같은 규칙.
 * 넘기지 않으면 그 인자를 보내지 않는다.
 */
export async function workspacePrepare(
  source: string,
  chatId: string,
  agentId: string,
  linkDirs?: string[],
): Promise<WorkspaceInfo> {
  if (!isTauri()) return mockWorkspacePrepare(source, chatId, agentId);
  return invoke<WorkspaceInfo>("workspace_prepare", { source, chatId, agentId, ...(linkDirs ? { linkDirs } : {}) });
}

/**
 * 원래 폴더(source)의 설치 폴더를 에이전트 작업 폴더(root)에 연결한다 (Windows junction · 그 밖은 symlink). linkDirs 는 원래 폴더
 * 기준 상대 경로이고, 사본 안의 같은 자리(WorkspaceInfo.dir 아래)에 연결한다. 원래 폴더에 있고 git 이 무시하는 경로이고 사본에
 * 아직 없을 때만 연결한다 — 사본에 진짜 폴더가 있으면 그대로 둔다. 이번에 연결했거나 이미 연결돼 있는 경로(원래 폴더 기준)와,
 * 올바르지 않아(저장소 밖·원래 폴더 자신이나 그 위 등) 건너뛴 항목의 까닭을 돌려준다 — 그런 항목이 있어도 나머지는 연결한다.
 */
export async function workspaceLink(source: string, root: string, linkDirs: string[]): Promise<WorkspaceLinks> {
  if (!isTauri()) return mockWorkspaceLink(source, root, linkDirs);
  return invoke<WorkspaceLinks>("workspace_link", { source, root, linkDirs });
}

/**
 * 에이전트 작업 폴더(request.root) 안의 원래 폴더(request.source) 자리에서 테스트 명령을 돌린다 — OS 셸(Windows 는 cmd.exe:
 * `&&` 와 종료 코드를 그대로), 시간 제한 없음. 프로세스를 띄우면 바로 돌아오고 출력·종료는 onEvent 로 흘러온다 (exit 의 code 0 =
 * 통과). cancelRun(request.runId) 로 중지한다. 에이전트 실행처럼 이 화면의 토큰을 붙여, 새로고침하면 남은 테스트가 멈춘다.
 */
export async function workspaceTest(request: TestRequest, onEvent: (e: RunEvent) => void): Promise<void> {
  if (!isTauri()) return mockWorkspaceTest(request, onEvent);
  const channel = new Channel<RunEvent>();
  channel.onmessage = onEvent;
  await invoke("workspace_test", { request: { ...request, owner: PAGE_TOKEN }, onEvent: channel });
}

/**
 * 에이전트의 로그인 상태 확인 명령(AgentDef.authCheck.args)을 짧은 시간 제한으로 실행한다. 실행 파일은 감지와 같은 방식으로
 * 찾는다 (exePath: 설정에서 지정한 경로). 실행하지 못했거나 시간 초과·오류면 null — 그때는 아무 표시도 하지 않는다.
 */
export async function agentAuthStatus(
  program: string,
  exePath: string | null,
  args: string[],
): Promise<AuthProbeResult | null> {
  try {
    if (!isTauri()) return await mockAgentAuthStatus(program);
    return await invoke<AuthProbeResult>("agent_auth_status", { probe: { program, exePath, args } });
  } catch {
    return null;
  }
}

/** 턴이 끝난 뒤 worktree 상태를 커밋으로 남기고 base 와 견줘 바뀐 파일을 돌려준다. */
export async function workspaceCapture(root: string, base: string): Promise<WorkspaceCapture> {
  if (!isTauri()) return mockWorkspaceCapture(root, base);
  return invoke<WorkspaceCapture>("workspace_capture", { root, base });
}

/**
 * 테스트가 끝난 뒤(시작했던 테스트만) 에이전트 작업 폴더에 남은 것(테스트의 산출물)을 어느 턴에도 속하지 않는 커밋으로 남긴다 —
 * 다음 턴의 기준(base)이 그 위에 서서 테스트가 만든 파일이 다음 턴의 변경으로 섞이지 않는다. 앞 턴들의 base..head 는 그대로다.
 * 새로 만든 커밋(테스트 기록의 head 로 쓴다), 남은 것이 없으면 null.
 */
export async function workspaceSettle(root: string): Promise<string | null> {
  if (!isTauri()) return mockWorkspaceSettle(root);
  return invoke<string | null>("workspace_settle", { root });
}

/** base..head 의 통합 차이 (unified diff). 너무 길면 잘라서 truncated. */
export async function workspaceDiff(root: string, base: string, head: string): Promise<WorkspaceDiff> {
  if (!isTauri()) return mockWorkspaceDiff(root, base, head);
  return invoke<WorkspaceDiff>("workspace_diff", { root, base, head });
}

/**
 * base..head 의 변경을 원래 작업 폴더(source)에 적용한다. 충돌하면 지금 언어의 오류 글로 거절된다.
 * paths: 적용할 파일 (FileChange.path — 이름 바꾼 파일은 새 경로). 넘기지 않으면 그 인자를 보내지 않고 턴의 변경 전체를 적용한다.
 * 백엔드는 base..head 의 변경 목록에 없는 경로를 거절한다.
 */
export async function workspaceApply(
  source: string,
  root: string,
  base: string,
  head: string,
  paths?: string[],
): Promise<void> {
  if (!isTauri()) return;
  await invoke("workspace_apply", { source, root, base, head, ...(paths ? { paths } : {}) });
}

/**
 * workspaceApply 로 적용한 변경을 원래 작업 폴더에서 걷어낸다 (paths 의 뜻은 같다). 적용한 뒤 같은 곳이 바뀌었으면
 * 아무것도 바꾸지 않고 지금 언어의 오류 글로 거절된다.
 */
export async function workspaceUnapply(
  source: string,
  root: string,
  base: string,
  head: string,
  paths?: string[],
): Promise<void> {
  if (!isTauri()) return;
  await invoke("workspace_unapply", { source, root, base, head, ...(paths ? { paths } : {}) });
}

/** 같은 파일을 두 에이전트가 어떻게 남겼는지의 차이 (left 의 결과 → right 의 결과). */
export async function workspaceCompare(
  left: WorkspaceSide,
  right: WorkspaceSide,
  path: string,
): Promise<WorkspaceCompare> {
  if (!isTauri()) return mockWorkspaceCompare(left, right, path);
  return invoke<WorkspaceCompare>("workspace_compare", { left, right, path });
}

/** 그 대화의 에이전트 worktree 를 모두 지금 원래 폴더 상태로 되돌린다. 맞춘 개수와 옮기지 못한 큰 새 파일. */
export async function workspaceSync(source: string, chatId: string): Promise<WorkspaceSync> {
  if (!isTauri()) return mockWorkspaceSync(source, chatId);
  return invoke<WorkspaceSync>("workspace_sync", { source, chatId });
}

/** workspace_copies 한 번에 넘길 수 있는 대화 수 — src-tauri/src/workspace.rs 의 COPIES_LIMIT 와 같다. */
export const COPIES_PER_CALL = 1000;

/**
 * 넘긴 대화 가운데 에이전트 작업 폴더(worktree)가 디스크에 실제로 있는 것의 id 만 돌려준다 — 대화를 지우기 전에
 * "작업 폴더와 아직 적용하지 않은 변경도 함께 지워진다"고 알릴지 정할 때 쓴다. 물을 대화가 없으면 부르지 않는다.
 * 대화가 아주 많은 프로젝트는 한 번에 넘길 수 있는 수만큼 나눠 묻는다.
 */
export async function workspaceCopies(chatIds: string[]): Promise<string[]> {
  if (!chatIds.length) return [];
  if (!isTauri())
    return mockWorkspaceCopies(chatIds, (id) => demoChats.get(id) ?? demoStore()?.getItem(demoKey(id)) ?? null);
  const found: string[] = [];
  for (let i = 0; i < chatIds.length; i += COPIES_PER_CALL)
    found.push(...(await invoke<string[]>("workspace_copies", { chatIds: chatIds.slice(i, i + COPIES_PER_CALL) })));
  return found;
}

/** 지운 대화들의 worktree 를 지운다. 지운 개수. */
export async function workspaceRemove(chatIds: string[]): Promise<number> {
  if (!chatIds.length) return 0;
  if (!isTauri()) return mockWorkspaceRemove(chatIds);
  return invoke<number>("workspace_remove", { chatIds });
}

// ── 첨부 파일 ─────────────────────────────────────────────
// 파일은 백엔드가 앱의 첨부 폴더로 복사해 두고, 그 사본 경로를 CLI 에 알려 준다.

let attachRoot: Promise<string> | null = null;

/** 앱의 첨부 폴더 (한 번 물어 기억한다). addDir 플래그를 받는 CLI 에 넘겨 샌드박스 안에서도 읽게 한다. */
export function attachmentsDir(): Promise<string> {
  if (!isTauri()) return Promise.resolve(DEMO_ATTACHMENTS_DIR);
  attachRoot ??= invoke<string>("attachments_dir").catch((err) => {
    attachRoot = null; // 실패는 기억하지 않는다 — 다음에 다시 묻는다
    throw err;
  });
  return attachRoot;
}

/** 파일들을 첨부 폴더로 복사한다. 복사하지 못한 파일은 errors 에 (지금 언어의 글). */
export async function attachFiles(paths: string[]): Promise<{ files: Attachment[]; errors: string[] }> {
  if (!paths.length) return { files: [], errors: [] };
  if (!isTauri()) return mockAttachFiles(paths);
  return invoke<{ files: Attachment[]; errors: string[] }>("attach_files", { paths });
}

/** 붙여 넣은 이미지 바이트를 첨부 폴더에 파일로 저장한다. ext: 확장자 (점 없이, 예: png). */
export async function savePastedImage(bytes: Uint8Array, ext: string): Promise<Attachment> {
  if (!isTauri()) return mockSavePastedImage(bytes, ext);
  return invoke<Attachment>("save_pasted_image", bytes, { headers: { "x-ext": ext } });
}

/** 보내지 않고 뺀 첨부의 사본을 지운다 (백엔드는 첨부 폴더 안의 파일만 지운다). 지운 개수. */
export async function discardAttachments(paths: string[]): Promise<number> {
  if (!paths.length) return 0;
  if (!isTauri()) return mockDiscardAttachments(paths);
  return invoke<number>("discard_attachments", { paths });
}

/**
 * 어느 대화에서도 쓰지 않는 첨부 사본을 지운다 (앱을 켤 때 한 번). keep: 메모리에만 있는(아직 파일에 없는) 첨부 경로 —
 * 저장된 대화 파일이 쓰는 첨부는 백엔드가 파일을 읽어 남긴다. 지운 첨부 칸(slot) 수. 데모는 복사하지 않으니 0.
 */
export async function attachmentsSweep(keep: string[]): Promise<number> {
  if (!isTauri()) return 0;
  return invoke<number>("attachments_sweep", { keep });
}

/** 첨부할 파일 여러 개 선택. 취소하면 []. */
export async function pickFiles(): Promise<string[]> {
  if (!isTauri()) {
    const v = window.prompt(t("bridge.filesPrompt"), "");
    return v
      ? v
          .split(";")
          .map((x) => x.trim())
          .filter(Boolean)
      : [];
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ directory: false, multiple: true });
  return Array.isArray(picked) ? picked : typeof picked === "string" ? [picked] : [];
}

/** 파일 탐색기(Finder)에서 그 파일·폴더를 보여 준다. 데모에서는 아무것도 하지 않는다. */
export async function revealPath(path: string): Promise<void> {
  if (!isTauri()) return;
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(path);
}

// ── OS 알림 ───────────────────────────────────────────────
/** 알림 권한 — 처음 보낼 때 한 번만 묻고 결과를 기억한다 (거절하면 다시 묻지 않는다). */
let notifyAllowed: Promise<boolean> | null = null;

/**
 * OS 알림을 띄운다. 보냈으면 true. 권한이 없거나 거절했으면 조용히 false.
 * 데모(브라우저): 이미 허용된 경우에만 Web Notification 으로 띄우고, 권한을 묻지는 않는다.
 */
export async function osNotify(title: string, body: string): Promise<boolean> {
  if (!isTauri()) {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
    new Notification(title, { body });
    return true;
  }
  try {
    const mod = await import("@tauri-apps/plugin-notification");
    notifyAllowed ??= (async () =>
      (await mod.isPermissionGranted()) || (await mod.requestPermission()) === "granted")().catch(() => false);
    if (!(await notifyAllowed)) return false;
    mod.sendNotification({ title, body });
    return true;
  } catch {
    return false;
  }
}

/** 앱 버전 (설정·업데이트 안내에 표시). */
export async function appVersion(): Promise<string> {
  if (!isTauri()) return process.env.NEXT_PUBLIC_APP_VERSION ?? "dev";
  const { getVersion } = await import("@tauri-apps/api/app");
  return getVersion();
}
