import {
  resolveConfig,
  RULES,
  type Cell,
  type Config,
  type Coverage,
  type Grade,
  type Item,
  type Line,
  type Scan,
  type Signal,
  type Usage,
  type UsageTokenCell,
} from "@loadsheet/schema";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  buildReport,
  findQuery,
  oversizedSubagentModel,
  promptCacheDays,
  pullSpends,
  runRules,
  sumUsage,
  type QueryTables,
  type RuleSheet,
  type Unfiltered,
} from "../src/index.ts";

const FULL_SIGNALS: Record<Signal, Grade> = {
  listing: "exact",
  modelUse: "exact",
  userUse: "exact",
  instructions: "exact",
  mcp: "exact",
  tokens: "exact",
  usage: "exact",
  cacheTtl: "exact",
  turns: "exact",
  hours: "exact",
  tools: "exact",
  limits: "none",
};

const onlyRules = (keep: string[], extra: Config = {}) => {
  const keepSet = new Set(keep);
  return resolveConfig({
    rules: Object.fromEntries(RULES.filter((id) => !keepSet.has(id)).map((id) => [id, false])),
    ...extra,
  });
};

const makeCoverage = (machine: string, harness: string, sessions = 30): Coverage => ({
  machine,
  harness,
  installed: true,
  sessions,
  versions: ["2.1.12"],
  firstDay: "2026-10-26",
  lastDay: "2026-11-24",
  signals: FULL_SIGNALS,
});

const makeSkillItem = (name: string, overrides: Partial<Item> = {}): Item => ({
  id: `skill:${name}`,
  ref: { kind: "skill", name },
  scope: "user",
  managedBy: "hand",
  path: `~/.claude/skills/${name}`,
  harnesses: ["claude-code"],
  chars: { listed: 100, body: 1000 },
  modelInvocable: true,
  digest: "0".repeat(16),
  ...overrides,
});

const makeSkillLine = (name: string, machines: string[], overrides: Partial<Line> = {}): Line => ({
  item: `skill:${name}`,
  ref: { kind: "skill", name },
  scope: "user",
  managedBy: "hand",
  machines,
  path: `~/.claude/skills/${name}`,
  chars: { listed: 100, body: 1000 },
  tokens: { value: 25, basis: "estimated" },
  exposure: { sessions: 20, share: 1, bare: 0 },
  use: { byModel: 5, byUser: 0 },
  ...overrides,
});

const emptyUnfiltered = (machines: string[] = []): Unfiltered => ({
  wholeFleet: machines.length > 1,
  machines,
  usedBy: () => [],
  tellsUse: () => true,
  items: () => [],
  cells: () => [],
  sessions: () => 20,
});

const makeEmptyTables = (): QueryTables => ({
  tokens: [],
  conversations: [],
  sessions: [],
  skillCalls: [],
  items: [],
  runs: [],
  firstTurns: [],
  wakes: [],
  pulls: [],
  threadTokens: [],
  threadTools: [],
  threadCompactions: [],
  threadLinks: [],
  titles: [],
});

