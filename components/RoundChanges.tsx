"use client";

import clsx from "clsx";
import { ArrowLeft, CircleCheck, GitCompareArrows, TriangleAlert } from "lucide-react";
import type { AgentDef } from "@/lib/agents";
import { useT } from "@/lib/i18n";
import { useApp, type FileChange, type Turn } from "@/lib/store";
import { changeMatrix, type MatrixRow } from "./changeMatrix";
import { applyProgress } from "./changePick";
import { LoadPane, useLoad } from "./ChangesDialog";
import { Center, DiffBrowser, FilePath, StatusGlyph } from "./DiffBrowser";
import { AgentTip, Button, rovingKeyDown } from "./ui";
import { ChangeStat, changeState, openChanges, type FileCompare } from "./WorkspaceChanges";

/**
 * "변경 견주기" — 한 질문에서 에이전트마다 무엇을 바꿨는지 한 표로 보고(파일 × 에이전트), 같은 파일을 여럿이 바꿨으면
 * 두 결과의 차이를 바로 본다. 여기서는 보기만 한다 — 적용은 에이전트마다의 "변경 보기"에서 한다.
 */

interface Option {
  def: AgentDef;
  turn: Turn;
}

/** 견주기에는 파일 목록이 없다 (같은 배열을 돌려써 다시 그리지 않게). */
const NO_FILES: FileChange[] = [];

/** 표의 한 칸 — 누르면 그 에이전트의 변경에서 이 파일로 간다. */
function Cell({ option, change, applied }: { option: Option; change: FileChange; applied: boolean }) {
  const t = useT();
  const title = [
    t("changes.cellTitle", { name: option.def.name, path: change.path }),
    change.oldPath && t("changes.renamedFrom", { path: change.oldPath }),
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <button
      type="button"
      title={title}
      onClick={() => openChanges({ agentId: option.def.id, turnId: option.turn.id, path: change.path })}
      className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left whitespace-nowrap transition-colors duration-[120ms] hover:bg-raised"
    >
      <StatusGlyph status={change.status} />
      {change.added === null && change.removed === null ? (
        <span className="text-xs text-fg-3">{t("changes.binary")}</span>
      ) : (
        <ChangeStat added={change.added ?? 0} removed={change.removed ?? 0} />
      )}
      {applied && (
        <>
          <CircleCheck aria-hidden className="size-3.5 shrink-0 text-ok" />
          <span className="sr-only">{t("changes.appliedMark")}</span>
        </>
      )}
      <span className="sr-only">{title}</span>
    </button>
  );
}

