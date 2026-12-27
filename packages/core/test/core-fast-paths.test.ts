import {
  parseReport,
  resolveConfig,
  type Coverage,
  type Finding,
  type Fix,
  type Grade,
  type Item,
  type Line,
  type Report,
  type Scan,
  type Sheet,
  type Signal,
} from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import { buildReport, renderSummary, renderText } from "../src/index.ts";
import { removeFixes, uniqueFixes } from "../src/fixes.ts";
import type { Install, RuleSheet, Unfiltered } from "../src/rules/rule.ts";
import { fixRows, setupMonth } from "../src/summary/rows.ts";
import { addMachineEdit, fixesFor, removesTarget, unionSavings } from "../src/summary/savings.ts";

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

const makeItem = (id: string, overrides: Partial<Item> = {}): Item => {
  const [kind, ...rest] = id.split(":");
  const name = rest.join(":");
  const item: Item = {
    id,
    ref: { kind: kind as Item["ref"]["kind"], name },
    scope: "user",
    managedBy: "hand",
    path: `~/.claude/skills/${name}`,
    harnesses: ["claude-code"],
    chars: { listed: 160, body: 1000 },
    modelInvocable: true,
    digest: "0000000000000000",
    reaches: [],
  };
  Object.assign(item, overrides);
  return item;
};

const makeLine = (name: string, tokens: number, overrides: Partial<Line> = {}): Line => ({
  item: `skill:${name}`,
  ref: { kind: "skill", name },
  scope: "user",
  managedBy: "hand",
  machines: ["m1", "m2"],
  path: `~/.claude/skills/${name}`,
  chars: { listed: tokens * 4, body: 1000 },
  tokens: { value: tokens, basis: "estimated" },
  exposure: { sessions: 40, share: 1, bare: 0 },
  use: { byModel: 0, byUser: 0 },
  ...overrides,
});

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

const makeReport = (
  machines: string[],
  sheets: Sheet[],
  findings: Finding[],
  coverage?: Coverage[],
): Report =>
  parseReport({
    schema: 1,
    tool: "loadsheet@0.0.1",
    generatedAt: "2026-11-24T12:00:00.000Z",
    mode: machines.length > 1 ? "fleet" : "local",
    machines: machines.map((name) => ({ name, reachable: true })),
    window: ["2026-10-26", "2026-11-24"],
    config: resolveConfig(),
    coverage:
      coverage ??
      machines.flatMap((machine) =>
        sheets.map((sheet) => makeCoverage(machine, sheet.harness, sheet.sessions)),
      ),
    sheet: sheets,
    findings,
    skipped: [],
  });

describe("uniqueFixes fast path and deduplication", () => {
  it("keeps strictly sorted distinct-machine fixes in a fresh array", () => {
    const fixes: Fix[] = [
      { machine: "a", action: "remove", path: "~/x", run: "rm -r ~/x" },
      { machine: "b", action: "remove", path: "~/x", run: "rm -r ~/x" },
      { machine: "c", action: "remove", path: "~/x", run: "rm -r ~/x" },
    ];
    const result = uniqueFixes(fixes);
    expect(result).toStrictEqual(fixes);
    expect(result).not.toBe(fixes);
  });

  it("deduplicates duplicate machines, unsorted machines and undefined machines", () => {
    const fixes: Fix[] = [
      { machine: "b", action: "remove", path: "~/x", run: "rm -r ~/x" },
      { machine: "a", action: "remove", path: "~/x", run: "rm -r ~/x" },
      { machine: "b", action: "remove", path: "~/x", run: "rm -r ~/x" },
      { machine: "a", action: "remove", path: "~/y", run: "rm -r ~/x" },
      { action: "set", path: "~/.claude/settings.json", set: { key: "k", value: 1 } },
      { action: "set", path: "~/.claude/settings.json", set: { key: "k", value: 2 } },
      { action: "set", path: "~/.claude/settings.json", set: { key: "k2", value: 1 } },
    ];
    expect(uniqueFixes(fixes)).toStrictEqual([fixes[0], fixes[1], fixes[4], fixes[6]]);
  });
});

