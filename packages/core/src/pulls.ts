// The pull requests agents opened, summed by model and by harness, as `loadsheet usage` and the
// web view's Usage page list them.
import type { Usage, UsagePullCell } from "@loadsheet/schema";

/** One row of pull requests: the cells of a model or a harness summed. */
export interface PullRow {
  /** The model's name, or the harness id. */
  name: string;
  /** The harnesses whose agents ran it, for a model's row. */
  harnesses: string[];
  pulls: number;
  merged: number;
  closed: number;
  open: number;
  stale: number;
  mergeSeconds: number;
  mergedIn1h: number;
  mergedIn1d: number;
  checked: number;
  checkedMerged: number;
  commits: number;
  commitsAfterOpen: number;
  oneShot: number;
}

export interface PullTotals {
  /** Every pull request. */
  all: PullRow;
  /** One row per model, most pull requests first. */
  models: PullRow[];
  /** One row per harness, most pull requests first. */
  harnesses: PullRow[];
}

export const PULL_COUNTS = [
  "pulls",
  "merged",
  "closed",
  "open",
  "stale",
  "mergeSeconds",
  "mergedIn1h",
  "mergedIn1d",
  "checked",
  "checkedMerged",
  "commits",
  "commitsAfterOpen",
  "oneShot",
] as const satisfies readonly (keyof UsagePullCell & keyof PullRow)[];

const blank = (name: string): PullRow => ({
  name,
  harnesses: [],
  pulls: 0,
  merged: 0,
  closed: 0,
  open: 0,
  stale: 0,
  mergeSeconds: 0,
  mergedIn1h: 0,
  mergedIn1d: 0,
  checked: 0,
  checkedMerged: 0,
  commits: 0,
  commitsAfterOpen: 0,
  oneShot: 0,
});

const rowsBy = (cells: readonly UsagePullCell[], key: (cell: UsagePullCell) => string) => {
  const rows = new Map<string, PullRow>();
  for (const cell of cells) {
    const name = key(cell);
    let row = rows.get(name);
    if (!row) rows.set(name, (row = blank(name)));
    for (const counter of PULL_COUNTS) row[counter] += cell[counter];
    if (!row.harnesses.includes(cell.harness)) row.harnesses.push(cell.harness);
  }
  for (const row of rows.values()) row.harnesses.sort();
  return [...rows.values()].sort((a, b) => b.pulls - a.pulls || (a.name < b.name ? -1 : 1));
};

/** `rows` summed into one row named `name`. */
export const sumPullRows = (rows: readonly PullRow[], name: string): PullRow => {
  const sum = blank(name);
  for (const row of rows) {
    for (const counter of PULL_COUNTS) sum[counter] += row[counter];
    for (const harness of row.harnesses)
      if (!sum.harnesses.includes(harness)) sum.harnesses.push(harness);
  }
  sum.harnesses.sort();
  return sum;
};

/** A usage's pull requests summed, by model and by harness; undefined when it holds none. */
export const pullTotals = (usage: Usage | undefined): PullTotals | undefined => {
  const cells = usage?.pulls ?? [];
  if (!cells.some((cell) => cell.pulls > 0)) return undefined;
  return {
    all: rowsBy(cells, () => "all")[0]!,
    models: rowsBy(cells, (cell) => cell.model),
    harnesses: rowsBy(cells, (cell) => cell.harness),
  };
};
