import { describe, expect, it } from "vitest";
import { chatTitle, clipPrompt } from "./chats";
import { exportFileName } from "./exportChat";
import { withHistory, type Turn } from "./store";
import { clipText } from "./synthesis";
import { safeSlice, utf8Length } from "./text";

/** 짝 없는 서로게이트가 있는지 — 있으면 백엔드(serde_json)가 IPC 로 받은 글을 거절한다. */
const broken = (s: string) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
const EMOJI = "😀"; // 두 칸(서로게이트 쌍)

describe("서로게이트 쌍을 가르지 않는 자르기", () => {
  it("자르는 곳이 이모지 한가운데면 그 이모지를 뺀다", () => {
    const s = `ab${EMOJI}cd`;
    expect(safeSlice(s, 0, 3)).toBe("ab"); // "ab" + 앞쪽 반
    expect(safeSlice(s, 0, 4)).toBe(`ab${EMOJI}`);
    expect(safeSlice(s, 3)).toBe("cd"); // 뒤쪽 반에서 시작
    expect(safeSlice(s, 2, 4)).toBe(EMOJI);
    expect(safeSlice(s, 0, 99)).toBe(s);
    expect(safeSlice(s, 3, 3)).toBe("");
    for (let i = 0; i <= s.length; i++)
      for (let j = i; j <= s.length; j++) expect(broken(safeSlice(s, i, j))).toBe(false);
  });

  it("앱이 글을 자르는 곳 모두 — 경계에 이모지가 와도 짝 없는 반쪽이 남지 않는다", () => {
    const at = (n: number) => `${"가".repeat(n - 1)}${EMOJI}${"나".repeat(50)}`; // n-1 칸 뒤에 이모지 → n 에서 자르면 반쪽
    expect(broken(clipText(at(100), 100))).toBe(false);
    expect(clipText(at(100), 100)).toContain("52"); // 뺀 길이도 실제로 남긴 만큼으로 센다 (이모지 2칸 + 50)
    expect(broken(chatTitle(at(120)))).toBe(false);
    expect(broken(clipPrompt(at(300)))).toBe(false);
    expect(broken(exportFileName(at(60), 0))).toBe(false);
    // 그대로 JSON 으로 보내도 짝 없는 \ud83d 가 나오지 않는다
    expect(JSON.stringify(chatTitle(at(120)))).not.toMatch(/\\ud8/i);
  });

  it("앞선 문답을 붙일 때 답을 잘라도 반쪽이 남지 않는다 (재시도마다 같은 IPC 오류가 나던 경우)", () => {
    const turn: Turn = {
      id: "t",
      agentId: "copilot",
      prompt: "질문",
      text: EMOJI.repeat(5000),
      activities: [],
      warnings: [],
      stderr: [],
      raw: [],
      status: "done",
      startedAt: 1,
      endedAt: 2,
    };
    for (const max of [1001, 1002, 1003, 7000]) {
      const r = withHistory([turn], "다음", max);
      expect(r.used).toBe(true);
      expect(r.prompt.length).toBeLessThanOrEqual(max);
      expect(broken(r.prompt)).toBe(false);
    }
  });
});

describe("UTF-8 바이트 수", () => {
  it("영문 1, 한글 3, 이모지 4바이트 — TextEncoder 와 같다", () => {
    const s = `abc 가나다 ${EMOJI} é`;
    expect(utf8Length(s)).toBe(new TextEncoder().encode(s).length);
    expect(utf8Length("가".repeat(10))).toBe(30);
    expect(utf8Length(EMOJI)).toBe(4);
  });
});
