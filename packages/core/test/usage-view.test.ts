import { readFileSync } from "node:fs";
import {
  parseReport,
  type Finding,
  type Report,
  type UsagePullCell,
  type UsageSessionCell,
  type UsageThreadCell,
  type UsageTokenCell,
} from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import {
  pullRange,
  pullTotals,
  renderUsage,
  sumUsage,
  threadTotals,
  unreadUsageStores,
  usageRange,
  usageTotals,
} from "../src/index.ts";

const fleet = parseReport(
  JSON.parse(
    readFileSync(new URL("../../../examples/report.example.json", import.meta.url), "utf8"),
  ),
);

const sessions = (
  project: string,
  count: number,
  compacted = 0,
  thread: "main" | "subagent" = "main",
): UsageSessionCell => ({
  day: "2026-11-20",
  harness: "claude-code",
  via: "cli",
  project,
  thread,
  sessions: count,
  compacted,
  compactions: compacted,
  manualCompactions: 0,
});

const tokens = (project: string, input: number, harness = "claude-code"): UsageTokenCell => ({
  day: "2026-11-20",
  harness,
  via: "cli",
  project,
  thread: "main",
  model: "m",
  requests: 1,
  input,
  output: 10,
  reasoning: 0,
  cacheRead: 100,
  cacheWrite: 50,
  cacheWrite5m: 50,
  cacheWrite1h: 0,
  cacheRewrite: 0,
});

/** The example Report with its usage and findings replaced. */
const withUsage = (usage: Report["usage"], findings: Finding[] = []): Report => ({
  ...fleet,
  findings,
  ...(usage ? { usage } : { usage: undefined }),
});

const pulls = (
  model: string,
  counts: Partial<UsagePullCell>,
  harness = "claude-code",
): UsagePullCell => ({
  day: "2026-11-20",
  harness,
  via: "t3-code",
  project: "acme/app",
  model,
  pulls: 0,
  merged: 0,
  closed: 0,
  open: 0,
  stale: 0,
  mergeSeconds: 0,
  mergedIn1h: 0,
  mergedIn1d: 0,
  checked: 0,
  checkedMerged: 0,
  commits: 0,
  commitsAfterOpen: 0,
  oneShot: 0,
  ...counts,
});

