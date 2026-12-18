"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowUpLeft, Download, LoaderCircle, RefreshCw } from "lucide-react";
import { PRESETS, type AgentDef } from "@/lib/agents";
import { MIN_ROW, gridColumns } from "@/lib/layout";
import { laneGeometry, type Race } from "@/lib/race";
import { useAgent, useAgents, useApp } from "@/lib/store";
import { fmtSec } from "@/lib/useNow";
import { AgentPanel } from "./AgentPanel";
import { BROADCAST_INPUT_ID } from "./Composer";
import { openProjectMenu } from "./ProjectMenu";
import { AgentTip, Button } from "./ui";

export type StageMode = "setup" | "welcome" | "panes";

/** setup = 설치된 CLI 없음, welcome = 아직 답이 없음(전송창이 가운데), panes = 답변 칸. */
export function useStageMode(visible: AgentDef[]): StageMode {
  const statuses = useApp((s) => s.statuses);
  const conversations = useApp((s) => s.conversations);
  const focused = useApp((s) => s.focused);
  const list = Object.values(statuses);
  if (list.length > 0 && !list.some((s) => s.installed)) return "setup";
  if (!visible.length) return "welcome";
  if (focused && visible.some((a) => a.id === focused)) return "panes";
  return visible.every((a) => !conversations[a.id]?.turns.length) ? "welcome" : "panes";
}

const STARTERS = [
  "이 폴더의 프로젝트 구조를 설명해줘",
  "README 를 읽고 핵심 기능을 세 줄로 요약해줘",
  "최근 수정된 코드에서 버그 가능성이 있는 곳을 찾아줘",
  "테스트는 어떻게 실행해?",
];

/**
 * 시작 화면의 마크 — 앱 아이콘과 같은 그림이되, 막대 끝의 색 조각이 지금 고른 에이전트들이다.
 * 전송창에서 에이전트를 켜고 끄면 막대가 늘고 준다. 창이 낮으면(최소 높이 640) 숨겨서 추천 질문까지 한 화면에 담는다.
 */
function LineupMark({ agents }: { agents: AgentDef[] }) {
  const lengths = [1, 0.64, 0.82, 0.72, 0.92, 0.56];
  const bars = agents.length ? agents.map((a) => a.color) : [null, null, null];
  const n = bars.length;
  const gap = n <= 3 ? 5 : n <= 6 ? 3 : 2;
  const height = Math.min(6, Math.max(2, (30 - gap * (n - 1)) / n));
  return (
    <div
      aria-hidden
      className="mb-6 flex size-14 flex-col justify-center rounded-[13px] bg-raised pr-[10px] pl-[11px] shadow-[inset_0_0_0_1px_var(--color-line-2)] [@media(max-height:719px)]:hidden"
      style={{ gap }}
    >
      {bars.map((color, i) => (
        <span
          key={i}
          className="flex transition-[width] duration-200"
          style={{ height, width: `${lengths[i % lengths.length] * 100}%` }}
        >
          <span className={clsx("min-w-0 flex-1", color ? "bg-fg" : "bg-fg-4")} />
          {color && <span className="w-2 shrink-0" style={{ background: color }} />}
        </span>
      ))}
    </div>
  );
}

/**
 * 첫 질문 전. 전송창이 화면의 주인공으로 가운데에 놓이고(받을 에이전트도 그 안에서 고른다),
 * 답이 오기 시작하면 같은 전송창이 아래 받침으로 내려간다.
 */
