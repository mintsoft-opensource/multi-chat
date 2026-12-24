"use client";

import clsx from "clsx";
import { useT } from "@/lib/i18n";
import type { WorktreeLoss } from "./useWorktreeLoss";

/**
 * 지우기 확인 문구 끝에 붙는 한 줄 — 에이전트 작업 폴더와 아직 적용하지 않은 변경도 함께 지워진다는 안내
 * (있는지 확인하지 못했으면 "있다면 함께 지워진다").
 * 디스크에 물어야 아는 대화는 답이 온 뒤에 붙으므로, 자리는 처음부터 두고(aria-live) 늦게 붙어도 화면 읽기 도구가 알리게 한다.
 * 앞의 빈칸은 확인 묶음의 설명(aria-describedby)으로 이어 읽힐 때 앞 문장과 붙지 않게 하는 것이다.
 */
export function WorktreeLossNote({ loss, className }: { loss: WorktreeLoss; className?: string }) {
  const t = useT();
  const text = loss.found ? t("common.worktreesDeleted") : loss.unsure ? t("common.worktreesMaybeDeleted") : null;
  return (
    <span aria-live="polite" className={clsx(text && "mt-1 block", className)}>
      {text && ` ${text}`}
    </span>
  );
}