describe("pull requests", () => {
  const usage = {
    sessions: [sessions("acme/app", 3)],
    tokens: [tokens("acme/app", 1000)],
    pulls: [
      pulls("claude-x", {
        pulls: 10,
        merged: 8,
        open: 2,
        mergedIn1d: 6,
        checked: 10,
        checkedMerged: 8,
        commits: 30,
        commitsAfterOpen: 5,
        oneShot: 6,
      }),
      pulls("claude-x", {
        day: "2026-11-21",
        pulls: 2,
        merged: 2,
        mergedIn1d: 2,
        checked: 2,
        checkedMerged: 2,
        commits: 4,
        commitsAfterOpen: 1,
        oneShot: 1,
      }),
      pulls("gpt-z", { pulls: 4, merged: 1, closed: 1, open: 2, stale: 2, mergedIn1d: 1 }, "codex"),
    ],
  };

  it("sum by model and by harness, across days and machines", () => {
    const totals = pullTotals(sumUsage([usage, usage]))!;
    expect(totals.all).toMatchObject({ pulls: 32, merged: 22, stale: 4, oneShot: 14 });
    expect(totals.models.map((row) => [row.name, row.pulls, row.harnesses])).toEqual([
      ["claude-x", 24, ["claude-code"]],
      ["gpt-z", 8, ["codex"]],
    ]);
    expect(totals.harnesses.map((row) => row.name)).toEqual(["claude-code", "codex"]);
    expect(pullTotals({ sessions: [], tokens: [] })).toBeUndefined();
  });

  it("sums every counter and orders tied models and their harnesses by name", () => {
    const counts = {
      pulls: 10,
      merged: 6,
      closed: 3,
      open: 1,
      stale: 1,
      mergeSeconds: 700,
      mergedIn1h: 2,
      mergedIn1d: 4,
      checked: 9,
      checkedMerged: 5,
      commits: 12,
      commitsAfterOpen: 3,
      oneShot: 2,
    };
    const cells = ["z", "a"].flatMap((model) => [
      pulls(model, counts, "codex"),
      pulls(model, counts),
    ]);
    const totals = pullTotals({ ...usage, pulls: cells })!;
    const expected = (name: string, n: number, harnesses = ["claude-code", "codex"]) => ({
      name,
      harnesses,
      ...Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, value * n])),
    });
    expect(totals).toEqual({
      all: expected("all", 4),
      models: [expected("a", 2), expected("z", 2)],
      harnesses: [expected("claude-code", 2, ["claude-code"]), expected("codex", 2, ["codex"])],
    });
    expect(pullTotals({ ...usage, pulls: [pulls("a", {})] })).toBeUndefined();
  });

  it("list each model's merges, follow-up commits and one-shot share, and how to check stale ones", () => {
    const text = renderUsage(withUsage(usage));
    const block = text.slice(text.indexOf("Pull requests"), text.indexOf("Settings"));
    const lines = block.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^Pull requests +opened +merged +in a day +follow-ups +one-shot$/u);
    expect(lines[1]).toMatch(/^  claude-x +12 +10 +83% +80% +0\.5 +70%$/u);
    expect(lines[2]).toMatch(/^  gpt-z +4 +1 +25% +100% +– +–$/u);
    expect(lines[3]).toMatch(/^  all +16 +11 +69% +82% +0\.5 +70%$/u);
    expect(block).toContain(
      "2 open PRs not seen in a week; run `loadsheet usage --github` to check.",
    );
    for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });

  it("are dated by the days they were opened, apart from the sessions' days", () => {
    const later = { ...usage, pulls: usage.pulls.map((cell) => ({ ...cell, day: "2026-12-02" })) };
    expect(usageRange(later)).toBe("on 2026-11-20");
    expect(pullRange(later)).toBe("on 2026-12-02");
    expect(pullRange(usage)).toBe("2026-11-20 to 2026-11-21");
    expect(pullRange({ sessions: [], tokens: [], pulls: [pulls("m", {})] })).toBeUndefined();
  });

  it("still list when no session or token falls in the days they were opened", () => {
    const text = renderUsage(
      withUsage({
        sessions: [],
        tokens: [],
        pulls: usage.pulls.map((c) => ({ ...c, day: "2026-12-02" })),
      }),
    );
    expect(text).toContain("Pull requests agents opened, on 2026-12-02,");
    expect(text).toMatch(/^  claude-x +12 +10 /mu);
    expect(text).not.toContain("nothing to count");
    expect(text).not.toContain("Totals");
    expect(text).not.toContain("undefined");
    for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });

  it("are left out of a Report without them", () => {
    const text = renderUsage(withUsage({ sessions: usage.sessions, tokens: usage.tokens }));
    expect(text).not.toContain("Pull requests");
  });
});

