import { t } from "./i18n";

/**
 * 프로젝트 = 폴더 묶음. dirs[0] 이 작업 폴더(프로세스 cwd), 나머지는 추가 폴더
 * (지원하는 CLI 에는 --add-dir / --include-directories 로, 아니면 프롬프트 머리말로 알려 준다).
 */
export interface Project {
  id: string;
  name: string;
  dirs: string[];
  /**
   * 작업 폴더 분리 — 켜면 에이전트마다 자기 git worktree(대화·에이전트별로 정해진 경로)에서 실행해
   * 여러 에이전트가 같은 파일을 동시에 고쳐 서로 덮어쓰지 않게 한다. 바뀐 내용은 턴마다 확인하고 골라 적용한다.
   */
  isolate?: boolean;
  /**
   * 분리를 켰지만 작업 폴더를 분리할 수 없다고 백엔드가 알려 왔다 (git 저장소가 아니거나 git 이 없다). 저장해 두어
   * 앱을 다시 켜도 질문마다 세션을 버리지 않게 한다 — 세션 판단을 실제로 실행하는 폴더와 맞춘다. 준비는 질문마다
   * 다시 해 보고, 성공하면(그 사이 git init 등) 지운다. 작업 폴더가 바뀌어도 지운다.
   */
  isolateUnavailable?: boolean;
  /** 에이전트별 테스트 비교에 쓸 테스트 명령 (예: npm test). 없으면 테스트 단추가 이 칸을 연다. */
  testCommand?: string;
  /** 켜면 질문의 답이 모두 끝날 때마다 (바뀐 파일이 있으면) 테스트 명령을 저절로 돌린다. */
  autoTest?: boolean;
  /**
   * 에이전트 작업 폴더에 원래 폴더의 것을 연결할 설치 폴더 (원래 폴더 기준 상대 경로 — 모노레포 하위 패키지면
   * `../../node_modules` 처럼 저장소 안에서 위로). 없으면 DEFAULT_LINK_DIRS, 빈 목록이면 아무것도 연결하지 않는다.
   * 사본을 준비할 때와 테스트 직전에 연결한다.
   */
  linkDirs?: string[];
}

/** 연결 폴더를 정하지 않은 프로젝트의 기본값. */
export const DEFAULT_LINK_DIRS: readonly string[] = ["node_modules"];

/** 그 프로젝트에서 연결할 설치 폴더. */
export const projectLinkDirs = (p: Pick<Project, "linkDirs"> | undefined): string[] => [
  ...(p?.linkDirs ?? DEFAULT_LINK_DIRS),
];

/**
 * 연결 폴더 한 칸을 저장할 꼴로 — 쓸 수 없으면 null. 백엔드(src-tauri/src/workspace/links.rs 의 `joined`·`in_repo`)와 같은
 * 규칙을 글자만으로 본다: 구분자는 / 로 잇고(\ 도 받는다) 앞의 ./ 와 빈 칸(//, 끝 /)은 뗀다. 절대 경로(/·\ 로 시작)·`:`(드라이브
 * 문자·대체 데이터 스트림)·NUL·`.`·`...` 같은 점만 있는 이름(`..` 은 받는다)·끝이 점이나 공백인 이름(Windows 가 떼어 버린다)·
 * `.git`(대소문자 무시)은 안 된다. `..` 은 모노레포 하위 패키지에서 저장소 맨 위로 끌어올린 node_modules 를 `../../node_modules`
 * 로 잇게 받지만, 원래 폴더 자신이나 그 위 폴더로 끝나면(`..`·`a/..`·`../..`) 안 된다. 저장소 밖으로 나가는지는 원래 폴더의 자리를
 * 아는 백엔드가 본다 (테스트 출력에 건너뛴 까닭을 적는다).
 */
function normLinkDir(dir: string): string | null {
  const d = dir.trim().replace(/\\/g, "/");
  if (!d || d.startsWith("/") || /[:\0]/.test(d)) return null;
  const parts = d.replace(/^(?:\.\/)+/, "").split("/").filter(Boolean);
  const bad = (p: string) => p !== ".." && (/^\.+$/.test(p) || /[. ]$/.test(p) || p.toLowerCase() === ".git");
  if (parts.some(bad)) return null;
  // `..` 을 글자 단위로 풀어 이름이 하나도 남지 않으면 원래 폴더 자신(`a/..`)이나 그 위(`..`·`../..`)다. `a/../b` 는 b,
  // `../x` 는 위 폴더의 x 로 받는다.
  let names = 0;
  for (const p of parts) names = p === ".." ? Math.max(0, names - 1) : names + 1;
  return names > 0 ? parts.join("/") : null;
}

