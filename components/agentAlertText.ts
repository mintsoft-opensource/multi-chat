import type { AgentAlert } from "@/lib/agentAlerts";
import { t } from "@/lib/i18n";
import { shortTime } from "./projectFormat";

/** 에이전트 상태 배지의 글 — 화면(AgentAlertBadge·Composer)이 쓰는 순수 함수. now 는 '오늘'의 기준 (테스트가 넘긴다). */

/**
 * 배지에 적는 글: "로그인 필요" · "한도 초과 · 12월 27일 오전 7:04 풀림" (풀리는 시각을 모르면 "한도 초과").
 * 풀리는 때가 오늘이면 시각만 적는다 ("한도 초과 · 오후 7:04 풀림").
 */
export function alertLabel(alert: AgentAlert, now = Date.now()): string {
  if (alert.kind === "auth") return t("alert.auth");
  return alert.until !== undefined ? t("alert.limitUntil", { time: shortTime(alert.until, now) }) : t("alert.limit");
}

/** 마우스를 올리면 보이는 설명 — 막지 않는다는 것과, 그렇게 본 근거(오류 글 한 줄). */
export function alertTitle(alert: AgentAlert, now = Date.now()): string {
  const lines = [alertLabel(alert, now), t(alert.kind === "auth" ? "alert.authTitle" : "alert.limitTitle")];
  if (alert.message) lines.push(alert.message);
  return lines.join("\n");
}
