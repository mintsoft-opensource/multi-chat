"use client";

import { useEffect, useState } from "react";
import { CircleX, LoaderCircle, TriangleAlert } from "lucide-react";
import { intlLocale, rich, tn, useT } from "@/lib/i18n";
import { runningChatIds, useApp } from "@/lib/store";
import { runningInstallCount, useUpdate } from "@/lib/update";
import { Markdown } from "./Markdown";
import { Button, Dialog } from "./ui";

/** 공개한 날 — 형식이 달라 읽지 못하면 적지 않는다. */
function released(date: string | null): string | null {
  if (!date) return null;
  // 업데이터가 주는 날짜는 "2026-12-18 03:10:00.0 +00:00:00" 꼴일 수 있다 — 앞의 날짜만 읽는다.
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date.trim());
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(date);
  return Number.isNaN(d.getTime()) ? null : new Intl.DateTimeFormat(intlLocale(), { dateStyle: "long" }).format(d);
}

/** 내려받는 동안의 진행 막대 — 무채색. 전체 크기를 모르면 오가는 막대로 "하고 있음"만 알린다. */
function Progress({ ratio }: { ratio: number | null }) {
  const t = useT();
  return (
    <div
      role="progressbar"
      aria-label={t("update.downloadAria")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={ratio == null ? undefined : Math.round(ratio * 100)}
      className="h-1.5 overflow-hidden rounded-full bg-raised-2"
    >
      {ratio == null ? (
        <div className="h-full w-1/3 animate-pulse rounded-full bg-fg-2" />
      ) : (
        <div
          className="h-full rounded-full bg-fg transition-[width] duration-200"
          style={{ width: `${Math.round(ratio * 100)}%` }}
        />
      )}
    </div>
  );
}

/**
 * 새 버전 안내와 설치. 설치하면 앱이 다시 시작되므로, 답변을 받고 있는 대화가 있으면 한 번 더 묻는다.
 * 내려받는 동안 창을 닫아도 설치는 이어지고, 상단 바의 알림이 진행 상태를 보여 준다.
 */
export function UpdateDialog() {
  const t = useT();
  const open = useUpdate((s) => s.dialog);
  const info = useUpdate((s) => s.info);
  const version = useUpdate((s) => s.version);
  const phase = useUpdate((s) => s.phase);
  const progress = useUpdate((s) => s.progress);
  const error = useUpdate((s) => s.error);
  const running = useApp((s) => runningChatIds(s).length);
  // 에이전트 설치도 업데이트하면 끊긴다 — 답변과 같이 알린다.
  const installing = useApp((s) => runningInstallCount(s.installs));
  const [confirming, setConfirming] = useState(false);
  const { openDialog, install } = useUpdate.getState();
  const close = () => openDialog(false);

  // 다시 열면 확인 단계는 처음부터.
  useEffect(() => {
    if (!open) setConfirming(false);
  }, [open]);

  if (!info) return null;
  const busy = phase === "preparing" || phase === "downloading" || phase === "installing";
  const date = released(info.date);
  const start = () => {
    setConfirming(false);
    void install();
  };

  return (
    <Dialog open={open} onClose={close} labelledBy="update-title" className="w-[520px] max-w-full">
      <div className="space-y-4 p-5">
        <div>
          <h2 id="update-title" className="text-[17px] leading-6 font-semibold tracking-[-0.01em] text-fg">
            {rich("update.title", { version: <span className="tabular-nums">{info.version}</span> })}
          </h2>
          <p className="mt-1 text-xs text-fg-3 tabular-nums">
            {t("update.current", { version: version ?? info.currentVersion })}
            {date && t("update.released", { date })}
          </p>
        </div>

        {info.notes?.trim() ? (
          <div className="max-h-64 overflow-y-auto rounded-lg bg-chassis px-4 py-3">
            <div className="[&_.answer]:text-[13.5px] [&_.answer]:leading-[1.7]">
              <Markdown text={info.notes} />
            </div>
          </div>
        ) : (
          <p className="text-[13px] leading-5 text-fg-3">{t("update.noNotes")}</p>
        )}

        {busy ? (
          <div className="space-y-2" aria-live="polite">
            <p className="flex items-center justify-between gap-3 text-[13px] text-fg">
              <span className="flex items-center gap-2">
                <LoaderCircle aria-hidden className="size-4 animate-spin text-fg-2" />
                {phase === "preparing"
                  ? t("update.preparing")
                  : phase === "installing"
                    ? t("update.installing")
                    : t("update.downloading")}
              </span>
              {phase === "downloading" && progress != null && (
                <span className="text-fg-3 tabular-nums">{Math.round(progress * 100)}%</span>
              )}
            </p>
            <Progress ratio={phase === "downloading" ? progress : phase === "installing" ? 1 : null} />
            <p className="text-xs text-fg-3">{t("update.bgNote")}</p>
          </div>
        ) : (
          <>
            {phase === "failed" && (
              <p className="flex items-start gap-2 rounded-lg bg-danger/10 p-3 text-[13px] leading-5 text-danger-fg">
                <CircleX aria-hidden className="mt-0.5 size-4 shrink-0 text-danger" />
                <span className="min-w-0 break-words">{t("update.failed", { error: error ?? "" })}</span>
              </p>
            )}
            {running + installing > 0 ? (
              <div className="flex items-start gap-2 rounded-lg bg-warn/8 p-3 text-[13px] leading-5 text-warn">
                <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                <div className="space-y-1 break-keep">
                  {running > 0 && <p>{tn("update.runningWarn", running)}</p>}
                  {installing > 0 && <p>{tn("update.installsWarn", installing)}</p>}
                </div>
              </div>
            ) : (
              <p className="text-xs leading-[18px] text-fg-3">{t("update.restartNote")}</p>
            )}
          </>
        )}

        {!busy && (
          <div className="flex items-center justify-end gap-2 pt-1">
            {confirming ? (
              <>
                <span className="mr-auto text-[13px] text-fg-2">
                  {installing === 0
                    ? t("update.confirmStop")
                    : running === 0
                      ? t("update.confirmStopInstalls")
                      : t("update.confirmStopAll")}
                </span>
                <Button variant="ghost" onClick={() => setConfirming(false)}>
                  {t("common.cancel")}
                </Button>
                <Button variant="danger" onClick={start} autoFocus>
                  {t("update.stopAndUpdate")}
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" onClick={close}>
                  {t("update.later")}
                </Button>
                <Button
                  variant="primary"
                  data-autofocus
                  onClick={() => (running + installing > 0 ? setConfirming(true) : start())}
                >
                  {phase === "failed" ? t("turn.retry") : t("update.now")}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
