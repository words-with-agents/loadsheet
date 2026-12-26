// The usage parts a Scan carries for the rules that judge what the named queries measure: built
// from the same tables as `loadsheet usage query`, inside the Scan's window, as counters with no
// more than the tables hold. A Report leaves them out of its usage (`withoutRuleParts`).
import type {
  Scan,
  Usage,
  UsagePullSpendCell,
  UsageSubagentCell,
  UsageWakeCell,
} from "@loadsheet/schema";
import { pullSpends } from "./spend-after-pull.ts";
import { addRuns, indexAgents, runDays } from "./table-rows.ts";
import { queryTables, type StorePull, type TallyPart } from "./tables.ts";

const SEP = "\u0000";

const sumBy = <T>(cells: Map<string, T>, key: string, blank: () => T, add: (cell: T) => void) => {
  let cell = cells.get(key);
  if (!cell) cells.set(key, (cell = blank()));
  add(cell);
};

/** Subagents by type and model, wakes by thread and kind, and each day's pull requests with what their threads spent after the link. */
export const ruleUsage = (
  parts: readonly TallyPart[],
  range: { since: string; until: string },
  stores: { readonly pulls: readonly StorePull[] } = { pulls: [] },
): Pick<Usage, "subagents" | "wakes" | "pullSpend"> => {
  const tables = queryTables(parts, range, stores, new Set(["pulls", "wakes"]));
  const linked = new Set<string>();
  for (const { harness, thread, linkedAt } of tables.pulls)
    if (thread !== null && linkedAt !== null) linked.add(`${harness} ${thread}`);
  const dayOfRun = runDays(range);
  const include = (harness: string, id: string, type: string | null) =>
    type !== null || linked.has(`${harness} ${id}`);
  for (const { tally } of parts) {
    if (!tally.spend?.length || (!linked.size && !tally.usage?.agents?.length)) continue;
    addRuns(tables, tally, dayOfRun, indexAgents(tally.usage?.agents), include);
  }
  const subagents = new Map<string, UsageSubagentCell>();
  for (const row of tables.runs) {
    // A subagent whose type was never read cannot be named in a finding or fixed.
    if (row.thread !== "subagent" || row.agentType === null) continue;
    const { day, harness, via, agentType: type, model } = row;
    sumBy(
      subagents,
      [day, harness, via, type, model].join(SEP),
      () => ({ day, harness, via, type, model, requests: 0, context: 0 }),
      (cell) => {
        cell.requests += row.requests;
        cell.context += row.context;
      },
    );
  }
  const wakes = new Map<string, UsageWakeCell>();
  for (const row of tables.wakes) {
    const { day, harness, via, id, kind } = row;
    sumBy(
      wakes,
      [day, harness, via, id, kind].join(SEP),
      () => ({ day, harness, via, id, kind, wakes: 0 }),
      (cell) => (cell.wakes += row.wakes),
    );
  }
  const pullSpend = new Map<string, UsagePullSpendCell>();
  const blank = (day: string, harness: string, via: string) => () => ({
    day,
    harness,
    via,
    pulls: 0,
    joined: 0,
    tokens: 0,
  });
  for (const { day, harness, via } of tables.pulls)
    sumBy(pullSpend, [day, harness, via].join(SEP), blank(day, harness, via), (cell) => {
      cell.pulls += 1;
    });
  for (const { pull, tokens } of pullSpends(tables).spends) {
    const { day, harness, via } = pull;
    sumBy(pullSpend, [day, harness, via].join(SEP), blank(day, harness, via), (cell) => {
      cell.joined += 1;
      cell.tokens += tokens;
    });
  }
  const sorted = <T>(cells: Map<string, T>) =>
    [...cells].sort(([a], [b]) => (a < b ? -1 : +(a > b))).map(([, cell]) => cell);
  return {
    ...(subagents.size ? { subagents: sorted(subagents) } : {}),
    ...(wakes.size ? { wakes: sorted(wakes) } : {}),
    ...(pullSpend.size ? { pullSpend: sorted(pullSpend) } : {}),
  };
};

/** `scan` with the rule usage of its own window added, from the Tallies and pull links it was built from. */
export const withRuleUsage = (
  scan: Scan,
  parts: readonly TallyPart[],
  stores: { readonly pulls: readonly StorePull[] } = { pulls: [] },
): Scan => {
  const [since, until] = scan.window;
  const added = ruleUsage(parts, { since, until }, stores);
  if (!added.subagents && !added.wakes && !added.pullSpend) return scan;
  return { ...scan, usage: { ...(scan.usage ?? { sessions: [], tokens: [] }), ...added } };
};
