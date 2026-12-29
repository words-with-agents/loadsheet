import { Accumulator } from "../src/sum.ts";
import { parseScan, type Scan } from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import {
  activeGap,
  buildScan,
  coverageOf,
  foldFacts,
  mergeScans,
  relabelTally,
  requestHours,
  sumTallies,
  type Fact,
  type HarnessScan,
  type Tally,
  type UsageTokensFact,
} from "../src/index.ts";

const signals = {
  listing: "exact",
  modelUse: "exact",
  userUse: "exact",
  instructions: "exact",
  mcp: "inferred",
  tokens: "exact",
  usage: "exact",
  cacheTtl: "none",
  turns: "none",
  hours: "none",
  tools: "none",
  limits: "none",
} as const;

// Two sessions on the 20th through cli, one on the 21st through an app.
const facts: Fact[] = [
  { type: "session", day: "2026-11-20", via: "cli", version: "1.0.0" },
  { type: "tokens", day: "2026-11-20", via: "cli", tokens: 1000 },
  { type: "listed", day: "2026-11-20", via: "cli", item: "skill:a", chars: 40, bare: false },
  { type: "listed", day: "2026-11-20", via: "cli", item: "mcp:m", chars: 7, bare: false },
  { type: "used", day: "2026-11-20", via: "cli", item: "skill:a", by: "model" },
  { type: "used", day: "2026-11-20", via: "cli", item: "skill:a", by: "model" },
  { type: "used", day: "2026-11-20", via: "cli", item: "skill:a", by: "user" },

  { type: "session", day: "2026-11-20", via: "cli", version: "1.0.1" },
  { type: "listed", day: "2026-11-20", via: "cli", item: "skill:a", chars: 12, bare: true },

  { type: "session", day: "2026-11-21", via: "app" },
  { type: "tokens", day: "2026-11-21", via: "app", tokens: 250 },
  { type: "listed", day: "2026-11-21", via: "app", item: "skill:a", chars: 40, bare: false },
  { type: "used", day: "2026-11-21", via: "app", item: "mcp:m", by: "model" },
];

const web = { via: "cli", project: "acme/web" } as const;
const tokens = (day: string, thread: "main" | "subagent", n: number): UsageTokensFact => ({
  type: "usage-tokens",
  day,
  ...web,
  thread,
  model: "model-a",
  input: n,
  output: 10 * n,
  reasoning: 2 * n,
  cacheRead: 100 * n,
  cacheWrite: 30 * n,
  cacheWrite5m: 20 * n,
  cacheWrite1h: 10 * n,
  cacheRewrite: 5 * n,
});

// One session on the 20th in acme/web with a subagent; its main thread compacts twice, once by
// hand, and keeps making requests past midnight. A session in ~/notes on the 21st.
const usage: Fact[] = [
  { type: "usage-session", day: "2026-11-20", ...web, thread: "main" },
  tokens("2026-11-20", "main", 1),
  { type: "usage-session", day: "2026-11-20", ...web, thread: "subagent" },
  tokens("2026-11-20", "subagent", 2),
  { type: "compaction", day: "2026-11-20", ...web, thread: "main", manual: false, first: true },
  tokens("2026-11-20", "main", 3),
  { type: "compaction", day: "2026-11-20", ...web, thread: "main", manual: true, first: false },
  tokens("2026-11-21", "main", 4),
  { type: "usage-session", day: "2026-11-21", via: "app", project: "~/notes", thread: "main" },
  { ...tokens("2026-11-21", "main", 1), via: "app", project: "~/notes", model: "model-b" },
];

// The 20th's main thread: a turn of 4 s with two tool calls and a subagent, stopped by the user,
// that runs past midnight into the 21st's hour 0; a second turn starts on the 21st. The 5-hour
// limit read three times out of order, reached once, and a limit with no window reached twice.
const activity: Fact[] = [
  { type: "usage-turn", day: "2026-11-20", ...web, thread: "main", turns: 1 },
  { type: "usage-hour", day: "2026-11-20", hour: 23, thread: "main", turns: 1, requests: 2 },
  { type: "usage-tool", day: "2026-11-20", thread: "main", tool: "Bash" },
  { type: "usage-turn", day: "2026-11-20", ...web, thread: "main", toolCalls: 1 },
  { type: "usage-tool", day: "2026-11-20", thread: "main", tool: "Agent" },
  { type: "usage-turn", day: "2026-11-20", ...web, thread: "main", toolCalls: 1, withSubagents: 1 },
  {
    type: "usage-limit",
    day: "2026-11-20",
    windowMinutes: 300,
    usedPercent: 40,
    at: 100,
    resetsAt: 500,
  },
  {
    type: "usage-limit",
    day: "2026-11-20",
    windowMinutes: 300,
    usedPercent: 90,
    at: 300,
    resetsAt: 600,
    reached: 1,
  },
  {
    type: "usage-limit",
    day: "2026-11-20",
    windowMinutes: 300,
    usedPercent: 10,
    at: 200,
    resetsAt: 550,
  },
  { type: "usage-limit", day: "2026-11-20", windowMinutes: 0, reached: 1 },
  { type: "usage-hour", day: "2026-11-21", hour: 0, thread: "main", requests: 1 },
  { type: "usage-tool", day: "2026-11-21", thread: "subagent", tool: "mcp:linear", calls: 3 },
  {
    type: "usage-turn",
    day: "2026-11-20",
    ...web,
    thread: "main",
    interrupted: 1,
    timed: 1,
    durationMs: 4000,
  },
  { type: "usage-limit", day: "2026-11-20", windowMinutes: 0, reached: 1 },
  { type: "usage-turn", day: "2026-11-21", ...web, thread: "main", turns: 1 },
  { type: "usage-skill", day: "2026-11-20", ...web, thread: "main", item: "skill:alpha" },
  { type: "usage-skill", day: "2026-11-20", ...web, thread: "subagent", item: "skill:alpha" },
  { type: "usage-skill", day: "2026-11-20", ...web, thread: "main", item: "skill:alpha", calls: 2 },
  {
    type: "usage-skill",
    day: "2026-11-21",
    via: "app",
    project: "~/notes",
    thread: "main",
    item: "skill:beta",
  },
];

const all = [...facts, ...usage, ...activity];

