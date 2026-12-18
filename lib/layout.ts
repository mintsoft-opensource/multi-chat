const GAP = 8;
const COMFORT = 380;
const MIN = 288;
/** 3행 이상이면 행 최소 높이를 주고 세로 스크롤. */
export const MIN_ROW = 260;

/**
 * 열 수: 한 줄에 COMFORT 폭으로 다 들어가면 1행, 아니면 MIN 폭 한도 안에서 2행이 되게.
 * (1440 기준 1–3개 1행, 4개 2×2, 5–6개 3열, 7–8개 4열, 9개 이상 세로 스크롤)
 */
export function gridColumns(n: number, width: number): number {
  if (n <= 1) return 1;
  const oneRow = Math.floor((width + GAP) / (COMFORT + GAP));
  const maxCols = Math.max(1, Math.floor((width + GAP) / (MIN + GAP)));
  return n <= oneRow ? n : Math.min(maxCols, Math.ceil(n / 2));
}
