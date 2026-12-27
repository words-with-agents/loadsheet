import { readFileSync } from "node:fs";
import {
  parseReport,
  type Report,
  type UsageHourCell,
  type UsageSessionCell,
  type UsageTokenCell,
  type UsageTurnCell,
} from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import { cellUsd, fixPrompt, shareableWrapped, wrappedData, wrappedFixes } from "../src/index.ts";
import type { ModelPrice, PriceTable } from "../src/index.ts";
import {
  agentTimeOf,
  limitsOf,
  PRICES,
  rhythmOf,
  togetherOf,
  toneOf,
  turnLengthsOf,
} from "../src/wrapped/usage.ts";

const fleet = parseReport(
  JSON.parse(
    readFileSync(new URL("../../../examples/report.example.json", import.meta.url), "utf8"),
  ),
);

const tokens = (cell: Partial<UsageTokenCell>): UsageTokenCell => ({
  day: "2026-11-20",
  harness: "claude-code",
  via: "cli",
  project: "acme/app",
  thread: "main",
  model: "claude-opus-5-5",
  requests: 1,
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRewrite: 0,
  ...cell,
});

const sessions = (cell: Partial<UsageSessionCell>): UsageSessionCell => ({
  day: "2026-11-20",
  harness: "claude-code",
  via: "cli",
  project: "acme/app",
  thread: "main",
  sessions: 1,
  compacted: 0,
  compactions: 0,
  manualCompactions: 0,
  ...cell,
});

// The example Report's sheets and findings, with usage on three harnesses: a priced Claude model,
// a priced GPT model in a folder with no repository, and a model with no price.
const report: Report = {
  ...fleet,
  usage: {
    tokens: [
      tokens({
        requests: 10,
        input: 1000,
        output: 100_000,
        cacheRead: 1_000_000,
        cacheWrite: 200_000,
        cacheWrite5m: 100_000,
        cacheWrite1h: 50_000,
        activeSeconds: 3600,
      }),
      tokens({
        day: "2026-11-21",
        harness: "codex",
        thread: "subagent",
        project: "~/notes",
        model: "gpt-6-sol",
        requests: 2,
        input: 2000,
        activeSeconds: 1800,
      }),
      tokens({ day: "2026-11-21", harness: "grok", model: "grok-9", input: 500 }),
    ],
    sessions: [
      sessions({ sessions: 3, compacted: 1, compactions: 2, manualCompactions: 1 }),
      sessions({ day: "2026-11-21", harness: "codex", thread: "subagent", project: "~/notes" }),
    ],
    hours: [
      // Friday 23:00 UTC is Saturday 00:00 in Madrid, an hour ahead in November.
      {
        day: "2026-11-20",
        hour: 23,
        harness: "claude-code",
        thread: "main",
        requests: 10,
        turns: 2,
      },
      { day: "2026-11-21", hour: 9, harness: "codex", thread: "main", requests: 3, turns: 1 },
    ],
  },
};

const round1 = (n: number) => Math.round(n * 10) / 10;

const data = wrappedData(report, {
  timeZone: "Europe/Madrid",
  isPublic: (project) => project === "acme/app",
})!;