describe("foldFacts", () => {
  it("sums Facts into SessionCells and Cells that match a hand count", () => {
    const tally = foldFacts("h", facts);
    expect(tally.sessions).toEqual([
      { day: "2026-11-20", harness: "h", via: "cli", sessions: 2, fixedTokens: 1000, measured: 1 },
      { day: "2026-11-21", harness: "h", via: "app", sessions: 1, fixedTokens: 250, measured: 1 },
    ]);
    expect(tally.cells).toEqual([
      {
        day: "2026-11-20",
        harness: "h",
        via: "cli",
        item: "mcp:m",
        sessions: 1,
        bare: 0,
        chars: 7,
        byModel: 0,
        byUser: 0,
      },
      {
        day: "2026-11-20",
        harness: "h",
        via: "cli",
        item: "skill:a",
        sessions: 2,
        bare: 1,
        chars: 52,
        byModel: 2,
        byUser: 1,
      },
      {
        day: "2026-11-21",
        harness: "h",
        via: "app",
        item: "mcp:m",
        sessions: 0,
        bare: 0,
        chars: 0,
        byModel: 1,
        byUser: 0,
      },
      {
        day: "2026-11-21",
        harness: "h",
        via: "app",
        item: "skill:a",
        sessions: 1,
        bare: 0,
        chars: 40,
        byModel: 0,
        byUser: 0,
      },
    ]);
    expect(tally.versions).toEqual([
      { harness: "h", day: "2026-11-20", version: "1.0.0" },
      { harness: "h", day: "2026-11-20", version: "1.0.1" },
    ]);
  });

  it("gives the coverage of the sessions: count, versions and first and last day", () => {
    const coverage = coverageOf(foldFacts("h", facts), {
      machine: "m",
      harness: "h",
      installed: true,
      signals,
    });
    expect(coverage).toEqual({
      machine: "m",
      harness: "h",
      installed: true,
      sessions: 3,
      versions: ["1.0.0", "1.0.1"],
      firstDay: "2026-11-20",
      lastDay: "2026-11-21",
      signals,
    });
  });

  it("sums usage Facts into usage cells that match a hand count", () => {
    const tally = foldFacts("h", usage);
    const cell = { harness: "h", ...web };
    expect(tally.usage!.sessions).toEqual([
      {
        day: "2026-11-20",
        ...cell,
        thread: "main",
        sessions: 1,
        compacted: 1,
        compactions: 2,
        manualCompactions: 1,
      },
      {
        day: "2026-11-20",
        ...cell,
        thread: "subagent",
        sessions: 1,
        compacted: 0,
        compactions: 0,
        manualCompactions: 0,
      },
      {
        day: "2026-11-21",
        harness: "h",
        via: "app",
        project: "~/notes",
        thread: "main",
        sessions: 1,
        compacted: 0,
        compactions: 0,
        manualCompactions: 0,
      },
    ]);
    const counts = (n: number, requests: number) => ({
      requests,
      input: n,
      output: 10 * n,
      reasoning: 2 * n,
      cacheRead: 100 * n,
      cacheWrite: 30 * n,
      cacheWrite5m: 20 * n,
      cacheWrite1h: 10 * n,
      cacheRewrite: 5 * n,
    });
    expect(tally.usage!.tokens).toEqual([
      { day: "2026-11-20", ...cell, thread: "main", model: "model-a", ...counts(4, 2) },
      { day: "2026-11-20", ...cell, thread: "subagent", model: "model-a", ...counts(2, 1) },
      {
        day: "2026-11-21",
        harness: "h",
        via: "app",
        project: "~/notes",
        thread: "main",
        model: "model-b",
        ...counts(1, 1),
      },
      { day: "2026-11-21", ...cell, thread: "main", model: "model-a", ...counts(4, 1) },
    ]);
    expect(foldFacts("h", facts).usage).toBeUndefined();
  });

  it("sums turns, hours, tool calls and skill invocations, and keeps the latest and highest limit reading", () => {
    const tally = foldFacts("h", activity);
    const cell = { harness: "h", ...web, thread: "main" } as const;
    const none = { turns: 0, interrupted: 0, timed: 0, durationMs: 0, toolCalls: 0 };
    expect(tally.usage!.turns).toEqual([
      {
        day: "2026-11-20",
        ...cell,
        turns: 1,
        interrupted: 1,
        timed: 1,
        durationMs: 4000,
        toolCalls: 2,
        withSubagents: 1,
      },
      { day: "2026-11-21", ...cell, ...none, turns: 1, withSubagents: 0 },
    ]);
    expect(tally.usage!.hours).toEqual([
      { day: "2026-11-20", harness: "h", hour: 23, thread: "main", requests: 2, turns: 1 },
      { day: "2026-11-21", harness: "h", hour: 0, thread: "main", requests: 1, turns: 0 },
    ]);
    expect(tally.usage!.tools).toEqual([
      { day: "2026-11-20", harness: "h", thread: "main", tool: "Agent", calls: 1 },
      { day: "2026-11-20", harness: "h", thread: "main", tool: "Bash", calls: 1 },
      { day: "2026-11-21", harness: "h", thread: "subagent", tool: "mcp:linear", calls: 3 },
    ]);
    expect(tally.usage!.limits).toEqual([
      { day: "2026-11-20", harness: "h", windowMinutes: 0, reached: 2 },
      {
        day: "2026-11-20",
        harness: "h",
        windowMinutes: 300,
        usedPercent: 90,
        at: 300,
        resetsAt: 600,
        peakUsedPercent: 90,
        reached: 1,
      },
    ]);
    expect(tally.usage!.skills).toEqual([
      { day: "2026-11-20", ...cell, item: "skill:alpha", calls: 3 },
      { day: "2026-11-20", ...cell, thread: "subagent", item: "skill:alpha", calls: 1 },
      {
        day: "2026-11-21",
        harness: "h",
        via: "app",
        project: "~/notes",
        thread: "main",
        item: "skill:beta",
        calls: 1,
      },
    ]);
    // A Tally of only these Facts has no sessions or tokens, and still has usage.
    expect(tally.usage!.sessions).toEqual([]);
  });

  it("sums pull requests by state, merge time and commits written after they opened", () => {
    const pull = {
      type: "usage-pull",
      day: "2026-11-20",
      via: "t3-code",
      project: "acme/app",
      model: "m",
    } as const;
    const tally = foldFacts("h", [
      { ...pull, state: "merged", mergeSeconds: 600, commits: 2, commitsAfterOpen: 0 },
      { ...pull, state: "merged", mergeSeconds: 7200, commits: 4, commitsAfterOpen: 3 },
      { ...pull, state: "merged", mergeSeconds: 200_000 },
      { ...pull, state: "open", stale: true },
      { ...pull, state: "closed", commits: 1, commitsAfterOpen: 5 },
    ]);
    expect(tally.usage!.pulls).toEqual([
      {
        day: "2026-11-20",
        harness: "h",
        via: "t3-code",
        project: "acme/app",
        model: "m",
        pulls: 5,
        merged: 3,
        closed: 1,
        open: 1,
        stale: 1,
        mergeSeconds: 207_800,
        mergedIn1h: 1,
        mergedIn1d: 2,
        checked: 3,
        checkedMerged: 2,
        commits: 7,
        // Held to the pull request's commits.
        commitsAfterOpen: 4,
        oneShot: 1,
      },
    ]);
    const twice = sumTallies([tally, tally]);
    expect(twice.usage!.pulls![0]!.pulls).toBe(10);
    expect(twice.usage!.pulls![0]!.oneShot).toBe(2);
  });

  it("merges limit readings in any order to the same cell", () => {
    const limits = activity.filter((fact) => fact.type === "usage-limit");
    const tie = (resetsAt: number): Fact => ({
      type: "usage-limit",
      day: "2026-11-20",
      windowMinutes: 300,
      usedPercent: 90,
      at: 300,
      resetsAt,
    });
    const readings = [...limits, tie(590), tie(610)];
    const forward = foldFacts("h", readings);
    const backward = foldFacts("h", readings.toReversed());
    expect(backward).toEqual(forward);
    expect(forward.usage!.limits![1]).toMatchObject({ usedPercent: 90, resetsAt: 610 });
    const later = foldFacts("h", [
      ...readings,
      { type: "usage-limit", day: "2026-11-20", windowMinutes: 300, usedPercent: 5, at: 400 },
    ]);
    // A reading after the reset: the gauge drops and loses the old reset, the peak stays.
    expect(later.usage!.limits![1]).toEqual({
      day: "2026-11-20",
      harness: "h",
      windowMinutes: 300,
      usedPercent: 5,
      at: 400,
      peakUsedPercent: 90,
      reached: 1,
    });
  });

  it("sums active seconds into the token cell, and leaves cells without any as they were", () => {
    const tally = foldFacts("h", [
      { ...tokens("2026-11-20", "main", 1), activeSeconds: 0 },
      { ...tokens("2026-11-20", "main", 1), activeSeconds: 40 },
      { ...tokens("2026-11-20", "main", 1), activeSeconds: 120, requests: 2 },
      { ...tokens("2026-11-20", "subagent", 1), activeSeconds: 5 },
      { ...tokens("2026-11-21", "main", 1), via: "app" },
    ]);
    expect(
      tally.usage!.tokens.map(({ day, thread, activeSeconds }) => [day, thread, activeSeconds]),
    ).toEqual([
      ["2026-11-20", "main", 160],
      ["2026-11-20", "subagent", 5],
      ["2026-11-21", "main", undefined],
    ]);
    expect(sumTallies([tally, tally]).usage!.tokens[0]!.activeSeconds).toBe(320);
  });

  it("counts a gap of work only when it is at most 300 seconds", () => {
    expect(activeGap(undefined, 1_000)).toBe(0);
    expect(activeGap(0, 299_600)).toBe(300);
    expect(activeGap(0, 300_000)).toBe(300);
    expect(activeGap(0, 300_001)).toBe(0);
    expect(activeGap(5_000, 1_000)).toBe(0);
  });

  it("gives each hour a gap of work spans its own part, the request staying in its hour", () => {
    expect(requestHours(Date.parse("2026-11-10T11:00:30Z"), "main", 300)).toEqual([
      {
        type: "usage-hour",
        day: "2026-11-10",
        hour: 11,
        thread: "main",
        requests: 1,
        activeSeconds: 30,
      },
      { type: "usage-hour", day: "2026-11-10", hour: 10, thread: "main", activeSeconds: 270 },
    ]);
    expect(requestHours(Date.parse("2026-11-11T00:01:00Z"), "subagent", 120)).toEqual([
      {
        type: "usage-hour",
        day: "2026-11-11",
        hour: 0,
        thread: "subagent",
        requests: 1,
        activeSeconds: 60,
      },
      { type: "usage-hour", day: "2026-11-10", hour: 23, thread: "subagent", activeSeconds: 60 },
    ]);
    // a request on the hour worked only in the hour before it
    expect(requestHours(Date.parse("2026-11-10T11:00:00Z"), "main", 60)).toEqual([
      { type: "usage-hour", day: "2026-11-10", hour: 11, thread: "main", requests: 1 },
      { type: "usage-hour", day: "2026-11-10", hour: 10, thread: "main", activeSeconds: 60 },
    ]);
    expect(requestHours(Date.parse("2026-11-10T11:30:00Z"), "main")).toHaveLength(1);
  });

  it("sums unsplit tokens on their own, and leaves cells without any as they were", () => {
    const zero = { ...tokens("2026-11-20", "main", 0), requests: 0 };
    const tally = foldFacts("h", [
      { ...zero, unsplit: 700 },
      { ...zero, unsplit: 300 },
      tokens("2026-11-21", "main", 1),
    ]);
    expect(tally.usage!.tokens.map(({ day, input, unsplit }) => [day, input, unsplit])).toEqual([
      ["2026-11-20", 0, 1000],
      ["2026-11-21", 1, undefined],
    ]);
    expect(sumTallies([tally, tally]).usage!.tokens[0]!.unsplit).toBe(2000);
  });

  it("holds each token split to its whole, so a cell stays inside the schema's bounds", () => {
    const tally = foldFacts("h", [
      {
        ...tokens("2026-11-20", "main", 1),
        requests: 3,
        reasoning: 50,
        cacheWrite5m: 25,
        cacheWrite1h: 25,
        cacheRewrite: 40,
      },
    ]);
    expect(tally.usage!.tokens[0]).toMatchObject({
      requests: 3,
      output: 10,
      reasoning: 10,
      cacheWrite: 30,
      cacheWrite5m: 25,
      cacheWrite1h: 5,
      cacheRewrite: 30,
    });
  });

  it("is additive: folding in pieces and summing equals folding at once", () => {
    for (let cut = 0; cut <= all.length; cut += 1) {
      const pieces = sumTallies([
        foldFacts("h", all.slice(0, cut)),
        foldFacts("h", all.slice(cut)),
      ]);
      expect(pieces).toEqual(foldFacts("h", all));
    }
  });

  it("sums tallies in any grouping and order to the same Tally", () => {
    const [a, b, c] = [all.slice(0, 7), all.slice(7, 19), all.slice(19)].map((part) =>
      foldFacts("h", part),
    ) as [Tally, Tally, Tally];
    const flat = sumTallies([a, b, c]);
    expect(sumTallies([sumTallies([a, b]), c])).toEqual(flat);
    expect(sumTallies([a, sumTallies([b, c])])).toEqual(flat);
    expect(sumTallies([c, b, a])).toEqual(flat);
    expect(sumTallies([sumTallies([c, a]), b], ["2026-11-21", "2026-11-21"])).toEqual(
      sumTallies([flat], ["2026-11-21", "2026-11-21"]),
    );
  });

  it("keeps tokens and tool calls of the requests that name their thread, by day and conversation", () => {
    const time = Date.parse("2026-11-20T10:00:00Z") / 1000;
    const named = (thread: "main" | "subagent", n: number, offset: number): Fact => ({
      ...tokens("2026-11-20", thread, n),
      threadId: "thread-a",
      ...(thread === "subagent" ? { agent: "worker" } : {}),
      at: time + offset,
    });
    const tool = (agent?: string): Fact => ({
      type: "usage-tool",
      day: "2026-11-20",
      thread: agent ? "subagent" : "main",
      tool: "Bash",
      threadId: "thread-a",
      ...(agent ? { agent } : {}),
    });
    const facts: Fact[] = [
      named("main", 1, 0),
      named("main", 2, 60),
      named("subagent", 3, 30),
      tokens("2026-11-20", "main", 9),
      tool(),
      tool("worker"),
      tool("worker"),
      { type: "usage-tool", day: "2026-11-20", thread: "main", tool: "Bash" },
      {
        type: "usage-tool",
        day: "2026-11-20",
        thread: "subagent",
        tool: "Bash",
        threadId: "thread-a",
        agent: "worker",
        calls: 0,
        errors: 1,
      },
    ];
    const tally = foldFacts("h", facts);
    expect(tally.threadTokens).toHaveLength(2);
    expect(tally.threadTokens![0]).toMatchObject({
      id: "thread-a",
      input: 3,
      output: 30,
      requests: 2,
      first: time,
      last: time + 60,
    });
    expect(tally.threadTokens![0]).not.toHaveProperty("agent");
    expect(tally.threadTokens![1]).toMatchObject({ agent: "worker", input: 3, cacheRead: 300 });
    expect(
      tally.threadTools!.map(({ agent, tool, calls, errors }) => [agent, tool, calls, errors]),
    ).toEqual([
      [undefined, "Bash", 1, 0],
      ["worker", "Bash", 2, 1],
    ]);
    // An error alone is no call of its own in the aggregate.
    expect(tally.usage?.tools?.find((cell) => cell.thread === "subagent")?.calls).toBe(2);
    // Summed in any grouping, and cut by the usage window like the rest of usage.
    const [a, b] = [facts.slice(0, 4), facts.slice(4)].map((part) => foldFacts("h", part)) as [
      Tally,
      Tally,
    ];
    expect(sumTallies([a, b]).threadTokens).toEqual(tally.threadTokens);
    expect(sumTallies([a, b]).threadTools).toEqual(tally.threadTools);
    const later = sumTallies([tally], false, ["2026-11-21", "2026-11-22"]);
    expect(later.threadTokens).toBeUndefined();
    expect(later.threadTools).toBeUndefined();
  });

  it("keeps a thread's own tool name where the aggregate keeps `tool`", () => {
    const call: Fact = {
      type: "usage-tool",
      day: "2026-11-20",
      thread: "main",
      tool: "mcp:linear",
      threadTool: "mcp:linear/get_issue",
      threadId: "thread-a",
    };
    const tally = foldFacts("h", [call, { ...call, threadTool: undefined }]);
    expect(tally.threadTools!.map(({ tool, calls }) => [tool, calls])).toEqual([
      ["mcp:linear", 1],
      ["mcp:linear/get_issue", 1],
    ]);
    expect(tally.usage?.tools?.map(({ tool, calls }) => [tool, calls])).toEqual([
      ["mcp:linear", 2],
    ]);
  });

  it("moves a thread's call to the MCP tool name its result verified", () => {
    const call: Fact = {
      type: "usage-tool",
      day: "2026-11-20",
      thread: "main",
      tool: "mcp:t3",
      threadId: "thread-a",
    };
    const tally = foldFacts("h", [call, call, { ...call, calls: 0, named: "mcp:t3/wait" }]);
    expect(tally.threadTools!.map(({ tool, calls }) => [tool, calls])).toEqual([
      ["mcp:t3", 1],
      ["mcp:t3/wait", 1],
    ]);
    expect(tally.usage?.tools?.map(({ tool, calls }) => [tool, calls])).toEqual([["mcp:t3", 2]]);
    const moved = foldFacts("h", [call, { ...call, calls: 0, named: "mcp:t3/wait" }]);
    expect(moved.threadTools!.map(({ tool, calls }) => [tool, calls])).toEqual([
      ["mcp:t3/wait", 1],
    ]);
  });

  it("keeps an off-timeline request in its thread's tokens, out of its activity and spend", () => {
    const time = Date.parse("2026-11-20T10:00:00Z") / 1000;
    const fact: Fact = {
      ...tokens("2026-11-20", "subagent", 4),
      threadId: "thread-b",
      at: time,
      offTimeline: true,
    };
    const tally = foldFacts("h", [fact]);
    expect(tally.threadTokens).toHaveLength(1);
    expect(tally.threadTokens![0]).toMatchObject({ id: "thread-b", input: 4, first: time });
    expect(tally.spend).toBeUndefined();
    expect(tally.usage?.activity).toBeUndefined();
  });

  it("counts compactions per thread and subagent, and the manual ones, only for facts that name a thread", () => {
    const compaction = (agent?: string, manual = false, threadId = "thread-a"): Fact => ({
      type: "compaction",
      day: "2026-11-20",
      via: "cli",
      project: "unknown",
      thread: agent ? "subagent" : "main",
      manual,
      first: false,
      ...(threadId ? { threadId } : {}),
      ...(agent ? { agent } : {}),
    });
    const facts = [
      compaction(),
      compaction(undefined, true),
      { ...compaction(), thread: "subagent" } as Fact,
      compaction("worker"),
      { ...compaction(), threadId: undefined } as Fact,
    ];
    const tally = foldFacts("h", facts);
    expect(
      tally.threadCompactions!.map(({ thread, agent, compactions, manual }) => [
        thread,
        agent,
        compactions,
        manual,
      ]),
    ).toEqual([
      ["main", undefined, 2, 1],
      ["subagent", undefined, 1, 0],
      ["subagent", "worker", 1, 0],
    ]);
    const [a, b] = [facts.slice(0, 1), facts.slice(1)].map((part) => foldFacts("h", part)) as [
      Tally,
      Tally,
    ];
    expect(sumTallies([a, b]).threadCompactions).toEqual(tally.threadCompactions);
    expect(
      sumTallies([tally], false, ["2026-11-21", "2026-11-22"]).threadCompactions,
    ).toBeUndefined();
  });

  it("relabels every via, sums the cells that then share a key and keeps every counter", () => {
    const inputs: Fact[] = [
      ...all,
      ...["cli", "app"].map((via, index) => ({
        ...tokens("2026-11-20", "main", 1),
        via,
        threadId: "thread-a",
        at: Date.parse("2026-11-20T10:00:00Z") / 1000 + index * 60,
      })),
      ...["cli", "app"].map((via) => ({
        type: "usage-pull" as const,
        day: "2026-11-20",
        via,
        project: "acme/app",
        model: "m",
        state: "open" as const,
      })),
    ];
    const tally = relabelTally(foldFacts("h", inputs), "driver");
    const vias = [
      ...tally.sessions,
      ...tally.cells,
      ...tally.usage!.sessions,
      ...tally.usage!.tokens,
      ...tally.usage!.turns!,
      ...tally.usage!.skills!,
      ...tally.usage!.pulls!,
      ...tally.usage!.activity!,
      ...tally.threadTokens!,
    ].map((cell) => cell.via);
    expect(new Set(vias)).toEqual(new Set(["driver"]));
    // The 20th's cli sessions and the 21st's app one keep their days; nothing else changes.
    expect(tally.sessions.map((cell) => [cell.day, cell.sessions, cell.fixedTokens])).toEqual([
      ["2026-11-20", 2, 1000],
      ["2026-11-21", 1, 250],
    ]);
    const relabeled = foldFacts(
      "h",
      inputs.map((fact) => ("via" in fact ? { ...fact, via: "driver" } : fact)),
    );
    expect(tally).toEqual(relabeled);
    expect(relabelTally(relabeled, "driver")).toEqual(relabeled);
  });

  it("carries settings and unread stores into the coverage", () => {
    const coverage = coverageOf(foldFacts("h", all), {
      machine: "m",
      harness: "h",
      installed: true,
      signals,
      settings: { cacheTtl: "5m", cacheTtlFrom: "default" },
      unread: ["opencode.db", "grok", "opencode.db"],
    });
    expect(coverage.settings).toEqual({ cacheTtl: "5m", cacheTtlFrom: "default" });
    expect(coverage.unread).toEqual(["grok", "opencode.db"]);
  });

  it("keeps only the days inside a window, and usage inside its own", () => {
    const window = ["2026-11-21", "2026-11-30"] as const;
    const whole = sumTallies([foldFacts("h", all)]);
    // The window does not cut usage.
    expect(sumTallies([foldFacts("h", all)], window).usage).toEqual(whole.usage);
    expect(sumTallies([foldFacts("h", all)], false, window).sessions).toEqual([]);
    const tally = sumTallies([foldFacts("h", all)], window, window);
    expect(tally.sessions.map((cell) => cell.day)).toEqual(["2026-11-21"]);
    expect(tally.usage!.sessions.map((cell) => cell.day)).toEqual(["2026-11-21"]);
    // A request on the 21st of a session that started on the 20th counts on its own day.
    expect(tally.usage!.tokens.map((cell) => cell.day)).toEqual(["2026-11-21", "2026-11-21"]);
    expect(tally.usage!.turns!.map((cell) => cell.day)).toEqual(["2026-11-21"]);
    expect(tally.usage!.hours!.map((cell) => cell.day)).toEqual(["2026-11-21"]);
    expect(tally.usage!.tools!.map((cell) => cell.tool)).toEqual(["mcp:linear"]);
    expect(tally.usage!.limits).toBeUndefined();
    expect(tally.cells.every((cell) => cell.day === "2026-11-21")).toBe(true);
    expect(tally.versions).toEqual([]);
  });
});

