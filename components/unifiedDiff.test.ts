import { describe, expect, it } from "vitest";
import { countLines, parseUnifiedDiff, unquotePath } from "./unifiedDiff";

const SAMPLE = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,4 +1,5 @@",
  ' import { run } from "./run";',
  "-const retries = 1;",
  "+const retries = 3;",
  "+",
  " ",
  " export default run;",
  "diff --git a/src/new file.ts b/src/new file.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/new file.ts",
  "@@ -0,0 +1,2 @@",
  '+export const feature = "demo";',
  "+export default feature;",
  "\\ No newline at end of file",
  "diff --git a/old.md b/old.md",
  "deleted file mode 100644",
  "--- a/old.md",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "--- 머리말처럼 보이는 지운 줄",
  "-둘째 줄",
  "diff --git a/docs/logo.png b/docs/logo.png",
  "new file mode 100644",
  "Binary files /dev/null and b/docs/logo.png differ",
  "diff --git a/lib/a.ts b/lib/b.ts",
  "similarity index 90%",
  "rename from lib/a.ts",
  "rename to lib/b.ts",
  "--- a/lib/a.ts",
  "+++ b/lib/b.ts",
  "@@ -3 +3 @@ function x() {",
  "-  return 1;",
  "+  return 2;",
].join("\n");

describe("parseUnifiedDiff", () => {
  const files = parseUnifiedDiff(SAMPLE);

  it("파일마다 한 묶음으로 나눈다", () => {
    expect(files.map((f) => f.path)).toEqual(["src/app.ts", "src/new file.ts", "old.md", "docs/logo.png", "lib/b.ts"]);
  });

  it("추가·삭제 줄을 세고 줄 번호를 붙인다", () => {
    const [app] = files;
    expect([app.added, app.removed]).toEqual([2, 1]);
    expect(app.lines.map((l) => l.kind)).toEqual(["hunk", "ctx", "del", "add", "add", "ctx", "ctx"]);
    expect(app.lines[1]).toMatchObject({ old: 1, new: 1 });
    expect(app.lines[2]).toMatchObject({ kind: "del", old: 2, text: "const retries = 1;" });
    expect(app.lines[3]).toMatchObject({ kind: "add", new: 2, text: "const retries = 3;" });
    expect(app.lines[6]).toMatchObject({ old: 4, new: 5, text: "export default run;" });
  });

  it("새 파일과 줄바꿈 없음 알림", () => {
    const added = files[1];
    expect([added.added, added.removed, added.oldPath]).toEqual([2, 0, undefined]);
    expect(added.lines.at(-1)).toMatchObject({ kind: "note" });
  });

  it("덩어리 안의 '--- ' 로 시작하는 지운 줄을 파일 머리로 보지 않는다", () => {
    const gone = files[2];
    expect(gone.path).toBe("old.md");
    expect(gone.removed).toBe(2);
    expect(gone.lines[1]).toMatchObject({ kind: "del", text: "-- 머리말처럼 보이는 지운 줄" });
  });

  it("바이너리 파일과 이름 바꿈", () => {
    expect(files[3]).toMatchObject({ binary: true, lines: [] });
    expect(files[4]).toMatchObject({ path: "lib/b.ts", oldPath: "lib/a.ts", added: 1, removed: 1 });
    expect(files[4].lines[1]).toMatchObject({ old: 3 });
  });

  it("줄 수를 더한다", () => {
    expect(countLines(files)).toBe(files.reduce((n, f) => n + f.lines.length, 0));
  });

  it("빈 글과 머리 없는 글은 빈 목록", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("그냥 글\n+아님")).toEqual([]);
  });

  it("머리의 줄 수가 실제보다 많아도 다음 파일을 삼키지 않는다", () => {
    const parsed = parseUnifiedDiff(
      [
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1,6 +1,15 @@",
        " one",
        "-two",
        "+TWO",
        "diff --git a/b.ts b/b.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/b.ts",
        "@@ -0,0 +1,9 @@",
        "+only",
        "@@ -20 +28 @@",
        "-x",
        "+y",
        "",
      ].join("\n"),
    );
    expect(parsed.map((f) => [f.path, f.added, f.removed, f.lines.length])).toEqual([
      ["a.ts", 1, 1, 4],
      ["b.ts", 2, 1, 5],
    ]);
    expect(parsed[1].lines[2]).toMatchObject({ kind: "hunk" });
    expect(parsed[1].lines[3]).toMatchObject({ kind: "del", old: 20 });
  });

  it("윈도 줄 끝(CRLF)도 읽는다", () => {
    const [f] = parseUnifiedDiff(SAMPLE.split("\n").slice(0, 11).join("\r\n"));
    expect([f.path, f.added, f.removed]).toEqual(["src/app.ts", 2, 1]);
  });
});

describe("unquotePath", () => {
  it("따옴표 없는 경로는 그대로", () => {
    expect(unquotePath("b/src/app.ts")).toBe("b/src/app.ts");
  });

  it("8진수 바이트로 온 한글 경로를 푼다", () => {
    expect(unquotePath('"b/\\355\\225\\234\\352\\270\\200.txt"')).toBe("b/한글.txt");
  });

  it("따옴표·역슬래시·탭", () => {
    expect(unquotePath('"a/say \\"hi\\"\\\\x\\ty"')).toBe('a/say "hi"\\x\ty');
  });

  it("따옴표로 감싼 경로의 파일 머리도 읽는다", () => {
    const [f] = parseUnifiedDiff(
      ['diff --git "a/\\355\\225\\234.txt" "b/\\355\\225\\234.txt"', "new file mode 100644", "Binary files differ"].join(
        "\n",
      ),
    );
    expect(f).toMatchObject({ path: "한.txt", binary: true });
  });
});