describe("wrappedData", () => {
  it("ranks tied skill names in locale order and counts every heavy unused skill", () => {
    const sheet = report.sheet.find((row) => row.sessions > 0)!;
    const base = sheet.lines.find((line) => line.ref.kind === "skill")!;
    const names = ["z", "é", "x", "c", "a", "ñ", "b"];
    const lines = [100, 10, 10].flatMap((value, i) =>
      names.map((name) => ({
        ...base,
        scope: "user" as const,
        ref: { kind: "skill" as const, name: name + i },
        item: `skill:${name}${i}` as const,
        tokens: { ...base.tokens, value },
        use: { byModel: i, byUser: 0 },
      })),
    );
    const wrapped = wrappedData({ ...report, sheet: [{ ...sheet, lines }], findings: [] })!;
    const derived = wrapped.derived.perHarness[sheet.harness]!;
    const top = names.sort((a, b) => a.localeCompare(b)).slice(0, 5);
    expect(derived.heavyUnused).toStrictEqual({
      count: 7,
      tokensPerChat: 700,
      top: top.map((name) => ({ name: name + "0", tokens: 100 })),
    });
    expect(derived.topUsedSkills).toStrictEqual(
      top.map((name) => ({ name: name + "2", uses: 2, tokens: 10 })),
    );
  });

  it("sums tokens, sessions and compactions over every cell", () => {
    expect(data.totals).toMatchObject({
      tokens: 1_301_000 + 2000 + 500,
      requests: 13,
      sessions: { main: 3, subagent: 1, all: 4 },
      compactions: 2,
      manualCompactions: 1,
      sessionsCompacted: 1,
    });
    expect(data.window).toMatchObject({
      firstDay: "2026-11-20",
      lastDay: "2026-11-21",
      days: 2,
      activeDays: 2,
      requestedDays: fleet.config.window,
    });
    expect(data.window.perHarness).toEqual({
      "claude-code": ["2026-11-20"],
      codex: ["2026-11-21"],
      grok: ["2026-11-21"],
    });
  });

  it("counts a day with a turn but no tokens as a day used", () => {
    const turn: UsageTurnCell = {
      day: "2026-11-22",
      harness: "codex",
      via: "cli",
      project: "acme/app",
      thread: "main",
      turns: 1,
      interrupted: 1,
      timed: 0,
      durationMs: 0,
      toolCalls: 0,
      withSubagents: 0,
    };
    const cancelled = wrappedData({
      ...report,
      usage: {
        ...report.usage!,
        turns: [
          turn,
          { ...turn, day: "2026-11-23", turns: 0 },
          // a harness with no tokens or sessions has no row, so its turns move no day
          { ...turn, day: "2026-11-24", harness: "copilot-chat" },
        ],
      },
    })!;
    expect(cancelled.window.perHarness.codex).toEqual(["2026-11-21", "2026-11-22"]);
    expect(cancelled.window).toMatchObject({ lastDay: "2026-11-22", days: 3, activeDays: 3 });
  });

  it("prices each model at list prices and leaves the unpriced out, counted", () => {
    // Opus: 1000×4 + 100k×20 + 1M×0.20 + (100k + 50k unsplit)×5 + 50k×8, per million.
    expect(data.models.find((m) => m.model === "claude-opus-5-5")?.usd).toBe(3.35);
    expect(data.models.find((m) => m.model === "grok-9")).toMatchObject({ priced: false });
    expect(data.dollars).toMatchObject({
      usd: 3.35,
      unpricedTokens: 500,
      pricedTokens: 1_303_000,
      unpricedModels: ["grok-9"],
    });
    expect(data.dollars.prices.fetched).toBe("2026-11-28");
    expect(data.harnesses.map((h) => h.harness)).toEqual(["claude-code", "codex", "grok"]);
  });

  it("counts a dated Claude id and its alias as one model, priced", () => {
    const both = wrappedData({
      ...report,
      usage: {
        ...report.usage!,
        tokens: [
          tokens({ model: "claude-haiku-4-5-20251001", output: 1_000_000 }),
          tokens({ model: "claude-haiku-4-5", output: 1_000_000 }),
        ],
      },
    })!;
    expect(both.models).toHaveLength(1);
    expect(both.models[0]).toMatchObject({ model: "claude-haiku-4-5", share: 1, usd: 10 });
    expect(both.dayMix["2026-11-20"]?.m).toEqual([["claude-haiku-4-5", 2_000_000]]);
  });

  it.each([
    { aliasPriced: false, usd: 9, pricedTokens: 2_000_000, cacheReadUsdPerMTok: 2 },
    { aliasPriced: true, usd: 13, pricedTokens: 4_000_000, cacheReadUsdPerMTok: 1.5 },
  ])("honors the exact dated Claude price (alias priced: $aliasPriced)", (expected) => {
    const alias = "claude-haiku-4-5";
    const dated = `${alias}-20251001`;
    const price: ModelPrice = {
      input: 1,
      output: 3,
      cacheRead: 1,
      cacheWrite5m: 1,
      cacheWrite1h: 1,
      source: "custom",
    };
    const prices: PriceTable = {
      fetched: "2026-11-28",
      unit: "USD per MTok",
      sources: [price.source],
      models: {
        [dated]: { ...price, output: 7, cacheRead: 2 },
        ...(expected.aliasPriced ? { [alias]: price } : {}),
      },
    };
    const datedCell = tokens({ model: dated, output: 1_000_000, cacheRead: 1_000_000 });
    const aliasCell = tokens({ model: alias, output: 1_000_000, cacheRead: 1_000_000 });
    const wrapped = wrappedData(
      { ...report, usage: { ...report.usage!, tokens: [datedCell, aliasCell] } },
      { prices },
    )!;

    expect(wrapped.models).toMatchObject([
      { model: alias, tokens: 4_000_000, priced: true, usd: expected.usd },
    ]);
    expect(wrapped.dollars).toMatchObject({
      usd: expected.usd,
      pricedTokens: expected.pricedTokens,
      unpricedTokens: 4_000_000 - expected.pricedTokens,
    });
    expect(wrapped.harnesses.find((h) => h.harness === "claude-code")?.usd).toBe(expected.usd);
    expect(wrapped.doctor.perHarness.find((h) => h.harness === "claude-code")).toMatchObject({
      cacheReadUsdPerMTok: expected.cacheReadUsdPerMTok,
    });
    expect(cellUsd(datedCell, prices)).toBe(9);
  });

  it("finds the busiest day and each day's top harnesses and models", () => {
    expect(data.busiestDay.byTokens).toEqual({
      day: "2026-11-20",
      tokens: 1_301_000,
      sessions: 3,
      subagentSessions: 0,
      requests: 10,
    });
    expect(data.dayMix["2026-11-21"]).toEqual({
      h: [
        ["codex", 2000],
        ["grok", 500],
      ],
      m: [
        ["gpt-6-sol", 2000],
        ["grok-9", 500],
      ],
    });
  });

  it("names repositories, folds folders into no repository and flags public ones", () => {
    expect(data.projectCount).toBe(2);
    expect(data.projects).toEqual([
      {
        project: "acme/app",
        public: true,
        tokens: 1_301_500,
        share: 0.9985,
        sessions: 3,
        compactions: 2,
      },
      {
        project: "no repository",
        public: false,
        tokens: 2000,
        share: 0.0015,
        sessions: 0,
        compactions: 0,
      },
    ]);
  });

  it("puts requests on the viewer's weekday and hour, and adds up active time", () => {
    expect(data.rhythm?.requests[5]?.[0]).toBe(10);
    expect(data.rhythm?.requests[5]?.[10]).toBe(3);
    expect(data.rhythm?.requests.flat().reduce((a, b) => a + b, 0)).toBe(13);
    expect(data.rhythm?.activeHoursPerDay).toEqual({ "2026-11-21": 2 });
    expect(data.agentTime).toEqual({ hours: 2, mainHours: 1, subHours: 1, days: 0.1 });
  });

  it("has no Wrapped when the token rows add up to nothing", () => {
    const usage = {
      ...report.usage!,
      tokens: report.usage!.tokens.map((cell) => tokens({ day: cell.day })),
    };
    expect(wrappedData({ ...report, usage })).toBeUndefined();
  });

  it("omits rhythm for subagent requests and turns without main requests", () => {
    const usage = {
      ...report.usage!,
      hours: report.usage!.hours!.map((cell, index) =>
        index === 0 ? { ...cell, requests: 0 } : { ...cell, thread: "subagent" as const },
      ),
    };
    expect(wrappedData({ ...report, usage })?.rhythm).toBeUndefined();
  });

  it("keeps description savings distinct from manual-only savings", () => {
    expect(wrappedFixes(data)).toContainEqual({
      kind: "shorten-descriptions",
      count: 1,
      saves: 110,
    });
    expect(wrappedFixes(data)).toContainEqual({ kind: "hide-manual-only", count: 1, saves: 47 });
  });

  it("omits informational retention findings without edits", () => {
    expect(wrappedFixes(data, "codex").map((fix) => fix.kind)).not.toContain("keep-year");
    expect(wrappedFixes(data).map((fix) => fix.kind)).not.toContain("fit-list");
  });

  it("offers a listing change only for the harness with the settings edit", () => {
    const finding = report.findings.find((entry) => entry.rule === "invisible-skill")!;
    const withEdit = wrappedData({
      ...report,
      findings: [
        {
          ...finding,
          where: [...finding.where, { machine: "laptop", harness: "codex" }],
          fixes: [
            {
              machine: "laptop",
              action: "set",
              path: "~/.claude/settings.json",
              set: { key: "env.SLASH_COMMAND_TOOL_CHAR_BUDGET", value: "16000" },
            },
          ],
        },
      ],
    })!;
    expect(wrappedFixes(withEdit, "claude-code")).toContainEqual({ kind: "fit-list", count: 1 });
    expect(wrappedFixes(withEdit, "codex")).toEqual([]);
  });

  it("marks skill use as unmeasured when the harness records no skill calls", () => {
    expect(data.derived.perHarness["claude-code"]!.usesMeasured).toBe(true);
    const blind = wrappedData({
      ...report,
      coverage: report.coverage.map((row) => ({
        ...row,
        signals: { ...row.signals, modelUse: "none" as const },
      })),
    })!;
    expect(blind.derived.perHarness["claude-code"]!.usesMeasured).toBe(false);
    // one fleet host that records skill calls can't vouch for another that doesn't
    const own = report.coverage.find((row) => row.harness === "claude-code")!;
    const mixed = wrappedData({
      ...report,
      coverage: [
        ...report.coverage,
        { ...own, signals: { ...own.signals, userUse: "none" as const } },
      ],
    })!;
    expect(mixed.derived.perHarness["claude-code"]!.usesMeasured).toBe(false);
    // a host without the harness installed and without its chats doesn't count
    const idle = wrappedData({
      ...report,
      coverage: [
        ...report.coverage,
        {
          ...own,
          machine: "idle",
          installed: false,
          sessions: 0,
          signals: { ...own.signals, userUse: "none" as const },
        },
      ],
    })!;
    expect(idle.derived.perHarness["claude-code"]!.usesMeasured).toBe(true);
  });

  it("reads the skills and fixes of the harnesses with sessions, the one with most tokens first", () => {
    expect(data.derived.headlineHarness).toBe("claude-code");
    expect(Object.keys(data.derived.perHarness)).toEqual(["claude-code", "codex"]);
    const doc = data.doctor.perHarness.find((h) => h.harness === "claude-code")!;
    const back = data.derived.perHarness["claude-code"]!.contextBack;
    expect(back.tokensPerChat).toBe(doc.applyFixes.tokensPerChat);
    const dead = doc.breakdown.find((row) => row.rule === "dead-skill");
    expect(back.removeUnused).toEqual({ items: dead?.items ?? 0, tokens: dead?.tokens ?? 0 });
    expect(doc.mainSessions).toBe(3);
    expect(doc.mainRequests).toBe(10);
    expect(doc.cacheReadUsdPerMTok).toBe(0.2);
    expect(data.skills.every((skill) => skill.harness !== "cursor")).toBe(true);
    const prompt = fixPrompt(data).split("\n");
    expect(prompt[0]).toBe(
      "Apply these loadsheet fixes to my Claude Code setup. Run `npx loadsheet --json` to get the exact edits.",
    );
    expect(prompt).toHaveLength(1 + wrappedFixes(data).length);
  });

  it("leaves out agents at once, turn lengths, limits and tone with too little data", () => {
    expect(data.together).toBeUndefined();
    expect(data.turnLengths).toBeUndefined();
    expect(data.limits).toBeUndefined();
    expect(data.tone).toBeUndefined();
  });

  describe("from Codex's weekly limit readings", () => {
    // Window A resets at noon on 10 November, when window B starts; B resets a week later.
    const resetA = Date.parse("2026-11-10T12:00:00Z") / 1000;
    const resetB = resetA + 7 * 86_400;
    const limit = (
      day: string,
      resetsAt: number,
      usedPercent: number,
      peakUsedPercent = usedPercent,
    ) => ({
      day,
      harness: "codex",
      windowMinutes: 10_080,
      usedPercent,
      at: resetsAt - 86_400,
      resetsAt,
      peakUsedPercent,
      reached: 0,
    });
    const spend = (day: string) =>
      tokens({ day, harness: "codex", model: "gpt-6-sol", requests: 1, input: 1_000_000 });
    const codexHour = (hour: number, requests: number): UsageHourCell => ({
      day: "2026-11-10",
      hour,
      harness: "codex",
      thread: "main",
      requests,
      turns: 0,
    });
    const limitsWith = (cells: ReturnType<typeof limit>[], hours: UsageHourCell[]) =>
      wrappedData({
        ...report,
        usage: {
          ...report.usage!,
          tokens: ["2026-11-01", "2026-11-05", "2026-11-10", "2026-11-12"].map(spend),
          limits: cells,
          hours,
        },
      })!.limits;
    // Window Z, the week before A, holds 1 November.
    const resetZ = resetA - 7 * 86_400;
    // the reset day's last reading, 1%, is B's first; a higher peak could be A's end or B's start
    const straddle = (peak = 1, after = 30) => [
      limit("2026-11-05", resetA, 40),
      limit("2026-11-10", resetB, 1, peak),
      limit("2026-11-12", resetB, after),
    ];

    it("matches standalone prices and request counts on a weekly reset day", () => {
      const cells = ["2026-11-05", "2026-11-10", "2026-11-12"].map(spend);
      const hours = [codexHour(14, 3)];
      const limits = straddle();
      const usage = { ...report.usage!, tokens: cells, hours, limits };
      const standalone = limitsOf(limits, cells, hours, PRICES);
      expect(standalone).toBeDefined();
      expect(wrappedData({ ...report, usage })!.limits).toStrictEqual(standalone);
    });

    it("keeps resets an hour apart and assigns an overlapping reading to the first seen", () => {
      const later = limit("2026-11-05", resetA + 3600, 30);
      const earlier = limit("2026-11-05", resetA, 40);
      const overlap = limit("2026-11-05", resetA + 1, 80);
      expect(limitsWith([later, earlier, overlap], [])!.perWeek).toStrictEqual([
        { resetsAt: resetA, peakPct: 40, usd: 2 },
        { resetsAt: resetA + 3600, peakPct: 80, usd: 4 },
      ]);
      expect(limitsWith([earlier, later, overlap], [])!.perWeek.map((w) => w.peakPct)).toEqual([
        80, 30,
      ]);
    });

    it("gives a reset day's spend to the one window all its requests fell in", () => {
      const limits = limitsWith(straddle(), [codexHour(9, 3)])!;
      expect(limits.perWeek.map((week) => week.peakPct)).toEqual([40, 30]);
      const [a, b] = limits.perWeek;
      expect(a!.usd).toBeCloseTo(2 * b!.usd, 2);
      expect(limits.usdPer1Pct).toBeCloseTo((a!.usd + b!.usd) / 70, 2);
    });

    it("leaves out a window whose peak a reset day's higher reading could have raised", () => {
      // 100% on the reset day could be A's or B's; B later reads 100% itself, A never above 40%
      const limits = limitsWith(
        [limit("2026-11-01", resetZ, 50), ...straddle(100, 100)],
        [codexHour(9, 3)],
      )!;
      expect(limits.perWeek.map((week) => week.resetsAt)).toEqual([resetZ, resetB]);
      expect(limits.perWeek.map((week) => week.peakPct)).toEqual([50, 100]);
      expect([limits.weeks, limits.maxedWeeks]).toEqual([2, 1]);
      // A's $2 over its unsure 40% stays out of the price
      const [z, b] = limits.perWeek;
      expect(limits.usdPer1Pct).toBeCloseTo((z!.usd + b!.usd) / 150, 2);
      // 100% at 13:00 then 99% at 14:00, both B's: neither A nor B is sure of its peak
      expect(
        limitsWith(
          [
            limit("2026-11-01", resetZ, 50),
            limit("2026-11-05", resetA, 40),
            limit("2026-11-10", resetB, 99, 100),
          ],
          [codexHour(15, 2)],
        ),
      ).toBeUndefined();
    });

    it("leaves out the old window when a reset day's peak ties the new window's reading", () => {
      // 100% just before noon in A and 100% just after in B: the day keeps 100 and a peak of 100
      const limits = limitsWith(
        [
          limit("2026-11-01", resetZ, 50),
          limit("2026-11-05", resetA, 40),
          limit("2026-11-10", resetB, 100, 100),
        ],
        [codexHour(15, 2)],
      )!;
      expect(limits.perWeek.map((week) => week.resetsAt)).toEqual([resetZ, resetB]);
      expect([limits.weeks, limits.maxedWeeks]).toEqual([2, 1]);
    });

    it("leaves the price out when a reset day's spend can't be placed or no window is used enough", () => {
      // requests on both sides of the reset: their costs differ, so neither window's spend is
      // known, and B is under 10% anyway
      expect(limitsWith(straddle(1, 5), [codexHour(9, 1), codexHour(15, 1)])).toBeUndefined();
      // a reset at 12:20 splits the 12:00 hour, so its requests could be either window's
      const late = 20 * 60;
      expect(
        limitsWith(
          [
            limit("2026-11-05", resetA + late, 40),
            limit("2026-11-10", resetB + late, 1),
            limit("2026-11-12", resetB + late, 30),
          ],
          [codexHour(12, 3)],
        ),
      ).toBeUndefined();
      // the reset day's last reading is A's, but a request at 15:00 left none and is past A's end
      expect(
        limitsWith(
          [
            limit("2026-11-05", resetA, 40),
            limit("2026-11-10", resetA, 45),
            limit("2026-11-12", resetB, 30),
          ],
          [codexHour(15, 3)],
        ),
      ).toBeUndefined();
      // the same, with A ending at 12:29:59 and B a week and a second later
      const oddA = resetA + 29 * 60 + 59;
      expect(
        limitsWith(
          [
            limit("2026-11-05", oddA, 40),
            limit("2026-11-10", oddA, 45),
            limit("2026-11-12", oddA + 7 * 86_400 + 1, 30),
          ],
          [codexHour(15, 3)],
        ),
      ).toBeUndefined();
      expect(limitsWith(straddle(), [])).toBeUndefined();
      expect(
        limitsWith([limit("2026-11-05", resetA, 5), limit("2026-11-12", resetB, 7)], []),
      ).toBeUndefined();
    });
  });

  describe("from the turn, hour and session counters", () => {
    const turn = (cell: Partial<UsageTurnCell>): UsageTurnCell => ({
      day: "2026-11-20",
      harness: "claude-code",
      via: "cli",
      project: "acme/app",
      thread: "main",
      turns: 0,
      interrupted: 0,
      timed: 0,
      durationMs: 0,
      toolCalls: 0,
      withSubagents: 0,
      ...cell,
    });
    const hour = (
      day: string,
      at: number,
      activeSeconds: number,
      harness = "codex",
    ): UsageHourCell => ({
      day,
      hour: at,
      harness,
      thread: "main",
      requests: 1,
      turns: 0,
      activeSeconds,
    });
    const input: Report = {
      ...report,
      usage: {
        ...report.usage!,
        sessions: [
          ...report.usage!.sessions,
          // 4 of these 44 sessions only ever had a brief an agent wrote, so they have no tone
          sessions({ sessions: 44, spoke: 40, yelled: 1 }),
          sessions({ harness: "codex", sessions: 8, spoke: 8, yelled: 4 }),
          sessions({ harness: "codex", thread: "subagent", sessions: 40, yelled: 0 }),
          sessions({ harness: "grok", sessions: 50 }),
        ],
        turns: [
          // 100 timed turns: 40 under 30 s, 30 of 30 s to 1 min, 20 of 1 to 2 min, 10 of 2 to 5 min
          turn({
            turns: 60,
            spoke: 60,
            timed: 60,
            longer: [60, 40, 20, 10, 0, 0, 0, 0, 0, 0],
            yelled: 2,
            shouted: 1,
          }),
          turn({
            harness: "codex",
            turns: 40,
            spoke: 30,
            timed: 40,
            longer: [40, 20, 10, 0, 0, 0, 0, 0, 0, 0],
          }),
          turn({ harness: "codex", spoke: 10, yelled: 6, swore: 3, thanked: 5 }),
          // a subagent's turns are no turn of yours, nor are another harness's prompts read for tone
          turn({
            thread: "subagent",
            turns: 500,
            timed: 500,
            longer: [500, 500, 0, 0, 0, 0, 0, 0, 0, 0],
          }),
          turn({ harness: "grok", turns: 900 }),
        ],
        hours: [
          hour("2026-11-20", 9, 3600 * 2),
          hour("2026-11-20", 9, 1800, "claude-code"),
          hour("2026-11-20", 10, 3600),
          hour("2026-11-21", 22, 3600 * 4),
          hour("2026-11-22", 8, 900),
        ],
      },
    };
    const counted = wrappedData(input, { timeZone: "Europe/Madrid" })!;

    it("matches the standalone counters for the same conversations", () => {
      const usage = input.usage!;
      expect(counted.tone).toStrictEqual(toneOf(usage.turns!, usage.sessions));
      expect(counted.turnLengths).toStrictEqual(turnLengthsOf(usage.turns!));
      expect(counted.agentTime).toStrictEqual(agentTimeOf(usage.tokens));
    });

    it("averages each day's busiest hour of agents at once, every harness together", () => {
      expect(counted.together).toEqual({
        avgPeak: round1((2.5 + 4 + 0.25) / 3),
        peak: 4,
        // 22:00 UTC is 23:00 in Madrid
        peakAt: "2026-11-21T23:00",
        peakDay: "2026-11-21",
        perDay: { "2026-11-20": 2.5, "2026-11-21": 4, "2026-11-22": 0.3 },
      });
    });

    it("buckets main turns by length and reads the median and 90th percentile off the buckets", () => {
      expect(counted.turnLengths?.count).toBe(100);
      expect(counted.turnLengths?.buckets.slice(0, 5)).toEqual([
        { label: "<30s", n: 40 },
        { label: "30s–1m", n: 30 },
        { label: "1–2m", n: 20 },
        { label: "2–5m", n: 10 },
        { label: "5–10m", n: 0 },
      ]);
      // the 50th turn is a third into 30 s to 1 min; the 90th ends the 1 to 2 min bucket
      expect(counted.turnLengths?.medianSeconds).toBe(40);
      expect(counted.turnLengths?.p90Seconds).toBe(120);
    });

    it("rates yelling per harness by the prompts and sessions you wrote, in the harnesses that read tone", () => {
      expect(counted.tone).toEqual({
        prompts: 100,
        yelled: 8,
        shouted: 1,
        swore: 3,
        thanked: 5,
        sessions: 40 + 8,
        sessionsYelled: 5,
        // codex's 8 sessions count in the total but are too few for a row of their own
        perHarness: {
          "claude-code": { prompts: 60, yelled: 2, sessions: 40, sessionsYelled: 1 },
        },
      });
    });
  });

  it("is undefined without token usage", () => {
    expect(wrappedData({ ...fleet, usage: undefined })).toBeUndefined();
  });
});

