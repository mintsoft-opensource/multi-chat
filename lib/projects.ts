import { t } from "./i18n";

/**
 * 프로젝트 = 폴더 묶음. dirs[0] 이 작업 폴더(프로세스 cwd), 나머지는 추가 폴더
 * (지원하는 CLI 에는 --add-dir / --include-directories 로, 아니면 프롬프트 머리말로 알려 준다).
 */
export interface Project {
  id: string;
  name: string;
  dirs: string[];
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
