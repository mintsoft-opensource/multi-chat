"use client";

import clsx from "clsx";
import { ArrowUp, Download, LoaderCircle, Plus, Square } from "lucide-react";
import type { AgentDef } from "@/lib/agents";
import { installCommand } from "@/lib/agents";
import { convOf, isBusy, useApp, useEnabledAgents } from "@/lib/store";
import { PromptBox } from "./PromptBox";
import { AgentTip } from "./ui";

export const BROADCAST_INPUT_ID = "broadcast-input";

const chip = "flex h-7 shrink-0 items-center gap-1.5 rounded-md pr-2.5 pl-2 text-[13px] transition-colors duration-[120ms]";
const chipOff = "text-fg-3 hover:bg-raised-2/70 hover:text-fg";

/**
 * 받는 에이전트 고르기. "누구에게 보내는가"는 보내는 자리에서 정한다 —
 * 켠 에이전트는 색 조각이 채워지고, 미설치 에이전트는 같은 줄에서 바로 설치로 이어진다.
 */
function Roster() {
  const agents = useEnabledAgents();
  const statuses = useApp((s) => s.statuses);
  const selected = useApp((s) => s.selected);
  const installs = useApp((s) => s.installs);
  const platform = useApp((s) => s.platform);
  const { toggleAgent, openInstall, openSettings } = useApp.getState();
  // 바로 쓸 수 있는 에이전트가 앞, 설치가 필요한 에이전트는 뒤.
  const missing = (a: AgentDef) => statuses[a.id]?.installed === false;
  const ordered = [...agents.filter((a) => !missing(a)), ...agents.filter(missing)];

  const manage = (
    <button
      type="button"
      aria-label="에이전트 추가·관리"
      title="에이전트 추가·관리"
      onClick={() => openSettings("agents")}
      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-fg-3 hover:bg-raised-2/70 hover:text-fg"
    >
      <Plus className="size-4" />
    </button>
  );

  const chips = ordered.map((def) => {
    if (missing(def)) {
      const running = installs[def.id]?.status === "running";
      return (
        <button
          key={def.id}
          type="button"
          title={running ? `${def.name} 설치 중` : `${def.name}: 설치되지 않음. 눌러서 설치`}
          onClick={() => openInstall(def.id)}
          className={clsx(chip, chipOff)}
        >
          {running ? <LoaderCircle className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
          {def.name}
          <span className="text-xs text-fg-3">{running ? "설치 중" : installCommand(def, platform) ? "설치" : "안내"}</span>
        </button>
      );
    }
    const on = selected.includes(def.id);
    return (
      <button
        key={def.id}
        type="button"
        role="switch"
        aria-checked={on}
        title={on ? `${def.name}에게 보냅니다. 눌러서 빼기` : `${def.name}에게도 보내기`}
        onClick={() => toggleAgent(def.id)}
        className={clsx(chip, on ? "bg-raised-2 font-medium text-fg hover:bg-line-2" : chipOff)}
      >
        <AgentTip color={def.color} hollow={!on} />
        {def.name}
      </button>
    );
  });

  return (
    <div role="group" aria-label="받는 에이전트" className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
      {chips.slice(0, -1)}
      {/* 마지막 칩과 ＋는 한 덩어리 — ＋만 홀로 다음 줄로 떨어지지 않게 */}
      <span className="flex items-center gap-1">
        {chips.at(-1)}
        {manage}
      </span>
    </div>
  );
}

/**
 * 동시 전송창 — 화면에서 유일하게 떠 있는 상자.
 * 전송 버튼은 무채색 흰 막대다 — 누가 받는지는 바로 옆의 칩이 이미 말해 주므로 버튼에는 색을 싣지 않는다.
 * hero = 첫 질문 전 화면 가운데, dock = 답변 아래 받침.
 */
export function Composer({ visible, variant = "dock" }: { visible: AgentDef[]; variant?: "hero" | "dock" }) {
  const draft = useApp((s) => s.draft);
  const setDraft = useApp((s) => s.setDraft);
  const conversations = useApp((s) => s.conversations);
  const { broadcast, cancelAll } = useApp.getState();

  const busyIds = visible.filter((a) => isBusy(convOf(conversations, a.id))).map((a) => a.id);
  const idle = visible.filter((a) => !busyIds.includes(a.id));
  const canSend = idle.length > 0 && !!draft.trim();
  const hero = variant === "hero";

  const send = () => {
    const p = draft.trim();
    if (!p || !idle.length) return;
    broadcast(p);
    setDraft("");
    // 첫 질문이면 가운데 전송창이 아래 받침으로 바뀌며 다시 그려진다 — 바로 이어 쓰게 포커스를 옮겨 둔다.
    requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(BROADCAST_INPUT_ID)?.focus()));
  };

  const target = visible.length === 1 ? `${visible[0].name}에게` : "모두에게";

  const actions = (
    <div className="flex shrink-0 items-center gap-1.5">
      {busyIds.length > 0 && (
        <button
          type="button"
          onClick={cancelAll}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-raised-2 px-3 text-[13px] font-medium text-fg hover:bg-line-2"
        >
          <Square className="size-3 fill-current" />
          모두 중지
        </button>
      )}
      <button
        type="button"
        onClick={send}
        disabled={!canSend}
        title={
          !idle.length
            ? visible.length
              ? "모든 에이전트가 응답 중입니다"
              : "받을 에이전트를 먼저 고르세요"
            : `${idle.map((a) => a.name).join(", ")}에게 전송 (Enter)${
                idle.length < visible.length ? "\n응답 중인 에이전트는 건너뜁니다" : ""
              }`
        }
        className={clsx(
          "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md pr-3 pl-2.5 text-[13px] font-semibold tabular-nums transition-colors duration-[120ms]",
          canSend ? "bg-fg text-chassis hover:bg-white" : "cursor-not-allowed bg-raised-2 text-fg-3",
        )}
      >
        <ArrowUp className="size-4" />
        {idle.length > 1 ? `${idle.length}개에 전송` : idle.length === 1 ? `${idle[0].name}에 전송` : "전송"}
      </button>
    </div>
  );

  const card = (
    <div
      className={clsx(
        "rounded-xl bg-raised transition-shadow duration-[120ms]",
        hero
          ? "shadow-[inset_0_0_0_1px_var(--color-line-2),0_16px_40px_rgb(0_0_0/0.35)] focus-within:shadow-[inset_0_0_0_1px_var(--color-line-strong),0_16px_40px_rgb(0_0_0/0.35)]"
          : "shadow-[inset_0_0_0_1px_var(--color-line-2)] focus-within:shadow-[inset_0_0_0_1px_var(--color-line-strong)]",
      )}
    >
      <div className={clsx("px-4", hero ? "pt-4" : "pt-3")}>
        <PromptBox
          id={BROADCAST_INPUT_ID}
          value={draft}
          onChange={setDraft}
          onSubmit={send}
          disabled={!idle.length}
          maxHeight={240}
          ariaLabel="선택한 에이전트 모두에게 질문"
          placeholder={visible.length ? `${target} 질문하기` : "아래에서 답할 에이전트를 고르세요"}
          className={hero ? "min-h-[72px] text-[16px]" : "min-h-6 text-[15px]"}
        />
      </div>

      {hero ? (
        // 가운데 놓일 때: 받는 에이전트가 한 줄을 다 쓰고, 그 아래에 단축키 안내와 전송.
        <div className="px-2.5 pt-3 pb-2.5">
          <Roster />
          <div className="mt-2.5 flex items-center gap-3 pl-2">
            <span className="min-w-0 flex-1 truncate text-xs text-fg-3">Enter 로 전송, Shift+Enter 로 줄바꿈</span>
            {actions}
          </div>
        </div>
      ) : (
        <div className="flex items-end gap-3 px-2.5 pt-2 pb-2.5">
          <Roster />
          {actions}
        </div>
      )}
    </div>
  );

  if (hero) return card;
  return (
    <div className="shrink-0 border-t border-line bg-chassis px-4 py-3">
      <div className="mx-auto w-full max-w-[920px]">{card}</div>
    </div>
  );
}
