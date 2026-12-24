import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 자주 쓰는 질문 — 모든 프로젝트 공통 목록 (앱 설정과 함께 저장된다).
const { useApp } = await import("./store");
const st = () => useApp.getState();
const texts = () => st().savedPrompts.map((p) => p.text);

let clock = 1_000;
beforeEach(() => {
  clock = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  useApp.setState({ savedPrompts: [], toasts: [] });
});
afterEach(() => vi.restoreAllMocks());

describe("savedPrompts", () => {
  it("저장하면 맨 앞에 붙고, 앞뒤 공백은 뗀다. 빈 글은 저장하지 않는다", () => {
    st().savePrompt("  프로젝트 구조를 분석해 줘 \n");
    clock++;
    st().savePrompt("diff 를 리뷰해 줘");
    st().savePrompt("   ");
    expect(texts()).toEqual(["diff 를 리뷰해 줘", "프로젝트 구조를 분석해 줘"]);
    expect(st().savedPrompts[1]).toEqual({ id: expect.any(String), text: "프로젝트 구조를 분석해 줘", createdAt: 1_000 });
    expect(st().toasts.at(-1)).toMatchObject({ text: "자주 쓰는 질문에 저장했습니다", tone: "ok" });
  });

  it("같은 글을 다시 저장하면 하나로 합치고 맨 앞으로 올린다", () => {
    st().savePrompt("A");
    clock++;
    st().savePrompt("B");
    clock++;
    const id = st().savedPrompts.find((p) => p.text === "A")!.id;
    st().savePrompt(" A ");
    expect(texts()).toEqual(["A", "B"]);
    expect(st().savedPrompts[0].id).toBe(id);
    expect(st().toasts.at(-1)?.text).toBe("이미 저장한 질문입니다. 목록 맨 앞으로 올렸습니다");
  });

  it("넣으면(useSavedPrompt) 쓴 시각을 남기고 글을 돌려준다 — 최근 쓴 것이 앞", () => {
    st().savePrompt("A");
    clock++;
    st().savePrompt("B");
    clock++;
    const a = st().savedPrompts.find((p) => p.text === "A")!;
    expect(st().useSavedPrompt(a.id)).toBe("A");
    expect(st().savedPrompts[0]).toEqual({ ...a, usedAt: clock });
    expect(texts()).toEqual(["A", "B"]);
    expect(st().useSavedPrompt("missing")).toBeNull();
  });

  it("지우기", () => {
    st().savePrompt("A");
    st().savePrompt("B");
    st().deleteSavedPrompt(st().savedPrompts.find((p) => p.text === "A")!.id);
    expect(texts()).toEqual(["B"]);
    st().deleteSavedPrompt("missing");
    expect(texts()).toEqual(["B"]);
  });

  it("최대 100개 — 넘으면 가장 오래 쓰지 않은 것부터 뺀다", () => {
    for (let i = 0; i < 100; i++) {
      st().savePrompt(`q${i}`);
      clock++;
    }
    // 가장 먼저 저장한 q0 을 써서 앞으로 올리면, 넘칠 때 q1 이 빠진다
    st().useSavedPrompt(st().savedPrompts.find((p) => p.text === "q0")!.id);
    clock++;
    st().savePrompt("new");
    expect(st().savedPrompts).toHaveLength(100);
    expect(texts()[0]).toBe("new");
    expect(texts()[1]).toBe("q0");
    expect(texts()).not.toContain("q1");
    expect(texts().at(-1)).toBe("q2");
  });
});
