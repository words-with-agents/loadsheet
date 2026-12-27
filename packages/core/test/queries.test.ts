import type { Item, UsageTokenCell } from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import {
  findQuery,
  findThreads,
  pullSpends,
  QUERY_TABLES,
  queries,
  queryTables,
  renderQuery,
  ruleUsage,
  threadAnswer,
  threadStats,
  type TallyPart,
} from "../src/index.ts";

const tokens = (
  day: string,
  model: string,
  thread: "main" | "subagent",
  output: number,
): UsageTokenCell => ({
  day,
  harness: "claude-code",
  via: "cli",
  project: "~/work/site",
  thread,
  model,
  requests: 1,
  input: 0,
  output,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRewrite: 0,
});

const skill = (name: string, body: number): Item => ({
  id: `skill:${name}`,
  ref: { kind: "skill", name },
  harnesses: ["claude-code"],
  scope: "user",
  managedBy: "hand",
  path: `~/.claude/skills/${name}`,
  digest: "0".repeat(64),
  chars: { listed: 100, body },
  modelInvocable: true,
});

const calls = (day: string, thread: "main" | "subagent", item: string, count: number) => ({
  day,
  harness: "claude-code",
  via: "cli",
  project: "~/work/site",
  thread,
  item,
  calls: count,
});

const usagePart: TallyPart = {
  harness: "claude-code",
  items: [skill("brew-notes", 4000)],
  tally: {
    sessions: [
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "cli",
        sessions: 3,
        fixedTokens: 90_000,
        measured: 2,
      },
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "cli",
        sessions: 1,
        fixedTokens: 50_000,
        measured: 1,
      },
    ],
    cells: [],
    usage: {
      sessions: [
        {
          day: "2026-11-10",
          harness: "claude-code",
          via: "cli",
          project: "~/work/site",
          thread: "main",
          sessions: 1,
          compacted: 0,
          compactions: 0,
          manualCompactions: 0,
        },
      ],
      tokens: [
        tokens("2026-11-10", "claude-opus-5-5", "main", 1_000_000),
        tokens("2026-11-21", "claude-opus-5-5", "subagent", 1_000_000),
        tokens("2026-11-21", "claude-haiku-5-5", "subagent", 1_000_000),
        tokens("2026-11-21", "mystery-model", "main", 500),
        tokens("2026-12-02", "claude-opus-5-5", "main", 9_000_000),
      ],
      skills: [
        calls("2026-11-10", "main", "skill:brew-notes", 2),
        calls("2026-11-21", "subagent", "skill:brew-notes", 1),
        // Named by transcript text alone: no Item and no listing vouch for it.
        calls("2026-11-21", "main", "skill:made-up", 5),
        calls("2026-11-21", "main", "skill:listed-only", 1),
      ],
    },
    listedSkills: [{ day: "2026-11-21", item: "skill:listed-only" }],
  },
};

const tables = queryTables([usagePart], { since: "2026-11-09", until: "2026-11-30" });

describe("query tables", () => {
  it("keep the days asked for and the skills an Item or a listing names", () => {
    expect(tables.tokens.map((row) => row.day)).not.toContain("2026-12-02");
    expect(tables.skillCalls.map((row) => row.item)).toEqual([
      "skill:brew-notes",
      "skill:brew-notes",
      "skill:listed-only",
    ]);
    expect(tables.tokens.find((row) => row.model === "mystery-model")?.usd).toBeNull();
  });
});

describe("named queries", () => {
  // `loadsheet usage query` reads older transcripts for these two tables only when it must.
  it("read no titles, and skill calls only in skill-weight", () => {
    const readers = (table: "titles" | "skillCalls") =>
      queries.flatMap(({ id, run }) => {
        let read = false;
        const spied = { ...tables };
        Object.defineProperty(spied, table, { get: () => ((read = true), tables[table]) });
        run(spied, {});
        return read ? [id] : [];
      });
    expect(readers("titles")).toEqual([]);
    expect(readers("skillCalls")).toEqual(["skill-weight"]);
  });

  it("each has why, when and related ids that exist", () => {
    for (const query of queries) {
      expect(query.why).not.toBe("");
      expect(query.when).not.toBe("");
      for (const id of query.related) expect(findQuery(id)).toBeDefined();
    }
  });

  it("spend-share splits models and threads by list price, and says what has no price", () => {
    const answer = findQuery("spend-share")!.run(tables, { splitAt: "2026-11-20" });
    expect(answer.sections.map((section) => section.title)).toEqual([
      "Models, before 2026-11-20",
      "Threads, before 2026-11-20",
      "Models, from 2026-11-20",
      "Threads, from 2026-11-20",
    ]);
    const after = answer.sections[3]!.rows;
    // Opus output at $20/MTok and Haiku at $0.50: the subagents' $20.50, the main thread none priced.
    expect(after.find((row) => row.name === "subagent")).toMatchObject({ usd: 20.5, share: 100 });
    expect(answer.coverage[0]).toMatchObject({ matched: 3_000_000, total: 3_000_500 });
  });

  it("includes the split day in the second period and keeps unpriced tokens in mixed threads", () => {
    const answer = findQuery("spend-share")!.run(tables, { splitAt: "2026-11-21" });
    expect(answer.sections[1]!.rows).toStrictEqual([
      { name: "main", requests: 1, tokens: 1_000_000, usd: 20, share: 100 },
    ]);
    expect(answer.sections[3]!.rows).toStrictEqual([
      { name: "subagent", requests: 2, tokens: 2_000_000, usd: 20.5, share: 100 },
      { name: "main", requests: 1, tokens: 500, usd: null, share: null },
    ]);
    const whole = findQuery("spend-share")!.run(tables, {});
    expect(whole.sections[1]!.rows[1]).toStrictEqual({
      name: "main",
      requests: 2,
      tokens: 1_000_500,
      usd: 20,
      share: 49.4,
    });
  });

  it("weighs split loads with the first matching harness body, then any installed body", () => {
    const item = tables.items[0]!;
    const call = tables.skillCalls[1]!;
    const result = findQuery("skill-weight")!.run(
      {
        ...tables,
        items: [
          item,
          { ...item, harness: "codex", bodyChars: 800 },
          { ...item, harness: "codex", bodyChars: 1 },
        ],
        skillCalls: [
          ...tables.skillCalls,
          { ...call, harness: "codex" },
          { ...call, harness: "other" },
        ],
      },
      { splitAt: "2026-11-21" },
    );
    expect(result.sections.map(({ rows }) => rows)).toStrictEqual([
      [{ skill: "brew-notes", loads: 2, body: 4000, loaded: 2000, share: 100 }],
      [
        { skill: "brew-notes", loads: 3, body: 4000, loaded: 2200, share: 100 },
        { skill: "listed-only", loads: 1, body: null, loaded: null, share: null },
      ],
    ]);
    expect(result.coverage[0]).toMatchObject({ matched: 5, total: 6 });
  });

  it("skill-weight multiplies loads by the installed body", () => {
    const answer = findQuery("skill-weight")!.run(tables, {});
    expect(answer.sections[0]!.rows[0]).toMatchObject({
      skill: "brew-notes",
      loads: 3,
      body: 4000,
      loaded: 3000,
    });
    expect(answer.coverage[0]).toMatchObject({ matched: 3, total: 4 });
  });

  it("memory-weight counts each project's memory files, index lines and bytes", () => {
    const index = (name: string, lines: number, bytes: number, files: number): Item => ({
      ...skill(name, 0),
      id: `memory:${name}`,
      ref: { kind: "memory", name },
      scope: "project",
      path: `~/.claude/projects/${name}/memory/MEMORY.md`,
      chars: { listed: bytes, body: 0 },
      memory: { lines, bytes, files, stale: files - 1 },
    });
    const memoryTables = queryTables(
      [{ ...usagePart, items: [index("~-site", 12, 900, 3), index("~-big", 240, 30_000, 2)] }],
      { since: "2026-11-09", until: "2026-11-30" },
    );
    const query = findQuery("memory-weight")!;
    const answer = query.run(memoryTables, {});
    expect(answer.sections[0]!.rows).toEqual([
      { project: "~-big", files: 2, lines: 240, bytes: 30_000, stale: 1 },
      { project: "~-site", files: 3, lines: 12, bytes: 900, stale: 2 },
    ]);
    expect(answer.sections[1]!.rows).toEqual([
      { indexes: "2 indexes", files: 5, lines: 252, bytes: 30_900, stale: 3 },
    ]);
    expect(answer.coverage[0]).toMatchObject({ matched: 1, total: 2, unit: "indexes" });
    const text = renderQuery(query, answer, { tool: "loadsheet 0.0.0", range: "" });
    expect(text).toContain("1 of 2 indexes (50.0%)");
  });

  it("first-turn-context is a mean over the sessions that reported one", () => {
    const query = findQuery("first-turn-context")!;
    const answer = query.run(tables, {});
    expect(answer.sections[0]!.rows[0]).toMatchObject({ sessions: 4, measured: 3, mean: 46_667 });
    const text = renderQuery(query, answer, {
      tool: "loadsheet 0.0.0",
      range: "2026-11-09 to 2026-11-30",
    });
    expect(text).toContain("mean first turn");
    expect(text).toContain("3 of 4 sessions (75.0%)");
  });
});