describe("fleet sumUsage maxThreads min-heap and omitRuleParts", () => {
  it("matches exact tie-breaking (tokens desc, requests desc, harness asc, id asc) across machines", () => {
    const day = "2026-11-20";
    const m1: Usage = {
      sessions: [],
      tokens: [],
      threads: [
        // Summed across m1+m2 -> tokens=500, requests=5 -> beats single-machine 400
        {
          day,
          harness: "claude-code",
          via: "cli",
          project: "a/b",
          id: "shared",
          requests: 2,
          tokens: 250,
        },
        // Tie group: tokens=400
        {
          day,
          harness: "codex",
          via: "cli",
          project: "a/b",
          id: "t-a",
          requests: 5,
          tokens: 400,
        },
        {
          day,
          harness: "claude-code",
          via: "cli",
          project: "a/b",
          id: "t-b",
          requests: 5,
          tokens: 400,
        },
        {
          day,
          harness: "claude-code",
          via: "cli",
          project: "a/b",
          id: "t-a",
          requests: 5,
          tokens: 400,
        },
        {
          day,
          harness: "claude-code",
          via: "cli",
          project: "a/b",
          id: "t-high-req",
          requests: 9,
          tokens: 400,
        },
        // Light thread kept only via activity
        {
          day,
          harness: "claude-code",
          via: "cli",
          project: "a/b",
          id: "light-active",
          requests: 1,
          tokens: 10,
        },
      ],
      titles: [
        { harness: "claude-code", id: "light-active", title: "old title" },
        { harness: "claude-code", id: "shared", title: "Shared" },
        { harness: "claude-code", id: "t-a", title: "A" },
        { harness: "claude-code", id: "t-b", title: "B" },
        { harness: "claude-code", id: "t-high-req", title: "High Req" },
        { harness: "codex", id: "t-a", title: "Codex A" },
      ],
      activity: [
        {
          harness: "claude-code",
          id: "light-active",
          via: "cli",
          project: "a/b",
          model: "claude-opus-5-5",
          runs: [1_760_000_000, 1_760_000_060, 1],
        },
      ],
      subagents: [
        {
          day,
          harness: "claude-code",
          via: "cli",
          type: "Explore",
          model: "m",
          requests: 2,
          context: 10_000,
        },
      ],
      wakes: [{ day, harness: "claude-code", via: "cli", id: "shared", kind: "pull", wakes: 1 }],
      pullSpend: [{ day, harness: "claude-code", via: "cli", pulls: 1, joined: 1, tokens: 100 }],
    };
    const m2: Usage = {
      sessions: [],
      tokens: [],
      threads: [
        {
          day,
          harness: "claude-code",
          via: "cli",
          project: "a/b",
          id: "shared",
          requests: 3,
          tokens: 250,
        },
        {
          day,
          harness: "claude-code",
          via: "cli",
          project: "a/b",
          id: "dropped",
          requests: 1,
          tokens: 50,
        },
      ],
      titles: [
        { harness: "claude-code", id: "dropped", title: "Dropped" },
        { harness: "claude-code", id: "light-active", title: "newer title" },
      ],
    };

    // Top 3 must be: shared (500), t-high-req (400, req 9), claude-code/t-a (400, req 5, harness < codex, id < t-b)
    const capped = sumUsage([m1, m2], undefined, { maxThreads: 3, omitRuleParts: true })!;
    expect(capped.threads?.map((c) => `${c.harness}:${c.id}:${c.tokens}:${c.requests}`)).toEqual([
      "claude-code:shared:500:5",
      "claude-code:t-a:400:5",
      "claude-code:t-high-req:400:9",
    ]);
    // Activity title preserved even though light-active was not in top 3, and m2's title wins
    expect(capped.titles).toEqual([
      { harness: "claude-code", id: "light-active", title: "newer title" },
      { harness: "claude-code", id: "shared", title: "Shared" },
      { harness: "claude-code", id: "t-a", title: "A" },
      { harness: "claude-code", id: "t-high-req", title: "High Req" },
    ]);
    expect(capped.subagents).toBeUndefined();
    expect(capped.wakes).toBeUndefined();
    expect(capped.pullSpend).toBeUndefined();

    // Top 4 adds claude-code:t-b (before codex:t-a because harness "claude-code" < "codex")
    const top4 = sumUsage([m1, m2], undefined, { maxThreads: 4, omitRuleParts: true })!;
    expect(top4.threads?.map((c) => `${c.harness}:${c.id}`)).toEqual([
      "claude-code:shared",
      "claude-code:t-a",
      "claude-code:t-b",
      "claude-code:t-high-req",
    ]);

    // maxThreads: 0 drops all threads but retains activity titles
    const zero = sumUsage([m1, m2], undefined, { maxThreads: 0, omitRuleParts: true })!;
    expect(zero.threads).toBeUndefined();
    expect(zero.titles).toEqual([
      { harness: "claude-code", id: "light-active", title: "newer title" },
    ]);
  });

  it("preserves empty usage shell when only rule parts match keep under omitRuleParts", () => {
    const day = "2026-11-20";
    const u: Usage = {
      sessions: [],
      tokens: [],
      wakes: [{ day, harness: "claude-code", via: "cli", id: "t1", kind: "pull", wakes: 2 }],
    };
    expect(sumUsage([u], (c) => c.harness === "claude-code", { omitRuleParts: true })).toEqual({
      sessions: [],
      tokens: [],
    });
    expect(sumUsage([u], (c) => c.harness === "codex", { omitRuleParts: true })).toBeUndefined();
  });

  it("matches buildReport on multi-machine fleet with >500 threads across sorted and unsorted scans", () => {
    const day = "2026-11-20";
    const at = Date.parse(`${day}T10:00:00Z`) / 1000;
    const makeFleet = (reverse: boolean): Scan[] =>
      ["m1", "m2", "m3"].map((machine, m) => {
        const threads = Array.from({ length: 260 }, (_, i) => ({
          day,
          harness: i % 2 === 0 ? "claude-code" : "codex",
          via: "cli",
          project: "org/app",
          id: `t-${String(m * 200 + i).padStart(4, "0")}`,
          requests: 1 + (i % 5),
          tokens: 1000 + (((m * 200 + i) * 733) % 50_000),
        }));
        threads.sort((a, b) =>
          a.harness < b.harness
            ? -1
            : a.harness > b.harness
              ? 1
              : a.id < b.id
                ? -1
                : a.id > b.id
                  ? 1
                  : 0,
        );
        const titles = threads.map((t) => ({
          harness: t.harness,
          id: t.id,
          title: `${machine}:${t.id}`,
        }));
        if (reverse) {
          threads.reverse();
          titles.reverse();
        }
        return {
          schema: 1,
          tool: "loadsheet@0.0.1",
          machine,
          scannedAt: "2026-11-24T12:00:00.000Z",
          window: ["2026-10-26", "2026-11-24"],
          coverage: [makeCoverage(machine, "claude-code", 10), makeCoverage(machine, "codex", 10)],
          items: [],
          sessions: [],
          cells: [],
          usage: {
            sessions: [],
            tokens: [],
            threads,
            titles,
            activity:
              m === 0
                ? [
                    {
                      harness: "claude-code",
                      id: "t-0000",
                      via: "cli",
                      project: "org/app",
                      model: "m",
                      runs: [at, at + 30, 1],
                    },
                  ]
                : [],
            subagents: [
              {
                day,
                harness: "claude-code",
                via: "cli",
                type: "Explore",
                model: "m",
                requests: 1,
                context: 1000,
              },
            ],
          },
        };
      });
    const now = new Date("2026-11-24T12:00:00.000Z");
    const sortedRep = buildReport({
      scans: makeFleet(false),
      config: resolveConfig(),
      now,
      tool: "loadsheet@0.0.1",
    });
    const unsortedRep = buildReport({
      scans: makeFleet(true),
      config: resolveConfig(),
      now,
      tool: "loadsheet@0.0.1",
    });
    expect(sortedRep).toStrictEqual(unsortedRep);
    expect(sortedRep.usage?.threads).toHaveLength(500);
    expect(sortedRep.usage?.subagents).toBeUndefined();
    expect(sortedRep.usage?.titles?.some((t) => t.id === "t-0000")).toBe(true);
  });
});

