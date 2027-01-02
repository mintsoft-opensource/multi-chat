"use client";

import { useEffect, useId, useRef, useState, type ComponentType } from "react";
import clsx from "clsx";
import {
  Check,
  ChevronDown,
  EyeOff,
  FileDiff,
  FolderSync,
  GitBranch,
  LoaderCircle,
  Split,
  TriangleAlert,
} from "lucide-react";
import { useT, type MessageKey } from "@/lib/i18n";
import { cleanLinkDirs, projectLinkDirs, validLinkDir, type Project } from "@/lib/projects";
import { chatRunning, projectRunning, useApp } from "@/lib/store";
import { Button, Switch, fieldClass, floatClass } from "./ui";

const OPEN_TESTS_EVENT = "multi-chat:open-test-settings";

/**
 * 질문 띠의 "테스트 실행"이 테스트 명령이 없을 때 부른다 — 이 패널을 열고 테스트 명령 칸에 포커스를 둔다.
 * 명령을 넣고 Enter 를 치면 패널이 닫히고 포커스가 부른 단추로 돌아간다.
 */
export const openTestSettings = () => window.dispatchEvent(new Event(OPEN_TESTS_EVENT));

/** 설명 네 줄 — 줄마다 무엇에 대한 말인지 그림으로 먼저 가린다. */
const POINTS: [ComponentType<{ className?: string; "aria-hidden"?: boolean }>, MessageKey][] = [
  [Split, "isolate.point1"],
  [FileDiff, "isolate.point2"],
  [EyeOff, "isolate.point3"],
  [GitBranch, "isolate.point4"],
];

/**
 * 작업 폴더 분리 — 상단 바 "어떻게" 묶음의 한 조각 (권한 옆). 지금 프로젝트에만 걸리는 설정이라 프로젝트가 없으면 숨는다.
 * 꺼져 있을 때는 옆의 권한 단추처럼 조용하고, 켜면 단추가 밝은 면으로 채워지고 "켜짐"이 붙어 한눈에 보인다
 * (가장자리에 색을 긋지 않는다 — 켜짐은 면과 글로만 말한다).
 * 누르면 무엇이 달라지는지 설명과 스위치가 뜨고, 켜져 있을 때는 "원래 폴더 상태로 다시 맞추기"가 함께 나온다.
 * 맨 아래는 이 프로젝트의 테스트 비교 설정 — 에이전트 작업 폴더마다 돌릴 테스트 명령과, 그 전에 연결할 설치 폴더.
 */
