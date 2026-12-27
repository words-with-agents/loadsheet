import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { parseScan, type Scan, type Usage } from "@loadsheet/schema";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { defineHarness, type Fact, type Harness } from "../src/index.ts";
import { Accumulator } from "../src/sum.ts";
import { MIN_POOLED_BYTES, resolveProjects, scanMachine, workersFor } from "../src/node/index.ts";

const NOW = new Date("2026-11-24T15:00:00.000Z");

/** Reference `resolveProjects` that always folds changed project arrays through `Accumulator`. */
const referenceResolveProjects = (scan: Scan, resolve: (key: string) => string): Scan => {
  if (!scan.usage) return scan;
  const { sessions, tokens, turns, skills, threads, activity, titles, ...rest } = scan.usage;
  const counters = new Accumulator(undefined, undefined, undefined, "none");
  counters.usage({
    sessions: sessions.map((cell) => ({ ...cell, project: resolve(cell.project) })),
    tokens: tokens.map((cell) => ({ ...cell, project: resolve(cell.project) })),
    ...(turns ? { turns: turns.map((cell) => ({ ...cell, project: resolve(cell.project) })) } : {}),
    ...(skills
      ? { skills: skills.map((cell) => ({ ...cell, project: resolve(cell.project) })) }
      : {}),
    ...(threads
      ? { threads: threads.map((cell) => ({ ...cell, project: resolve(cell.project) })) }
      : {}),
    ...(activity
      ? { activity: activity.map((cell) => ({ ...cell, project: resolve(cell.project) })) }
      : {}),
    ...(titles ? { titles } : {}),
  });
  const merged = counters.usageResult({ onlyCountedTitles: true });
  const usage: Usage = {
    sessions: merged?.sessions ?? [],
    tokens: merged?.tokens ?? [],
    ...(merged?.turns ? { turns: merged.turns } : {}),
    ...(merged?.skills ? { skills: merged.skills } : {}),
    ...(merged?.threads ? { threads: merged.threads } : {}),
    ...(merged?.activity ? { activity: merged.activity } : {}),
    ...rest,
    ...(merged?.titles ? { titles: merged.titles } : {}),
  };
  return { ...scan, usage };
};

const makeRichScan = (projects: readonly string[]): Scan => {
  const sessions = projects.map((project, index) => ({
    day: "2026-11-23",
    harness: "fake",
    via: "cli",
    project,
    thread: "main" as const,
    sessions: index + 1,
    compacted: index % 2,
    compactions: index,
    manualCompactions: 0,
  }));
  const tokens = projects.map((project, index) => ({
    day: "2026-11-23",
    harness: "fake",
    via: "cli",
    project,
    thread: "main" as const,
    model: index % 2 === 0 ? "model-a" : "model-b",
    requests: index + 2,
    input: 100 * (index + 1),
    output: 20 * (index + 1),
    reasoning: 0,
    cacheRead: 500 * (index + 1),
    cacheWrite: 10,
    cacheWrite5m: 10,
    cacheWrite1h: 0,
    cacheRewrite: 0,
  }));
  const turns = projects.map((project, index) => ({
    day: "2026-11-23",
    harness: "fake",
    via: "cli",
    project,
    thread: "main" as const,
    turns: index + 1,
    interrupted: 0,
    timed: index + 1,
    durationMs: 1000 * (index + 1),
    toolCalls: index + 3,
    withSubagents: 0,
    spoke: 1,
  }));
  const skills = projects.map((project, index) => ({
    day: "2026-11-23",
    harness: "fake",
    via: "cli",
    project,
    thread: "main" as const,
    item: `skill:s${index % 2}`,
    calls: index + 1,
  }));
  const threads = projects.map((project, index) => ({
    day: "2026-11-23",
    harness: "fake",
    via: "cli",
    project,
    id: `t${String(index).padStart(3, "0")}`,
    requests: index + 1,
    tokens: 1000 * (index + 1),
  }));
  const baseTs = Math.floor(NOW.getTime() / 1000) - 3600;
  const activity = projects.map((project, index) => ({
    harness: "fake",
    id: `t${String(index).padStart(3, "0")}`,
    via: "cli",
    project,
    model: "model-a",
    runs: [baseTs + index * 20, baseTs + index * 20 + 10, 2],
  }));
  const titles = [
    ...projects.map((_, index) => ({
      harness: "fake",
      id: `t${String(index).padStart(3, "0")}`,
      title: `Thread ${index}`,
    })),
    { harness: "fake", id: "uncounted", title: "Should be dropped" },
  ];
  // Normalize initial order via Accumulator, matching buildScan output.
  const acc = new Accumulator(undefined, undefined, undefined, "none");
  acc.usage({ sessions, tokens, turns, skills, threads, activity, titles });
  return {
    schema: 1,
    tool: "loadsheet@0.0.0-test",
    machine: "test-machine",
    scannedAt: NOW.toISOString(),
    window: ["2026-11-18", "2026-11-24"],
    coverage: [],
    items: [],
    sessions: [],
    cells: [],
    usage: { ...acc.usageResult()!, titles },
  };
};

