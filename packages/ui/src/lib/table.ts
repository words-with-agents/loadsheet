import { type Ref, reactive, watch } from "vue";

/**
  The shared parts of every usage table: which column it sorts by, how far a rate sits from the All row's, and when a
  row has too few samples to read a rate from. DESIGN.md, "Tables and charts", says which cell takes which part.
*/

/** A rate from fewer samples than this gets no tint and a muted number; the row's counts stay as they are. */
export const LOW_SAMPLE = 30;

/** Whether a rate is better above the All row's or below it. */
export type Better = "higher" | "lower";

export interface Sort<K extends string = string> {
  key: K;
  dir: "desc" | "asc";
}

/** A table's sort, heaviest first; picking the column it sorts by again flips the direction. */
export function useSort<K extends string>(key: K) {
  const sort = reactive<Sort<K>>({ key, dir: "desc" });
  const by = (next: K) => {
    if (sort.key === next) sort.dir = sort.dir === "desc" ? "asc" : "desc";
    else Object.assign(sort, { key: next, dir: "desc" });
  };
  return { sort, by };
}

/**
  Turns a chip filter off when its chip leaves the page, which a chip does when its count drops to 0, say on a harness
  switch. Otherwise the filter would keep hiding rows with no pressed chip to undo it.
*/
export const dropGoneFilter = <K extends string>(
  filter: Ref<K | "all">,
  counts: () => Record<K, number>,
) =>
  watch(counts, (count) => {
    if (filter.value !== "all" && !count[filter.value]) filter.value = "all";
  });

/** Whether a list of `n` rows folds after its first `top`: a single row past them shows rather than fold. */
export const folds = (n: number, top: number) => n > top + 1;
/** The rows a folding list shows: its first `top`, or all of them once `open` or when it doesn't fold. */
export const foldList = <T>(rows: T[], top: number, open: boolean) =>
  open || !folds(rows.length, top) ? rows : rows.slice(0, top);

/** Compares two rows by a number in the sort's direction; ties keep their order. */
export const compareBy =
  <T>(value: (row: T) => number, dir: Sort["dir"]) =>
  (a: T, b: T) =>
    dir === "desc" ? value(b) - value(a) : value(a) - value(b);

export interface Heat {
  /** 0 to 1: how much of the spread the value sits from the All row's. */
  level: number;
  /** Which way: better or worse than the All row; undefined when it rounds to the same. */
  tone?: "up" | "dn";
  /** The difference written out, "+23 pt" or "−1.2"; empty when it rounds to nothing. */
  delta: string;
}

/**
  A rate against the All row's: how strong a tint it takes and which way, and the difference as it reads after
  rounding to `digits`. `unit` follows the number ("pt" for a percent).
*/
export function heatOf(
  value: number,
  all: number,
  spread: number,
  better: Better,
  digits = 0,
  unit = "",
): Heat {
  const diff = Number((value - all).toFixed(digits));
  if (!diff || !spread) return { level: 0, delta: "" };
  const good = better === "higher" ? diff > 0 : diff < 0;
  return {
    level: Math.min(1, Math.abs(value - all) / spread),
    tone: good ? "up" : "dn",
    delta: `${diff > 0 ? "+" : "−"}${Math.abs(diff).toFixed(digits)}${unit ? ` ${unit}` : ""}`,
  };
}

/**
  A chart axis from 0 that holds `max`: a step of 1, 2 or 5 × 10ⁿ chosen so the axis has at most `count` steps
  whatever its size, the end on the step at or past `max`, and each tick rounded to the step's decimals.
*/
export function niceAxis(max: number, count = 5): { end: number; ticks: number[] } {
  const raw = max / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((m) => m * power >= raw - 1e-9) ?? 10) * power;
  const digits = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const steps = Math.ceil(max / step - 1e-9);
  const tick = (i: number) => Number((i * step).toFixed(digits));
  return { end: tick(steps), ticks: Array.from({ length: steps + 1 }, (_, i) => tick(i)) };
}
