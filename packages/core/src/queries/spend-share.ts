import { PRICES } from "../wrapped/usage.ts";
import { defineQuery, percentOf, periods, titled, type QueryRow } from "./query.ts";
import type { TokenRow } from "./tables.ts";

const tokensOf = (row: TokenRow) =>
  row.input + row.output + row.cacheRead + row.cacheWrite + row.unsplit;

interface Group {
  requests: number;
  tokens: number;
  usd: number | null;
}

const add = (groups: Map<string, Group>, name: string, row: TokenRow, tokens: number) => {
  let group = groups.get(name);
  if (!group) {
    group = { requests: 0, tokens: 0, usd: null };
    groups.set(name, group);
  }
  group.requests += row.requests;
  group.tokens += tokens;
  if (row.usd !== null) group.usd = (group.usd ?? 0) + row.usd;
};

/** Heaviest in dollars first, with each group's share of the priced dollars. */
const shareBy = (groups: Map<string, Group>): QueryRow[] => {
  const priced = [...groups.values()].reduce((sum, group) => sum + (group.usd ?? 0), 0);
  return [...groups]
    .sort(
      ([a, x], [b, y]) =>
        (y.usd ?? -1) - (x.usd ?? -1) || y.tokens - x.tokens || (a < b ? -1 : +(a > b)),
    )
    .map(([name, group]) => ({
      name,
      requests: group.requests,
      tokens: group.tokens,
      usd: group.usd,
      share: group.usd === null ? null : percentOf(group.usd, priced),
    }));
};

const COLUMNS = (name: string) => [
  { key: "name", label: name },
  { key: "requests", label: "requests", format: "count" as const },
  { key: "tokens", label: "tokens", format: "tokens" as const },
  { key: "usd", label: "list $", format: "usd" as const },
  { key: "share", label: "share", format: "percent" as const },
];

export const spendShare = defineQuery({
  id: "spend-share",
  title: "Spend by model and thread",
  why: "Which models and which threads, main conversations or subagents, the tokens would cost at list prices: where a cheaper model or fewer subagents saves the most.",
  when: "After changing models, subagent use or instructions, with --split-at the day of the change.",
  related: ["first-turn-context", "skill-weight"],
  run: (tables, options) => {
    const buckets = periods(options.splitAt).map((period) => ({
      ...period,
      models: new Map<string, Group>(),
      threads: new Map<string, Group>(),
    }));
    let priced = 0;
    let total = 0;
    for (const row of tables.tokens) {
      const { models, threads } = buckets[0]!.has(row.day) ? buckets[0]! : buckets[1]!;
      const tokens = tokensOf(row);
      total += tokens;
      if (row.usd !== null) priced += tokens;
      add(models, row.model, row, tokens);
      add(threads, row.thread, row, tokens);
    }
    const sections = buckets.flatMap(({ name, models, threads }) => {
      return [
        {
          title: titled("Models", name),
          columns: COLUMNS("model"),
          rows: shareBy(models),
        },
        {
          title: titled("Threads", name),
          columns: COLUMNS("thread"),
          rows: shareBy(threads),
        },
      ];
    });
    return {
      sections,
      coverage: [{ join: "tokens with a list price", matched: priced, total, unit: "tokens" }],
      notes: [
        `List prices of ${PRICES.fetched}: what the tokens would cost on the API, not what was paid.`,
        "Shares are of the priced dollars; a model with no list price shows none.",
      ],
    };
  },
});
