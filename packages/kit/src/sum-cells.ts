// Keys, sort order and blank cells of the counters `Accumulator` sums: each cell is found by a key
// of its fields joined with SEP, and every list comes out sorted by that key.
import type {
  Day,
  UsageActivityCell,
  UsageHourCell,
  UsageLimitCell,
  UsagePullCell,
  UsageSessionCell,
  UsageSkillCell,
  UsageSubagentCell,
  UsageThreadCell,
  UsageTokenCell,
  UsageToolCell,
  UsageTurnCell,
  UsageWakeCell,
} from "@loadsheet/schema";
import type { VersionSeen, WakeCell, WindowSeen } from "./fold.ts";

export const SEP = "\u0000";
export const sessionKey = (cell: { day: Day; harness: string; via: string }) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}`;
export const cellKey = (cell: { day: Day; harness: string; via: string; item: string }) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.item}`;
export const usageSessionKey = (
  cell: Pick<UsageSessionCell, "day" | "harness" | "via" | "project" | "thread">,
) => `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.thread}`;
export const usageTokenKey = (
  cell: Pick<UsageTokenCell, "day" | "harness" | "via" | "project" | "thread" | "model">,
) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.thread}${SEP}${cell.model}`;
export const usageTurnKey = usageSessionKey;
export const usageHourKey = (cell: Pick<UsageHourCell, "day" | "harness" | "thread" | "hour">) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.thread}${SEP}${String(cell.hour).padStart(2, "0")}`;
export const usageToolKey = (cell: Pick<UsageToolCell, "day" | "harness" | "thread" | "tool">) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.thread}${SEP}${cell.tool}`;
export const usageSkillKey = (
  cell: Pick<UsageSkillCell, "day" | "harness" | "via" | "project" | "thread" | "item">,
) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.thread}${SEP}${cell.item}`;
export const usageSubagentKey = (cell: UsageSubagentCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.type}${SEP}${cell.model}`;
export const usageWakeKey = (cell: UsageWakeCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.id}${SEP}${cell.kind}`;
export const usageThreadKey = (
  cell: Pick<UsageThreadCell, "day" | "harness" | "via" | "project" | "id">,
) => `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.id}`;
export const activityKey = (cell: Omit<UsageActivityCell, "runs">) =>
  `${cell.harness}${SEP}${cell.id}${SEP}${cell.via}${SEP}${cell.agent ?? ""}${SEP}${cell.project}${SEP}${cell.model}`;
export const threadTokenKey = (cell: {
  day: Day;
  harness: string;
  id: string;
  agent?: string;
  via: string;
  project: string;
  model: string;
}) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.id}${SEP}${cell.agent ?? ""}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.model}`;
export const threadToolKey = (cell: {
  day: Day;
  harness: string;
  id: string;
  agent?: string;
  tool: string;
}) => `${cell.day}${SEP}${cell.harness}${SEP}${cell.id}${SEP}${cell.agent ?? ""}${SEP}${cell.tool}`;
export const threadCompactionKey = (cell: {
  day: Day;
  harness: string;
  id: string;
  thread: "main" | "subagent";
  agent?: string;
}) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.id}${SEP}${cell.thread}${SEP}${cell.agent ?? ""}`;
export const agentKey = (agent: { harness: string; id: string; agent: string }) =>
  `${agent.harness}${SEP}${agent.id}${SEP}${agent.agent}`;
export const firstKey = (first: { harness: string; id: string }) =>
  `${first.harness}${SEP}${first.id}`;
export const wakeKey = (cell: Omit<WakeCell, "wakes">) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.id}${SEP}${cell.kind}`;
export const usageLimitKey = (cell: UsageLimitCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${String(cell.windowMinutes).padStart(9, "0")}`;
export const usagePullKey = (
  cell: Pick<UsagePullCell, "day" | "harness" | "via" | "project" | "model">,
) => `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.model}`;
export const versionKey = (seen: VersionSeen) =>
  `${seen.harness}${SEP}${seen.day}${SEP}${seen.version}`;
export const windowKey = (seen: WindowSeen) =>
  `${seen.harness}${SEP}${seen.day}${SEP}${String(seen.tokens).padStart(12, "0")}`;

export const byKey = <T>(key: (value: T) => string) => {
  return (a: T, b: T) => {
    const left = key(a);
    const right = key(b);
    return left < right ? -1 : left > right ? 1 : 0;
  };
};

/** `values` in the order `byKey(key)` gives, working out each key once. */
export const sortedBy = <T>(values: Iterable<T>, key: (value: T) => string): T[] =>
  Array.from(values, (value) => ({ key: key(value), value }))
    .sort(byKey((entry) => entry.key))
    .map((entry) => entry.value);

/** These maps already hold the sort keys. */
export const sortedValues = <T>(cells: ReadonlyMap<string, T>): T[] =>
  [...cells].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, cell]) => cell);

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
