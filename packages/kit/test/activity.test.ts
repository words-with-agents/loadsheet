import { joinRuns, type Scan } from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import { foldFacts, type Fact } from "../src/index.ts";
import { Accumulator } from "../src/sum.ts";
import { joinSpend } from "../src/sum-spend.ts";
import { recentActivity } from "../src/node/index.ts";

const T = Date.parse("2026-11-22T10:00:00Z") / 1000;

describe("joinRuns", () => {
  it("joins runs at most 300 seconds apart, in any order, and sums their requests", () => {
    expect(joinRuns([T + 600, T + 650, 1], [T, T + 10, 2], [T + 311, T + 400, 3])).toEqual([
      T,
      T + 10,
      2,
      T + 311,
      T + 650,
      4,
    ]);
    expect(joinRuns([T, T + 100, 1], [T + 20, T + 50, 1])).toEqual([T, T + 100, 2]);
    expect(joinRuns()).toEqual([]);
  });
});

describe("activity facts", () => {
  const tokens = (at: number, agent?: string): Fact => ({
    type: "usage-tokens",
    day: "2026-11-22",
    via: "cli",
    project: "acme/app",
    thread: agent ? "subagent" : "main",
    model: "claude-opus-5-5",
    input: 1,
    output: 1,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheRewrite: 0,
    threadId: "a",
    ...(agent ? { agent } : {}),
    at,
  });

  it("makes runs of a thread's requests by lane, and a subagent's type", () => {
    const usage = foldFacts("claude-code", [
      tokens(T),
      tokens(T + 200),
      tokens(T + 1000),
      tokens(T + 50, "x"),
      { type: "usage-agent", threadId: "a", agent: "x", agentType: "Explore" },
    ]).usage!;
    expect(usage.activity).toEqual([
      {
        harness: "claude-code",
        id: "a",
        via: "cli",
        project: "acme/app",
        model: "claude-opus-5-5",
        runs: [T, T + 200, 2, T + 1000, T + 1000, 1],
      },
      {
        harness: "claude-code",
        id: "a",
        via: "cli",
        agent: "x",
        project: "acme/app",
        model: "claude-opus-5-5",
        runs: [T + 50, T + 50, 1],
      },
    ]);
    expect(usage.agents).toEqual([
      { harness: "claude-code", id: "a", agent: "x", type: "Explore" },
    ]);
  });

  it("keeps a subagent's opener beside its type, each as it was last read", () => {
    const usage = foldFacts("claude-code", [
      tokens(T),
      { type: "usage-agent", threadId: "a", agent: "x", agentType: "Explore" },
      // What opened `y` and what `y` is come from two lines; an opener alone is kept too.
      { type: "usage-agent", threadId: "a", agent: "y", parent: "x" },
      { type: "usage-agent", threadId: "a", agent: "y", agentType: "Plan" },
      { type: "usage-agent", threadId: "a", agent: "z", parent: "y" },
    ]).usage!;
    expect(usage.agents).toEqual([
      { harness: "claude-code", id: "a", agent: "x", type: "Explore" },
      { harness: "claude-code", id: "a", agent: "y", type: "Plan" },
    ]);
    expect(usage.agentTree).toEqual([
      { harness: "claude-code", id: "a", agent: "y", parent: "x" },
      { harness: "claude-code", id: "a", agent: "z", parent: "y" },
    ]);
  });
});

describe("recentActivity", () => {
  it("keeps the runs that end in the last 3 days, and the types of the lanes left", () => {
    const now = new Date((T + 3 * 86_400 + 100) * 1000);
    const scan = {
      usage: {
        sessions: [],
        tokens: [],
        activity: [
          {
            harness: "codex",
            id: "a",
            via: "cli",
            project: "p",
            model: "m",
            runs: [T, T + 50, 1, T + 200, T + 400, 2],
          },
          {
            harness: "codex",
            id: "a",
            via: "cli",
            agent: "x",
            project: "p",
            model: "m",
            runs: [T, T + 10, 1],
          },
        ],
        agents: [{ harness: "codex", id: "a", agent: "x", type: "explorer" }],
      },
    } as unknown as Scan;
    expect(recentActivity(scan, now).usage).toEqual({
      sessions: [],
      tokens: [],
      activity: [
        {
          harness: "codex",
          id: "a",
          via: "cli",
          project: "p",
          model: "m",
          runs: [T + 200, T + 400, 2],
        },
      ],
    });
  });
});

