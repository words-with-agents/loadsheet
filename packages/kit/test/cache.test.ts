import { deepStrictEqual } from "node:assert";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { sumTallies } from "../src/index.ts";
import {
  encodeValue,
  KeptEntries,
  openCache,
  type CachedFile,
  type HarnessCache,
} from "../src/node/cache.ts";
import { StringTable } from "../src/node/cache-table.ts";
import { decodeTally, encodeTally, openTally } from "../src/node/cache-tally.ts";
import { Accumulator } from "../src/sum.ts";

const CODE = "test-code";

let dir: string;

beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-cache-"));
});

afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

const open = () => openCache(dir, "fake", CODE);

const sumCached = (
  cache: HarnessCache,
  files: readonly CachedFile[],
  window: readonly [string, string],
) => {
  const sum = new Accumulator(window);
  for (const file of files) cache.add(sum, file);
  return sum.result();
};

const cell = (day: string, via: string, item: string, n: number) => ({
  day,
  harness: "fake",
  via,
  item,
  sessions: n,
  bare: n % 2,
  chars: n * 31,
  byModel: n * 2,
  byUser: 0,
});

const usageSession = (day: string, project: string, thread: "main" | "subagent", n: number) => ({
  day,
  harness: "fake",
  via: "cli",
  project,
  thread,
  sessions: n,
  compacted: n % 2,
  compactions: n * 2,
  manualCompactions: n % 3,
});

const usageTokens = (
  day: string,
  project: string,
  thread: "main" | "subagent",
  model: string,
  n: number,
) => ({
  day,
  harness: "fake",
  via: "cli",
  project,
  thread,
  model,
  requests: n,
  input: n * 10,
  output: n * 20,
  reasoning: n * 5,
  cacheRead: n * 1000,
  cacheWrite: n * 300,
  cacheWrite5m: n * 100,
  cacheWrite1h: n * 150,
  cacheRewrite: n * 40,
  // Odd cells carry active seconds, even ones keep the shape without them.
  ...(n % 2 ? { activeSeconds: n * 60 } : {}),
});

/** A cached file with cells in several groups and a state that uses every JSON type. */
const at = (iso: string) => Date.parse(iso) / 1000;

const cachedFile = (seed: number): CachedFile => ({
  size: 1000 + seed,
  mtimeMs: 1763980000000.5 + seed,
  ctimeMs: 1763980000001.25 + seed,
  hasTail: seed % 2 === 1,
  hasSessions: true,
  position: {
    offset: 900 + seed,
    guardLength: 64,
    guardHash: 4294967295 - seed,
    state: {
      day: "2026-11-22",
      started: true,
      tokens: false,
      nothing: null,
      listed: { "skill:alpha": true, "mcp:files": true, "12": true },
      mcp: { files: 11, other: -2.5, big: 1e21 },
      order: ["skill:alpha", 3, [], {}, [null, false, ["deep", { x: "skill:alpha" }]]],
      empty: {},
      ...JSON.parse('{"__proto__": {"polluted": true}}'),
      seed,
    },
  },
  tally: {
    sessions: [
      {
        day: "2026-11-22",
        harness: "fake",
        via: "cli",
        sessions: 1,
        fixedTokens: 1200,
        measured: 1,
      },
      {
        day: "2026-11-23",
        harness: "fake",
        via: "app",
        sessions: seed,
        fixedTokens: 0,
        measured: 0,
      },
    ],
    cells: [
      cell("2026-11-22", "cli", "mcp:files", 1),
      cell("2026-11-22", "cli", "skill:alpha", 2 + seed),
      cell("2026-11-23", "app", "skill:alpha", 3),
      cell("2026-11-23", "cli", "skill:alpha", 4),
    ],
    versions: [{ harness: "fake", day: "2026-11-22", version: "1.2.0" }],
    windows: [{ harness: "fake", day: "2026-11-23", tokens: 200_000 + seed }],
    usage: {
      sessions: [
        { ...usageSession("2026-11-22", "acme/web", "main", 1), spoke: 1, yelled: 1 },
        usageSession("2026-11-22", "acme/web", "subagent", 2 + seed),
        usageSession("2026-11-23", "~/scratch", "main", seed),
      ],
      tokens: [
        usageTokens("2026-11-22", "acme/web", "main", "model-a", 1),
        usageTokens("2026-11-22", "acme/web", "main", "model-b", seed),
        usageTokens("2026-11-23", "unknown", "subagent", "model-a", 3),
      ],
      turns: [
        {
          day: "2026-11-22",
          harness: "fake",
          via: "cli",
          project: "acme/web",
          thread: "main",
          turns: 2 + seed,
          interrupted: 1,
          timed: 2,
          durationMs: 61_000 * seed,
          toolCalls: 9,
          withSubagents: seed % 2,
          longer: [2, 2, 1, 1, 0, 0, 0, 0, 0, 0],
          spoke: 2,
          yelled: 1,
          shouted: 1,
          thanked: 1 + seed,
        },
      ],
      hours: [
        {
          day: "2026-11-22",
          harness: "fake",
          thread: "main",
          hour: 0,
          requests: seed,
          turns: 1,
          activeSeconds: 300 + seed,
        },
        { day: "2026-11-22", harness: "fake", thread: "subagent", hour: 23, requests: 4, turns: 0 },
      ],
      tools: [
        { day: "2026-11-22", harness: "fake", thread: "main", tool: "Bash", calls: seed },
        { day: "2026-11-23", harness: "fake", thread: "main", tool: "mcp:linear", calls: 2 },
        {
          day: "2026-11-23",
          harness: "fake",
          thread: "main",
          tool: "other",
          calls: 3,
          unattributedMcp: 2,
        },
      ],
      skills: [
        {
          day: "2026-11-22",
          harness: "fake",
          via: "cli",
          project: "acme/web",
          thread: "main",
          item: "skill:alpha",
          calls: 1 + seed,
        },
        {
          day: "2026-11-22",
          harness: "fake",
          via: "cli",
          project: "acme/web",
          thread: "subagent",
          item: "skill:alpha",
          calls: 2,
        },
        {
          day: "2026-11-23",
          harness: "fake",
          via: "app",
          project: "~/scratch",
          thread: "main",
          item: "skill:beta",
          calls: seed,
        },
      ],
      threads: [
        {
          day: "2026-11-22",
          harness: "fake",
          via: "cli",
          project: "acme/web",
          id: "0123456789abcdef",
          requests: 2,
          tokens: 1000 * seed,
        },
        {
          day: "2026-11-23",
          harness: "fake",
          via: "cli",
          project: "~/scratch",
          id: `thread-${seed}`,
          requests: seed,
          tokens: 40,
        },
      ],
      titles: [
        { harness: "fake", id: "0123456789abcdef", title: `Fix the build, take ${seed}` },
        { harness: "fake", id: `thread-${seed}`, title: "Notes" },
      ],
      activity: [
        {
          harness: "fake",
          id: "0123456789abcdef",
          via: "cli",
          project: "acme/web",
          model: "model-a",
          runs: [at("2026-11-22T10:00:00Z"), at("2026-11-22T10:04:00Z"), 2 + seed],
        },
        {
          harness: "fake",
          id: "0123456789abcdef",
          via: "cli",
          agent: `agent-${seed}`,
          project: "acme/web",
          model: "model-b",
          runs: [at("2026-11-22T23:58:00Z") + seed, at("2026-11-23T00:01:00Z"), 1],
        },
      ],
      agents: [
        { harness: "fake", id: "0123456789abcdef", agent: `agent-${seed}`, type: "Explore" },
        { harness: "fake", id: "0123456789abcdef", agent: `nested-${seed}`, type: "Plan" },
      ],
      agentTree: [
        {
          harness: "fake",
          id: "0123456789abcdef",
          agent: `nested-${seed}`,
          parent: `agent-${seed}`,
        },
        {
          harness: "fake",
          id: "0123456789abcdef",
          agent: `untyped-${seed}`,
          parent: `nested-${seed}`,
        },
      ],
      limits: [
        { day: "2026-11-22", harness: "fake", windowMinutes: 0, reached: seed },
        {
          day: "2026-11-22",
          harness: "fake",
          windowMinutes: 300,
          usedPercent: 37.5 + seed,
          at: 1_763_980_000 + seed * (seed % 2 ? 1 : -1),
          resetsAt: 1_763_990_000 + seed,
          peakUsedPercent: 99.25,
          reached: 0,
        },
        {
          day: "2026-11-23",
          harness: "fake",
          windowMinutes: 10_080,
          usedPercent: 0,
          at: 1_764_000_000.125,
          peakUsedPercent: 0,
          reached: 1,
        },
      ],
    },
    listedSkills: [
      { day: "2026-11-22", item: "skill:alpha" },
      { day: "2026-11-23", item: "skill:local" },
    ],
  },
});

