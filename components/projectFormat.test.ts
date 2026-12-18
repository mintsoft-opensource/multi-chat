import { describe, expect, it } from "vitest";
import { monogram, oneLine, relativeTime, shortPath } from "./projectFormat";

describe("shortPath", () => {
  it("짧은 경로는 그대로 둔다", () => {
    expect(shortPath("C:\\demo\\multi-chat")).toBe("C:\\demo\\multi-chat");
  });
  it("긴 경로는 드라이브와 끝쪽 폴더를 남기고 가운데를 줄인다", () => {
    expect(shortPath("D:\\workspace\\opensource\\dashboard", 28)).toBe("D:\\…\\opensource\\dashboard");
    expect(shortPath("D:\\workspace\\opensource\\dashboard", 18)).toBe("D:\\…\\dashboard");
  });
  it("마지막 폴더는 길어도 남긴다", () => {
    expect(shortPath("C:\\a\\b\\a-very-long-project-folder-name", 12)).toBe("C:\\…\\a-very-long-project-folder-name");
  });
  it("유닉스 경로와 UNC 경로", () => {
    expect(shortPath("/home/someone/work/apps/dashboard", 20)).toBe("/…/apps/dashboard");
    expect(shortPath("\\\\server\\share\\team\\projects\\dashboard", 28)).toBe("\\\\server\\share\\…\\dashboard");
  });
  it("줄일 단계가 없으면 그대로 돌려준다", () => {
    const p = "C:\\a-single-folder-with-a-very-long-name";
    expect(shortPath(p, 10)).toBe(p);
    expect(shortPath("", 10)).toBe("");
  });
});

describe("monogram", () => {
  it("낱말이 둘 이상이면 머리글자 둘", () => {
    expect(monogram("multi-chat")).toBe("mc");
    expect(monogram("api_server v2")).toBe("as");
  });
  it("한 낱말이면 앞 두 글자, 한글도 글자 단위로", () => {
    expect(monogram("dashboard")).toBe("da");
    expect(monogram("대시보드")).toBe("대시");
    expect(monogram("x")).toBe("x");
  });
  it("비어 있으면 물음표", () => {
    expect(monogram("  ")).toBe("?");
  });
});

describe("relativeTime", () => {
  const now = new Date(2026, 11, 18, 16, 0, 0).getTime();
  it("분·시간·일 단위로 내림한다", () => {
    expect(relativeTime(now - 20_000, now)).toBe("방금");
    expect(relativeTime(now - 3 * 60_000, now)).toBe("3분 전");
    expect(relativeTime(now - 2 * 3_600_000 - 5, now)).toBe("2시간 전");
    expect(relativeTime(now - 3 * 86_400_000, now)).toBe("3일 전");
  });
  it("시계가 어긋나 미래로 보여도 방금으로 적는다", () => {
    expect(relativeTime(now + 5_000, now)).toBe("방금");
  });
  it("일주일이 넘으면 날짜", () => {
    expect(relativeTime(new Date(2026, 10, 30, 9).getTime(), now)).toBe("11월 30일");
  });
});

describe("oneLine", () => {
  it("줄바꿈과 연속 공백을 한 칸으로 접고 길면 자른다", () => {
    expect(oneLine("첫 줄\n\n  둘째 줄 ")).toBe("첫 줄 둘째 줄");
    expect(oneLine("가".repeat(10), 4)).toBe("가가가가…");
  });
});

describe("글자 단위 처리", () => {
  it("자모로 풀린(NFD) 한글 이름도 두 글자로", () => {
    expect(monogram("대시보드".normalize("NFD"))).toBe("대시");
  });
  it("이모지를 반으로 자르지 않는다", () => {
    const out = oneLine("가".repeat(3) + "👍🏽" + "나".repeat(3), 4);
    expect(out).toBe("가가가👍🏽…");
    expect(out.includes("\uFFFD")).toBe(false);
  });
  it("아주 긴 질문도 앞부분만 본다", () => {
    expect(oneLine("x".repeat(200_000), 10)).toBe("xxxxxxxxxx…");
  });
});

describe("공백이 많은 질문", () => {
  it("앞이 빈 줄뿐이어도 내용을 보여 준다", () => {
    expect(oneLine("\n".repeat(500) + "질문")).toBe("질문");
  });
  it("뒤를 못 봤으면 말줄임표를 붙인다", () => {
    expect(oneLine("a" + " ".repeat(1000) + "b", 10)).toBe("a…");
  });
});
