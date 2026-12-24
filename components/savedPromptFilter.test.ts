import { describe, expect, it } from "vitest";
import { filterPrompts, slashQuery } from "./savedPromptFilter";

const list = [
  { id: "a", text: "이 폴더의 프로젝트 구조를 설명해줘" },
  { id: "b", text: "README 를 읽고 핵심 기능을 세 줄로 요약해줘" },
  { id: "c", text: "Review the retry logic\nand list the risks" },
];
const ids = (query: string) => filterPrompts(list, query).map((p) => p.id);

describe("filterPrompts", () => {
  it("찾는 말이 비면 전부를 순서 그대로 돌려준다", () => {
    expect(ids("")).toEqual(["a", "b", "c"]);
    expect(ids("   ")).toEqual(["a", "b", "c"]);
  });

  it("새 배열을 돌려준다 (받은 목록을 건드리지 않는다)", () => {
    expect(filterPrompts(list, "")).not.toBe(list);
  });

  it("낱말이 들어 있는 질문만 남긴다", () => {
    expect(ids("구조")).toEqual(["a"]);
    expect(ids("요약")).toEqual(["b"]);
    expect(ids("없는말")).toEqual([]);
  });

  it("띄어 쓴 낱말은 모두 들어 있어야 한다 (순서는 상관없다)", () => {
    expect(ids("요약 README")).toEqual(["b"]);
    expect(ids("구조 요약")).toEqual([]);
  });

  it("대소문자를 가리지 않는다", () => {
    expect(ids("readme")).toEqual(["b"]);
    expect(ids("RETRY")).toEqual(["c"]);
  });

  it("줄이 바뀐 뒤의 글도 찾는다", () => {
    expect(ids("risks")).toEqual(["c"]);
  });

  it("자모가 풀린 글(NFD)로 찾아도 맞는다", () => {
    expect(ids("구조".normalize("NFD"))).toEqual(["a"]);
    expect(filterPrompts([{ text: "요약".normalize("NFD") }], "요약")).toHaveLength(1);
  });
});

describe("slashQuery", () => {
  it("`/` 로 시작하는 한 줄이면 그 뒤의 글이 찾는 말이다", () => {
    expect(slashQuery("/")).toBe("");
    expect(slashQuery("/요약")).toBe("요약");
    expect(slashQuery("/read me")).toBe("read me");
  });

  it("`/` 로 시작하지 않으면 목록을 열지 않는다", () => {
    expect(slashQuery("")).toBeNull();
    expect(slashQuery("요약 /")).toBeNull();
    expect(slashQuery(" /요약")).toBeNull();
  });

  it("여러 줄 입력에서는 열지 않는다", () => {
    expect(slashQuery("/요약\n다음 줄")).toBeNull();
  });
});