const cacheFile = () => NodePath.join(dir, "fake.cache");

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/** A cache file's lines, split into their fields with the sum left off. */
type Line = string[];

const lines = async (): Promise<Line[]> =>
  (await NodeFSP.readFile(cacheFile(), "utf8"))
    .split("\n")
    .slice(0, -1)
    .map((line) => line.split("\t").slice(0, -1));

const generationOf = (all: Line[]) =>
  (JSON.parse(all[0]![1]!) as { generation: string }).generation;

/** A line as loadsheet writes it: the header hashes its text, the others the generation and theirs. */
const sealed = (fields: Line, generation: string, header = false) => {
  const text = fields.join("\t");
  const sum = header ? sha256(text) : crc32(text, crc32(generation)).toString(16).padStart(8, "0");
  return `${text}\t${sum}\n`;
};

/** Writes `all` the way loadsheet would have, with every sum recomputed from the header's generation. */
const writeLines = async (all: Line[]) => {
  const generation = generationOf(all);
  await NodeFSP.writeFile(
    cacheFile(),
    all.map((fields, index) => sealed(fields, generation, index === 0)).join(""),
  );
};

/** Lines added to the end of the file, summed for `generation`. */
const append = async (generation: string, ...added: Line[]) => {
  await NodeFSP.appendFile(cacheFile(), added.map((fields) => sealed(fields, generation)).join(""));
};

/** An `F` line's meta, state and tally as parsed JSON. */
interface Entry {
  meta: unknown[];
  state: unknown;
  tally: unknown[][];
}

const findLine = (all: Line[], key: string) =>
  all.findIndex((fields) => fields[0] === "F" && fields[1] === key);

const entryOf = (all: Line[], key: string): Entry => {
  const [, , meta, state, tally] = all[findLine(all, key)]!;
  return { meta: JSON.parse(meta!), state: JSON.parse(state!), tally: JSON.parse(tally!) };
};

const setEntry = (all: Line[], key: string, entry: Entry) => {
  all[findLine(all, key)] = [
    "F",
    key,
    JSON.stringify(entry.meta),
    JSON.stringify(entry.state),
    JSON.stringify(entry.tally),
  ];
};

/** Every string of the file, as its `S` lines give them. */
const stringsOf = (all: Line[]) =>
  all.filter((fields) => fields[0] === "S").flatMap((fields) => JSON.parse(fields[2]!) as string[]);

const fileKeys = (all: Line[]) =>
  all.filter((fields) => fields[0] === "F").map((fields) => fields[1]);

/** Saves entries 1 to `count`, keyed `f1`, `f2`, and so on. */
const fill = async (count: number) => {
  const files = new Map<string, CachedFile>();
  for (let seed = 1; seed <= count; seed += 1) files.set(`f${seed}`, cachedFile(seed));
  await (await open()).save(files);
};

/** Opens the cache and gets every key. */
const openAll = async (count: number) => {
  const cache = await open();
  const files = new Map<string, CachedFile>();
  for (let seed = 1; seed <= count; seed += 1) files.set(`f${seed}`, cache.get(`f${seed}`)!);
  return { cache, files };
};

const answers = ["0123456789abcdef+", "fedcba9876543210-"];