describe("dead-override fast paths and edge cases", () => {
  const runDead = (
    overrides: string[],
    items: Item[],
    cells: Cell[],
    ignore: string[] = [],
    harness = "claude-code",
  ) => {
    const itemsSpy = vi.fn(() => items);
    const cellsSpy = vi.fn(() => cells);
    const sheet: RuleSheet = {
      harness,
      sessions: 10,
      days: 30,
      history: 30,
      machines: ["m1"],
      sessionsOn: () => 10,
      historyOn: () => 30,
      signals: FULL_SIGNALS,
      lines: [],
      installs: () => [],
      itemsOn: () => items,
      loadsOn: () => 0,
      usageOn: () => undefined,
      settingsOn: () => ({ skillOverrides: overrides }),
    };
    const unfiltered: Unfiltered = {
      ...emptyUnfiltered(["m1"]),
      items: itemsSpy,
      cells: cellsSpy,
    };
    const result = runRules({
      mode: "local",
      sheets: [sheet],
      config: onlyRules(["dead-override"], { ignore }),
      unfiltered,
    });
    return { findings: result.findings, itemsSpy, cellsSpy };
  };

  it("skips both items() and cells() when every override is built-in or ignored", () => {
    const { findings, itemsSpy, cellsSpy } = runDead(
      ["compact", "clear", "ignored-one"],
      [makeSkillItem("other")],
      [],
      ["skill:ignored-one"],
    );
    expect(findings).toEqual([]);
    expect(itemsSpy).not.toHaveBeenCalled();
    expect(cellsSpy).not.toHaveBeenCalled();
  });

  it("skips cells() when installed skills (exact and plugin suffix) satisfy all overrides", () => {
    const { findings, itemsSpy, cellsSpy } = runDead(
      ["compact", "local-sk", "sub-sk"],
      [makeSkillItem("local-sk"), makeSkillItem("my-plugin:sub-sk")],
      [],
    );
    expect(findings).toEqual([]);
    expect(itemsSpy).toHaveBeenCalledTimes(1);
    expect(cellsSpy).not.toHaveBeenCalled();
  });

  it("resolves cell-observed skills and reports dead overrides preserving order and duplicates", () => {
    const cell: Cell = {
      day: "2026-11-20",
      harness: "claude-code",
      via: "cli",
      item: "skill:from-cell",
      sessions: 1,
      bare: 0,
      chars: 50,
      byModel: 0,
      byUser: 0,
    };
    const { findings, cellsSpy } = runDead(
      ["dead-b", "from-cell", "dead-a", "dead-b", "ignored-dead"],
      [],
      [cell],
      ["skill:ignored-dead"],
    );
    expect(cellsSpy).toHaveBeenCalledTimes(1);
    expect(findings.map((f) => [f.item, f.evidence.overrides, f.where.length])).toEqual([
      ["skill:dead-b", 2, 2],
      ["skill:dead-a", 1, 1],
    ]);
  });
});

