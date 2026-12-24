import { describe, expect, it } from "vitest";
import { alertLabel, alertTitle } from "./agentAlertText";

// 시각은 이 컴퓨터의 시간대로 만든다 — 어느 시간대에서 돌려도 같은 글이 나오게.
const now = new Date(2026, 11, 24, 12, 0).getTime();
const at = now - 60_000;

describe("alertLabel — 에이전트 상태 배지의 글", () => {
  it("로그인이 필요하면 '로그인 필요'", () => {
    expect(alertLabel({ kind: "auth", at }, now)).toBe("로그인 필요");
  });

  it("한도가 오늘 풀리면 시각만 적는다", () => {
    const until = new Date(2026, 11, 24, 19, 4).getTime();
    expect(alertLabel({ kind: "limit", at, until }, now)).toBe("한도 초과 · 오후 7:04 풀림");
  });

  it("한도가 다른 날 풀리면 날짜와 시각을 적는다", () => {
    const until = new Date(2026, 11, 27, 7, 4).getTime();
    expect(alertLabel({ kind: "limit", at, until }, now)).toBe("한도 초과 · 12월 27일 오전 7:04 풀림");
  });

  it("풀리는 시각을 모르면 '한도 초과'만", () => {
    expect(alertLabel({ kind: "limit", at }, now)).toBe("한도 초과");
  });

  it("로그인 알림은 풀리는 시각이 있어도 적지 않는다", () => {
    expect(alertLabel({ kind: "auth", at, until: now + 3_600_000 }, now)).toBe("로그인 필요");
  });
});

describe("alertTitle — 배지에 마우스를 올렸을 때의 설명", () => {
  it("배지 글, 보내기를 막지 않는다는 설명, 근거가 된 오류 글을 줄마다 적는다", () => {
    const lines = alertTitle({ kind: "limit", at, message: "429 Too Many Requests" }, now).split("\n");
    expect(lines[0]).toBe("한도 초과");
    expect(lines[1]).toContain("보낼 수는 있지만");
    expect(lines[2]).toBe("429 Too Many Requests");
  });

  it("오류 글이 없으면 두 줄", () => {
    expect(alertTitle({ kind: "auth", at }, now).split("\n")).toHaveLength(2);
  });
});