/**
 * 연결 폴더로 쓸 수 있는 꼴인지 — 저장할 때(cleanLinkDirs)와 같은 판정이다 (normLinkDir). 원래 폴더 기준 상대 경로만 받는다.
 */
export const validLinkDir = (dir: string): boolean => normLinkDir(dir) !== null;

/** 연결 폴더 목록 정리: 저장할 꼴로 바꾸고(normLinkDir) 쓸 수 없는 경로·빈 칸·겹치는 것을 뺀다. */
export function cleanLinkDirs(dirs: string[]): string[] {
  const out: string[] = [];
  for (const raw of dirs) {
    const d = normLinkDir(raw);
    if (d !== null && !out.includes(d)) out.push(d);
  }
  return out;
}

/** 비교용 정규화: 구분자 통일, 끝 구분자 제거(드라이브 루트 제외), Windows 는 대소문자 무시. */
export function pathKey(p: string): string {
  let s = p.trim().replace(/\//g, "\\");
  const keep = /^[a-zA-Z]:\\/.test(s) ? 3 : 1; // 드라이브 루트(C:\)·유닉스 루트(/)는 남긴다
  while (s.length > keep && s.endsWith("\\")) s = s.slice(0, -1);
  if (/^[a-zA-Z]:\\?$/.test(s)) s = `${s.slice(0, 2)}\\`;
  return /^[a-zA-Z]:/.test(s) || s.startsWith("\\\\") ? s.toLowerCase() : s.replace(/\\/g, "/");
}

export const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);

/** 표시용으로 끝 구분자만 정리한 경로. */
export function cleanPath(p: string): string {
  const s = p.trim();
  if (/^[a-zA-Z]:[\\/]?$/.test(s)) return `${s.slice(0, 2)}\\`;
  return s.replace(/[\\/]+$/, "") || s;
}

export function baseName(p: string): string {
  const s = cleanPath(p);
  if (/^[a-zA-Z]:\\$/.test(s)) return s.slice(0, 2);
  return s.split(/[\\/]/).filter(Boolean).at(-1) ?? s;
}

/** 순서를 유지하며 중복(같은 경로) 없이 합친다. */
export function mergeDirs(base: string[], add: string[]): string[] {
  const out: string[] = [];
  for (const d of [...base, ...add]) {
    const c = cleanPath(d);
    if (c && !out.some((x) => samePath(x, c))) out.push(c);
  }
  return out;
}

export function makeProject(id: string, dirs: string[], name?: string): Project {
  const list = mergeDirs([], dirs);
  return { id, dirs: list, name: name?.trim() || baseName(list[0] ?? t("projects.defaultName")) };
}

/** 같은 폴더 구성(작업 폴더 + 추가 폴더 집합)인 프로젝트. 단일 폴더면 작업 폴더가 같은 프로젝트. */
export function findProject(projects: Project[], dirs: string[]): Project | undefined {
  const want = mergeDirs([], dirs);
  if (!want.length) return undefined;
  if (want.length === 1) return projects.find((p) => samePath(p.dirs[0], want[0]));
  const key = (ds: string[]) => ds.map(pathKey).sort().join("|");
  return projects.find((p) => key(p.dirs) === key(want));
}

/** 반복형 플래그: `--add-dir a --add-dir b`. (가변 인자 CLI 에서도 다음 `--` 옵션에서 끊긴다) */
export const dirFlags = (flag: string, dirs: string[] | undefined) => (dirs ?? []).flatMap((d) => [flag, d]);

/**
 * 추가 폴더를 플래그로 보낼 것과 머리말로 보낼 것으로 나눈다.
 * --include-directories(Gemini·Qwen)는 값을 쉼표로 쪼개므로 쉼표가 든 경로는 머리말로.
 */
export function splitDirsForFlag(flag: string | undefined, dirs: string[]): { flagged: string[]; other: string[] } {
  if (!flag) return { flagged: [], other: dirs };
  if (flag !== "--include-directories") return { flagged: dirs, other: [] };
  return { flagged: dirs.filter((d) => !d.includes(",")), other: dirs.filter((d) => d.includes(",")) };
}

/** 추가 폴더 플래그가 없는 CLI 에 보내는 프롬프트 머리말. */
export function dirsPreamble(dirs: string[]): string {
  if (!dirs.length) return "";
  return `${t("projects.preamble")}\n${dirs.map((d) => `- ${d}`).join("\n")}\n\n`;
}
