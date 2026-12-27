import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { Fact, MachineReader, TranscriptFormat } from "../src/index.ts";
import { foldFacts, sumTallies } from "../src/index.ts";
import { openCache } from "../src/node/cache.ts";
import { StringTable } from "../src/node/cache-table.ts";
import { decodeTally, encodeTally, openTally } from "../src/node/cache-tally.ts";
import {
  planTally,
  planTranscripts,
  readPlans,
  type TranscriptPlan,
} from "../src/node/scan-plans.ts";
import { readTranscriptTally, type TranscriptPool } from "../src/node/workers.ts";

// One line per Fact: a title, a subagent's type, a day's session or a use of an item.
const format: TranscriptFormat<object> = {
  markers: ['"t":"'],
  initial: () => ({}),
  parse(line): Fact[] {
    const value = JSON.parse(line) as Record<string, string>;
    switch (value.t) {
      case "title":
        return [{ type: "usage-title", threadId: "thread", title: value.text! }];
      case "agent":
        return [
          { type: "usage-agent", threadId: "thread", agent: "agent", agentType: value.text! },
        ];
      case "parent":
        return [{ type: "usage-agent", threadId: "thread", agent: "agent", parent: value.text! }];
      case "session":
        return [{ type: "session", day: value.text!, via: "cli" }];
      default:
        return [{ type: "used", day: "2026-11-20", via: "cli", item: value.text!, by: "model" }];
    }
  },
};

const machine = {
  home: (place) => `${place.home}/.fake`,
  sources: () => [],
  roots: (place) => [`${place.home}/.fake/sessions`],
  sessionId: (path) => NodePath.basename(path, ".jsonl"),
  inventory: async () => [],
  transcripts: format,
} as MachineReader<object>;

const WINDOW = ["2026-11-14", "2026-11-24"] as const;
const SINCE = { listMs: 0, windowMs: 0 };
const FILES = 6;

let home: string;
let cacheDir: string;

beforeEach(async () => {
  home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-plans-"));
  cacheDir = NodePath.join(home, "cache");
  await NodeFSP.mkdir(`${home}/.fake/sessions`, { recursive: true });
  // Every file names the same thread and subagent, each its own title and type.
  for (let index = 0; index < FILES; index += 1) {
    const lines = [
      { t: "session", text: "2026-11-20" },
      { t: "title", text: `title ${index}` },
      { t: "agent", text: `type ${index}` },
      ...Array.from({ length: index + 1 }, () => ({ t: "use", text: "skill:a" })),
    ];
    await NodeFSP.writeFile(
      `${home}/.fake/sessions/${index}.jsonl`,
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
    );
  }
});

afterEach(async () => {
  await NodeFSP.rm(home, { recursive: true, force: true });
});

const plan = async (
  cache: string | false,
  since = SINCE,
  driven?: ReadonlyMap<string, string>,
): Promise<TranscriptPlan> => {
  const planned = await planTranscripts(
    machine,
    "fake",
    { home, env: {} },
    since,
    {
      code: "test",
      cacheDir: cache,
      concurrency: 4,
      window: WINDOW,
      usageWindow: WINDOW,
      queries: "all",
    },
    Promise.resolve(driven),
  );
  return planned!;
};

/** A pool on this thread whose reads end in the order of `delays`, by file name, whatever the order they started in. */
const poolEnding = (delays: ReadonlyMap<string, number>): TranscriptPool => ({
  size: 1,
  grow: () => undefined,
  read: async (job) => {
    await new Promise((resolve) => setTimeout(resolve, delays.get(NodePath.basename(job.path))));
    return readTranscriptTally(format, job);
  },
  parent: () => Promise.reject(new Error("no parents here")),
  close: async () => undefined,
});

const read = async (
  cache: string | false,
  endingOrder: readonly number[],
  since = SINCE,
  driven?: ReadonlyMap<string, string>,
) => {
  const planned = await plan(cache, since, driven);
  const delays = new Map(endingOrder.map((file, rank) => [`${file}.jsonl`, rank * 15]));
  await readPlans([planned], {
    concurrency: 4,
    pool: poolEnding(delays),
    place: { home, env: {} },
  });
  return planned;
};

