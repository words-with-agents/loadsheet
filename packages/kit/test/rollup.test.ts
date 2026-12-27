import { deepStrictEqual } from "node:assert";
import { createHash } from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findCanaryInDir } from "@loadsheet/fixtures";
import type { Scan } from "@loadsheet/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  defineHarness,
  foldFacts,
  threadHash,
  type Fact,
  type Harness,
  type SessionDriver,
  type Tally,
} from "../src/index.ts";
import { openCache } from "../src/node/cache.ts";
import { StringTable } from "../src/node/cache-table.ts";
import {
  addTally,
  decodeTally,
  encodeTally,
  mergeRollupTallies,
  openTally,
  retableTally,
} from "../src/node/cache-tally.ts";
import { resolveProjects, scanMachine, type QueryMode } from "../src/node/index.ts";
import { manifestDigest, readRollup } from "../src/node/rollup.ts";
import { mergeSortedTiers } from "../src/node/scan-plans.ts";
import { Accumulator } from "../src/sum.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFSP>();
  return { ...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename), readFile: vi.fn(fs.readFile) };
});

const NOW = new Date("2026-12-26T12:00:00.000Z");
const DAY_MS = 86_400_000;
const RECENT_DATE = new Date(NOW.getTime() - 2 * DAY_MS); // 2026-12-24
const RECENT_DAY = "2026-12-24";
const OLD_DATE = new Date(NOW.getTime() - 60 * DAY_MS); // 2026-10-27
const OLD_DAY = "2026-10-27";

let tmp: string;
let home: string;
let cacheDir: string;
let parseCount: number;

beforeEach(async () => {
  tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-rollup-"));
  home = NodePath.join(tmp, "home");
  cacheDir = NodePath.join(tmp, "cache");
  parseCount = 0;
  await NodeFSP.mkdir(NodePath.join(home, ".fake", "sessions"), { recursive: true });
});

afterEach(async () => {
  await NodeFSP.rm(tmp, { recursive: true, force: true });
});

const writeFileAt = async (path: string, content: string, mtime: Date) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, content);
  await NodeFSP.utimes(path, mtime, mtime);
};

interface TestRecord {
  t: "session" | "tokens" | "title" | "agent" | "wake" | "tool" | "mcp";
  day?: string;
  id?: string;
  agent?: string;
  text?: string;
  at?: number;
  since?: number;
  input?: number;
  project?: string;
  model?: string;
  tool?: string;
  kind?: string;
  parent?: string;
}

const makeHarness = (): Harness<object> =>
  defineHarness({
    id: "fake-rollup",
    signals: {
      listing: "exact",
      modelUse: "exact",
      userUse: "exact",
      instructions: "none",
      mcp: "exact",
      tokens: "exact",
      usage: "exact",
      cacheTtl: "none",
      turns: "exact",
      hours: "exact",
      tools: "exact",
      limits: "none",
    },
    inventory: async () => [],
    machine: {
      home: (place) => `${place.home}/.fake`,
      sources: () => [],
      roots: (place) => [`${place.home}/.fake/sessions`],
      sessionId: (path) => {
        const rel = path.split("/.fake/sessions/")[1];
        return rel ? rel.replace(/\.jsonl$/u, "") : NodePath.basename(path, ".jsonl");
      },
      inventory: async () => [],
      transcripts: {
        markers: ['"t":"'],
        initial: () => ({}),
        parent: {
          path(file) {
            const match = /^(.*)\/subagents\/[^/]+\.jsonl$/u.exec(file);
            return match ? `${match[1]}.jsonl` : undefined;
          },
          markers: ['"t":"mcp"'],
          collect(line, names) {
            const rec = JSON.parse(line) as TestRecord;
            if (rec.t === "mcp" && rec.text) names.add(rec.text);
          },
        },
        sidecar: {
          path(file) {
            return file.includes("/subagents/")
              ? file.replace(/\.jsonl$/u, ".meta.json")
              : undefined;
          },
          fact(_file, text) {
            const meta = JSON.parse(text) as { threadId?: string; agent?: string; parent?: string };
            if (!meta.threadId || !meta.agent || !meta.parent) return undefined;
            return {
              type: "usage-agent",
              threadId: meta.threadId,
              agent: meta.agent,
              parent: meta.parent,
            };
          },
        },
        parse(line, _state, _place, parentNames): Fact[] {
          parseCount += 1;
          const rec = JSON.parse(line) as TestRecord;
          const day = rec.day ?? RECENT_DAY;
          const project = rec.project ?? "~/work/proj";
          const model = rec.model ?? "claude-sonnet-4-6";
          const thread = rec.agent ? "subagent" : "main";
          switch (rec.t) {
            case "session":
              return [
                { type: "session", day, via: "cli", version: "1.0.0" },
                {
                  type: "tokens",
                  day,
                  via: "cli",
                  tokens: 1000,
                  threadId: rec.id,
                  project,
                  at: rec.at,
                },
                { type: "listed", day, via: "cli", item: "skill:alpha", bare: false, chars: 200 },
                { type: "usage-session", day, via: "cli", project, thread },
              ];
            case "tokens":
              return [
                {
                  type: "usage-tokens",
                  day,
                  via: "cli",
                  project,
                  thread,
                  model,
                  threadId: rec.id,
                  ...(rec.agent ? { agent: rec.agent } : {}),
                  at: rec.at,
                  since: rec.since,
                  input: rec.input ?? 500,
                  output: 100,
                  reasoning: 0,
                  cacheRead: 2000,
                  cacheWrite: 100,
                  cacheWrite5m: 100,
                  cacheWrite1h: 0,
                  cacheRewrite: 0,
                  activeSeconds: 10,
                },
                { type: "usage-hour", day, thread, hour: 10, requests: 1, turns: 0 },
              ];
            case "title":
              return [{ type: "usage-title", threadId: rec.id!, title: rec.text! }];
            case "agent":
              return [
                {
                  type: "usage-agent",
                  threadId: rec.id!,
                  agent: rec.agent!,
                  ...(rec.text ? { agentType: rec.text } : {}),
                  ...(rec.parent ? { parent: rec.parent } : {}),
                },
              ];
            case "wake":
              return [
                {
                  type: "usage-wake",
                  day,
                  via: "cli",
                  project,
                  thread: "main",
                  threadId: rec.id!,
                  kind: (rec.kind as "pull" | undefined) ?? "pull",
                },
              ];
            case "tool": {
              const server = rec.tool?.startsWith("mcp:") ? rec.tool.slice(4) : undefined;
              const verified = !server || parentNames?.has(server);
              const tool = verified ? rec.tool! : "other";
              return [
                {
                  type: "usage-tool",
                  day,
                  thread,
                  tool,
                  threadId: rec.id,
                  ...(rec.agent ? { agent: rec.agent } : {}),
                  calls: 1,
                },
              ];
            }
            case "mcp":
              return [];
          }
        },
      },
    },
  });

