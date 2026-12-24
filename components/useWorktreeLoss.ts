"use client";

import { useEffect, useRef, useState } from "react";
import { workspaceCopies } from "@/lib/bridge";
import { useApp } from "@/lib/store";
import {
  askCopies,
  heldStep,
  lossState,
  targetChatIds,
  worktreeHint,
  type DeleteTarget,
  type WorktreeAnswer,
} from "./chatWorktrees";

/**
 * 디스크의 답을 기다려 주는 한도. 넘기면 "있는지 모름"으로 보고 그렇다고 알린다 — 맡아 둔 지우기는 하지 않고 한 번 더
 * 누르게 한다. 답이 늦게라도 오면 안내는 그 답으로 바뀐다.
 */
const ASK_LIMIT_MS = 1500;

export interface WorktreeLoss {
  /** 지우면 에이전트 작업 폴더와 아직 원래 폴더에 적용하지 않은 변경도 함께 지워진다. */
  found: boolean;
  /** 작업 폴더가 있는지 확인하지 못했다 — 있다면 함께 지워진다. */
  unsure: boolean;
  /**
   * "지우기" 단추가 부른다. 확인이 끝났으면 바로 지운다. 아직이면 답이 올 때까지 맡아 두었다가,
   * 함께 지워지는 것이 없다고 확인되면 이어서 지우고, 있거나 모르면 안내를 보인 채 한 번 더 누르게 한다 —
   * 안내가 붙기 전에 누른 Enter 로 모르고 지우는 일이 없게.
   */
  confirm: (run: () => void) => void;
}

/**
 * 지우기 확인이 열려 있는 동안(enabled), 지우려는 대화들에 에이전트 작업 폴더가 있는지 본다.
 * 메모리에 올라와 있는 대화에서 흔적이 보이면 바로 알고, 아니면 디스크에 한 번 묻는다 — 대화 기록이 남지 않은
 * 사본(칸을 비운 대화)도 거기서 잡힌다. 묻지 못했거나 답이 늦으면 "있는지 모름"으로 알린다.
 */
export function useWorktreeLoss(target: DeleteTarget, enabled: boolean): WorktreeLoss {
  const key = "chatId" in target ? `chat:${target.chatId}` : `project:${target.projectId}`;
  const hint = useApp((s) => (enabled ? worktreeHint(s, target) : "off"));
  const [answer, setAnswer] = useState<WorktreeAnswer | null>(null);

  useEffect(() => {
    if (hint !== "ask") return;
    const stop = askCopies(
      key,
      () => workspaceCopies(targetChatIds(useApp.getState(), target)),
      setAnswer,
      ASK_LIMIT_MS,
    );
    return () => {
      stop();
      setAnswer(null); // 확인을 다시 열면 다시 묻는다 — 그 사이 사본이 생기거나 없어졌을 수 있다
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- target 은 호출할 때마다 새 객체라 key 가 대신한다
  }, [hint, key]);

  const state = lossState(hint, key, answer);
  const { found, unsure, checking } = state;

  // 답을 기다리는 동안 누른 "지우기".
  const held = useRef<(() => void) | null>(null);
  useEffect(() => {
    const step = heldStep(hint, { found, unsure, checking });
    if (step === "wait") return;
    const run = held.current;
    held.current = null;
    if (run && step === "run") run();
  }, [checking, found, unsure, hint]);

  return {
    found,
    unsure,
    confirm: (run) => {
      if (state.checking) held.current = run;
      else run();
    },
  };
}
