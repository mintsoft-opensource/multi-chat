"use client";

import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  ChevronRight,
  FileDown,
  FolderPlus,
  LoaderCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Search,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { pickFolders, searchChats, type ChatHit } from "@/lib/bridge";
import { projectChats, type ChatMeta } from "@/lib/chats";
import { rich, tn, useT } from "@/lib/i18n";
import type { Project } from "@/lib/projects";
import { BODY_SEARCH_MIN, matchChats, mergeHits, splitMatch, type SearchResult } from "@/lib/search";
import { chatRunning, runningChatIds, summarizeProjects, useApp, type ProjectSummary } from "@/lib/store";
import { useNow } from "@/lib/useNow";
import { BROADCAST_INPUT_ID } from "./Composer";
import { fullTime, monogram, oneLine, relativeTime, shortPath } from "./projectFormat";
import { AppMark, Button, IconButton, fieldClass } from "./ui";
import { useWorktreeLoss } from "./useWorktreeLoss";
import { WorktreeLossNote } from "./WorktreeLossNote";

/** 이보다 좁은 창에서는 (사용자가 정해 두지 않았다면) 사이드바를 레일로 접어 답변 칸에 폭을 내준다. */
const NARROW = "(max-width: 1279px)";

/** 프로젝트마다 먼저 보여 주는 최근 대화 수. 더 있으면 "이전 대화 더 보기"로 편다. */
const RECENT = 8;

// 구독 함수가 렌더마다 새로 만들어지면 useSyncExternalStore 가 매번 다시 구독한다 — 모듈 수준에 한 번만 둔다.
let narrowQuery: MediaQueryList | null = null;
const narrow = () => (narrowQuery ??= window.matchMedia(NARROW));
const subscribeNarrow = (notify: () => void) => {
  narrow().addEventListener("change", notify);
  return () => narrow().removeEventListener("change", notify);
};
const isNarrow = () => narrow().matches;
const notNarrowOnServer = () => false;

function useNarrowWindow(): boolean {
  return useSyncExternalStore(subscribeNarrow, isNarrow, notNarrowOnServer);
}

/**
 * 접힘 상태. 사용자가 한 번도 정하지 않았으면(null) 창 폭을 따르고,
 * 버튼으로 접거나 펼치면 그 선택을 그대로 기억한다 (창 크기와 무관하게, 다시 켜도 유지).
 */
function useCollapsed(): [boolean, () => void] {
  const stored = useApp((s) => s.sidebarCollapsed);
  const auto = useNarrowWindow();
  const collapsed = stored ?? auto;
  const toggle = () => useApp.getState().setSidebarCollapsed(!collapsed);
  return [collapsed, toggle];
}

// 목록의 줄마다 붙는 키 — Tab 이 멈출 자리(roving)와 포커스 되돌리기에 쓴다.
const projectKey = (id: string) => `p:${id}`;
const chatKey = (id: string) => `c:${id}`;
/** 아직 질문하지 않은 새 대화 줄. */
const draftKey = (projectId: string) => `n:${projectId}`;
/** "이전 대화 더 보기 / 최근 것만 보기" 줄. */
const moreKey = (projectId: string) => `m:${projectId}`;
/** 검색 결과 줄. */
const searchKey = (chatId: string) => `s:${chatId}`;

/** 글자를 멈춘 뒤 이만큼 기다렸다가 대화 내용(파일)에서 찾는다 — 제목·마지막 질문은 기다리지 않고 곧바로 거른다. */
const SEARCH_DEBOUNCE_MS = 250;

/** 마크다운으로 내보내기 단축키 (대화 줄에 포커스가 있을 때). */
const isExportKey = (e: KeyboardEvent) =>
  (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "e" && !e.repeat;

/**
 * ↑↓ · Home · End 로 목록 안에서 옮겨 다닌다. 프로젝트 줄과 그 아래 대화 줄이 보이는 순서대로 한 줄로 이어진다.
 * 목록 전체가 Tab 한 번에 들어오고 나간다 (roving tabindex).
 * → 는 프로젝트의 대화 목록을 펴고(펴져 있으면 첫 대화로), ← 는 접는다(대화 줄에서는 그 프로젝트 줄로).
 */
function moveInList(e: KeyboardEvent<HTMLUListElement>, setOpen?: (projectId: string, open: boolean) => void) {
  if (!["ArrowDown", "ArrowUp", "Home", "End", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
  const from = e.target as HTMLElement;
  if (!from.matches("[data-row-key]")) return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-row-key]")];
  const i = items.indexOf(from);
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    const group = from.closest<HTMLElement>("[data-project-group]");
    const head = group?.querySelector<HTMLElement>("[data-project-item]");
    const id = head?.dataset.projectId;
    if (!setOpen || !group || !head || !id) return; // 접힌 레일에는 펼 것이 없다
    const state = head.dataset.expanded; // 없으면 펼 대화가 없는 프로젝트
    e.preventDefault();
    if (e.key === "ArrowLeft") {
      if (from !== head) head.focus();
      else if (state === "true") setOpen(id, false);
    } else if (from === head) {
      if (state === "false") setOpen(id, true);
      else if (state === "true" && items[i + 1] && group.contains(items[i + 1])) items[i + 1].focus();
    }
    return;
  }
  const to = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? i + 1 : i - 1;
  e.preventDefault();
  items[Math.max(0, Math.min(items.length - 1, to))]?.focus();
}

/** 응답 중 표시 — 답변 칸 끝에서 깜빡이는 커서와 같은 모양이되 무채색. */
const LiveCursor = ({ className }: { className?: string }) => (
  <span aria-hidden className={clsx("tip-live inline-block rounded-[1.5px] bg-fg", className)} />
);

/** 추가 폴더 수. 화면에는 "+2", 스크린리더에는 "추가 폴더 2개". */
const ExtraDirs = ({ count }: { count: number }) => (
  <span className="shrink-0 tabular-nums">
    <span aria-hidden>+{count}</span>
    <span className="sr-only">{tn("common.extraDirs", count)}</span>
  </span>
);

const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent);
/** macOS 키보드의 delete 는 Backspace 로 들어온다. */
const isDeleteKey = (e: KeyboardEvent) => (e.key === "Delete" || (e.key === "Backspace" && isMac)) && !e.repeat;

const focusRow = (key: string) =>
  requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"]`)?.focus());

/** 새 대화로 옮기면 가운데 전송창이 새로 그려진다 — 그 뒤에 포커스를 넣어 바로 쓸 수 있게 한다. */
const focusComposer = () =>
  requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(BROADCAST_INPUT_ID)?.focus()));

/**
 * "새 대화" 버튼의 면 — 가장 자주 누르는 동작이라 사이드바에서 혼자 한 단계 밝은 면에 올려 둔다.
 * (화면에서 유일한 흰 버튼은 전송이므로 흰색은 쓰지 않는다.)
 * 펼친 사이드바의 긴 버튼과 접힌 레일의 네모 버튼이 같은 면을 써서, 어느 모양에서도 같은 동작으로 읽힌다.
 */
const newChatClass =
  "items-center rounded-md bg-raised font-medium text-fg shadow-[inset_0_0_0_1px_var(--color-line-2)] transition-colors duration-[120ms] hover:bg-raised-2 disabled:cursor-not-allowed disabled:bg-transparent disabled:text-fg-4 disabled:hover:bg-transparent [&_svg]:size-4 [&_svg]:shrink-0";