const item = (name: string, harness: string) => ({
  id: `skill:${name}`,
  ref: { kind: "skill" as const, name },
  harnesses: [harness],
  scope: "user" as const,
  managedBy: "hand" as const,
  path: `~/.agents/skills/${name}`,
  digest: "0".repeat(64),
  chars: { listed: 10, body: 20 },
  modelInvocable: true,
});

const scanOf = (parts: Array<{ harness: string; facts: Fact[] }>): Scan =>
  buildScan({
    tool: "loadsheet@0.0.0",
    machine: "m",
    scannedAt: "2026-11-24T00:00:00.000Z",
    window: ["2026-11-01", "2026-11-24"],
    harnesses: parts.map(({ harness, facts }): HarnessScan => ({
      harness,
      installed: true,
      signals,
      items: [item("a", harness), item(harness, harness)],
      tally: foldFacts(harness, facts),
    })),
  });

describe("buildScan", () => {
  const used = (item: string): Fact => ({
    type: "used",
    day: "2026-11-20",
    via: "cli",
    item,
    by: "model",
  });
  const listed: Fact = {
    type: "listed",
    day: "2026-11-02",
    via: "cli",
    item: "skill:listed-by-g",
    chars: 3,
    bare: true,
  };
  const items = (scan: Scan) => [...new Set(scan.cells.map((cell) => cell.item))].sort();

  it("keeps a used item's cells only when some harness installed or listed it", () => {
    const scan = scanOf([
      {
        harness: "h",
        facts: [
          used("skill:unknown"),
          used("subagent:unknown"),
          used("mcp:unknown"),
          used("instructions:unknown"),
          used("skill:g"),
          used("skill:listed-by-g"),
          used("skill:a"),
        ],
      },
      { harness: "g", facts: [listed] },
    ]);
    expect(items(scan)).toEqual(["skill:a", "skill:g", "skill:listed-by-g"]);
  });

  it("keeps a skill's calls by project only when some harness installed or listed it", () => {
    const call = (item: string): Fact => ({
      type: "usage-skill",
      day: "2026-11-20",
      via: "cli",
      project: "a/x",
      thread: "main",
      item,
    });
    const scan = scanOf([
      { harness: "h", facts: [call("skill:unknown"), call("skill:a"), call("skill:listed-by-g")] },
      { harness: "g", facts: [listed] },
    ]);
    expect(scan.usage!.skills!.map((cell) => cell.item)).toEqual(["skill:a", "skill:listed-by-g"]);
    expect(
      scanOf([{ harness: "h", facts: [call("skill:unknown")] }]).usage?.skills,
    ).toBeUndefined();
  });

  it("keeps the calls of a skill only an old session listed, as long as usage keeps that session", () => {
    const old = (fact: Record<string, unknown>) =>
      ({ day: "2026-10-15", via: "cli", ...fact }) as Fact;
    const session = foldFacts("h", [
      old({ type: "listed", item: "skill:local", chars: 3, bare: true }),
      old({ type: "usage-skill", project: "a/x", thread: "main", item: "skill:local" }),
      old({ type: "usage-skill", project: "a/x", thread: "main", item: "skill:made-up" }),
    ]);
    // The scan sums a session last changed before the window for its usage alone.
    const tally = sumTallies([session], false, ["2026-09-01", "2026-11-24"]);
    const scan = buildScan({
      tool: "loadsheet@0.0.0",
      machine: "m",
      scannedAt: "2026-11-24T00:00:00.000Z",
      window: ["2026-11-10", "2026-11-24"],
      harnesses: [{ harness: "h", installed: true, signals, items: [], tally }],
    });
    expect(scan.cells).toEqual([]);
    expect(scan.usage!.skills!.map((cell) => cell.item)).toEqual(["skill:local"]);
    expect(JSON.stringify(scan)).not.toContain("listedSkills");
  });

  it("vouches for a skill call only with a listing inside the usage window", () => {
    const session = foldFacts("h", [
      { type: "listed", day: "2026-10-15", via: "cli", item: "skill:local", chars: 3, bare: true },
      {
        type: "usage-skill",
        day: "2026-11-23",
        via: "cli",
        project: "a/x",
        thread: "main",
        item: "skill:local",
      },
    ]);
    const skillsWithin = (usageWindow: readonly [string, string]) =>
      buildScan({
        tool: "loadsheet@0.0.0",
        machine: "m",
        scannedAt: "2026-11-24T00:00:00.000Z",
        window: ["2026-11-10", "2026-11-24"],
        harnesses: [
          {
            harness: "h",
            installed: true,
            signals,
            items: [],
            tally: sumTallies([session], ["2026-11-10", "2026-11-24"], usageWindow),
          },
        ],
      }).usage?.skills;
    expect(skillsWithin(["2026-09-01", "2026-11-24"])).toHaveLength(1);
    expect(skillsWithin(["2026-10-25", "2026-11-24"])).toBeUndefined();
  });

  it("drops a cell whose item a harness listed only outside the window", () => {
    const scan = buildScan({
      tool: "loadsheet@0.0.0",
      machine: "m",
      scannedAt: "2026-11-24T00:00:00.000Z",
      window: ["2026-11-10", "2026-11-24"],
      harnesses: [
        {
          harness: "h",
          installed: true,
          signals,
          items: [],
          tally: foldFacts("h", [
            listed,
            used("skill:listed-by-g"),
            { ...listed, day: "2026-11-12", item: "skill:listed-inside" },
            used("skill:listed-inside"),
          ]),
        },
      ],
    });
    // A Scan is its window's sessions and nothing else: the same sessions give the same Scan
    // whatever older transcripts sit beside them.
    expect(items(scan)).toEqual(["skill:listed-inside"]);
  });
});