describe("cache-off fast paths", () => {
  const tokenCell = (input: number, cacheWrite: number, cacheRead: number): UsageTokenCell => ({
    day: "2026-11-20",
    harness: "claude-code",
    via: "cli",
    project: "org/app",
    thread: "main",
    model: "claude-opus-5-5",
    requests: 1,
    input,
    output: 100,
    reasoning: 0,
    cacheRead,
    cacheWrite,
    cacheWrite5m: 0,
    cacheWrite1h: cacheWrite,
    cacheRewrite: 0,
  });

  const runCacheOff = (usage: Usage) => {
    const sheet: RuleSheet = {
      harness: "claude-code",
      sessions: 20,
      days: 30,
      history: 30,
      machines: ["m1"],
      sessionsOn: () => 20,
      historyOn: () => 30,
      signals: FULL_SIGNALS,
      lines: [],
      installs: () => [],
      itemsOn: () => [],
      loadsOn: () => 0,
      usageOn: () => usage,
      settingsOn: () => ({
        settingsPath: "~/.claude/settings.json",
        caching: "off",
        cachingFrom: "env.DISABLE_PROMPT_CACHING",
      }),
    };
    return runRules({
      mode: "local",
      sheets: [sheet],
      config: onlyRules(["cache-off"]),
      unfiltered: emptyUnfiltered(["m1"]),
    }).findings;
  };

  it("does not fire when any cell reads cache, sent < 1M, or main sessions < 10", () => {
    const mainSessions = [
      {
        day: "2026-11-20",
        harness: "claude-code",
        via: "cli",
        project: "org/app",
        thread: "main" as const,
        sessions: 12,
        compacted: 0,
        compactions: 0,
        manualCompactions: 0,
      },
    ];
    // Cache read on a later cell
    expect(
      runCacheOff({
        sessions: mainSessions,
        tokens: [tokenCell(600_000, 500_000, 0), tokenCell(100, 0, 1)],
      }),
    ).toEqual([]);
    // Sent below 1M
    expect(
      runCacheOff({
        sessions: mainSessions,
        tokens: [tokenCell(999_999, 0, 0)],
      }),
    ).toEqual([]);
    // Main sessions < 10 (subagents don't count)
    expect(
      runCacheOff({
        sessions: [
          { ...mainSessions[0]!, sessions: 9 },
          { ...mainSessions[0]!, thread: "subagent", sessions: 50 },
        ],
        tokens: [tokenCell(1_000_000, 0, 0)],
      }),
    ).toEqual([]);
  });

  it("fires when cacheRead is 0, sent >= 1M, and main sessions >= 10", () => {
    const findings = runCacheOff({
      sessions: [
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "cli",
          project: "org/app",
          thread: "main",
          sessions: 10,
          compacted: 0,
          compactions: 0,
          manualCompactions: 0,
        },
      ],
      tokens: [tokenCell(600_000, 400_000, 0)],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence).toEqual({ sessions: 10, tokens: 1_000_000 });
    expect(findings[0]!.fixes.length).toBeGreaterThan(0);
  });
});

describe("oversized-subagent nested Maps and deduplication", () => {
  it("groups by type+model, respects ignore, deduplicates where, and handles '@' in type", () => {
    const usage: Usage = {
      sessions: [],
      tokens: [],
      subagents: [
        {
          day: "2026-11-19",
          harness: "claude-code",
          via: "cli",
          type: "team@review",
          model: "claude-opus-5-5",
          requests: 300,
          context: 45_000_000,
        },
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "t3-code",
          type: "team@review",
          model: "claude-opus-5-5",
          requests: 300,
          context: 45_000_000,
        },
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "cli",
          type: "ignored-agent",
          model: "claude-opus-5-5",
          requests: 600,
          context: 120_000_000,
        },
      ],
    };
    const sheet: RuleSheet = {
      harness: "claude-code",
      sessions: 20,
      days: 30,
      history: 30,
      machines: ["m1", "m1"], // intentional duplicate to verify dedupe guard
      sessionsOn: () => 20,
      historyOn: () => 30,
      signals: FULL_SIGNALS,
      lines: [],
      installs: () => [],
      itemsOn: () => [],
      loadsOn: () => 0,
      usageOn: () => usage,
      settingsOn: () => undefined,
    };
    const { findings } = runRules({
      mode: "local",
      sheets: [sheet],
      config: onlyRules(["oversized-subagent"], {
        ignore: ["subagent:ignored-agent", "skill:unrelated"],
      }),
      unfiltered: emptyUnfiltered(["m1"]),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.where).toEqual([{ machine: "m1", harness: "claude-code" }]);
    expect(oversizedSubagentModel(findings[0]!)).toBe("claude-opus-5-5");
  });
});

