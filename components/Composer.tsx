"use client";

import type { ClipboardEvent } from "react";
import clsx from "clsx";
import { ArrowUp, LoaderCircle, Paperclip, Plus, Square } from "lucide-react";
import type { AgentDef } from "@/lib/agents";
import { MAX_ATTACHMENTS } from "@/lib/attachments";
import { pickFiles } from "@/lib/bridge";
import { useT } from "@/lib/i18n";
import { convOf, isBusy, useAgents, useApp, useEnabledAgents } from "@/lib/store";
import { AttachmentChip, pastedImageExt } from "./Attachments";
import { PromptBox } from "./PromptBox";
import { AgentTip, IconButton } from "./ui";

export const BROADCAST_INPUT_ID = "broadcast-input";

const chip =
  "flex h-7 shrink-0 items-center gap-1.5 rounded-md pr-2.5 pl-2 text-[13px] transition-colors duration-[120ms]";
const chipOff = "text-fg-3 hover:bg-raised-2/70 hover:text-fg";

/**
 * 받는 에이전트 고르기. "누구에게 보내는가"는 보내는 자리에서 정한다.
 * 이 줄에는 지금 바로 답할 수 있는(설치된) 에이전트만 둔다 — 켜고 끄는 것과 설치하는 것이 한 줄에 섞이지 않게.
 * 설치·추가는 끝의 "에이전트 추가" 하나로 들어가고(설정의 에이전트 목록), 설치가 돌고 있으면 그 자리가 진행 상태를 알린다.
 */