describe("usageTotals", () => {
  it("folds every folder that is no repository into one row, and shares sum to 100", () => {
    const totals = usageTotals({
      sessions: [
        sessions("acme/app", 2, 1),
        sessions("acme/site", 1),
        sessions("~/notes", 1),
        sessions("/srv/tools", 1),
        sessions("unknown", 1),
        sessions("acme/app", 3, 0, "subagent"),
      ],
      tokens: [
        tokens("acme/app", 840),
        tokens("acme/site", 140),
        tokens("~/notes", 40),
        tokens("/srv/tools", 40),
        tokens("unknown", 40),
        tokens("other/x", 40, "codex"),
      ],
    });
    // Each token cell adds 10 output, 100 cache read and 50 cache write to its input.
    expect(totals.all).toMatchObject({ sessions: 6, compacted: 1, tokens: 2100 });
    expect(totals.subagentSessions).toBe(3);
    // 61.9%, 28.6% and 9.5%: the two largest remainders round up.
    expect(totals.orgs.map((row) => [row.name, row.sessions, row.tokens, row.share])).toEqual([
      ["acme", 3, 1300, 62],
      ["no repository", 3, 600, 29],
      ["other", 0, 200, 9],
    ]);
    for (const rows of [totals.orgs, totals.projects, totals.harnesses])
      expect(rows.reduce((n, row) => n + row.share, 0)).toBe(100);
    expect(totals.projects.map((row) => row.name)).toEqual([
      "acme/app",
      "no repository",
      "acme/site",
      "other/x",
    ]);
  });

  it("totals include unsplit", () => {
    const unsplit = { ...tokens("other/x", 0, "codex"), output: 0, cacheRead: 0, cacheWrite: 0 };
    const usage = {
      sessions: [],
      tokens: [tokens("acme/app", 40), { ...unsplit, cacheWrite5m: 0, unsplit: 800 }],
    };
    const totals = usageTotals(usage);
    expect(totals.all.tokens).toBe(1000);
    expect(totals.harnesses.map((row) => [row.name, row.tokens, row.share])).toEqual([
      ["codex", 800, 80],
      ["claude-code", 200, 20],
    ]);
    // Summed over machines, the counter adds up like the others.
    expect(sumUsage([usage, usage])!.tokens.map((cell) => cell.unsplit)).toEqual([undefined, 1600]);
  });

  it("adds the length, tone and active-time counters across machines, a cell's array its own", () => {
    const where = { day: "2026-11-20", harness: "codex", via: "cli", project: "acme/app" } as const;
    const turn = {
      ...where,
      thread: "main" as const,
      turns: 2,
      interrupted: 0,
      timed: 2,
      durationMs: 90_000,
      toolCalls: 0,
      withSubagents: 0,
      longer: [2, 1, 0, 0, 0, 0, 0, 0, 0, 0],
      spoke: 2,
      yelled: 1,
    };
    const usage = {
      sessions: [
        {
          ...where,
          thread: "main" as const,
          sessions: 1,
          compacted: 0,
          compactions: 0,
          manualCompactions: 0,
          spoke: 1,
          yelled: 1,
        },
      ],
      tokens: [],
      turns: [turn],
      hours: [
        {
          day: where.day,
          hour: 9,
          harness: "codex",
          thread: "main" as const,
          requests: 1,
          turns: 1,
          activeSeconds: 60,
        },
      ],
    };
    const summed = sumUsage([usage, usage])!;
    expect(summed.turns![0]).toMatchObject({
      turns: 4,
      longer: [4, 2, 0, 0, 0, 0, 0, 0, 0, 0],
      spoke: 4,
      yelled: 2,
    });
    expect(summed.sessions[0]).toMatchObject({ spoke: 2, yelled: 2 });
    expect(summed.hours![0]!.activeSeconds).toBe(120);
    expect(turn.longer).toEqual([2, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("counts nothing for a Report without usage", () => {
    expect(usageTotals(undefined).all).toMatchObject({ sessions: 0, tokens: 0 });
  });
});

describe("renderUsage", () => {
  it("lists the top 10 projects, then one line for the rest", () => {
    const projects = Array.from({ length: 13 }, (_, i) => `org-${i % 3}/repo-${i}`);
    const text = renderUsage(
      withUsage({
        sessions: projects.map((project) => sessions(project, 1)),
        tokens: projects.map((project, i) => tokens(project, 1000 * (20 - i))),
      }),
    );
    const block = text.slice(text.indexOf("Projects"), text.indexOf("Settings"));
    expect(block.trim().split("\n")).toHaveLength(12);
    expect(block).toContain("org-0/repo-0");
    expect(block).not.toContain("repo-10");
    expect(block).toMatch(/\+ 3 more projects +3 +0 +0% /u);
    for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });

  it("says where the prompt cache's lifetime comes from, and lists no fixes when none concern usage", () => {
    const text = renderUsage(withUsage({ sessions: [sessions("acme/app", 1)], tokens: [] }));
    expect(text).toContain("Settings\n  Claude Code  prompt cache      5 minutes\n");
    expect(text).toContain("transcripts kept  30 days\n");
    expect(text).not.toContain("Fixes");
    expect(text).toContain("on 2 machines");
    expect(text).toContain("not read: mini");
  });

  it("says on which day 5-minute cache writes stopped", () => {
    const day = (date: string, write5m: number, write1h: number): UsageTokenCell => ({
      ...tokens("acme/app", 1),
      day: date,
      cacheWrite: write5m + write1h,
      cacheWrite5m: write5m,
      cacheWrite1h: write1h,
    });
    const text = renderUsage(
      withUsage({
        sessions: [sessions("acme/app", 1)],
        tokens: [
          day("2026-11-17", 2e6, 0),
          day("2026-11-18", 0, 2e6),
          day("2026-11-19", 0, 2e6),
          day("2026-11-20", 0, 2e6),
        ],
      }),
    );
    expect(text).toMatch(/prompt cache +5 minutes\n +5-minute writes stopped 2026-11-18\n/);
  });

  it("lists the findings that concern usage with their fixes", () => {
    const finding = {
      id: "cache-ttl:claude-code",
      rule: "cache-ttl",
      level: "warn",
      where: [{ machine: "laptop", harness: "claude-code" }],
      evidence: {},
      fixes: [
        {
          machine: "laptop",
          action: "set",
          path: "~/.claude/settings.json",
          set: { key: "promptCacheTtl", value: "1h" },
        },
      ],
    } as unknown as Finding;
    const report = withUsage({ sessions: [sessions("acme/app", 1)], tokens: [] }, [finding]);
    const text = renderUsage(report);
    expect(text).toContain(
      'Fixes\n  fix     consider keeping the prompt cache 1 hour\n          ~/.claude/settings.json  promptCacheTtl = "1h"\n',
    );
    expect(text).toContain("Apply fixes    ask your agent to run npx loadsheet --json --fleet");
    expect(renderUsage(report, { fleetFlag: "--fleet=box,tag:servers" })).toContain(
      "Apply fixes    ask your agent to run npx loadsheet --json --fleet=box,tag:servers",
    );
  });

  it("usage view prints the range from the cells", () => {
    const text = renderUsage(
      withUsage({
        sessions: [{ ...sessions("acme/app", 1), day: "2026-08-03" }, sessions("acme/app", 1)],
        tokens: [{ ...tokens("acme/app", 1000), day: "2026-11-21" }],
      }),
    );
    expect(text).toContain(
      "\nSessions, compactions and tokens, 2026-08-03 to 2026-11-21, on 2 machines.\n",
    );
    expect(text).not.toContain("last 30 days");
    expect(renderUsage(withUsage({ sessions: [sessions("acme/app", 1)], tokens: [] }))).toContain(
      "Sessions, compactions and tokens, on 2026-11-20, on 2 machines.",
    );
    // Bounded by `loadsheet usage --days`, an empty history says so.
    const bounded = withUsage(undefined);
    bounded.config = { ...bounded.config, usageWindow: 7 };
    expect(renderUsage(bounded)).toContain("No session in the last 7 days on 2 machines said");
    expect(renderUsage(withUsage(undefined))).toContain("No session on 2 machines said");
  });

  it("says where a harness's older days came from and what they lack", () => {
    const report = withUsage({
      sessions: [sessions("acme/app", 1)],
      tokens: [tokens("acme/app", 1000), tokens("acme/app", 1000, "codex")],
    });
    const backfill = (store: string) => [
      { store, firstDay: "2026-08-01", lastDay: "2026-10-01", sessions: 3 },
    ];
    report.coverage = report.coverage.map((row) =>
      row.harness === "claude-code"
        ? { ...row, backfill: backfill("statev2.sqlite") }
        : row.harness === "codex"
          ? { ...row, backfill: backfill("codex-state") }
          : row,
    );
    const text = renderUsage(report);
    expect(text).toMatch(/transcripts kept  30 days; older days: T3 Code, no compactions\n/u);
    expect(text).toMatch(
      /auto-compact +Codex's default limit\n {33}older days: T3 Code or state db, no compactions\n/u,
    );
    expect(text).toContain("state-only sessions have no token counts");
    for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });

  it("says there is nothing to count without usage", () => {
    expect(renderUsage(withUsage(undefined))).toContain("nothing to count yet");
  });

  it("distinguishes unread stores from empty and complete histories", () => {
    const coverage = [{ ...fleet.coverage[0]!, unread: ["opencode.db"] }];
    for (const usage of [undefined, { sessions: [sessions("acme/app", 1)], tokens: [] }]) {
      const text = renderUsage({ ...withUsage(usage), coverage });
      expect(text).toContain("Usage is incomplete");
      expect(text).toContain("opencode.db");
      expect(text).not.toContain("nothing to count");
    }
  });

  it("warns only about unread stores that could contribute to the selected entrypoints", () => {
    const report = withUsage(undefined);
    const row = fleet.coverage[0]!;
    report.coverage = [
      { ...row, harness: "opencode", unread: ["opencode.db"] },
      { ...row, harness: "t3-code", unread: ["statev2.sqlite"] },
      { ...row, harness: "paseo", unread: ["paseo-agents"] },
    ];
    report.config = { ...report.config, via: { include: [], exclude: ["t3-code", "paseo"] } };
    expect(unreadUsageStores(report)).toEqual(["opencode.db"]);
    report.config.via = { include: ["t3-code"], exclude: [] };
    expect(unreadUsageStores(report)).toEqual(["statev2.sqlite"]);
    report.config.via = { include: ["paseo"], exclude: [] };
    expect(unreadUsageStores(report)).toEqual(["opencode.db", "paseo-agents"]);
    report.config.via = { include: ["t3-code"], exclude: [] };
    report.config.via.exclude = ["t3-code"];
    expect(unreadUsageStores(report)).toEqual([]);
    expect(renderUsage(report)).toContain("nothing to count yet");
    report.coverage[1]!.unread!.push("unknown.sqlite");
    expect(unreadUsageStores(report)).toEqual(["unknown.sqlite"]);
  });

  it("renders an unrecognized harness that has a name inherited by ordinary objects", () => {
    const session = { ...sessions("acme/app", 1), harness: "constructor", via: "paseo" };
    expect(renderUsage(withUsage({ sessions: [session], tokens: [] }))).toContain("constructor");
  });
});

const thread = (
  id: string,
  tokens: number,
  day = "2026-11-20",
  project = "acme/app",
  harness = "claude-code",
): UsageThreadCell => ({ day, harness, via: "cli", project, id, requests: 1, tokens });

describe("threads", () => {
  it("keeps the last title on tied keys across uneven scans", () => {
    const scans = [1, 2, 3, 4, 5].map((i) => ({
      sessions: [],
      tokens: [],
      threads: [thread("a", i), thread(String.fromCharCode(97 + i), i)],
      titles: [{ harness: "claude-code", id: "a", title: String(i) }],
    }));
    const usage = sumUsage(scans)!;
    expect(usage.titles).toEqual(scans[4]!.titles);
    expect(usage.threads?.map(({ id, tokens }) => [id, tokens])).toEqual([
      ["a", 15],
      ["b", 1],
      ["c", 2],
      ["d", 3],
      ["e", 4],
      ["f", 5],
    ]);
  });

  it("restarts a late out-of-order merge without double counting or changing its inputs", () => {
    for (const count of [1, 2, 5]) {
      const scans = Array.from({ length: count }, () => ({
        sessions: [sessions("a", 1), sessions("b", 2), sessions("c", 3)],
        tokens: [],
      }));
      scans.at(-1)!.sessions.push(sessions("a", 4));
      const original = structuredClone(scans);
      expect(sumUsage(scans)?.sessions).toEqual([
        sessions("a", count + 4),
        sessions("b", 2 * count),
        sessions("c", 3 * count),
      ]);
      expect(scans).toEqual(original);
    }
  });

  it("keeps single-project totals and splits tied projects across interleaved harnesses", () => {
    const totals = threadTotals({
      sessions: [],
      tokens: [],
      threads: [
        thread("a", 30, "2026-11-22", "z/app"),
        thread("a", 12, "2026-11-22", "z/app", "codex"),
        thread("a", 10, "2026-11-21", "a/app"),
        thread("a", 20, "2026-11-20", "z/app"),
        thread("a", 40, "2026-11-23", "a/app"),
        thread("a", 8, "2026-11-21", "z/app", "codex"),
      ],
      titles: [
        { harness: "codex", id: "a", title: "First" },
        { harness: "codex", id: "a", title: "Last" },
      ],
    });
    expect(totals).toStrictEqual([
      {
        harness: "claude-code",
        id: "a",
        project: "a/app",
        firstDay: "2026-11-20",
        lastDay: "2026-11-23",
        requests: 4,
        tokens: 100,
      },
      {
        harness: "codex",
        id: "a",
        title: "Last",
        project: "z/app",
        firstDay: "2026-11-21",
        lastDay: "2026-11-22",
        requests: 2,
        tokens: 20,
      },
    ]);
  });

  it("sums a thread over its days and projects, names it, and lists the heaviest first", () => {
    const totals = threadTotals({
      sessions: [],
      tokens: [],
      threads: [
        thread("a", 100, "2026-11-20"),
        thread("a", 300, "2026-11-22", "~/notes"),
        thread("b", 1000),
        thread("a", 50, "2026-11-21", "acme/app", "codex"),
      ],
      titles: [{ harness: "claude-code", id: "a", title: "Fix the build" }],
    });
    expect(totals).toEqual([
      {
        harness: "claude-code",
        id: "b",
        project: "acme/app",
        firstDay: "2026-11-20",
        lastDay: "2026-11-20",
        requests: 1,
        tokens: 1000,
      },
      {
        harness: "claude-code",
        id: "a",
        title: "Fix the build",
        project: "~/notes",
        firstDay: "2026-11-20",
        lastDay: "2026-11-22",
        requests: 2,
        tokens: 400,
      },
      {
        harness: "codex",
        id: "a",
        project: "acme/app",
        firstDay: "2026-11-21",
        lastDay: "2026-11-21",
        requests: 1,
        tokens: 50,
      },
    ]);
  });

  it("drops the title of a thread whose cells it does not keep", () => {
    const usage = sumUsage(
      [
        {
          sessions: [],
          tokens: [],
          threads: [thread("a", 10, "2026-11-01"), thread("b", 10, "2026-11-20")],
          titles: [
            { harness: "claude-code", id: "a", title: "Old" },
            { harness: "claude-code", id: "b", title: "New" },
            { harness: "claude-code", id: "c", title: "Never counted" },
          ],
        },
      ],
      (cell) => cell.day >= "2026-11-10",
    );
    expect(usage?.titles).toEqual([{ harness: "claude-code", id: "b", title: "New" }]);
  });

  it("lists the 10 heaviest threads by title, an untitled one by its project", () => {
    const text = renderUsage(
      withUsage({
        sessions: [sessions("acme/app", 1)],
        tokens: [tokens("acme/app", 100_000)],
        threads: [
          ...Array.from({ length: 11 }, (_, i) => thread(`t${i}`, 1000 * (20 - i))),
          thread("u", 30_000, "2026-11-20", "~/notes"),
        ],
        titles: Array.from({ length: 11 }, (_, i) => ({
          harness: "claude-code",
          id: `t${i}`,
          title:
            i === 0 ? "A title much longer than the column it has to fit in, cut" : `Thread ${i}`,
        })),
      }),
    );
    const block = text.slice(text.indexOf("Threads"), text.indexOf("Settings")).trimEnd();
    const lines = block.split("\n");
    expect(lines[0]).toMatch(/^Threads +harness +tokens +share$/u);
    expect(lines[1]).toMatch(/^  untitled, no repository +Claude Code +30\.0k +/u);
    expect(lines[2]).toMatch(/^  A title much longer than the column it.*… +Claude Code +20\.0k/u);
    expect(lines).toHaveLength(12);
    expect(lines[11]).toBe("  + 2 more threads");
    for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });

  it("lists no threads when no harness keeps them apart", () => {
    const text = renderUsage(
      withUsage({ sessions: [sessions("acme/app", 1)], tokens: [tokens("acme/app", 10)] }),
    );
    expect(text).not.toContain("Threads");
  });
});

describe("activity", () => {
  const T = Date.parse("2026-11-22T10:00:00Z") / 1000;
  const cell = (runs: number[], agent?: string, more: { harness?: string; via?: string } = {}) => ({
    harness: more.harness ?? "claude-code",
    id: "a",
    via: more.via ?? "cli",
    ...(agent ? { agent } : {}),
    project: "acme/app",
    model: "claude-opus-5-5",
    runs,
  });

  it("joins the runs of two Scans and keeps the title of a thread only activity holds", () => {
    const usage = sumUsage(
      [
        {
          sessions: [],
          tokens: [],
          activity: [cell([T, T + 100, 2]), cell([T + 4000, T + 4000, 1], "x")],
          agents: [{ harness: "claude-code", id: "a", agent: "x", type: "Explore" }],
          titles: [{ harness: "claude-code", id: "a", title: "Fix the build" }],
        },
        { sessions: [], tokens: [], activity: [cell([T + 300, T + 400, 3])] },
      ],
      (each) => each.day >= "2026-11-10",
    );
    expect(usage?.activity).toEqual([cell([T, T + 400, 5]), cell([T + 4000, T + 4000, 1], "x")]);
    expect(usage?.agents).toEqual([
      { harness: "claude-code", id: "a", agent: "x", type: "Explore" },
    ]);
    expect(usage?.titles).toEqual([{ harness: "claude-code", id: "a", title: "Fix the build" }]);
  });

  it("keeps only the runs the report's harness, entrypoint and window keep, with their names", () => {
    const scan = {
      sessions: [],
      tokens: [],
      activity: [
        // One thread from two entrypoints, a subagent only on the excluded one.
        cell([T, T + 100, 2]),
        cell([T + 200, T + 300, 1], undefined, { via: "sdk-ts" }),
        cell([T + 200, T + 300, 1], "x", { via: "sdk-ts" }),
        // A run the day before the window.
        cell([T - 86_400, T - 86_400, 4]),
        cell([T, T, 1], undefined, { harness: "codex", via: "codex_cli_rs" }),
      ],
      agents: [{ harness: "claude-code", id: "a", agent: "x", type: "Explore" }],
      titles: [
        { harness: "claude-code", id: "a", title: "Fix the build" },
        { harness: "codex", id: "a", title: "Ship the release" },
      ],
    };
    const usage = sumUsage(
      [scan],
      (each) =>
        each.harness === "claude-code" &&
        each.day >= "2026-11-22" &&
        (each.via === undefined || each.via !== "sdk-ts"),
    );
    expect(usage?.activity).toEqual([cell([T, T + 100, 2])]);
    expect(usage?.agents).toBeUndefined();
    expect(usage?.titles).toEqual([{ harness: "claude-code", id: "a", title: "Fix the build" }]);
    expect(sumUsage([scan], (each) => each.harness === "zed")).toBeUndefined();
  });

  it("keeps the subagents that opened a kept one, and joins what two Scans know of one", () => {
    const usage = sumUsage(
      [
        {
          sessions: [],
          tokens: [],
          // Only `z` ran; `x` opened `y`, which opened `z`.
          activity: [cell([T, T + 100, 2]), cell([T + 200, T + 300, 1], "z")],
          agents: [
            { harness: "claude-code", id: "a", agent: "x", type: "Explore" },
            { harness: "claude-code", id: "a", agent: "w", type: "Plan" },
          ],
          agentTree: [
            { harness: "claude-code", id: "a", agent: "y", parent: "x" },
            { harness: "claude-code", id: "a", agent: "z", parent: "y" },
            { harness: "claude-code", id: "a", agent: "w", parent: "x" },
          ],
        },
        {
          sessions: [],
          tokens: [],
          activity: [],
          agents: [{ harness: "claude-code", id: "a", agent: "z", type: "Plan" }],
        },
      ],
      (each) => each.day >= "2026-11-10",
    );
    expect(usage?.agents).toEqual([
      { harness: "claude-code", id: "a", agent: "x", type: "Explore" },
      { harness: "claude-code", id: "a", agent: "z", type: "Plan" },
    ]);
    expect(usage?.agentTree).toEqual([
      { harness: "claude-code", id: "a", agent: "y", parent: "x" },
      { harness: "claude-code", id: "a", agent: "z", parent: "y" },
      { harness: "claude-code", id: "a", agent: "x" },
    ]);
  });

  it("matches sorted pairwise merge and unsorted Map fallback across all usage arrays", () => {
    const t0 = Date.parse("2026-11-21T08:00:00Z") / 1000;
    const t1 = Date.parse("2026-11-22T09:00:00Z") / 1000;
    const makeMachine = (offset: number) => ({
      sessions: [
        { ...sessions("acme/app", 2, 1), day: "2026-11-21", spoke: 1, yelled: 0 },
        { ...sessions("acme/site", 1, 0), day: "2026-11-22", spoke: 2, yelled: 1 },
        { ...sessions("acme/app", 3, 0, "subagent"), day: "2026-11-22" },
      ],
      tokens: [
        { ...tokens("acme/app", 100 + offset), day: "2026-11-21", activeSeconds: 30 },
        { ...tokens("acme/site", 200 + offset, "codex"), day: "2026-11-22", unsplit: 50 },
      ],
      turns: [
        {
          day: "2026-11-21",
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          thread: "main" as const,
          turns: 2,
          interrupted: 0,
          timed: 2,
          durationMs: 1000,
          toolCalls: 3,
          withSubagents: 1,
          longer: [2, 1, 0, 0, 0, 0, 0, 0, 0, 0],
          spoke: 2,
          thanked: 1,
        },
        {
          day: "2026-11-22",
          harness: "codex",
          via: "cli",
          project: "acme/site",
          thread: "main" as const,
          turns: 1,
          interrupted: 1,
          timed: 1,
          durationMs: 500,
          toolCalls: 1,
          withSubagents: 0,
          longer: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        },
      ],
      hours: [
        {
          day: "2026-11-21",
          hour: 8,
          harness: "claude-code",
          thread: "main" as const,
          requests: 4,
          turns: 2,
          activeSeconds: 90,
        },
        {
          day: "2026-11-22",
          hour: 14,
          harness: "codex",
          thread: "main" as const,
          requests: 2,
          turns: 1,
        },
      ],
      tools: [
        {
          day: "2026-11-21",
          harness: "claude-code",
          thread: "main" as const,
          tool: "Bash",
          calls: 3,
        },
        {
          day: "2026-11-22",
          harness: "claude-code",
          thread: "main" as const,
          tool: "Read",
          calls: 5,
          unattributedMcp: 1,
        },
      ],
      skills: [
        {
          day: "2026-11-21",
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          thread: "main" as const,
          item: "skill:a",
          calls: 1,
        },
        {
          day: "2026-11-22",
          harness: "claude-code",
          via: "cli",
          project: "acme/site",
          thread: "main" as const,
          item: "skill:b",
          calls: 2,
        },
      ],
      limits: [
        {
          day: "2026-11-21",
          harness: "claude-code",
          windowMinutes: 300,
          usedPercent: 40 + offset * 10,
          at: t0 + offset * 10,
          reached: 1,
        },
      ],
      pulls: [
        pulls("claude-x", { pulls: 1, merged: 1, mergedIn1d: 1 }),
        pulls("gpt-z", { day: "2026-11-21", pulls: 2, open: 2 }, "codex"),
      ],
      threads: [thread("t1", 500, "2026-11-21"), thread("t2", 800, "2026-11-22")],
      titles: [
        { harness: "claude-code", id: "t1", title: `One ${offset}` },
        { harness: "claude-code", id: "t2", title: `Two ${offset}` },
      ],
      activity: [
        cell([t0 + offset * 100, t0 + offset * 100 + 60, 2]),
        cell([t1 + offset * 100, t1 + offset * 100 + 60, 1], "x"),
      ],
      agents: [{ harness: "claude-code", id: "a", agent: "x", type: offset ? "Plan" : "Explore" }],
      agentTree: [
        { harness: "claude-code", id: "a", agent: "x", parent: "root" },
        { harness: "claude-code", id: "a", agent: "root" },
      ],
      subagents: [
        {
          day: "2026-11-21",
          harness: "claude-code",
          via: "cli",
          type: "Explore",
          model: "m",
          requests: 2,
          context: 100_000,
        },
      ],
      wakes: [
        { day: "2026-11-21", harness: "claude-code", via: "cli", id: "t1", kind: "pull", wakes: 2 },
      ],
      pullSpend: [
        { day: "2026-11-21", harness: "claude-code", via: "cli", pulls: 1, joined: 1, tokens: 500 },
      ],
    });

    const sortedScans = [0, 1, 2].map((i) => sumUsage([makeMachine(i)])!);
    const unsortedScans = sortedScans.map((u) => ({
      ...u,
      sessions: [...u.sessions].reverse(),
      tokens: [...u.tokens].reverse(),
      turns: [...u.turns!].reverse(),
      hours: [...u.hours!].reverse(),
      tools: [...u.tools!].reverse(),
      skills: [...u.skills!].reverse(),
      pulls: [...u.pulls!].reverse(),
      threads: [...u.threads!].reverse(),
      titles: [...u.titles!].reverse(),
      activity: [...u.activity!].reverse(),
      agents: [...u.agents!].reverse(),
      agentTree: [...u.agentTree!].reverse(),
    }));
    expect(sumUsage(sortedScans)).toEqual(sumUsage(unsortedScans));
  });

  it("hoists prompt cache stopped date across differing machine settings in renderUsage", () => {
    const day = (date: string, write5m: number, write1h: number): UsageTokenCell => ({
      ...tokens("acme/app", 1),
      day: date,
      cacheWrite: write5m + write1h,
      cacheWrite5m: write5m,
      cacheWrite1h: write1h,
    });
    const report = withUsage({
      sessions: [sessions("acme/app", 2)],
      tokens: [
        day("2026-11-17", 2e6, 0),
        day("2026-11-18", 0, 2e6),
        day("2026-11-19", 0, 2e6),
        day("2026-11-20", 0, 2e6),
      ],
    });
    report.coverage = [
      {
        ...fleet.coverage[0]!,
        machine: "box-a",
        harness: "claude-code",
        settings: { cacheTtl: "5m", retentionDays: 30 },
      },
      {
        ...fleet.coverage[0]!,
        machine: "box-b",
        harness: "claude-code",
        settings: { cacheTtl: "1h", retentionDays: 60 },
      },
    ];
    const text = renderUsage(report);
    expect(text).toContain("Claude Code on box-a");
    expect(text).toContain("Claude Code on box-b");
    expect(text.split("5-minute writes stopped 2026-11-18").length - 1).toBe(2);
  });
});
