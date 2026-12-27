import { deepStrictEqual } from "node:assert/strict";
import { expect, it } from "vite-plus/test";
import { foldFacts } from "../src/fold.ts";
import { StringTable } from "../src/node/cache-table.ts";
import { addTally, encodeTally, openTally } from "../src/node/cache-tally.ts";
import { Accumulator } from "../src/sum.ts";

const day = "2026-11-20";
const at = Date.parse(day) / 1000;
const base = { day, via: "cli", project: "org/app", threadId: "t" } as const;
const request = {
  ...base,
  type: "usage-tokens",
  thread: "main",
  model: "m",
  at,
  input: 2,
  output: 3,
  reasoning: 4,
  cacheRead: 5,
  cacheWrite: 10,
  cacheWrite5m: 6,
  cacheWrite1h: 7,
  cacheRewrite: 1,
  unsplit: 8,
  activeSeconds: 9,
} as const;

it("folds cached rows like their original tallies across query and activity windows", () => {
  const tally = foldFacts("h", [
    { type: "session", day, via: "cli", version: "1" },
    { type: "window", day, via: "cli", tokens: 100 },
    { type: "tokens", ...base, at, tokens: 10 },
    { type: "listed", day, via: "cli", item: "skill:a", bare: false, chars: 10 },
    { type: "usage-wake", ...base, thread: "main", kind: "pull" },
    { type: "usage-session", ...base, thread: "main" },
    request,
    { ...request, at: at + 3600 },
    { ...request, at: at + 7200, thread: "subagent", agent: "a" },
    { ...request, day: "2026-11-18", at: at - 172800 },
    { type: "usage-tool", day, thread: "main", threadId: "t", tool: "Read" },
    { type: "usage-hour", day, thread: "main", hour: 23, turns: 2 },
    { type: "usage-title", threadId: "t", title: "title" },
    { type: "usage-agent", threadId: "t", agent: "a", agentType: "worker", parent: "p" },
  ]);
  const table = new StringTable();
  const raw = openTally(encodeTally(tally, table));
  for (const mode of ["none", "rules", "all"] as const) {
    for (const floor of [undefined, at + 1]) {
      const create = () => new Accumulator([day, day], ["2026-11-19", day], undefined, mode, floor);
      const direct = create();
      const cached = create();
      for (const old of [true, false, false]) {
        direct.tally(tally, old);
        addTally(cached, raw, table.strings, old);
        deepStrictEqual(cached.result(), direct.result());
      }
    }
  }
});

it("forwards and restores independent listing orders, with the last equal reading winning", () => {
  const metadata = new Accumulator();
  const sum = new Accumulator(undefined, undefined, metadata);
  sum.order = 42;
  const add = (value: string, title: number, type: number, parent: number) => {
    const table = new StringTable();
    const tally = foldFacts("h", [
      { type: "usage-title", threadId: "t", title: value },
      { type: "usage-agent", threadId: "t", agent: "a", agentType: value, parent: value },
    ]);
    addTally(sum, openTally(encodeTally(tally, table)), table.strings, false, {
      titles: [title],
      agents: [type],
      openers: [parent],
    });
    expect(sum.order).toBe(42);
  };
  add("first", 4, 5, 6);
  add("second", 4, 2, 1);
  add("third", 3, 5, 0);
  expect(sum.usageResult()).toBeUndefined();
  expect(metadata.metadataOrders()).toStrictEqual({ titles: [4], agents: [5], openers: [6] });
  expect(metadata.usageResult()).toStrictEqual({
    sessions: [],
    tokens: [],
    titles: [{ harness: "h", id: "t", title: "second" }],
    agents: [{ harness: "h", id: "t", agent: "a", type: "third" }],
    agentTree: [{ harness: "h", id: "t", agent: "a", parent: "first" }],
  });
});
