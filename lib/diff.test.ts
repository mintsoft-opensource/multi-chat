import { describe, expect, it } from "vitest";
import { DIFF_MAX_CHARS, diffAnswers, type DiffRow, type DiffSeg } from "./diff";

const text = (segs: DiffSeg[] | null) => (segs ?? []).map((s) => s.text).join("");
const marked = (segs: DiffSeg[] | null) =>
  (segs ?? [])
    .filter((s) => s.mark)
    .map((s) => s.text)
    .join("|");
const diffRows = (rows: DiffRow[]) => rows.filter((r) => r.kind === "diff");

describe("답변 차이", () => {
  it("같은 답변은 모두 같은 줄이고 겹침이 100% 다", () => {
    const d = diffAnswers("첫 줄\n\n둘째 줄", "첫 줄\n\n둘째 줄");
    expect(d.rows.every((r) => r.kind === "same")).toBe(true);
    expect(d.stats).toMatchObject({ same: 2, changed: 0, leftOnly: 0, rightOnly: 0, similarity: 1 });
    expect(d.clipped).toBe(false);
  });

  it("줄바꿈 방식과 줄 끝 공백이 달라도 같은 줄로 본다", () => {
    const d = diffAnswers("a b  \r\nc", "a b\nc\n\n");
    expect(d.rows.map((r) => r.kind)).toEqual(["same", "same"]);
  });

  it("비슷한 줄은 짝을 지어 다른 낱말만 표시한다", () => {
    const d = diffAnswers("테스트는 npm test 로 실행합니다", "테스트는 npx vitest 로 실행합니다");
    expect(d.rows).toHaveLength(1);
    const [row] = d.rows;
    expect(row.kind).toBe("diff");
    expect(text(row.left)).toBe("테스트는 npm test 로 실행합니다");
    expect(text(row.right)).toBe("테스트는 npx vitest 로 실행합니다");
    expect(marked(row.left)).toBe("npm test");
    expect(marked(row.right)).toBe("npx vitest");
    expect(d.stats).toMatchObject({ same: 0, changed: 1, leftOnly: 0, rightOnly: 0 });
    expect(d.stats.similarity).toBeGreaterThan(0.5);
    expect(d.stats.similarity).toBeLessThan(1);
  });

  it("한글은 글자가 아니라 어절 단위로 표시한다", () => {
    const d = diffAnswers("이 프로젝트는 서버를 먼저 띄웁니다", "이 프로그램은 서버를 먼저 띄웁니다");
    expect(marked(d.rows[0].left)).toBe("프로젝트는");
    expect(marked(d.rows[0].right)).toBe("프로그램은");
  });

  it("전혀 다른 줄은 짝짓지 않고 줄 전체를 한쪽에만 있는 것으로 나란히 놓는다", () => {
    const d = diffAnswers("고양이는 낮잠을 잔다\n강아지는 산책한다", "배포는 금요일에 한다");
    const rows = diffRows(d.rows);
    expect(rows).toHaveLength(2);
    expect(text(rows[0].left)).toBe("고양이는 낮잠을 잔다");
    expect(rows[0].left?.every((s) => s.mark)).toBe(true);
    expect(text(rows[0].right)).toBe("배포는 금요일에 한다");
    expect(rows[0].right?.every((s) => s.mark)).toBe(true);
    // 오른쪽에는 맞는 줄이 없다
    expect(text(rows[1].left)).toBe("강아지는 산책한다");
    expect(rows[1].right).toBeNull();
    expect(d.stats).toMatchObject({ same: 0, changed: 0, leftOnly: 2, rightOnly: 1, similarity: 0 });
  });

  it("같은 줄 사이에 낀 다른 구간만 다르다고 표시한다", () => {
    const left = ["# 요약", "서버는 3000 포트를 씁니다", "끝"].join("\n");
    const right = ["# 요약", "서버는 8080 포트를 씁니다", "추가 설명 한 줄", "끝"].join("\n");
    const d = diffAnswers(left, right);
    expect(d.rows.map((r) => r.kind)).toEqual(["same", "diff", "diff", "same"]);
    expect(marked(d.rows[1].left)).toBe("3000");
    expect(marked(d.rows[1].right)).toBe("8080");
    expect(d.rows[2].left).toBeNull();
    expect(text(d.rows[2].right)).toBe("추가 설명 한 줄");
    expect(d.stats).toMatchObject({ same: 2, changed: 1, leftOnly: 0, rightOnly: 1 });
  });

  it("짝은 순서를 지킨다 — 뒤 줄이 앞 줄과 엇갈려 짝지어지지 않는다", () => {
    const left = "alpha beta gamma delta\none two three four";
    const right = "one two three five\nalpha beta gamma epsilon";
    const d = diffAnswers(left, right);
    // 엇갈린 두 쌍 중 하나만 짝이 되고, 나머지는 한쪽에만 있는 줄로 남는다.
    expect(d.stats.changed).toBe(1);
    expect(d.stats.leftOnly).toBe(1);
    expect(d.stats.rightOnly).toBe(1);
  });

  it("표시된 낱말 사이의 공백은 표시에 포함해 끊기지 않게 한다", () => {
    const d = diffAnswers("결과는 빨간 사과 두 개 입니다 정말로", "결과는 파란 포도 세 송이 입니다 정말로");
    expect(marked(d.rows[0].left)).toBe("빨간 사과 두 개");
    expect(marked(d.rows[0].right)).toBe("파란 포도 세 송이");
  });

  it("한쪽이 비어 있으면 다른 쪽 줄이 모두 그쪽에만 있다", () => {
    const d = diffAnswers("", "한 줄\n두 줄");
    expect(d.rows).toHaveLength(2);
    expect(d.rows.every((r) => r.left === null && r.right !== null)).toBe(true);
    expect(d.stats).toMatchObject({ leftOnly: 0, rightOnly: 2, similarity: 0 });
    expect(diffAnswers("", "").stats.similarity).toBe(1);
  });

  it("빈 줄은 줄 수에 세지 않는다", () => {
    const d = diffAnswers("가\n\n나", "가\n\n다른 내용입니다");
    expect(d.stats.same).toBe(1);
  });

  it("너무 긴 답변은 앞부분만 비교하고 잘랐다고 알린다", () => {
    const long = "줄입니다\n".repeat(DIFF_MAX_CHARS / 4);
    const d = diffAnswers(long, "줄입니다");
    expect(d.clipped).toBe(true);
    expect(d.rows.length).toBeLessThan(DIFF_MAX_CHARS);
  });

  it("아주 긴 한 줄끼리 짝지어지면 낱말 비교를 건너뛰고 줄 전체를 표시한다 (화면이 멈추지 않게)", () => {
    const words = (seed: number) => Array.from({ length: 6000 }, (_, i) => `w${(i * seed) % 997}`).join(" ");
    const a = `공통 머리 ${words(7)}`;
    const b = `공통 머리 ${words(13)}`;
    const started = Date.now();
    const d = diffAnswers(a, b);
    expect(Date.now() - started).toBeLessThan(2000);
    const [row] = diffRows(d.rows);
    expect(row.left).toEqual([{ text: a, mark: true }]);
    expect(row.right).toEqual([{ text: b, mark: true }]);
    expect(d.stats.changed).toBe(1);
  });

  it("편집 거리가 한도를 넘는 짝도 줄 전체 표시로 물러선다", () => {
    const a = Array.from({ length: 900 }, (_, i) => `a${i}`).join(" ");
    const b = Array.from({ length: 900 }, (_, i) => (i % 2 ? `a${i}` : `b${i}`)).join(" ");
    const [row] = diffRows(diffAnswers(a, b).rows);
    expect(row.left).toEqual([{ text: a, mark: true }]);
    // 짧은 줄은 예전처럼 낱말 단위
    const [small] = diffRows(diffAnswers("하나 둘 셋 넷", "하나 둘 삼 넷").rows);
    expect(marked(small.left)).toBe("셋");
  });
});
