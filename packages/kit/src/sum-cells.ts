// Keys, sort order and blank cells of the counters `Accumulator` sums: each cell is found by a key
// of its fields joined with SEP, and every list comes out sorted by that key.
import type {
  Day,
  UsageLimitCell,
  UsageSubagentCell,
  UsageTurnCell,
  UsageWakeCell,
} from "@loadsheet/schema";
import type { WakeCell } from "./fold.ts";

export const SEP = "\u0000";
export const sessionKey = (day: Day, harness: string, via: string) =>
  `${day}${SEP}${harness}${SEP}${via}`;
export const projectKey = (day: Day, harness: string, via: string, project: string, name: string) =>
  `${day}${SEP}${harness}${SEP}${via}${SEP}${project}${SEP}${name}`;
export const usageSubagentKey = (cell: UsageSubagentCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.type}${SEP}${cell.model}`;
export const usageWakeKey = (cell: UsageWakeCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.id}${SEP}${cell.kind}`;
export const activityKey = (
  harness: string,
  id: string,
  via: string,
  agent: string | undefined,
  project: string,
  model: string,
) => `${harness}${SEP}${id}${SEP}${via}${SEP}${agent ?? ""}${SEP}${project}${SEP}${model}`;
export const threadTokenKey = (
  day: Day,
  harness: string,
  id: string,
  agent: string | undefined,
  via: string,
  project: string,
  model: string,
) =>
  `${day}${SEP}${harness}${SEP}${id}${SEP}${agent ?? ""}${SEP}${via}${SEP}${project}${SEP}${model}`;
export const threadCompactionKey = (cell: {
  day: Day;
  harness: string;
  id: string;
  thread: "main" | "subagent";
  agent?: string;
}) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.id}${SEP}${cell.thread}${SEP}${cell.agent ?? ""}`;
export const agentKey = (harness: string, id: string, agent: string) =>
  `${harness}${SEP}${id}${SEP}${agent}`;
export const threadKey = (harness: string, id: string) => `${harness}${SEP}${id}`;
export const wakeKey = (cell: Omit<WakeCell, "wakes">) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.id}${SEP}${cell.kind}`;
export const usageLimitKey = (cell: UsageLimitCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${String(cell.windowMinutes).padStart(9, "0")}`;
export const versionKey = (harness: string, day: Day, version: string) =>
  `${harness}${SEP}${day}${SEP}${version}`;
export const windowKey = (harness: string, day: Day, tokens: number) =>
  `${harness}${SEP}${day}${SEP}${String(tokens).padStart(12, "0")}`;

export const byKey = <T>(key: (value: T) => string) => {
  return (a: T, b: T) => {
    const left = key(a);
    const right = key(b);
    return left < right ? -1 : left > right ? 1 : 0;
  };
};

/** Collect the sort keys once, checking whether insertion order already matches. */
export const sortedValues = <T>(cells: ReadonlyMap<string, T>): T[] => {
  if (cells.size < 2) return [...cells.values()];
  const keys: string[] = [];
  let ordered = true;
  for (const key of cells.keys()) {
    if (ordered && keys.length && key < keys[keys.length - 1]!) ordered = false;
    keys.push(key);
  }
  if (ordered) return [...cells.values()];
  keys.sort();
  const values: T[] = [];
  for (const key of keys) values.push(cells.get(key)!);
  return values;
};

/** Sort the common prefix once per group, then only the item or tool names within it. */
export const sortedGroups = <T>(groups: Map<string, Map<string, T>>): T[] => {
  const values: T[] = [];
  for (const group of sortedValues(groups)) {
    for (const cell of sortedValues(group)) values.push(cell);
  }
  return values;
};

/** A first and a last day, inclusive. */
export type Span = readonly [Day, Day];

export const inSpan = (span: Span | false | undefined): ((day: Day) => boolean) =>
  span === false ? () => false : span ? (day) => day >= span[0] && day <= span[1] : () => true;

const TONE = ["spoke", "yelled", "shouted", "swore", "thanked"] as const;

type Tone = { readonly [K in (typeof TONE)[number]]?: number };

/** Adds tone counters into `cell`, each written only when some are counted, so cells without them keep their shape. */
export const addTone = (cell: UsageTurnCell, from: Tone): void => {
  for (const key of TONE) if (from[key]) cell[key] = (cell[key] ?? 0) + from[key];
};

/** The cell at `key`, created when there is none yet. */
export const cellIn = <T>(cells: Map<string, T>, key: string, create: () => NoInfer<T>): T => {
  const cell = cells.get(key);
  if (cell) return cell;
  const blank = create();
  cells.set(key, blank);
  return blank;
};
