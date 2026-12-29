import { describe, expect, it } from "vitest";
import type { FileChange } from "@/lib/store";
import { changeMatrix } from "./changeMatrix";

const file = (path: string, blob?: string, over: Partial<FileChange> = {}): FileChange => ({
  path,
  status: "M",
  added: 1,
  removed: 1,
  ...(blob ? { blob } : {}),
  ...over,
});
const gone = (path: string) => file(path, undefined, { status: "D" });
const matrix = (columns: Record<string, FileChange[]>) =>
  changeMatrix(Object.entries(columns).map(([agentId, files]) => ({ agentId, files })));

describe("changeMatrix", () => {
  it("결과가 갈린 파일, 결과가 같은 파일, 하나만 바꾼 파일 순으로 두고 그 안에서는 경로 순이다", () => {
    const rows = matrix({
      claude: [file("only-claude"), file("z-same", "1"), file("z", "1"), file("b", "1")],
      codex: [file("b", "2"), file("z", "2"), file("z-same", "1"), file("a-only-codex")],
    });
    expect(rows.map((r) => [r.path, r.touched.join(), r.same])).toEqual([
      ["b", "claude,codex", false],
      ["z", "claude,codex", false],
      ["z-same", "claude,codex", true],
      ["a-only-codex", "codex", null],
      ["only-claude", "claude", null],
    ]);
    expect(rows[3].cells.claude).toBeUndefined();
  });

  it("셋 가운데 하나라도 다르면 다르고, 모두 지웠으면 같다", () => {
    expect(matrix({ a: [file("x", "1")], b: [file("x", "1")], c: [file("x", "2")] })[0].same).toBe(false);
    expect(matrix({ a: [gone("x")], b: [gone("x")] })[0].same).toBe(true);
    expect(matrix({ a: [gone("x")], b: [file("x", "1")] })[0].same).toBe(false);
  });

  it("내용 값이 없는 예전 기록이 섞이면 같은지 모른다고 한다", () => {
    expect(matrix({ a: [file("x")], b: [file("x", "1")] })[0].same).toBeNull();
    expect(matrix({ a: [file("x")], b: [file("x")] })[0].same).toBeNull();
  });

  it("이름을 바꾼 파일은 새 경로의 줄에 두고, 바뀐 것이 없으면 비어 있다", () => {
    const renamed = file("new", "1", { status: "R", oldPath: "old" });
    expect(matrix({ a: [renamed], b: [file("old", "2")] }).map((r) => r.path)).toEqual(["new", "old"]);
    expect(matrix({ a: [], b: [] })).toEqual([]);
  });
});