describe("workersFor file-count scaling", () => {
  const MB = 1024 * 1024;

  it("keeps small file-count scans single-threaded while engaging workers for thousands of small files", () => {
    expect(workersFor(1, 2_000, 15)).toBe(0);
    expect(workersFor(5, 10_000, 15)).toBe(0);
    expect(workersFor(50, 100_000, 15)).toBe(0);
    expect(workersFor(500, 700_000, 15)).toBe(0);
    expect(workersFor(2_000, 3 * MB, 15)).toBe(0);
    expect(workersFor(2_048, 3 * MB, 15)).toBe(2);
    expect(workersFor(5_000, 7 * MB, 15)).toBe(3);
    expect(workersFor(10_000, 14 * MB, 15)).toBe(4);
    expect(workersFor(10_000, 14 * MB, 2)).toBe(2);
    expect(workersFor(10_000, 14 * MB, 0)).toBe(0);
    expect(workersFor(0, MIN_POOLED_BYTES * 2, 15)).toBe(0);
  });
});

describe("resolveProjects injective fast path and colliding fallback", () => {
  const place = { home: "/home/tester", env: {} };

  it("matches Accumulator for no-op, order-preserving injective, and order-reversing injective maps", () => {
    const projects = ["~/work/proj-a", "~/work/proj-b", "~/work/proj-c", "~/work/proj-d"];
    const base = makeRichScan(projects);
    const snapshot = structuredClone(base);

    // No-op mapping: drops uncounted title, keeps exact cell order
    const noop = resolveProjects(base, [], place, (key) => key);
    expect(noop).toStrictEqual(referenceResolveProjects(base, (key) => key));
    expect(resolveProjects(noop, [], place, (key) => key)).toBe(noop);

    // Order-preserving injective mapping: ~/work/proj-a -> acme/proj-a
    const preserve = (key: string) => key.replace("~/work/", "acme/");
    const preserved = resolveProjects(base, [], place, preserve);
    expect(preserved).toStrictEqual(referenceResolveProjects(base, preserve));
    expect(parseScan(preserved)).toEqual(preserved);

    // Order-reversing injective mapping: forces re-sort across all 6 arrays
    const reverseMap = new Map([
      ["~/work/proj-a", "z-org/proj-4"],
      ["~/work/proj-b", "m-org/proj-3"],
      ["~/work/proj-c", "d-org/proj-2"],
      ["~/work/proj-d", "a-org/proj-1"],
    ]);
    const reverse = (key: string) => reverseMap.get(key) ?? key;
    const reversed = resolveProjects(base, [], place, reverse);
    expect(reversed).toStrictEqual(referenceResolveProjects(base, reverse));
    expect(reversed.usage!.sessions.map((cell) => cell.project)).toEqual([
      "a-org/proj-1",
      "d-org/proj-2",
      "m-org/proj-3",
      "z-org/proj-4",
    ]);
    expect(parseScan(reversed)).toEqual(reversed);

    // Input scan was never mutated
    expect(base).toStrictEqual(snapshot);
  });

  it("falls back to Accumulator when two distinct projects collide onto one repository", () => {
    const base = makeRichScan(["~/work/app", "~/wt/app-feat", "~/work/other"]);
    // Give both worktrees the same activity thread id so joining runs is also verified
    const baseTs = Math.floor(NOW.getTime() / 1000) - 3600;
    const withSharedActivity: Scan = {
      ...base,
      usage: {
        ...base.usage!,
        activity: [
          {
            harness: "fake",
            id: "shared-thread",
            via: "cli",
            project: "~/work/app",
            model: "model-a",
            runs: [baseTs, baseTs + 10, 2],
          },
          {
            harness: "fake",
            id: "shared-thread",
            via: "cli",
            project: "~/wt/app-feat",
            model: "model-a",
            runs: [baseTs + 15, baseTs + 30, 3],
          },
        ],
      },
    };
    const collide = (key: string) =>
      key === "~/work/app" || key === "~/wt/app-feat" ? "acme/app" : "acme/other";

    const resolved = resolveProjects(withSharedActivity, [], place, collide);
    expect(resolved).toStrictEqual(referenceResolveProjects(withSharedActivity, collide));
    expect(resolved.usage!.sessions.find((c) => c.project === "acme/app")?.sessions).toBe(3);
    expect(resolved.usage!.activity).toEqual([
      {
        harness: "fake",
        id: "shared-thread",
        via: "cli",
        project: "acme/app",
        model: "model-a",
        runs: [baseTs, baseTs + 30, 5],
      },
    ]);
    expect(parseScan(resolved)).toEqual(resolved);
  });

  it("handles partial collisions and pre-existing duplicate cell keys safely", () => {
    const base = makeRichScan(["~/work/app", "~/wt/app-feat"]);
    // Only sessions has both worktrees (collides); threads only has one (injective).
    const partial: Scan = {
      ...base,
      usage: {
        ...base.usage!,
        threads: base.usage!.threads!.slice(0, 1),
      },
    };
    const collide = (key: string) =>
      key === "~/work/app" || key === "~/wt/app-feat" ? "acme/app" : key;
    expect(resolveProjects(partial, [], place, collide)).toStrictEqual(
      referenceResolveProjects(partial, collide),
    );

    // Pre-existing duplicate cell in a hand-crafted scan under an injective mapping still merges.
    const dup: Scan = {
      ...base,
      usage: {
        sessions: [base.usage!.sessions[0]!, { ...base.usage!.sessions[0]! }],
        tokens: [],
      },
    };
    const injective = (key: string) => key.replace("~/work/", "acme/");
    const merged = resolveProjects(dup, [], place, injective);
    expect(merged.usage!.sessions).toHaveLength(1);
    expect(merged.usage!.sessions[0]!.sessions).toBe(base.usage!.sessions[0]!.sessions * 2);
  });
});

