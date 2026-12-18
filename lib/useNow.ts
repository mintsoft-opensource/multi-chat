"use client";

import { useEffect, useState } from "react";

/** `active` 동안 주기적으로 현재 시각을 돌려준다 (경과 시간 표시용). */
export function useNow(active: boolean, intervalMs = 200) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const h = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(h);
  }, [active, intervalMs]);
  return active ? now : Date.now();
}

export const fmtSec = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`);