const ascending = Array.from({ length: FILES }, (_, index) => index);

describe("reads summed as they arrive", () => {
  it("keeps per-field metadata precedence across age and driver groups, fresh or cached", async () => {
    const listed = await plan(false);
    const [last, opener] = listed.toRead.toSorted((a, b) => b.order - a.order);
    const index = Number(NodePath.basename(last!.file.path, ".jsonl"));
    await NodeFSP.appendFile(opener!.file.path, '{"t":"parent","text":"opener"}\n');
    const recent = new Date("2026-11-20T12:00:00Z");
    const older = new Date("2026-11-19T12:00:00Z");
    for (const { file } of listed.toRead) {
      const time = file.path === last!.file.path ? recent : older;
      await NodeFSP.utimes(file.path, time, time);
    }
    const since = { ...SINCE, windowMs: recent.valueOf() };
    const driven = new Map([[NodePath.basename(opener!.file.path, ".jsonl"), "driver"]]);
    const cold = await read(cacheDir, ascending, since, driven);
    const metadata = (planned: TranscriptPlan) => {
      const { usage } = sumTallies([planTally(planned)], WINDOW, WINDOW);
      return { titles: usage?.titles, agents: usage?.agents, agentTree: usage?.agentTree };
    };
    const expected = {
      titles: [{ harness: "fake", id: "thread", title: `title ${index}` }],
      agents: [{ harness: "fake", id: "thread", agent: "agent", type: `type ${index}` }],
      agentTree: [{ harness: "fake", id: "thread", agent: "agent", parent: "opener" }],
    };
    expect(metadata(cold)).toEqual(expected);
    await cold.cache!.save(cold.kept);
    const warm = await plan(cacheDir, since, driven);
    expect(warm.toRead).toHaveLength(0);
    expect(metadata(warm)).toEqual(expected);
    await NodeFSP.appendFile(last!.file.path, '{"t":"title","text":"updated"}\n');
    await NodeFSP.utimes(last!.file.path, recent, recent);
    const mixed = await read(cacheDir, ascending, since, driven);
    expect(mixed.toRead).toHaveLength(1);
    expect(metadata(mixed)).toEqual({
      ...expected,
      titles: [{ harness: "fake", id: "thread", title: "updated" }],
    });
  });
  it.each([
    ["with a cache", () => cacheDir],
    ["without one (--no-cache)", () => false as const],
  ])("give the same sum whatever order they end in, %s", async (_, where) => {
    const forward = await read(where(), ascending);
    const backward = await read(where(), ascending.toReversed());
    const shuffled = await read(where(), [3, 0, 5, 1, 4, 2]);
    const sums = [forward, backward, shuffled].map((planned) => planTally(planned));
    expect(sums[1]).toEqual(sums[0]);
    expect(sums[2]).toEqual(sums[0]);
    const usage = sums[0]!.usage!;
    // The file listed last has the last word on the title and the type, as if read after the others.
    const last = forward.toRead.reduce((a, b) => (b.order > a.order ? b : a));
    const index = Number(NodePath.basename(last.file.path, ".jsonl"));
    expect(usage.titles).toEqual([{ harness: "fake", id: "thread", title: `title ${index}` }]);
    expect(usage.agents).toEqual([
      { harness: "fake", id: "thread", agent: "agent", type: `type ${index}` },
    ]);
    const uses = sums[0]!.cells.reduce((sum, cell) => sum + cell.byModel, 0);
    expect(uses).toBe((FILES * (FILES + 1)) / 2);
  });

  it("keep the files encoded for the cache, which a later run reads as the Tallies they were", async () => {
    const first = await read(cacheDir, [4, 2, 0, 5, 1, 3]);
    expect(first.kept.size).toBe(FILES);
    const cache = first.cache!;
    await cache.save(first.kept);
    const again = await openCache(cacheDir, "fake", "test");
    for (const [key, entry] of first.kept) {
      expect(again.get(key)).toEqual(entry);
    }
    const warm = await plan(cacheDir);
    expect(warm.toRead).toHaveLength(0);
    expect(planTally(warm)).toEqual(planTally(first));
  });
});