// One thread on 2026-11-21: a prompt, a pull request linked 100 s later, the work after it, then
// the user's next prompt. Times are Unix seconds.
const t0 = Date.UTC(2026, 10, 21, 10) / 1000;
const threadPart: TallyPart = {
  harness: "claude-code",
  items: [],
  tally: {
    sessions: [],
    cells: [],
    usage: {
      sessions: [],
      tokens: [tokens("2026-11-21", "claude-opus-5-5", "subagent", 2_000)],
      skills: [],
      agents: [{ harness: "claude-code", id: "t1", agent: "a1", type: "Explore" }],
    },
    spend: [
      {
        harness: "claude-code",
        id: "t1",
        via: "t3-code",
        project: "brewery",
        model: "claude-opus-5-5",
        // [first, last, requests, tokens, context, since]
        runs: [
          [t0, t0 + 60, 2, 1_000, 800, t0 - 10],
          [t0 + 200, t0 + 400, 4, 4_000, 3_000, t0 - 10],
          [t0 + 1_000, t0 + 1_000, 1, 500, 400, t0 + 990],
        ].flat(),
      },
      {
        harness: "claude-code",
        id: "t1",
        agent: "a1",
        via: "t3-code",
        project: "brewery",
        model: "claude-opus-5-5",
        runs: [t0 + 300, t0 + 300, 1, 2_000, 1_500, 0],
      },
    ],
    firsts: [
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "t3-code",
        project: "brewery",
        id: "t1",
        at: t0 - 10,
        tokens: 30_000,
      },
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "t3-code",
        project: "brewery",
        id: "t2",
        at: t0,
        tokens: 50_000,
      },
    ],
    wakes: [
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "t3-code",
        project: "brewery",
        id: "t1",
        kind: "pull",
        wakes: 2,
      },
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "t3-code",
        project: "brewery",
        id: "t2",
        kind: "task",
        wakes: 1,
      },
    ],
  },
};
const pull = {
  day: "2026-11-21",
  harness: "claude-code",
  via: "t3-code",
  project: "brewery",
  model: "claude-opus-5-5",
} as const;
const threadTables = queryTables(
  [threadPart],
  { since: "2026-11-09", until: "2026-11-30" },
  {
    pulls: [
      { ...pull, state: "merged", id: "t1", linkedAt: t0 + 100 },
      { ...pull, state: "open" },
    ],
  },
);

