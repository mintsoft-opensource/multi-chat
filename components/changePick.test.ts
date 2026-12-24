import { describe, expect, it } from "vitest";
import type { FileChange } from "@/lib/store";
import { applyProgress, chosenPaths, offOf, pickKey, setOff, toggleOff, type PickMemory } from "./changePick";

const file = (path: string): FileChange => ({ path, status: "M", added: 1, removed: 0 });
const files = [file("src/a.ts"), file("src/b.ts"), file(".omc/state.json")];

describe("applyProgress — 적용한 파일과 남은 파일", () => {
  it("적용한 것이 없으면 전부 남는다", () => {
    const p = applyProgress({ files });
    expect(p).toMatchObject({ total: 3, done: 0, rest: ["src/a.ts", "src/b.ts", ".omc/state.json"] });
    expect(p.applied.size).toBe(0);
  });

  it("일부만 적용한 기록은 적용한 경로만 센다 — 적용 시각이 있어도 전부 적용으로 읽지 않는다", () => {
    const p = applyProgress({ files, applied: ["src/b.ts"], appliedAt: 1_700_000_000_000 });
    expect(p).toMatchObject({ total: 3, done: 1, rest: ["src/a.ts", ".omc/state.json"] });
    expect([...p.applied]).toEqual(["src/b.ts"]);
  });

  it("적용 시각만 있는 예전 기록은 전부 적용한 것이다", () => {
    const p = applyProgress({ files, appliedAt: 1_700_000_000_000 });
    expect(p).toMatchObject({ total: 3, done: 3, rest: [] });
  });

  it("전부 적용한 기록", () => {
    expect(applyProgress({ files, applied: files.map((f) => f.path), appliedAt: 1 })).toMatchObject({
      total: 3,
      done: 3,
      rest: [],
    });
  });

  it("지금 목록에 없는 경로가 적용 기록에 있어도 수를 넘기지 않는다", () => {
    expect(applyProgress({ files, applied: ["gone.ts", "src/a.ts"] })).toMatchObject({ total: 3, done: 1 });
  });

  it("기록이 없거나 파일 목록이 없으면 0", () => {
    expect(applyProgress(undefined)).toMatchObject({ total: 0, done: 0, rest: [] });
    expect(applyProgress({ appliedAt: 1 })).toMatchObject({ total: 0, done: 0, rest: [] });
  });
});

describe("뺀 파일의 기억 — 답변(에이전트:턴)마다 따로", () => {
  const claude = pickKey("claude", "t1");
  const codex = pickKey("codex", "t2");

  it("아무것도 빼지 않았으면 남은 파일을 전부 고른 것이다", () => {
    expect(offOf({}, claude)).toEqual([]);
    expect(chosenPaths(["a", "b"], offOf({}, claude))).toEqual(["a", "b"]);
  });

  it("한 번 누르면 빼고, 다시 누르면 고른다", () => {
    const once = toggleOff({}, claude, ".omc/state.json");
    expect(offOf(once, claude)).toEqual([".omc/state.json"]);
    expect(offOf(toggleOff(once, claude, ".omc/state.json"), claude)).toEqual([]);
  });

  it("다른 에이전트의 답변에서 체크를 바꾸고 돌아와도 뺀 파일은 빠진 채다", () => {
    let memory: PickMemory = {};
    memory = toggleOff(memory, claude, ".omc/state.json");
    memory = toggleOff(memory, claude, ".bkit/audit.log");
    // Codex 의 변경으로 넘어가 파일 하나를 빼고, 모두 고르기도 눌러 본다.
    memory = toggleOff(memory, codex, "src/a.ts");
    memory = setOff(memory, codex, []);
    memory = toggleOff(memory, codex, "README.md");
    // Claude 로 돌아온다.
    expect(offOf(memory, claude)).toEqual([".omc/state.json", ".bkit/audit.log"]);
    expect(chosenPaths(["src/a.ts", ".omc/state.json", ".bkit/audit.log"], offOf(memory, claude))).toEqual(["src/a.ts"]);
    expect(offOf(memory, codex)).toEqual(["README.md"]);
  });

  it("같은 에이전트라도 다른 답변(턴)은 따로 기억한다", () => {
    const memory = toggleOff({}, pickKey("claude", "t1"), "a");
    expect(offOf(memory, pickKey("claude", "t9"))).toEqual([]);
  });

  it("모두 빼기·모두 고르기는 그 답변의 것만 바꾼다", () => {
    const memory = setOff(toggleOff({}, codex, "x"), claude, ["a", "b"]);
    expect(offOf(memory, claude)).toEqual(["a", "b"]);
    expect(offOf(memory, codex)).toEqual(["x"]);
    expect(offOf(setOff(memory, claude, []), codex)).toEqual(["x"]);
  });

  it("앞의 기억을 고치지 않는다 (새 객체를 돌려준다)", () => {
    const before: PickMemory = { [claude]: ["a"] };
    const after = toggleOff(before, claude, "b");
    expect(before[claude]).toEqual(["a"]);
    expect(after).not.toBe(before);
  });

  it("적용할 파일은 남은 파일의 순서를 따르고, 이미 적용해 남지 않은 경로는 들어가지 않는다", () => {
    expect(chosenPaths(["c", "a", "b"], ["a", "applied-already"])).toEqual(["c", "b"]);
  });
});