describe("provisional facts at the end of a transcript", () => {
  it("uses the last complete state without a read and detects growth, rewrites and truncation", async () => {
    const path = `${home}/.fake/sessions/0.jsonl`;
    const transcripts: TranscriptFormat<{ last: string }> = {
      markers: format.markers,
      initial: () => ({ last: "" }),
      parse(line, state) {
        state.last = JSON.parse(line).text;
        return [{ type: "session", day: "2026-11-20", via: "cli" }];
      },
      provisional: (state) => [
        { type: "used", day: "2026-11-20", via: "cli", item: state.last, by: "model" },
      ],
    };
    const run = async (cache: string | false) => {
      const place = { home, env: {} };
      const planned = (await planTranscripts(
        { ...machine, transcripts },
        "fake",
        place,
        SINCE,
        {
          code: "test",
          cacheDir: cache,
          concurrency: 1,
          window: WINDOW,
          usageWindow: WINDOW,
          queries: "all",
        },
        Promise.resolve(undefined),
      ))!;
      let opens = 0;
      const pool = {
        ...poolEnding(new Map()),
        read: async (job: Parameters<TranscriptPool["read"]>[0]) => {
          opens++;
          return readTranscriptTally(transcripts, job);
        },
      };
      await readPlans([planned], { concurrency: 1, pool, place });
      await planned.cache?.save(planned.kept);
      return { opens, tally: planTally(planned) };
    };
    const line = (item: string) => JSON.stringify({ t: "use", text: item });
    await NodeFSP.writeFile(path, line("skill:a") + "\n");
    const cold = await run(cacheDir);
    expect(cold.opens).toBe(FILES);
    expect(await run(cacheDir)).toEqual({ opens: 0, tally: cold.tally });
    const check = async (complete: boolean) => {
      const { tally } = await run(false);
      expect(await run(cacheDir)).toEqual({ opens: 1, tally });
      expect(await run(cacheDir)).toEqual({ opens: complete ? 0 : 1, tally });
    };
    await NodeFSP.appendFile(path, line("skill:b") + "\n");
    await check(true);
    await NodeFSP.writeFile(path, line("skill:c") + "\n");
    await check(true);
    await NodeFSP.writeFile(path, line("skill:d") + "\n");
    const changed = new Date("2026-11-22");
    await NodeFSP.utimes(path, changed, changed);
    await check(true);
    await NodeFSP.appendFile(path, line("skill:e"));
    await check(false);
    await NodeFSP.appendFile(path, "\n");
    await check(true);
  });
});

describe("a read of part of a file, encoded", () => {
  it("keeps the lengths a turn passed in it, though it starts after the first", () => {
    // A turn that ran 20 s before this read and 70 s in it passes 30 s and 60 s here, not 0 s.
    const tally = foldFacts("fake", [
      {
        type: "usage-turn",
        day: "2026-11-20",
        via: "cli",
        project: "p",
        thread: "main",
        turns: 0,
        interrupted: 0,
        timed: 0,
        durationMs: 70_000,
        toolCalls: 0,
        withSubagents: 0,
        longer: [1, 2],
      },
    ]);
    expect(tally.usage?.turns?.[0]?.longer?.slice(0, 3)).toEqual([0, 1, 1]);
    const table = new StringTable();
    const opened = openTally(encodeTally(tally, table));
    expect(decodeTally(opened, table.strings)).toEqual(tally);
  });
});