export function IsolationMenu() {
  const t = useT();
  const project = useApp((s) => s.projects.find((p) => p.id === s.activeProject));
  // 응답 중인 에이전트는 이미 정해진 폴더에서 돌고 있어, 그동안은 바꿀 수 없다 (스토어도 거절한다).
  const running = useApp((s) => (s.activeProject ? projectRunning(s, s.activeProject) : false));
  const hasChat = useApp((s) => !!s.activeChat);
  const chatBusy = useApp((s) => (s.activeChat ? chatRunning(s, s.activeChat) : false));
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // "테스트 실행"이 테스트 명령을 물으러 열었는가 — 명령 칸에 포커스를 두고 왜 열렸는지 한 줄 적는다.
  const [asked, setAsked] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  /** 패널을 연 요소 (상단 바 단추 또는 질문 띠의 "테스트 실행") — 닫으면 그리로 포커스를 돌려준다. */
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();

  /** 닫고 연 요소로 포커스를 돌려준다. 닫으면 묻던 것도 접는다 — 다시 열었을 때 "다시 맞출까요?"가 남아 있지 않게. */
  const close = (refocus: boolean) => {
    setOpen(false);
    setConfirming(false);
    setAsked(false);
    if (refocus) (opener.current?.isConnected ? opener.current : trigger.current)?.focus();
  };

  useEffect(() => {
    const show = () => {
      opener.current = document.activeElement as HTMLElement | null;
      setConfirming(false);
      setAsked(true);
      setOpen(true);
    };
    window.addEventListener(OPEN_TESTS_EVENT, show);
    return () => window.removeEventListener(OPEN_TESTS_EVENT, show);
  }, []);

  useEffect(() => {
    if (!open) return;
    // 테스트 명령을 물으러 열렸으면 그 칸이 이미 포커스를 받았다 (autoFocus).
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus();
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && close(true);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  if (!project) return null;
  const on = !!project.isolate;
  const syncBlocked = !hasChat ? t("isolate.syncNoChat") : chatBusy ? t("isolate.syncBusy") : null;

  const sync = async () => {
    setSyncing(true);
    // 결과(몇 개를 맞췄는지·실패)는 스토어가 알림으로 알린다.
    await useApp.getState().syncWorkspaces();
    setSyncing(false);
    setConfirming(false);
    // 할 일을 마쳤으니 접는다 — 결과 알림이 같은 자리(오른쪽 위)에 뜬다.
    setOpen(false);
    setAsked(false);
    trigger.current?.focus();
  };

  return (
    <div ref={ref} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t(on ? "isolate.triggerOn" : "isolate.triggerOff")}
        onClick={() => {
          opener.current = trigger.current;
          setOpen((v) => !v);
          setConfirming(false);
          setAsked(false);
        }}
        className={clsx(
          "flex h-7 items-center gap-1.5 rounded-md pr-1.5 pl-2 text-[13px] whitespace-nowrap transition-colors duration-[120ms]",
          on
            ? "bg-raised-2 text-fg hover:bg-line-2"
            : clsx("hover:bg-raised hover:text-fg", open ? "bg-raised text-fg" : "text-fg-2"),
        )}
      >
        <Split aria-hidden className={clsx("size-4", on ? "text-fg" : "text-fg-3")} />
        <span className={clsx(on && "font-medium")}>{t("isolate.label")}</span>
        {on ? (
          <span className="text-xs text-fg-2">{t("isolate.stateOn")}</span>
        ) : (
          <span className="sr-only">{t("isolate.stateOff")}</span>
        )}
        <ChevronDown aria-hidden className="size-3.5 text-fg-3" />
      </button>

      {open && (
        <div
          ref={panel}
          role="dialog"
          aria-labelledby={titleId}
          tabIndex={-1}
          className={clsx(
            // 창이 낮으면 패널 안에서 굴린다 (테스트 설정까지 길어졌다).
            "absolute top-full right-0 z-40 mt-1.5 max-h-[calc(100vh-64px)] w-[392px] overflow-y-auto p-4 focus:outline-none",
            floatClass,
          )}
        >
          <div className="flex items-center gap-4">
            <h3 id={titleId} className="min-w-0 flex-1 text-[14px] leading-5 font-semibold text-fg">
              {t("isolate.title")}
            </h3>
            <span className="flex shrink-0 items-center gap-2">
              <span aria-hidden className={clsx("text-xs", on ? "font-medium text-fg" : "text-fg-3")}>
                {t(on ? "isolate.stateOn" : "isolate.stateOff")}
              </span>
              <Switch
                checked={on}
                disabled={running}
                label={t("isolate.switch", { name: project.name })}
                onChange={(v) => useApp.getState().setIsolation(project.id, v)}
              />
            </span>
          </div>
          <p className="mt-1.5 text-[13px] leading-5 break-keep text-fg-2">
            {t(on ? "isolate.leadOn" : "isolate.leadOff")}
          </p>

          {running && (
            <p className="mt-3 rounded-md bg-raised px-2.5 py-2 text-xs leading-[18px] break-keep text-fg-2">
              {t("isolate.busy")}
            </p>
          )}

          <ul className="mt-3.5 space-y-2.5">
            {POINTS.map(([Icon, key]) => (
              <li key={key} className="flex gap-2.5 text-xs leading-[18px] break-keep text-fg-3">
                <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-fg-3" />
                <span className="min-w-0">{t(key)}</span>
              </li>
            ))}
          </ul>

          {on && (
            <div className="mt-4 border-t border-line pt-3.5">
              {confirming ? (
                <div role="group" aria-label={t("isolate.sync")}>
                  <p className="text-[13px] leading-5 break-keep text-fg">{t("isolate.syncConfirm")}</p>
                  <div className="mt-2.5 flex gap-1.5">
                    <Button size="sm" variant="danger" autoFocus disabled={syncing} onClick={() => void sync()}>
                      {syncing && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
                      {syncing ? t("isolate.syncing") : t("isolate.syncDo")}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={syncing} onClick={() => setConfirming(false)}>
                      {t("common.cancel")}
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <Button size="sm" disabled={!!syncBlocked} onClick={() => setConfirming(true)}>
                    <FolderSync aria-hidden className="size-3.5" />
                    {t("isolate.sync")}
                  </Button>
                  <p className="mt-2 text-xs leading-[18px] break-keep text-fg-3">
                    {syncBlocked ?? t("isolate.syncDesc")}
                  </p>
                </>
              )}
            </div>
          )}

          <TestSettings key={project.id} project={project} asked={asked} onEntered={() => asked && close(true)} />
        </div>
      )}
    </div>
  );
}

/** 연결할 폴더 칸에 적은 경로들 (쉼표·줄바꿈으로 나눈다). */
const splitDirs = (text: string) =>
  text
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * 테스트 비교 설정 (프로젝트마다): 테스트 명령과 연결할 폴더. 칸을 떠나거나 Enter 를 치면 저장한다 (패널을 닫을 때도).
 * 고치던 칸에서 Esc 는 먼저 고친 것을 되돌린다 — 한 번 더 누르면 패널이 닫힌다.
 * 쓸 수 없는 연결 경로(절대 경로·.git·원래 폴더의 위 등, validLinkDir)는 치는 동안 칸 아래에 바로 적는다 — 바깥을 눌러 닫으면 저장하면서 말없이 빠지기 때문이다.
 * asked = "테스트 실행"이 명령을 물으러 열었다. onEntered = 테스트 명령 칸에서 Enter 로 저장을 마쳤다.
 */
function TestSettings({ project, asked, onEntered }: { project: Project; asked: boolean; onEntered: () => void }) {
  const t = useT();
  const ids = useId();
  const storedCommand = project.testCommand ?? "";
  const auto = !!project.autoTest;
  const storedDirs = projectLinkDirs(project).join(", ");
  const [command, setCommand] = useState(storedCommand);
  const [dirs, setDirs] = useState(storedDirs);
  /** 저장하면서 뺀 경로 (절대 경로·.git 등) — 칸의 글에서 사라진 뒤에도 왜 사라졌는지 알린다. */
  const [dropped, setDropped] = useState<string[]>([]);
  /** 지금 칸에 적힌 것 가운데 쓸 수 없는 경로 — 저장하면 빠진다. */
  const bad = splitDirs(dirs).filter((p) => !validLinkDir(p));
  const [saved, setSaved] = useState<"command" | "dirs" | null>(null);

  useEffect(() => {
    if (!saved) return;
    const h = window.setTimeout(() => setSaved(null), 1800);
    return () => window.clearTimeout(h);
  }, [saved]);

  // 저장된 값은 스토어에서 바로 읽는다 — 저장한 직후(다시 그리기 전)에 한 번 더 불려도 같은 값을 또 쓰지 않게.
  const current = () => useApp.getState().projects.find((p) => p.id === project.id);
  /** 바뀌었으면 저장한다. 바뀐 것이 없으면 false. */
  const saveCommand = () => {
    const next = command.trim();
    if (next === (current()?.testCommand ?? "")) return false;
    useApp.getState().setProjectTesting(project.id, { testCommand: next });
    return true;
  };
  const saveDirs = () => {
    const parts = splitDirs(dirs);
    const clean = cleanLinkDirs(parts);
    const left = parts.filter((p) => !cleanLinkDirs([p]).length);
    if (clean.join(", ") === projectLinkDirs(current()).join(", ")) return { changed: false, clean, left };
    useApp.getState().setProjectTesting(project.id, { linkDirs: clean });
    return { changed: true, clean, left };
  };
  // 고치다가 바깥을 눌러 패널을 닫아도 잃지 않게, 사라질 때 한 번 더 저장한다.
  const latest = useRef({ saveCommand, saveDirs });
  latest.current = { saveCommand, saveDirs };
  useEffect(
    () => () => {
      latest.current.saveCommand();
      latest.current.saveDirs();
    },
    [],
  );

  const commitCommand = () => {
    const changed = saveCommand();
    setCommand(command.trim());
    if (changed) setSaved("command");
  };
  const commitDirs = () => {
    const { changed, clean, left } = saveDirs();
    setDirs(clean.join(", "));
    setDropped(left);
    if (changed) setSaved("dirs");
  };

  const mark = (field: "command" | "dirs") => (
    <span aria-live="polite" className="flex items-center gap-1 text-xs text-fg-3">
      {saved === field && (
        <>
          <Check aria-hidden className="size-3.5 text-ok" />
          {t("tests.saved")}
        </>
      )}
    </span>
  );
  const labelRow = "flex items-center justify-between gap-3";
  const labelClass = "text-xs leading-[18px] font-medium text-fg-2";
  const note = "text-xs leading-[18px] break-keep";

  return (
    <div className="mt-4 border-t border-line pt-3.5">
      <h4 className="text-[13px] leading-5 font-medium text-fg">{t("tests.settings")}</h4>
      <p className={clsx(note, "mt-0.5 text-fg-3")}>{t("tests.commandHint")}</p>

      {asked && !storedCommand && (
        <p role="status" className={clsx(note, "mt-2.5 rounded-md bg-raised px-2.5 py-2 text-fg-2")}>
          {t("tests.commandNeeded")}
        </p>
      )}

      <div className={clsx(labelRow, "mt-3")}>
        <label htmlFor={`${ids}-command`} className={labelClass}>
          {t("tests.command")}
        </label>
        {mark("command")}
      </div>
      <input
        id={`${ids}-command`}
        value={command}
        autoFocus={asked}
        spellCheck={false}
        autoComplete="off"
        placeholder={t("tests.commandPh")}
        onChange={(e) => setCommand(e.target.value)}
        onBlur={commitCommand}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            // 기본 동작을 막는다 — 포커스가 "테스트 실행"으로 돌아간 뒤 같은 Enter 가 그 단추까지 누르지 않게.
            e.preventDefault();
            commitCommand();
            if (command.trim()) onEntered();
          } else if (e.key === "Escape" && command !== storedCommand) {
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            setCommand(storedCommand);
          }
        }}
        className={clsx(fieldClass, "mt-1.5 font-mono text-[12.5px]")}
      />

      <div className={clsx(labelRow, "mt-3")}>
        <span aria-hidden className={labelClass}>
          {t("tests.auto")}
        </span>
        <Switch
          checked={auto}
          disabled={!auto && !command.trim()}
          label={t("tests.auto")}
          describedBy={`${ids}-auto-hint`}
          onChange={(v) => useApp.getState().setProjectTesting(project.id, { autoTest: v })}
        />
      </div>
      <p id={`${ids}-auto-hint`} className={clsx(note, "mt-1 text-fg-3")}>
        {t(auto || command.trim() ? "tests.autoHint" : "tests.autoNeedsCommand")}
      </p>

      <div className={clsx(labelRow, "mt-3")}>
        <label htmlFor={`${ids}-dirs`} className={labelClass}>
          {t("tests.linkDirs")}
        </label>
        {mark("dirs")}
      </div>
      <input
        id={`${ids}-dirs`}
        value={dirs}
        spellCheck={false}
        autoComplete="off"
        placeholder={t("tests.linkDirsPh")}
        aria-invalid={bad.length > 0 || undefined}
        aria-describedby={`${ids}-dirs-bad ${ids}-dirs-hint ${ids}-dirs-warn`}
        onChange={(e) => {
          setDirs(e.target.value);
          // 다시 고치기 시작했으면 앞서 뺀 경로 안내는 지난 일이다.
          setDropped([]);
        }}
        onBlur={commitDirs}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            commitDirs();
          } else if (e.key === "Escape" && dirs !== storedDirs) {
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            setDirs(storedDirs);
            setDropped([]);
          }
        }}
        className={clsx(fieldClass, "mt-1.5 font-mono text-[12.5px]")}
      />
      {/* 치는 동안: 저장되지 않을 경로. 저장한 뒤: 뺀 경로. 늘 있는 자리라 바뀔 때마다 읽어 준다 (비어 있으면 자리를 차지하지 않는다). */}
      <p
        id={`${ids}-dirs-bad`}
        aria-live="polite"
        className={clsx(note, "break-all text-warn", (bad.length > 0 || dropped.length > 0) && "mt-1.5")}
      >
        {bad.length > 0
          ? t("tests.linkDirsBad", { dirs: bad.join(", ") })
          : dropped.length > 0
            ? t("tests.linkDirsDropped", { dirs: dropped.join(", ") })
            : null}
      </p>
      <p id={`${ids}-dirs-hint`} className={clsx(note, "mt-1.5 text-fg-3")}>
        {t("tests.linkDirsHint")}
      </p>
      {/* 연결은 복사가 아니다 — 에이전트 작업 폴더에서 패키지를 고치면 원래 폴더의 것이 바뀐다는 것을 그 칸 바로 아래에 적는다. */}
      <p id={`${ids}-dirs-warn`} className={clsx(note, "mt-1.5 flex gap-2 text-fg-2")}>
        <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warn" />
        <span className="min-w-0">{t("tests.linkDirsWarn")}</span>
      </p>
    </div>
  );
}