describe("removeFixes with single-item index and reachOf fast path", () => {
  const buildUnfiltered = (
    byMachine: Record<string, Item[]>,
    used: Record<string, string[]> = {},
    wholeFleet = true,
  ): Unfiltered => ({
    wholeFleet,
    machines: Object.keys(byMachine),
    usedBy: (id) => used[id] ?? [],
    tellsUse: () => true,
    items: (machine) =>
      machine === undefined ? Object.values(byMachine).flat() : (byMachine[machine] ?? []),
    cells: () => [],
    sessions: () => 20,
  });

  const buildSheet = (installs: Install[], harness = "claude-code"): RuleSheet => ({
    harness,
    sessions: 20,
    days: 30,
    history: 30,
    machines: [...new Set(installs.map((x) => x.machine))].sort(),
    sessionsOn: () => 20,
    historyOn: () => 30,
    signals: FULL_SIGNALS,
    lines: [],
    installs: (id) => installs.filter((x) => x.item.id === id),
    itemsOn: (machine) => installs.filter((x) => x.machine === machine).map((x) => x.item),
    loadsOn: () => 0,
    usageOn: () => undefined,
    settingsOn: () => undefined,
    rejectedSkills: [],
  });

  it("handles hand (with and without trailing slash), skills, plugin and fleetrc items", () => {
    const handClean = makeItem("skill:clean", { path: "~/.claude/skills/clean" });
    const handSlash = makeItem("skill:slashed", { path: "~/.claude/skills/slashed///" });
    const cli = makeItem("skill:cli", { managedBy: "skills", path: "~/.claude/skills/cli" });
    const plugin = makeItem("skill:plug", { managedBy: "plugin", path: "~/.claude/skills/plug" });
    const fleet = makeItem("skill:fl", {
      managedBy: "fleetrc",
      pack: "source-a",
      path: "~/.claude/skills/fl",
    });
    const all = [handClean, handSlash, cli, plugin, fleet];
    const unfiltered = buildUnfiltered({ m1: all });
    const sheet = buildSheet(all.map((item) => ({ machine: "m1", item })));

    expect(
      removeFixes(sheet, makeLine("clean", 40, { machines: ["m1"] }), unfiltered),
    ).toStrictEqual([
      {
        machine: "m1",
        action: "remove",
        path: "~/.claude/skills/clean",
        run: "rm -r ~/.claude/skills/clean",
      },
    ]);
    expect(
      removeFixes(sheet, makeLine("slashed", 40, { machines: ["m1"] }), unfiltered),
    ).toStrictEqual([
      {
        machine: "m1",
        action: "remove",
        path: "~/.claude/skills/slashed///",
        run: "rm -r ~/.claude/skills/slashed",
      },
    ]);
    expect(removeFixes(sheet, makeLine("cli", 40, { machines: ["m1"] }), unfiltered)).toStrictEqual(
      [
        {
          machine: "m1",
          action: "remove",
          path: "~/.claude/skills/cli",
          run: "npx skills remove cli --global --agent claude-code --yes",
        },
      ],
    );
    expect(
      removeFixes(sheet, makeLine("plug", 40, { machines: ["m1"] }), unfiltered),
    ).toStrictEqual([]);
    expect(removeFixes(sheet, makeLine("fl", 40, { machines: ["m1"] }), unfiltered)).toStrictEqual([
      { machine: "m1", action: "remove", path: "~/.claude/skills/fl", run: "fleetrc remove fl" },
    ]);
  });

  it("falls back cleanly when items share path, share id, or have non-empty reaches", () => {
    const target = makeItem("skill:a", { path: "~/.claude/skills/shared" });
    const coLocatedUsed = makeItem("skill:b", { path: "~/.claude/skills/shared" });
    const coLocatedUnused = makeItem("skill:c", { path: "~/.claude/skills/pair" });
    const pairTarget = makeItem("skill:d", { path: "~/.claude/skills/pair" });
    const reaching = makeItem("skill:reach", {
      path: "~/.claude/skills/reach",
      reaches: ["~/.claude/skills/dep"],
    });
    const dep = makeItem("skill:dep", { path: "~/.claude/skills/dep" });
    const missingReach = makeItem("skill:miss", {
      path: "~/.claude/skills/miss",
      reaches: ["~/.claude/skills/does-not-exist"],
    });

    const items = [target, coLocatedUsed, coLocatedUnused, pairTarget, reaching, dep, missingReach];
    const unfiltered = buildUnfiltered({ m1: items }, { "skill:b": ["claude-code"] });
    const sheet = buildSheet(items.map((item) => ({ machine: "m1", item })));

    // Same path has an item used by this harness -> skipped completely.
    expect(removeFixes(sheet, makeLine("a", 40, { machines: ["m1"] }), unfiltered)).toStrictEqual(
      [],
    );
    // Same path has another unused item -> hand item hides instead of rm -r.
    expect(removeFixes(sheet, makeLine("d", 40, { machines: ["m1"] }), unfiltered)).toStrictEqual([
      {
        machine: "m1",
        action: "hide-from-model",
        path: "~/.claude/skills/pair/SKILL.md",
        set: { key: "disable-model-invocation", value: true },
      },
    ]);
    // Non-empty reaches pointing at another item -> hand item hides instead of rm -r.
    expect(
      removeFixes(sheet, makeLine("reach", 40, { machines: ["m1"] }), unfiltered),
    ).toStrictEqual([
      {
        machine: "m1",
        action: "hide-from-model",
        path: "~/.claude/skills/reach/SKILL.md",
        set: { key: "disable-model-invocation", value: true },
      },
    ]);
    // Missing path in reaches -> unknown reach -> hides.
    expect(
      removeFixes(sheet, makeLine("miss", 40, { machines: ["m1"] }), unfiltered),
    ).toStrictEqual([
      {
        machine: "m1",
        action: "hide-from-model",
        path: "~/.claude/skills/miss/SKILL.md",
        set: { key: "disable-model-invocation", value: true },
      },
    ]);
  });
});

