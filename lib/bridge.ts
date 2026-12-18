/**
 * Tauri 백엔드 호출 래퍼. 브라우저(`npm run dev` 단독)에서는 데모 모드로 대체한다.
 */
import { Channel, invoke } from "@tauri-apps/api/core";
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
  if (!isTauri()) return window.prompt("작업 폴더 경로", current ?? "") || null;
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
    const v = window.prompt("폴더 경로 (여러 개는 ; 로 구분)", current ?? "");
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
  if (!isTauri()) return window.prompt("실행 파일 경로", current ?? "") || null;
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