const dangerToast = (text: string) =>
  useApp.setState((s) => ({ toasts: [...s.toasts, { id: crypto.randomUUID(), text, tone: "danger" as const }] }));

/** 프로젝트 하나와 그 아래에 보일 대화들. */
interface Group {
  project: Project;
  /** 저장된 대화 전부 (최근에 질문한 순). */
  all: ChatMeta[];
  /** 지금 보이는 대화 — 전부 펴지 않았으면 최근 몇 개와 열려 있는 대화. */
  shown: ChatMeta[];
  /** 아직 질문하지 않은 새 대화가 이 프로젝트에 열려 있는지. */
  draft: boolean;
  /** 펼 것이 있는지 (대화가 하나도 없고 새 대화도 아니면 접고 펼 것이 없다). */
  expandable: boolean;
  open: boolean;
  /** 최근 것만이 아니라 전부 펴 두었는지. */
  full: boolean;
  /** "이전 대화 더 보기 / 최근 것만 보기" 줄이 필요한지. */
  more: boolean;
}

/**
 * 프로젝트 사이드바 — "어느 프로젝트의 어느 대화에서"를 고르는 곳.
 * 프로젝트 = 폴더 묶음이고 그 아래에 대화가 여러 개 저장된다. 지금 프로젝트는 대화 목록을 펴 두고,
 * 다른 프로젝트는 이름 · 작업 폴더 · 마지막 질문 · 언제였는지만 적어 둔다 (왼쪽 꺾쇠로 펴 볼 수 있다).
 * 상단 바·전송창 받침과 같은 바탕(chassis)이라 답변 면을 위와 왼쪽에서 감싸는 틀로 읽힌다.
 * 지금 있는 자리는 바탕 밝기 한 줄로만 알린다 — 열린 대화 줄(목록을 접었으면 프로젝트 줄). 가장자리 색 띠·표식 없음.
 * 접으면 두 글자 표시만 남는 레일이 되고, 거기서도 프로젝트를 바꾸고 새 대화를 열 수 있다.
 * 응답 중에도 프로젝트와 대화를 옮길 수 있다 — 답은 질문한 대화에 계속 쌓이므로, 뒤에서 받고 있는 대화 줄과
 * 그 프로젝트 줄(레일에서는 두 글자 표시)에 "응답 중" 커서를 띄워 어디서 답이 오고 있는지 알린다.
 *
 * props 가 없으므로 memo 로 감싸 부모(App)가 답변 줄마다 다시 그려져도 따라 그리지 않는다.
 */
