"use client";

import clsx from "clsx";
import { MessagesSquare } from "lucide-react";
import { relocalize, useT, type MessageKey } from "@/lib/i18n";

/**
 * 질문 번호표 (R1, R2 …) — 동시 질문마다 하나씩 붙는 번호. "R3 답변 서로 검토"나 완료 알림의 "R3"이
 * 어느 질문인지 화면에서 찾을 수 있게 질문 띠와 칸 안의 질문 줄에 적는다. 무채색 조각이다.
 */
export function RoundTag({ seq, className }: { seq: number; className?: string }) {
  const t = useT();
  const title = t("round.tagTitle", { n: seq });
  return (
    <span
      title={title}
      className={clsx(
        "inline-flex h-[18px] shrink-0 items-center rounded bg-raised px-1 text-xs leading-none font-medium tracking-normal text-fg-2 tabular-nums",
        className,
      )}
    >
      <span aria-hidden>R{seq}</span>
      <span className="sr-only">{title}</span>
    </span>
  );
}

/** 질문 띠 둘째 줄의 단추 (차이 보기 · 합쳐 정리하기 · 서로 검토시키기 · 테스트 실행) — 글과 그림만 있는 조용한 단추. */
export const stripButton =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] transition-colors duration-[120ms] [&_svg]:size-3.5";
export const stripOn = "text-fg-2 hover:bg-raised hover:text-fg";
export const stripOff = "cursor-not-allowed text-fg-4";

/** 서로 검토의 표시 — 질문 띠의 단추, 검토 질문의 머리, 칸 안의 검토 요청 줄이 같은 그림을 쓴다. */
export const ReviewIcon = MessagesSquare;

/** 검토 라운드의 이름("R3 답변 서로 검토")은 만든 때의 언어로 저장된다 — 지금 언어로 옮겨 보인다. */
const REVIEW_ROUND_KEYS: readonly MessageKey[] = ["review.roundLabel"];
export const roundTitle = (round: { kind?: "review"; prompt: string }) =>
  round.kind === "review" ? relocalize(round.prompt, REVIEW_ROUND_KEYS) : round.prompt;

/** 앱이 붙인 표시말(합쳐 정리하기·서로 검토) — 저장된 대화를 다른 언어로 열어도 지금 언어로 보이게 한다. */
const LABEL_KEYS: readonly MessageKey[] = ["review.labelOwn", "review.labelAll", "synth.labelOwn", "synth.labelAll"];
export const turnLabel = (label: string) => relocalize(label, LABEL_KEYS);
