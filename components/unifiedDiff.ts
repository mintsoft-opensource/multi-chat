/**
 * git 의 통합 차이(unified diff) 글을 화면에 그릴 수 있는 모양으로 나눈다 — "변경 보기" 대화상자용.
 * 파일마다 한 묶음, 묶음 안은 줄 단위(추가·삭제·그대로·덩어리 머리·알림)이고 줄 번호를 함께 센다.
 */

export interface DiffLine {
  /** add 추가 · del 삭제 · ctx 그대로 · hunk 덩어리 머리(@@) · note 알림(줄바꿈 없음 등) */
  kind: "add" | "del" | "ctx" | "hunk" | "note";
  text: string;
  /** 바뀌기 전·후 파일의 줄 번호 (해당하는 쪽만). */
  old?: number;
  new?: number;
}

export interface DiffFile {
  /** 바뀐 뒤의 경로 (지운 파일이면 지우기 전 경로). */
  path: string;
  /** 이름을 바꿨으면 바꾸기 전 경로. */
  oldPath?: string;
  binary: boolean;
  added: number;
  removed: number;
  lines: DiffLine[];
}

/**
 * git 이 따옴표로 감싼 경로를 푼다 — 공백·한글 등이 든 경로는 `"b/\355\225\234.txt"` 처럼 8진수 바이트로 온다.
 * 따옴표가 없으면 그대로.
 */
export function unquotePath(raw: string): string {
  const s = raw.trim();
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const bytes: number[] = [];
  const push = (text: string) => bytes.push(...new TextEncoder().encode(text));
  const body = s.slice(1, -1);
  const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", a: "\x07", b: "\b" };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") {
      push(c);
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(body.slice(i + 1, i + 4))?.[0];
    if (octal) {
      bytes.push(parseInt(octal, 8) & 0xff);
      i += octal.length;
    } else {
      const next = body[i + 1] ?? "";
      push(simple[next] ?? next);
      i++;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** `--- a/path` · `+++ b/path` 의 경로. /dev/null 이면 null. 끝의 탭 뒤(시각 등)는 버린다. */
function sidePath(rest: string): string | null {
  const p = unquotePath(rest.split("\t")[0]);
  if (p === "/dev/null") return null;
  return p.replace(/^[ab]\//, "");
}

/** `diff --git a/x b/y` 에서 경로를 짐작한다 (---/+++ 줄이 없는 바이너리·권한 변경용). */
function headerPaths(line: string): { from: string; to: string } | null {
  const rest = line.slice("diff --git ".length);
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
  if (quoted && (quoted[1].startsWith('"') || quoted[2].startsWith('"')))
    return {
      from: unquotePath(quoted[1]).replace(/^a\//, ""),
      to: unquotePath(quoted[2]).replace(/^b\//, ""),
    };
  // 이름이 같으면 "a/X b/X" — 가운데 공백을 기준으로 반씩 나눈다 (경로에 공백이 있어도 맞는다).
  const mid = (rest.length - 1) / 2;
  if (Number.isInteger(mid) && rest[mid] === " ") {
    const left = rest.slice(0, mid);
    const right = rest.slice(mid + 1);
    if (left.startsWith("a/") && right.startsWith("b/") && left.slice(2) === right.slice(2))
      return { from: left.slice(2), to: right.slice(2) };
  }
  const m = /^a\/(.+?) b\/(.+)$/.exec(rest);
  return m ? { from: m[1], to: m[2] } : null;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  // 덩어리 안에서 아직 나와야 할 줄 수 — 0 이 되기 전에는 "--- " 로 시작해도 지운 줄이지 파일 머리가 아니다.
  let leftOld = 0;
  let leftNew = 0;
  let oldNo = 0;
  let newNo = 0;

  const rows = text.split("\n");
  if (rows.at(-1) === "") rows.pop(); // 글 끝의 줄바꿈이 만든 빈 조각
  for (const raw of rows) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    // 덩어리 안의 줄은 공백·+·-·\ 로만 시작한다 (끝 공백이 잘린 빈 줄 포함). 다른 글자로 시작하면 머리의 줄 수가
    // 실제와 달랐던 것(잘린 차이 등)이니 덩어리를 여기서 끝낸다 — 다음 파일을 앞 파일의 내용으로 삼키지 않게.
    if ((leftOld > 0 || leftNew > 0) && line !== "" && !" +-\\".includes(line[0])) leftOld = leftNew = 0;
    const inHunk = leftOld > 0 || leftNew > 0;

    if (!inHunk && line.startsWith("diff --git ")) {
      const paths = headerPaths(line);
      file = { path: paths?.to ?? "", binary: false, added: 0, removed: 0, lines: [] };
      if (paths && paths.from !== paths.to) file.oldPath = paths.from;
      files.push(file);
      continue;
    }
    if (!file) continue; // 첫 파일 머리 앞의 글은 버린다

    if (inHunk) {
      const sign = line[0];
      if (sign === "+") {
        file.lines.push({ kind: "add", text: line.slice(1), new: newNo++ });
        file.added++;
        leftNew--;
      } else if (sign === "-") {
        file.lines.push({ kind: "del", text: line.slice(1), old: oldNo++ });
        file.removed++;
        leftOld--;
      } else if (sign === "\\") {
        file.lines.push({ kind: "note", text: line.slice(1).trim() });
      } else {
        // 빈 줄은 끝 공백이 잘린 '그대로' 줄로 본다.
        file.lines.push({ kind: "ctx", text: line.slice(1), old: oldNo++, new: newNo++ });
        leftOld--;
        leftNew--;
      }
      continue;
    }

    const hunk = HUNK.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[3]);
      leftOld = hunk[2] === undefined ? 1 : Number(hunk[2]);
      leftNew = hunk[4] === undefined ? 1 : Number(hunk[4]);
      file.lines.push({ kind: "hunk", text: line });
    } else if (line.startsWith("--- ")) {
      const p = sidePath(line.slice(4));
      // 지운 파일은 +++ 가 /dev/null 이라 이쪽 경로가 그 파일의 이름이다.
      if (p && !file.path) file.path = p;
      if (p && file.path && p !== file.path && !file.oldPath) file.oldPath = p;
    } else if (line.startsWith("+++ ")) {
      const p = sidePath(line.slice(4));
      if (p) {
        if (file.oldPath === p) delete file.oldPath;
        else if (file.path && file.path !== p && !file.oldPath) file.oldPath = file.path;
        file.path = p;
      } else if (file.oldPath && !file.path) {
        file.path = file.oldPath;
        delete file.oldPath;
      } else if (file.oldPath === file.path) delete file.oldPath;
    } else if (line.startsWith("rename from ")) {
      file.oldPath = unquotePath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      file.path = unquotePath(line.slice("rename to ".length));
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      file.binary = true;
    } else if (line.startsWith("\\")) {
      // 덩어리 끝의 "\ No newline at end of file" — 줄 수를 다 채운 뒤에 온다.
      file.lines.push({ kind: "note", text: line.slice(1).trim() });
    }
    // index · mode · similarity 줄은 그리지 않는다
  }
  for (const f of files) if (f.oldPath === f.path) delete f.oldPath;
  return files;
}

/** 그릴 줄 수를 다 더한 값 (너무 긴 차이를 잘라 그릴 때 쓴다). */
export const countLines = (files: DiffFile[]) => files.reduce((n, f) => n + f.lines.length, 0);
