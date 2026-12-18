import { describe, expect, it } from "vitest";
import { PRESETS, type BuildOpts } from "./agents";
import { baseName, dirFlags, dirsPreamble, findProject, makeProject, mergeDirs, pathKey, samePath } from "./projects";

describe("경로 비교", () => {
  it("Windows: 대소문자·구분자·끝 구분자를 무시", () => {
    expect(samePath("D:\\Work\\App\\", "d:/work/app")).toBe(true);
    expect(samePath("D:\\work\\app", "D:\\work\\app2")).toBe(false);
    expect(pathKey("C:")).toBe(pathKey("C:\\"));
  });

  it("유닉스 경로는 대소문자를 구분", () => {
    expect(samePath("/home/a/Proj", "/home/a/proj")).toBe(false);
    expect(samePath("/home/a/proj/", "/home/a/proj")).toBe(true);
  });

  it("폴더 이름", () => {
    expect(baseName("D:\\workspace\\multi-chat\\")).toBe("multi-chat");
    expect(baseName("/home/me/site")).toBe("site");
    expect(baseName("C:\\")).toBe("C:");
  });
});

describe("프로젝트", () => {
  it("합치기: 순서 유지, 같은 폴더 중복 제거", () => {
    expect(mergeDirs(["D:\\a", "D:\\b"], ["d:/A/", "D:\\c"])).toEqual(["D:\\a", "D:\\b", "D:\\c"]);
  });

  it("만들기: 이름은 작업 폴더 이름", () => {
    const p = makeProject("p1", ["D:\\work\\api", "D:\\work\\web"]);
    expect(p).toEqual({ id: "p1", name: "api", dirs: ["D:\\work\\api", "D:\\work\\web"] });
  });

  it("찾기: 폴더 하나는 작업 폴더로, 여러 개는 구성 전체(순서 무관)로", () => {
    const a = makeProject("a", ["D:\\api", "D:\\web"]);
    const b = makeProject("b", ["D:\\web"]);
    expect(findProject([a, b], ["d:/api"])?.id).toBe("a");
    expect(findProject([a, b], ["D:\\web"])?.id).toBe("b");
    expect(findProject([a, b], ["D:\\web", "D:\\api"])?.id).toBe("a");
    expect(findProject([a, b], ["D:\\web", "D:\\x"])).toBeUndefined();
  });

  it("머리말은 추가 폴더가 있을 때만", () => {
    expect(dirsPreamble([])).toBe("");
    expect(dirsPreamble(["D:\\web"])).toContain("- D:\\web");
  });

  it("반복형 플래그", () => {
    expect(dirFlags("--add-dir", ["a", "b"])).toEqual(["--add-dir", "a", "--add-dir", "b"]);
    expect(dirFlags("--add-dir", undefined)).toEqual([]);
  });
});

describe("추가 폴더 인자 (실측 플래그)", () => {
  const opts = (o: Partial<BuildOpts> = {}): BuildOpts => ({
    prompt: "hi",
    sessionId: null,
    model: null,
    permission: "safe",
    extraArgs: [],
    ...o,
  });
  const args = (id: string, o: Partial<BuildOpts> = {}) => PRESETS.find((p) => p.id === id)!.build(opts(o)).args;
  const dirs = ["D:\\web", "D:\\shared lib"];

  it("claude: --add-dir 반복, 가변 인자가 다음 옵션에서 끊기도록 옵션 사이에", () => {
    const a = args("claude", { addDirs: dirs });
    const i = a.indexOf("--add-dir");
    expect(a.slice(i, i + 4)).toEqual(["--add-dir", "D:\\web", "--add-dir", "D:\\shared lib"]);
    expect(a[i + 4]?.startsWith("-")).toBe(true);
  });

  it("codex: exec 옵션 위치(resume 앞)에 --add-dir", () => {
    const a = args("codex", { addDirs: dirs, sessionId: "s1" });
    expect(a.indexOf("--add-dir")).toBeLessThan(a.indexOf("resume"));
    expect(a.at(-1)).toBe("-");
  });

  it("gemini·qwen: --include-directories 반복", () => {
    for (const id of ["gemini", "qwen"]) {
      expect(args(id, { addDirs: dirs }).filter((x) => x === "--include-directories")).toHaveLength(2);
    }
  });

  it("추가 폴더가 없으면 인자도 없다", () => {
    for (const id of ["claude", "codex", "gemini", "qwen"]) {
      expect(args(id).some((x) => x === "--add-dir" || x === "--include-directories")).toBe(false);
    }
  });

  it("플래그를 선언한 프리셋은 실제로 그 플래그를 낸다", () => {
    for (const p of PRESETS.filter((x) => x.addDirFlag)) {
      expect(p.build(opts({ addDirs: ["D:\\x"] })).args).toContain(p.addDirFlag);
    }
  });
});
