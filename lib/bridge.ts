/**
 * Tauri 백엔드 호출 래퍼. 브라우저(`npm run dev` 단독)에서는 데모 모드로 대체한다.
 */
import { Channel, invoke as rawInvoke, type InvokeArgs } from "@tauri-apps/api/core";
import { getLocale, t, type Locale } from "./i18n";
import {
  mockCancel,
  mockDeleteSecret,
  mockDetect,
  mockInstall,
  mockRun,
  mockSecretStatus,
  mockSetSecret,
} from "./mock";
import type { AgentStatus, ProcessRequest, RunEvent, SecretStatus } from "./tools";

/** 이 화면(페이지)이 띄운 실행의 표식 — 새로고침하면 바뀐다. 이전 화면이 남긴 실행을 가려 정리할 때 쓴다. */
const PAGE_TOKEN = `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/**
 * 백엔드에 알린 화면 언어. 언어가 바뀌면 다음 호출 전에 다시 알려, 백엔드 오류·알림도 같은 언어로 온다.
 * 알리기는 앞의 알리기가 끝난 뒤에 보낸다 — 한국어→영어→한국어로 빨리 바꿔도 백엔드에 닿는 순서가 뒤바뀌지 않게.
 * 알리지 못했으면 기록을 지워 다음 호출 때 다시 알린다.
 */
let localeSync: { lang: Locale; done: Promise<void> } | null = null;

function invoke<T>(cmd: string, args?: InvokeArgs): Promise<T> {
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
  return sync.done.then(() => rawInvoke<T>(cmd, args));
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
  // 브라우저 데모: 실제 경로를 알 수 없어 폴더 이름으로 가짜 경로를 만든다.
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
      .map((en) => (en.isDirectory ? `C:\\demo\\${en.name}` : `C:\\demo`));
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

/** 드롭한 경로 → 프로젝트 폴더 목록 (파일은 그 부모 폴더, 없는 경로는 제외). */
export async function resolveFolders(paths: string[]): Promise<string[]> {
  if (!isTauri()) return paths;
  const list = await invoke<{ path: string; kind: string; folder: string | null }[]>("classify_paths", { paths });
  return list.map((x) => x.folder).filter((x): x is string => !!x);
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
      conversations?: Record<string, { turns?: { prompt?: string; text?: string; label?: string }[] }>;
    };
    return Object.values(parsed.conversations ?? {})
      .flatMap((c) => c.turns ?? [])
      .flatMap((t) => [...(t.label ? [t.label] : []), t.prompt ?? "", t.text ?? ""])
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

/** 앱 버전 (설정·업데이트 안내에 표시). */
export async function appVersion(): Promise<string> {
  if (!isTauri()) return process.env.NEXT_PUBLIC_APP_VERSION ?? "dev";
  const { getVersion } = await import("@tauri-apps/api/app");
  return getVersion();
}