function Roster() {
  const t = useT();
  const agents = useEnabledAgents();
  const all = useAgents();
  const statuses = useApp((s) => s.statuses);
  const selected = useApp((s) => s.selected);
  const installs = useApp((s) => s.installs);
  const { toggleAgent, openInstall, openSettings } = useApp.getState();
  const usable = agents.filter((a) => statuses[a.id]?.installed !== false);
  const installing = all.filter((a) => installs[a.id]?.status === "running");

  const manage = installing.length ? (
    <button
      type="button"
      title={t("composer.installingTitle", { names: installing.map((a) => a.name).join(", ") })}
      // 하나면 그 설치 창으로, 여럿이면 목록으로.
      onClick={() => (installing.length === 1 ? openInstall(installing[0].id) : openSettings("agents"))}
      className={clsx(chip, chipOff)}
    >
      <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
      {installing.length === 1
        ? t("composer.installingOne", { name: installing[0].name })
        : t("composer.installingMany", { n: installing.length })}
    </button>
  ) : (
    <button
      type="button"
      title={t("composer.addTitle")}
      onClick={() => openSettings("agents")}
      className={clsx(chip, chipOff)}
    >
      <Plus aria-hidden className="size-3.5" />
      {t("composer.add")}
    </button>
  );

  const chips = usable.map((def) => {
    const on = selected.includes(def.id);
    return (
      <button
        key={def.id}
        type="button"
        role="switch"
        aria-checked={on}
        title={on ? t("composer.chipOn", { name: def.name }) : t("composer.chipOff", { name: def.name })}
        onClick={() => toggleAgent(def.id)}
        className={clsx(chip, on ? "bg-raised-2 font-medium text-fg hover:bg-line-2" : chipOff)}
      >
        <AgentTip color={def.color} hollow={!on} />
        {def.name}
      </button>
    );
  });

  return (
    <div
      role="group"
      aria-label={t("composer.recipients")}
      className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
    >
      {chips.slice(0, -1)}
      {/* 마지막 칩과 "에이전트 추가"는 한 덩어리 — 추가만 홀로 다음 줄로 떨어지지 않게 */}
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
 * 첨부(파일·이미지)는 전송 옆 클립 단추·붙여넣기·창에 끌어다 놓기로 넣고, 입력 글 바로 아래에 칩으로 쌓인다.
 */
export function Composer({ visible, variant = "dock" }: { visible: AgentDef[]; variant?: "hero" | "dock" }) {
  const t = useT();
  const draft = useApp((s) => s.draft);
  const setDraft = useApp((s) => s.setDraft);
  const conversations = useApp((s) => s.conversations);
  // 앱 업데이트를 받는 중이면 곧 앱이 다시 시작된다 — 새 질문은 받지 않고 그 이유를 전송창에 적는다.
  const updating = useApp((s) => s.updating);
  const attachments = useApp((s) => s.attachments);
  const { broadcast, cancelAll, attachPaths, attachPasted, removeAttachment } = useApp.getState();

  const busyIds = visible.filter((a) => isBusy(convOf(conversations, a.id))).map((a) => a.id);
  const idle = visible.filter((a) => !busyIds.includes(a.id));
  const canSend = idle.length > 0 && !!draft.trim() && !updating;
  const hero = variant === "hero";
  const full = attachments.length >= MAX_ATTACHMENTS;

  const attach = async () => {
    try {
      const paths = await pickFiles();
      // 넘치거나 복사하지 못한 파일은 스토어가 알린다.
      if (paths.length) await attachPaths(paths);
    } catch (err) {
      // 파일 고르는 창 자체를 열지 못한 경우.
      const text = t("attach.failed", { error: String(err) });
      useApp.setState((st) => ({ toasts: [...st.toasts, { id: `${Date.now()}`, text, tone: "danger" }] }));
    }
    document.getElementById(BROADCAST_INPUT_ID)?.focus();
  };

  /** 클립보드의 이미지는 첨부로 받는다. 글이 함께 든 복사(표·문서)는 글을 붙여넣는 쪽이 뜻에 맞아 그대로 둔다. */
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const images = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (!images.length || e.clipboardData.getData("text/plain").trim()) return;
    e.preventDefault();
    void (async () => {
      // 차례로 넣는다 — 한도(MAX_ATTACHMENTS)를 넘는 것은 스토어가 알리고 받지 않는다.
      for (const f of images) await attachPasted(new Uint8Array(await f.arrayBuffer()), pastedImageExt(f.type));
    })();
  };

  const send = () => {
    const p = draft.trim();
    if (!p || !idle.length) return;
    // 한 곳에도 보내지 못했으면(길이 초과 등 — 이유는 알림으로) 쓰던 글을 그대로 둔다.
    if (!broadcast(p)) return;
    setDraft("");
    // 첫 질문이면 가운데 전송창이 아래 받침으로 바뀌며 다시 그려진다 — 바로 이어 쓰게 포커스를 옮겨 둔다.
    requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(BROADCAST_INPUT_ID)?.focus()));
  };

  const actions = (
    <div className="flex shrink-0 items-center gap-1.5">
      <IconButton
        label={full ? t("attach.full", { max: MAX_ATTACHMENTS }) : t("attach.buttonTitle")}
        aria-label={t("attach.button")}
        disabled={full}
        onClick={() => void attach()}
        className="size-8"
      >
        <Paperclip />
      </IconButton>
      {busyIds.length > 0 && (
        <button
          type="button"
          onClick={cancelAll}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-raised-2 px-3 text-[13px] font-medium text-fg hover:bg-line-2"
        >
          <Square className="size-3 fill-current" />
          {t("composer.stopAll")}
        </button>
      )}
      <button
        type="button"
        onClick={send}
        disabled={!canSend}
        title={
          updating
            ? t("composer.updating")
            : !idle.length
              ? visible.length
                ? t("composer.allBusy")
                : t("composer.pickFirst")
              : !draft.trim() && attachments.length
                ? t("attach.needText")
                : t("composer.sendTitle", { names: idle.map((a) => a.name).join(", ") }) +
                  (idle.length < visible.length ? `\n${t("composer.skipBusy")}` : "")
        }
        className={clsx(
          "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md pr-3 pl-2.5 text-[13px] font-semibold tabular-nums transition-colors duration-[120ms]",
          canSend ? "bg-fg text-chassis hover:bg-white" : "cursor-not-allowed bg-raised-2 text-fg-3",
        )}
      >
        <ArrowUp className="size-4" />
        {idle.length > 1
          ? t("composer.sendMany", { n: idle.length })
          : idle.length === 1
            ? t("composer.sendOne", { name: idle[0].name })
            : t("composer.send")}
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
          onPaste={onPaste}
          disabled={!idle.length || updating}
          maxHeight={240}
          ariaLabel={t("composer.ariaAsk")}
          placeholder={
            visible.length === 1
              ? t("composer.askOne", { name: visible[0].name })
              : visible.length
                ? t("composer.askAll")
                : t("composer.pickBelow")
          }
          className={hero ? "min-h-[72px] text-[16px]" : "min-h-6 text-[15px]"}
        />
      </div>

      {attachments.length > 0 && (
        <ul aria-label={t("attach.listAria")} className="flex flex-wrap items-center gap-1.5 px-4 pt-2.5">
          {attachments.map((a) => (
            <li key={a.path} className="flex max-w-full min-w-0">
              <AttachmentChip item={a} tone="raised-2" onRemove={() => removeAttachment(a.path)} />
            </li>
          ))}
          {/* 한도에 닿으면 왜 더 못 넣는지 칩 옆에 적는다 (클립 단추도 그때 꺼진다). */}
          {full && <li className="pl-1 text-xs text-fg-3">{t("attach.full", { max: MAX_ATTACHMENTS })}</li>}
        </ul>
      )}

      {updating && (
        <p role="status" className="flex items-center gap-1.5 px-4 pt-2 text-xs text-fg-2">
          <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin text-fg-3" />
          {t("composer.updating")}
        </p>
      )}

      {hero ? (
        // 가운데 놓일 때: 받는 에이전트가 한 줄을 다 쓰고, 그 아래에 단축키 안내와 전송.
        <div className="px-2.5 pt-3 pb-2.5">
          <Roster />
          <div className="mt-2.5 flex items-center gap-3 pl-2">
            <span className="min-w-0 flex-1 truncate text-xs text-fg-3">{t("composer.hint")}</span>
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