describe("the scan cache file", () => {
  it("keeps duplicate string positions and indexes the first occurrence on append", () => {
    const source = ["one", "two", "one", "three", "two"];
    const table = StringTable.from(source);
    source[0] = "changed";
    deepStrictEqual(
      ["two", "one", "next"].map((x) => table.ref(x)),
      [1, 0, 5],
    );
    deepStrictEqual(table.strings, ["one", "two", "one", "three", "two", "next"]);
  });

  it("drops a deleted file even when a new one balances the count on a stamped save", async () => {
    const initial = await open();
    expect(
      await initial.save(
        new Map(["stay", "gone"].map((p, i) => [initial.key(p), cachedFile(i + 1)])),
      ),
    ).toBe(true);
    const cache = await open();
    const next = new Map([[cache.key("new"), cachedFile(3)]]);
    expect(
      await cache.save(next, undefined, undefined, true, {
        files: ["stay"],
        stamp: initial.stamp!,
      }),
    ).toBe(true);
    const final = await open();
    expect(final.get(final.key("gone"))).toBeUndefined();
    for (const path of ["stay", "new"]) expect(final.get(final.key(path))).toBeDefined();
  });

  it("reports an unsuccessful save when the cache directory cannot be created", async () => {
    const file = NodePath.join(dir, "file");
    await NodeFSP.writeFile(file, "");
    const cache = await openCache(file, "fake", CODE);
    expect(await cache.save(new Map([["one", cachedFile(1)]]))).toBe(false);
    expect(cache.stamp).toBeUndefined();
  });

  it("keeps the session and tail flags independent and only opens state when needed", async () => {
    const empty = {
      ...cachedFile(1),
      hasSessions: false,
      tally: { sessions: [], cells: [], versions: [] },
    };
    await (
      await open()
    ).save(
      new Map([
        ["empty", empty],
        ["full", cachedFile(2)],
      ]),
    );
    const all = await lines();
    expect(entryOf(all, "empty").meta[3]).toBe(1);
    expect(entryOf(all, "full").meta[3]).toBe(2);
    const entry = entryOf(all, "full");
    entry.state = [0];
    setEntry(all, "full", entry);
    await writeLines(all);

    const cache = await open();
    expect(cache.get("empty", "lazy")?.hasSessions).toBe(false);
    const file = cache.get("full", "lazy")!;
    expect(file.hasSessions).toBe(true);
    const sum = new Accumulator();
    cache.add(sum, file);
    expect(sum.result()).toEqual(sumTallies([cachedFile(2).tally]));
    expect(() => file.position.state).toThrow();
    expect(cache.get("full")).toBeUndefined();
  });

  it("copies live file bodies unchanged on repair and reseals them for the new generation", async () => {
    await fill(3);
    const before = await lines();
    // Extra whitespace is valid JSON and would disappear if the line were re-encoded.
    before[findLine(before, "f1")]![2] += " ";
    await writeLines(before);
    await NodeFSP.appendFile(cacheFile(), "F\ttorn");
    const cache = await open();
    const entries = new Map(["f1", "f2", "f3"].map((key) => [key, cache.get(key, "lazy")!]));
    await cache.save(entries);
    const after = await lines();
    expect(generationOf(after)).not.toBe(generationOf(before));
    expect(after.slice(1)).toEqual(before.slice(1));
    const reopened = await openAll(3);
    expect(reopened.files).toEqual(entries);
  });

  it.each([1, 100])(
    "repairs multiple batches with %i replacements and an unread corrupt entry",
    async (count) => {
      const original = new Map<string, CachedFile>();
      for (let i = 1; i <= 620; i++) original.set(`f${i}`, cachedFile(i % 50));
      await (await open()).save(original);
      const before = await lines();
      before[findLine(before, "f511")]![3] = "invalid";
      await writeLines(before);
      await NodeFSP.appendFile(cacheFile(), "torn");
      const cache = await open();
      const next = new Map<string, CachedFile>();
      for (let i = 1; i <= count; i++) {
        const file = cachedFile(i % 50);
        next.set(`f${i}`, { ...file, position: { ...file.position, state: "prueba 🐙" } });
      }
      await cache.save(next, undefined, undefined, false);
      const after = await open();
      expect(generationOf(await lines())).not.toBe(generationOf(before));
      expect(after.get("f511")).toBeUndefined();
      for (const key of ["f1", "f500", "f501", "f620"]) {
        expect(after.get(key)).toEqual(next.get(key) ?? original.get(key));
      }
    },
  );

  it("retains live records through small repairs and eventually drops stale strings", async () => {
    await fill(20);
    const before = await lines();
    before[findLine(before, "f1")]![2] += " ";
    await writeLines(before);
    for (let round = 1; round <= 4; round++) {
      await NodeFSP.appendFile(cacheFile(), "torn");
      const { cache, files } = await openAll(20);
      files.set("f20", cachedFile(20 + round));
      await cache.save(files);
      const after = await lines();
      if (round === 1) expect(after[findLine(after, "f1")]).toEqual(before[findLine(before, "f1")]);
      expect((await open()).get("f20")).toEqual(cachedFile(20 + round));
    }
    expect(stringsOf(await lines())).not.toContain("Fix the build, take 20");
  });

  it("rejects a malformed late section before adding any cached counters", async () => {
    await fill(1);
    const all = await lines();
    const entry = entryOf(all, "f1");
    entry.tally.at(-1)!.push(-1);
    setEntry(all, "f1", entry);
    await writeLines(all);
    const cache = await open();
    const sum = new Accumulator(undefined, undefined, undefined, "none");
    expect(() => cache.add(sum, cache.get("f1", "lazy")!)).toThrow();
    expect(sum.result()).toEqual(sumTallies([]));
  });

  it("round-trips spend with unknown and not-yet-started prompt times", async () => {
    const file = cachedFile(1);
    const time = at("2026-11-22T10:00:00Z");
    const run = {
      harness: "fake",
      id: "session",
      via: "cli",
      project: "unknown",
      model: "model",
    };
    const tally = {
      ...file.tally,
      spend: [
        { ...run, runs: [time, time, 1, 100, 80, 0] },
        { ...run, agent: "worker", runs: [time, time, 1, 200, 150, -1] },
      ],
    };
    await (await open()).save(new Map([["one", { ...file, tally }]]));
    expect((await open()).get("one")?.tally.spend).toEqual(tally.spend);
  });

  it("round-trips tokens and tool calls per thread", async () => {
    const file = cachedFile(1);
    const time = at("2026-11-22T10:00:00Z");
    const key = { day: "2026-11-22", harness: "fake", id: "session" };
    const counts = {
      requests: 3,
      input: 4,
      output: 5,
      reasoning: 2,
      cacheRead: 600,
      cacheWrite: 70,
      cacheWrite5m: 60,
      cacheWrite1h: 10,
      unsplit: 0,
      activeSeconds: 90,
      first: time,
      last: time + 120,
    };
    const tally = {
      ...file.tally,
      threadTokens: [
        { ...key, via: "cli", project: "unknown", model: "model", ...counts },
        { ...key, agent: "worker", via: "cli", project: "unknown", model: "model", ...counts },
      ],
      threadTools: [
        { ...key, tool: "Bash", calls: 7, errors: 2 },
        { ...key, agent: "worker", tool: "Read", calls: 2, errors: 0 },
      ],
    };
    await (await open()).save(new Map([["one", { ...file, tally }]]));
    const back = (await open()).get("one")?.tally;
    expect(back?.threadTokens).toEqual(tally.threadTokens);
    expect(back?.threadTools).toEqual(tally.threadTools);
  });

  it("round-trips compactions per thread", async () => {
    const file = cachedFile(1);
    const key = { day: "2026-11-22", harness: "fake", id: "session" };
    const tally = {
      ...file.tally,
      threadCompactions: [
        { ...key, thread: "main" as const, compactions: 3, manual: 1 },
        { ...key, thread: "subagent" as const, compactions: 1, manual: 0 },
        { ...key, thread: "subagent" as const, agent: "worker", compactions: 2, manual: 0 },
      ],
    };
    await (await open()).save(new Map([["one", { ...file, tally }]]));
    expect((await open()).get("one")?.tally.threadCompactions).toEqual(tally.threadCompactions);
  });

  it("gives back the CachedFiles it saved, state included", async () => {
    const first = await open();
    const one = cachedFile(1);
    await first.save(new Map([["one", one]]));

    // An entry kept from the file is saved again beside a new one.
    const second = await open();
    const kept = second.get("one")!;
    expect(kept).toEqual(one);
    expect(Object.getPrototypeOf(kept.position.state)).toBe(Object.prototype);
    const two = cachedFile(2);
    await second.save(
      new Map([
        ["one", kept],
        ["two", two],
      ]),
    );

    const third = await open();
    expect(third.get("one")).toEqual(one);
    expect(third.get("two")).toEqual(two);
    expect(third.get("three")).toBeUndefined();
    // Each name is stored once, across the lines that add them.
    const strings = stringsOf(await lines());
    expect(new Set(strings).size).toBe(strings.length);
    expect(strings.filter((text) => text === "skill:alpha")).toHaveLength(1);
  });

  it("keeps a parent transcript's names in its entry, with or without its own parent's answers", async () => {
    const withNames = (seed: number, parentAnswers?: string[]): CachedFile => {
      const file = cachedFile(seed);
      const names = ["files", "mcp:files/read"];
      return {
        ...file,
        position: {
          ...file.position,
          ...(parentAnswers ? { parentAnswers } : {}),
          names,
        },
      };
    };
    const files = new Map([
      ["parent", withNames(1)],
      ["nested", withNames(2, answers)],
      ["plain", cachedFile(3)],
    ]);
    await (await open()).save(files);
    const all = await lines();
    expect(entryOf(all, "parent").meta).toHaveLength(9);
    expect(entryOf(all, "parent").meta[7]).toBeNull();
    expect(entryOf(all, "nested").meta[7]).toHaveLength(2);
    expect(entryOf(all, "plain").meta).toHaveLength(7);
    const opened = await open();
    for (const [key, file] of files) expect(opened.get(key)).toEqual(file);

    // Null answers with no names after it is not one loadsheet saved.
    const bad = entryOf(all, "parent");
    bad.meta = bad.meta.slice(0, 8);
    all.push([
      "F",
      "one",
      JSON.stringify(bad.meta),
      JSON.stringify(bad.state),
      JSON.stringify(bad.tally),
    ]);
    await writeLines(all);
    expect((await open()).get("one")).toBeUndefined();
  });

  it("writes nothing when every entry is the one it opened", async () => {
    await fill(2);
    const before = await NodeFSP.stat(cacheFile());

    const { cache, files } = await openAll(2);
    await cache.save(files);
    const after = await NodeFSP.stat(cacheFile());
    expect([after.ino, after.size, after.mtimeMs]).toEqual([
      before.ino,
      before.size,
      before.mtimeMs,
    ]);
  });

  it("writes nothing for a new entry that encodes as the one in the file", async () => {
    await fill(3);
    const before = await NodeFSP.stat(cacheFile());
    const { cache, files } = await openAll(3);
    await cache.save(new Map([...files, ["f1", cachedFile(1)]]));
    const after = await NodeFSP.stat(cacheFile());
    expect([after.ino, after.size, after.mtimeMs]).toEqual([
      before.ino,
      before.size,
      before.mtimeMs,
    ]);
  });

  it("appends a changed entry, and the strings it adds, to the file", async () => {
    await fill(8);
    const before = await NodeFSP.stat(cacheFile());
    const was = await lines();

    const { cache, files } = await openAll(8);
    const changed = cachedFile(30);
    await cache.save(new Map([...files, ["f3", changed]]));
    const after = await NodeFSP.stat(cacheFile());
    expect(after.ino).toBe(before.ino);
    const now = await lines();
    expect(now.slice(0, was.length)).toEqual(was);
    expect(now.slice(was.length).map((fields) => fields[0])).toEqual(["S", "F"]);
    expect(now.at(-1)![1]).toBe("f3");
    // Only the line that changed, and the new strings, were written.
    expect(after.size - before.size).toBeLessThan(before.size / 4);

    const reopened = await open();
    for (const seed of [1, 2, 4, 5, 6, 7, 8]) {
      expect(reopened.get(`f${seed}`)).toEqual(cachedFile(seed));
    }
    expect(reopened.get("f3")).toEqual(changed);
  });

  it("appends a delete for a dropped entry, which then misses", async () => {
    await fill(8);
    const before = await NodeFSP.stat(cacheFile());
    const { cache, files } = await openAll(8);
    files.delete("f5");
    await cache.save(files);
    expect((await NodeFSP.stat(cacheFile())).ino).toBe(before.ino);
    expect((await lines()).at(-1)).toEqual(["D", "F", "f5"]);
    const reopened = await open();
    expect(reopened.get("f5")).toBeUndefined();
    expect(reopened.get("f4")).toEqual(cachedFile(4));
  });

  it("reads a torn last line as a miss, and the next save compacts it away", async () => {
    await fill(4);
    const before = await NodeFSP.stat(cacheFile());
    const bytes = await NodeFSP.readFile(cacheFile());
    await NodeFSP.writeFile(cacheFile(), bytes.subarray(0, bytes.length - 100));

    const cache = await open();
    expect(cache.get("f4")).toBeUndefined();
    for (const seed of [1, 2, 3]) expect(cache.get(`f${seed}`)).toEqual(cachedFile(seed));
    await cache.save(
      new Map([1, 2, 3].map((seed) => [`f${seed}`, cache.get(`f${seed}`)!] as const)),
    );
    expect((await NodeFSP.stat(cacheFile())).ino).not.toBe(before.ino);
    expect(await NodeFSP.readFile(cacheFile(), "utf8")).toMatch(/\n$/u);
    expect(fileKeys(await lines())).toEqual(["f1", "f2", "f3"]);
    expect((await open()).get("f3")).toEqual(cachedFile(3));
  });

  it("ignores lines after a strings line that starts at the wrong index", async () => {
    await fill(3);
    const before = await NodeFSP.stat(cacheFile());
    const all = await lines();
    const late = entryOf(all, "f1");
    await append(
      generationOf(all),
      ["S", String(stringsOf(all).length - 1), JSON.stringify(["stale"])],
      [
        "F",
        "late",
        JSON.stringify(late.meta),
        JSON.stringify(late.state),
        JSON.stringify(late.tally),
      ],
    );

    const { cache, files } = await openAll(3);
    expect(cache.get("late")).toBeUndefined();
    await cache.save(files);
    expect((await NodeFSP.stat(cacheFile())).ino).not.toBe(before.ino);
    expect(stringsOf(await lines())).not.toContain("stale");
    expect(fileKeys(await lines())).toEqual(["f1", "f2", "f3"]);
  });

  it("ignores lines summed for another generation", async () => {
    await fill(3);
    const before = await NodeFSP.stat(cacheFile());
    const all = await lines();
    const late = entryOf(all, "f1");
    await append("0".repeat(32), [
      "F",
      "late",
      JSON.stringify(late.meta),
      JSON.stringify(late.state),
      JSON.stringify(late.tally),
    ]);

    const { cache, files } = await openAll(3);
    expect(cache.get("late")).toBeUndefined();
    await cache.save(files);
    expect((await NodeFSP.stat(cacheFile())).ino).not.toBe(before.ino);
    expect(fileKeys(await lines())).toEqual(["f1", "f2", "f3"]);
  });

  it("rewrites the file once dead lines pass half of it", async () => {
    await fill(4);
    const gone = cachedFile(50);
    {
      const { cache, files } = await openAll(4);
      await cache.save(new Map([...files, ["gone", gone]]));
    }
    const first = await NodeFSP.stat(cacheFile());
    const generation = generationOf(await lines());
    expect(stringsOf(await lines())).toContain("Fix the build, take 50");

    // The entry only `gone` used is dropped, and `f1` rewritten, until the file compacts.
    let rewrites = 0;
    let now = first;
    while (now.ino === first.ino && rewrites < 20) {
      rewrites += 1;
      const { cache, files } = await openAll(4);
      files.set("f1", cachedFile(10 + rewrites));
      await cache.save(files);
      now = await NodeFSP.stat(cacheFile());
    }
    expect(now.ino).not.toBe(first.ino);
    expect(rewrites).toBeGreaterThan(1);
    const all = await lines();
    expect(generationOf(all)).not.toBe(generation);
    expect(stringsOf(all)).not.toContain("Fix the build, take 50");
    expect(fileKeys(all)).toEqual(["f1", "f2", "f3", "f4"]);
    const cache = await open();
    expect(cache.get("f1")).toEqual(cachedFile(10 + rewrites));
    for (const seed of [2, 3, 4]) expect(cache.get(`f${seed}`)).toEqual(cachedFile(seed));
    expect(cache.get("gone")).toBeUndefined();
  });

  it("compacts a handle whose file another process changed since it opened it", async () => {
    await fill(4);
    const before = await NodeFSP.stat(cacheFile());
    const a = await openAll(4);
    const b = await openAll(4);

    // A appends; B finds the file grown and writes its own view of it.
    await a.cache.save(new Map([...a.files, ["f1", cachedFile(41)]]));
    const appended = await NodeFSP.stat(cacheFile());
    expect(appended.ino).toBe(before.ino);
    await b.cache.save(new Map([...b.files, ["f2", cachedFile(42)]]));
    const written = await NodeFSP.stat(cacheFile());
    expect(written.ino).not.toBe(before.ino);
    const cache = await open();
    expect(cache.get("f2")).toEqual(cachedFile(42));
    expect(cache.get("f1")).toEqual(cachedFile(1));

    // B compacted after A opened the file, so A's save compacts as well.
    const c = await openAll(4);
    const d = await openAll(4);
    const only = new Map([["f1", c.files.get("f1")!]]);
    await c.cache.save(only);
    const compacted = await NodeFSP.stat(cacheFile());
    expect(compacted.ino).not.toBe(written.ino);
    await d.cache.save(new Map([...d.files, ["f3", cachedFile(43)]]));
    const last = await NodeFSP.stat(cacheFile());
    expect(last.ino).not.toBe(compacted.ino);
    const back = await open();
    expect(back.get("f3")).toEqual(cachedFile(43));
    expect(back.get("f4")).toEqual(cachedFile(4));
  });

  describe("a save that is not whole", () => {
    const parents = new Map([["p1", { stamp: "[1,2,3]", names: new Set(["files"]) }]]);
    const sidecars = new Map([["c1", { stamp: "[7,8,9]" }]]);
    const none = new Map<string, never>();

    /** Entries 1 to `count`, a parent and a sidecar. */
    const fillAll = async (count: number) => {
      await fill(count);
      const { cache, files } = await openAll(count);
      await cache.save(files, parents, sidecars);
    };

    const expectRest = async (seeds: number[]) => {
      const cache = await open();
      for (const seed of seeds) expect(cache.get(`f${seed}`)).toEqual(cachedFile(seed));
      expect(cache.getParent("p1")).toEqual(parents.get("p1"));
      expect(cache.getSidecar("c1")).toEqual(sidecars.get("c1"));
    };

    it("appends what changed and deletes nothing it leaves out", async () => {
      await fillAll(8);
      const before = await NodeFSP.stat(cacheFile());
      const was = await lines();
      await (await open()).save(new Map([["f3", cachedFile(30)]]), none, none, false);
      expect((await NodeFSP.stat(cacheFile())).ino).toBe(before.ino);
      expect((await lines()).slice(was.length).map((fields) => fields[0])).toEqual(["S", "F"]);
      expect((await open()).get("f3")).toEqual(cachedFile(30));
      await expectRest([1, 2, 4, 5, 6, 7, 8]);

      // Given nothing, it writes nothing.
      const size = (await NodeFSP.stat(cacheFile())).size;
      await (await open()).save(new Map(), none, none, false);
      expect((await NodeFSP.stat(cacheFile())).size).toBe(size);
    });

    it("keeps what it leaves out when it compacts, and the file stays bounded", async () => {
      await fillAll(4);
      const first = await NodeFSP.stat(cacheFile());
      let compactions = 0;
      let largest = first.size;
      let now = first;
      // Rewrites of one entry, every third save a whole one, until the file has compacted twice.
      for (let round = 1; round <= 40 && compactions < 2; round += 1) {
        const cache = await open();
        const changed = ["f1", cachedFile(10 + round)] as const;
        if (round % 3 === 0) {
          const { files } = await openAll(4);
          await cache.save(new Map([...files, changed]), parents, sidecars);
        } else await cache.save(new Map([changed]), none, none, false);
        const next = await NodeFSP.stat(cacheFile());
        if (next.ino !== now.ino) compactions += 1;
        largest = Math.max(largest, next.size);
        now = next;
      }
      expect(compactions).toBe(2);
      expect(largest).toBeLessThan(first.size * 3);
      expect(new Set(fileKeys(await lines()))).toEqual(new Set(["f1", "f2", "f3", "f4"]));
      await expectRest([2, 3, 4]);
    });

    it("keeps the lines before a torn one, as a save killed while it appended leaves it", async () => {
      await fillAll(4);
      const before = await NodeFSP.stat(cacheFile());
      await (await open()).save(new Map([["f5", cachedFile(5)]]), none, none, false);
      const bytes = await NodeFSP.readFile(cacheFile());
      await NodeFSP.writeFile(cacheFile(), bytes.subarray(0, bytes.length - 100));

      await (await open()).save(new Map([["f1", cachedFile(11)]]), none, none, false);
      expect((await NodeFSP.stat(cacheFile())).ino).not.toBe(before.ino);
      const cache = await open();
      expect(cache.get("f1")).toEqual(cachedFile(11));
      expect(cache.get("f5")).toBeUndefined();
      await expectRest([2, 3, 4]);
    });
  });

  describe("a checkpoint", () => {
    const none = new Map<string, never>();
    const entries = (...seeds: number[]) =>
      new Map(seeds.map((seed) => [`f${seed}`, cachedFile(seed)]));

    it("is appended to by the next one and by the save, each entry written once", async () => {
      const files = new Map<string, CachedFile>();
      const cache = await open();
      const inodes = new Set<number>();
      for (const seed of [1, 2, 3]) {
        files.set(`f${seed}`, cachedFile(seed));
        await cache.checkpoint(files, none, none);
        inodes.add((await NodeFSP.stat(cacheFile())).ino);
        const { size } = await NodeFSP.stat(cacheFile());
        await cache.checkpoint(files, none, none);
        expect((await NodeFSP.stat(cacheFile())).size).toBe(size);
      }
      files.set("f4", cachedFile(4));
      await cache.save(files);
      inodes.add((await NodeFSP.stat(cacheFile())).ino);
      expect(inodes.size).toBe(1);
      expect(fileKeys(await lines())).toEqual(["f1", "f2", "f3", "f4"]);
      const back = await open();
      for (const [key, entry] of files) expect(back.get(key)).toEqual(entry);
    });

    it("cut short at any byte, gives back entries as they were or not at all", async () => {
      const cache = await open();
      const files = entries(1);
      await cache.checkpoint(files, none, none);
      const first = (await NodeFSP.stat(cacheFile())).size;
      files.set("f2", cachedFile(2));
      await cache.checkpoint(files, none, none);
      const bytes = await NodeFSP.readFile(cacheFile());
      for (let end = 0; end < bytes.length; end += 97) {
        await NodeFSP.writeFile(cacheFile(), bytes.subarray(0, end));
        const cut = await open();
        const one = cut.get("f1");
        if (end >= first || one) expect(one).toEqual(cachedFile(1));
        expect(cut.get("f2")).toBeUndefined();
      }
    });

    it("keeps the entries not read yet, also when it compacts before more is appended", async () => {
      await fill(4);
      const before = (await NodeFSP.stat(cacheFile())).ino;
      const changed = (by: number) =>
        new Map([1, 2, 3].map((seed) => [`f${seed}`, cachedFile(seed + by)]));
      // The lines an earlier run superseded and those this one does pass half the file together.
      await (await open()).save(changed(10), none, none, false);
      expect((await NodeFSP.stat(cacheFile())).ino).toBe(before);
      const cache = await open();
      const files = changed(20);
      await cache.checkpoint(files, none, none);
      const compacted = (await NodeFSP.stat(cacheFile())).ino;
      expect(compacted).not.toBe(before);
      expect((await open()).get("f4")).toEqual(cachedFile(4));

      // Read again to the same entry, whose old line holds indices the new file does not have.
      files.set("f4", cachedFile(4));
      await cache.save(files);
      expect((await NodeFSP.stat(cacheFile())).ino).toBe(compacted);
      const back = await open();
      for (const [key, entry] of files) expect(back.get(key)).toEqual(entry);
    });

    it("leaves alone a file another run wrote, which the save then replaces whole", async () => {
      const [one, two] = [await open(), await open()];
      await one.checkpoint(entries(1), none, none);
      const { ino, size } = await NodeFSP.stat(cacheFile());
      await two.checkpoint(entries(1, 2), none, none);
      expect(await NodeFSP.stat(cacheFile())).toMatchObject({ ino, size });

      await two.save(entries(1, 2, 3));
      const saved = await NodeFSP.stat(cacheFile());
      await one.checkpoint(entries(1, 2), none, none);
      expect(await NodeFSP.stat(cacheFile())).toMatchObject({ ino: saved.ino, size: saved.size });
      await one.save(entries(1, 2, 3));
      const back = await open();
      for (const [key, entry] of entries(1, 2, 3)) expect(back.get(key)).toEqual(entry);
    });
  });

  it("round-trips parents and sidecars, with deletes, and writes nothing when they are unchanged", async () => {
    const parent = (stamp: string, ...names: string[]) => ({
      stamp,
      names: new Set(names),
    });
    const fact = {
      type: "usage-agent" as const,
      threadId: "t1",
      agent: "a1",
      parent: "p1",
    };
    const parents = new Map([
      ["p1", parent("[1,2,3]", "files")],
      ["p2", parent("[4,5,6]", "files", "mcp:files/read")],
    ]);
    const sidecars = new Map([
      ["c1", { stamp: "[7,8,9]" }],
      ["c2", { stamp: "[7,8,10]", fact }],
    ]);
    await fill(8);
    const first = await open();
    const files = new Map(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seed) => [`f${seed}`, first.get(`f${seed}`)!]),
    );
    await first.save(files, parents, sidecars);
    const before = await NodeFSP.stat(cacheFile());

    const second = await open();
    expect(second.getParent("p1")).toEqual(parents.get("p1"));
    expect(second.getParent("p2")).toEqual(parents.get("p2"));
    expect(second.getSidecar("c1")).toEqual(sidecars.get("c1"));
    expect(second.getSidecar("c2")).toEqual(sidecars.get("c2"));
    const kept = new Map([...files.keys()].map((key) => [key, second.get(key)!] as const));
    const keptParents = new Map([
      ["p1", second.getParent("p1")!],
      ["p2", second.getParent("p2")!],
    ]);
    const keptSidecars = new Map([
      ["c1", second.getSidecar("c1")!],
      ["c2", second.getSidecar("c2")!],
    ]);
    await second.save(kept, keptParents, keptSidecars);
    expect(await NodeFSP.stat(cacheFile())).toMatchObject({ ino: before.ino, size: before.size });

    // One parent changes and is replaced, one sidecar is dropped.
    const third = await open();
    const changed = new Map([
      ["p1", parent("[1,2,4]", "files", "extra")],
      ["p2", third.getParent("p2")!],
    ]);
    await third.save(kept, changed, new Map([["c2", third.getSidecar("c2")!]]));
    const now = await lines();
    expect(await NodeFSP.stat(cacheFile())).toMatchObject({ ino: before.ino });
    expect(now.slice(-2).map((fields) => fields[0])).toEqual(["P", "D"]);
    expect(now.at(-1)).toEqual(["D", "C", "c1"]);
    const fourth = await open();
    expect(fourth.getParent("p1")).toEqual(changed.get("p1"));
    expect(fourth.getParent("p2")).toEqual(parents.get("p2"));
    expect(fourth.getSidecar("c1")).toBeUndefined();
    expect(fourth.getSidecar("c2")).toEqual(sidecars.get("c2"));
  });

  it("keeps the file private when it appends", async () => {
    await fill(8);
    await NodeFSP.chmod(cacheFile(), 0o600);
    const { cache, files } = await openAll(8);
    await cache.save(new Map([...files, ["f2", cachedFile(20)]]));
    expect((await lines()).at(-1)![1]).toBe("f2");
    expect((await NodeFSP.stat(cacheFile())).mode & 0o777).toBe(0o600);
  });

  it("sums as summing the tallies does after a save that compacted", async () => {
    await fill(4);
    const cache = await open();
    const files = [1, 2, 3].map((seed) => cache.get(`f${seed}`)!);
    const first = (await NodeFSP.stat(cacheFile())).ino;
    // Dropping three of the four entries leaves dead lines over half of the file.
    await cache.save(new Map([["f3", files[2]!]]));
    expect((await NodeFSP.stat(cacheFile())).ino).not.toBe(first);
    const window = ["2026-11-01", "2026-11-30"] as const;
    expect(sumCached(cache, files, window)).toEqual(
      sumTallies(
        [1, 2, 3].map((seed) => cachedFile(seed).tally),
        window,
      ),
    );
  });

  it("opens a damaged entry as a miss and keeps the others", async () => {
    const damages: Array<(entry: Entry, strings: string[]) => void> = [
      (entry) => entry.meta.pop(),
      (entry) => (entry.meta[0] = -1),
      (entry) => (entry.meta[2] = "then"),
      (entry) => (entry.meta[3] = true),
      (entry) => (entry.meta[3] = 4),
      (entry) => (entry.meta[3] = 0),
      (entry, strings) => (entry.tally[1]![0] = strings.length),
      (entry) => ((entry.tally[1]![3] as unknown as unknown[])[1] = 1.5),
      (entry) => entry.tally[0]!.push(1),
      (entry) => (entry.state = [0]),
      (entry) => (entry.state = { a: [], b: [] }),
      (entry) => (entry.state = "NaN"),
      (entry) => (entry.state = { a: ["01"] }),
      (entry) => (entry.tally = "tally" as never),
      (entry) => ((entry.tally as unknown[])[5] = null),
      (entry) => ((entry.tally as unknown[])[19] = null),
      (entry) => ((entry.tally as unknown[])[21] = null),
      // A day that is a string but not YYYY-MM-DD, in sessions, a cell group and versions.
      (entry, strings) => (entry.tally[0]![0] = strings.indexOf("fake") as never),
      (entry, strings) => (entry.tally[1]![0] = strings.indexOf("cli") as never),
      (entry, strings) => (entry.tally[2]![1] = strings.indexOf("1.2.0") as never),
      // A day no calendar has, which parseScan would refuse.
      (entry, strings) => (entry.tally[0]![0] = (strings.push("2026-11-31") - 1) as never),
    ];
    for (const damage of damages) {
      await NodeFSP.rm(cacheFile(), { force: true });
      await (
        await open()
      ).save(
        new Map([
          ["good", cachedFile(1)],
          ["bad", cachedFile(2)],
        ]),
      );
      const all = await lines();
      const strings = stringsOf(all);
      const entry = entryOf(all, "bad");
      damage(entry, strings);
      setEntry(all, "bad", entry);
      const at = all.findIndex((fields) => fields[0] === "S");
      all[at] = ["S", "0", JSON.stringify(strings)];
      await writeLines(all);

      const cache = await open();
      expect(cache.get("bad"), damage.toString()).toBeUndefined();
      expect(cache.get("good")).toEqual(cachedFile(1));
    }
  });

  it("opens a line edited without its sum as a miss, with every line after it", async () => {
    await fill(3);
    const text = await NodeFSP.readFile(cacheFile(), "utf8");
    const rows = text.split("\n");
    const at = rows.findIndex((row) => row.startsWith("F\tf2\t"));
    // A well-formed entry with one counter changed, which no check of its shape would catch.
    const fields = rows[at]!.split("\t");
    const tally = JSON.parse(fields[4]!) as number[][];
    tally[0]![3] = 7;
    fields[4] = JSON.stringify(tally);
    rows[at] = fields.join("\t");
    await NodeFSP.writeFile(cacheFile(), rows.join("\n"));

    const cache = await open();
    expect(cache.get("f1")).toEqual(cachedFile(1));
    expect(cache.get("f2")).toBeUndefined();
    expect(cache.get("f3")).toBeUndefined();
  });

  it("opens empty a file whose header text was edited", async () => {
    await fill(1);
    const text = await NodeFSP.readFile(cacheFile(), "utf8");
    await NodeFSP.writeFile(cacheFile(), text.replace('"code"', ' "code"'));
    expect((await open()).get("f1")).toBeUndefined();
  });

  it("opens empty a file other code saved, renamed to this one", async () => {
    await openCache(dir, "fake", "older-code").then((cache) =>
      cache.save(new Map([["one", cachedFile(1)]])),
    );
    expect((await open()).get("one")).toBeUndefined();
    // The header text is the code's, so the file only opens when its sum is recomputed.
    const text = await NodeFSP.readFile(cacheFile(), "utf8");
    await NodeFSP.writeFile(cacheFile(), text.replace("older-code", CODE));
    expect((await open()).get("one")).toBeUndefined();
  });

  it("opens an entry nested too deep to decode as a miss", async () => {
    await (await open()).save(new Map([["one", cachedFile(1)]]));
    const depth = 20_000;
    const all = await lines();
    const entry = entryOf(all, "one");
    // JSON.stringify overflows on a state this deep, so the line is spliced together.
    all.push([
      "F",
      "deep",
      JSON.stringify(entry.meta),
      `${'{"a":['.repeat(depth)}${"]}".repeat(depth)}`,
      JSON.stringify(entry.tally),
    ]);
    await writeLines(all);
    const cache = await open();
    expect(cache.get("deep")).toBeUndefined();
    expect(cache.get("one")).toEqual(cachedFile(1));
  });

  it("sums cached tallies as summing their Tallies would, inside a window", async () => {
    const seeds = [1, 2, 3, 4];
    await (await open()).save(new Map(seeds.map((seed) => [`f${seed}`, cachedFile(seed)])));
    const cache = await open();
    // Opened entries and one the cache file does not hold yet.
    const files = [...seeds.map((seed) => cache.get(`f${seed}`)!), cachedFile(5)];
    const tallies = [...seeds, 5].map((seed) => cachedFile(seed).tally);
    for (const window of [
      ["2026-11-01", "2026-11-30"],
      ["2026-11-23", "2026-11-23"],
      ["2026-12-01", "2026-12-07"],
    ] as const) {
      expect(sumCached(cache, files, window)).toEqual(sumTallies(tallies, window));
    }
    expect(sumCached(cache, [], ["2026-11-01", "2026-11-30"])).toEqual(sumTallies([]));
  });

  it("opens as a miss an entry whose usage thread is neither main nor subagent", async () => {
    await (await open()).save(new Map([["one", cachedFile(1)]]));
    const all = await lines();
    const entry = entryOf(all, "one");
    // The first usage session's thread, swapped for the string its via names.
    entry.tally[4]![4] = entry.tally[4]![2]!;
    setEntry(all, "one", entry);
    await writeLines(all);
    expect((await open()).get("one")).toBeUndefined();
  });

  it("opens as a miss an entry whose usage hour is not one of a day's", async () => {
    await (await open()).save(new Map([["one", cachedFile(1)]]));
    const all = await lines();
    const entry = entryOf(all, "one");
    // The first hour cell's hour.
    entry.tally[7]![3] = 24;
    setEntry(all, "one", entry);
    await writeLines(all);
    expect((await open()).get("one")).toBeUndefined();
  });

  it("makes a cache directory that was already there private", async () => {
    await NodeFSP.chmod(dir, 0o755);
    await (await open()).save(new Map([["one", cachedFile(1)]]));
    expect((await NodeFSP.stat(dir)).mode & 0o777).toBe(0o700);
    expect((await NodeFSP.stat(cacheFile())).mode & 0o777).toBe(0o600);
  });

  it("rejects uppercase, non-hex, wrong-length and mismatched CRC32 checksums and accepts high-bit sums", async () => {
    // Save enough entries that at least one line has a-f digits and high-bit (>= 0x80000000) CRC32.
    await fill(20);
    const original = await NodeFSP.readFile(cacheFile(), "utf8");
    const rows = original.split("\n").slice(0, -1);
    // Find an F line whose checksum contains a lowercase hex letter a-f, and verify high-bit sums open cleanly.
    const fRows = rows
      .map((row, index) => ({ row, index, sum: row.slice(row.lastIndexOf("\t") + 1) }))
      .filter(({ row }) => row.startsWith("F\t"));
    const withHighBit = fRows.find(({ sum }) => /^[89a-f]/u.test(sum));
    expect(withHighBit).toBeDefined();
    expect((await open()).get(withHighBit!.row.split("\t")[1]!)).toBeDefined();

    const target = fRows.find(({ sum }) => /[a-f]/u.test(sum))!;
    const targetKey = target.row.split("\t")[1]!;
    const tabAt = target.row.lastIndexOf("\t");
    const prefix = target.row.slice(0, tabAt + 1);
    const goodSum = target.sum;

    const corruptedSums = [
      goodSum.toUpperCase(),
      `g${goodSum.slice(1)}`,
      `/${goodSum.slice(1)}`,
      `:${goodSum.slice(1)}`,
      goodSum.slice(0, 7),
      `${goodSum}0`,
      (Number.parseInt(goodSum, 16) ^ 1).toString(16).padStart(8, "0"),
    ];
    for (const badSum of corruptedSums) {
      const damaged = rows.slice();
      damaged[target.index] = prefix + badSum;
      await NodeFSP.writeFile(cacheFile(), `${damaged.join("\n")}\n`);
      const reopened = await open();
      expect(reopened.get(targetKey), badSum).toBeUndefined();
    }
  });

  it("preserves shared file and sidecar paths across append and compaction", async () => {
    const first = await open();
    const paths = ["/a/1.jsonl", "/a/2.jsonl", "/a/3.jsonl"];
    const files = new Map(paths.map((p, i) => [first.key(p), cachedFile(i + 1)]));
    const sidecars = new Map(
      paths.slice(0, 2).map((p, i) => [first.key(p), { stamp: `s${i + 1}` }]),
    );
    await first.save(files, new Map(), sidecars, true);

    // Whole save keeping only path[2] directly while preserving path[0..1] (and their sidecars).
    const second = await open();
    const kept = new Map([[second.key(paths[2]!), cachedFile(4)]]);
    await second.save(kept, new Map(), new Map(), true, {
      files: paths.slice(0, 2),
      sidecars: paths.slice(0, 2),
    });

    const third = await open();
    expect(third.get(third.key(paths[0]!))).toEqual(cachedFile(1));
    expect(third.get(third.key(paths[1]!))).toEqual(cachedFile(2));
    expect(third.get(third.key(paths[2]!))).toEqual(cachedFile(4));
    expect(third.getSidecar(third.key(paths[0]!))).toEqual({ stamp: "s1" });
    expect(third.getSidecar(third.key(paths[1]!))).toEqual({ stamp: "s2" });

    // Force compaction (torn line) and verify preserve still works identically.
    await NodeFSP.appendFile(cacheFile(), "F\ttorn");
    const fourth = await open();
    await fourth.save(
      new Map([[fourth.key(paths[2]!), cachedFile(5)]]),
      new Map(),
      new Map(),
      true,
      {
        files: paths.slice(0, 2),
        sidecars: paths.slice(0, 2),
      },
    );
    const fifth = await open();
    expect(fifth.get(fifth.key(paths[0]!))).toEqual(cachedFile(1));
    expect(fifth.get(fifth.key(paths[1]!))).toEqual(cachedFile(2));
    expect(fifth.get(fifth.key(paths[2]!))).toEqual(cachedFile(5));
    expect(fifth.getSidecar(fifth.key(paths[0]!))).toEqual({ stamp: "s1" });
    expect(fifth.getSidecar(fifth.key(paths[1]!))).toEqual({ stamp: "s2" });
  });

  it("pre-serializes keep() entries with lazy .tally decoding across append and full compaction", async () => {
    const cache = await open();
    const t1 = cachedFile(1);
    const t2 = cachedFile(2);
    const local1 = new StringTable();
    const enc1 = openTally(encodeTally(t1.tally, local1));
    const entry1 = cache.keep(
      {
        size: t1.size,
        mtimeMs: t1.mtimeMs,
        ctimeMs: t1.ctimeMs,
        hasTail: t1.hasTail,
        position: t1.position,
      },
      enc1,
      local1.strings,
    );
    // Lazy .tally getter parses and decodes identically on demand.
    expect(entry1.tally).toEqual(t1.tally);
    expect(entry1.hasSessions).toBe(t1.hasSessions);

    // Save cold (reuse = true), then reopen and verify round-trip.
    const k1 = cache.key("/pre/1.jsonl");
    const k2 = cache.key("/pre/2.jsonl");
    await cache.save(new Map([[k1, entry1]]));
    const reopened = await open();
    expect(reopened.get(k1)).toEqual(t1);

    // Append a second pre-serialized keep() entry on a warm cache.
    const local2 = new StringTable();
    const enc2 = openTally(encodeTally(t2.tally, local2));
    const entry2 = reopened.keep(
      {
        size: t2.size,
        mtimeMs: t2.mtimeMs,
        ctimeMs: t2.ctimeMs,
        hasTail: t2.hasTail,
        position: t2.position,
      },
      enc2,
      local2.strings,
    );
    await reopened.save(
      new Map([
        [k1, reopened.get(k1)!],
        [k2, entry2],
      ]),
    );
    const afterAppend = await open();
    expect(afterAppend.get(k1)).toEqual(t1);
    expect(afterAppend.get(k2)).toEqual(t2);

    // Force a full table-rebuild compaction (delete k1, replace k2 with a fresh keep() entry).
    const t3 = cachedFile(3);
    const local3 = new StringTable();
    const enc3 = openTally(encodeTally(t3.tally, local3));
    const entry3 = afterAppend.keep(
      {
        size: t3.size,
        mtimeMs: t3.mtimeMs,
        ctimeMs: t3.ctimeMs,
        hasTail: t3.hasTail,
        position: t3.position,
      },
      enc3,
      local3.strings,
    );
    await afterAppend.save(new Map([[k2, entry3]]), new Map(), new Map(), true);
    const afterRebuild = await open();
    expect(afterRebuild.get(k1)).toBeUndefined();
    expect(afterRebuild.get(k2)).toEqual(t3);
    expect(decodeTally(openTally(enc3), local3.strings)).toEqual(t3.tally);
  });

  it("retables untouched preserved F entries in-place on full table rebuild and skips malformed ones", async () => {
    const first = await open();
    const paths = ["/p/1.jsonl", "/p/2.jsonl", "/p/3.jsonl", "/p/4.jsonl", "/p/bad.jsonl"];
    const base1: CachedFile = {
      ...cachedFile(1),
      position: { ...cachedFile(1).position, parentAnswers: answers },
    };
    const base2: CachedFile = {
      ...cachedFile(2),
      position: { ...cachedFile(2).position, names: ["mcp-a", "mcp-b"] },
    };
    const base3: CachedFile = {
      ...cachedFile(3),
      position: { ...cachedFile(3).position, parentAnswers: answers, names: ["mcp-c"] },
    };
    const base4 = cachedFile(4);
    const baseBad = cachedFile(5);
    await first.save(
      new Map([
        [first.key(paths[0]!), base1],
        [first.key(paths[1]!), base2],
        [first.key(paths[2]!), base3],
        [first.key(paths[3]!), base4],
        [first.key(paths[4]!), baseBad],
      ]),
    );

    // Corrupt `bad` entry's tally (hasSessions mismatch) with a valid CRC32 so readStored accepts it.
    const all = await lines();
    const badKey = first.key(paths[4]!);
    const badEntry = entryOf(all, badKey);
    badEntry.meta[3] = 0; // hasSessions = false, but tally[0] is non-empty -> Malformed
    setEntry(all, badKey, badEntry);
    await writeLines(all);

    // Reopen without ever calling `get()` on paths[0..2] or bad; delete path[3] and replace with
    // enough churn + torn line so compact(reuse = false) rebuilds the string table in-place.
    await NodeFSP.appendFile(cacheFile(), "F\ttorn");
    const second = await open();
    // Replace paths[3] and drop nothing else except bad; force reuse = false by replacing >10% bytes.
    const third = await open();
    const k3 = third.key(paths[3]!);
    const replacement = cachedFile(25);
    await third.save(new Map([[k3, replacement]]), new Map(), new Map(), true, {
      files: [paths[0]!, paths[1]!, paths[2]!, paths[4]!],
    });
    expect(second.get(badKey)).toBeUndefined();

    const reopened = await open();
    expect(reopened.get(reopened.key(paths[0]!))).toEqual(base1);
    expect(reopened.get(reopened.key(paths[1]!))).toEqual(base2);
    expect(reopened.get(reopened.key(paths[2]!))).toEqual(base3);
    expect(reopened.get(reopened.key(paths[3]!))).toEqual(replacement);
    expect(reopened.get(badKey)).toBeUndefined();
  });

  it("lazily decodes P/C lines, rejects malformed P/C lines, and raw-copies valid ones on compact", async () => {
    const first = await open();
    const p1 = { stamp: "ps1", names: new Set(["srv-a", "srv-b"]) };
    const p2 = { stamp: "ps2", names: new Set(["srv-c"]) };
    const c1 = {
      stamp: "cs1",
      fact: { type: "usage-agent" as const, threadId: "t1", agent: "a1", parent: "p1" },
    };
    const c2 = { stamp: "cs2" };
    await first.save(
      new Map([["f1", cachedFile(1)]]),
      new Map([
        ["p1", p1],
        ["p2", p2],
      ]),
      new Map([
        ["c1", c1],
        ["c2", c2],
      ]),
    );

    // Append malformed P and C lines with valid CRC32 (and one missing tab).
    const all = await lines();
    const gen = generationOf(all);
    await append(
      gen,
      ["P", "pbad", JSON.stringify({ not: "an array" })],
      ["C", "cbad", JSON.stringify([123])],
      ["P", "pnotab"],
    );

    const second = await open();
    // Memoization: repeated lookups return the exact same object reference.
    const gotP1 = second.getParent("p1");
    expect(gotP1).toEqual(p1);
    expect(second.getParent("p1")).toBe(gotP1);
    const gotC1 = second.getSidecar("c1");
    expect(gotC1).toEqual(c1);
    expect(second.getSidecar("c1")).toBe(gotC1);
    expect(second.getParent("pbad")).toBeUndefined();
    expect(second.getSidecar("cbad")).toBeUndefined();
    expect(second.getParent("pnotab")).toBeUndefined();

    // Force compaction without having decoded p2 or c2: raw-copy preserves them verbatim.
    await NodeFSP.appendFile(cacheFile(), "C\ttorn");
    const third = await open();
    await third.save(new Map([["f1", cachedFile(2)]]), new Map(), new Map(), false);

    const fourth = await open();
    expect(fourth.getParent("p1")).toEqual(p1);
    expect(fourth.getParent("p2")).toEqual(p2);
    expect(fourth.getSidecar("c1")).toEqual(c1);
    expect(fourth.getSidecar("c2")).toEqual(c2);
    expect(fourth.getParent("pbad")).toBeUndefined();
    expect(fourth.getSidecar("cbad")).toBeUndefined();
  });

  it("skips hashing covered preserve.parents and preserve.sidecars and still drops uncovered ones", async () => {
    const first = await open();
    const fPaths = ["/f/1.jsonl", "/f/2.jsonl"];
    const pPaths = ["/p/1.jsonl", "/p/2.jsonl"];
    const cPaths = ["/c/1.jsonl", "/c/2.jsonl"];
    await first.save(
      new Map(fPaths.map((p, i) => [first.key(p), cachedFile(i + 1)])),
      new Map(pPaths.map((p, i) => [first.key(p), { stamp: `ps${i}`, names: new Set([`s${i}`]) }])),
      new Map(cPaths.map((p, i) => [first.key(p), { stamp: `cs${i}` }])),
      true,
    );

    // Whole save with matching stamp covering all stored files, parents, and sidecars.
    const second = await open();
    const stamp = second.stamp!;
    await second.save(
      new Map([[second.key(fPaths[1]!), cachedFile(20)]]),
      new Map([[second.key(pPaths[1]!), second.getParent(second.key(pPaths[1]!))!]]),
      new Map([[second.key(cPaths[1]!), second.getSidecar(second.key(cPaths[1]!))!]]),
      true,
      {
        stamp,
        files: [fPaths[0]!],
        parents: [pPaths[0]!],
        sidecars: [cPaths[0]!],
      },
    );
    const afterCovered = await open();
    expect(afterCovered.get(afterCovered.key(fPaths[0]!))).toEqual(cachedFile(1));
    expect(afterCovered.get(afterCovered.key(fPaths[1]!))).toEqual(cachedFile(20));
    expect(afterCovered.getParent(afterCovered.key(pPaths[0]!))).toEqual({
      stamp: "ps0",
      names: new Set(["s0"]),
    });
    expect(afterCovered.getSidecar(afterCovered.key(cPaths[0]!))).toEqual({ stamp: "cs0" });

    // Add a new parent & sidecar while dropping pPaths[1] and cPaths[1]: same counts, different membership!
    const stamp2 = afterCovered.stamp!;
    const newP = "/p/new.jsonl";
    const newC = "/c/new.jsonl";
    await afterCovered.save(
      new Map([[afterCovered.key(fPaths[1]!), afterCovered.get(afterCovered.key(fPaths[1]!))!]]),
      new Map([[afterCovered.key(newP), { stamp: "pnew", names: new Set(["sn"]) }]]),
      new Map([[afterCovered.key(newC), { stamp: "cnew" }]]),
      true,
      {
        stamp: stamp2,
        files: [fPaths[0]!],
        parents: [pPaths[0]!],
        sidecars: [cPaths[0]!],
      },
    );
    const afterSwap = await open();
    expect(afterSwap.getParent(afterSwap.key(pPaths[0]!))).toBeDefined();
    expect(afterSwap.getParent(afterSwap.key(pPaths[1]!))).toBeUndefined();
    expect(afterSwap.getParent(afterSwap.key(newP))).toEqual({
      stamp: "pnew",
      names: new Set(["sn"]),
    });
    expect(afterSwap.getSidecar(afterSwap.key(cPaths[0]!))).toBeDefined();
    expect(afterSwap.getSidecar(afterSwap.key(cPaths[1]!))).toBeUndefined();
    expect(afterSwap.getSidecar(afterSwap.key(newC))).toEqual({ stamp: "cnew" });
  });

  it("compacts with exact UTF-8 byte-length threshold when multibyte strings enter the table", async () => {
    await fill(3);
    const cache = await open();
    const beforeIno = (await NodeFSP.stat(cacheFile())).ino;
    // Add an entry with multibyte UTF-8 title while dropping two of three entries (dead > 50%).
    const multi: CachedFile = {
      ...cachedFile(10),
      tally: {
        ...cachedFile(10).tally,
        usage: {
          ...cachedFile(10).tally.usage!,
          titles: [{ harness: "fake", id: "t-utf8", title: "🚀 café 日本語".repeat(20) }],
        },
      },
    };
    await cache.save(new Map([["f3", multi]]), new Map(), new Map(), true);
    const afterIno = (await NodeFSP.stat(cacheFile())).ino;
    expect(afterIno).not.toBe(beforeIno);
    const reopened = await open();
    expect(reopened.get("f3")).toEqual(multi);
    expect(reopened.get("f1")).toBeUndefined();
  });
});