describe("shareableWrapped", () => {
  it("renames every project not known to be public, wherever it appears", () => {
    const local = wrappedData(report, { favicons: { "acme/app": "data:," } })!;
    const shared = shareableWrapped(local);
    expect(shared.projects.map((p) => p.project)).toEqual(["private project", "no repository"]);
    expect(shared.favicons).toEqual({});
    expect(JSON.stringify(shared)).not.toContain("acme/app");
    expect(local.projects[0]?.project).toBe("acme/app");
  });

  it("handles zero hidden projects, prefix overlaps, and regex metacharacters", () => {
    const allPublic = wrappedData(report, {
      isPublic: () => true,
      favicons: { "acme/app": "data:," },
    })!;
    expect(shareableWrapped(allPublic)).toEqual(allPublic);

    const overlapping = wrappedData({
      ...report,
      usage: {
        ...report.usage!,
        tokens: [
          tokens({ project: "acme/app-web", output: 2000 }),
          tokens({ project: "acme/app", output: 1000 }),
          tokens({ project: "acme/agent.v2+beta", output: 500 }),
          tokens({ project: "acme/foo(bar)[1]", output: 400 }),
        ],
      },
    })!;
    const withSetValue = {
      ...overlapping,
      doctor: {
        ...overlapping.doctor,
        settingsFixes: [
          {
            rule: "test",
            harness: "claude-code",
            evidence: {},
            set: [
              {
                key: "note",
                value:
                  "seen acme/app-web then acme/app then acme/agent.v2+beta and acme/foo(bar)[1]",
              },
            ],
          },
        ],
      },
    };
    const shared = shareableWrapped(withSetValue);
    expect(shared.doctor.settingsFixes[0]!.set[0]!.value).toBe(
      "seen private project then private project then private project and private project",
    );
  });
});