export const ProjectSidebar = memo(function ProjectSidebar() {
  // memo 라도 이 훅이 언어 변경을 구독해 목록 전체를 다시 그린다.
  const t = useT();
  const projects = useApp((s) => s.projects);
  const activeId = useApp((s) => s.activeProject);
  const chats = useApp((s) => s.chats);
  const activeChat = useApp((s) => s.activeChat);
  const chatLoading = useApp((s) => s.chatLoading);
  // 응답 중인 대화 — 열려 있는 것뿐 아니라 다른 대화로 옮겨 간 뒤에도 뒤에서 답을 받고 있는 것까지.
  // 답변이 한 줄 올 때마다 다시 그리지 않도록 id 목록을 문자열로 구독한다 (아래 요약도 같은 이유).
  const runningKey = useApp((s) => runningChatIds(s).join("\n"));
  const runningChats = useMemo(() => new Set(runningKey ? runningKey.split("\n") : []), [runningKey]);
  // 요약은 대화 목록(메타)과 응답 중인 대화가 바뀔 때만 다시 만든다 — 답변이 한 줄 올 때마다 계산하지 않는다.
  const summaries = useMemo<ProjectSummary[]>(
    () =>
      summarizeProjects(
        projects.map((p) => p.id),
        chats,
        runningChats,
      ).map((x) => ({ ...x, lastPrompt: x.lastPrompt ? oneLine(x.lastPrompt) : null })),
    [projects, chats, runningChats],
  );
  const now = useNow(
    summaries.some((s) => s.lastAt != null),
    30_000,
  );
  const [collapsed, toggle] = useCollapsed();
  // 이름을 고치는 줄 · 지울지 묻는 줄 (줄 키). 프로젝트와 대화를 통틀어 한 번에 한 줄만.
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [roving, setRoving] = useState<string | null>(null);
  /** 기본값과 다르게 펴거나 접어 둔 프로젝트. 기본값은 "지금 프로젝트만 편다". */
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  /** 최근 것만이 아니라 대화를 전부 펴 둔 프로젝트. */
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({});
  const aside = useRef<HTMLElement>(null);
  const toggled = useRef(false);

  // ── 대화 검색: 제목·마지막 질문은 글자를 칠 때마다 곧바로, 주고받은 내용은 잠깐 멈췄을 때 파일에서 찾는다.
  const [query, setQuery] = useState("");
  /** 내용 검색 결과와, 그것이 어느 검색어의 결과인지 (늦게 온 예전 결과를 섞지 않으려고 같이 둔다). */
  const [found, setFound] = useState<{ q: string; hits: ChatHit[]; failed: boolean } | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  /** 접힌 레일에서 검색을 눌렀다 — 펼쳐진 뒤 검색 칸에 포커스를 넣는다. */
  const wantSearch = useRef(false);
  const q = query.trim();
  const searching = q !== "";
  const deep = q.length >= BODY_SEARCH_MIN;
  useEffect(() => {
    if (!deep) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      searchChats(q).then(
        (hits) => !stale && setFound({ q, hits, failed: false }),
        () => !stale && setFound({ q, hits: [], failed: true }),
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [q, deep]);
  const body = deep && found?.q === q ? found : null;
  const results = useMemo(
    () => (searching ? mergeHits(matchChats(chats, q), body?.hits ?? [], chats) : []),
    [searching, chats, q, body],
  );

  const groups = useMemo<Group[]>(
    () =>
      projects.map((p) => {
        const all = projectChats(chats, p.id);
        const active = p.id === activeId;
        const draft = active && activeChat === null;
        const expandable = draft || all.length > 0;
        const full = !!unfolded[p.id];
        // 열려 있는 대화와 응답 중인 대화는 오래된 것이어도 숨기지 않는다.
        const shown = full ? all : all.filter((c, i) => i < RECENT || c.id === activeChat || runningChats.has(c.id));
        const more = all.length > RECENT && (full || shown.length < all.length);
        return { project: p, all, shown, draft, expandable, full, more, open: expandable && (opened[p.id] ?? active) };
      }),
    [projects, chats, activeId, activeChat, runningChats, opened, unfolded],
  );

  // 지금 화면에 있는 줄 (보이는 순서). 접힌 레일에는 프로젝트 줄만 있다.
  const rowKeys = useMemo(
    () =>
      groups.flatMap((g) => {
        const id = g.project.id;
        if (collapsed || !g.open) return [projectKey(id)];
        return [
          projectKey(id),
          ...(g.draft ? [draftKey(id)] : []),
          ...g.shown.map((c) => chatKey(c.id)),
          ...(g.more ? [moreKey(id)] : []),
        ];
      }),
    [groups, collapsed],
  );
  // 목록에서 Tab 이 멈추는 자리는 하나: 마지막으로 포커스했던 줄, 없으면 지금 프로젝트.
  const activeKey = activeId != null && projects.some((p) => p.id === activeId) ? projectKey(activeId) : null;
  const tabTarget = roving != null && rowKeys.includes(roving) ? roving : (activeKey ?? rowKeys[0] ?? null);
  // 검색 결과 목록도 Tab 한 번에 들어오고 나간다 — 멈추는 자리는 마지막으로 포커스했던 결과, 없으면 첫 결과.
  const searchTab = results.find((r) => searchKey(r.chat.id) === roving)?.chat.id ?? results[0]?.chat.id ?? null;

  // 접거나 펼치면 고치던 이름·제거 확인은 버린다 — 다시 펼칠 때 남은 확인 버튼이 포커스를 가져가지 않게.
  useEffect(() => {
    setRenaming(null);
    setConfirming(null);
    if (collapsed) setQuery(""); // 레일에는 결과를 보여 줄 자리가 없다
  }, [collapsed]);

  // 접기/펼치기 버튼은 두 모양이 서로 다른 자리에 있다 — 눌러서 바꿨으면 새 버튼으로 포커스를 옮긴다.
  useLayoutEffect(() => {
    if (wantSearch.current && !collapsed) {
      wantSearch.current = false;
      toggled.current = false;
      searchInput.current?.focus();
      return;
    }
    if (!toggled.current) return;
    toggled.current = false;
    aside.current?.querySelector<HTMLElement>("[data-sidebar-toggle]")?.focus();
  }, [collapsed]);

  // 다른 프로젝트로 옮겨 오면 예전에 접어 둔 것은 잊고 그 프로젝트의 대화 목록을 펴 둔다.
  useEffect(() => {
    if (!activeId) return;
    setOpened((o) => {
      if (!(activeId in o)) return o;
      const { [activeId]: _forgotten, ...rest } = o;
      return rest;
    });
  }, [activeId]);

  // 줄이 많을 때 열린 대화(없으면 지금 프로젝트)가 목록 밖에 있으면 보이는 곳까지 내린다.
  useEffect(() => {
    const root = aside.current;
    (
      root?.querySelector('[data-chat-item][aria-current="true"]') ??
      root?.querySelector('[data-project-item][aria-current="true"]')
    )?.scrollIntoView({ block: "nearest" });
  }, [activeId, activeChat, collapsed]);

  /** 검색 칸으로 간다. 접혀 있으면 먼저 펼친다. */
  const focusSearch = () => {
    if (collapsed) {
      wantSearch.current = true;
      useApp.getState().setSidebarCollapsed(false);
      return;
    }
    searchInput.current?.focus();
    searchInput.current?.select();
  };
  const focusSearchNow = useRef(focusSearch);
  focusSearchNow.current = focusSearch;
  // Ctrl+K (macOS ⌘K) — 어디서든 대화 검색으로. 대화상자가 열려 있으면 그쪽이 키를 받는다.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k") return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      focusSearchNow.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  /** 검색을 끝내고 원래 목록으로 돌아간다 (포커스는 검색 칸에). */
  const clearSearch = () => {
    setQuery("");
    searchInput.current?.focus();
  };

  const active = projects.find((p) => p.id === activeId);
  const newProject = async () => {
    const dirs = await pickFolders(active?.dirs[0] ?? null);
    if (dirs.length) useApp.getState().openFolders(dirs, "open");
  };
  // 프로젝트·대화는 응답 중에도 옮길 수 있다 — 받던 답은 그 대화에 계속 쌓이고, 돌아가면 이어서 보인다.
  const select = (id: string) => useApp.getState().switchProject(id);
  const startChat = () => {
    useApp.getState().newChat(); // 이미 새 대화면 그대로 둔다
    if (useApp.getState().activeChat !== null) return;
    // 목록을 접어 두었으면 펴서 새 대화 줄이 보이게 한다.
    if (activeId) setOpen(activeId, true);
    focusComposer();
  };
  const onToggle = () => {
    toggled.current = true;
    toggle();
  };
  const trackFocus = (e: FocusEvent<HTMLUListElement>) => {
    const key = (e.target as HTMLElement).dataset.rowKey;
    if (key) setRoving(key);
  };
  const setMode = (key: string, m: RowMode) => {
    setRenaming(m === "rename" ? key : null);
    setConfirming(m === "confirm" ? key : null);
  };
  const modeOf = (key: string): RowMode => (renaming === key ? "rename" : confirming === key ? "confirm" : "view");
  const setOpen = (id: string, open: boolean) => {
    // 기본값(지금 프로젝트만 폄)과 같아지면 적어 둔 것을 지운다 — 그래야 프로젝트를 옮길 때 목록도 따라 접히고 펴진다.
    setOpened((o) => {
      const { [id]: _was, ...rest } = o;
      return open === (id === activeId) ? rest : { ...rest, [id]: open };
    });
    // 접히는 목록 안에서 고치던 이름·지우기 확인은 버린다 — 다시 폈을 때 되살아나지 않게.
    setRenaming(null);
    setConfirming(null);
  };
  const newProjectTitle = t("sidebar.newProjectTitle");
  const newChatBlocked = !active;
  const newChatTitle = active ? t("sidebar.newChatIn", { name: active.name }) : t("sidebar.newChatBlocked");
  const anyRunning = runningChats.size > 0;

  if (collapsed) {
    return (
      <aside
        ref={aside}
        aria-label={t("sidebar.aria")}
        className="flex w-[52px] shrink-0 flex-col items-center border-r border-line bg-chassis"
      >
        <div className="flex h-11 w-full shrink-0 items-center justify-center border-b border-line">
          <AppMark />
          <h1 className="sr-only">Multi Chat</h1>
        </div>
        <div className="flex shrink-0 flex-col items-center gap-1 pt-2">
          <IconButton label={t("sidebar.expand")} data-sidebar-toggle aria-expanded={false} onClick={onToggle}>
            <PanelLeftOpen />
          </IconButton>
          <button
            type="button"
            aria-label={newChatBlocked ? newChatTitle : t("common.newChat")}
            title={newChatBlocked ? newChatTitle : t("common.newChat")}
            disabled={newChatBlocked}
            onClick={startChat}
            className={clsx(newChatClass, "inline-flex size-7 shrink-0 justify-center")}
          >
            <SquarePen />
          </button>
          <IconButton label={t("sidebar.newProjectRail")} onClick={() => void newProject()}>
            <FolderPlus />
          </IconButton>
          <IconButton
            label={t("sidebar.searchShortcut", { key: isMac ? "⌘K" : "Ctrl+K" })}
            aria-keyshortcuts="Control+K Meta+K"
            onClick={focusSearch}
          >
            <Search />
          </IconButton>
          {projects.length > 0 && <span aria-hidden className="my-1.5 h-px w-5 bg-line" />}
        </div>
        <nav aria-label={t("sidebar.projectList")} className="min-h-0 w-full flex-1 overflow-y-auto pb-2">
          <ul onKeyDown={moveInList} onFocus={trackFocus} className="flex flex-col items-center gap-1">
            {projects.map((p, i) => {
              const isActive = p.id === activeId;
              // 이 프로젝트의 어느 대화든 답을 받고 있으면 (다른 프로젝트로 옮겨 와 있어도) 표시한다.
              const running = summaries[i]?.running;
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    data-project-item
                    data-project-id={p.id}
                    data-row-key={projectKey(p.id)}
                    tabIndex={projectKey(p.id) === tabTarget ? 0 : -1}
                    aria-current={isActive ? "true" : undefined}
                    aria-label={running ? t("sidebar.railAriaRunning", { name: p.name }) : p.name}
                    title={`${running ? t("sidebar.railTitleRunning", { name: p.name }) : p.name}\n${p.dirs.join("\n")}`}
                    onClick={() => select(p.id)}
                    className={clsx(
                      "relative flex size-9 items-center justify-center rounded-md text-[12.5px] -outline-offset-2 transition-colors duration-[120ms]",
                      isActive
                        ? "bg-raised-2 font-semibold text-fg"
                        : "font-medium text-fg-3 hover:bg-raised hover:text-fg",
                    )}
                  >
                    {monogram(p.name)}
                    {running && <LiveCursor className="absolute right-1 bottom-1 size-1.5" />}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      </aside>
    );
  }

  return (
    <aside
      ref={aside}
      aria-label={t("sidebar.aria")}
      className="flex w-[280px] shrink-0 flex-col border-r border-line bg-chassis"
    >
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-line pr-2 pl-3.5">
        <AppMark />
        <h1 className="min-w-0 flex-1 truncate text-[13.5px] font-semibold tracking-[-0.01em] text-fg">Multi Chat</h1>
        <IconButton label={t("sidebar.collapse")} data-sidebar-toggle aria-expanded onClick={onToggle}>
          <PanelLeftClose />
        </IconButton>
      </div>

      <div className="shrink-0 px-2 pt-2">
        <button
          type="button"
          disabled={newChatBlocked}
          title={newChatTitle}
          onClick={startChat}
          className={clsx(newChatClass, "flex h-8 w-full gap-2 px-2.5 text-[13px]")}
        >
          <SquarePen />
          {t("common.newChat")}
        </button>
        <div role="search" className="relative mt-1.5">
          <Search aria-hidden className="pointer-events-none absolute top-2 left-2.5 size-4 text-fg-3" />
          <input
            ref={searchInput}
            type="text"
            value={query}
            spellCheck={false}
            autoComplete="off"
            placeholder={t("sidebar.search")}
            aria-label={t("sidebar.searchAria")}
            aria-keyshortcuts="Control+K Meta+K"
            title={t("sidebar.searchTitle", { key: isMac ? "⌘K" : "Ctrl+K" })}
            onChange={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              // 한글 조합 중의 Enter·화살표는 글자를 확정하는 키다 — 검색 동작으로 받지 않는다.
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              } else if (e.key === "ArrowDown" && results.length) {
                e.preventDefault();
                focusRow(searchKey(searchTab ?? results[0].chat.id));
              } else if (e.key === "Enter" && results.length) {
                e.preventDefault();
                useApp.getState().openChat(results[0].chat.id);
              }
            }}
            className={clsx(fieldClass, "pr-8 pl-8")}
          />
          {query && (
            <button
              type="button"
              aria-label={t("sidebar.clearSearch")}
              title={t("sidebar.clearSearchEsc")}
              onClick={clearSearch}
              className="absolute top-1 right-1 inline-flex size-6 items-center justify-center rounded text-fg-3 hover:bg-raised hover:text-fg"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {searching ? (
        <SearchResults
          query={q}
          results={results}
          pending={deep && !body}
          failed={!!body?.failed}
          deep={deep}
          projects={projects}
          activeChat={activeChat}
          runningChats={runningChats}
          now={now}
          tabTarget={searchTab}
          onFocus={trackFocus}
          onLeaveUp={() => searchInput.current?.focus()}
          onExit={clearSearch}
        />
      ) : (
        <>
          <div className="flex shrink-0 items-center gap-2 pt-3.5 pr-2 pb-1 pl-3.5">
            <h2 className="min-w-0 flex-1 text-xs font-medium text-fg-3">
              {rich("sidebar.projects", { n: <span className="tabular-nums">{projects.length}</span> })}
            </h2>
            <button
              type="button"
              title={newProjectTitle}
              onClick={() => void newProject()}
              className="flex h-6 shrink-0 items-center gap-1.5 rounded px-1.5 text-xs text-fg-3 transition-colors duration-[120ms] hover:bg-raised hover:text-fg"
            >
              <FolderPlus className="size-3.5 shrink-0" />
              {t("sidebar.newProject")}
            </button>
          </div>
          <nav aria-label={t("sidebar.listAria")} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {projects.length === 0 ? (
              <div className="px-1.5 py-1">
                <p className="text-[13px] leading-5 break-keep text-fg-3">{t("sidebar.empty")}</p>
                <Button size="sm" className="mt-2.5" onClick={() => void newProject()}>
                  <FolderPlus className="size-3.5" />
                  {t("common.openFolder")}
                </Button>
              </div>
            ) : (
              <ul onKeyDown={(e) => moveInList(e, setOpen)} onFocus={trackFocus} className="flex flex-col gap-0.5">
                {groups.map((g, i) => (
                  <ProjectGroup
                    key={g.project.id}
                    group={g}
                    summary={summaries[i]}
                    now={now}
                    active={g.project.id === activeId}
                    activeChat={activeChat}
                    chatLoading={chatLoading}
                    runningChats={runningChats}
                    removable={projects.length > 1}
                    neighbor={(projects[i + 1] ?? projects[i - 1])?.id ?? null}
                    tabTarget={tabTarget}
                    modeOf={modeOf}
                    onMode={setMode}
                    onSelect={() => select(g.project.id)}
                    onOpen={(open) => setOpen(g.project.id, open)}
                    onFull={(full) => setUnfolded((u) => ({ ...u, [g.project.id]: full }))}
                  />
                ))}
              </ul>
            )}
          </nav>
        </>
      )}

      {/* 두 문구를 한 칸에 겹쳐 두고 안 쓰는 쪽만 숨긴다 — 응답이 시작되고 끝날 때 높이가 늘 같다. */}
      <div className="grid shrink-0 border-t border-line px-3.5 py-3 text-xs leading-[18px] break-keep text-fg-3">
        <p className={clsx("[grid-area:1/1]", !anyRunning && "invisible")} aria-hidden={!anyRunning}>
          {t("sidebar.footRunning")}
        </p>
        <p className={clsx("[grid-area:1/1]", anyRunning && "invisible")} aria-hidden={anyRunning}>
          {t("sidebar.footDrop")}
        </p>
      </div>
    </aside>
  );
});

/** 검색어와 맞은 곳을 한 단계 밝게 칠한다 (무채색 — 색은 에이전트의 것이다). */
function Marked({ text, query }: { text: string; query: string }) {
  const m = splitMatch(text, query);
  if (!m) return <>{text}</>;
  return (
    <>
      {m.before}
      <mark className="rounded-[2px] bg-fg/20 text-fg">{m.match}</mark>
      {m.after}
    </>
  );
}

/**
 * 검색 결과 — 프로젝트를 가리지 않고 한 줄로 늘어놓는다. 줄마다 대화 이름, 어느 프로젝트인지, 맞은 곳 앞뒤 한 토막.
 * 누르면 그 대화가 열린다 (다른 프로젝트의 대화면 그 프로젝트로 옮겨 간다). 검색어는 지우기 전까지 남아 다른 결과도 이어서 볼 수 있다.
 * ↑↓ 로 옮기고, 첫 줄에서 ↑ 는 검색 칸으로, Esc 는 검색을 끝낸다.
 */
function SearchResults({
  query,
  results,
  pending,
  failed,
  deep,
  projects,
  activeChat,
  runningChats,
  now,
  tabTarget,
  onFocus,
  onLeaveUp,
  onExit,
}: {
  query: string;
  results: SearchResult[];
  /** 대화 내용에서 아직 찾는 중인지. */
  pending: boolean;
  /** 대화 내용 검색이 실패했는지 (제목·마지막 질문 결과만 있다). */
  failed: boolean;
  /** 내용까지 찾을 만큼 검색어가 긴지. */
  deep: boolean;
  projects: Project[];
  activeChat: string | null;
  runningChats: Set<string>;
  now: number;
  tabTarget: string | null;
  onFocus: (e: FocusEvent<HTMLUListElement>) => void;
  onLeaveUp: () => void;
  onExit: () => void;
}) {
  const t = useT();
  const names = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const note = "px-1.5 text-xs leading-[18px] break-keep text-fg-3";
  return (
    <>
      <div className="flex h-6 shrink-0 items-center gap-2 pr-3.5 pl-3.5 mt-3.5 mb-1">
        <h2 aria-live="polite" className="min-w-0 flex-1 text-xs font-medium text-fg-3">
          {rich("sidebar.results", { n: <span className="tabular-nums">{results.length}</span> })}
        </h2>
        {pending && (
          <span className="flex shrink-0 items-center gap-1.5 text-xs text-fg-3">
            <LoaderCircle aria-hidden className="size-3 animate-spin" />
            {t("sidebar.searchingBody")}
          </span>
        )}
      </div>
      <nav aria-label={t("sidebar.resultsAria")} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {results.length === 0 ? (
          <p className="px-1.5 py-1 text-[13px] leading-5 break-keep text-fg-3">
            {pending ? t("sidebar.searchingLong") : t("sidebar.noMatch", { query })}
          </p>
        ) : (
          <ul
            onFocus={onFocus}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onExit();
              } else if (e.key === "ArrowUp" && e.target === e.currentTarget.querySelector("[data-row-key]")) {
                e.preventDefault();
                onLeaveUp();
              } else moveInList(e);
            }}
            className="flex flex-col gap-0.5"
          >
            {results.map((r) => {
              const c = r.chat;
              const current = c.id === activeChat;
              const running = runningChats.has(c.id);
              const title = oneLine(c.title) || t("export.untitled");
              const project = names.get(c.projectId) ?? "";
              return (
                <li
                  key={c.id}
                  className={clsx(
                    "rounded-md transition-colors duration-[120ms]",
                    current ? "bg-raised" : "hover:bg-screen",
                  )}
                >
                  <button
                    type="button"
                    data-row-key={searchKey(c.id)}
                    tabIndex={c.id === tabTarget ? 0 : -1}
                    aria-current={current ? "true" : undefined}
                    title={t("sidebar.resultTitle", { title, project, time: fullTime(c.updatedAt) })}
                    onClick={() => useApp.getState().openChat(c.id)}
                    className="group block w-full scroll-mt-2 rounded-md py-1.5 pr-2.5 pl-3 text-left -outline-offset-2"
                  >
                    <span className="flex items-baseline gap-2">
                      <span
                        className={clsx(
                          "min-w-0 flex-1 truncate text-[13px]",
                          current ? "font-medium text-fg" : "text-fg-2 group-hover:text-fg",
                        )}
                      >
                        <Marked text={title} query={query} />
                      </span>
                      <span className="shrink-0 text-xs text-fg-3 tabular-nums">
                        {running ? (
                          <span className="inline-flex items-center gap-1.5 text-fg-2">
                            {t("status.running")}
                            <LiveCursor className="h-3 w-1.5" />
                          </span>
                        ) : (
                          <time dateTime={new Date(c.updatedAt).toISOString()}>{relativeTime(c.updatedAt, now)}</time>
                        )}
                      </span>
                    </span>
                    <span className="mt-0.5 line-clamp-2 text-xs leading-[18px] [overflow-wrap:anywhere] text-fg-3">
                      <span className="font-medium text-fg-2">{project}</span>
                      {r.snippet && (
                        <>
                          <span aria-hidden> · </span>
                          <Marked text={r.snippet} query={query} />
                        </>
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {failed && <p className={clsx(note, "pt-2")}>{t("sidebar.bodyFailed")}</p>}
        {!deep && <p className={clsx(note, "pt-2")}>{t("sidebar.minChars")}</p>}
      </nav>
    </>
  );
}

type RowMode = "view" | "rename" | "confirm";

/** 프로젝트 한 줄과, 펴져 있으면 그 아래의 대화 목록. */
function ProjectGroup({
  group: g,
  summary,
  now,
  active,
  activeChat,
  chatLoading,
  runningChats,
  removable,
  neighbor,
  tabTarget,
  modeOf,
  onMode,
  onSelect,
  onOpen,
  onFull,
}: {
  group: Group;
  summary: ProjectSummary | undefined;
  now: number;
  active: boolean;
  activeChat: string | null;
  chatLoading: boolean;
  /** 응답 중인 대화의 id (열려 있지 않은 것 포함). */
  runningChats: Set<string>;
  removable: boolean;
  /** 이 프로젝트를 지운 뒤 포커스를 받을 이웃 프로젝트. */
  neighbor: string | null;
  tabTarget: string | null;
  modeOf: (key: string) => RowMode;
  onMode: (key: string, m: RowMode) => void;
  onSelect: () => void;
  onOpen: (open: boolean) => void;
  onFull: (full: boolean) => void;
}) {
  const t = useT();
  const p = g.project;
  const listId = useId();
  const hidden = g.all.length - g.shown.length;
  const firstHidden = g.all.find((c) => !g.shown.includes(c));
  return (
    <li data-project-group>
      <ProjectRow
        project={p}
        summary={summary}
        now={now}
        active={active}
        open={g.open}
        expandable={g.expandable}
        listId={listId}
        tabbable={projectKey(p.id) === tabTarget}
        removable={removable}
        neighbor={neighbor}
        mode={modeOf(projectKey(p.id))}
        onSelect={onSelect}
        onOpen={onOpen}
        onMode={(m) => onMode(projectKey(p.id), m)}
      />
      {g.open && (
        <ul
          id={listId}
          aria-label={t("sidebar.groupAria", { name: p.name })}
          className="flex flex-col gap-px pt-px pb-2"
        >
          {g.draft && <DraftRow projectId={p.id} tabbable={draftKey(p.id) === tabTarget} />}
          {g.shown.map((c, i) => {
            const current = c.id === activeChat;
            const next = g.shown[i + 1] ?? g.shown[i - 1];
            return (
              <ChatRow
                key={c.id}
                chat={c}
                now={now}
                current={current}
                loading={current && chatLoading}
                running={runningChats.has(c.id)}
                tabbable={chatKey(c.id) === tabTarget}
                // 지운 뒤 포커스: 아래(없으면 위) 대화. 하나뿐이었으면 새 대화 줄(열려 있던 대화를 지운 경우)이나 프로젝트 줄.
                neighbor={next ? chatKey(next.id) : current || g.draft ? draftKey(p.id) : projectKey(p.id)}
                mode={modeOf(chatKey(c.id))}
                onMode={(m) => onMode(chatKey(c.id), m)}
              />
            );
          })}
          {g.more && (
            <li>
              <button
                type="button"
                data-row-key={moreKey(p.id)}
                tabIndex={moreKey(p.id) === tabTarget ? 0 : -1}
                aria-expanded={g.full}
                onClick={() => {
                  onFull(!g.full);
                  // 편 뒤에는 새로 드러난 첫 대화로, 접은 뒤에는 이 줄로 — 포커스가 멀리 밀려나지 않게.
                  focusRow(!g.full && firstHidden ? chatKey(firstHidden.id) : moreKey(p.id));
                }}
                className="flex h-7 w-full scroll-mt-16 items-center rounded-md pr-2.5 pl-9 text-left text-xs text-fg-3 -outline-offset-2 transition-colors duration-[120ms] hover:bg-screen hover:text-fg"
              >
                {g.full ? t("sidebar.recentOnly", { n: RECENT }) : tn("sidebar.showOlder", hidden)}
              </button>
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

function ProjectRow({
  project: p,
  summary,
  now,
  active,
  open,
  expandable,
  listId,
  tabbable,
  removable,
  neighbor,
  mode,
  onSelect,
  onOpen,
  onMode,
}: {
  project: Project;
  summary: ProjectSummary | undefined;
  now: number;
  active: boolean;
  /** 대화 목록이 펴져 있는지. */
  open: boolean;
  expandable: boolean;
  listId: string;
  tabbable: boolean;
  removable: boolean;
  /** 이 줄을 지운 뒤 포커스를 받을 이웃 줄. */
  neighbor: string | null;
  mode: RowMode;
  onSelect: () => void;
  onOpen: (open: boolean) => void;
  onMode: (m: RowMode) => void;
}) {
  const t = useT();
  const { renameProject, removeProject } = useApp.getState();
  const cancelled = useRef(false);
  /** 이름 입력에 지금 적힌 값 — 줄이 갑자기 사라질 때(창이 좁아져 접힘 등) 저장하려고 들고 있는다. */
  const typed = useRef<string | null>(null);
  const modeNow = useRef(mode);
  modeNow.current = mode;
  useEffect(
    () => () => {
      // 이름을 고치는 중에 줄이 사라지면, 다른 곳을 눌러 빠져나간 것처럼 적은 이름을 저장한다 (Esc 만 취소).
      if (modeNow.current === "rename" && !cancelled.current && typed.current != null)
        useApp.getState().renameProject(p.id, typed.current);
    },
    [p.id],
  );
  const ids = useId();
  /** 이름 바꾸기·제거 확인을 키보드로 끝냈을 때, 사라진 입력 대신 이 줄의 항목으로 포커스를 돌려준다. */
  const backToRow = () => {
    onMode("view");
    focusRow(projectKey(p.id));
  };
  const extra = p.dirs.length - 1;
  const count = summary?.chats ?? 0;
  // 함께 지워질 대화 가운데 에이전트 작업 폴더를 쓴 것이 있으면 확인에 한 줄을 덧붙인다 (확인이 열려 있을 때만 본다).
  const worktreeLoss = useWorktreeLoss({ projectId: p.id }, mode === "confirm");
  // 이 프로젝트의 어느 대화든 답을 받는 중인지 — 다른 프로젝트로 옮겨 가 있어도 뒤에서 계속 받는다.
  const running = !!summary?.running;
  // 지금 있는 자리를 알리는 밝은 면은 한 줄뿐: 대화 목록이 펴져 있으면 열린 대화 줄이 받고, 접혀 있으면 이 줄이 받는다.
  const surface = active && !open ? "bg-raised" : "hover:bg-screen";
  // 답을 받는 대화가 있는 프로젝트는 제거할 수 없다 (스토어가 거절한다).
  const removeBlocked = !removable || running;
  const removeLabel = !removable ? t("pmenu.onlyOne") : running ? t("sidebar.busyProject") : t("pmenu.removeTitle");
  // 대화 목록을 길게 내려도 어느 프로젝트인지 보이도록 프로젝트 줄은 목록 위쪽에 붙어 있는다.
  const stuck = "sticky top-0 z-[1] bg-chassis";

  if (mode === "rename") {
    return (
      <div className={stuck}>
        <form
          className={clsx("rounded-md pt-1.5 pr-1.5 pb-2 pl-[18px]", surface)}
          onSubmit={(e) => {
            e.preventDefault();
            renameProject(p.id, String(new FormData(e.currentTarget).get("name") ?? ""));
            cancelled.current = true; // 이미 저장했다 — 뒤따르는 blur 가 다시 저장하지 않게
            backToRow();
          }}
        >
          <input
            name="name"
            autoFocus
            defaultValue={p.name}
            aria-label={t("common.projectName")}
            title={t("common.renameHint")}
            className={fieldClass}
            onFocus={(e) => {
              cancelled.current = false;
              typed.current = e.currentTarget.value;
              e.currentTarget.select();
            }}
            onChange={(e) => (typed.current = e.currentTarget.value)}
            // 다른 곳을 눌러 빠져나가면 적은 이름을 그대로 저장한다 (Esc 만 취소).
            onBlur={(e) => {
              if (cancelled.current) return;
              cancelled.current = true; // 저장했다 — 줄이 사라질 때 다시 저장하지 않게
              renameProject(p.id, e.currentTarget.value);
              onMode("view");
            }}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              e.stopPropagation();
              cancelled.current = true;
              backToRow();
            }}
          />
          <span className="mt-1.5 block truncate pl-2.5 font-mono text-xs text-fg-3">{shortPath(p.dirs[0], 26)}</span>
        </form>
      </div>
    );
  }

  if (mode === "confirm") {
    return (
      <div className={stuck}>
        <div
          role="group"
          aria-labelledby={`${ids}-name`}
          aria-describedby={`${ids}-desc`}
          className={clsx("rounded-md py-2 pr-2.5 pl-7", surface)}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            backToRow();
          }}
          // 포커스가 확인 밖으로 나가면 확인을 접는다 — 남아 있다가 나중에 Enter 로 눌리는 일이 없게.
          onBlur={(e) => {
            const next = e.relatedTarget as Node | null;
            if (next && !e.currentTarget.contains(next)) onMode("view");
          }}
        >
          <p id={`${ids}-name`} className="truncate text-[13px] font-semibold text-fg">
            {p.name}
          </p>
          <p id={`${ids}-desc`} className="mt-0.5 text-xs leading-[18px] break-keep text-fg-3">
            {t("sidebar.removeNote")}
            {count > 0 && tn("common.chatsDeleted", count)}
            <WorktreeLossNote loss={worktreeLoss} className="text-fg-2" />
          </p>
          <div className="mt-2 flex gap-1.5">
            <Button
              size="sm"
              variant="danger"
              autoFocus
              onClick={() =>
                worktreeLoss.confirm(() => {
                  removeProject(p.id);
                  // 그 사이 응답이 시작돼 스토어가 거절했으면 줄이 남아 있다 — 그 줄로 돌아간다.
                  const gone = !useApp.getState().projects.some((x) => x.id === p.id);
                  if (!gone) return backToRow();
                  onMode("view");
                  if (neighbor) focusRow(projectKey(neighbor));
                })
              }
            >
              {t("common.removeFromList")}
            </Button>
            <Button size="sm" variant="ghost" onClick={backToRow}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={stuck}>
      <div className={clsx("group relative rounded-md transition-colors duration-[120ms]", surface)}>
        <button
          type="button"
          data-project-item
          data-project-id={p.id}
          data-row-key={projectKey(p.id)}
          tabIndex={tabbable ? 0 : -1}
          // 지금 자리는 한 곳만: 목록이 펴져 있으면 열린 대화(새 대화) 줄, 접혀 있으면 이 줄.
          aria-current={active && !open ? "true" : undefined}
          // Enter 가 목록을 펴고 접는 줄(지금 프로젝트)에만 aria-expanded. 다른 프로젝트는 Enter 로 옮겨 간다.
          aria-expanded={active && expandable ? open : undefined}
          aria-description={!active && expandable ? t("sidebar.rowDesc") : undefined}
          data-expanded={expandable ? String(open) : undefined}
          aria-controls={open ? listId : undefined}
          aria-keyshortcuts={removeBlocked ? "F2" : "F2 Delete"}
          title={`${p.name}\n${p.dirs.join("\n")}`}
          // 다른 프로젝트는 그리로 옮겨 가고(옮기면 목록이 펴진다), 지금 프로젝트는 대화 목록을 접거나 편다.
          onClick={active && expandable ? () => onOpen(!open) : onSelect}
          // 줄 동작은 Tab 자리를 차지하지 않고 단축키로: F2 = 이름 바꾸기, Delete = 목록에서 제거.
          onKeyDown={(e) => {
            if (e.key === "F2") {
              e.preventDefault();
              onMode("rename");
            } else if (isDeleteKey(e)) {
              e.preventDefault();
              if (!removeBlocked) onMode("confirm");
              else dangerToast(removeLabel);
            }
          }}
          className="block w-full rounded-md py-2 pr-2.5 pl-7 text-left -outline-offset-2"
        >
          <span className="flex items-baseline gap-2">
            <span
              className={clsx(
                "min-w-0 flex-1 truncate text-[13px]",
                active ? "font-semibold text-fg" : "font-medium text-fg-2 group-hover:text-fg",
              )}
            >
              {p.name}
            </span>
            {/* 줄에 포인터를 올리면(또는 키보드로 들어오면) 이 자리에 이름 바꾸기·제거 버튼이 나온다 */}
            <span className="min-w-11 shrink-0 text-right text-xs text-fg-3 tabular-nums group-hover:invisible group-has-[:focus-visible]:invisible">
              {/* 목록이 펴져 있으면 시각과 응답 중 표시는 대화 줄이 맡는다 — 같은 말을 두 번 적지 않는다. */}
              {open ? null : running ? (
                <span className="inline-flex items-center gap-1.5 text-fg-2">
                  {t("status.running")}
                  <LiveCursor className="h-3 w-1.5" />
                </span>
              ) : summary?.lastAt != null ? (
                <time dateTime={new Date(summary.lastAt).toISOString()}>{relativeTime(summary.lastAt, now)}</time>
              ) : null}
            </span>
          </span>
          <span className="mt-0.5 flex items-baseline gap-1.5 text-xs text-fg-3">
            <span className="min-w-0 truncate font-mono">{shortPath(p.dirs[0], 26)}</span>
            {extra > 0 && <ExtraDirs count={extra} />}
            {count > 0 && (
              <span className="ml-auto shrink-0 pl-1 tabular-nums">
                <span aria-hidden>{tn("sidebar.chatCount", count)}</span>
                <span className="sr-only">{tn("sidebar.chatCountSr", count)}</span>
              </span>
            )}
          </span>
          {!open && summary?.lastPrompt && (
            <span
              className={clsx("mt-1 block truncate text-[12.5px] leading-[18px]", active ? "text-fg-2" : "text-fg-3")}
            >
              {summary.lastPrompt}
            </span>
          )}
        </button>
        {/* 프로젝트를 옮기지 않고 대화 목록만 펴 보는 꺾쇠. 마우스용 — 키보드는 → ← . */}
        {expandable && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={t(open ? "sidebar.collapseChatsAria" : "sidebar.expandChatsAria", { name: p.name })}
            title={open ? t("sidebar.collapseChats") : t("sidebar.expandChats")}
            onClick={() => onOpen(!open)}
            className="absolute top-[5px] left-0.5 inline-flex size-6 items-center justify-center rounded text-fg-3 -outline-offset-2 hover:bg-raised-2 hover:text-fg"
          >
            <ChevronRight className={clsx("size-3.5 transition-transform duration-[120ms]", open && "rotate-90")} />
          </button>
        )}
        <span className="absolute top-1.5 right-1.5 flex opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100">
          <RowAction label={t("sidebar.renameF2")} name={p.name} onClick={() => onMode("rename")}>
            <Pencil />
          </RowAction>
          <RowAction
            label={removeBlocked ? removeLabel : `${removeLabel} (Delete)`}
            name={p.name}
            disabled={removeBlocked}
            onClick={() => onMode("confirm")}
          >
            <Trash2 />
          </RowAction>
        </span>
      </div>
    </div>
  );
}

/** 대화 줄의 공통 뼈대 — 제목은 프로젝트 이름보다 한 단 들여 써서 그 프로젝트에 딸린 줄로 읽히게 한다 (세로 안내선은 두지 않는다). */
const chatRowClass =
  "flex h-8 w-full scroll-mt-16 items-center gap-2 rounded-md pr-2.5 pl-9 text-left -outline-offset-2";

/**
 * 아직 질문하지 않은 새 대화. 첫 질문을 보내면 이 자리(목록 맨 위)에 그 질문을 제목으로 한 대화가 생긴다.
 * 저장된 것이 없으니 이름 바꾸기·지우기는 없고, 누르면 전송창으로 간다.
 */
function DraftRow({ projectId, tabbable }: { projectId: string; tabbable: boolean }) {
  const t = useT();
  return (
    <li className="rounded-md bg-raised">
      <button
        type="button"
        data-chat-item
        data-row-key={draftKey(projectId)}
        tabIndex={tabbable ? 0 : -1}
        aria-current="true"
        title={t("sidebar.draftTitle")}
        onClick={focusComposer}
        className={chatRowClass}
      >
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{t("common.newChat")}</span>
        <span className="shrink-0 text-xs text-fg-3">{t("sidebar.draftTag")}</span>
      </button>
    </li>
  );
}

function ChatRow({
  chat,
  now,
  current,
  loading,
  running,
  tabbable,
  neighbor,
  mode,
  onMode,
}: {
  chat: ChatMeta;
  now: number;
  /** 지금 열려 있는 대화인지. */
  current: boolean;
  /** 파일에서 읽는 중인지. */
  loading: boolean;
  /** 이 대화가 답을 받는 중인지 — 열려 있지 않아도 뒤에서 계속 받는다. */
  running: boolean;
  tabbable: boolean;
  /** 이 줄을 지운 뒤 포커스를 받을 줄 (줄 키). */
  neighbor: string;
  mode: RowMode;
  onMode: (m: RowMode) => void;
}) {
  const t = useT();
  const { openChat, renameChat, deleteChat, exportChat } = useApp.getState();
  const cancelled = useRef(false);
  /** 이름 입력에 지금 적힌 값 — 줄이 갑자기 사라질 때(목록·사이드바 접힘 등) 저장하려고 들고 있는다. */
  const typed = useRef<string | null>(null);
  const modeNow = useRef(mode);
  modeNow.current = mode;
  useEffect(
    () => () => {
      // 이름을 고치는 중에 줄이 사라지면, 다른 곳을 눌러 빠져나간 것처럼 적은 이름을 저장한다 (Esc 만 취소).
      if (modeNow.current === "rename" && !cancelled.current && typed.current != null)
        useApp.getState().renameChat(chat.id, typed.current);
    },
    [chat.id],
  );
  const ids = useId();
  // 폴더 분리로 실행한 대화면 에이전트 작업 폴더와 적용하지 않은 변경도 함께 지워진다 — 확인에 한 줄을 덧붙인다.
  const worktreeLoss = useWorktreeLoss({ chatId: chat.id }, mode === "confirm");
  const key = chatKey(chat.id);
  /** 이름 바꾸기·지우기 확인을 키보드로 끝냈을 때, 사라진 입력 대신 이 줄로 포커스를 돌려준다. */
  const backToRow = () => {
    onMode("view");
    focusRow(key);
  };
  const title = oneLine(chat.title) || t("export.untitled");
  // 답을 받는 중인 대화는 지울 수 없다 (스토어가 거절한다). 다른 대화로 옮기는 것은 언제든 된다.
  const deleteLabel = running ? t("sidebar.chatBusy") : t("sidebar.deleteChat");

  if (mode === "rename") {
    return (
      <li className={clsx("rounded-md", current && "bg-raised")}>
        <form
          className="pr-1.5 pl-[26px]"
          onSubmit={(e) => {
            e.preventDefault();
            renameChat(chat.id, String(new FormData(e.currentTarget).get("title") ?? ""));
            cancelled.current = true; // 이미 저장했다 — 뒤따르는 blur 가 다시 저장하지 않게
            backToRow();
          }}
        >
          <input
            name="title"
            autoFocus
            maxLength={120}
            defaultValue={oneLine(chat.title)}
            aria-label={t("sidebar.chatName")}
            title={t("common.renameHint")}
            className={fieldClass}
            onFocus={(e) => {
              cancelled.current = false;
              typed.current = e.currentTarget.value;
              e.currentTarget.select();
            }}
            onChange={(e) => (typed.current = e.currentTarget.value)}
            // 다른 곳을 눌러 빠져나가면 적은 이름을 그대로 저장한다 (Esc 만 취소).
            onBlur={(e) => {
              if (cancelled.current) return;
              cancelled.current = true; // 저장했다 — 줄이 사라질 때 다시 저장하지 않게
              renameChat(chat.id, e.currentTarget.value);
              onMode("view");
            }}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              e.stopPropagation();
              cancelled.current = true;
              backToRow();
            }}
          />
        </form>
      </li>
    );
  }

  if (mode === "confirm") {
    return (
      <li className={clsx("rounded-md", current ? "bg-raised" : "bg-screen")}>
        <div
          role="group"
          aria-labelledby={`${ids}-name`}
          aria-describedby={`${ids}-desc`}
          className="py-2 pr-2.5 pl-9"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            backToRow();
          }}
          // 포커스가 확인 밖으로 나가면 확인을 접는다 — 남아 있다가 나중에 Enter 로 눌리는 일이 없게.
          onBlur={(e) => {
            const next = e.relatedTarget as Node | null;
            if (next && !e.currentTarget.contains(next)) onMode("view");
          }}
        >
          <p id={`${ids}-name`} className="truncate text-[13px] font-medium text-fg">
            {title}
          </p>
          <p id={`${ids}-desc`} className="mt-0.5 text-xs leading-[18px] break-keep text-fg-3">
            {t("sidebar.deleteNote")}
            <WorktreeLossNote loss={worktreeLoss} className="text-fg-2" />
          </p>
          <div className="mt-2 flex gap-1.5">
            <Button
              size="sm"
              variant="danger"
              autoFocus
              onClick={() =>
                worktreeLoss.confirm(() => {
                  deleteChat(chat.id);
                  // 그 사이 응답이 시작돼 스토어가 거절했으면 줄이 남아 있다 — 그 줄로 돌아간다.
                  const gone = !useApp.getState().chats.some((x) => x.id === chat.id);
                  if (!gone) return backToRow();
                  onMode("view");
                  focusRow(neighbor);
                })
              }
            >
              {t("sidebar.deleteChat")}
            </Button>
            <Button size="sm" variant="ghost" onClick={backToRow}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      </li>
    );
  }

  return (
    <li
      className={clsx(
        "group relative rounded-md transition-colors duration-[120ms]",
        current ? "bg-raised" : "hover:bg-screen",
      )}
    >
      <button
        type="button"
        data-chat-item
        data-row-key={key}
        tabIndex={tabbable ? 0 : -1}
        aria-current={current ? "true" : undefined}
        aria-busy={loading || undefined}
        aria-keyshortcuts={running ? "F2 Control+E Meta+E" : "F2 Delete Control+E Meta+E"}
        title={tn("sidebar.chatTitle", chat.asks, {
          title,
          running: running ? t("sidebar.chatTitleRunning") : "",
          time: fullTime(chat.updatedAt),
        })}
        onClick={() => openChat(chat.id)}
        // 줄 동작은 Tab 자리를 차지하지 않고 단축키로: F2 = 이름 바꾸기, Delete = 지우기, Ctrl+E = 마크다운으로 내보내기.
        onKeyDown={(e) => {
          if (e.key === "F2") {
            e.preventDefault();
            onMode("rename");
          } else if (isExportKey(e)) {
            e.preventDefault();
            void exportChat(chat.id);
          } else if (isDeleteKey(e)) {
            e.preventDefault();
            if (!running) onMode("confirm");
            else dangerToast(deleteLabel);
          }
        }}
        className={chatRowClass}
      >
        <span
          className={clsx(
            "min-w-0 flex-1 truncate text-[13px]",
            current ? "font-medium text-fg" : "text-fg-2 group-hover:text-fg",
          )}
        >
          {title}
        </span>
        {/* 줄에 포인터를 올리면(또는 키보드로 들어오면) 이 자리에 내보내기·이름 바꾸기·지우기 버튼이 나온다 — 버튼 셋의 폭만큼 자리를 넓혀 이름과 겹치지 않게 한다 */}
        <span className="min-w-11 shrink-0 text-right text-xs text-fg-3 tabular-nums group-hover:invisible group-hover:min-w-[68px] group-has-[:focus-visible]:invisible group-has-[:focus-visible]:min-w-[68px]">
          {running ? (
            <span className="inline-flex items-center gap-1.5 text-fg-2">
              {t("status.running")}
              <LiveCursor className="h-3 w-1.5" />
            </span>
          ) : loading ? (
            // 파일은 대개 곧바로 읽힌다 — 오래 걸릴 때만 보이게 조금 늦게 나타난다.
            <span className="inline-flex opacity-100 transition-opacity delay-200 duration-150 starting:opacity-0">
              <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
              <span className="sr-only">{t("sidebar.loading")}</span>
            </span>
          ) : (
            <time dateTime={new Date(chat.updatedAt).toISOString()}>{relativeTime(chat.updatedAt, now)}</time>
          )}
        </span>
      </button>
      <span className="absolute top-1 right-1.5 flex opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100">
        <RowAction
          label={t("sidebar.exportMd", { key: isMac ? "⌘E" : "Ctrl+E" })}
          name={title}
          onClick={() => void exportChat(chat.id)}
        >
          <FileDown />
        </RowAction>
        <RowAction label={t("sidebar.renameF2")} name={title} onClick={() => onMode("rename")}>
          <Pencil />
        </RowAction>
        <RowAction
          label={running ? deleteLabel : `${deleteLabel} (Delete)`}
          name={title}
          disabled={running}
          onClick={() => onMode("confirm")}
        >
          <Trash2 />
        </RowAction>
      </span>
    </li>
  );
}

/** 줄 위에 떠 있는 동작 버튼. 마우스용이라 Tab 자리는 차지하지 않는다 (키보드는 F2·Delete·Ctrl+E). */
function RowAction({
  label,
  name,
  onClick,
  disabled,
  children,
}: {
  label: string;
  /** 어느 줄의 단추인지 — 화면 낭독기에는 줄마다 같은 이름으로 들리지 않게 함께 읽힌다. */
  name: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={`${name} — ${label}`}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex size-6 items-center justify-center rounded text-fg-3 -outline-offset-2 hover:bg-raised-2 hover:text-fg disabled:cursor-not-allowed disabled:text-fg-4 disabled:hover:bg-transparent [&_svg]:size-3.5"
    >
      {children}
    </button>
  );
}