it("writes identical cache lines from worker state and decodes each kept position lazily", async () => {
  await fill(1);
  const other = NodePath.join(dir, "worker");
  await NodeFSP.mkdir(other);
  const copy = NodePath.join(other, "fake.cache");
  await NodeFSP.copyFile(cacheFile(), copy);
  for (const encoded of [false, true]) {
    const cache = encoded ? await openCache(other, "fake", CODE) : await open();
    const files = new Map<string, CachedFile>();
    for (const seed of [2, 5, 3]) {
      const file = cachedFile(seed);
      const table = new StringTable();
      for (let i = 0; i < seed; i++) table.ref(String(i));
      const tally = openTally(encodeTally(file.tally, table));
      const state = encoded ? encodeValue(file.position.state, table) : undefined;
      const kept = cache.keep(file, tally, table.strings, state);
      expect(Object.getOwnPropertyDescriptor(kept.position, "state")).toHaveProperty("get");
      deepStrictEqual(kept.position, file.position);
      files.set("f" + seed, kept);
    }
    await cache.save(files, undefined, undefined, false);
  }
  deepStrictEqual(await NodeFSP.readFile(copy), await NodeFSP.readFile(cacheFile()));
  const saved = await openCache(other, "fake", CODE);
  for (const seed of [2, 5, 3])
    deepStrictEqual(saved.get("f" + seed)?.position, cachedFile(seed).position);
});

it("keeps earlier worker entries through batched checkpoints and a competing rewrite", async () => {
  const files = new KeptEntries<CachedFile>();
  // Keep the fixture's current usage below its recorded peak.
  const fixture = (i: number) => cachedFile((i % 50) + 1);
  const cache = await open();
  const add = (i: number) => {
    const file = fixture(i);
    const table = new StringTable();
    const tally = openTally(encodeTally(file.tally, table));
    const state = encodeValue(file.position.state, table);
    files.set("f" + i, cache.keep(file, tally, table.strings, state));
  };
  add(1);
  await cache.checkpoint(files, new Map(), new Map());
  for (let i = 2; i <= 510; i++) add(i);
  const writing = cache.checkpoint(files, new Map(), new Map());
  add(511);
  await writing;
  await cache.checkpoint(files, new Map(), new Map());
  const other = await open();
  for (const i of [1, 2, 510, 511]) deepStrictEqual(other.get("f" + i), fixture(i));
  expect(await other.save(new Map())).toBe(true);
  add(512);
  expect(await cache.save(files)).toBe(true);
  const saved = await open();
  for (const i of [1, 2, 510, 511, 512]) deepStrictEqual(saved.get("f" + i), fixture(i));
});