export function Welcome({ agents, composer }: { agents: AgentDef[]; composer: ReactNode }) {
  const project = useApp((s) => s.projects.find((p) => p.id === s.activeProject));
  const setDraft = useApp((s) => s.setDraft);
  const extra = (project?.dirs.length ?? 1) - 1;
  const start = (text: string) => {
    setDraft(text);
    requestAnimationFrame(() => document.getElementById(BROADCAST_INPUT_ID)?.focus());
  };
  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto">
      <div className="m-auto w-full max-w-[760px] px-6 pt-10 pb-[9vh]">
        <LineupMark agents={agents} />
        <h2 className="text-[28px] leading-[1.25] font-bold tracking-[-0.03em] text-fg">
          한 번 물으면 여러 에이전트가 나란히 답합니다
        </h2>
        <p className="mt-2.5 text-[14px] leading-6 break-keep text-pretty text-fg-3">
          {agents.length === 0 ? (
            "입력창 아래에서 답할 에이전트를 고르세요."
          ) : project ? (
            <>
              에이전트는{" "}
              <button
                type="button"
                title={`${project.dirs.join("\n")}\n눌러서 이 프로젝트의 폴더 보기`}
                onClick={openProjectMenu}
                className="inline-block max-w-[18em] truncate rounded align-bottom font-medium text-fg-2 underline decoration-line-strong underline-offset-4 hover:text-fg hover:decoration-fg-2"
              >
                {project.name}
              </button>{" "}
              프로젝트{extra > 0 && `(폴더 ${extra + 1}개)`}에서 실행됩니다. 폴더를 이 창에 끌어다 놓으면 바꾸거나 더할 수
              있습니다.
            </>
          ) : (
            "왼쪽에서 새 프로젝트를 열거나, 폴더를 이 창에 끌어다 놓으세요."
          )}
        </p>

        <div className="mt-7">{composer}</div>

        <ul className="mt-4 -mx-2">
          {STARTERS.map((t) => (
            <li key={t}>
              <button
                type="button"
                title="입력창에 넣기"
                onClick={() => start(t)}
                className="group flex h-10 w-full items-center gap-2.5 rounded-md px-2 text-left text-[14px] text-fg-2 hover:bg-raised hover:text-fg"
              >
                <ArrowUpLeft className="size-4 shrink-0 text-fg-4 group-hover:text-fg-2" />
                <span className="truncate">{t}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/**
 * 저장된 대화를 파일에서 읽는 동안. 그 사이 대화가 비어 있어 시작 화면이 한 번 번쩍이는 것을 막는다.
 * 파일은 대개 곧바로 읽히므로 빈 면만 두고, 오래 걸릴 때만 알림이 나타난다.
 */
export function ChatLoading() {
  return (
    <div role="status" className="flex min-h-0 flex-1 items-center justify-center">
      <p className="flex items-center gap-2 text-[13px] text-fg-3 opacity-100 transition-opacity delay-300 duration-200 starting:opacity-0">
        <LoaderCircle aria-hidden className="size-4 animate-spin" />
        대화를 불러오는 중입니다
      </p>
    </div>
  );
}

/** 설치된 CLI 가 하나도 없을 때. */
export function Setup() {
  const detecting = useApp((s) => s.detecting);
  const { openInstall, openSettings, detect } = useApp.getState();
  const verified = PRESETS.filter((p) => p.verified);
  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto">
      <div className="m-auto w-full max-w-[600px] px-6 pt-10 pb-[11vh]">
        <h2 className="text-[28px] leading-[1.25] font-bold tracking-[-0.03em] text-fg">먼저 에이전트 CLI 를 설치하세요</h2>
        <p className="mt-2.5 text-[14px] leading-6 text-fg-3">
          이 PC 에서 AI 코딩 CLI 를 찾지 못했습니다. 아래에서 설치하거나, 이미 있다면 다시 찾으세요.
        </p>
        <ul className="mt-7 divide-y divide-line border-y border-line">
          {verified.map((def) => (
            <li key={def.id} className="flex h-[52px] items-center gap-3">
              <AgentTip color={def.color} size={12} />
              <span className="text-[14px] font-medium text-fg">{def.name}</span>
              <span className="flex-1 text-[13px] text-fg-3">{def.vendor}</span>
              <Button size="sm" onClick={() => openInstall(def.id)}>
                <Download className="size-3.5" />
                설치
              </Button>
            </li>
          ))}
        </ul>
        <div className="mt-5 flex gap-2">
          <Button variant="primary" disabled={detecting} onClick={() => void detect()}>
            <RefreshCw className={clsx("size-3.5", detecting && "animate-spin")} />
            다시 찾기
          </Button>
          <Button variant="ghost" onClick={() => openSettings("agents")}>
            다른 에이전트 보기
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * 도착 막대 — 앱 아이콘을 그대로 살아 움직이게 한 것.
 * 한 질문에 답한 에이전트마다 흰 막대 하나, 길이는 공통 시간축 위의 걸린 시간, 끝에는 그 에이전트의 색 조각.
 * 첫 출력을 기다리는 동안은 막대가 흐리고, 오류·중지는 흐린 막대에 빗금·회색 조각으로 남는다.
 */
function FinishBars({ race, now }: { race: Race; now: number }) {
  const agents = useAgents();
  const ids = race.round.agentIds.filter((id) => race.entries[id]);
  const n = ids.length;
  const height = n <= 3 ? 7 : n <= 6 ? 5 : 3;
  const gap = n <= 3 ? 4 : n <= 6 ? 3 : 2;
  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const summary = ids
    .map((id) => {
      const e = race.entries[id];
      const state = { running: "응답 중", done: "완료", error: "오류", cancelled: "중지" }[e.turn.status];
      return `${nameOf(id)} ${fmtSec(e.elapsed)} ${state}`;
    })
    .join(", ");
  return (
    <div role="img" aria-label={`응답 시간: ${summary}`} className="flex w-[168px] shrink-0 flex-col" style={{ gap }}>
      {ids.map((id) => {
        const e = race.entries[id];
        const g = laneGeometry(e.turn, race.axis, now);
        const status = e.turn.status;
        const color = agents.find((a) => a.id === id)?.color ?? "var(--color-fg)";
        return (
          <div key={id} title={`${nameOf(id)} ${fmtSec(e.elapsed)}`} style={{ height }}>
            <div
              className="flex h-full min-w-[16px]"
              style={{ width: `${g.total}%`, transition: status === "running" ? "width 200ms linear" : undefined }}
            >
              <span
                className={clsx(
                  "h-full min-w-0 flex-1",
                  status === "done" || (status === "running" && g.pre < g.total) ? "bg-fg/90" : "bg-fg/30",
                )}
              />
              <span
                className={clsx(
                  "h-full w-3 shrink-0",
                  status === "error" && "danger-hatch",
                  status === "cancelled" && "bg-line-strong",
                )}
                style={status === "done" || status === "running" ? { background: color } : undefined}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 지금 답하고 있는 질문은 여기 한 번만 크게. 오른쪽에 도착 막대와 진행 상태. */
function RoundHeader({ race, now }: { race: Race; now: number }) {
  const [open, setOpen] = useState(false);
  const entries = Object.entries(race.entries);
  const total = entries.length; // 칸을 비운 에이전트는 집계에서 빠진다
  const done = entries.filter(([, e]) => e.turn.status === "done").length;
  const fastest = entries.find(([, e]) => e.rank === 1);
  const fastestDef = useAgent(fastest?.[0] ?? "");
  return (
    <div className="flex shrink-0 items-center gap-6 border-b border-line py-3 pr-5 pl-5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={open ? "접기" : "질문 전체 보기"}
        className={clsx(
          "min-w-0 flex-1 rounded text-left text-[17px] leading-[26px] font-semibold tracking-[-0.02em] whitespace-pre-wrap text-fg",
          !open && "line-clamp-2",
        )}
      >
        {race.round.prompt}
      </button>
      {entries.length > 1 && <FinishBars race={race} now={now} />}
      <div className="shrink-0 text-right text-xs leading-[18px] tabular-nums">
        <p className="text-fg-2">
          {race.running > 0 ? `${race.running}개 응답 중` : `${total}개 중 ${done}개 완료`}
        </p>
        {fastest && fastestDef && total > 1 && (
          <p className="flex items-center justify-end gap-1.5 text-fg-3">
            가장 빠름
            <AgentTip color={fastestDef.color} size={8} />
            <span className="text-fg-2">{fastestDef.name}</span>
            {fmtSec(fastest[1].elapsed)}
          </p>
        )}
      </div>
    </div>
  );
}

/** 답변 칸들. 카드가 아니라 한 면을 가는 선으로 나눈다. */
export function Stage({ visible, race, now }: { visible: AgentDef[]; race: Race | null; now: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 1416, height: 700 });
  const layout = useApp((s) => s.layout);
  const focused = useApp((s) => s.focused);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ width: e.contentRect.width, height: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const focusDef = focused ? visible.find((a) => a.id === focused) : undefined;
  const shown = focusDef ? [focusDef] : visible;
  const inRound = race && shown.some((a) => race.round.agentIds.includes(a.id)) ? race : null;
  const tabs = focusDef && visible.length > 1 ? visible : undefined;

  let content;
  if (layout === "columns" && shown.length > 1) {
    content = (
      <div className="flex min-h-0 flex-1 snap-x divide-x divide-line overflow-x-auto">
        {shown.map((def) => (
          <div key={def.id} className="flex min-w-[360px] flex-1 snap-start">
            <AgentPanel def={def} race={inRound} />
          </div>
        ))}
      </div>
    );
  } else {
    const cols = gridColumns(shown.length, size.width);
    const rows: AgentDef[][] = [];
    for (let i = 0; i < shown.length; i += cols) rows.push(shown.slice(i, i + cols));
    // 3행 이상이거나, 창이 낮아 행이 MIN_ROW 보다 작아지면 최소 높이를 주고 세로 스크롤.
    const scroll = rows.length >= 3 || (rows.length > 1 && size.height / rows.length < MIN_ROW);
    content = (
      <div className={clsx("flex min-h-0 flex-1 flex-col divide-y divide-line", scroll && "overflow-y-auto")}>
        {rows.map((row) => (
          <div
            key={row.map((d) => d.id).join(",")}
            className="flex min-h-0 flex-1 divide-x divide-line"
            style={scroll ? { minHeight: MIN_ROW } : undefined}
          >
            {row.map((def) => (
              <AgentPanel key={def.id} def={def} race={inRound} single={shown.length === 1} tabs={tabs} />
            ))}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-screen">
      {inRound && <RoundHeader race={inRound} now={now} />}
      <div ref={ref} className="flex min-h-0 flex-1 flex-col">
        {content}
      </div>
    </div>
  );
}