describe("thread queries", () => {
  it("keeps all runs in order for a large history", () => {
    const count = 150_000;
    const spend = threadPart.tally.spend![0]!;
    const packed = Array.from({ length: count }, (_, index) => [
      t0,
      t0,
      1,
      index + 1,
      0,
      -1,
    ]).flat();
    const { runs } = queryTables(
      [{ ...threadPart, tally: { ...threadPart.tally, spend: [{ ...spend, runs: packed }] } }],
      { since: "2026-11-21", until: "2026-11-21" },
    );

    expect(runs).toHaveLength(count);
    expect(runs.every((row, index) => row.tokens === index + 1)).toBe(true);
  });

  it("runs carry the subagent's type and the main thread's last prompt", () => {
    expect(threadTables.runs.map((row) => [row.thread, row.agentType, row.since])).toEqual([
      ["main", null, t0 - 10],
      ["main", null, t0 - 10],
      ["main", null, t0 + 990],
      ["subagent", "Explore", null],
    ]);
  });

  it("runs name the subagent that opened theirs, and none for one the thread opened", () => {
    const tally = threadPart.tally;
    const [spend, usage] = [tally.spend!, tally.usage!];
    const tables = queryTables(
      [
        {
          ...threadPart,
          tally: {
            ...tally,
            spend: [
              ...spend,
              { ...spend[1]!, agent: "b1", runs: [t0 + 350, t0 + 350, 1, 900, 700, 0] },
            ],
            // No type was read for `b1`, only that `a1` opened it.
            usage: {
              ...usage,
              agentTree: [{ harness: "claude-code", id: "t1", agent: "b1", parent: "a1" }],
            },
          },
        },
      ],
      { since: "2026-11-09", until: "2026-11-30" },
    );
    expect(
      tables.runs.filter((row) => row.agent).map((row) => [row.agent, row.agentType, row.parent]),
    ).toEqual([
      ["a1", "Explore", null],
      ["b1", null, "a1"],
    ]);
  });

  it("subagent-cost groups subagent runs by type and model", () => {
    const answer = findQuery("subagent-cost")!.run(threadTables, {});
    expect(answer.sections[0]!.rows).toEqual([
      {
        type: "Explore",
        model: "claude-opus-5-5",
        subagents: 1,
        requests: 1,
        tokens: 2_000,
        context: 1_500,
      },
    ]);
    expect(answer.coverage[1]).toMatchObject({ matched: 2_000, total: 2_000 });
  });

  it("counts the same agents in grouped and interleaved runs on either side of a split", () => {
    const run = threadTables.runs.find((row) => row.thread === "subagent")!;
    const agent = { ...run, day: "2026-11-10" };
    const second = { ...agent, agent: "second" };
    const others = [
      { ...agent, id: "another" },
      { ...agent, harness: "codex" },
      { ...agent, day: "2026-11-11" },
      { ...agent, day: "2026-11-11", agentType: null },
    ];
    const query = findQuery("subagent-cost")!;
    const options = { splitAt: "2026-11-11" };
    const grouped = [agent, agent, second, second, ...others];
    const interleaved = [agent, second, ...others, agent, second];
    const answer = query.run({ ...threadTables, runs: grouped }, options);
    expect(query.run({ ...threadTables, runs: interleaved }, options)).toStrictEqual(answer);
    expect(answer.sections.map((section) => section.rows)).toMatchObject([
      [{ type: "Explore", requests: 6, subagents: 4 }],
      [
        { type: "(untyped)", requests: 1, subagents: 1 },
        { type: "Explore", requests: 1, subagents: 1 },
      ],
    ]);
    expect(answer.coverage[0]).toMatchObject({ matched: 7, total: 8 });
  });

  it("wakes counts each kind's wakes and threads, and their sum", () => {
    const answer = findQuery("wakes")!.run(threadTables, {});
    expect(answer.sections[0]!.rows).toEqual([
      { kind: "pull", wakes: 2, threads: 1 },
      { kind: "task", wakes: 1, threads: 1 },
      { kind: "all", wakes: 3, threads: 2 },
    ]);
    expect(answer.coverage[0]).toMatchObject({ matched: 1, total: 2 });
  });

  it("spend-after-pull counts the runs between the link and the next prompt", () => {
    const answer = findQuery("spend-after-pull")!.run(threadTables, {});
    expect(answer.sections[0]!.rows).toEqual([
      { state: "merged", pulls: 1, spent: 1, tokens: 6_000, mean: 6_000, max: 6_000 },
    ]);
    expect(answer.sections[1]!.rows[0]).toMatchObject({ runs: 2, requests: 5, tokens: 6_000 });
    expect(answer.coverage.map((each) => [each.matched, each.total])).toEqual([
      [1, 2],
      [1, 1],
      [1, 1],
    ]);
  });

  it.each([
    { count: 2, total: 101, shares: [51, 50], requests: [1, 0] },
    { count: 3, total: 100, shares: [34, 33, 33], requests: [1, 0, 0] },
  ])(
    "spend-after-pull keeps totals across $count pulls linked together",
    ({ count, total, shares, requests }) => {
      const run = { ...threadTables.runs[0]!, first: t0, last: t0, tokens: total, requests: 1 };
      const linked = { ...pull, thread: "t1", state: "open", linkedAt: t0 };
      const answer = findQuery("spend-after-pull")!.run(
        { ...threadTables, runs: [run], pulls: Array.from({ length: count }, () => linked) },
        {},
      );
      expect(answer.sections[0]!.rows[0]).toMatchObject({ tokens: total });
      const rows = answer.sections[1]!.rows;
      expect(rows.map((row) => row.tokens)).toEqual(shares);
      expect(rows.map((row) => row.requests)).toEqual(requests);
    },
  );

  it.each([30, 365])("matches full query tables over %i days of unsorted runs", (days) => {
    const end = Date.parse("2026-12-01") / 1000;
    const start = end - days * 86_400;
    const since = new Date(start * 1000).toISOString().slice(0, 10);
    const range = { since, until: "2026-11-30" };
    const agent = threadPart.tally.spend![1]!;
    const times = [end - 1, start - 1, t0, start, end, t0 - 60 * 86_400, end - 2];
    const parts = [
      {
        ...threadPart,
        tally: {
          ...threadPart.tally,
          spend: [
            { ...agent, runs: times.flatMap((at) => [at, at, 2, 100, 50, -1]) },
            { ...agent, agent: "untyped" },
            { ...agent, id: "unlinked" },
            ...threadPart.tally.spend!,
          ],
          wakes: [
            ...threadPart.tally.wakes!,
            { ...threadPart.tally.wakes![0]!, day: "2024-01-01" },
          ],
        },
      },
    ];
    const stores = {
      pulls: [
        { ...pull, state: "merged" as const, id: "t1", linkedAt: t0 + 100 },
        { ...pull, state: "open" as const },
        { ...pull, state: "closed" as const, day: "2026-12-01" },
      ],
    };
    const full = queryTables(parts, range, stores);
    const typed = full.runs.filter((row) => row.agentType !== null);
    expect(typed.map(({ first }) => first)).toEqual([
      ...times.filter((at) => at >= start && at < end),
      t0 + 300,
    ]);
    const { spends } = pullSpends(full);
    const { harness, via, model } = agent;
    expect(ruleUsage(parts, range, stores)).toEqual({
      subagents: [...new Set(typed.map((row) => row.day))].sort().map((day) => {
        const rows = typed.filter((row) => row.day === day);
        return {
          day,
          harness,
          via,
          type: "Explore",
          model,
          requests: rows.reduce((sum, row) => sum + row.requests, 0),
          context: rows.reduce((sum, row) => sum + row.context, 0),
        };
      }),
      wakes: full.wakes.map(({ day, id, kind, wakes }) => ({ day, harness, via, id, kind, wakes })),
      pullSpend: [
        {
          day: pull.day,
          harness,
          via,
          pulls: full.pulls.length,
          joined: spends.length,
          tokens: spends.reduce((sum, spend) => sum + spend.tokens, 0),
        },
      ],
    });
  });

  it("ruleUsage groups repeated wakes and keeps pull counts by harness and entrypoint", () => {
    const wake = threadPart.tally.wakes![0]!;
    const part = {
      ...threadPart,
      tally: { ...threadPart.tally, wakes: [wake, { ...wake, project: "other" }] },
    };
    const linked = { ...pull, state: "merged" as const, id: "t1", linkedAt: t0 + 100 };
    const result = ruleUsage(
      [part],
      { since: pull.day, until: pull.day },
      {
        pulls: [
          { ...linked, harness: "codex" },
          linked,
          { ...linked, via: "cli" },
          { ...pull, state: "open" },
        ],
      },
    );
    const { day, harness, via } = pull;
    expect(result.wakes).toStrictEqual([
      { day, harness, via, id: wake.id, kind: wake.kind, wakes: wake.wakes * 2 },
    ]);
    expect(result.pullSpend).toStrictEqual([
      { day, harness, via: "cli", pulls: 1, joined: 1, tokens: 3000 },
      { day, harness, via, pulls: 2, joined: 1, tokens: 3000 },
      { day, harness: "codex", via, pulls: 1, joined: 0, tokens: 0 },
    ]);
  });

  it("ruleUsage carries what subagent-cost, wakes and spend-after-pull count, as Scan cells", () => {
    const parts = ruleUsage(
      [threadPart],
      { since: "2026-11-09", until: "2026-11-30" },
      {
        pulls: [
          { ...pull, state: "merged", id: "t1", linkedAt: t0 + 100 },
          { ...pull, state: "open" },
        ],
      },
    );
    expect(
      parts.subagents?.map(({ type, model, requests, context }) => [
        type,
        model,
        requests,
        context,
      ]),
    ).toEqual([["Explore", "claude-opus-5-5", 1, 1_500]]);
    expect(parts.wakes?.map(({ kind, wakes }) => [kind, wakes])).toEqual([
      ["pull", 2],
      ["task", 1],
    ]);
    expect(parts.pullSpend?.map(({ pulls, joined, tokens }) => [pulls, joined, tokens])).toEqual([
      [2, 1, 6_000],
    ]);
  });

  it("spend-after-pull leaves out a thread whose harness records no prompts", () => {
    // Runs with since -1: the harness never said when the user prompted.
    const unbounded = queryTables(
      [
        {
          ...threadPart,
          harness: "codex",
          tally: {
            ...threadPart.tally,
            spend: [
              {
                ...threadPart.tally.spend![0]!,
                harness: "codex",
                runs: [t0 + 200, t0 + 400, 4, 4_000, 3_000, -1],
              },
            ],
          },
        },
      ],
      { since: "2026-11-09", until: "2026-11-30" },
      { pulls: [{ ...pull, harness: "codex", state: "merged", id: "t1", linkedAt: t0 + 100 }] },
    );
    expect(unbounded.runs[0]!.since).toBeNull();
    const answer = findQuery("spend-after-pull")!.run(unbounded, {});
    expect(answer.sections[0]!.rows).toEqual([]);
    expect(answer.coverage.map((each) => [each.matched, each.total])).toEqual([
      [1, 1],
      [1, 1],
      [0, 1],
    ]);
  });

  it("spend-after-pull counts the part of a run after the link", () => {
    const spanning = queryTables(
      [{ ...threadPart, tally: { ...threadPart.tally, spend: [threadPart.tally.spend![0]!] } }],
      { since: "2026-11-09", until: "2026-11-30" },
      { pulls: [{ ...pull, state: "merged", id: "t1", linkedAt: t0 + 30 }] },
    );
    const answer = findQuery("spend-after-pull")!.run(spanning, {});
    // Half of the first run, then all of the second.
    expect(answer.sections[0]!.rows[0]).toMatchObject({ tokens: 4_500 });
  });

  it("cost-per-merged-pull divides the thread's tokens by its merged pull requests", () => {
    const answer = findQuery("cost-per-merged-pull")!.run(threadTables, {});
    expect(answer.sections[0]!.rows).toEqual([
      {
        project: "brewery",
        model: "claude-opus-5-5",
        pulls: 2,
        merged: 1,
        joined: 1,
        tokens: 7_500,
        perMerged: 7_500,
        covered: "partial",
      },
    ]);
    expect(answer.coverage[0]).toMatchObject({ matched: 1, total: 2 });
  });

  it("cost-per-merged-pull gives no estimate when no pull request has tokens", () => {
    const unmatched = queryTables(
      [threadPart],
      { since: "2026-11-09", until: "2026-11-30" },
      {
        pulls: [{ ...pull, state: "merged" }],
      },
    );
    const answer = findQuery("cost-per-merged-pull")!.run(unmatched, {});
    expect(answer.sections[0]!.rows[0]).toMatchObject({
      merged: 1,
      joined: 0,
      tokens: null,
      perMerged: null,
      covered: "none",
    });
  });

  it("first-turn-context lists every thread's first request by entrypoint", () => {
    const answer = findQuery("first-turn-context")!.run(threadTables, {});
    expect(answer.sections[1]!.rows).toEqual([
      {
        harness: "Claude Code",
        via: "t3-code",
        threads: 2,
        median: 30_000,
        p90: 50_000,
        max: 50_000,
      },
    ]);
    expect(answer.sections[2]!.rows.map((row) => row.time)).toEqual([
      "2026-11-21T10:00Z",
      "2026-11-21T09:59Z",
    ]);
  });
});