describe("mergeScans", () => {
  const other: Fact[] = [
    { type: "session", day: "2026-11-02", via: "cli", version: "2.0.0" },
    { type: "tokens", day: "2026-11-02", via: "cli", tokens: 7 },
    { type: "listed", day: "2026-11-02", via: "cli", item: "skill:a", chars: 3, bare: true },
    { type: "used", day: "2026-11-02", via: "cli", item: "skill:a", by: "user" },
    { type: "used", day: "2026-11-02", via: "cli", item: "skill:a", by: "model" },
  ];

  it("of the Scans of two sets of sessions equals the Scan of both", () => {
    const a = scanOf([
      { harness: "h", facts: all },
      { harness: "g", facts: other },
    ]);
    const b = scanOf([{ harness: "h", facts: [...other, ...usage] }]);
    const both = scanOf([
      { harness: "h", facts: [...all, ...other, ...usage] },
      { harness: "g", facts: other },
    ]);
    expect(both.usage!.sessions.length).toBeGreaterThan(0);
    expect(mergeScans(a, b)).toEqual(both);
    expect(mergeScans(b, a)).toEqual(both);
    expect(parseScan(mergeScans(a, b))).toEqual(both);
  });

  it("preserves and sums rule counters from disjoint sessions", () => {
    const scan = scanOf([]);
    const key = { day: "2026-11-20", via: "cli", harness: "claude-code" };
    const subagent = { ...key, type: "Explore", model: "opus", requests: 300, context: 36_000_000 };
    const wake = { ...key, id: "thread-a", kind: "pull" as const, wakes: 5 };
    const spend = { ...key, pulls: 3, joined: 2, tokens: 2000 };
    const a = {
      ...scan,
      usage: { sessions: [], tokens: [], subagents: [subagent], wakes: [wake], pullSpend: [spend] },
    };
    const b = { ...scan, usage: { ...a.usage, wakes: [wake, { ...wake, id: "thread-b" }] } };
    expect(subagent.requests).toBeLessThan(500);
    expect(parseScan(mergeScans(a, b)).usage).toEqual({
      sessions: [],
      tokens: [],
      subagents: [{ ...subagent, requests: 600, context: 72_000_000 }],
      wakes: [
        { ...wake, wakes: 10 },
        { ...wake, id: "thread-b" },
      ],
      pullSpend: [{ ...spend, pulls: 6, joined: 4, tokens: 4000 }],
    });
  });

  it("keeps the later Scan's settings and every unread store", () => {
    const at = (scan: Scan, scannedAt: string, coverage: Partial<Scan["coverage"][number]>) => ({
      ...scan,
      scannedAt,
      coverage: scan.coverage.map((row) => ({ ...row, ...coverage })),
    });
    const base = scanOf([{ harness: "h", facts: usage }]);
    const older = at(base, "2026-11-23T00:00:00.000Z", {
      settings: { cacheTtl: "5m" },
      unread: ["opencode.db"],
    });
    const newer = at(base, "2026-11-24T00:00:00.000Z", {
      settings: { cacheTtl: "1h", cacheTtlFrom: "settings.promptCacheTtl" },
      unread: ["grok"],
    });
    const plain = at(base, "2026-11-25T00:00:00.000Z", {});
    const [merged] = mergeScans(newer, older, plain).coverage;
    expect(merged!.settings).toEqual({ cacheTtl: "1h", cacheTtlFrom: "settings.promptCacheTtl" });
    expect(merged!.unread).toEqual(["grok", "opencode.db"]);
    expect(mergeScans(plain, plain).coverage[0]).not.toHaveProperty("settings");
  });

  it("refuses Scans of different machines", () => {
    const a = scanOf([{ harness: "h", facts }]);
    expect(() => mergeScans(a, { ...a, machine: "n" })).toThrow(/one machine/);
  });

  it("takes what an Item reaches from the latest Scan alone", () => {
    const [shared, own] = scanOf([{ harness: "h", facts }]).items;
    const at = (scannedAt: string, items: Scan["items"]): Scan => ({
      ...scanOf([{ harness: "h", facts: [] }]),
      scannedAt,
      items,
    });
    // The older Scan worked out both; the latest holds one of them and could not work it out.
    const older = at("2026-11-23T00:00:00.000Z", [
      { ...shared!, reaches: [own!.path] },
      { ...own!, reaches: [] },
    ]);
    const latest = at("2026-11-24T00:00:00.000Z", [shared!]);
    for (const merged of [mergeScans(older, latest), mergeScans(latest, older)]) {
      expect(merged.items).toEqual([shared, own]);
    }
    const known = at("2026-11-24T00:00:00.000Z", [{ ...shared!, reaches: [] }]);
    expect(mergeScans(older, known).items).toEqual([{ ...shared!, reaches: [] }, own]);
    // The latest Scan names a path it does not hold: an older Scan's Item does not stand in for it.
    const beyond = at("2026-11-24T00:00:00.000Z", [{ ...shared!, reaches: [own!.path] }]);
    expect(mergeScans(older, beyond).items).toEqual([shared, own]);
  });

  it("orders Scans by instant, however the time is written", () => {
    const [shared] = scanOf([{ harness: "h", facts }]).items;
    const at = (scannedAt: string, items: Scan["items"]): Scan => ({
      ...scanOf([{ harness: "h", facts: [] }]),
      scannedAt,
      items,
    });
    // As text, "…00.001Z" sorts before "…00Z".
    const older = at("2026-11-24T13:00:00Z", [{ ...shared!, reaches: [] }]);
    const latest = at("2026-11-24T13:00:00.001Z", [shared!]);
    for (const merged of [mergeScans(older, latest), mergeScans(latest, older)]) {
      expect(merged.items).toEqual([shared]);
      expect(merged.scannedAt).toBe(latest.scannedAt);
    }
  });

  it("keeps no reach when two Scans tie for the latest millisecond", () => {
    const [shared] = scanOf([{ harness: "h", facts }]).items;
    const at = (scannedAt: string, items: Scan["items"]): Scan => ({
      ...scanOf([{ harness: "h", facts: [] }]),
      scannedAt,
      items,
    });
    const older = at("2026-11-24T13:00:00.000001Z", [{ ...shared!, reaches: [] }]);
    const latest = at("2026-11-24T13:00:00.000002Z", [shared!]);
    for (const merged of [mergeScans(older, latest), mergeScans(latest, older)]) {
      expect(merged.items).toEqual([shared]);
    }
  });

  it.each([
    "2026-11-24T15:02:00+02",
    "2026-11-24 15:02:00.5 +0200",
    "2026-11-24T15:02:00.123456789+02:00",
  ])("orders a Scan stamped %s by its instant", (scannedAt) => {
    const [shared] = scanOf([{ harness: "h", facts }]).items;
    const at = (time: string, items: Scan["items"]): Scan =>
      parseScan({ ...scanOf([{ harness: "h", facts: [] }]), scannedAt: time, items });
    const first = at("2026-11-24T13:00:00Z", [shared!]);
    const second = at("2026-11-24T13:01:00Z", [{ ...shared!, reaches: [] }]);
    const latest = at(scannedAt, [shared!]);
    const merged = [
      mergeScans(latest, second),
      mergeScans(second, latest),
      // The order a cache of parts is folded in: the newest first, then an older one.
      mergeScans(mergeScans(latest, first), second),
    ];
    for (const scan of merged) {
      expect(scan.scannedAt).toBe(scannedAt);
      expect(scan.items).toEqual([shared]);
    }
  });
});