describe("summary rows: maskNames, fixRows and setupMonthWithScoped", () => {
  it("masks single names (plain, namespaced, and placeholder-overlapping) and deduplicates identical places", () => {
    const lines = [
      makeLine("alpha", 50),
      makeLine("pkg:beta", 50),
      makeLine("a", 50),
      makeLine("x<", 50),
    ];
    const findings: Finding[] = [
      {
        id: "dead-skill:skill:alpha",
        rule: "dead-skill",
        level: "cut",
        item: "skill:alpha",
        where: [
          { machine: "m1", harness: "claude-code" },
          { machine: "m2", harness: "claude-code" },
        ],
        evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
        savesTokens: { value: 50, basis: "estimated" },
        fixes: [
          {
            machine: "m1",
            action: "remove",
            path: "~/.claude/skills/alpha",
            run: "rm -r ~/.claude/skills/alpha",
          },
          {
            machine: "m2",
            action: "remove",
            path: "~/.claude/skills/alpha",
            run: "rm -r ~/.claude/skills/alpha",
          },
        ],
      },
      {
        id: "dead-skill:skill:pkg:beta",
        rule: "dead-skill",
        level: "cut",
        item: "skill:pkg:beta",
        where: [{ machine: "m1", harness: "claude-code" }],
        evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
        savesTokens: { value: 50, basis: "estimated" },
        fixes: [
          {
            machine: "m1",
            action: "hide-from-model",
            path: "~/.claude/settings.json",
            set: { key: "skillOverrides.pkg:beta", value: "user-invocable-only" },
          },
          {
            machine: "m2",
            action: "remove",
            path: "~/.claude/skills/beta",
            run: "rm -r ~/.claude/skills/beta",
          },
        ],
      },
      {
        id: "dead-skill:skill:a",
        rule: "dead-skill",
        level: "cut",
        item: "skill:a",
        where: [{ machine: "m1", harness: "claude-code" }],
        evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
        savesTokens: { value: 50, basis: "estimated" },
        fixes: [{ machine: "m1", action: "remove", path: "~/cat" }],
      },
      {
        id: "dead-skill:skill:x<",
        rule: "dead-skill",
        level: "cut",
        item: "skill:x<",
        where: [{ machine: "m1", harness: "claude-code" }],
        evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
        savesTokens: { value: 50, basis: "estimated" },
        fixes: [{ machine: "m1", action: "remove", path: "~/xx<" }],
      },
    ];
    const sheet: Sheet = { harness: "claude-code", sessions: 40, lines };
    const report = makeReport(["m1", "m2"], [sheet], findings);
    const rows = fixRows(report, sheet, { places: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.places).toStrictEqual([
      "~/.claude/skills/<name>  $ rm -r ~/.claude/skills/<name>",
      '~/.claude/settings.json  skillOverrides.<name> = "user-invocable-only"',
      "~/c<n<name>me>t",
      "~/<name>name>",
    ]);
  });

  it("matches exact monthly savings on lockstep, unsorted where, project listings, and fallback paths", () => {
    const skill1 = makeLine("s1", 100, {
      machines: ["m1", "m2", "m3"],
      listings: [
        { machine: "m1", scope: "user", path: "~/.claude/skills/s1", listed: 400 },
        { machine: "m2", scope: "project", path: "~/proj/.claude/skills/s1", listed: 400 },
        { machine: "m3", scope: "user", path: "~/.claude/skills/s1", listed: 200 },
      ],
    });
    const skill2 = makeLine("s2", 80, {
      machines: ["m1", "m2", "m3"],
      listings: [
        { machine: "m1", scope: "user", path: "~/.claude/skills/s2", listed: 320 },
        { machine: "m2", scope: "user", path: "~/.claude/skills/s2", listed: 320 },
        { machine: "m3", scope: "user", path: "~/.claude/skills/s2", listed: 320 },
      ],
    });
    const f1: Finding = {
      id: "dead-skill:skill:s1",
      rule: "dead-skill",
      level: "cut",
      item: "skill:s1",
      // Lockstep where
      where: [
        { machine: "m1", harness: "claude-code" },
        { machine: "m2", harness: "claude-code" },
        { machine: "m3", harness: "claude-code" },
      ],
      evidence: { sessions: 30, days: 30, byModel: 0, byUser: 0 },
      savesTokens: { value: 50, basis: "estimated" },
      fixes: [
        { machine: "m1", action: "remove", path: "~/.claude/skills/s1" },
        { machine: "m2", action: "remove", path: "~/proj/.claude/skills/s1" },
        { machine: "m3", action: "remove", path: "~/.claude/skills/s1" },
      ],
    };
    const f2: Finding = {
      id: "dead-skill:skill:s2",
      rule: "dead-skill",
      level: "cut",
      item: "skill:s2",
      // Unsorted + multi-harness + subset where (omits m2!)
      where: [
        { machine: "m3", harness: "claude-code" },
        { machine: "m2", harness: "codex" },
        { machine: "m1", harness: "claude-code" },
      ],
      evidence: { sessions: 30, days: 30, byModel: 0, byUser: 0 },
      savesTokens: { value: 80, basis: "estimated" },
      fixes: [
        { machine: "m1", action: "remove", path: "~/.claude/skills/s2" },
        { machine: "m2", action: "remove", path: "~/.claude/skills/s2" },
        { machine: "m3", action: "remove", path: "~/.claude/skills/s2" },
      ],
    };
    const sheet: Sheet = { harness: "claude-code", sessions: 60, lines: [skill1, skill2] };
    const cov = [
      makeCoverage("m1", "claude-code", 10),
      makeCoverage("m2", "claude-code", 20),
      makeCoverage("m3", "claude-code", 30),
    ];
    const sortedReport = makeReport(["m1", "m2", "m3"], [sheet], [f1, f2], cov);
    // Unsorted machines forces the general slow path — must match fast path exactly!
    const unsortedReport = makeReport(["m3", "m1", "m2"], [sheet], [f1, f2], cov);

    // m1: 10 * (100 + 80) = 1800
    // m2: project copy for s1 skipped, s2 not in claude-code where -> 0
    // m3: 30 * (50 + 80) = 3900
    // Total: 5700 over 30 days -> 5700/month
    expect(setupMonth(sortedReport, sheet, [f1, f2], true)).toBe(5700);
    expect(setupMonth(unsortedReport, sheet, [f1, f2], true)).toBe(5700);

    // Duplicate item across two rules forces fallback path and counts each item once at max.
    const dupFinding: Finding = { ...f1, id: "manual-only:skill:s1", rule: "manual-only" };
    expect(setupMonth(sortedReport, sheet, [f1, dupFinding], true)).toBe(
      setupMonth(unsortedReport, sheet, [f1, dupFinding], true),
    );
  });
});

describe("summary savings: ownerOf cache, unionSavings fast path and hasRemovePrefix bitmask", () => {
  it("caches ownerOf across identical paths without polluting different harness paths", () => {
    const finding: Finding = {
      id: "dead-skill:skill:mix",
      rule: "dead-skill",
      level: "cut",
      item: "skill:mix",
      where: [{ machine: "m1", harness: "claude-code" }],
      evidence: {},
      fixes: [
        { machine: "m1", action: "remove", path: "~/.claude/skills/mix" },
        { machine: "m2", action: "remove", path: "~/.claude/skills/mix" },
        { machine: "m1", action: "remove", path: "~/.codex/skills/mix" },
        { machine: "m2", action: "remove", path: "~/.codex/skills/mix" },
        { machine: "m1", action: "remove", path: "~/shared/mix" },
      ],
    };
    expect(fixesFor(finding, "claude-code").map((f) => `${f.machine}:${f.path}`)).toStrictEqual([
      "m1:~/.claude/skills/mix",
      "m2:~/.claude/skills/mix",
      "m1:~/shared/mix",
    ]);
    expect(fixesFor(finding, "codex").map((f) => `${f.machine}:${f.path}`)).toStrictEqual([
      "m1:~/.codex/skills/mix",
      "m2:~/.codex/skills/mix",
      "m1:~/shared/mix",
    ]);
  });

  it("computes exact unionSavings on lockstep, swapped duplicate-machine, and unsorted inputs", () => {
    const aligned = makeLine("aligned", 100, {
      machines: ["m1", "m2"],
      listings: [
        { machine: "m1", scope: "user", path: "~/.claude/skills/aligned", listed: 400 },
        { machine: "m2", scope: "user", path: "~/.claude/skills/aligned", listed: 200 },
      ],
    });
    const partial = makeLine("partial", 100, {
      machines: ["m1", "m2"],
      listings: [
        { machine: "m1", scope: "user", path: "~/.claude/skills/partial", listed: 400 },
        { machine: "m2", scope: "user", path: "~/.claude/skills/partial", listed: 400 },
      ],
    });
    const dupMachine = makeLine("dup", 75, {
      machines: ["m1"],
      listings: [
        { machine: "m1", scope: "user", path: "~/.claude/skills/dup-a", listed: 300 },
        { machine: "m1", scope: "user", path: "~/.claude/skills/dup-b", listed: 300 },
      ],
    });
    const sheet: Sheet = {
      harness: "claude-code",
      sessions: 40,
      lines: [aligned, partial, dupMachine],
    };

    const fAligned: Finding = {
      id: "dead-skill:skill:aligned",
      rule: "dead-skill",
      level: "cut",
      item: "skill:aligned",
      where: [
        { machine: "m1", harness: "claude-code" },
        { machine: "m2", harness: "claude-code" },
      ],
      evidence: {},
      fixes: [
        { machine: "m1", action: "remove", path: "~/.claude/skills/aligned" },
        { machine: "m2", action: "remove", path: "~/.claude/skills/aligned" },
      ],
    };
    const fPartial: Finding = {
      id: "dead-skill:skill:partial",
      rule: "dead-skill",
      level: "cut",
      item: "skill:partial",
      where: [
        { machine: "m1", harness: "claude-code" },
        { machine: "m2", harness: "claude-code" },
      ],
      evidence: {},
      fixes: [
        { machine: "m1", action: "remove", path: "~/.claude/skills/other" },
        { machine: "m2", action: "remove", path: "~/.claude/skills/partial" },
      ],
    };
    // Duplicate machine in listings with fixes in opposite order: must fall back and detect full removal.
    const fDupSwapped: Finding = {
      id: "dead-skill:skill:dup",
      rule: "dead-skill",
      level: "cut",
      item: "skill:dup",
      where: [{ machine: "m1", harness: "claude-code" }],
      evidence: {},
      fixes: [
        { machine: "m1", action: "remove", path: "~/.claude/skills/dup-b" },
        { machine: "m1", action: "remove", path: "~/.claude/skills/dup-a" },
      ],
    };
    // Unsorted where must fall back and still count aligned removal.
    const fUnsortedWhere: Finding = {
      ...fAligned,
      where: [...fAligned.where].reverse(),
    };

    expect(
      unionSavings([fAligned, fPartial, fDupSwapped], sheet, { exactRemovals: true }),
    ).toStrictEqual({
      items: 2,
      tokensPerChat: 125,
    });
    expect(unionSavings([fUnsortedWhere], sheet, { exactRemovals: true })).toStrictEqual({
      items: 1,
      tokensPerChat: 50,
    });
  });

  it("matches shallow, intermediate, and >30-slash deep remove prefixes accurately", () => {
    const deepDir = Array.from({ length: 35 }, (_, i) => `d${i}`).join("/");
    let idx = addMachineEdit(undefined, { machine: "m1", action: "remove", path: "root" });
    idx = addMachineEdit(idx, { machine: "m1", action: "remove", path: "~/.claude/skills/foo" });
    idx = addMachineEdit(idx, { machine: "m1", action: "remove", path: deepDir });

    expect(removesTarget(idx, "root/child/file.md", "skill:x")).toBe(true);
    expect(removesTarget(idx, "~/.claude/skills/foo/SKILL.md", "skill:foo")).toBe(true);
    expect(removesTarget(idx, "~/.claude/skills/foobar/SKILL.md", "skill:foobar")).toBe(false);
    expect(removesTarget(idx, `${deepDir}/nested/SKILL.md`, "skill:deep")).toBe(true);
    expect(removesTarget(idx, `${deepDir}x/SKILL.md`, "skill:deepx")).toBe(false);
    expect(removesTarget(idx, "other/a/b/c/d/e", "skill:other")).toBe(false);

    // Shallow-only mask early exit when target is deeper than all remove paths.
    let shallow = addMachineEdit(undefined, { machine: "m1", action: "remove", path: "top" });
    shallow = addMachineEdit(shallow, { machine: "m1", action: "remove", path: "other" });
    expect(removesTarget(shallow, "nope/a/b/c/d/e/f", "skill:z")).toBe(false);
    expect(removesTarget(shallow, "top/a/b/c/d/e/f", "skill:z")).toBe(true);
  });
});

describe("renderText lazy shared-fix grouping", () => {
  it("groups overlapping fixes across findings, including duplicates in the first finding and non-consecutive bodies", () => {
    const sharedFix = (machine: string): Fix => ({
      machine,
      action: "set",
      path: "~/.claude/settings.json",
      set: { key: "env.BUDGET", value: "24000" },
    });
    const ownFix = (machine: string, name: string): Fix => ({
      machine,
      action: "remove",
      path: `~/.claude/skills/${name}`,
    });
    const sheet: Sheet = {
      harness: "claude-code",
      sessions: 40,
      lines: [makeLine("f1", 50), makeLine("f2", 50), makeLine("f3", 50)],
    };
    const findings: Finding[] = [
      {
        id: "invisible-skill:skill:f1",
        rule: "invisible-skill",
        level: "fix",
        item: "skill:f1",
        where: [
          { machine: "m1", harness: "claude-code" },
          { machine: "m2", harness: "claude-code" },
        ],
        evidence: { bare: 5, sessions: 10 },
        // Duplicate m1 sharedFix + non-consecutive m2 sharedFix in the first finding!
        fixes: [sharedFix("m1"), ownFix("m1", "f1"), sharedFix("m1"), sharedFix("m2")],
      },
      {
        id: "invisible-skill:skill:f2",
        rule: "invisible-skill",
        level: "fix",
        item: "skill:f2",
        where: [
          { machine: "m1", harness: "claude-code" },
          { machine: "m2", harness: "claude-code" },
        ],
        evidence: { bare: 5, sessions: 10 },
        fixes: [sharedFix("m2")],
      },
      {
        id: "invisible-skill:skill:f3",
        rule: "invisible-skill",
        level: "fix",
        item: "skill:f3",
        where: [{ machine: "m1", harness: "claude-code" }],
        evidence: { bare: 5, sessions: 10 },
        fixes: [sharedFix("m1")],
      },
    ];
    const text = renderText(makeReport(["m1", "m2"], [sheet], findings));
    // m1 shared fix covers f1 + f3 (and suppresses both duplicate m1 entries from f1's own lines)
    expect(text).toContain("One fix for 2: skill:f1, skill:f3");
    // m2 shared fix covers f1 + f2
    expect(text).toContain("One fix for 2: skill:f1, skill:f2");
    // Own fix on f1 is still printed individually
    expect(text).toContain("~/.claude/skills/f1");
  });

  it("handles findings with zero shared bodies without upgrading maps", () => {
    const sheet: Sheet = {
      harness: "claude-code",
      sessions: 40,
      lines: [makeLine("u1", 50), makeLine("u2", 50)],
    };
    const findings: Finding[] = [
      {
        id: "dead-skill:skill:u1",
        rule: "dead-skill",
        level: "cut",
        item: "skill:u1",
        where: [
          { machine: "m1", harness: "claude-code" },
          { machine: "m2", harness: "claude-code" },
        ],
        evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
        fixes: [
          { machine: "m1", action: "remove", path: "~/.claude/skills/u1" },
          { machine: "m2", action: "remove", path: "~/.claude/skills/u1" },
        ],
      },
      {
        id: "dead-skill:skill:u2",
        rule: "dead-skill",
        level: "cut",
        item: "skill:u2",
        where: [
          { machine: "m1", harness: "claude-code" },
          { machine: "m2", harness: "claude-code" },
        ],
        evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
        fixes: [
          { machine: "m1", action: "remove", path: "~/.claude/skills/u2" },
          { machine: "m2", action: "remove", path: "~/.claude/skills/u2" },
        ],
      },
    ];
    const text = renderText(makeReport(["m1", "m2"], [sheet], findings));
    expect(text).not.toContain("One fix for");
    expect(text).toContain("~/.claude/skills/u1");
    expect(text).toContain("~/.claude/skills/u2");
  });
});

describe("buildReport needsLocalUsage gating", () => {
  it("keeps exact per-machine listing sizes for chars.listed === 0 items (MCPs and mixed skills)", () => {
    const makeScan = (machine: string, items: Item[], cells: Scan["cells"]): Scan => ({
      schema: 1,
      tool: "loadsheet@0.0.1",
      machine,
      scannedAt: "2026-11-24T12:00:00.000Z",
      window: ["2026-10-26", "2026-11-24"],
      coverage: [makeCoverage(machine, "claude-code", 10)],
      items,
      sessions: [
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "cli",
          sessions: 10,
          fixedTokens: 20_000,
          measured: 10,
        },
      ],
      cells,
    });

    const mcp = (path = "~/.claude.json") =>
      makeItem("mcp:github", { path, chars: { listed: 0, body: 0 } });
    const hiddenSkill = makeItem("skill:hidden", {
      modelInvocable: false,
      chars: { listed: 0, body: 500 },
    });
    const mem = makeItem("memory:proj", {
      path: "~/.claude/projects/p/memory/MEMORY.md",
      chars: { listed: 0, body: 200 },
    });

    const scan1 = makeScan(
      "m1",
      [
        mcp(),
        makeItem("skill:mixed", { chars: { listed: 0, body: 400 } }),
        makeItem("skill:measured", { chars: { listed: 240, body: 400 } }),
        hiddenSkill,
        mem,
      ],
      [
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "cli",
          item: "mcp:github",
          sessions: 4,
          bare: 0,
          chars: 1600,
          byModel: 0,
          byUser: 0,
        },
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "cli",
          item: "skill:mixed",
          sessions: 2,
          bare: 0,
          chars: 600,
          byModel: 1,
          byUser: 0,
        },
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "cli",
          item: "skill:measured",
          sessions: 5,
          bare: 0,
          chars: 5000,
          byModel: 1,
          byUser: 0,
        },
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "cli",
          item: "skill:uninstalled",
          sessions: 2,
          bare: 0,
          chars: 500,
          byModel: 1,
          byUser: 0,
        },
      ],
    );
    const scan2 = makeScan(
      "m2",
      [
        mcp(),
        makeItem("skill:mixed", { chars: { listed: 180, body: 400 } }),
        makeItem("skill:measured", { chars: { listed: 240, body: 400 } }),
      ],
      [
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "cli",
          item: "mcp:github",
          sessions: 5,
          bare: 0,
          chars: 4000,
          byModel: 0,
          byUser: 0,
        },
        {
          day: "2026-11-20",
          harness: "claude-code",
          via: "cli",
          item: "skill:mixed",
          sessions: 5,
          bare: 0,
          chars: 1000,
          byModel: 1,
          byUser: 0,
        },
      ],
    );

    const rep = buildReport({
      scans: [scan1, scan2],
      config: resolveConfig(),
      now: new Date("2026-11-24T12:00:00.000Z"),
      tool: "loadsheet@0.0.1",
    });
    const byId = new Map(rep.sheet[0]!.lines.map((l) => [l.item, l]));

    expect(byId.get("mcp:github")?.listings).toStrictEqual([
      { machine: "m1", scope: "user", path: "~/.claude.json", listed: 400 },
      { machine: "m2", scope: "user", path: "~/.claude.json", listed: 800 },
    ]);
    expect(byId.get("skill:mixed")?.listings).toStrictEqual([
      { machine: "m1", scope: "user", path: "~/.claude/skills/mixed", listed: 300 },
      { machine: "m2", scope: "user", path: "~/.claude/skills/mixed", listed: 180 },
    ]);
    expect(byId.get("skill:measured")?.listings).toStrictEqual([
      { machine: "m1", scope: "user", path: "~/.claude/skills/measured", listed: 240 },
      { machine: "m2", scope: "user", path: "~/.claude/skills/measured", listed: 240 },
    ]);
    expect(byId.get("skill:hidden")?.listings).toStrictEqual([]);
    expect(byId.get("skill:uninstalled")?.chars.listed).toBe(250);
    expect(byId.has("memory:proj")).toBe(false);
    // Render summary & text smoke check on the report with zero-listed items
    expect(renderSummary(rep)).toContain("Claude Code");
    expect(renderText(rep)).toContain("mcp:github");
  });
});