describe("one thread's stats", () => {
  const counts = {
    requests: 2,
    input: 10,
    output: 1_000,
    reasoning: 0,
    cacheRead: 100_000,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    unsplit: 0,
    activeSeconds: 60,
  };
  const base = {
    harness: "claude-code",
    via: "t3-code",
    project: "brewery",
    model: "claude-opus-5-5",
  };
  const part: TallyPart = {
    harness: "claude-code",
    items: [],
    tally: {
      sessions: [],
      cells: [],
      usage: {
        sessions: [],
        tokens: [],
        titles: [
          { harness: "claude-code", id: "aaaaaaaaaaaaaaaa", title: "Improve Brewery Tests" },
          { harness: "claude-code", id: "bbbbbbbbbbbbbbbb", title: "Brewery Menu" },
        ],
        agents: [{ harness: "claude-code", id: "aaaaaaaaaaaaaaaa", agent: "w1", type: "Explore" }],
      },
      threadTokens: [
        { ...base, ...counts, day: "2026-11-21", id: "aaaaaaaaaaaaaaaa", first: t0, last: t0 + 60 },
        {
          ...base,
          ...counts,
          day: "2026-11-21",
          id: "aaaaaaaaaaaaaaaa",
          agent: "w1",
          first: t0 + 10,
          last: t0 + 90,
        },
        { ...base, ...counts, day: "2026-11-21", id: "bbbbbbbbbbbbbbbb", first: t0, last: t0 },
      ],
      threadCompactions: [
        {
          day: "2026-11-21",
          harness: "claude-code",
          id: "aaaaaaaaaaaaaaaa",
          thread: "main",
          compactions: 2,
          manual: 1,
        },
        {
          day: "2026-11-21",
          harness: "claude-code",
          id: "aaaaaaaaaaaaaaaa",
          thread: "subagent",
          agent: "w1",
          compactions: 3,
          manual: 0,
        },
        {
          day: "2026-11-21",
          harness: "claude-code",
          id: "aaaaaaaaaaaaaaaa",
          thread: "subagent",
          compactions: 1,
          manual: 0,
        },
      ],
      threadTools: [
        {
          day: "2026-11-21",
          harness: "claude-code",
          id: "aaaaaaaaaaaaaaaa",
          tool: "Bash",
          calls: 4,
          errors: 1,
        },
        {
          day: "2026-11-21",
          harness: "claude-code",
          id: "aaaaaaaaaaaaaaaa",
          agent: "w1",
          tool: "Bash",
          calls: 3,
          errors: 2,
        },
      ],
    },
  };
  const range = { since: "2026-11-09", until: "2026-11-30" };
  const threads = queryTables([part], range, {
    pulls: [{ ...pull, state: "merged", id: "aaaaaaaaaaaaaaaa", linkedAt: t0 }],
  });

  it("keeps every requested table and gives every named query the same answer", () => {
    const parts = [usagePart, part, threadPart];
    const stores = {
      pulls: [{ ...pull, state: "merged" as const, id: "t1", linkedAt: t0 + 100 }],
      threadLinks: [{ harness: part.harness, id: "t1", thread: "host" }],
    };
    const full = queryTables(parts, range, stores);
    for (const { key } of QUERY_TABLES) {
      expect(full[key].length, key).toBeGreaterThan(0);
      const selected = queryTables(parts, range, stores, new Set([key]));
      for (const { key: other } of QUERY_TABLES)
        expect(selected[other]).toEqual(key === other ? full[key] : []);
    }
    for (const query of queries) {
      const selected = queryTables(parts, range, stores, query.tables);
      const options = { splitAt: "2026-11-20" };
      expect(query.run(selected, options), query.id).toEqual(query.run(full, options));
    }
  });

  it("computes spans for a thread and a subagent with over 150,000 rows", () => {
    const row = threads.threadTokens[1]!;
    const threadTokens = Array.from({ length: 150_001 }, () => row);
    threadTokens[0] = { ...row, last: t0 + 200 };
    threadTokens[150_000] = { ...row, first: t0 - 1 };
    const stats = threadStats({ ...threads, threadTokens }, row);
    expect(stats.wallSeconds).toBe(201);
    expect(stats.subagents.rows[0]).toMatchObject({ first: t0 - 1, last: t0 + 200 });
  });

  it("builds token, run and thread rows with every column in order", () => {
    const rows = [tables.tokens[0], threadTables.runs.at(-1), threads.threadTokens[1]];
    expect(rows.map((row) => JSON.stringify(row))).toMatchInlineSnapshot(`
      [
        "{"day":"2026-11-10","harness":"claude-code","via":"cli","project":"~/work/site","thread":"main","model":"claude-opus-5-5","requests":1,"input":0,"output":1000000,"reasoning":0,"cacheRead":0,"cacheWrite":0,"cacheWrite5m":0,"cacheWrite1h":0,"unsplit":0,"activeSeconds":0,"usd":20}",
        "{"day":"2026-11-21","harness":"claude-code","via":"t3-code","project":"brewery","thread":"subagent","id":"t1","agent":"a1","agentType":"Explore","parent":null,"model":"claude-opus-5-5","first":1795255500,"last":1795255500,"requests":1,"tokens":2000,"context":1500,"since":null}",
        "{"day":"2026-11-21","harness":"claude-code","via":"t3-code","project":"brewery","thread":"subagent","id":"aaaaaaaaaaaaaaaa","agent":"w1","agentType":"Explore","parent":null,"model":"claude-opus-5-5","requests":2,"input":10,"output":1000,"reasoning":0,"cacheRead":100000,"cacheWrite":0,"cacheWrite5m":0,"cacheWrite1h":0,"unsplit":0,"activeSeconds":60,"first":1795255210,"last":1795255290,"usd":0.04004}",
      ]
    `);
  });

  it("rolls the T3 threads a thread opened, and theirs, into its delegates", () => {
    const codex: TallyPart = {
      harness: "codex",
      items: [],
      tally: {
        sessions: [],
        cells: [],
        threadTokens: [
          {
            ...base,
            ...counts,
            harness: "codex",
            day: "2026-11-21",
            id: "cccccccccccccccc",
            first: t0,
            last: t0 + 30,
          },
        ],
      },
    };
    const links = [
      { harness: "claude-code", id: "aaaaaaaaaaaaaaaa", thread: "t3-a", title: "Parent" },
      {
        harness: "codex",
        id: "cccccccccccccccc",
        thread: "t3-c",
        title: "Review",
        opener: "t3-a",
        relation: "subagent",
      },
      // The delegate's own delegate, on another harness.
      {
        harness: "claude-code",
        id: "bbbbbbbbbbbbbbbb",
        thread: "t3-b",
        opener: "t3-c",
        relation: "subagent",
      },
      {
        harness: "claude-code",
        id: "eeeeeeeeeeeeeeee",
        thread: "t3-e",
        opener: "t3-a",
        relation: "fork",
      },
      // Opened by the parent, but with nothing in the range.
      {
        harness: "codex",
        id: "dddddddddddddddd",
        thread: "t3-d",
        opener: "t3-a",
        relation: "subagent",
      },
    ] as const;
    const withFork: TallyPart = {
      ...part,
      tally: {
        ...part.tally,
        threadTokens: [
          ...part.tally.threadTokens!,
          { ...base, ...counts, day: "2026-11-21", id: "eeeeeeeeeeeeeeee", first: t0, last: t0 },
        ],
      },
    };
    const linked = queryTables([withFork, codex], range, { pulls: [], threadLinks: links });
    const selected = queryTables(
      [withFork, codex],
      range,
      { pulls: [], threadLinks: links },
      new Set([
        "threadTokens",
        "threadTools",
        "threadCompactions",
        "threadLinks",
        "titles",
        "wakes",
        "pulls",
      ]),
    );
    const match = { hash: "none", text: "aaaaaa" };
    expect(findThreads(selected, match)).toEqual(findThreads(linked, match));
    const root = { harness: "claude-code", id: "aaaaaaaaaaaaaaaa" };
    expect(threadStats(selected, root)).toEqual(threadStats(linked, root));
    expect(linked.threadLinks).toHaveLength(5);
    expect(linked.threadLinks.find((link) => link.id === "eeeeeeeeeeeeeeee")?.relation).toBe(
      "fork",
    );
    const stats = threadStats(linked, { harness: "claude-code", id: "aaaaaaaaaaaaaaaa" });
    expect(
      stats.delegates.map(({ harness, id, title, relation, depth, requests }) => ({
        harness,
        id,
        title,
        relation,
        depth,
        requests,
      })),
    ).toEqual([
      {
        harness: "codex",
        id: "cccccccccccccccc",
        title: "Review",
        relation: "subagent",
        depth: 1,
        requests: 2,
      },
      {
        harness: "claude-code",
        id: "bbbbbbbbbbbbbbbb",
        // A title the transcript gives wins.
        title: "Brewery Menu",
        relation: "subagent",
        depth: 2,
        requests: 2,
      },
    ]);
    const single = threadStats(
      {
        ...linked,
        threadLinks: linked.threadLinks.filter((link) => link.thread !== "t3-b"),
        titles: [{ harness: "claude-code", id: "cccccccccccccccc", title: "Another harness" }],
      },
      { harness: "claude-code", id: "aaaaaaaaaaaaaaaa" },
    );
    expect(single.delegates).toEqual([stats.delegates[0]]);
    // A second session on the same delegate can have the first title in the transcripts.
    const resumed = threadStats(
      {
        ...linked,
        threadLinks: linked.threadLinks.map((link) =>
          link.thread === "t3-e" ? { ...link, thread: "t3-c", relation: "subagent" } : link,
        ),
        titles: [
          { harness: "codex", id: "eeeeeeeeeeeeeeee", title: "Another harness" },
          { harness: "claude-code", id: "eeeeeeeeeeeeeeee", title: "First title" },
          { harness: "codex", id: "cccccccccccccccc", title: "Primary session" },
          ...linked.titles,
        ],
      },
      { harness: "claude-code", id: "aaaaaaaaaaaaaaaa" },
    );
    expect(resumed.delegates[0]).toMatchObject({ id: "cccccccccccccccc", title: "First title" });
    const delegated = stats.delegates.reduce((sum, each) => sum + each.usd, 0);
    expect(delegated).toBeGreaterThan(0);
    expect(stats.usdWithDelegates).toBeCloseTo(stats.totals.usd + delegated);
    const filter = { ...range, harnesses: ["claude-code"] };
    const stores = { pulls: [], threadLinks: links };
    const filtered = queryTables([withFork, codex], filter, stores);
    expect(filtered.threadLinks.every((link) => link.harness === "claude-code")).toBe(true);
    const traversable = queryTables(
      [withFork, codex],
      { ...filter, includeAllThreadLinks: true },
      stores,
    );
    const filteredStats = threadStats(traversable, {
      harness: "claude-code",
      id: "aaaaaaaaaaaaaaaa",
    });
    expect(filteredStats.delegates).toEqual([stats.delegates[1]]);
    expect(filteredStats.usdWithDelegates).toBeCloseTo(stats.totals.usd + stats.delegates[1]!.usd);
    const text = renderQuery(findQuery("spend-share")!, threadAnswer(stats, false), {
      tool: "loadsheet",
      range: "r",
    });
    expect(text).toContain("Delegates (2)");
    expect(text).toContain("USD with delegates");
    // A thread with no link, or no delegates, has none.
    expect(
      threadStats(threads, { harness: "claude-code", id: "aaaaaaaaaaaaaaaa" }).delegates,
    ).toEqual([]);
    expect(
      threadStats(linked, { harness: "codex", id: "cccccccccccccccc" }).delegates,
    ).toHaveLength(1);
  });

  it("counts a resumed delegate's shared rows once and keeps harnesses separate", () => {
    const root = { harness: "codex", id: "parent" };
    const child = { harness: "codex", thread: "work", opener: "root", relation: "subagent" };
    const row = { ...threads.threadTokens[0]!, harness: "codex", agent: null, requests: 1, usd: 1 };
    const stats = threadStats(
      {
        ...threads,
        threadLinks: [
          { ...root, thread: "root", opener: null, relation: null, title: null },
          { ...child, id: "agent", title: null },
          { ...child, id: "session", title: "Work" },
          { ...child, thread: "review", id: "session", harness: "claude-code", title: "Review" },
        ],
        threadTokens: [
          { ...row, id: "parent" },
          { ...row, id: "session", agent: "agent", model: "z" },
          { ...row, id: "session", model: "a" },
          { ...row, id: "session", harness: "claude-code", model: "b" },
        ],
      },
      root,
    );
    expect(stats.delegates).toMatchObject([
      { title: "Work", id: "session", idKind: "session", requests: 2, models: ["a", "z"] },
      { title: "Review", harness: "claude-code", requests: 1, models: ["b"] },
    ]);
    expect(stats.usdWithDelegates).toBe(4);
  });

  it("shows native delegate agent IDs without charging unrelated forks", () => {
    const native: TallyPart = {
      harness: "codex",
      items: [],
      tally: {
        sessions: [],
        cells: [],
        threadTokens: [
          {
            ...base,
            ...counts,
            harness: "codex",
            day: "2026-11-21",
            id: "parent",
            first: t0,
            last: t0,
          },
          {
            ...base,
            ...counts,
            harness: "codex",
            day: "2026-11-21",
            id: "parent",
            agent: "child",
            first: t0,
            last: t0,
          },
          {
            ...base,
            ...counts,
            harness: "codex",
            day: "2026-11-21",
            id: "child",
            agent: "unlinked-fork",
            first: t0,
            last: t0,
          },
        ],
      },
    };
    const linked = queryTables([native], range, {
      pulls: [],
      threadLinks: [
        { harness: "codex", id: "parent", thread: "t3-parent" },
        {
          harness: "codex",
          id: "child",
          thread: "t3-child",
          opener: "t3-parent",
          relation: "subagent",
        },
      ],
    });
    const stats = threadStats(linked, { harness: "codex", id: "parent" });
    expect(stats.delegates).toMatchObject([{ id: "child", idKind: "agent", requests: 2 }]);
    expect(stats.usdWithDelegates).toBe(stats.totals.usd);
    expect(
      threadAnswer(stats, false).sections.find(({ title }) => title === "Delegates (1)")?.rows,
    ).toMatchObject([{ name: "agent:child (no title)" }]);
  });

  it("distinguishes untracked compactions from a measured zero", () => {
    expect(
      threadStats(threads, { harness: "claude-code", id: "bbbbbbbbbbbbbbbb" }).compactions,
    ).toEqual({ main: 0, subagent: 0, manual: 0 });
    const unknown = {
      ...threads,
      threadTokens: threads.threadTokens.map((token) => ({ ...token, harness: "copilot" })),
    };
    const stats = threadStats(unknown, { harness: "copilot", id: "aaaaaaaaaaaaaaaa" });
    expect(stats.compactions).toBeNull();
    expect(threadAnswer(stats, false).sections[0]?.rows).toContainEqual({
      name: "Compactions",
      value: "Not tracked",
    });
  });

  it("finds a thread by the hash of its id, an id prefix or a part of its title", () => {
    const ids = (text: string, hash = "no-such-hash") =>
      findThreads(threads, { hash, text }).map((thread) => thread.id);
    expect(ids("typed id", "bbbbbbbbbbbbbbbb")).toEqual(["bbbbbbbbbbbbbbbb"]);
    expect(ids("aaaaaa", "bbbbbbbbbbbbbbbb")).toEqual(["bbbbbbbbbbbbbbbb"]);
    expect(ids("AAAAAA")).toEqual(["aaaaaaaaaaaaaaaa"]);
    // Under 6 characters an id is no prefix, so it reads as part of a title.
    expect(ids("aaaaa")).toEqual([]);
    expect(ids("IMPROVE")).toEqual(["aaaaaaaaaaaaaaaa"]);
    expect(ids("brewery")).toEqual(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]);
    expect(ids("nothing")).toEqual([]);
  });

  it("aggregates matches by harness in token order and uses the last title", () => {
    const id = "abcdef123456";
    const row = {
      ...threads.threadTokens[0]!,
      id,
      harness: "codex",
      usd: 1,
      requests: 1,
      last: 10,
    };
    const other = { ...row, harness: "claude-code", usd: 2 };
    const tables = {
      threadTokens: [row, other, { ...row, project: "later", last: 20 }],
      titles: [
        { harness: other.harness, id, title: "Debug build" },
        { harness: row.harness, id, title: "Debug logs" },
        { harness: row.harness, id, title: "Build logs" },
        { harness: row.harness, id: "absent", title: "Build" },
      ],
    };
    const exact = findThreads(tables, { hash: id, text: "debug" });
    expect(exact).toMatchObject([
      {
        harness: row.harness,
        title: "Build logs",
        project: row.project,
        usd: 2,
        requests: 2,
        last: 20,
      },
      { harness: other.harness, title: "Debug build", usd: 2, requests: 1 },
    ]);
    const search = (text: string) => findThreads(tables, { hash: "missing", text });
    expect(search("ABCDEF")).toStrictEqual(exact);
    expect(search("BUILD")).toStrictEqual(exact);
    expect(search("debug")).toStrictEqual([exact[1]]);
  });

  it("prefers store titles without replacing a title from a different harness", () => {
    const id = "aaaaaaaaaaaaaaaa";
    const title = { harness: "claude-code", id, title: "Renamed Brewery Tests" };
    const other = { harness: "codex", id, title: "Codex thread" };
    const stores = { pulls: [], titles: [title, other] };
    const all = queryTables([part], range, stores);
    expect(all.titles.filter((row) => row.id === id)).toEqual([title, other]);
    const filtered = queryTables([part], { ...range, harnesses: ["claude-code"] }, stores);
    expect(filtered.titles.filter((row) => row.id === id)).toEqual([title]);
  });

  it("totals the thread and splits its subagents, tools and links", () => {
    const stats = threadStats(threads, { harness: "claude-code", id: "aaaaaaaaaaaaaaaa" });
    expect(stats.title).toBe("Improve Brewery Tests");
    expect(stats.totals).toMatchObject({ requests: 4, output: 2_000, cacheRead: 200_000 });
    expect(stats.totals.cacheHitRate).toBeCloseTo(200_000 / 200_020);
    expect(stats.first).toBe(t0);
    expect(stats.last).toBe(t0 + 90);
    expect(stats.models.map((each) => each.thread)).toEqual(["main", "subagent"]);
    expect(stats.subagents.count).toBe(1);
    expect(stats.subagents.rows[0]).toMatchObject({ agent: "w1", type: "Explore" });
    expect(stats.tools).toMatchObject({ total: 7, main: 4, subagent: 3, errors: 3 });
    expect(stats.tools.rows[0]).toMatchObject({ tool: "Bash", errors: 3 });
    expect(stats.pulls).toEqual({ merged: 1 });
    expect(stats.compactions).toEqual({ main: 2, subagent: 4, manual: 1 });
    const text = renderQuery(findQuery("spend-share")!, threadAnswer(stats, false), {
      tool: "loadsheet",
      range: "r",
    });
    expect(text).toContain("Subagents (1)");
    expect(text).toContain("Bash");
    expect(text).toContain("2 main, 4 in subagents, 1 manual");
    expect(text).toContain("errors");
  });

  it("keeps long MCP tool names distinct next to their error counts", () => {
    const stats = threadStats(threads, { harness: "claude-code", id: "aaaaaaaaaaaaaaaa" });
    stats.tools.rows = [
      { tool: "mcp:t3-code/t3_background_start", main: 2, subagent: 0, errors: 2 },
      { tool: "mcp:t3-code/t3_background_wait", main: 2, subagent: 0, errors: 0 },
    ];
    const text = renderQuery(findQuery("spend-share")!, threadAnswer(stats, false), {
      tool: "loadsheet",
      range: "r",
    });
    expect(text).toMatch(/mcp:t3-code\/t3_background_start +2 +0 +2\n/u);
    expect(text).toMatch(/mcp:t3-code\/t3_background_wait +2 +0 +0\n/u);
  });

  it("indexes subagent metadata across runs and threadTokens and tracks UTC days across boundaries", () => {
    const nextDay = t0 + 86_400;
    const multiPart: TallyPart = {
      harness: "claude-code",
      items: [],
      tally: {
        sessions: [],
        cells: [],
        usage: {
          sessions: [],
          tokens: [],
          agents: [
            { harness: "claude-code", id: "t1", agent: "a1", type: "Explore" },
            { harness: "claude-code", id: "t1", agent: "a2", type: "Plan" },
            { harness: "codex", id: "t1", agent: "a1", type: "OtherHarness" },
          ],
          agentTree: [
            { harness: "claude-code", id: "t1", agent: "a2", parent: "a1" },
            { harness: "claude-code", id: "t1", agent: "a3", parent: "a2" },
            // Later entry without parent clears an earlier parent for the same agent.
            { harness: "claude-code", id: "t1", agent: "a4", parent: "a1" },
            { harness: "claude-code", id: "t1", agent: "a4" },
          ],
        },
        spend: [
          {
            harness: "claude-code",
            id: "t1",
            via: "t3-code",
            project: "brewery",
            model: "claude-opus-5-5",
            runs: [
              t0,
              t0 + 10,
              1,
              100,
              80,
              t0 - 5,
              nextDay,
              nextDay + 10,
              2,
              200,
              160,
              nextDay - 5,
              t0 + 20,
              t0 + 30,
              1,
              150,
              120,
              -1,
            ],
          },
          {
            harness: "claude-code",
            id: "t1",
            agent: "a2",
            via: "t3-code",
            project: "brewery",
            model: "claude-opus-5-5",
            runs: [t0, t0 + 10, 1, 50, 40, 0],
          },
        ],
        threadTokens: [
          { ...base, ...counts, day: "2026-11-21", id: "t1", first: t0, last: t0 + 10 },
          { ...base, ...counts, day: "2026-11-21", id: "t1", agent: "a1", first: t0, last: t0 },
          { ...base, ...counts, day: "2026-11-21", id: "t1", agent: "a2", first: t0, last: t0 },
          { ...base, ...counts, day: "2026-11-21", id: "t1", agent: "a3", first: t0, last: t0 },
          { ...base, ...counts, day: "2026-11-21", id: "t1", agent: "a4", first: t0, last: t0 },
        ],
      },
    };
    const built = queryTables([multiPart], { since: "2026-11-21", until: "2026-11-22" });
    expect(
      built.runs.map((r) => [r.day, r.thread, r.agent, r.agentType, r.parent, r.since]),
    ).toEqual([
      ["2026-11-21", "main", null, null, null, t0 - 5],
      ["2026-11-22", "main", null, null, null, nextDay - 5],
      ["2026-11-21", "main", null, null, null, null],
      ["2026-11-21", "subagent", "a2", "Plan", "a1", null],
    ]);
    expect(built.threadTokens.map((r) => [r.thread, r.agent, r.agentType, r.parent])).toEqual([
      ["main", null, null, null],
      ["subagent", "a1", "Explore", null],
      ["subagent", "a2", "Plan", "a1"],
      ["subagent", "a3", null, "a2"],
      ["subagent", "a4", null, null],
    ]);
  });

  it("distinguishes untracked tool errors from a measured zero", () => {
    const id = "aaaaaaaaaaaaaaaa";
    const claude = threadStats(threads, { harness: "claude-code", id });
    const codex = threadStats(
      {
        ...threads,
        threadTokens: threads.threadTokens.map((row) => ({ ...row, harness: "codex" })),
        threadTools: threads.threadTools.map((row) => ({ ...row, harness: "codex", errors: 0 })),
      },
      { harness: "codex", id },
    );
    expect(claude.tools.errorsTracked).toBe(true);
    expect(codex.tools).toMatchObject({ errors: 0, errorsTracked: false });
    const answer = threadAnswer(codex, false);
    expect(answer.notes).toContain("Tool errors are tracked for Claude Code only.");
    expect(
      answer.sections.find(({ title }) => title.startsWith("Tools"))?.rows[0]?.errors,
    ).toBeNull();
  });

  it("preserves title insertion order when store titles interleave and overwrite", () => {
    const built = queryTables(
      [
        {
          ...part,
          tally: {
            ...part.tally,
            usage: {
              sessions: [],
              tokens: [],
              titles: [
                { harness: "claude-code", id: "t1", title: "Original 1" },
                { harness: "claude-code", id: "t2", title: "Original 2" },
              ],
            },
          },
        },
      ],
      range,
      {
        pulls: [],
        titles: [
          { harness: "codex", id: "c1", title: "Codex 1" },
          { harness: "claude-code", id: "t1", title: "Updated 1" },
          { harness: "claude-code", id: "t3", title: "Added 3" },
        ],
      },
    );
    expect(built.titles).toEqual([
      { harness: "claude-code", id: "t1", title: "Updated 1" },
      { harness: "claude-code", id: "t2", title: "Original 2" },
      { harness: "codex", id: "c1", title: "Codex 1" },
      { harness: "claude-code", id: "t3", title: "Added 3" },
    ]);
  });

  it("handles empty wakes, multi-harness wakes, zero-token pulls, and tied first-turn timestamps", () => {
    const wakesQuery = findQuery("wakes")!;
    expect(wakesQuery.run({ ...threadTables, wakes: [] }, {}).coverage[0]).toMatchObject({
      matched: 0,
      total: 0,
    });
    const multiHarnessWakes = wakesQuery.run(
      {
        ...threadTables,
        runs: [...threadTables.runs, { ...threadTables.runs[0]!, harness: "codex", id: "t1" }],
        wakes: [
          { ...threadTables.wakes[0]!, harness: "claude-code", id: "t1" },
          { ...threadTables.wakes[0]!, harness: "codex", id: "t1" },
          { ...threadTables.wakes[0]!, harness: "codex", id: "missing" },
        ],
      },
      {},
    );
    expect(multiHarnessWakes.coverage[0]).toMatchObject({ matched: 2, total: 3 });

    const costPullQuery = findQuery("cost-per-merged-pull")!;
    expect(costPullQuery.run({ ...threadTables, pulls: [] }, {}).coverage[0]).toMatchObject({
      matched: 0,
      total: 0,
    });
    const zeroTokenPull = costPullQuery.run(
      {
        ...threadTables,
        runs: [{ ...threadTables.runs[0]!, tokens: 0 }],
        pulls: [{ ...threadTables.pulls[0]!, state: "merged", thread: "t1" }],
      },
      {},
    );
    expect(zeroTokenPull.sections[0]!.rows[0]).toMatchObject({
      joined: 1,
      tokens: 0,
      perMerged: 0,
      covered: "full",
    });

    // 15 first turns with tied timestamps: keeps the first 12 in stable order.
    const firstTurnQuery = findQuery("first-turn-context")!;
    const baseTurn = threadTables.firstTurns[0]!;
    const tied = Array.from({ length: 15 }, (_, index) => ({
      ...baseTurn,
      id: `ft-${index}`,
      at: index < 14 ? t0 + 60 : t0 + 120,
      time: index < 14 ? "2026-11-21T10:01Z" : "2026-11-21T10:02Z",
      tokens: 1000 + index,
    }));
    const latest = firstTurnQuery.run({ ...threadTables, firstTurns: tied }, {}).sections[2]!.rows;
    expect(latest).toHaveLength(12);
    expect(latest.map((row) => row.tokens)).toEqual([
      1014, 1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010,
    ]);
  });
});