describe("sorted scan counters", () => {
  const day = "2026-11-20";
  const request = {
    ...tokens(day, "main", 2),
    threadId: "t",
    at: 100,
    unsplit: 1,
    activeSeconds: 2,
  };
  const shared: Fact[] = [
    ...all,
    request,
    { type: "usage-turn", day, ...web, thread: "main", longer: [0, 1], yelled: 1 },
    { type: "usage-tool", day, thread: "main", tool: "Bash", unattributedMcp: 2 },
    { type: "usage-skill", day, ...web, thread: "main", item: "skill:a" },
  ];
  const part = (harness: string, extra: Fact[] = []): HarnessScan => ({
    harness,
    signals,
    items: [],
    installed: true,
    tally: foldFacts(harness, [...shared, ...extra]),
  });
  const build = (...harnesses: HarnessScan[]) =>
    buildScan({
      machine: "m",
      tool: "t",
      window: [day, "2026-11-21"],
      scannedAt: "2026-11-22T00:00:00Z",
      harnesses,
    });

  it("adds overlapping sorted cells without changing the inputs, keeping the latest title, type and opener independently", () => {
    const agent = { type: "usage-agent", threadId: "t", agent: "child" } as const;
    const title = { type: "usage-title", threadId: "t" } as const;
    const first = part("a", [
      { ...title, title: "old" },
      { ...agent, agentType: "first", parent: "root" },
    ]);
    const second = part("a", [
      { ...title, title: "new" },
      { ...agent, agentType: "second" },
      { ...request, at: 105 },
    ]);
    const third = part("a", [{ ...agent, parent: "other" }]);
    const other = part("b");
    const inputs = [first, other, second, third];
    const original = structuredClone(inputs);
    const expected = sumTallies(inputs.map((input) => input.tally));
    const together = build(...inputs);
    const earlier = { ...build(first, other), scannedAt: "2026-11-21T00:00:00Z" };
    const later = { ...build(third), scannedAt: "2026-11-23T00:00:00Z" };
    const merged = mergeScans(later, earlier, build(second));
    for (const result of [together, merged]) {
      expect(result.sessions).toStrictEqual(expected.sessions);
      expect(result.cells).toStrictEqual(expected.cells);
      expect(result.usage).toStrictEqual({
        ...expected.usage,
        skills: expected.usage!.skills!.filter((cell) => cell.item === "skill:a"),
        agentTree: [
          { harness: "a", id: "t", agent: "child", parent: "other" },
          { harness: "a", id: "t", agent: "other" },
        ],
      });
    }
    expect(inputs).toStrictEqual(original);
    expect(earlier.usage).toStrictEqual(build(first, other).usage);
  });

  it("omits conversations with no activity runs", () => {
    const input = part("a");
    const usage = input.tally.usage!;
    usage.activity = [{ ...usage.activity![0]!, runs: [] }];
    expect(build(input).usage).not.toHaveProperty("activity");
    const scan = build(input);
    scan.usage!.activity = usage.activity;
    expect(mergeScans(scan).usage).not.toHaveProperty("activity");
  });

  it("sums unsorted tallies and scans and coalesces repeated keys within one list", () => {
    const a = part("a");
    const b = part("b");
    const expected = build(a, b);
    const scan = build(a);
    const reversed = structuredClone(a);
    reversed.tally.sessions.reverse();
    reversed.tally.cells.reverse();
    reversed.tally.usage!.tokens.reverse();
    expect(build(reversed, b)).toStrictEqual(expected);
    scan.usage!.hours!.reverse();
    expect(mergeScans(scan, build(b))).toStrictEqual(expected);
    const repeated = part("a");
    const tools = repeated.tally.usage!.tools!;
    tools.push(tools.at(-1)!);
    expect(build(repeated).usage!.tools).toStrictEqual(sumTallies([repeated.tally]).usage!.tools);
  });

  it("tree-merges K = 1..13, 25, 32 scans with exact left-to-right semantics and without mutating inputs", () => {
    for (const count of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 25, 32]) {
      const scans = Array.from({ length: count }, (_, idx) => {
        const p = part("a", [
          { type: "usage-title", threadId: "shared", title: `title-${idx}` },
          { ...request, at: 100 + idx * 10 },
          {
            type: "listed",
            day: "2026-11-20",
            via: "cli",
            item: `skill:u_${String(idx).padStart(3, "0")}`,
            chars: 10,
            bare: false,
          },
        ]);
        const built = build(p);
        return {
          ...built,
          scannedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, idx)).toISOString(),
        };
      });
      const snapshot = structuredClone(scans);
      const merged = mergeScans(scans[0]!, ...scans.slice(1));
      const expected = sumTallies(
        scans.map((s) => ({ sessions: s.sessions, cells: s.cells, usage: s.usage, versions: [] })),
      );
      expect(merged.sessions).toStrictEqual(expected.sessions);
      expect(merged.cells).toStrictEqual(expected.cells);
      expect(merged.usage).toStrictEqual(expected.usage);
      expect(merged.usage?.titles).toEqual([
        { harness: "a", id: "shared", title: `title-${count - 1}` },
      ]);
      expect(scans).toStrictEqual(snapshot);
    }

    // Unsorted scan falls back cleanly.
    const scans = Array.from({ length: 15 }, (_, idx) => ({
      ...build(part("a")),
      scannedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, idx)).toISOString(),
    }));
    const expected = mergeScans(scans[0]!, ...scans.slice(1));
    scans[7]!.cells.reverse();
    expect(mergeScans(scans[0]!, ...scans.slice(1))).toStrictEqual(expected);
  });

  it("handles 200k rows in buildScan without call stack overflow", () => {
    const N = 200_000;
    const cells = Array.from({ length: N }, (_, i) => ({
      day: "2026-11-20",
      harness: "a",
      via: "cli",
      item: `skill:s_${String(i).padStart(6, "0")}`,
      sessions: 1,
      bare: 0,
      chars: 10,
      byModel: 0,
      byUser: 0,
    }));
    const listedSkills = Array.from({ length: N }, (_, i) => ({
      day: "2026-11-19",
      item: `skill:u_${String(i).padStart(6, "0")}`,
    }));
    const scan = buildScan({
      tool: "loadsheet@0.0.0",
      machine: "m",
      scannedAt: "2026-11-24T00:00:00.000Z",
      window: ["2026-11-01", "2026-11-24"],
      harnesses: [
        {
          harness: "a",
          installed: true,
          signals,
          items: [],
          tally: {
            sessions: [
              {
                day: "2026-11-20",
                harness: "a",
                via: "cli",
                sessions: N,
                fixedTokens: 0,
                measured: 0,
              },
            ],
            cells,
            versions: [],
            listedSkills,
            usage: {
              sessions: [],
              tokens: [],
              skills: [
                {
                  day: "2026-11-19",
                  harness: "a",
                  via: "cli",
                  project: "acme/web",
                  thread: "main",
                  item: `skill:u_${String(N - 1).padStart(6, "0")}`,
                  calls: 3,
                },
              ],
            },
          },
        },
      ],
    });
    expect(scan.cells).toHaveLength(N);
    expect(scan.usage?.skills).toHaveLength(1);
    expect(scan.coverage[0]?.sessions).toBe(N);
  });
});