describe("buildReport fused filterSingleUsage (heaviestThreads + withoutRuleParts)", () => {
  it("matches unsorted sumUsage fallback across >500 threads, activity-kept titles, filters, and immutability", () => {
    const day = "2026-11-20";
    const at = Date.parse(`${day}T10:00:00.000Z`) / 1000;
    const threads = Array.from({ length: 620 }, (_, i) => ({
      day,
      harness: "claude-code",
      via: i % 2 === 0 ? "cli" : "t3-code",
      project: "org/app",
      id: `th-${String(i).padStart(4, "0")}`,
      requests: 1 + (i % 7),
      tokens: 1000 + ((i * 997) % 100_000),
    }));
    // Sort threads strictly by (day, harness, via, project, id) as `toScan` emits them.
    threads.sort((a, b) =>
      a.via < b.via ? -1 : a.via > b.via ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    const titles = Array.from({ length: 620 }, (_, i) => ({
      harness: "claude-code",
      id: `th-${String(i).padStart(4, "0")}`,
      title: `Thread ${i}`,
    }));
    // Put the lightest thread (tokens=1000, i=0 -> definitely outside top 500!) into activity
    // to verify its title is STILL preserved.
    const activity = [
      {
        harness: "claude-code",
        id: "th-0000",
        via: "cli",
        agent: "ag-1",
        project: "org/app",
        model: "claude-opus-4-6",
        runs: [at, at + 60, 2],
      },
    ];
    const agents = [{ harness: "claude-code", id: "th-0000", agent: "ag-1", type: "Explore" }];
    const turns = [
      {
        day,
        harness: "claude-code",
        via: "cli",
        project: "org/app",
        thread: "main" as const,
        turns: 3,
        interrupted: 0,
        timed: 2,
        durationMs: 5000,
        toolCalls: 4,
        withSubagents: 1,
        longer: [1, 2, 0, 0],
      },
    ];
    const makeScan = (reverseThreads = false): Scan => ({
      schema: 1,
      tool: "loadsheet@0.0.1",
      machine: "m1",
      scannedAt: "2026-11-24T12:00:00.000Z",
      window: ["2026-10-26", "2026-11-24"],
      coverage: [makeCoverage("m1", "claude-code", 10)],
      items: [],
      sessions: [
        {
          day,
          harness: "claude-code",
          via: "cli",
          sessions: 10,
          fixedTokens: 20_000,
          measured: 10,
        },
      ],
      cells: [],
      usage: {
        sessions: [
          {
            day,
            harness: "claude-code",
            via: "cli",
            project: "org/app",
            thread: "main",
            sessions: 5,
            compacted: 0,
            compactions: 0,
            manualCompactions: 0,
          },
        ],
        tokens: [
          {
            day,
            harness: "claude-code",
            via: "cli",
            project: "org/app",
            thread: "main",
            model: "claude-opus-4-6",
            requests: 10,
            input: 1000,
            output: 200,
            reasoning: 0,
            cacheRead: 5000,
            cacheWrite: 500,
            cacheWrite5m: 500,
            cacheWrite1h: 0,
            cacheRewrite: 0,
          },
        ],
        turns: turns.map((t) => ({ ...t, longer: [...t.longer] })),
        threads: reverseThreads ? [...threads].reverse() : threads.map((t) => ({ ...t })),
        titles: titles.map((t) => ({ ...t })),
        activity: activity.map((a) => ({ ...a, runs: [...a.runs] })),
        agents: agents.map((a) => ({ ...a })),
        subagents: [
          {
            day,
            harness: "claude-code",
            via: "cli",
            type: "Explore",
            model: "claude-opus-4-6",
            requests: 5,
            context: 10_000,
          },
        ],
        wakes: [{ day, harness: "claude-code", via: "cli", id: "th-0000", kind: "pull", wakes: 2 }],
        pullSpend: [{ day, harness: "claude-code", via: "cli", pulls: 1, joined: 1, tokens: 500 }],
      },
    });

    const now = new Date("2026-11-24T12:00:00.000Z");
    const sortedScan = makeScan(false);
    const unsortedScan = makeScan(true);

    // Unfiltered local report: fast fused path vs unsorted sumUsage+heaviestThreads fallback
    const fastUnfiltered = buildReport({
      scans: [sortedScan],
      config: resolveConfig(),
      now,
      tool: "loadsheet@0.0.1",
    });
    const slowUnfiltered = buildReport({
      scans: [unsortedScan],
      config: resolveConfig(),
      now,
      tool: "loadsheet@0.0.1",
    });
    expect(fastUnfiltered).toStrictEqual(slowUnfiltered);
    expect(fastUnfiltered.usage?.threads).toHaveLength(500);
    // Activity thread outside top 500 still keeps its title
    expect(fastUnfiltered.usage?.titles?.some((t) => t.id === "th-0000")).toBe(true);
    expect(fastUnfiltered.usage?.subagents).toBeUndefined();
    expect(fastUnfiltered.usage?.wakes).toBeUndefined();
    expect(fastUnfiltered.usage?.pullSpend).toBeUndefined();

    // Filtered report (<=500 threads after via filter + usageWindow)
    const filteredConfig = {
      ...resolveConfig({ via: { include: ["cli"], exclude: [] } }),
      usageWindow: 10,
    };
    const fastFiltered = buildReport({
      scans: [sortedScan],
      config: filteredConfig,
      now,
      tool: "loadsheet@0.0.1",
    });
    const slowFiltered = buildReport({
      scans: [unsortedScan],
      config: filteredConfig,
      now,
      tool: "loadsheet@0.0.1",
    });
    expect(fastFiltered).toStrictEqual(slowFiltered);
    expect(fastFiltered.usage?.threads).toHaveLength(310);

    // Immutability: mutating report output must not touch caller's Scan
    fastUnfiltered.usage!.turns![0]!.longer![0] = 999;
    fastUnfiltered.usage!.threads![0]!.tokens = -1;
    fastUnfiltered.usage!.titles![0]!.title = "mutated";
    fastUnfiltered.usage!.activity![0]!.runs[0] = -1;
    expect(sortedScan.usage!.turns![0]!.longer![0]).toBe(1);
    expect(sortedScan.usage!.threads!.every((t) => t.tokens > 0)).toBe(true);
    expect(sortedScan.usage!.titles!.every((t) => t.title !== "mutated")).toBe(true);
    expect(sortedScan.usage!.activity![0]!.runs[0]).toBe(at);
  });

  it("preserves empty usage shell when a Scan holds only rule parts", () => {
    const day = "2026-11-20";
    const makeRuleOnlyScan = (reverse = false): Scan => ({
      schema: 1,
      tool: "loadsheet@0.0.1",
      machine: "m1",
      scannedAt: "2026-11-24T12:00:00.000Z",
      window: ["2026-10-26", "2026-11-24"],
      coverage: [makeCoverage("m1", "claude-code", 0)],
      items: [],
      sessions: [],
      cells: [],
      usage: {
        sessions: [],
        tokens: [],
        wakes: reverse
          ? [
              { day, harness: "claude-code", via: "cli", id: "b", kind: "pull", wakes: 1 },
              { day, harness: "claude-code", via: "cli", id: "a", kind: "pull", wakes: 1 },
            ]
          : [
              { day, harness: "claude-code", via: "cli", id: "a", kind: "pull", wakes: 1 },
              { day, harness: "claude-code", via: "cli", id: "b", kind: "pull", wakes: 1 },
            ],
      },
    });
    const now = new Date("2026-11-24T12:00:00.000Z");
    const fast = buildReport({
      scans: [makeRuleOnlyScan(false)],
      config: resolveConfig(),
      now,
      tool: "loadsheet@0.0.1",
    });
    const slow = buildReport({
      scans: [makeRuleOnlyScan(true)],
      config: resolveConfig(),
      now,
      tool: "loadsheet@0.0.1",
    });
    expect(fast.usage).toStrictEqual({ sessions: [], tokens: [] });
    expect(fast).toStrictEqual(slow);
  });
});