describe("recentActivity's subagents", () => {
  it("keeps the subagents that opened a lane left, up to the thread", () => {
    const now = new Date((T + 3 * 86_400 + 100) * 1000);
    const lane = (agent: string, last: number) => ({
      harness: "codex",
      id: "a",
      via: "cli",
      agent,
      project: "p",
      model: "m",
      runs: [last - 10, last, 1],
    });
    const agents = [
      { harness: "codex", id: "a", agent: "x", type: "explorer" },
      { harness: "codex", id: "a", agent: "z", type: "worker" },
      { harness: "codex", id: "a", agent: "w", type: "worker" },
    ];
    const agentTree = [
      { harness: "codex", id: "a", agent: "y", parent: "x" },
      { harness: "codex", id: "a", agent: "z", parent: "y" },
      // Opened nothing that still runs, and ran too long ago itself.
      { harness: "codex", id: "a", agent: "w", parent: "x" },
    ];
    const scan = {
      usage: {
        sessions: [],
        tokens: [],
        // Only `z` made a request in the last 3 days; `x` and `y` opened it before them.
        activity: [lane("x", T), lane("y", T + 20), lane("z", T + 400), lane("w", T + 30)],
        agents,
        agentTree,
      },
    } as unknown as Scan;
    expect(recentActivity(scan, now).usage).toEqual({
      sessions: [],
      tokens: [],
      activity: [lane("z", T + 400)],
      agents: agents.slice(0, 2),
      agentTree: [...agentTree.slice(0, 2), { harness: "codex", id: "a", agent: "x" }],
    });
  });
});

describe("joinSpend", () => {
  const midnight = Date.parse("2026-11-23T00:00:00Z") / 1000;
  it("keeps UTC boundaries, distinct projects and stable order across repeated sums", () => {
    const sum = new Accumulator(false, ["2026-11-23", "2026-11-23"]);
    const key = { harness: "h", id: "id", via: "cli", model: "m" };
    const run = (at: number) => [at, at, 1, 2, 3, 0];
    const expected = ["a", "b"].map((project) => ({
      ...key,
      project,
      runs: [midnight, midnight + 1, 2, 4, 6, 0],
    }));
    for (const project of ["b", "a"]) {
      const runs = [midnight + 86_400, midnight + 1, midnight - 1, midnight].flatMap(run);
      sum.tally({ sessions: [], cells: [], versions: [], spend: [{ ...key, project, runs }] });
    }
    const first = sum.result().spend!;
    expect(first).toEqual(expected);
    first[0]!.runs[0] = 0;
    expect(sum.result().spend).toEqual(expected);
    const single = run(midnight);
    expect(joinSpend(single)).toEqual(single);
    expect(joinSpend(single)).not.toBe(single);
  });

  it("joins one turn's runs at most 300 seconds apart, never across a prompt or midnight", () => {
    expect(
      joinSpend(
        [T, T + 10, 1, 100, 80, T - 5],
        [T + 200, T + 210, 1, 50, 40, T - 5],
        // Same gap, a new prompt: a new run.
        [T + 400, T + 400, 1, 10, 8, T + 390],
        [midnight - 60, midnight - 60, 1, 7, 5, T + 390],
        // Two minutes later, the next UTC day: a new run.
        [midnight + 60, midnight + 60, 1, 3, 2, T + 390],
      ),
    ).toEqual(
      [
        [T, T + 210, 2, 150, 120, T - 5],
        [T + 400, T + 400, 1, 10, 8, T + 390],
        [midnight - 60, midnight - 60, 1, 7, 5, T + 390],
        [midnight + 60, midnight + 60, 1, 3, 2, T + 390],
      ].flat(),
    );
  });

  it("matches sorted and unsorted inputs across gap boundaries, midnight, and last-order ties", () => {
    const gapExact = [T, T + 10, 1, 10, 8, T - 5, T + 310, T + 320, 1, 20, 16, T - 5];
    expect(joinSpend(gapExact)).toEqual([T, T + 320, 2, 30, 24, T - 5]);

    const gapOver = [T, T + 10, 1, 10, 8, T - 5, T + 311, T + 320, 1, 20, 16, T - 5];
    expect(joinSpend(gapOver)).toEqual(gapOver);

    // Out-of-order `since`, out-of-order `first`, and same `since`/`first` with out-of-order `last`.
    const unsorted = [
      [T + 500, T + 510, 1, 4, 3, T + 400],
      [T + 100, T + 200, 1, 10, 8, T],
      [T + 100, T + 120, 1, 5, 4, T],
      [midnight + 10, midnight + 20, 1, 7, 6, T + 400],
      [midnight - 10, midnight - 5, 1, 9, 8, T + 400],
    ];
    expect(joinSpend(...unsorted)).toEqual(
      [
        [T + 100, T + 200, 2, 15, 12, T],
        [T + 500, T + 510, 1, 4, 3, T + 400],
        [midnight - 10, midnight - 5, 1, 9, 8, T + 400],
        [midnight + 10, midnight + 20, 1, 7, 6, T + 400],
      ].flat(),
    );

    // Empty and partial lists mixed with sorted lists.
    expect(joinSpend([], [1, 2, 3], [T, T + 5, 1, 2, 3, T], [])).toEqual([T, T + 5, 1, 2, 3, T]);
    expect(joinSpend()).toEqual([]);

    // Large sorted stream merges cleanly in one pass.
    const runs: number[] = [];
    for (let i = 0; i < 10_000; i++) {
      const turn = Math.floor(i / 4);
      const since = midnight + turn * 1000;
      const first = since + (i % 4) * 50;
      runs.push(first, first + 10, 1, 10, 5, since);
    }
    const merged = joinSpend(runs);
    expect(merged).toHaveLength(2500 * 6);
    expect(merged.slice(0, 6)).toEqual([midnight, midnight + 160, 4, 40, 20, midnight]);
  });
});
