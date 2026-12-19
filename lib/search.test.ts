import { describe, expect, it } from "vitest";
import type { ChatMeta } from "./chats";
import { matchChats, mergeHits, splitMatch } from "./search";

const chat = (id: string, over: Partial<ChatMeta> = {}): ChatMeta => ({
  id,
  projectId: "p1",
  title: id,
  createdAt: 0,
  updatedAt: 0,
  lastPrompt: "",
  asks: 1,
  ...over,
});

const chats = [
  chat("a", { title: "릴리스 노트 초안", updatedAt: 10 }),
  chat("b", { title: "배포 체크리스트", lastPrompt: "릴리스 전에 확인할 것을 알려줘", updatedAt: 30, projectId: "p2" }),
  chat("c", { title: "README 요약", updatedAt: 20 }),
  chat("d", { title: "Release plan", updatedAt: 40 }),
];

describe("대화 검색", () => {
  it("빈 검색어는 아무것도 찾지 않는다", () => {
    expect(matchChats(chats, "   ")).toEqual([]);
  });

  it("제목과 마지막 질문에서 찾고, 제목이 맞은 대화를 먼저 놓는다 (모든 프로젝트)", () => {
    const r = matchChats(chats, "릴리스");
    expect(r.map((x) => [x.chat.id, x.where])).toEqual([
      ["a", "title"],
      ["b", "prompt"],
    ]);
    expect(r[1].snippet).toBe("릴리스 전에 확인할 것을 알려줘");
  });

  it("대소문자를 가리지 않고, 같은 종류 안에서는 최근에 질문한 순이다", () => {
    expect(matchChats(chats, "re").map((x) => x.chat.id)).toEqual(["d", "c"]);
    expect(matchChats(chats, "RELEASE").map((x) => x.chat.id)).toEqual(["d"]);
  });

  it("자모로 풀린 한글(NFD)로 저장된 제목도 찾는다", () => {
    const nfd = [chat("n", { title: "한글 제목".normalize("NFD") })];
    expect(matchChats(nfd, "한글").map((x) => x.chat.id)).toEqual(["n"]);
  });

  it("마지막 질문이 길면 일치한 곳 앞뒤만 잘라 보여 준다", () => {
    const long = [chat("x", { title: "t", lastPrompt: `${"가".repeat(100)} 찾는말 ${"나".repeat(100)}` })];
    const [r] = matchChats(long, "찾는말");
    expect(r.snippet!.startsWith("…")).toBe(true);
    expect(r.snippet!.endsWith("…")).toBe(true);
    expect(r.snippet).toContain("찾는말");
    expect(r.snippet!.length).toBeLessThan(100);
  });
});

describe("소문자로 바꾸면 길이가 달라지는 글자", () => {
  it("'İ' 가 앞에 있어도 강조와 잘라 낸 한 줄이 원래 글의 맞는 자리를 가리킨다", () => {
    expect(splitMatch("İstanbul ABC 끝", "abc")).toEqual({ before: "İstanbul ", match: "ABC", after: " 끝" });
    // 그 글자 자체를 찾아도 글자 하나로 강조한다
    expect(splitMatch("xİy", "i̇")).toEqual({ before: "x", match: "İ", after: "y" });
    const prompt = `${"İ".repeat(60)} 찾을말 뒤`;
    const [hit] = matchChats([chat("z", { title: "제목", lastPrompt: prompt })], "찾을말");
    expect(hit.snippet).toBe(`…${"İ".repeat(39)} 찾을말 뒤`); // 앞 40자 = İ 39개 + 띄어쓰기
  });
});

describe("본문 검색 결과 합치기", () => {
  it("본문에서만 찾은 대화를 뒤에 붙이고, 이미 있는 대화에는 찾은 한 줄만 덧붙인다", () => {
    const instant = matchChats(chats, "릴리스");
    const merged = mergeHits(
      instant,
      [
        { id: "c", snippet: "…릴리스 절차는…" },
        { id: "a", snippet: "…본문의 릴리스…" },
        { id: "d", snippet: "…릴리스 계획…" },
      ],
      chats,
    );
    expect(merged.map((x) => [x.chat.id, x.where, x.snippet])).toEqual([
      ["a", "title", "…본문의 릴리스…"],
      ["b", "prompt", "릴리스 전에 확인할 것을 알려줘"],
      // 본문에서만 찾은 것은 최근에 질문한 순
      ["d", "body", "…릴리스 계획…"],
      ["c", "body", "…릴리스 절차는…"],
    ]);
  });

  it("목록에 없는 대화의 결과는 버리고, 같은 대화가 두 번 와도 한 번만 넣는다", () => {
    const merged = mergeHits(
      [],
      [
        { id: "ghost", snippet: "x" },
        { id: "c", snippet: "첫 번째" },
        { id: "c", snippet: "두 번째" },
      ],
      chats,
    );
    expect(merged.map((x) => [x.chat.id, x.snippet])).toEqual([["c", "첫 번째"]]);
  });
});

describe("일치한 곳 나누기", () => {
  it("앞 · 일치 · 뒤로 나눈다 (원문 대소문자 유지)", () => {
    expect(splitMatch("Release Plan 초안", "plan")).toEqual({ before: "Release ", match: "Plan", after: " 초안" });
  });

  it("없으면 null", () => {
    expect(splitMatch("abc", "x")).toBeNull();
    expect(splitMatch("abc", " ")).toBeNull();
  });
});
