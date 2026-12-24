"use client";

import { useEffect, useId, useState } from "react";
import clsx from "clsx";
import { Hourglass, KeyRound, X } from "lucide-react";
import { alertVisible, type AgentAlert } from "@/lib/agentAlerts";
import type { AgentDef } from "@/lib/agents";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { alertLabel, alertTitle } from "./agentAlertText";
import { AgentTip } from "./ui";

// 배지의 글(alertLabel)과 설명(alertTitle)은 순수 함수로 따로 둔다 — 전송창도 여기서 가져다 쓴다.
export { alertLabel, alertTitle };

/**
 * 에이전트 상태 배지 — 로그인이 필요하거나 사용량 한도에 걸린 에이전트를 보내기 전에 알린다 (받는 에이전트 줄과 칸 머리줄).
 * 알리기만 한다: 에이전트를 고르거나 보내는 것은 막지 않고, × 로 닫을 수 있다.
 * 상태는 그림과 글과 옅은 면으로 말한다 (가장자리에 색을 긋지 않는다). 설명("보낼 수는 있지만 실패할 수 있습니다")은 마우스를
 * 올리면 보이는 title 말고도 닫기 단추의 설명(aria-describedby)으로 이어 — 키보드·화면 낭독기로도 닿는다.
 */

/** setTimeout 이 받는 가장 긴 지연 (약 24.8일) — 그보다 먼 시각은 그때 다시 잰다. */
const MAX_DELAY = 2 ** 31 - 1;

/**
 * 지금 보여야 하는 상태 알림 (에이전트 id → 알림). 한도가 풀리는 시각이 지나면 다시 그려 숨긴다.
 * 여러 곳(전송창·칸 머리줄)에서 불러도 같은 스토어 값을 본다.
 */
export function useAgentAlerts(): Record<string, AgentAlert> {
  const alerts = useApp((s) => s.agentAlerts);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // 아직 보이는 알림 가운데 가장 먼저 풀리는 시각에 한 번 다시 그린다 (그 뒤 남은 것으로 다시 잰다).
    const next = Math.min(
      ...Object.values(alerts).map((a) => (a.until !== undefined && a.until > now ? a.until : Infinity)),
    );
    if (!Number.isFinite(next)) return;
    const wait = Math.min(MAX_DELAY, Math.max(0, next - Date.now()) + 50);
    const h = window.setTimeout(() => setNow(Date.now()), wait);
    return () => window.clearTimeout(h);
  }, [alerts, now]);
  return Object.fromEntries(Object.entries(alerts).filter(([, a]) => alertVisible(a, now)));
}

export const AlertIcon = ({ kind, className }: { kind: AgentAlert["kind"]; className?: string }) =>
  kind === "auth" ? <KeyRound aria-hidden className={className} /> : <Hourglass aria-hidden className={className} />;

/**
 * 배지 하나. withName = 에이전트 이름을 앞에 적는다 (전송창 — 칸 머리줄은 이름이 바로 옆에 있어 뺀다).
 * compact = 칸 머리줄용. 좁은 칸(@container/panel)에서는 풀리는 시각을 접어 "한도 초과"만, 더 좁으면 면도 없이 그림만 남긴다
 * (전체 글은 title 에, 닫기는 전송창의 상태 줄에 남는다) — 이름이 밀려 잘리지 않게. 그 사이의 폭에서 다른 조각과
 * 겹쳐 자리가 모자라면 배지의 글이 이름보다 먼저 말줄임된다.
 */
export function AgentAlertBadge({
  def,
  alert,
  withName,
  compact,
}: {
  def: AgentDef;
  alert: AgentAlert;
  withName?: boolean;
  compact?: boolean;
}) {
  const t = useT();
  const descId = useId();
  const label = alertLabel(alert);
  const short = t(alert.kind === "auth" ? "alert.auth" : "alert.limit");
  // 풀리는 시각까지 적은 긴 글인가 — 좁은 칸에서는 짧은 글로, 더 좁으면 그림만 남긴다.
  const long = label !== short;
  return (
    <span
      title={alertTitle(alert)}
      className={clsx(
        "inline-flex h-6 max-w-full items-center gap-1.5 rounded-md bg-warn/10 pl-2 text-xs leading-none whitespace-nowrap",
        // 칸 머리줄: 자리가 모자라면 에이전트 이름보다 배지의 글이 먼저 줄어든다 (그림과 닫기 단추만큼은 남긴다).
        // 줄어드는 몫을 이름과 나누면 이름이 1px 도 안 되게 줄어도 말줄임표가 붙는다 — 그래서 몫을 사실상 배지가 다 가져간다.
        // 가장 좁은 칸에서는 면과 여백을 빼고 그림만 둔다 (받는 에이전트 줄의 조각과 같은 모양).
        compact
          ? "min-w-[52px] shrink-[9999] @max-[400px]/panel:min-w-3 @max-[400px]/panel:shrink-0 @max-[400px]/panel:bg-transparent @max-[400px]/panel:px-0"
          : "min-w-0 shrink-0",
      )}
    >
      {withName && (
        <span className="flex min-w-0 items-center gap-1.5 text-fg">
          <AgentTip color={def.color} size={8} />
          <span className="truncate">{def.name}</span>
        </span>
      )}
      <span className="flex min-w-0 items-center gap-1 text-warn">
        <AlertIcon kind={alert.kind} className="size-3 shrink-0" />
        <span
          className={clsx(
            "truncate",
            compact && (long ? "@max-[720px]/panel:hidden" : "@max-[400px]/panel:sr-only"),
          )}
        >
          {label}
        </span>
        {compact && long && (
          <span className="hidden truncate @max-[720px]/panel:inline @max-[400px]/panel:sr-only">{short}</span>
        )}
      </span>
      {/* 배지의 글은 위에서 읽으니 그 뒤의 설명만 — 닫기 단추가 이 글로 설명된다. */}
      <span id={descId} className="sr-only">
        {[t(alert.kind === "auth" ? "alert.authTitle" : "alert.limitTitle"), alert.message].filter(Boolean).join(" ")}
      </span>
      <button
        type="button"
        aria-label={t("alert.dismiss", { name: def.name })}
        aria-describedby={descId}
        title={t("common.close")}
        onClick={() => useApp.getState().dismissAlert(def.id)}
        className={clsx(
          // 누르는 자리는 24px (배지 높이) — 오른쪽 여백을 단추가 대신해 그림의 자리는 그대로다.
          "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-warn/80 transition-colors duration-[120ms]",
          "hover:bg-warn/15 hover:text-warn",
          compact && "@max-[400px]/panel:hidden",
        )}
      >
        <X aria-hidden className="size-3" />
      </button>
    </span>
  );
}