describe("wrappedData edge cases", () => {
  it("keeps every harness and breaks daily ties in that day's input order", () => {
    const ids = Array.from({ length: 34 }, (_, i) => `h${i}`);
    const day = "2026-11-21";
    const usage = {
      sessions: [],
      tokens: [
        ...ids.map((harness) => tokens({ harness, model: "shared", input: 1 })),
        tokens({ harness: "h0", model: "first", input: 1 }),
        tokens({ day, harness: "h33", model: "last", input: 0 }),
        tokens({ day, harness: "h32", model: "first", input: 2 }),
        tokens({ day, harness: "h0", model: "shared", input: 2 }),
        tokens({ day, harness: "h33", model: "last", input: 2 }),
      ],
    };
    const wrapped = wrappedData({ ...report, usage })!;
    expect(wrapped.models[0]!.harnesses).toEqual(ids.sort());
    expect(wrapped.window.perHarness.h33).toEqual(["2026-11-20", day]);
    expect(wrapped.dayMix[day]).toStrictEqual({
      h: [
        ["h33", 2],
        ["h32", 2],
      ],
      m: [
        ["last", 2],
        ["first", 2],
      ],
    });
  });

  it("handles session-only days, session-only projects, and single-harness windows", () => {
    const sparse = wrappedData({
      ...report,
      usage: {
        tokens: [tokens({ day: "2026-11-20", project: "acme/app", output: 1000 })],
        sessions: [
          sessions({ day: "2026-11-20", project: "acme/app", sessions: 2 }),
          sessions({ day: "2026-11-22", project: "acme/sessions-only", sessions: 5 }),
        ],
      },
    })!;
    expect(sparse.window).toMatchObject({
      firstDay: "2026-11-20",
      lastDay: "2026-11-22",
      days: 3,
      activeDays: 2,
      perHarness: { "claude-code": ["2026-11-20", "2026-11-22"] },
    });
    expect(sparse.projectCount).toBe(1);
    expect(sparse.projects.map((p) => p.project)).toEqual(["acme/app"]);
    expect(sparse.dayMix["2026-11-20"]).toBeDefined();
    expect(sparse.dayMix["2026-11-22"]).toBeUndefined();
    expect(sparse.busiestDay.bySessions.day).toBe("2026-11-22");
    expect(sparse.busiestDay.byTokens.day).toBe("2026-11-20");
  });
});