describe("promptCacheDays edge cases", () => {
  it("handles unsorted days, empty qualifying vias, and multiple 5m->1h transitions", () => {
    const cell = (day: string, via: string, w5: number, w1: number): UsageTokenCell => ({
      day,
      harness: "claude-code",
      via,
      project: "a/b",
      thread: "main",
      model: "claude-opus-5-5",
      requests: 1,
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: w5 + w1,
      cacheWrite5m: w5,
      cacheWrite1h: w1,
      cacheRewrite: 0,
    });
    const out = promptCacheDays({
      sessions: [],
      tokens: [
        // Out of chronological order: 5m, 1h, 5m (last 5m on 11-15), then 3x 1h (11-16..18)
        cell("2026-11-18", "cli", 0, 2_000_000),
        cell("2026-11-15", "cli", 1_500_000, 0),
        cell("2026-11-17", "cli", 0, 2_000_000),
        cell("2026-11-13", "cli", 1_500_000, 0),
        cell("2026-11-16", "cli", 0, 2_000_000),
        cell("2026-11-14", "cli", 0, 2_000_000),
        // Below-threshold via still emitted with empty days
        cell("2026-11-18", "api", 100, 100),
      ],
    });
    expect(out.map((e) => e.via)).toEqual(["api", "cli"]);
    expect(out[0]!.days).toEqual([]);
    expect(out[1]!.days.map((d) => d.day)).toEqual([
      "2026-11-13",
      "2026-11-14",
      "2026-11-15",
      "2026-11-16",
      "2026-11-17",
      "2026-11-18",
    ]);
    expect(out[1]!.recent).toBe("1h");
    expect(out[1]!.stopped).toBe("2026-11-16");
  });
});

