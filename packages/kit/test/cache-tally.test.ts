import { deepStrictEqual } from "node:assert/strict";
import { expect, it } from "vite-plus/test";
import { foldFacts } from "../src/fold.ts";
import { StringTable } from "../src/node/cache-table.ts";
import {
  addTally,
  decodeTally,
  encodeTally,
  openTally,
  retableTally,
} from "../src/node/cache-tally.ts";
import { LATER, sessions } from "../src/node/cache-tally-sections.ts";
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
  for (const mode of ["none", "rules", "audit", "thread", "all"] as const) {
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

it("keeps StringTable eager/lazy first-occurrence semantics and full encode/retable parity across all sections", () => {
  // Duplicate strings in append-only tables keep the first occurrence index.
  const lazy = StringTable.from(["a", "b", "a", "c"]);
  expect(lazy.ref("a")).toBe(0);
  expect(lazy.ref("b")).toBe(1);
  expect(lazy.ref("c")).toBe(3);
  expect(lazy.ref("d")).toBe(4);
  expect(lazy.strings).toStrictEqual(["a", "b", "a", "c", "d"]);

  const eager = new StringTable();
  expect(eager.ref("x")).toBe(0);
  expect(eager.ref("y")).toBe(1);
  expect(eager.ref("x")).toBe(0);

  const tally = foldFacts("h", [
    { type: "session", day, via: "cli", version: "1.0" },
    { type: "window", day, via: "cli", tokens: 200_000 },
    { type: "tokens", ...base, at, tokens: 500 },
    { type: "listed", day, via: "cli", item: "skill:brew", bare: false, chars: 40 },
    { type: "usage-session", ...base, thread: "main" },
    { type: "compaction", ...base, thread: "main", manual: true, first: true },
    request,
    { ...request, at: at + 60, thread: "subagent", agent: "sub-1" },
    {
      type: "usage-turn",
      day,
      via: "cli",
      project: "org/app",
      thread: "main",
      turns: 1,
      interrupted: 0,
      timed: 1,
      durationMs: 180_000,
      toolCalls: 3,
      withSubagents: 1,
      longer: [0, 1],
    },
    {
      type: "usage-turn",
      day,
      via: "cli",
      project: "org/app",
      thread: "subagent",
      turns: 1,
      interrupted: 0,
      toolCalls: 1,
      withSubagents: 0,
    },
    { type: "usage-hour", day, thread: "main", hour: 12, turns: 1, activeSeconds: 45 },
    { type: "usage-tool", day, thread: "main", threadId: "t", tool: "Read", errors: 1 },
    {
      type: "usage-limit",
      day,
      windowMinutes: 300,
      reached: 0,
      usedPercent: 42,
      at,
      resetsAt: at + 3600,
    },
    { type: "usage-skill", ...base, thread: "main", item: "skill:brew" },
    {
      type: "usage-pull",
      day,
      via: "cli",
      project: "org/app",
      model: "m",
      state: "merged",
      stale: false,
      mergeSeconds: 120,
      commits: 2,
      commitsAfterOpen: 0,
    },
    { type: "usage-title", threadId: "t", title: "Full section roundtrip" },
    { type: "usage-agent", threadId: "t", agent: "sub-1", agentType: "Explore", parent: "p-0" },
    { type: "usage-wake", ...base, thread: "main", kind: "pull" },
  ]);

  // Verify section.encode(tally, ref) stays 100% compatible with section.encodeTable(tally, table)
  const viaTable = new StringTable();
  const viaRef = new StringTable();
  const refOf = (text: string) => viaRef.ref(text);
  deepStrictEqual(sessions.encodeTable(tally, viaTable), sessions.encode(tally, refOf));
  for (const sec of LATER) {
    deepStrictEqual(sec.encodeTable(tally, viaTable), sec.encode(tally, refOf));
  }
  deepStrictEqual(viaTable.strings, viaRef.strings);

  // Full encodeTally -> decodeTally + retableTally across local remap, shared remap, and >4096 direct paths
  const srcTable = new StringTable();
  const encoded = openTally(encodeTally(tally, srcTable));
  deepStrictEqual(decodeTally(encoded, srcTable.strings), tally);

  const destLocal = new StringTable(["seed"]);
  const retabledLocal = openTally(retableTally(encoded, srcTable.strings, destLocal));
  deepStrictEqual(decodeTally(retabledLocal, destLocal.strings), tally);

  const destShared = new StringTable(["seed"]);
  const sharedRemap = new Int32Array(srcTable.strings.length).fill(-1);
  const retabledShared = openTally(
    retableTally(encoded, srcTable.strings, destShared, sharedRemap),
  );
  deepStrictEqual(retabledShared, retabledLocal);
  deepStrictEqual(destShared.strings, destLocal.strings);

  // Direct path (>4096 strings in `from`, no sharedRemap)
  const bigFrom = [...srcTable.strings, ...Array.from({ length: 4100 }, (_, i) => `pad-${i}`)];
  const destDirect = new StringTable(["seed"]);
  const retabledDirect = openTally(retableTally(encoded, bigFrom, destDirect));
  deepStrictEqual(retabledDirect, retabledLocal);
  deepStrictEqual(destDirect.strings, destLocal.strings);
});