const jsonl = (records: TestRecord[]) => `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

const populateSessions = async () => {
  const oldAt = Math.floor(OLD_DATE.getTime() / 1000);
  const recentAt = Math.floor(RECENT_DATE.getTime() / 1000);
  // Two old sessions (Tier 1) and two recent sessions (Tier 2), with canary-named session IDs
  await writeFileAt(
    NodePath.join(home, ".fake/sessions/secret-old-sid-001.jsonl"),
    jsonl([
      { t: "session", day: OLD_DAY, id: threadHash("secret-old-sid-001"), at: oldAt },
      {
        t: "tokens",
        day: OLD_DAY,
        id: threadHash("secret-old-sid-001"),
        at: oldAt,
        since: oldAt,
        input: 111,
      },
      { t: "title", id: threadHash("secret-old-sid-001"), text: "Old session one" },
      { t: "wake", day: OLD_DAY, id: threadHash("secret-old-sid-001"), kind: "pull" },
    ]),
    OLD_DATE,
  );
  await writeFileAt(
    NodePath.join(home, ".fake/sessions/secret-old-sid-002.jsonl"),
    jsonl([
      { t: "session", day: OLD_DAY, id: threadHash("secret-old-sid-002"), at: oldAt + 60 },
      {
        t: "tokens",
        day: OLD_DAY,
        id: threadHash("secret-old-sid-002"),
        at: oldAt + 60,
        since: oldAt + 60,
        input: 222,
      },
      { t: "title", id: threadHash("secret-old-sid-002"), text: "Old session two" },
      { t: "tool", day: OLD_DAY, id: threadHash("secret-old-sid-002"), tool: "Read" },
    ]),
    OLD_DATE,
  );
  await writeFileAt(
    NodePath.join(home, ".fake/sessions/secret-recent-sid-001.jsonl"),
    jsonl([
      { t: "session", day: RECENT_DAY, id: threadHash("secret-recent-sid-001"), at: recentAt },
      {
        t: "tokens",
        day: RECENT_DAY,
        id: threadHash("secret-recent-sid-001"),
        at: recentAt,
        since: recentAt,
        input: 333,
      },
      { t: "title", id: threadHash("secret-recent-sid-001"), text: "Recent session one" },
      { t: "wake", day: RECENT_DAY, id: threadHash("secret-recent-sid-001"), kind: "pull" },
      { t: "tool", day: RECENT_DAY, id: threadHash("secret-recent-sid-001"), tool: "Edit" },
    ]),
    RECENT_DATE,
  );
  await writeFileAt(
    NodePath.join(home, ".fake/sessions/secret-recent-sid-002.jsonl"),
    jsonl([
      { t: "session", day: RECENT_DAY, id: threadHash("secret-recent-sid-002"), at: recentAt + 60 },
      {
        t: "tokens",
        day: RECENT_DAY,
        id: threadHash("secret-recent-sid-002"),
        at: recentAt + 60,
        since: recentAt + 60,
        input: 444,
      },
      {
        t: "agent",
        id: threadHash("secret-recent-sid-002"),
        agent: threadHash("sub-1"),
        text: "Explore",
      },
      {
        t: "tokens",
        day: RECENT_DAY,
        id: threadHash("secret-recent-sid-002"),
        agent: threadHash("sub-1"),
        at: recentAt + 90,
        since: -1,
        input: 555,
      },
    ]),
    RECENT_DATE,
  );
};

const runScan = async (
  opts: {
    cache?: string | false;
    days?: number;
    usageDays?: number;
    transcriptDays?: number;
    queries?: QueryMode;
    drivers?: SessionDriver[];
    onProgress?: (progress: { total: number }) => void;
    onTallies?: (parts: readonly { harness: string; tally: Tally }[]) => void;
  } = {},
) => {
  const harness = makeHarness();
  return scanMachine({
    harnesses: [harness as Harness],
    days: opts.days ?? 30,
    ...(opts.usageDays !== undefined ? { usageDays: opts.usageDays } : {}),
    ...(opts.transcriptDays !== undefined ? { transcriptDays: opts.transcriptDays } : {}),
    tool: "loadsheet@0.0.0-test",
    machine: "test-machine",
    now: NOW,
    place: { home, env: {} },
    cacheDir: opts.cache === undefined ? cacheDir : opts.cache,
    ...(opts.queries ? { queries: opts.queries } : {}),
    ...(opts.drivers ? { drivers: opts.drivers } : {}),
    ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    ...(opts.onTallies ? { onTallies: opts.onTallies } : {}),
  });
};

describe("two-tier scan rollup", () => {
  it("merges overlapping counters and independently ordered metadata just like the ordinary fold", () => {
    const tier = (name: string, order: number) => {
      const sum = new Accumulator();
      for (const project of [name, "shared"]) {
        sum.usageSession(RECENT_DAY, "fake", "cli", project, "main").spoke = order;
        sum.usageTokens(RECENT_DAY, "fake", "cli", project, "main", "model").input = order;
        sum.usageTurn(RECENT_DAY, "fake", "cli", project, "main").thanked = order;
        sum.usageThread(RECENT_DAY, "fake", "cli", project, "thread").tokens = order;
        sum.addUsageSkill(RECENT_DAY, "fake", "cli", project, "main", "skill", order);
        sum.listedSkill(RECENT_DAY, project);
      }
      for (const hour of [2, 10]) sum.usageHour(RECENT_DAY, "fake", "main", hour).turns = order;
      sum.addUsageTool(RECENT_DAY, "fake", "main", "Read", order, 1);
      const thread = { harness: "fake", id: "thread" };
      sum.title({ ...thread, title: name });
      sum.agent({ ...thread, agent: "agent", type: name, parent: name });
      const table = new StringTable();
      const tally = openTally(encodeTally(sum.result(), table));
      return {
        tally,
        strings: table.strings,
        orders: { titles: [order], agents: [order], openers: [3 - order] },
      };
    };
    const frozen = tier("z", 2);
    const recent = tier("a", 1);
    const expected = new Accumulator();
    addTally(expected, frozen.tally, frozen.strings, true, frozen.orders);
    addTally(expected, recent.tally, recent.strings, false, recent.orders);
    deepStrictEqual(mergeRollupTallies(new Accumulator(), frozen, recent), expected.result());
  });

  it("hashes the ordered UTF-8 manifest exactly across buffer boundaries", () => {
    const entries = Array.from({ length: 1000 }, (_, i) => ({
      path: `/test/${i}/${"🦊".repeat(i === 512 ? 20000 : 25)}`,
      size: i,
      mtimeMs: i + 0.25,
      ctimeMs: i + 0.5,
    }));
    const via = (path: string) => (path.includes("2") ? "cli" : undefined);
    const sidecars = new Map([[entries[13]!.path, { stamp: "stamp" }]]);
    const expected = createHash("sha256").update("salt");
    for (const f of entries)
      expected.update(
        `\u0000${f.path}\u0001${f.size}\u0001${f.mtimeMs}\u0001${f.ctimeMs}\u0001${via(f.path) ?? ""}\u0001${sidecars.get(f.path)?.stamp ?? ""}\n`,
      );
    deepStrictEqual(manifestDigest("salt", entries, via, sidecars), expected.digest("hex"));
  });

  it.each([".rollup", ".rollup2"])(
    "recovers a missing or damaged %s independently",
    async (suffix) => {
      await populateSessions();
      const expected = await runScan({ cache: false, queries: "rules" });
      await runScan({ queries: "rules" });
      const path = NodePath.join(cacheDir, "fake-rollup" + suffix);
      for (const damage of ["missing", "header", "body"]) {
        const bytes = await NodeFSP.readFile(path);
        if (damage === "missing") await NodeFSP.unlink(path);
        else {
          const pos = damage === "header" ? 0 : bytes.length - 1;
          bytes[pos] = bytes[pos]! ^ 1;
          await NodeFSP.writeFile(path, bytes);
        }
        parseCount = 0;
        deepStrictEqual(await runScan({ queries: "rules" }), expected);
        deepStrictEqual(await runScan({ queries: "rules" }), expected);
        expect(parseCount).toBe(0);
      }
    },
  );

  it("rejects both tiers after the underlying cache stamp changes", async () => {
    await populateSessions();
    const expected = await runScan({ queries: "rules" });
    const cache = NodePath.join(cacheDir, "fake-rollup.cache");
    await NodeFSP.utimes(cache, OLD_DATE, OLD_DATE);
    const renames = vi.mocked(NodeFSP.rename);
    renames.mockClear();
    deepStrictEqual(await runScan({ queries: "rules" }), expected);
    for (const suffix of [".rollup", ".rollup2"])
      expect(renames.mock.calls.some(([, path]) => String(path).endsWith(suffix))).toBe(true);
  });

  it("keeps the frozen file through successive recent edits and deletions", async () => {
    await populateSessions();
    await runScan({ queries: "rules" });
    const frozen = NodePath.join(cacheDir, "fake-rollup.rollup");
    const bytes = await NodeFSP.readFile(frozen);
    const path = NodePath.join(home, ".fake/sessions/secret-recent-sid-001.jsonl");
    const renames = vi.mocked(NodeFSP.rename);
    renames.mockClear();
    for (const change of ["first", "second", "delete"]) {
      if (change === "delete") await NodeFSP.unlink(path);
      else
        await writeFileAt(
          path,
          jsonl([{ t: "title", id: threadHash("secret-recent-sid-001"), text: change }]),
          RECENT_DATE,
        );
      const expected = await runScan({ cache: false, queries: "rules" });
      deepStrictEqual(await runScan({ queries: "rules" }), expected);
      deepStrictEqual(await runScan({ queries: "rules" }), expected);
      deepStrictEqual(await NodeFSP.readFile(frozen), bytes);
    }
    expect(renames.mock.calls.some(([, dest]) => dest === frozen)).toBe(false);
  });

  it("hits both tiers on 0 changed without ever opening .cache, and leaks no secrets", async () => {
    await populateSessions();
    const cold = await runScan({ cache: false, queries: "rules" });
    parseCount = 0;
    const first = await runScan({ queries: "rules" });
    expect(first).toEqual(cold);
    expect(parseCount).toBeGreaterThan(0);

    // Privacy canary: zero unhashed session IDs or home/tmp paths in .rollup!
    const rPath = NodePath.join(cacheDir, "fake-rollup.rollup");
    const rawRollup = await NodeFSP.readFile(rPath, "utf8");
    expect(rawRollup).not.toContain("secret-old-sid-001");
    expect(rawRollup).not.toContain("secret-old-sid-002");
    expect(rawRollup).not.toContain("secret-recent-sid-001");
    expect(rawRollup).not.toContain("secret-recent-sid-002");
    expect(rawRollup).not.toContain(tmp);
    expect(rawRollup).not.toContain(home);
    expect(await findCanaryInDir(cacheDir, [tmp, "secret-old-sid", "secret-recent-sid"])).toEqual(
      [],
    );

    // Make .cache unreadable without changing ino/size/mtimeMs: if openCache ran, it would get
    // EACCES, start cold, and re-parse transcripts. 0 parses + exact parity proves .cache was never opened!
    const cacheFile = NodePath.join(cacheDir, "fake-rollup.cache");
    await NodeFSP.chmod(cacheFile, 0o000);
    try {
      parseCount = 0;
      const warm = await runScan({ queries: "rules" });
      expect(parseCount).toBe(0);
      expect(warm).toEqual(cold);
    } finally {
      await NodeFSP.chmod(cacheFile, 0o600);
    }
  });

  it("includes a recovered transcript in the next snapshot", async () => {
    await populateSessions();
    const path = NodePath.join(home, ".fake/sessions/secret-recent-sid-001.jsonl");
    const content = await NodeFSP.readFile(path, "utf8");
    await writeFileAt(path, content.trimEnd(), RECENT_DATE);
    const skipped = async () => {
      const raw = await NodeFSP.readFile(NodePath.join(cacheDir, "fake-rollup.rollup2"), "utf8");
      return JSON.parse(raw.split("\n")[0]!.split("\t")[1]!).meta.skippedKeys;
    };
    await runScan();
    expect(await skipped()).toHaveLength(1);
    await writeFileAt(path, content.trimEnd() + "\n", RECENT_DATE);
    await runScan();
    expect(await skipped()).toHaveLength(0);
  });

  it("keeps Tier 1 frozen hit when a recent file changes, and falls back cleanly when an old file changes", async () => {
    await populateSessions();
    await runScan({ queries: "rules" });

    // Mutate 1 recent file: Tier 1 frozen should still hit without re-parsing old files.
    const recentPath = NodePath.join(home, ".fake/sessions/secret-recent-sid-001.jsonl");
    const recentAt = Math.floor(RECENT_DATE.getTime() / 1000) + 120;
    await NodeFSP.appendFile(
      recentPath,
      jsonl([
        {
          t: "tokens",
          day: RECENT_DAY,
          id: threadHash("secret-recent-sid-001"),
          at: recentAt,
          since: recentAt,
          input: 999,
        },
      ]),
    );
    await NodeFSP.utimes(recentPath, RECENT_DATE, RECENT_DATE);

    parseCount = 0;
    const afterRecent = await runScan({ queries: "rules" });
    expect(parseCount).toBe(1); // Only the 1 appended line in the changed recent file was parsed!
    expect(afterRecent).toEqual(await runScan({ cache: false, queries: "rules" }));

    // Mutate 1 old file: Tier 1 misses and falls back cleanly to .cache + resume.
    const oldPath = NodePath.join(home, ".fake/sessions/secret-old-sid-001.jsonl");
    const oldAt = Math.floor(OLD_DATE.getTime() / 1000) + 120;
    await NodeFSP.appendFile(
      oldPath,
      jsonl([
        {
          t: "tokens",
          day: OLD_DAY,
          id: threadHash("secret-old-sid-001"),
          at: oldAt,
          since: oldAt,
          input: 777,
        },
      ]),
    );
    await NodeFSP.utimes(oldPath, OLD_DATE, OLD_DATE);

    parseCount = 0;
    const afterOld = await runScan({ queries: "rules" });
    expect(parseCount).toBe(1); // Only the 1 appended line in the changed old file was parsed!
    expect(afterOld).toEqual(await runScan({ cache: false, queries: "rules" }));
  });

  it("invalidates cleanly on via driver, window/days, sidecar, and parentContext changes", async () => {
    await populateSessions();
    const recentAt = Math.floor(RECENT_DATE.getTime() / 1000);
    // Add parent + subagent with sidecar
    const parentPath = NodePath.join(home, ".fake/sessions/parent-sess.jsonl");
    const subPath = NodePath.join(home, ".fake/sessions/parent-sess/subagents/agent-a1.jsonl");
    const sidecarPath = NodePath.join(
      home,
      ".fake/sessions/parent-sess/subagents/agent-a1.meta.json",
    );
    await writeFileAt(
      parentPath,
      jsonl([
        { t: "session", day: RECENT_DAY, id: threadHash("parent-sess"), at: recentAt },
        { t: "mcp", text: "github" },
      ]),
      RECENT_DATE,
    );
    await writeFileAt(
      subPath,
      jsonl([
        {
          t: "tokens",
          day: RECENT_DAY,
          id: threadHash("parent-sess"),
          agent: threadHash("a1"),
          at: recentAt,
          since: -1,
          input: 50,
        },
        {
          t: "tool",
          day: RECENT_DAY,
          id: threadHash("parent-sess"),
          agent: threadHash("a1"),
          tool: "mcp:github",
        },
        {
          t: "tool",
          day: RECENT_DAY,
          id: threadHash("parent-sess"),
          agent: threadHash("a1"),
          tool: "mcp:linear",
        },
      ]),
      RECENT_DATE,
    );
    await writeFileAt(
      sidecarPath,
      JSON.stringify({
        threadId: threadHash("parent-sess"),
        agent: threadHash("a1"),
        parent: threadHash("opener-1"),
      }),
      RECENT_DATE,
    );

    const read = vi.mocked(NodeFSP.readFile);
    const original = read.getMockImplementation()!;
    read.mockImplementation((path, options) => {
      if (path === sidecarPath) return Promise.reject(new Error("transient read failure"));
      return original(path, options);
    });
    try {
      await runScan({ queries: "rules" });
    } finally {
      read.mockImplementation(original);
    }

    // 1. Initial build
    const base = await runScan({ queries: "rules" });
    expect(base).toEqual(await runScan({ cache: false, queries: "rules" }));

    // 2. Driver via change
    const driverRoot = NodePath.join(home, ".driver");
    await NodeFSP.mkdir(driverRoot, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(driverRoot, "rec.json"),
      JSON.stringify({ harness: "fake-rollup", ids: ["secret-recent-sid-001"], via: "paseo" }),
    );
    const driver: SessionDriver = {
      name: "test-driver",
      harness: "test-driver",
      root: (place) => `${place.home}/.driver`,
      depth: 0,
      includeRoot: true,
      read(text) {
        const { harness, ids, via } = JSON.parse(text) as {
          harness: string;
          ids: string[];
          via: string;
        };
        return { harness, ids, via, facts: [] };
      },
    };
    const withDriver = await runScan({ queries: "rules", drivers: [driver] });
    expect(withDriver).toEqual(
      await runScan({ cache: false, queries: "rules", drivers: [driver] }),
    );
    expect(withDriver.sessions.some((s) => s.via === "paseo")).toBe(true);

    // 3. Window / days change
    const shortWin = await runScan({ queries: "rules", days: 7 });
    expect(shortWin).toEqual(await runScan({ cache: false, queries: "rules", days: 7 }));
    const tinyWin = await runScan({ queries: "rules", days: 1 });
    expect(tinyWin).toEqual(await runScan({ cache: false, queries: "rules", days: 1 }));

    // 4. Sidecar change
    await writeFileAt(
      sidecarPath,
      JSON.stringify({
        threadId: threadHash("parent-sess"),
        agent: threadHash("a1"),
        parent: threadHash("opener-2"),
      }),
      new Date(RECENT_DATE.getTime() + 1000),
    );
    const afterSidecar = await runScan({ queries: "rules" });
    expect(afterSidecar).toEqual(await runScan({ cache: false, queries: "rules" }));
    expect(afterSidecar.usage?.agentTree).toContainEqual({
      harness: "fake-rollup",
      id: threadHash("parent-sess"),
      agent: threadHash("a1"),
      parent: threadHash("opener-2"),
    });

    // 5. parentContext change: parent gains "linear" verified MCP name -> subagent re-parsed
    await NodeFSP.appendFile(parentPath, jsonl([{ t: "mcp", text: "linear" }]));
    await NodeFSP.utimes(
      parentPath,
      new Date(RECENT_DATE.getTime() + 2000),
      new Date(RECENT_DATE.getTime() + 2000),
    );
    const afterParent = await runScan({ queries: "rules" });
    expect(afterParent).toEqual(await runScan({ cache: false, queries: "rules" }));
    expect(afterParent.usage?.tools?.some((t) => t.tool === "mcp:linear")).toBe(true);
  });

  it("preserves exact listing-order metadata precedence across interleaved Tier 1 and Tier 2 files", async () => {
    const shared = threadHash("shared-thread");
    const oldAt = Math.floor(OLD_DATE.getTime() / 1000);
    const recentAt = Math.floor(RECENT_DATE.getTime() / 1000);
    // Alphabetical order: a.jsonl (recent), b.jsonl (old) -> b.jsonl is listed AFTER a.jsonl!
    await writeFileAt(
      NodePath.join(home, ".fake/sessions/a.jsonl"),
      jsonl([
        { t: "tokens", day: RECENT_DAY, id: shared, at: recentAt, since: recentAt, input: 10 },
        { t: "title", id: shared, text: "Earlier listed recent title" },
      ]),
      RECENT_DATE,
    );
    await writeFileAt(
      NodePath.join(home, ".fake/sessions/b.jsonl"),
      jsonl([
        { t: "tokens", day: OLD_DAY, id: shared, at: oldAt, since: oldAt, input: 20 },
        { t: "title", id: shared, text: "Later listed old title" },
      ]),
      OLD_DATE,
    );
    const cold = await runScan({ cache: false, queries: "rules" });
    expect(cold.usage?.titles).toEqual([
      { harness: "fake-rollup", id: shared, title: "Later listed old title" },
    ]);
    const first = await runScan({ queries: "rules" });
    expect(first).toEqual(cold);
    const warm = await runScan({ queries: "rules" });
    expect(warm).toEqual(cold);
  });

  it.each(["thread", "audit", "all"] as const)("bypasses rules rollups for %s", async (queries) => {
    await populateSessions();
    const read = async (cache?: false) => {
      let result: Tally | undefined;
      await runScan({
        queries,
        ...(cache === false && { cache }),
        onTallies: ([part]) => {
          result = part!.tally;
        },
      });
      return result!;
    };
    const cold = await read(false);
    await runScan({ queries: "rules" });
    const path = NodePath.join(cacheDir, "fake-rollup.rollup");
    const bytes = await NodeFSP.readFile(path);
    const warm = await read();
    deepStrictEqual(warm, cold);
    deepStrictEqual(await NodeFSP.readFile(path), bytes);
    expect(warm.wakes?.some((wake) => wake.day === OLD_DAY)).toBe(true);
    expect(!!warm.firsts?.length).toBe(queries !== "thread");
    expect(!!warm.threadTokens?.length).toBe(queries !== "audit");
    if (queries !== "all") {
      expect(warm.cells).toEqual([]);
      expect(warm.usage?.activity).toBeUndefined();
    }
  });

  it("bypasses rollup in queries: 'all' mode and falls back cleanly when .rollup is corrupted", async () => {
    await populateSessions();
    await runScan({ queries: "rules" });

    // queries: "all" must return full threadTokens, threadTools, firsts even though .rollup exists!
    let rulesTally: Tally | undefined;
    let allTally: Tally | undefined;
    await runScan({
      queries: "rules",
      onTallies: (parts) => {
        rulesTally = parts[0]!.tally;
      },
    });
    await runScan({
      queries: "all",
      onTallies: (parts) => {
        allTally = parts[0]!.tally;
      },
    });
    expect(rulesTally?.threadTokens).toBeUndefined();
    expect(rulesTally?.threadTools).toBeUndefined();
    expect(rulesTally?.firsts).toBeUndefined();
    expect(rulesTally?.spend?.length).toBeGreaterThan(0);
    expect(rulesTally?.wakes?.length).toBeGreaterThan(0);
    // In rules mode, old-day wakes are filtered out (only RECENT_DAY stays)
    expect(rulesTally?.wakes?.every((w) => w.day === RECENT_DAY)).toBe(true);

    expect(allTally?.threadTokens?.length).toBeGreaterThan(0);
    expect(allTally?.threadTools?.length).toBeGreaterThan(0);
    expect(allTally?.firsts?.length).toBeGreaterThan(0);
    expect(allTally?.wakes?.some((w) => w.day === OLD_DAY)).toBe(true);

    // Corrupt .rollup in several ways: every one must fall back cleanly to .cache with 0 transcript parses!
    const rPath = NodePath.join(cacheDir, "fake-rollup.rollup");
    const validBytes = await NodeFSP.readFile(rPath);
    for (const bad of [
      Buffer.from("not-a-rollup\n"),
      validBytes.subarray(0, Math.floor(validBytes.length / 2)),
      Buffer.concat([validBytes.subarray(0, -2), Buffer.from("XX")]),
    ]) {
      await NodeFSP.writeFile(rPath, bad);
      expect(await readRollup(cacheDir, "fake-rollup", "wrong")).toBeUndefined();
      parseCount = 0;
      const recovered = await runScan({ queries: "rules" });
      expect(parseCount).toBe(0); // Fell back cleanly to .cache without re-parsing transcripts!
      expect(recovered).toEqual(await runScan({ cache: false, queries: "rules" }));
    }
  });

  it("skips decoding cached.position.state when rebuilding a rollup without threadFallback", async () => {
    await populateSessions();
    const expected = await runScan({ queries: "rules" });

    // Replace one unchanged entry's encoded state in .cache with a malformed array [0] and reseal it.
    // A harness without threadFallback must never evaluate cached.position.state while building a rollup.
    const cacheFile = NodePath.join(cacheDir, "fake-rollup.cache");
    const rPath = NodePath.join(cacheDir, "fake-rollup.rollup");
    const rawLines = (await NodeFSP.readFile(cacheFile, "utf8")).split("\n").slice(0, -1);
    const header = JSON.parse(rawLines[0]!.split("\t")[1]!) as { generation: string };
    const { crc32 } = await import("node:zlib");
    const seed = crc32(header.generation);
    const fIdx = rawLines.findIndex((l) => l.startsWith("F\t"));
    const fields = rawLines[fIdx]!.split("\t");
    fields[3] = "[0]";
    const body = fields.slice(0, -1).join("\t");
    rawLines[fIdx] = `${body}\t${crc32(body, seed).toString(16).padStart(8, "0")}`;
    await NodeFSP.writeFile(cacheFile, `${rawLines.join("\n")}\n`);
    await NodeFSP.rm(rPath, { force: true });

    parseCount = 0;
    const rebuilt = await runScan({ queries: "rules" });
    expect(parseCount).toBe(0);
    expect(rebuilt).toEqual(expected);
  });

  it("reuses the recent tier only for an exact match of whole sessions", async () => {
    await populateSessions();
    const options = { transcriptDays: 31, queries: "none" } as const;
    const cold = await runScan(options);
    expect(cold).toStrictEqual(await runScan({ ...options, cache: false }));
    await runScan({ queries: "rules" });

    const open = vi.mocked(NodeFSP.open);
    const cache = NodePath.join(cacheDir, "fake-rollup.cache");
    open.mockClear();
    parseCount = 0;
    deepStrictEqual(await runScan(options), cold);
    expect(parseCount).toBe(0);
    expect(open.mock.calls.some(([path]) => path === cache)).toBe(false);

    // One more day of file times can bring in a session outside the recent tier.
    const extra = new Date(NOW.getTime() - 30 * DAY_MS);
    await writeFileAt(
      NodePath.join(home, ".fake/sessions/extra.jsonl"),
      jsonl([{ t: "session", day: RECENT_DAY, id: threadHash("extra") }]),
      extra,
    );
    const expected = await runScan({ ...options, cache: false });
    open.mockClear();
    deepStrictEqual(await runScan(options), expected);
    expect(open.mock.calls.some(([path]) => path === cache)).toBe(true);
  });

  it("counts settled files once when a bounded scan misses today's tier", async () => {
    await populateSessions();
    await runScan({ queries: "rules" });
    await writeFileAt(NodePath.join(home, ".fake/sessions/new.jsonl"), "{}\n", NOW);
    const totals: number[] = [];
    await runScan({
      usageDays: 30,
      queries: "rules",
      onProgress: ({ total }) => totals.push(total),
    });
    expect(totals.at(-1)).toBe(3);
  });

  it.skipIf(process.platform === "win32")(
    "restores private permissions before republishing",
    async () => {
      await populateSessions();
      await runScan();
      await NodeFSP.chmod(cacheDir, 0o755);
      await writeFileAt(NodePath.join(home, ".fake/sessions/new.jsonl"), "{}\n", NOW);
      await runScan();
      expect((await NodeFSP.stat(cacheDir)).mode & 0o777).toBe(0o700);
    },
  );

  it("hits Tier 2 read-only for bounded usage --days N without opening .cache or overwriting .rollup", async () => {
    await populateSessions();
    // Add a today-dated recent session so narrower usageDays (e.g. 1 vs 7 vs 30) filters distinctly.
    const todayAt = Math.floor(NOW.getTime() / 1000) - 600;
    const todayDay = NOW.toISOString().slice(0, 10);
    await writeFileAt(
      NodePath.join(home, ".fake/sessions/secret-today-sid.jsonl"),
      jsonl([
        { t: "session", day: todayDay, id: threadHash("secret-today-sid"), at: todayAt },
        {
          t: "tokens",
          day: todayDay,
          id: threadHash("secret-today-sid"),
          at: todayAt,
          since: todayAt,
          input: 777,
        },
        { t: "title", id: threadHash("secret-today-sid"), text: "Today session" },
      ]),
      NOW,
    );

    // Build full .rollup first.
    await runScan({ queries: "rules" });
    const cacheFile = NodePath.join(cacheDir, "fake-rollup.cache");
    const rPath = NodePath.join(cacheDir, "fake-rollup.rollup");
    const rollupBefore = await NodeFSP.readFile(rPath);
    const reads = vi.mocked(NodeFSP.readFile);
    reads.mockClear();

    // Make .cache unreadable to prove bounded usageDays hits Tier 2 without ever opening .cache.
    await NodeFSP.chmod(cacheFile, 0o000);
    try {
      for (const usageDays of [30, 7, 1]) {
        const expected = await runScan({ cache: false, days: 30, usageDays, queries: "rules" });
        parseCount = 0;
        const hit = await runScan({ days: 30, usageDays, queries: "rules" });
        expect(parseCount).toBe(0);
        expect(hit).toEqual(expected);
      }
      expect(reads.mock.calls.some(([path]) => path === rPath)).toBe(false);
      expect(reads.mock.calls.some(([path]) => path === rPath + "2")).toBe(true);
      // .rollup must never be modified or overwritten on !whole runs.
      expect(await NodeFSP.readFile(rPath)).toEqual(rollupBefore);
    } finally {
      await NodeFSP.chmod(cacheFile, 0o600);
    }

    // Wider usageDays (includes old files outside Tier 2): manifest mismatch falls back cleanly to .cache.
    const expectedWide = await runScan({ cache: false, days: 30, usageDays: 90, queries: "rules" });
    parseCount = 0;
    const wide = await runScan({ days: 30, usageDays: 90, queries: "rules" });
    expect(parseCount).toBe(0);
    expect(wide).toEqual(expectedWide);
    expect(await NodeFSP.readFile(rPath)).toEqual(rollupBefore);

    // Changed recent file: manifest mismatch falls back cleanly to .cache and parses only the new line.
    const recentPath = NodePath.join(home, ".fake/sessions/secret-recent-sid-001.jsonl");
    const recentAt = Math.floor(RECENT_DATE.getTime() / 1000) + 180;
    await NodeFSP.appendFile(
      recentPath,
      jsonl([
        {
          t: "tokens",
          day: RECENT_DAY,
          id: threadHash("secret-recent-sid-001"),
          at: recentAt,
          since: recentAt,
          input: 888,
        },
      ]),
    );
    await NodeFSP.utimes(recentPath, RECENT_DATE, RECENT_DATE);

    const expectedMutated = await runScan({
      cache: false,
      days: 30,
      usageDays: 30,
      queries: "rules",
    });
    parseCount = 0;
    const mutated = await runScan({ days: 30, usageDays: 30, queries: "rules" });
    expect(parseCount).toBe(1);
    expect(mutated).toEqual(expectedMutated);
    expect(await NodeFSP.readFile(rPath)).toEqual(rollupBefore);
  });

  it("falls back cleanly from Tier 2 when a recent parent has an old subagent or straddling activity", async () => {
    await populateSessions();
    const recentAt = Math.floor(RECENT_DATE.getTime() / 1000);
    const oldAt = Math.floor(OLD_DATE.getTime() / 1000);
    // Recent parent + OLD subagent: full scan includes the old subagent in Tier 2,
    // while bounded usageDays: 30 lists only the recent parent -> manifest mismatch -> .cache fallback.
    await writeFileAt(
      NodePath.join(home, ".fake/sessions/parent-old-sub.jsonl"),
      jsonl([{ t: "session", day: RECENT_DAY, id: threadHash("parent-old-sub"), at: recentAt }]),
      RECENT_DATE,
    );
    await writeFileAt(
      NodePath.join(home, ".fake/sessions/parent-old-sub/subagents/agent-old.jsonl"),
      jsonl([
        {
          t: "tokens",
          day: OLD_DAY,
          id: threadHash("parent-old-sub"),
          agent: threadHash("old-sub"),
          at: oldAt,
          since: -1,
          input: 123,
        },
      ]),
      OLD_DATE,
    );
    await runScan({ queries: "rules" });

    const expected = await runScan({ cache: false, days: 30, usageDays: 30, queries: "rules" });
    parseCount = 0;
    const actual = await runScan({ days: 30, usageDays: 30, queries: "rules" });
    expect(parseCount).toBe(0);
    expect(actual).toEqual(expected);

    // Cross-midnight multi-file activity for usageDays: 1 falls back cleanly to .cache for exact parity.
    const midnight = Date.UTC(2026, 11, 26, 0, 0, 0) / 1000;
    const sharedId = threadHash("midnight-span");
    await writeFileAt(
      NodePath.join(home, ".fake/sessions/span-a.jsonl"),
      jsonl([
        {
          t: "tokens",
          day: "2026-12-25",
          id: sharedId,
          at: midnight - 120,
          since: midnight - 120,
          input: 10,
        },
      ]),
      NOW,
    );
    await writeFileAt(
      NodePath.join(home, ".fake/sessions/span-b.jsonl"),
      jsonl([
        {
          t: "tokens",
          day: "2026-12-26",
          id: sharedId,
          at: midnight + 120,
          since: midnight + 120,
          input: 20,
        },
      ]),
      NOW,
    );
    await runScan({ queries: "rules" });
    const expectedSpan = await runScan({ cache: false, days: 30, usageDays: 1, queries: "rules" });
    parseCount = 0;
    const actualSpan = await runScan({ days: 30, usageDays: 1, queries: "rules" });
    expect(parseCount).toBe(0);
    expect(actualSpan).toEqual(expectedSpan);
  });
  it("hits Tier 1 and Tier 2 on today's edits, creates and deletes, rewriting only .rollup3", async () => {
    await populateSessions();
    const todayAt = Math.floor(NOW.getTime() / 1000) - 3600;
    const todayDay = NOW.toISOString().slice(0, 10);
    const todayPath = NodePath.join(home, ".fake/sessions/secret-today-001.jsonl");
    await writeFileAt(
      todayPath,
      jsonl([
        { t: "session", day: todayDay, id: threadHash("secret-today-001"), at: todayAt },
        {
          t: "tokens",
          day: todayDay,
          id: threadHash("secret-today-001"),
          at: todayAt,
          since: todayAt,
          input: 100,
        },
        { t: "title", id: threadHash("secret-today-001"), text: "Today one" },
      ]),
      NOW,
    );

    const expected0 = await runScan({ cache: false, queries: "rules" });
    deepStrictEqual(await runScan({ queries: "rules" }), expected0);

    const r1 = NodePath.join(cacheDir, "fake-rollup.rollup");
    const r2 = NodePath.join(cacheDir, "fake-rollup.rollup2");
    const r3 = NodePath.join(cacheDir, "fake-rollup.rollup3");
    const r1Before = await NodeFSP.readFile(r1);
    const r2Before = await NodeFSP.readFile(r2);

    // Warm-0 across all 3 tiers without opening .cache.
    const cacheFile = NodePath.join(cacheDir, "fake-rollup.cache");
    await NodeFSP.chmod(cacheFile, 0o000);
    try {
      parseCount = 0;
      deepStrictEqual(await runScan({ queries: "rules" }), expected0);
      expect(parseCount).toBe(0);
    } finally {
      await NodeFSP.chmod(cacheFile, 0o600);
    }

    const renames = vi.mocked(NodeFSP.rename);
    renames.mockClear();

    // 1. Edit today's file: Tier 1 & Tier 2 must stay untouched on disk!
    await NodeFSP.appendFile(
      todayPath,
      jsonl([
        {
          t: "tokens",
          day: todayDay,
          id: threadHash("secret-today-001"),
          at: todayAt + 60,
          since: todayAt + 60,
          input: 250,
        },
      ]),
    );
    await NodeFSP.utimes(todayPath, NOW, NOW);
    parseCount = 0;
    const afterEdit = await runScan({ queries: "rules" });
    expect(parseCount).toBe(1);
    deepStrictEqual(afterEdit, await runScan({ cache: false, queries: "rules" }));
    deepStrictEqual(await NodeFSP.readFile(r1), r1Before);
    deepStrictEqual(await NodeFSP.readFile(r2), r2Before);
    expect(renames.mock.calls.some(([, dest]) => dest === r1 || dest === r2)).toBe(false);
    expect(renames.mock.calls.some(([, dest]) => dest === r3)).toBe(true);

    // 2. Create a new file today: Tier 1 & Tier 2 still untouched!
    renames.mockClear();
    const createdPath = NodePath.join(home, ".fake/sessions/secret-today-002.jsonl");
    await writeFileAt(
      createdPath,
      jsonl([
        { t: "session", day: todayDay, id: threadHash("secret-today-002"), at: todayAt + 120 },
        {
          t: "tokens",
          day: todayDay,
          id: threadHash("secret-today-002"),
          at: todayAt + 120,
          since: todayAt + 120,
          input: 333,
        },
      ]),
      NOW,
    );
    const afterCreate = await runScan({ queries: "rules" });
    deepStrictEqual(afterCreate, await runScan({ cache: false, queries: "rules" }));
    deepStrictEqual(await NodeFSP.readFile(r1), r1Before);
    deepStrictEqual(await NodeFSP.readFile(r2), r2Before);
    expect(renames.mock.calls.some(([, dest]) => dest === r1 || dest === r2)).toBe(false);

    // 3. Delete created file today: Tier 1 & Tier 2 still untouched!
    renames.mockClear();
    await NodeFSP.unlink(createdPath);
    const afterDelete = await runScan({ queries: "rules" });
    deepStrictEqual(afterDelete, await runScan({ cache: false, queries: "rules" }));
    deepStrictEqual(await NodeFSP.readFile(r1), r1Before);
    deepStrictEqual(await NodeFSP.readFile(r2), r2Before);
    expect(renames.mock.calls.some(([, dest]) => dest === r1 || dest === r2)).toBe(false);

    // 4. Warm-0 after edit/create/delete hits all 3 vouched tiers without opening .cache!
    await NodeFSP.chmod(cacheFile, 0o000);
    try {
      parseCount = 0;
      deepStrictEqual(await runScan({ queries: "rules" }), afterDelete);
      expect(parseCount).toBe(0);
    } finally {
      await NodeFSP.chmod(cacheFile, 0o600);
    }

    // 5. Recover missing or damaged .rollup3 independently.
    const orig3 = await NodeFSP.readFile(r3);
    const damaged3 = Buffer.from(orig3);
    damaged3[damaged3.length - 1] = damaged3[damaged3.length - 1]! ^ 1;
    await NodeFSP.writeFile(r3, damaged3);
    parseCount = 0;
    deepStrictEqual(await runScan({ queries: "rules" }), afterDelete);
    expect(parseCount).toBe(0);
    await NodeFSP.unlink(r3);
    parseCount = 0;
    deepStrictEqual(await runScan({ queries: "rules" }), afterDelete);
    expect(parseCount).toBe(0);

    // 6. Edit an old file (Tier 1 miss): Tier 2 & Tier 3 remain untouched!
    renames.mockClear();
    const oldPath = NodePath.join(home, ".fake/sessions/secret-old-sid-001.jsonl");
    const oldAt = Math.floor(OLD_DATE.getTime() / 1000) + 180;
    await NodeFSP.appendFile(
      oldPath,
      jsonl([
        {
          t: "tokens",
          day: OLD_DAY,
          id: threadHash("secret-old-sid-001"),
          at: oldAt,
          since: oldAt,
          input: 444,
        },
      ]),
    );
    await NodeFSP.utimes(oldPath, OLD_DATE, OLD_DATE);
    parseCount = 0;
    const afterOldEdit = await runScan({ queries: "rules" });
    expect(parseCount).toBe(1);
    deepStrictEqual(afterOldEdit, await runScan({ cache: false, queries: "rules" }));
    expect(renames.mock.calls.some(([, dest]) => dest === r1)).toBe(true);
    expect(renames.mock.calls.some(([, dest]) => dest === r2 || dest === r3)).toBe(false);
  });

  it("skips hashing and parsing the rollup body on header validation miss", async () => {
    await populateSessions();
    const todayAt = Math.floor(NOW.getTime() / 1000) - 3600;
    const todayDay = NOW.toISOString().slice(0, 10);
    const todayPath = NodePath.join(home, ".fake/sessions/secret-today-lazy.jsonl");
    await writeFileAt(
      todayPath,
      jsonl([
        { t: "session", day: todayDay, id: threadHash("secret-today-lazy"), at: todayAt },
        {
          t: "tokens",
          day: todayDay,
          id: threadHash("secret-today-lazy"),
          at: todayAt,
          since: todayAt,
          input: 123,
        },
      ]),
      NOW,
    );
    await runScan({ queries: "rules" });

    // Read headers via readRollup and verify JSON.parse is NOT called on the body until loadBody().
    const r3 = NodePath.join(cacheDir, "fake-rollup.rollup3");
    const raw = await NodeFSP.readFile(r3, "utf8");
    const header = JSON.parse(raw.split("\n")[0]!.split("\t")[1]!) as { code: string };
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const rollup = await readRollup(cacheDir, "fake-rollup", header.code, true);
      expect(rollup?.tier1).toBeDefined();
      expect(rollup?.tier2).toBeDefined();
      expect(rollup?.tier3).toBeDefined();
      // Only the 3 small header lines were parsed — zero bodies!
      expect(parseSpy).toHaveBeenCalledTimes(3);
      for (const [arg] of parseSpy.mock.calls) {
        expect(String(arg)).not.toContain('"tally"');
      }
      // Calling loadBody() now parses the body on demand.
      expect(rollup!.tier3!.loadBody()?.tally).toBeDefined();
      expect(parseSpy).toHaveBeenCalledTimes(4);
    } finally {
      parseSpy.mockRestore();
    }

    // Mutate today's file and spy on JSON.parse: Tier 3 misses on header manifestHash, so its body
    // is never parsed; Tier 1 & Tier 2 hit and load their bodies.
    await NodeFSP.appendFile(
      todayPath,
      jsonl([
        {
          t: "tokens",
          day: todayDay,
          id: threadHash("secret-today-lazy"),
          at: todayAt + 60,
          since: todayAt + 60,
          input: 456,
        },
      ]),
    );
    await NodeFSP.utimes(todayPath, NOW, NOW);
    // Replace Tier 3's body with invalid JSON (keeping valid header checksum): if header miss
    // tried to parse the body, JSON.parse would see the marker string.
    const [hdrLine] = raw.split("\n");
    const badBodyMarker = '{"corrupt_should_never_parse":true';
    await NodeFSP.writeFile(r3, `${hdrLine}\n${badBodyMarker}`);
    const parseSpy2 = vi.spyOn(JSON, "parse");
    try {
      const scan = await runScan({ queries: "rules" });
      for (const [arg] of parseSpy2.mock.calls) {
        expect(String(arg)).not.toContain("corrupt_should_never_parse");
      }
      deepStrictEqual(scan, await runScan({ cache: false, queries: "rules" }));
    } finally {
      parseSpy2.mockRestore();
    }
  });

  it("merges 3 sorted tiers via mergeSortedTiers identically to Accumulator", () => {
    const mkTier = (name: string, order: number, old: boolean) => {
      const sum = new Accumulator();
      for (const project of [name, "shared"]) {
        sum.usageSession(RECENT_DAY, "fake", "cli", project, "main").spoke = order;
        sum.usageTokens(RECENT_DAY, "fake", "cli", project, "main", "model").input = order;
        sum.usageTurn(RECENT_DAY, "fake", "cli", project, "main").thanked = order;
        sum.usageThread(RECENT_DAY, "fake", "cli", project, "thread").tokens = order;
        sum.addUsageSkill(RECENT_DAY, "fake", "cli", project, "main", "skill", order);
        sum.listedSkill(RECENT_DAY, project);
      }
      for (const hour of [2, 10]) sum.usageHour(RECENT_DAY, "fake", "main", hour).turns = order;
      sum.addUsageTool(RECENT_DAY, "fake", "main", "Read", order, 1);
      const thread = { harness: "fake", id: "thread" };
      sum.title({ ...thread, title: name });
      sum.agent({ ...thread, agent: "agent", type: name, parent: name });
      const table = new StringTable();
      const tally = openTally(encodeTally(sum.result(), table));
      return {
        tally,
        strings: table.strings,
        orders: { titles: [order], agents: [4 - order], openers: [order === 2 ? 9 : order] },
        old,
      };
    };
    const t1 = mkTier("t1", 1, true);
    const t2 = mkTier("t2", 3, false);
    const t3 = mkTier("t3", 2, false);
    const expected = new Accumulator();
    for (const t of [t1, t2, t3]) addTally(expected, t.tally, t.strings, t.old, t.orders);
    deepStrictEqual(mergeSortedTiers(new Accumulator(), [t1, t2, t3]), expected.result());
  });
});

describe("cold-scan double-retable fix and strided retableTally", () => {
  it("reuses the StringTable on cold checkpoint so subsequent saves avoid rebuilding it", async () => {
    const cache = await openCache(cacheDir, "cold-test", "code-v1");
    const kept = new Map<string, ReturnType<typeof cache.keep>>();
    const makeEntry = (i: number) => {
      const tally = foldFacts("cold-test", [
        { type: "session", day: "2026-12-20", via: "cli" },
        {
          type: "listed",
          day: "2026-12-20",
          via: "cli",
          item: `skill:s${i}`,
          bare: false,
          chars: 100,
        },
        {
          type: "usage-tokens",
          day: "2026-12-20",
          via: "cli",
          project: "~/work/p",
          thread: "main",
          model: "claude-sonnet-4-6",
          threadId: threadHash(`t-${i}`),
          at: 1_797_760_000 + i,
          since: 1_797_760_000,
          input: 100 + i,
          output: 50,
          reasoning: 0,
          cacheRead: 500,
          cacheWrite: 10,
          cacheWrite5m: 10,
          cacheWrite1h: 0,
          cacheRewrite: 0,
        },
      ]);
      const local = new StringTable();
      const encoded = openTally(encodeTally(tally, local));
      return cache.keep(
        {
          size: 100,
          mtimeMs: 1000,
          ctimeMs: 1000,
          hasTail: false,
          position: { offset: 100, guardLength: 0, guardHash: 0, state: { n: i } },
        },
        encoded,
        local.strings,
      );
    };

    for (let i = 0; i < 5; i += 1) kept.set(cache.key(`/f/${i}`), makeEntry(i));
    const rename = vi.mocked(NodeFSP.rename);
    const move = rename.getMockImplementation()!;
    rename.mockImplementationOnce(async (from, to) => {
      kept.set(cache.key("/f/5"), makeEntry(5));
      await move(from, to);
    });
    await cache.checkpoint(kept, new Map(), new Map());
    for (let i = 6; i < 10; i += 1) kept.set(cache.key(`/f/${i}`), makeEntry(i));
    await cache.save(kept, new Map(), new Map(), true);

    // Reopen and verify every single entry round-trips identically
    const reopened = await openCache(cacheDir, "cold-test", "code-v1");
    for (let i = 0; i < 10; i += 1) {
      const got = reopened.get(reopened.key(`/f/${i}`));
      expect(got?.tally).toEqual(kept.get(cache.key(`/f/${i}`))!.tally);
    }
  });

  it("retableTally with and without sharedRemap matches original decode exactly", () => {
    const tally = foldFacts("fake", [
      { type: "session", day: "2026-12-20", via: "cli", version: "2.0" },
      { type: "window", day: "2026-12-20", via: "cli", tokens: 200000 },
      { type: "listed", day: "2026-12-20", via: "cli", item: "skill:a", bare: false, chars: 400 },
      { type: "used", day: "2026-12-20", via: "cli", item: "skill:a", by: "model" },
      { type: "usage-session", day: "2026-12-20", via: "cli", project: "~/p", thread: "main" },
      {
        type: "usage-tokens",
        day: "2026-12-20",
        via: "cli",
        project: "~/p",
        thread: "main",
        model: "m1",
        threadId: "th1",
        agent: "ag1",
        at: 1_797_760_000,
        since: -1,
        input: 100,
        output: 20,
        reasoning: 5,
        cacheRead: 300,
        cacheWrite: 40,
        cacheWrite5m: 40,
        cacheWrite1h: 0,
        cacheRewrite: 0,
      },
      {
        type: "usage-tool",
        day: "2026-12-20",
        thread: "main",
        tool: "Read",
        threadId: "th1",
        calls: 3,
      },
      { type: "usage-title", threadId: "th1", title: "Hello" },
      { type: "usage-agent", threadId: "th1", agent: "ag1", agentType: "Explore", parent: "ag0" },
      {
        type: "usage-wake",
        day: "2026-12-20",
        via: "cli",
        project: "~/p",
        thread: "main",
        threadId: "th1",
        kind: "pull",
      },
    ]);
    const fromTable = new StringTable();
    const opened = openTally(encodeTally(tally, fromTable));

    const to1 = new StringTable();
    const out1 = retableTally(opened, fromTable.strings, to1);
    expect(decodeTally(openTally(out1), to1.strings)).toEqual(tally);

    const to2 = new StringTable();
    const sharedRemap = new Int32Array(fromTable.strings.length).fill(-1);
    const out2 = retableTally(opened, fromTable.strings, to2, sharedRemap);
    expect(out2).toEqual(out1);
    expect(to2.strings).toEqual(to1.strings);
  });
});

describe("Accumulator 1-slot cache and resolveProjects fast path", () => {
  it("sums repeated and alternating keys accurately in Accumulator", () => {
    const facts: Fact[] = [];
    for (let i = 0; i < 40; i += 1) {
      const model = i < 20 ? "m1" : i % 2 === 0 ? "m1" : "m2";
      const tool = i < 15 ? "Read" : i % 3 === 0 ? "Edit" : "Bash";
      const id = i < 10 ? "th1" : "th2";
      facts.push(
        {
          type: "usage-tokens",
          day: "2026-12-20",
          via: "cli",
          project: "~/p",
          thread: "main",
          model,
          threadId: id,
          at: 1_797_760_000 + i * 10,
          since: 1_797_760_000,
          input: 10,
          output: 2,
          reasoning: 0,
          cacheRead: 50,
          cacheWrite: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          cacheRewrite: 0,
          activeSeconds: 5,
        },
        {
          type: "usage-tool",
          day: "2026-12-20",
          thread: "main",
          tool,
          threadId: id,
          calls: 1,
          errors: i % 5 === 0 ? 1 : 0,
        },
        {
          type: "usage-hour",
          day: "2026-12-20",
          thread: "main",
          hour: i < 20 ? 10 : 11,
          requests: 1,
          turns: 0,
        },
        {
          type: "usage-turn",
          day: "2026-12-20",
          via: "cli",
          project: "~/p",
          thread: "main",
          turns: 1,
          interrupted: 0,
          timed: 1,
          durationMs: 100,
          toolCalls: 1,
          withSubagents: 0,
        },
      );
    }
    const tally = foldFacts("fake", facts);
    expect(tally.usage!.tokens.reduce((s, c) => s + c.input, 0)).toBe(400);
    expect(tally.usage!.tools!.reduce((s, c) => s + c.calls, 0)).toBe(40);
    expect(tally.threadTools!.reduce((s, c) => s + c.errors, 0)).toBe(8);
    expect(tally.usage!.hours!.reduce((s, c) => s + c.requests, 0)).toBe(40);
    expect(tally.usage!.turns!.reduce((s, c) => s + c.turns, 0)).toBe(40);
    expect(tally.threadTokens!.reduce((s, c) => s + c.requests, 0)).toBe(40);
    const acc = new Accumulator();
    acc.tally(tally);
    expect(acc.result()).toEqual(tally);
  });

  it("resolveProjects fast-paths unchanged scans while enforcing onlyCountedTitles", () => {
    const base: Scan = {
      schema: 1,
      tool: "t",
      machine: "m",
      scannedAt: NOW.toISOString(),
      window: ["2026-12-20", "2026-12-26"],
      coverage: [],
      items: [],
      sessions: [],
      cells: [],
      usage: {
        sessions: [
          {
            day: "2026-12-24",
            harness: "fake",
            via: "cli",
            project: "owner/repo",
            thread: "main",
            sessions: 1,
            compacted: 0,
            compactions: 0,
            manualCompactions: 0,
          },
        ],
        tokens: [],
        threads: [
          {
            day: "2026-12-24",
            harness: "fake",
            via: "cli",
            project: "owner/repo",
            id: "t1",
            requests: 1,
            tokens: 100,
          },
        ],
        titles: [
          { harness: "fake", id: "t1", title: "Counted" },
          { harness: "fake", id: "t2", title: "Uncounted" },
        ],
      },
    };
    // Unchanged projects but has uncounted title -> drops uncounted title
    const filtered = resolveProjects(base, [], { home, env: {} });
    expect(filtered.usage?.titles).toEqual([{ harness: "fake", id: "t1", title: "Counted" }]);

    // Running again with all titles counted returns exact scan reference!
    const same = resolveProjects(filtered, [], { home, env: {} });
    expect(same).toBe(filtered);

    // Titles-only usage drops `usage` completely
    const titlesOnly: Scan = {
      ...base,
      usage: {
        sessions: [],
        tokens: [],
        titles: [{ harness: "fake", id: "orphan", title: "Orphan" }],
      },
    };
    const dropped = resolveProjects(titlesOnly, [], { home, env: {} });
    expect(dropped.usage).toBeUndefined();
  });
});