describe("parent priority scheduling", () => {
  it("prioritizes small parents with large waiting subagents ahead of larger standalone files", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-sched-"));
    try {
      const sessions = `${dir}/.fake/sessions`;
      await NodeFSP.mkdir(`${sessions}/tiny-parent/subagents`, { recursive: true });
      await NodeFSP.mkdir(`${sessions}/external-parent/subagents`, { recursive: true });

      const parentFormat: TranscriptFormat<object> = {
        markers: ['"t":"'],
        initial: () => ({}),
        parent: {
          path(child) {
            const match = /^(.*)\/subagents\/[^/]+\.jsonl$/u.exec(child);
            return match ? `${match[1]}.jsonl` : undefined;
          },
          markers: ['"t":"mcp"'],
          collect(line, names) {
            const rec = JSON.parse(line) as { t?: string; text?: string };
            if (rec.t === "mcp" && rec.text) names.add(rec.text);
          },
        },
        parse(line): Fact[] {
          const rec = JSON.parse(line) as { t?: string; text?: string };
          return rec.t === "session" ? [{ type: "session", day: "2026-11-20", via: "cli" }] : [];
        },
      };
      const parentMachine = {
        ...machine,
        roots: (place) => [`${place.home}/.fake/sessions`],
        transcripts: parentFormat,
      } as MachineReader<object>;

      const bigLine = `${JSON.stringify({ t: "session", pad: "x".repeat(50_000) })}\n`;
      const mediumLine = `${JSON.stringify({ t: "session", pad: "x".repeat(10_000) })}\n`;
      const tinyLine = `${JSON.stringify({ t: "session" })}\n`;

      // Medium standalone files (10 KB each).
      await NodeFSP.writeFile(`${sessions}/standalone-a.jsonl`, mediumLine);
      await NodeFSP.writeFile(`${sessions}/standalone-b.jsonl`, mediumLine);
      // Tiny in-window parent (18 B) with a 50 KB subagent -> priority ~50 KB.
      await NodeFSP.writeFile(`${sessions}/tiny-parent.jsonl`, tinyLine);
      await NodeFSP.writeFile(`${sessions}/tiny-parent/subagents/agent-1.jsonl`, bigLine);
      for (let i = 0; i < 10; i += 1) {
        await NodeFSP.writeFile(`${sessions}/tiny-parent/subagents/extra-${i}.jsonl`, tinyLine);
      }
      // Old external parent (18 B, outside listMs) with a 100 KB subagent -> priority ~100 KB.
      await NodeFSP.writeFile(`${sessions}/external-parent.jsonl`, tinyLine);
      await NodeFSP.utimes(
        `${sessions}/external-parent.jsonl`,
        new Date("2020-01-01T00:00:00Z"),
        new Date("2020-01-01T00:00:00Z"),
      );
      await NodeFSP.writeFile(
        `${sessions}/external-parent/subagents/agent-2.jsonl`,
        bigLine + bigLine,
      );

      const planned = (await planTranscripts(
        parentMachine,
        "fake",
        { home: dir, env: {} },
        {
          listMs: Date.parse("2026-01-01T00:00:00Z"),
          windowMs: Date.parse("2026-01-01T00:00:00Z"),
        },
        {
          code: "test",
          cacheDir: false,
          concurrency: 4,
          window: WINDOW,
          usageWindow: WINDOW,
          queries: "all",
        },
        Promise.resolve(undefined),
      ))!;

      let active = 0;
      let peak = 0;
      const submitted: { kind: "read" | "parent"; name: string; priority: number }[] = [];
      const pool: TranscriptPool = {
        size: 1,
        grow: () => undefined,
        read: async (job, priority) => {
          submitted.push({ kind: "read", name: NodePath.basename(job.path), priority });
          active += 1;
          peak = Math.max(peak, active);
          try {
            return await readTranscriptTally(parentFormat, job);
          } finally {
            active -= 1;
          }
        },
        parent: async (job, priority) => {
          submitted.push({
            kind: "parent",
            name: NodePath.basename(job.found.file.path),
            priority,
          });
          return { names: new Set(), stamp: job.found.stamp };
        },
        close: async () => undefined,
      };

      await readPlans([planned], { concurrency: 4, pool, place: { home: dir, env: {} } });

      expect(submitted.filter(({ name }) => name.startsWith("extra-"))).toHaveLength(10);
      expect(peak).toBeLessThanOrEqual(4);
      // Both parents must be submitted BEFORE the larger standalone files, with priorities including waiting bytes.
      const initial = submitted.slice(0, 4);
      expect(initial.map((entry) => entry.name)).toEqual([
        "external-parent.jsonl",
        "tiny-parent.jsonl",
        "standalone-a.jsonl",
        "standalone-b.jsonl",
      ]);
      expect(initial[0]!.priority).toBeGreaterThan(100_000);
      expect(initial[1]!.priority).toBeGreaterThan(50_000);
      expect(initial[2]!.priority).toBeLessThan(15_000);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("bounds in-flight reads to pool.size * 4 while preserving largest-first priority order", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-pump-"));
    try {
      const sessions = `${dir}/.fake/sessions`;
      await NodeFSP.mkdir(sessions, { recursive: true });
      const count = 16;
      for (let i = 0; i < count; i += 1) {
        const line = JSON.stringify({ t: "session", text: "2026-11-20", pad: "x".repeat(i * 100) });
        await NodeFSP.writeFile(`${sessions}/f-${String(i).padStart(2, "0")}.jsonl`, `${line}\n`);
      }
      const planned = (await planTranscripts(
        machine,
        "fake",
        { home: dir, env: {} },
        SINCE,
        {
          code: "test",
          cacheDir: false,
          concurrency: 4,
          window: WINDOW,
          usageWindow: WINDOW,
          queries: "rules",
        },
        Promise.resolve(undefined),
      ))!;

      let inFlight = 0;
      let maxInFlight = 0;
      const submitted: { bytes: number; size: number | undefined; queries: string | undefined }[] =
        [];
      const pool: TranscriptPool = {
        size: 1,
        grow: () => undefined,
        read: async (job, bytes) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          submitted.push({ bytes, size: job.size, queries: job.queries });
          await new Promise((resolve) => setTimeout(resolve, 2));
          try {
            return await readTranscriptTally(format, job);
          } finally {
            inFlight -= 1;
          }
        },
        parent: () => Promise.reject(new Error("no parents")),
        close: async () => undefined,
      };

      await readPlans([planned], { concurrency: 4, pool, place: { home: dir, env: {} } });

      expect(submitted).toHaveLength(count);
      // Bounded pump limits concurrency to pool.size * 4 = 4.
      expect(maxInFlight).toBeLessThanOrEqual(4);
      // Exact descending priority order preserved, with size & queries forwarded for --no-cache.
      for (let i = 1; i < submitted.length; i += 1) {
        expect(submitted[i - 1]!.bytes).toBeGreaterThanOrEqual(submitted[i]!.bytes);
      }
      expect(submitted.every((entry) => entry.size === entry.bytes)).toBe(true);
      expect(submitted.every((entry) => entry.queries === "rules")).toBe(true);

      // With a cache enabled, job.queries must NOT be narrowed (full query tables are cached).
      const cachedPlan = (await planTranscripts(
        machine,
        "fake",
        { home: dir, env: {} },
        SINCE,
        {
          code: "test",
          cacheDir: `${dir}/cache`,
          concurrency: 4,
          window: WINDOW,
          usageWindow: WINDOW,
          queries: "rules",
        },
        Promise.resolve(undefined),
      ))!;
      const cachedQueries: (string | undefined)[] = [];
      await readPlans([cachedPlan], {
        concurrency: 4,
        pool: {
          ...pool,
          read: async (job) => {
            cachedQueries.push(job.queries);
            return readTranscriptTally(format, job);
          },
        },
        place: { home: dir, env: {} },
      });
      expect(cachedQueries.every((q) => q === undefined)).toBe(true);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("compressed .jsonl.zst parent resolution and rollup hits", () => {
  it("resolves .jsonl.zst parents across same-tier, cross-tier and warm rollup scans", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-zst-parent-"));
    try {
      const sessions = `${dir}/.fake/sessions`;
      const cache = `${dir}/cache`;
      await NodeFSP.mkdir(`${sessions}/same-tier/subagents`, { recursive: true });
      await NodeFSP.mkdir(`${sessions}/cross-tier/subagents`, { recursive: true });
      await NodeFSP.mkdir(`${sessions}/hot-parent/subagents`, { recursive: true });

      const zstParentFormat: TranscriptFormat<object> = {
        markers: ['"t":"'],
        initial: () => ({}),
        parent: {
          path(child) {
            const match = /^(.*)\/subagents\/[^/]+\.jsonl(?:\.zst)?$/u.exec(child);
            return match ? `${match[1]}.jsonl` : undefined;
          },
          markers: ['"t":"mcp"'],
          collect(line, names) {
            const rec = JSON.parse(line) as { t?: string; text?: string };
            if (rec.t === "mcp" && rec.text) names.add(rec.text);
          },
        },
        parse(line, _state, _place, parentNames): Fact[] {
          const rec = JSON.parse(line) as { t?: string; text?: string };
          if (rec.t === "session") return [{ type: "session", day: rec.text!, via: "cli" }];
          if (rec.t === "check") {
            const tool = parentNames?.has(rec.text!) ? `mcp:${rec.text}` : "other";
            return [{ type: "usage-tool", day: "2026-11-20", thread: "subagent", tool }];
          }
          return [];
        },
      };
      const zstMachine = {
        ...machine,
        roots: (place) => [`${place.home}/.fake/sessions`],
        transcripts: zstParentFormat,
      } as MachineReader<object>;

      const zst = (rows: object[]) =>
        NodeZlib.zstdCompressSync(
          Buffer.from(`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`),
        );

      const oldTime = new Date("2026-11-01T12:00:00Z");
      const recentTime = new Date("2026-11-20T12:00:00Z");
      const hotTime = new Date("2026-11-24T12:00:00Z");

      // 1) Same-tier compressed parent + subagent (both Tier 1 / old).
      await NodeFSP.writeFile(
        `${sessions}/same-tier.jsonl.zst`,
        zst([
          { t: "session", text: "2026-11-01" },
          { t: "mcp", text: "alpha" },
        ]),
      );
      await NodeFSP.writeFile(
        `${sessions}/same-tier/subagents/agent-1.jsonl`,
        `${JSON.stringify({ t: "check", text: "alpha" })}\n`,
      );
      await NodeFSP.utimes(`${sessions}/same-tier.jsonl.zst`, oldTime, oldTime);
      await NodeFSP.utimes(`${sessions}/same-tier/subagents/agent-1.jsonl`, oldTime, oldTime);

      // 2) Cross-tier compressed parent (old Tier 1) with recent subagent (Tier 2).
      await NodeFSP.writeFile(
        `${sessions}/cross-tier.jsonl.zst`,
        zst([
          { t: "session", text: "2026-11-01" },
          { t: "mcp", text: "beta" },
        ]),
      );
      await NodeFSP.writeFile(
        `${sessions}/cross-tier/subagents/agent-2.jsonl`,
        `${JSON.stringify({ t: "check", text: "beta" })}\n`,
      );
      await NodeFSP.utimes(`${sessions}/cross-tier.jsonl.zst`, oldTime, oldTime);
      await NodeFSP.utimes(
        `${sessions}/cross-tier/subagents/agent-2.jsonl`,
        recentTime,
        recentTime,
      );

      // 3) Hot compressed parent (Tier 3) with older subagent (must be promoted to Tier 3).
      await NodeFSP.writeFile(
        `${sessions}/hot-parent.jsonl.zst`,
        zst([
          { t: "session", text: "2026-11-24" },
          { t: "mcp", text: "gamma" },
        ]),
      );
      await NodeFSP.writeFile(
        `${sessions}/hot-parent/subagents/agent-3.jsonl`,
        `${JSON.stringify({ t: "check", text: "gamma" })}\n`,
      );
      await NodeFSP.utimes(`${sessions}/hot-parent.jsonl.zst`, hotTime, hotTime);
      await NodeFSP.utimes(`${sessions}/hot-parent/subagents/agent-3.jsonl`, oldTime, oldTime);

      const run = async (useCache: string | false) => {
        const planned = (await planTranscripts(
          zstMachine,
          "fake",
          { home: dir, env: {} },
          { listMs: 0, windowMs: Date.parse("2026-11-14") },
          {
            code: "test",
            cacheDir: useCache,
            concurrency: 4,
            window: WINDOW,
            usageWindow: ["2026-11-01", "2026-11-24"],
            queries: "rules",
          },
          Promise.resolve(undefined),
        ))!;
        await readPlans([planned], {
          concurrency: 4,
          pool: undefined,
          place: { home: dir, env: {} },
        });
        const tally = planTally(planned);
        await planned.save();
        return { planned, tally };
      };

      const uncached = await run(false);
      const cold = await run(cache);
      expect(cold.tally).toEqual(uncached.tally);
      // Verify all three subagents saw their compressed parent's MCP server name.
      expect(cold.tally.usage?.tools?.map((t) => t.tool).sort()).toEqual([
        "mcp:alpha",
        "mcp:beta",
        "mcp:gamma",
      ]);

      // Warm scan hits all 3 rollup tiers without opening `.cache` or reading any files.
      const warm = await run(cache);
      expect(warm.planned.cache).toBeUndefined();
      expect(warm.planned.toRead).toHaveLength(0);
      expect(warm.planned.parentReads).toHaveLength(0);
      expect(warm.tally).toEqual(uncached.tally);

      // Updating the hot `.jsonl.zst` parent only busts Tier 3 (which promoted its old subagent),
      // leaving Tiers 1 and 2 as rollup hits and re-reading only the hot parent + its subagent.
      await NodeFSP.writeFile(
        `${sessions}/hot-parent.jsonl.zst`,
        zst([
          { t: "session", text: "2026-11-24" },
          { t: "mcp", text: "delta" },
        ]),
      );
      await NodeFSP.utimes(
        `${sessions}/hot-parent.jsonl.zst`,
        new Date("2026-11-24T13:00:00Z"),
        new Date("2026-11-24T13:00:00Z"),
      );
      const updatedUncached = await run(false);
      const updatedWarm = await run(cache);
      expect(updatedWarm.tally).toEqual(updatedUncached.tally);
      expect(updatedWarm.tally.usage?.tools?.map((t) => t.tool).sort()).toEqual([
        "mcp:alpha",
        "mcp:beta",
        "other",
      ]);
      // Only Tier 3's 2 files were uncovered; Tiers 1 & 2 (4 files) hit rollups.
      expect(updatedWarm.planned.cachedCount).toBe(4);

      // A hot compressed sibling must not hide changes to the preferred old plain parent.
      const plain = `${sessions}/hot-parent.jsonl`;
      await NodeFSP.utimes(`${sessions}/hot-parent/subagents/agent-3.jsonl`, hotTime, hotTime);
      await NodeFSP.writeFile(plain, '{"t":"mcp","text":"gamma"}\n');
      await NodeFSP.utimes(plain, oldTime, oldTime);
      expect((await run(cache)).tally).toEqual((await run(false)).tally);
      await NodeFSP.writeFile(plain, '{"t":"mcp","text":"changed"}\n');
      await NodeFSP.utimes(plain, oldTime, oldTime);
      expect((await run(cache)).tally).toEqual((await run(false)).tally);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

it("looks for sidecars only in selected sessions, including their older siblings", async () => {
  const root = home + "/.fake/sessions";
  const old = new Date("2026-11-18");
  const recent = new Date("2026-11-21");
  const seen = new Set<string>();
  for (const i of ascending) {
    const path = root + "/" + i + ".jsonl";
    await NodeFSP.utimes(path, old, i === 0 ? recent : old);
    await NodeFSP.writeFile(path + ".meta", "parent-" + i);
  }
  const reader: MachineReader<object> = {
    ...machine,
    sessionId: (path) => (path.endsWith("1.jsonl") ? "0/agent" : NodePath.basename(path, ".jsonl")),
    transcripts: {
      ...format,
      sidecar: {
        path(path) {
          seen.add(NodePath.basename(path));
          return path + ".meta";
        },
        fact: (path, parent) => ({
          type: "usage-agent",
          threadId: "thread",
          agent: NodePath.basename(path),
          parent,
        }),
      },
    },
  };
  const sidecars = async (wholeSessions: boolean) => {
    const plan = await planTranscripts(
      reader,
      "fake",
      { home, env: {} },
      { listMs: wholeSessions ? recent.getTime() : 0, windowMs: 0, wholeSessions },
      {
        code: "test",
        cacheDir: false,
        concurrency: 2,
        window: WINDOW,
        usageWindow: WINDOW,
        queries: "thread",
      },
      Promise.resolve(undefined),
    );
    return plan!.sidecar!.usage!.agentTree!;
  };
  const bounded = await sidecars(true);
  expect(seen).toEqual(new Set(["0.jsonl", "1.jsonl"]));
  expect(bounded).toHaveLength(2);
  expect(bounded).toStrictEqual((await sidecars(false)).slice(0, 2));
});