describe("rhythmOf", () => {
  const referenceRhythmOf = (input: Report, timeZone: string) => {
    const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      hourCycle: "h23",
    });
    const requests = weekdays.map(() => Array.from({ length: 24 }, () => 0));
    const worked = new Map<string, Set<number>>();
    for (const cell of input.usage?.hours ?? []) {
      if (cell.thread !== "main" || cell.requests <= 0) continue;
      const parts = Object.fromEntries(
        format
          .formatToParts(Date.parse(`${cell.day}T${String(cell.hour).padStart(2, "0")}:00:00Z`))
          .map((part) => [part.type, part.value]),
      );
      const weekday = weekdays.indexOf(parts.weekday!);
      const hour = Number(parts.hour) % 24;
      requests[weekday]![hour]! += cell.requests;
      const day = `${parts.year}-${parts.month}-${parts.day}`;
      const set = worked.get(day) ?? new Set<number>();
      set.add(hour);
      worked.set(day, set);
    }
    const activeHoursPerDay: Record<string, number> = {};
    for (const day of [...worked.keys()].sort()) activeHoursPerDay[day] = worked.get(day)!.size;
    return { requests, activeHoursPerDay };
  };

  it.each([
    "UTC",
    "Europe/Madrid",
    "America/New_York",
    "Asia/Kolkata",
    "Australia/Lord_Howe",
    "Pacific/Chatham",
    "America/St_Johns",
  ])("matches per-hour formatToParts across a full leap year with DST in %s", (timeZone) => {
    const hours: UsageHourCell[] = [];
    const start = Date.parse("2024-01-01T00:00:00Z");
    for (let d = 0; d < 366; d++) {
      const day = new Date(start + d * 86_400_000).toISOString().slice(0, 10);
      for (let h = 0; h < 24; h++) {
        // Vary sparsity and include multi-harness cells + subagent cells on the same UTC hour.
        if ((d + h) % 5 === 0) continue;
        hours.push({
          day,
          hour: h,
          harness: "claude-code",
          thread: "main",
          requests: ((d * 7 + h) % 9) + 1,
          activeSeconds: 100 + h,
          turns: 1,
        });
        if (h % 6 === 0) {
          hours.push({
            day,
            hour: h,
            harness: "codex",
            thread: "main",
            requests: 2,
            turns: 1,
          });
          hours.push({
            day,
            hour: h,
            harness: "codex",
            thread: "subagent",
            requests: 99,
            activeSeconds: 1000,
            turns: 1,
          });
        }
      }
    }
    const leapReport: Report = {
      ...report,
      usage: { ...report.usage!, hours },
    };
    const expected = referenceRhythmOf(leapReport, timeZone);
    const wrapped = wrappedData(leapReport, { timeZone })!;
    expect(rhythmOf(leapReport, timeZone)).toStrictEqual(expected);
    expect(wrapped.rhythm).toStrictEqual(expected);
    expect(wrapped.together).toStrictEqual(togetherOf(leapReport, timeZone));
    expect(wrapped.together?.peakDay).toBe("2024-01-01");
  });

  it.each([
    ["Asia/Kolkata", "1900-01-01"],
    ["Africa/Freetown", "1939-09-01"],
    ["Pacific/Apia", "2011-12-27"],
  ])("handles historical offsets and skipped dates in %s", (timeZone, start) => {
    const hours = Array.from({ length: 24 * 8 }, (_, i) => ({
      ...report.usage!.hours![0]!,
      day: new Date(Date.parse(start) + i * 3_600_000).toISOString().slice(0, 10),
      hour: i % 24,
      requests: i + 1,
    })).reverse();
    const input = { ...report, usage: { ...report.usage!, hours } };
    expect(rhythmOf(input, timeZone)).toStrictEqual(referenceRhythmOf(input, timeZone));
    expect(wrappedData(input, { timeZone })!.rhythm).toStrictEqual(rhythmOf(input, timeZone));
  });
});
