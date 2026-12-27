import { deepStrictEqual } from "node:assert";
import { QUERY_TABLES, queryTables, type QueryTables } from "@loadsheet/core";
import { queries } from "@loadsheet/core/queries";
import { foldFacts, type Fact } from "@loadsheet/kit";
import { expect, it } from "vite-plus/test";
import { queryMode } from "../src/query.ts";

const day = "2026-11-20";
const harness = "claude-code";
const at = Date.parse(day) / 1000;
const key = { day, via: "cli", project: "owner/repo", threadId: "id", thread: "main" } as const;
const facts: Fact[] = [
  { type: "session", ...key },
  { type: "tokens", ...key, at, tokens: 10 },
  { type: "listed", ...key, item: "skill:check", chars: 30, bare: false },
  { type: "usage-skill", ...key, item: "skill:check" },
  { type: "usage-skill", ...key, item: "skill:unlisted" },
  { type: "usage-session", ...key },
  { type: "usage-title", threadId: "id", title: "Test" },
  { type: "usage-agent", threadId: "id", agent: "child", agentType: "test", parent: "parent" },
  {
    type: "usage-tokens",
    ...key,
    at,
    thread: "subagent",
    agent: "child",
    model: "test",
    input: 20,
    output: 5,
    cacheRead: 2,
    cacheWrite: 1,
    cacheWrite5m: 1,
    cacheWrite1h: 0,
    reasoning: 2,
    cacheRewrite: 0,
  },
  { type: "usage-tool", ...key, tool: "Read" },
  { type: "usage-wake", ...key, kind: "pull" },
  { type: "compaction", ...key, first: true, manual: false },
];
const stores = {
  pulls: [{ ...key, harness, model: "test", id: "id", state: "merged", linkedAt: at }],
  threadLinks: [{ harness, id: "id", thread: "host", opener: "other", relation: "fork" }],
} as const;

const compare = (only: ReadonlySet<keyof QueryTables>) => {
  const tables = (mode: ReturnType<typeof queryMode>) =>
    queryTables(
      [{ harness, items: [], tally: foldFacts(harness, facts, mode) }],
      { since: day, until: day },
      stores,
      only,
    );
  const actual = tables(queryMode(only));
  const full = tables("all");
  deepStrictEqual(actual, full);
  return { actual, full };
};

it("answers every audit query from the same tables as a full fold", () => {
  const only = new Set(queries.flatMap((query) => [...query.tables]));
  expect(queryMode(only)).toBe("audit");
  const { actual, full } = compare(only);
  expect(actual.skillCalls.map(({ item }) => item)).toEqual(["skill:check"]);
  for (const query of queries) deepStrictEqual(query.run(actual, {}), query.run(full, {}));
});

it("keeps thread details and falls back to all sections for mixed SQL", () => {
  const only = new Set<keyof QueryTables>([
    "threadTokens",
    "threadTools",
    "threadCompactions",
    "threadLinks",
    "titles",
    "wakes",
    "pulls",
  ]);
  expect(queryMode(only)).toBe("thread");
  const { actual } = compare(only);
  for (const key of only) expect(actual[key], key).toHaveLength(1);
  for (const mixed of [
    new Set([...only, "conversations" as const]),
    new Set(QUERY_TABLES.map(({ key }) => key)),
  ]) {
    expect(queryMode(mixed)).toBe("all");
    compare(mixed);
  }
});
