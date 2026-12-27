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

const addCounts = (row: PullRow, cell: UsagePullCell | PullRow) => {
  row.pulls += cell.pulls;
  row.merged += cell.merged;
  row.closed += cell.closed;
  row.open += cell.open;
  row.stale += cell.stale;
  row.mergeSeconds += cell.mergeSeconds;
  row.mergedIn1h += cell.mergedIn1h;
  row.mergedIn1d += cell.mergedIn1d;
  row.checked += cell.checked;
  row.checkedMerged += cell.checkedMerged;
  row.commits += cell.commits;
  row.commitsAfterOpen += cell.commitsAfterOpen;
  row.oneShot += cell.oneShot;
};

const sorted = (rows: Map<string, PullRow>) =>
  [...rows.values()].sort((a, b) => b.pulls - a.pulls || (a.name < b.name ? -1 : 1));

/** `rows` summed into one row named `name`. */
export const sumPullRows = (rows: readonly PullRow[], name: string): PullRow => {
  const sum = blank(name);
  for (const row of rows) {
    addCounts(sum, row);
    for (const harness of row.harnesses)
      if (!sum.harnesses.includes(harness)) sum.harnesses.push(harness);
  }
  sum.harnesses.sort();
  return sum;
};

/** A usage's pull requests summed, by model and by harness; undefined when it holds none. */
export const pullTotals = (usage: Usage | undefined): PullTotals | undefined => {
  if (!usage?.pulls?.length) return undefined;
  const all = blank("all");
  const models = new Map<string, PullRow>();
  const harnesses = new Map<string, PullRow>();
  let hasPulls = false;
  for (const cell of usage.pulls) {
    if (cell.pulls > 0) hasPulls = true;
    let model = models.get(cell.model);
    if (!model) models.set(cell.model, (model = blank(cell.model)));
    if (!model.harnesses.includes(cell.harness)) model.harnesses.push(cell.harness);
    let harness = harnesses.get(cell.harness);
    if (!harness) {
      harnesses.set(cell.harness, (harness = blank(cell.harness)));
      harness.harnesses.push(cell.harness);
      all.harnesses.push(cell.harness);
    }
    addCounts(all, cell);
    addCounts(model, cell);
    addCounts(harness, cell);
  }
  if (!hasPulls) return undefined;
  all.harnesses.sort();
  for (const model of models.values()) model.harnesses.sort();
  return { all, models: sorted(models), harnesses: sorted(harnesses) };
};