describe("overlapped cacheCode in scanMachine", () => {
  let tmp: string;
  let home: string;

  const mini: Harness<{ day?: string }> = defineHarness({
    id: "mini",
    signals: {
      listing: "none",
      modelUse: "none",
      userUse: "none",
      instructions: "none",
      mcp: "none",
      tokens: "none",
      usage: "none",
      cacheTtl: "none",
      turns: "none",
      hours: "none",
      tools: "none",
      limits: "none",
    },
    inventory: async () => [],
    machine: {
      home: (place) => `${place.home}/.mini`,
      sources: (place) => [`${place.home}/.mini/AGENTS.md`],
      roots: (place) => [`${place.home}/.mini/sessions`],
      async inventory(files) {
        const text = await files.text("~/.mini/AGENTS.md");
        if (!text) return [];
        return [
          {
            id: "instructions:AGENTS.md",
            ref: { kind: "instructions", name: "AGENTS.md" },
            harnesses: ["mini"],
            scope: "user",
            managedBy: "hand",
            path: "~/.mini/AGENTS.md",
            digest: "d",
            chars: { listed: text.length, body: 0 },
            modelInvocable: true,
          },
        ];
      },
      transcripts: {
        markers: ['"day":'],
        initial: () => ({}),
        parse(line, state): Fact[] {
          const parsed = JSON.parse(line) as { day?: string };
          if (!parsed.day) return [];
          state.day = parsed.day;
          return [{ type: "session", day: parsed.day, via: "cli" }];
        },
      },
    },
  });

  beforeEach(async () => {
    tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-codekey-"));
    home = NodePath.join(tmp, "home");
    await NodeFSP.mkdir(`${home}/.mini/sessions`, { recursive: true });
    await NodeFSP.writeFile(`${home}/.mini/AGENTS.md`, "Be concise.\n");
    const file = `${home}/.mini/sessions/s1.jsonl`;
    await NodeFSP.writeFile(file, '{"day":"2026-11-23"}\n');
    const recent = new Date("2026-11-23T08:00:00.000Z");
    await NodeFSP.utimes(file, recent, recent);
  });

  afterEach(async () => {
    await NodeFSP.rm(tmp, { recursive: true, force: true });
  });

  it("matches across cacheDir: false, custom cacheDir, and default cacheDir", async () => {
    const xdgCache = NodePath.join(tmp, "xdg-cache");
    const customCache = NodePath.join(tmp, "custom-cache");
    const common = {
      harnesses: [mini as Harness],
      days: 7,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: { home, env: { XDG_CACHE_HOME: xdgCache } },
    } as const;

    const cold = await scanMachine({ ...common, cacheDir: false });
    const customCold = await scanMachine({ ...common, cacheDir: customCache });
    const customWarm = await scanMachine({ ...common, cacheDir: customCache });
    const defaultCold = await scanMachine(common);
    const defaultWarm = await scanMachine(common);

    expect(customCold).toStrictEqual(cold);
    expect(customWarm).toStrictEqual(cold);
    expect(defaultCold).toStrictEqual(cold);
    expect(defaultWarm).toStrictEqual(cold);
    expect(await NodeFSP.readdir(customCache)).toContain("mini.cache");
    expect(await NodeFSP.readdir(NodePath.join(xdgCache, "loadsheet"))).toContain("mini.cache");
  });
});
