import type { FileChange } from "@/lib/store";

/** "변경 견주기" 표의 한 줄 — 파일 하나를 에이전트마다 어떻게 바꿨는지. */
export interface MatrixRow {
  path: string;
  /** 에이전트 id → 그 에이전트의 변경. 바꾸지 않은 에이전트는 없다. */
  cells: Record<string, FileChange>;
  /** 이 파일을 바꾼 에이전트 (넘겨받은 순서). */
  touched: string[];
  /** 바꾼 에이전트들의 결과가 모두 같은지. 하나만 바꿨거나 알 수 없으면(예전 기록) null. */
  same: boolean | null;
}

/** 지운 결과끼리는 같다. 내용을 가리키는 값이 없는 예전 기록은 알 수 없다. */
const resultOf = (f: FileChange): string | null => (f.status === "D" ? "deleted" : (f.blob ?? null));

/**
 * 같은 질문에 답한 에이전트들의 바뀐 파일을 파일마다 한 줄로 모은다. 여럿이 바꾼 파일을 먼저(결과가 갈린 것부터),
 * 그 안에서는 경로 순. 이름을 바꾼 파일은 새 경로의 줄에 둔다.
 */
export function changeMatrix(columns: readonly { agentId: string; files: readonly FileChange[] }[]): MatrixRow[] {
  const cells = new Map<string, Map<string, FileChange>>();
  for (const { agentId, files } of columns)
    for (const f of files) {
      const row = cells.get(f.path) ?? new Map<string, FileChange>();
      cells.set(f.path, row.set(agentId, f));
    }
  const rows = [...cells].map(([path, row]): MatrixRow => {
    const results = [...row.values()].map(resultOf);
    const same = results.length < 2 || results.includes(null) ? null : new Set(results).size === 1;
    return { path, cells: Object.fromEntries(row), touched: [...row.keys()], same };
  });
  const rank = (r: MatrixRow) => (r.touched.length < 2 ? 2 : r.same ? 1 : 0);
  return rows.sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