describe("unparsed-frontmatter nested Maps and status upgrades", () => {
  it("upgrades lenient to invalid in place, counts distinct (machine, path) files, and handles pack mode", () => {
    const itemLenient = makeSkillItem("bad", {
      path: "~/.agents/skills/bad",
      frontmatter: "lenient",
    });
    const itemInvalid = makeSkillItem("bad", {
      path: "~/.agents/skills/bad",
      frontmatter: "invalid",
    });
    const line = makeSkillLine("bad", ["m1"]);
    const claudeSheet: RuleSheet = {
      harness: "claude-code",
      sessions: 10,
      days: 30,
      history: 30,
      machines: ["m1"],
      sessionsOn: () => 10,
      historyOn: () => 30,
      signals: FULL_SIGNALS,
      lines: [line],
      installs: () => [
        { machine: "m1", item: itemLenient },
        { machine: "m1", item: itemInvalid },
      ],
      itemsOn: () => [],
      loadsOn: () => 0,
      usageOn: () => undefined,
      settingsOn: () => undefined,
    };
    const codexSheet: RuleSheet = {
      ...claudeSheet,
      harness: "codex",
      installs: () => [{ machine: "m1", item: itemLenient }],
    };
    const { findings } = runRules({
      mode: "local",
      sheets: [claudeSheet, codexSheet],
      config: onlyRules(["unparsed-frontmatter"]),
      unfiltered: emptyUnfiltered(["m1"]),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.level).toBe("fix");
    // Same (m1, ~/.agents/skills/bad) shared across 2 harnesses => 1 distinct file
    expect(findings[0]!.evidence).toEqual({ files: 1, invalid: 1 });
    expect(findings[0]!.frontmatterFiles).toEqual([
      { machine: "m1", harness: "claude-code", path: "~/.agents/skills/bad", status: "invalid" },
      { machine: "m1", harness: "codex", path: "~/.agents/skills/bad", status: "lenient" },
    ]);

    // Pack mode (machine === "")
    const packSheet: RuleSheet = {
      ...claudeSheet,
      machines: [],
      installs: () => [{ machine: "", item: itemLenient }],
    };
    const packFindings = runRules({
      mode: "pack",
      sheets: [packSheet],
      config: onlyRules(["unparsed-frontmatter"]),
      unfiltered: emptyUnfiltered([]),
    }).findings;
    expect(packFindings[0]!.where).toEqual([]);
    expect(packFindings[0]!.frontmatterFiles).toEqual([
      { harness: "claude-code", path: "~/.agents/skills/bad", status: "lenient" },
    ]);
  });
});

describe("heavy-skill early checks", () => {
  it("skips loadsOn for light skills and light copies on other machines", () => {
    const loadsSpy = vi.fn(() => 25);
    const light = makeSkillItem("light", { chars: { listed: 100, body: 500 } });
    const heavyM1 = makeSkillItem("mixed", { chars: { listed: 100, body: 30_000 } });
    const lightM2 = makeSkillItem("mixed", { chars: { listed: 100, body: 500 } });
    const sheet: RuleSheet = {
      harness: "claude-code",
      sessions: 20,
      days: 30,
      history: 30,
      machines: ["m1", "m2"],
      sessionsOn: () => 10,
      historyOn: () => 30,
      signals: FULL_SIGNALS,
      lines: [makeSkillLine("light", ["m1", "m2"]), makeSkillLine("mixed", ["m1", "m2"])],
      installs: (id) =>
        id === "skill:light"
          ? [
              { machine: "m1", item: light },
              { machine: "m2", item: light },
            ]
          : [
              { machine: "m1", item: heavyM1 },
              { machine: "m2", item: lightM2 },
            ],
      itemsOn: () => [],
      loadsOn: loadsSpy,
      usageOn: () => undefined,
      settingsOn: () => undefined,
    };
    const { findings } = runRules({
      mode: "fleet",
      sheets: [sheet],
      config: onlyRules(["heavy-skill"]),
      unfiltered: emptyUnfiltered(["m1", "m2"]),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.item).toBe("skill:mixed");
    expect(findings[0]!.where).toEqual([{ machine: "m1", harness: "claude-code" }]);
    // loadsOn called ONLY once: for (m1, skill:mixed)
    expect(loadsSpy).toHaveBeenCalledTimes(1);
    expect(loadsSpy).toHaveBeenCalledWith("m1", "skill:mixed");
  });
});

describe("memoryInstalls WeakMap cache", () => {
  it("shares inventory across memory rules and refreshes it on each run", () => {
    const mem1: Item = {
      id: "memory:p1",
      ref: { kind: "memory", name: "p1" },
      scope: "project",
      managedBy: "hand",
      path: "~/.claude/projects/p1/memory/MEMORY.md",
      harnesses: ["claude-code"],
      chars: { listed: 100, body: 100 },
      modelInvocable: true,
      digest: "0",
      memory: { lines: 10_000, bytes: 100_000, files: 1, stale: 0, folderDigest: "d1" },
    };
    const memNoDigest: Item = {
      ...mem1,
      id: "memory:p2",
      ref: { kind: "memory", name: "p2" },
      memory: { lines: 10_000, bytes: 100_000, files: 1, stale: 0 },
    };
    const itemsOn = vi.fn(() => [makeSkillItem("s1"), mem1, memNoDigest]);
    const sheet: RuleSheet = {
      harness: "claude-code",
      sessions: 10,
      days: 30,
      history: 30,
      machines: ["m1"],
      sessionsOn: () => 10,
      historyOn: () => 30,
      signals: FULL_SIGNALS,
      lines: [],
      installs: () => [],
      itemsOn,
      loadsOn: () => 0,
      usageOn: () => undefined,
      settingsOn: () => undefined,
    };

    const run = (ignore: Config["ignore"] = []) =>
      runRules({
        mode: "local",
        sheets: [sheet],
        config: onlyRules(["heavy-memory", "stale-memory"], { ignore }),
      }).findings.map((finding) => finding.item);
    expect(run()).toEqual(["memory:p1"]);
    expect(itemsOn).toHaveBeenCalledTimes(1);
    expect(run(["memory:p1"])).toEqual([]);
    itemsOn.mockReturnValue([]);
    expect(run()).toEqual([]);
  });
});

describe("core query optimizations parity and edge cases", () => {
  it("cost-per-merged-pull handles zero-token runs, multi-pull splits, and splitAt", () => {
    const tables = makeEmptyTables();
    tables.pulls = [
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/a",
        model: "m1",
        state: "merged",
        thread: "zero-run",
        linkedAt: 100,
      },
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/a",
        model: "m1",
        state: "merged",
        thread: "shared",
        linkedAt: 200,
      },
      {
        day: "2026-11-20",
        harness: "claude-code",
        via: "t3-code",
        project: "org/a",
        model: "m1",
        state: "open",
        thread: "shared",
        linkedAt: 300,
      },
      {
        day: "2026-11-20",
        harness: "claude-code",
        via: "t3-code",
        project: "org/b",
        model: "m1",
        state: "merged",
        thread: "no-runs",
        linkedAt: 400,
      },
    ];
    tables.runs = [
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/a",
        model: "m1",
        id: "zero-run",
        thread: "main",
        agent: null,
        agentType: null,
        parent: null,
        first: 90,
        last: 95,
        requests: 1,
        tokens: 0,
        context: 0,
        since: 80,
      },
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/a",
        model: "m1",
        id: "shared",
        thread: "main",
        agent: null,
        agentType: null,
        parent: null,
        first: 190,
        last: 210,
        requests: 2,
        tokens: 1000,
        context: 500,
        since: 180,
      },
    ];
    const query = findQuery("cost-per-merged-pull")!;
    expect(query.run(tables, { splitAt: "" })).toEqual(query.run(tables, {}));
    const ans = query.run(tables, { splitAt: "2026-11-20" });
    expect(ans.sections).toHaveLength(2);
    // Before 2026-11-20: zero-run (0 tokens, joined) + half of shared (500 tokens, joined)
    expect(ans.sections[0]!.rows).toEqual([
      {
        project: "org/a",
        model: "m1",
        pulls: 2,
        merged: 2,
        joined: 2,
        tokens: 500,
        perMerged: 250,
        covered: "full",
      },
    ]);
    // From 2026-11-20: half of shared (open, 500 tokens, perMerged null) + org/b (no runs)
    expect(ans.sections[1]!.rows).toEqual([
      {
        project: "org/a",
        model: "m1",
        pulls: 1,
        merged: 0,
        joined: 1,
        tokens: 500,
        perMerged: null,
        covered: "full",
      },
      {
        project: "org/b",
        model: "m1",
        pulls: 1,
        merged: 1,
        joined: 0,
        tokens: null,
        perMerged: null,
        covered: "none",
      },
    ]);
    expect(ans.coverage[0]).toMatchObject({ matched: 3, total: 4 });
  });

  it("memory-weight fuses totals, whole count, and unmeasured oversized indexes", () => {
    const tables = makeEmptyTables();
    tables.items = [
      {
        harness: "claude-code",
        kind: "skill",
        id: "skill:s",
        name: "s",
        scope: "user",
        managedBy: "hand",
        pack: null,
        modelInvocable: 1,
        listedChars: 10,
        bodyChars: 10,
        memoryFiles: null,
        memoryLines: null,
        memoryBytes: null,
        memoryStale: null,
      },
      {
        harness: "claude-code",
        kind: "memory",
        id: "memory:oversized",
        name: "oversized",
        scope: "project",
        managedBy: "hand",
        pack: null,
        modelInvocable: 0,
        listedChars: 0,
        bodyChars: 0,
        memoryFiles: 4,
        memoryLines: null,
        memoryBytes: 60_000,
        memoryStale: 2,
      },
      {
        harness: "claude-code",
        kind: "memory",
        id: "memory:small",
        name: "small",
        scope: "project",
        managedBy: "hand",
        pack: null,
        modelInvocable: 0,
        listedChars: 0,
        bodyChars: 0,
        memoryFiles: 2,
        memoryLines: 50,
        memoryBytes: 1200,
        memoryStale: 1,
      },
    ];
    const ans = findQuery("memory-weight")!.run(tables, {});
    expect(ans.sections[0]!.rows).toEqual([
      { project: "oversized", files: 4, lines: null, bytes: 60_000, stale: 2 },
      { project: "small", files: 2, lines: 50, bytes: 1200, stale: 1 },
    ]);
    expect(ans.sections[1]!.rows).toEqual([
      { indexes: "2 indexes", files: 6, lines: 50, bytes: 61_200, stale: 3 },
    ]);
    expect(ans.coverage[0]).toMatchObject({ matched: 1, total: 2 });
    expect(ans.notes.some((n) => n.includes("1 oversized index"))).toBe(true);
  });

  it("wakes deduplicates threads across kinds and days with and without splitAt", () => {
    const tables = makeEmptyTables();
    tables.wakes = [
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "a/b",
        id: "t1",
        kind: "pull",
        wakes: 2,
      },
      {
        day: "2026-11-11",
        harness: "claude-code",
        via: "t3-code",
        project: "a/b",
        id: "t1",
        kind: "agent",
        wakes: 3,
      },
      {
        day: "2026-11-20",
        harness: "claude-code",
        via: "t3-code",
        project: "a/b",
        id: "t1",
        kind: "pull",
        wakes: 1,
      },
      {
        day: "2026-11-20",
        harness: "codex",
        via: "t3-code",
        project: "a/b",
        id: "t1",
        kind: "pull",
        wakes: 4,
      },
    ];
    tables.runs = [
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "a/b",
        model: "m",
        id: "t1",
        thread: "main",
        agent: null,
        agentType: null,
        parent: null,
        first: 1,
        last: 2,
        requests: 1,
        tokens: 100,
        context: 100,
        since: 0,
      },
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "a/b",
        model: "m",
        id: "t1",
        thread: "main",
        agent: null,
        agentType: null,
        parent: null,
        first: 10,
        last: 12,
        requests: 1,
        tokens: 100,
        context: 100,
        since: 0,
      },
    ];
    const query = findQuery("wakes")!;
    expect(query.run(tables, { splitAt: "" })).toEqual(query.run(tables, {}));
    const whole = query.run(tables, {});
    expect(whole.sections[0]!.rows).toEqual([
      { kind: "pull", wakes: 7, threads: 2 },
      { kind: "agent", wakes: 3, threads: 1 },
      { kind: "all", wakes: 10, threads: 2 },
    ]);
    expect(whole.coverage[0]).toMatchObject({ matched: 1, total: 2 });

    const split = query.run(tables, { splitAt: "2026-11-20" });
    expect(split.sections[0]!.rows).toEqual([
      { kind: "agent", wakes: 3, threads: 1 },
      { kind: "pull", wakes: 2, threads: 1 },
      { kind: "all", wakes: 5, threads: 1 },
    ]);
    // Only 1 kind ("pull") in second period -> no "all" row
    expect(split.sections[1]!.rows).toEqual([{ kind: "pull", wakes: 5, threads: 2 }]);
    expect(split.coverage[0]).toMatchObject({ matched: 1, total: 2 });
  });

  it("pullSpends fast-path (single linkedAt & simultaneous pulls) and spendAfterPull top-10 stability", () => {
    const tables = makeEmptyTables();
    // Thread with two simultaneous pulls at linkedAt=100 (uses singleTime fast path)
    tables.pulls.push(
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/sim-a",
        model: "m1",
        state: "merged",
        thread: "sim",
        linkedAt: 100,
      },
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/sim-b",
        model: "m1",
        state: "merged",
        thread: "sim",
        linkedAt: 100,
      },
      // Unbounded single-linkedAt thread (only subagent / null since)
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/unbounded",
        model: "m1",
        state: "open",
        thread: "unb",
        linkedAt: 100,
      },
    );
    tables.runs.push(
      // Spanning run across linkedAt=100: [80, 120] -> half inside [100, 150) => 51 tokens, 3 requests
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/sim-a",
        model: "m1",
        id: "sim",
        thread: "main",
        agent: null,
        agentType: null,
        parent: null,
        first: 80,
        last: 120,
        requests: 6,
        tokens: 102,
        context: 50,
        since: 50,
      },
      // Next prompt at 150 stops window
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/sim-a",
        model: "m1",
        id: "sim",
        thread: "main",
        agent: null,
        agentType: null,
        parent: null,
        first: 150,
        last: 160,
        requests: 2,
        tokens: 500,
        context: 50,
        since: 150,
      },
      {
        day: "2026-11-10",
        harness: "claude-code",
        via: "t3-code",
        project: "org/unbounded",
        model: "m1",
        id: "unb",
        thread: "main",
        agent: null,
        agentType: null,
        parent: null,
        first: 110,
        last: 120,
        requests: 1,
        tokens: 100,
        context: 50,
        since: null,
      },
    );

    const res = pullSpends(tables);
    expect(res.linked).toBe(3);
    expect(res.joined).toBe(3);
    expect(res.unbounded).toBe(1);
    expect(res.spanning).toBe(102);
    expect(
      res.spends.map((s) => [s.pull.project, s.tokens, s.requests, s.runs, s.seconds]),
    ).toEqual([
      ["org/sim-a", 26, 2, 1, 20],
      ["org/sim-b", 25, 1, 1, 20],
    ]);

    // Top-10 stability test: 12 pulls on 2026-11-20 with tied tokens=100 at positions 9, 10, 11
    const topTables = makeEmptyTables();
    for (let i = 0; i < 12; i++) {
      const id = `p-${String(i).padStart(2, "0")}`;
      const tokens = i < 8 ? 1000 - i * 10 : 100;
      topTables.pulls.push({
        day: "2026-11-20",
        harness: "claude-code",
        via: "t3-code",
        project: `org/${id}`,
        model: "m1",
        state: "merged",
        thread: id,
        linkedAt: 100,
      });
      topTables.runs.push({
        day: "2026-11-20",
        harness: "claude-code",
        via: "t3-code",
        project: `org/${id}`,
        model: "m1",
        id,
        thread: "main",
        agent: null,
        agentType: null,
        parent: null,
        first: 110,
        last: 120,
        requests: 1,
        tokens,
        context: 50,
        since: 50,
      });
    }
    const query = findQuery("spend-after-pull")!;
    expect(query.run(topTables, { splitAt: "" })).toEqual(query.run(topTables, {}));
    const spent = query.run(topTables, { splitAt: "2026-11-20" });
    // Before splitAt is empty; from splitAt keeps first 10 in stable order (p-08 and p-09 before p-10/p-11)
    expect(spent.sections[1]!.rows).toEqual([]);
    expect(spent.sections[3]!.rows).toHaveLength(10);
    expect(spent.sections[3]!.rows.map((r) => r.project)).toEqual([
      "org/p-00",
      "org/p-01",
      "org/p-02",
      "org/p-03",
      "org/p-04",
      "org/p-05",
      "org/p-06",
      "org/p-07",
      "org/p-08",
      "org/p-09",
    ]);
  });
});