function Matrix({ roundId, options, rows }: { roundId: string; options: Option[]; rows: MatrixRow[] }) {
  const t = useT();
  const applied = new Map(options.map((o) => [o.def.id, applyProgress(o.turn.workspace).applied]));
  const head = "sticky top-0 z-10 border-b border-line bg-overlay px-2 text-left text-xs font-medium text-fg-3";
  return (
    <div tabIndex={-1} className="min-h-0 flex-1 overflow-auto bg-screen px-3">
      {/* 줄 사이 선은 td 에 긋는다 — 머리줄이 붙어 있으려면(sticky) 테두리를 합치지 않아야 한다. */}
      <table className="w-full border-separate border-spacing-0 text-[13px]">
        <thead>
          <tr>
            <th scope="col" className={clsx(head, "h-9 min-w-[200px]")}>
              {t("changes.tableFile")}
            </th>
            {options.map(({ def, turn }) => {
              const state = changeState(turn);
              return (
                <th key={def.id} scope="col" className={clsx(head, "min-w-[128px]")}>
                  <span className="flex items-center gap-2 pl-2 whitespace-nowrap text-fg-2">
                    <AgentTip color={def.color} />
                    {def.name}
                    {state !== "changed" && (
                      <span className="font-normal text-fg-3">
                        {t(
                          state === "failed"
                            ? "changes.chipFailed"
                            : state === "none"
                              ? "changes.chipNone"
                              : "changes.chipPending",
                        )}
                      </span>
                    )}
                  </span>
                </th>
              );
            })}
            <th scope="col" className={clsx(head, "right-0 z-20 w-px")}>
              {t("changes.tableResult")}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.path} className="[&>*]:border-b [&>*]:border-line [&>*]:px-2 [&>*]:py-1">
              <th scope="row" className="max-w-[360px] text-left font-normal">
                <FilePath path={row.path} />
              </th>
              {options.map((o) => {
                const change = row.cells[o.def.id];
                return (
                  <td key={o.def.id} className="!px-0">
                    {change ? (
                      <Cell option={o} change={change} applied={!!applied.get(o.def.id)?.has(row.path)} />
                    ) : (
                      changeState(o.turn) === "changed" && (
                        <span title={t("changes.untouched")} className="flex h-8 items-center px-2 text-fg-4">
                          <span aria-hidden className="w-3 text-center">
                            –
                          </span>
                          <span className="sr-only">{t("changes.untouched")}</span>
                        </span>
                      )
                    )}
                  </td>
                );
              })}
              {/* 에이전트가 많아 표가 옆으로 넘쳐도 "견주기"는 늘 보이게 붙여 둔다. */}
              <td className="sticky right-0 bg-screen">
                <span className="flex h-8 items-center gap-3 text-xs whitespace-nowrap">
                  {row.same === true && (
                    <span title={t("changes.sameTitle")} className="text-fg-3">
                      {t("changes.same")}
                    </span>
                  )}
                  {row.same === false && <span className="text-fg-2">{t("changes.differ")}</span>}
                  {row.touched.length > 1 && !row.same && (
                    <Button
                      size="sm"
                      aria-label={t("changes.compareFileAria", { path: row.path })}
                      onClick={() =>
                        openChanges({
                          roundId,
                          compare: { path: row.path, left: row.touched[0], right: row.touched[1] },
                        })
                      }
                    >
                      <GitCompareArrows aria-hidden className="size-3.5" />
                      {t("changes.compareFile")}
                    </Button>
                  )}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 견줄 한쪽 에이전트 고르기 — 차이의 −(왼쪽)·+(오른쪽) 가운데 어느 줄이 그 에이전트의 것인지도 여기서 읽는다. */
function SidePick({
  sign,
  label,
  options,
  current,
  onPick,
}: {
  sign: "−" | "+";
  label: string;
  options: Option[];
  current: string;
  onPick: (id: string) => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <span
        aria-hidden
        className={clsx("w-5 text-center font-mono text-[13px] font-semibold", sign === "+" ? "text-ok" : "text-danger-fg")}
      >
        {sign}
      </span>
      <div
        role="radiogroup"
        aria-label={label}
        onKeyDown={(e) => rovingKeyDown(e, '[role="radio"]', true)}
        className="flex min-w-0 flex-wrap items-center gap-1"
      >
        {options.map(({ def }) => {
          const on = def.id === current;
          return (
            <button
              key={def.id}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              onClick={() => onPick(def.id)}
              className={clsx(
                "flex h-7 min-w-0 items-center gap-1.5 rounded-md pr-2.5 pl-2 text-[13px] transition-colors duration-[120ms]",
                on ? "bg-raised-2 font-medium text-fg" : "text-fg-3 hover:bg-raised hover:text-fg",
              )}
            >
              <AgentTip color={def.color} hollow={!on} />
              <span className="truncate">{def.name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 한 파일의 두 결과 — 왼쪽 에이전트의 결과에서 오른쪽 에이전트의 결과로 가는 차이. */
function Compare({ roundId, options, compare }: { roundId: string; options: Option[]; compare: FileCompare }) {
  const t = useT();
  const { path, left, right } = compare;
  const name = (id: string) => options.find((o) => o.def.id === id)?.def.name ?? id;
  const head = (id: string) => options.find((o) => o.def.id === id)?.turn.workspace?.head;
  const load = useLoad(`${left}:${head(left)}:${right}:${head(right)}:${path}`, () =>
    useApp.getState().loadWorkspaceCompare(roundId, left, right, path),
  );
  // 반대쪽에 놓인 에이전트를 고르면 좌우가 바뀐다 (같은 결과를 양쪽에 놓지 않는다).
  const pick = (side: "left" | "right", id: string) =>
    openChanges({
      roundId,
      compare: id === (side === "left" ? right : left) ? { path, left: right, right: left } : { ...compare, [side]: id },
    });
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1.5 border-b border-line py-2 pr-3 pl-3">
        <Button size="sm" variant="ghost" autoFocus onClick={() => openChanges({ roundId })}>
          <ArrowLeft aria-hidden className="size-3.5" />
          {t("changes.compareBack")}
        </Button>
        <SidePick
          sign="−"
          label={t("changes.compareLeft")}
          options={options}
          current={left}
          onPick={(id) => pick("left", id)}
        />
        <SidePick
          sign="+"
          label={t("changes.compareRight")}
          options={options}
          current={right}
          onPick={(id) => pick("right", id)}
        />
      </div>
      {load.value && !load.value.sameBase && (
        <p className="flex shrink-0 gap-2 border-b border-line px-5 py-2 text-xs leading-5 text-fg-2">
          <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warn" />
          {t("changes.baseDiffers")}
        </p>
      )}
      {load.value?.text === "" ? (
        <Center>
          <p className="text-[14px] text-fg-2">{t("changes.compareSame")}</p>
          <FilePath path={path} />
        </Center>
      ) : (
        <DiffBrowser
          key={`${left}:${right}:${path}`}
          changes={NO_FILES}
          text={load.value?.text ?? null}
          truncated={!!load.value?.truncated}
          label={t("changes.compareAria", { left: name(left), right: name(right) })}
          fallback={<LoadPane error={load.error} onRetry={load.retry} />}
        />
      )}
    </>
  );
}

export function RoundChanges({
  roundId,
  options,
  compare,
}: {
  roundId: string;
  options: Option[];
  compare?: FileCompare;
}) {
  const t = useT();
  const rows = changeMatrix(options.map((o) => ({ agentId: o.def.id, files: o.turn.workspace?.files ?? [] })));
  const touched = compare && rows.find((r) => r.path === compare.path)?.touched;
  if (compare && touched?.includes(compare.left) && touched.includes(compare.right))
    return <Compare roundId={roundId} options={options.filter((o) => touched.includes(o.def.id))} compare={compare} />;
  return (
    <>
      <Matrix roundId={roundId} options={options} rows={rows} />
      <footer className="shrink-0 border-t border-line px-5 py-2.5 text-xs leading-5 text-fg-3">
        {t("changes.overviewFoot")}
      </footer>
    </>
  );
}