it.each(["all", "none", "thread", "rules", "audit"] as const)(
  "resets %s folds across nested calls and failed iterations",
  (mode) => {
    const sum = new Accumulator(undefined, undefined, undefined, mode);
    sum.order = 17;
    for (const fact of all) sum.fact("a", fact);
    const expected = structuredClone(sum.result());
    sum.reset();
    expect(sum.order).toBe(0);
    expect(sum.result()).toStrictEqual({ sessions: [], cells: [], versions: [] });
    for (const fact of all) sum.fact("a", fact);
    expect(sum.result()).toStrictEqual(expected);
    function* nested() {
      yield* facts;
      expect(foldFacts("a", all, mode)).toStrictEqual(expected);
      yield* usage;
      yield* activity;
    }
    const first = foldFacts("a", nested(), mode);
    function* broken() {
      yield* all;
      throw new Error("stop");
    }
    expect(() => foldFacts("a", broken(), mode)).toThrow("stop");
    expect(foldFacts("a", [], mode)).toStrictEqual({ sessions: [], cells: [], versions: [] });
    expect(foldFacts("a", all, mode)).toStrictEqual(expected);
    expect(first).toStrictEqual(expected);
  },
);

it("merges matching and diverging equal-length tables without sharing harness lists", () => {
  const scans = Array.from({ length: 5 }, (_, i) => {
    const scan = scanOf([{ harness: "h", facts: all }]);
    if (i === 4) scan.sessions.at(-1)!.via = "z";
    scan.items = [
      { ...item("a", "h"), harnesses: ["z", "a", "z", String(i)] },
      item("a", "windsurf"),
    ];
    return scan;
  });
  const original = structuredClone(scans);
  const merged = mergeScans(scans[0]!, ...scans.slice(1));
  const expected = sumTallies(scans.map((scan) => ({ ...scan, versions: [] })));
  expect(merged.sessions).toStrictEqual(expected.sessions);
  expect(merged.cells).toStrictEqual(expected.cells);
  expect(merged.items.map((i) => i.harnesses)).toStrictEqual([
    ["0", "1", "2", "3", "4", "a", "z"],
    ["windsurf"],
  ]);
  merged.items[0]!.harnesses.push("extra");
  expect(scans).toStrictEqual(original);
});
