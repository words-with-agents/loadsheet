import {
  parseReport,
  resolveConfig,
  RULES,
  shareableReport,
  type Cell,
  type Config,
  type Coverage,
  type Grade,
  type Item,
  type Scan,
  type SessionCell,
  type Signal,
  type UsagePullSpendCell,
  type UsageSubagentCell,
  type UsageWakeCell,
} from "@loadsheet/schema";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { listingBudgetFixes, shortenFixes } from "../src/fixes.ts";
import { expensiveDescription } from "../src/rules/expensive-description.ts";
import { rules } from "../src/rules/index.ts";
import { NOTHING_UNFILTERED, type RuleSheet } from "../src/rules/rule.ts";
import {
  buildReport,
  fixPrompt,
  harnessTokens,
  renderSummary,
  renderText,
  renderUsage,
  setupTokens,
  sumUsage,
  wrappedData,
  wrappedFixes,
  withRuleUsage,
  type BuildReportInput,
  REPORT_THREADS,
} from "../src/index.ts";

const EXACT: Record<Signal, Grade> = {
  listing: "exact",
  modelUse: "exact",
  userUse: "exact",
  instructions: "exact",
  mcp: "exact",
  tokens: "exact",
  usage: "exact",
  cacheTtl: "none",
  turns: "none",
  hours: "none",
  tools: "none",
  limits: "none",
};
const NOW = new Date("2026-11-24T12:00:00.000Z");
const LAST = "2026-11-24";
const FIRST = "2026-10-26"; // 30 days of history

const coverage = (machine: string, harness: string, extra: Partial<Coverage> = {}): Coverage => ({
  machine,
  harness,
  installed: true,
  sessions: 30,
  versions: [],
  firstDay: FIRST,
  lastDay: LAST,
  signals: EXACT,
  ...extra,
});

/** A digest of its own for each path, as each file has. */
const digestOf = (path: string) => {
  let hash = 0x811c9dc5;
  for (const char of path) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0").repeat(8);
};

const skill = (name: string, extra: Partial<Item> = {}): Item => {
  const path = extra.path ?? `~/.claude/skills/${name}`;
  return {
    id: `skill:${name}`,
    ref: { kind: "skill", name },
    harnesses: ["claude-code"],
    scope: "user",
    managedBy: "hand",
    path,
    digest: digestOf(path),
    chars: { listed: 120, body: 900 },
    modelInvocable: true,
    // The Scan worked out what a removal reaches: nothing, unless a test says otherwise.
    reaches: [],
    ...extra,
  };
};

/**
 * A harness's session totals: one session on the window's first day, so the sheet holds 30 days of
 * history, and the rest on one day; all of them on `extra.day` when it is given.
 */
const sessions = (
  count: number,
  extra: Partial<SessionCell> = {},
  harness = "claude-code",
): SessionCell[] => {
  const totals = (day: string, sessions: number, more: Partial<SessionCell> = {}): SessionCell => ({
    day,
    harness,
    via: "cli",
    sessions,
    fixedTokens: 0,
    measured: 0,
    ...more,
  });
  if (extra.day !== undefined || count < 2) return [totals("2026-11-20", count, extra)];
  return [totals(FIRST, 1, { via: extra.via ?? "cli" }), totals("2026-11-20", count - 1, extra)];
};

/** A skill's counters: listed in `listed` sessions, `bare` of them without a description. */
const cell = (
  name: string,
  listed: number,
  extra: Partial<Omit<Cell, "item" | "sessions">> = {},
): Cell => ({
  day: "2026-11-20",
  harness: "claude-code",
  via: "cli",
  item: `skill:${name}`,
  sessions: listed,
  bare: 0,
  chars: listed * 120,
  byModel: 0,
  byUser: 0,
  ...extra,
});

const scan = (machine: string, parts: Partial<Scan> = {}): Scan => ({
  schema: 1,
  tool: "loadsheet@0.0.1",
  machine,
  scannedAt: NOW.toISOString(),
  window: [FIRST, LAST],
  coverage: [coverage(machine, "claude-code")],
  items: [],
  sessions: [...sessions(30)],
  cells: [],
  ...parts,
});

const report = (scans: Scan[], config: Config = {}, usageWindow?: number) => {
  const built = buildReport({
    scans,
    config: { ...resolveConfig(config), ...(usageWindow === undefined ? {} : { usageWindow }) },
    now: NOW,
    tool: "loadsheet@0.0.1",
  });
  expect(parseReport(JSON.parse(JSON.stringify(built)))).toEqual(built);
  return built;
};

/** Only the rule under test runs, so its findings and skips are all that is left. */
const only = (rule: string): Config => ({
  rules: Object.fromEntries(RULES.filter((id) => id !== rule).map((id) => [id, false])),
});

it.each([
  { scope: "user", month: "31.0k" },
  { scope: "project", month: "1.0k" },
] as const)(
  "projects same-path fleet listings with $scope scope separately",
  ({ scope, month }) => {
    const built = report(
      [
        scan("desk", {
          items: [skill("long", { chars: { listed: 700, body: 2_000 } })],
          sessions: sessions(10),
        }),
        scan("laptop", {
          items: [skill("long", { scope, chars: { listed: 1_500, body: 2_000 } })],
          sessions: sessions(100),
        }),
      ],
      {
        rules: {
          ...only("expensive-description").rules,
          "expensive-description": { maxChars: 300 },
        },
      },
    );
    expect(renderSummary(built, { pagePath: "~/report.html" })).toContain(`${month} a month.`);
    expect(renderSummary(built)).toMatch(
      new RegExp(
        `shorten 1 skill description over 300 chars +−0\\.3k +−${month.replace(".", "\\.")}$`,
        "mu",
      ),
    );
    expect(shareableReport(built).sheet[0]!.lines[0]!.listings).toBeUndefined();
  },
);

it("lists no listing for a skill copy the model cannot invoke", () => {
  const built = report([
    scan("desk", {
      items: [skill("long", { chars: { listed: 700, body: 2_000 } })],
      sessions: sessions(10),
    }),
    scan("laptop", {
      items: [skill("long", { modelInvocable: false, chars: { listed: 0, body: 2_000 } })],
      sessions: sessions(100),
    }),
  ]);
  expect(built.sheet[0]!.lines[0]!.listings?.map(({ machine }) => machine)).toEqual(["desk"]);
});

it.each([{ include: ["cli"] }, { exclude: ["paseo"] }])(
  "does not advise disabling a plugin when entrypoint filter %j hides sibling usage",
  (via) => {
    const plugin = (name: string) =>
      skill(name, { managedBy: "plugin", scope: "plugin", pack: "kit" });
    const built = report(
      [
        scan("laptop", {
          items: [plugin("idle"), plugin("used")],
          sessions: [...sessions(30), ...sessions(5, { via: "paseo" })],
          cells: [cell("idle", 25), cell("used", 5, { via: "paseo", byModel: 2 })],
        }),
      ],
      { via },
    );
    const summary = renderSummary(built, { harness: "claude-code" });
    expect(summary).toContain("kit plugin: 1 skill never used");
    expect(summary).not.toContain("turn it off in /plugin");
  },
);

it("keeps unread attribution sources in Paseo reports even with a harness filter", () => {
  const machine = "test-machine";
  const input = scan(machine, {
    sessions: [],
    coverage: [
      coverage(machine, "opencode", { unread: ["opencode.db"] }),
      coverage(machine, "paseo", {
        installed: false,
        sessions: 0,
        signals: Object.fromEntries(Object.keys(EXACT).map((signal) => [signal, "none"])) as Record<
          Signal,
          Grade
        >,
        unread: ["paseo-agents"],
      }),
    ],
  });
  for (const harnesses of [undefined, ["opencode"]]) {
    const text = renderUsage(report([input], { harnesses, via: { include: ["paseo"] } }));
    expect(text).toContain("Usage is incomplete");
    expect(text).toContain("opencode.db");
    expect(text).toContain("paseo-agents");
  }
});

const findingsOf = (scans: Scan[], rule: string, config: Config = {}) => {
  const built = report(scans, {
    ...only(rule),
    ...config,
    rules: { ...only(rule).rules, ...config.rules },
  });
  return {
    items: built.findings.filter((f) => f.rule === rule).map((f) => f.item),
    skipped: built.skipped.filter((s) => s.rule === rule),
    findings: built.findings.filter((f) => f.rule === rule),
  };
};

describe("machine-specific fixes and wakes", () => {
  const machines = ["server", "laptop", "server"];
  const item = skill("hidden", { managedBy: "plugin", pack: "tools" });
  const wake = {
    day: LAST,
    harness: "claude-code",
    via: "cli",
    id: "shared",
    kind: "pull",
    wakes: 9,
  };
  const sheet: RuleSheet = {
    harness: "claude-code",
    machines,
    sessions: 60,
    days: 30,
    history: 30,
    signals: EXACT,
    sessionsOn: () => 30,
    historyOn: () => 30,
    lines: [],
    installs: () => [],
    itemsOn: () => [item],
    loadsOn: () => 0,
    settingsOn: () => undefined,
    usageOn: () => ({ sessions: [], tokens: [], wakes: [wake, { ...wake, day: FIRST }] }),
  };

  it("keeps the first budget fix per machine even when names repeat out of order", () => {
    const source = scan("desk", { items: [item], cells: [cell("hidden", 30, { bare: 30 })] });
    const line = report([source]).sheet[0]!.lines[0]!;
    const fixes = listingBudgetFixes(
      sheet,
      { ...line, machines },
      {
        ...NOTHING_UNFILTERED,
        cells: () => source.cells,
      },
    );
    expect(fixes.map((fix) => fix.machine)).toEqual(["server", "laptop"]);
  });

  it("keeps the same installer details when multiple installs share a file", () => {
    const installs = ["laptop", "server"].map((machine) => ({ machine, item }));
    const once = shortenFixes([{ sheet, installs }]);
    expect(once).toStrictEqual(shortenFixes([{ sheet, installs: [...installs, ...installs] }]));
    expect(once).toStrictEqual(
      installs.map(({ machine }) => ({
        machine,
        action: "shorten",
        harnesses: [sheet.harness],
        path: item.path + "/SKILL.md",
        managedBy: "plugin",
        pack: "tools",
      })),
    );
  });

  it("counts a pull thread once per machine even when a machine repeats", () => {
    const result = rules["pull-waiting"].run({
      mode: "fleet",
      sheets: [sheet],
      options: { minThreads: 2, maxWakes: 8 },
      config: resolveConfig(),
      unfiltered: NOTHING_UNFILTERED,
    });
    expect(result[0]!.evidence).toStrictEqual({
      wakes: 54,
      threads: 2,
      maxWakes: 8,
      minThreads: 2,
    });
    expect(result[0]!.where.map((where) => where.machine)).toEqual(machines);
  });
});

describe("invisible-skill", () => {
  const seen = [cell("used", 30, { byModel: 5 })];
  it.each([
    [
      "fires when most sessions list it bare",
      [skill("hidden")],
      [cell("hidden", 10, { bare: 8 })],
      30,
      ["skill:hidden"],
    ],
    [
      "holds when few sessions list it bare",
      [skill("hidden")],
      [cell("hidden", 10, { bare: 2 })],
      30,
      [],
    ],
    ["holds below minSessions", [skill("hidden")], [cell("hidden", 4, { bare: 4 })], 30, []],
    [
      "holds for a skill the user set to name-only",
      [skill("hidden", { chars: { listed: "- hidden\n".length, body: 900 } })],
      [cell("hidden", 10, { bare: 10 })],
      30,
      [],
    ],
  ])("%s", (_, items, cells, count, expected) => {
    const result = findingsOf(
      [scan("laptop", { items, cells: [...cells, ...seen], sessions: sessions(count) })],
      "invisible-skill",
    );
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("evidences the numbers and sets each machine's listing budget from its own listing", () => {
    const { findings } = findingsOf(
      [
        // 400 (hidden's Item) + 120 (used, as its sessions held it) + 200 (quiet, ignored but
        // listed), plus a tenth.
        scan("laptop", {
          items: [
            skill("hidden", { chars: { listed: 400, body: 900 } }),
            skill("quiet", { chars: { listed: 200, body: 0 } }),
          ],
          cells: [cell("hidden", 10, { bare: 8, byUser: 1 }), cell("quiet", 10), ...seen],
        }),
        // hidden is installed nowhere and always listed bare, so its description is unknown and
        // counts at the longest Claude Code lists: 9 + 2 + 1536, and 120 for the others, plus a tenth.
        scan("server", {
          cells: [cell("hidden", 10, { bare: 10, chars: 90 }), ...seen],
        }),
        // Nothing listed bare, so the budget already fits.
        scan("mini", { cells: [cell("hidden", 10), ...seen] }),
      ],
      "invisible-skill",
      { ignore: ["skill:quiet"] },
    );
    const budget = (machine: string, value: string) => ({
      machine,
      action: "set",
      path: "~/.claude/settings.json",
      set: { key: "env.SLASH_COMMAND_TOOL_CHAR_BUDGET", value },
    });
    expect(findings).toEqual([
      {
        id: "invisible-skill:skill:hidden",
        rule: "invisible-skill",
        level: "fix",
        item: "skill:hidden",
        where: [
          { machine: "laptop", harness: "claude-code" },
          { machine: "mini", harness: "claude-code" },
          { machine: "server", harness: "claude-code" },
        ],
        evidence: { sessions: 30, bare: 18, bareShare: 0.6, byModel: 0, byUser: 1 },
        fixes: [budget("laptop", "792"), budget("server", "1834")],
      },
    ]);
  });

  it("raises the budget on every machine it holds for, also where the skill is installed nowhere loadsheet reads", () => {
    const hidden = [cell("hidden", 10, { bare: 8 }), ...seen];
    const built = report(
      [
        // The settings sit in the config directory the machine's user Items are under.
        scan("laptop", {
          items: [
            skill("mine", { path: "~/.config/claude/skills/mine" }),
            skill("work", { scope: "project", path: "work/.claude/skills/work" }),
          ],
          cells: hidden,
        }),
        // Only a project's Item: its directory is not the machine's.
        scan("server", {
          items: [skill("work", { scope: "project", path: "app/.claude/skills/work" })],
          cells: hidden,
        }),
      ],
      only("invisible-skill"),
    );
    expect(
      built.findings.map((f) => [f.item, f.fixes.map((fix) => [fix.machine, fix.path])]),
    ).toEqual([
      [
        "skill:hidden",
        [
          ["laptop", "~/.config/claude/settings.json"],
          ["server", "~/.claude/settings.json"],
        ],
      ],
    ]);
  });

  it("skips a harness without listing and one with fewer sessions than minSessions", () => {
    const blind = scan("laptop", {
      coverage: [coverage("laptop", "claude-code", { signals: { ...EXACT, listing: "none" } })],
      cells: [cell("hidden", 10, { bare: 10 })],
    });
    expect(findingsOf([blind], "invisible-skill")).toMatchObject({
      items: [],
      skipped: [
        {
          rule: "invisible-skill",
          harness: "claude-code",
          reason: "missing-signal",
          missing: ["listing"],
        },
      ],
    });
    const short = scan("laptop", {
      sessions: [...sessions(4)],
      cells: [cell("hidden", 4, { bare: 4 })],
    });
    expect(findingsOf([short], "invisible-skill").skipped).toEqual([
      { rule: "invisible-skill", harness: "claude-code", reason: "not-enough-data" },
    ]);
  });
});

describe("dead-skill", () => {
  it.each([
    ["fires for a skill listed for weeks and never invoked", [cell("idle", 25)], ["skill:idle"]],
    ["holds for a skill invoked once", [cell("idle", 25, { byUser: 1 })], []],
    ["holds below minSessions", [cell("idle", 19)], []],
  ])("%s", (_, cells, expected) => {
    const result = findingsOf([scan("laptop", { items: [skill("idle")], cells })], "dead-skill");
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("holds for a skill already hidden from the model, and counts none of its past listing", () => {
    const hidden = skill("idle", { modelInvocable: false, chars: { listed: 0, body: 900 } });
    const input = [scan("laptop", { items: [hidden], cells: [cell("idle", 25)] })];
    expect(findingsOf(input, "dead-skill").items).toEqual([]);
    const line = report(input).sheet[0]!.lines.find((each) => each.item === "skill:idle")!;
    expect(line.tokens.value).toBe(0);
  });

  it.each([
    ["a-laptop", "z-desktop"],
    ["z-laptop", "a-desktop"],
  ])(
    "counts and cuts only the visible skill when %s hides it and %s lists it",
    (hiddenMachine, visibleMachine) => {
      const hidden = skill("idle", { modelInvocable: false, chars: { listed: 0, body: 900 } });
      const visible = skill("idle", { chars: { listed: 160, body: 900 } });
      const built = report(
        [
          scan(hiddenMachine, { items: [hidden], cells: [cell("idle", 25)] }),
          scan(visibleMachine, { items: [visible], cells: [cell("idle", 25)] }),
        ],
        only("dead-skill"),
      );
      expect(built.sheet[0]!.lines).toMatchObject([{ item: "skill:idle", tokens: { value: 40 } }]);
      expect(built.findings).toMatchObject([
        {
          id: "dead-skill:skill:idle",
          where: [{ machine: visibleMachine, harness: "claude-code" }],
          savesTokens: { value: 40 },
          fixes: [{ machine: visibleMachine, action: "remove" }],
        },
      ]);
    },
  );

  it("hides a visible fleetrc skill locally if removal would unlink a hidden copy", () => {
    const linked = skill("idle", { managedBy: "fleetrc", pack: "acme/kit" });
    const hidden = { ...linked, modelInvocable: false, chars: { listed: 0, body: 900 } };
    const built = report(
      [
        scan("laptop", { items: [linked], cells: [cell("idle", 25)] }),
        scan("desktop", { items: [hidden] }),
      ],
      only("dead-skill"),
    );
    expect(built.findings).toMatchObject([
      {
        id: "dead-skill:skill:idle",
        fixes: [{ machine: "laptop", action: "hide-from-model" }],
      },
    ]);
  });

  it("removes a hand-made skill with its path and a command, and saves its listing", () => {
    const { findings } = findingsOf(
      [scan("laptop", { items: [skill("idle")], cells: [cell("idle", 25)] })],
      "dead-skill",
    );
    expect(findings).toEqual([
      {
        id: "dead-skill:skill:idle",
        rule: "dead-skill",
        level: "cut",
        item: "skill:idle",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { sessions: 25, days: 26, byModel: 0, byUser: 0 },
        savesTokens: { value: 30, basis: "estimated" },
        fixes: [
          {
            machine: "laptop",
            action: "remove",
            path: "~/.claude/skills/idle",
            run: "rm -r ~/.claude/skills/idle",
          },
        ],
      },
    ]);
  });

  it("skips a harness without user use and one with less history than minDays", () => {
    const blind = scan("laptop", {
      coverage: [coverage("laptop", "claude-code", { signals: { ...EXACT, userUse: "none" } })],
      cells: [cell("idle", 25)],
    });
    expect(findingsOf([blind], "dead-skill")).toMatchObject({
      items: [],
      skipped: [
        {
          rule: "dead-skill",
          harness: "claude-code",
          reason: "missing-signal",
          missing: ["userUse"],
        },
      ],
    });
    const young = scan("laptop", {
      coverage: [coverage("laptop", "claude-code", { firstDay: "2026-11-20" })],
      sessions: sessions(30, { day: "2026-11-20" }),
      cells: [cell("idle", 25)],
    });
    expect(findingsOf([young], "dead-skill")).toMatchObject({
      items: [],
      skipped: [{ rule: "dead-skill", harness: "claude-code", reason: "not-enough-data" }],
    });
  });
});

describe("manual-only", () => {
  it.each([
    [
      "fires for a skill only the user invokes",
      [skill("manual")],
      [cell("manual", 30, { byUser: 3 })],
      ["skill:manual"],
    ],
    [
      "holds when the model invoked it",
      [skill("manual")],
      [cell("manual", 30, { byUser: 3, byModel: 1 })],
      [],
    ],
    ["holds below minUserUses", [skill("manual")], [cell("manual", 30, { byUser: 2 })], []],
    [
      "holds for a skill the model may not invoke",
      [skill("manual", { modelInvocable: false })],
      [cell("manual", 30, { byUser: 9 })],
      [],
    ],
    ["holds for a skill installed nowhere", [], [cell("manual", 30, { byUser: 9 })], []],
  ])("%s", (_, items, cells, expected) => {
    const result = findingsOf([scan("laptop", { items, cells })], "manual-only");
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("offers no hide on a machine where the model already may not invoke it", () => {
    const cells = [cell("manual", 30, { byUser: 3 })];
    const { findings } = findingsOf(
      [
        scan("laptop", { items: [skill("manual")], cells }),
        scan("desktop", { items: [skill("manual", { modelInvocable: false })], cells }),
      ],
      "manual-only",
    );
    expect(findings.map((f) => f.fixes.map((fix) => fix.machine))).toEqual([["laptop"]]);
  });

  it("hides it from the model: frontmatter by hand, settings for an installer, openai.yaml in Codex", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", {
          coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
          items: [
            skill("manual"),
            skill("locked", { managedBy: "skills", pack: "acme/skills" }),
            skill("manual", { harnesses: ["codex"], path: "~/.agents/skills/manual" }),
          ],
          sessions: [...sessions(30), ...sessions(30, {}, "codex")],
          cells: [
            cell("manual", 30, { byUser: 3 }),
            cell("locked", 30, { byUser: 3 }),
            cell("manual", 30, { byUser: 4, harness: "codex" }),
          ],
        }),
      ],
      "manual-only",
    );
    expect(findings.map((f) => [f.item, f.where, f.evidence, f.fixes])).toEqual([
      [
        "skill:manual",
        [
          { machine: "laptop", harness: "claude-code" },
          { machine: "laptop", harness: "codex" },
        ],
        { sessions: 60, byModel: 0, byUser: 7 },
        [
          {
            machine: "laptop",
            action: "hide-from-model",
            path: "~/.claude/skills/manual/SKILL.md",
            set: { key: "disable-model-invocation", value: true },
          },
          {
            machine: "laptop",
            action: "hide-from-model",
            path: "~/.agents/skills/manual/agents/openai.yaml",
            set: { key: "policy.allow_implicit_invocation", value: false },
          },
        ],
      ],
      [
        "skill:locked",
        [{ machine: "laptop", harness: "claude-code" }],
        { sessions: 30, byModel: 0, byUser: 3 },
        [
          {
            machine: "laptop",
            action: "hide-from-model",
            path: "~/.claude/settings.json",
            set: { key: "skillOverrides.locked", value: "user-invocable-only" },
          },
        ],
      ],
    ]);
  });

  it("skips a harness without model use and one with no sessions", () => {
    const blind = scan("laptop", {
      coverage: [coverage("laptop", "claude-code", { signals: { ...EXACT, modelUse: "none" } })],
      items: [skill("manual")],
      cells: [cell("manual", 30, { byUser: 3 })],
    });
    expect(findingsOf([blind], "manual-only")).toMatchObject({
      items: [],
      skipped: [
        {
          rule: "manual-only",
          harness: "claude-code",
          reason: "missing-signal",
          missing: ["modelUse"],
        },
      ],
    });
    const empty = scan("laptop", {
      coverage: [
        coverage("laptop", "claude-code", { sessions: 0, firstDay: undefined, lastDay: undefined }),
      ],
      items: [skill("manual")],
      sessions: [],
    });
    expect(findingsOf([empty], "manual-only")).toMatchObject({
      items: [],
      skipped: [{ rule: "manual-only", harness: "claude-code", reason: "not-enough-data" }],
    });
  });
});

describe("expensive-description", () => {
  it("uses the selected harness's listing size for Wrapped shortening savings", () => {
    const built = report(
      [
        scan("laptop", {
          coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
          sessions: [...sessions(30), ...sessions(30, {}, "codex")],
          items: [
            skill("long", { chars: { listed: 800, body: 0 } }),
            skill("long", {
              harnesses: ["codex"],
              path: "~/.agents/skills/long",
              chars: { listed: 400, body: 0 },
            }),
          ],
          usage: {
            sessions: [],
            tokens: [
              {
                day: "2026-11-20",
                harness: "codex",
                via: "cli",
                project: "acme/web",
                thread: "main",
                model: "gpt-6-sol",
                requests: 3,
                input: 1,
                output: 0,
                reasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
                cacheWrite5m: 0,
                cacheWrite1h: 0,
                cacheRewrite: 0,
              },
            ],
          },
        }),
      ],
      only("expensive-description"),
    );
    expect(built.findings.map(({ rule }) => rule)).toEqual(["expensive-description"]);
    const data = wrappedData(built)!;
    expect(data.derived.headlineHarness).toBe("codex");
    expect(data.derived.perHarness.codex?.contextBack).toMatchObject({
      tokensPerChat: 25,
      trimDescriptions: { items: 1, tokens: 25 },
      perRequestTokens: 75,
      withYourOk: { tokensPerChat: 25 },
    });
    expect(data.derived.perHarness["claude-code"]?.contextBack.tokensPerChat).toBe(125);
    expect(fixPrompt(data)).toContain("25 tokens per chat");
  });

  it.each(["none", "desktop", "codex"])(
    "only shortens listings that survive the recommended hides (second install: %s)",
    (secondInstall) => {
      const manual = skill("long", { chars: { listed: 800, body: 0 } });
      const scans = [scan("laptop", { items: [manual], cells: [cell("long", 30, { byUser: 3 })] })];
      if (secondInstall === "desktop") {
        scans.push(
          scan("desktop", {
            items: [
              skill("long", {
                managedBy: "plugin",
                path: "~/.claude/plugins/long/skills/long",
                chars: { listed: 400, body: 0 },
              }),
            ],
            cells: [cell("long", 30, { byUser: 3 })],
          }),
        );
      }
      if (secondInstall === "codex") {
        const laptop = scans[0]!;
        laptop.coverage.push(coverage("laptop", "codex"));
        laptop.sessions.push(...sessions(30, {}, "codex"));
        laptop.items.push(
          skill("long", {
            harnesses: ["codex"],
            path: "~/.agents/skills/long",
            chars: { listed: 400, body: 0 },
          }),
        );
        laptop.cells.push(cell("long", 30, { harness: "codex", byModel: 1 }));
      }
      const built = report(scans, {
        rules: { ...only("manual-only").rules, "expensive-description": {} },
      });
      expect(built.findings.map(({ rule }) => rule)).toEqual([
        "manual-only",
        "expensive-description",
      ]);
      const data = wrappedData({
        ...built,
        usage: {
          sessions: [],
          tokens: [
            {
              day: "2026-11-20",
              harness: "claude-code",
              via: "cli",
              project: "acme/web",
              thread: "main",
              model: "model-a",
              requests: 1,
              input: 1,
              output: 0,
              reasoning: 0,
              cacheRead: 0,
              cacheWrite: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              cacheRewrite: 0,
            },
          ],
        },
      })!;
      expect(wrappedFixes(data).map(({ kind }) => kind)).toEqual(
        secondInstall === "desktop"
          ? ["hide-manual-only", "shorten-descriptions"]
          : ["hide-manual-only"],
      );
      const prompt = fixPrompt(data);
      if (secondInstall === "desktop") {
        expect(prompt).toContain("Shorten 1 long descriptions");
        expect(data.derived.perHarness["claude-code"]?.contextBack.trimDescriptions).toEqual({
          items: 1,
          tokens: 0,
        });
      } else expect(prompt).not.toContain("Shorten");
      expect(prompt).not.toContain("125 tokens per chat");
      if (secondInstall === "codex") {
        expect(data.derived.perHarness.codex?.contextBack.trimDescriptions).toEqual({
          items: 1,
          tokens: 25,
        });
      }
    },
  );

  it.each([
    ["fires past maxChars", 301, ["skill:long"]],
    ["holds at maxChars", 300, []],
  ])("%s", (_, listed, expected) => {
    const result = findingsOf(
      [
        scan("laptop", {
          items: [skill("long", { chars: { listed, body: 0 } })],
          cells: [cell("long", 30, { byModel: 1 })],
        }),
      ],
      "expensive-description",
    );
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("judges each install, whatever the machines' names, and names only the long ones", () => {
    const copies = (short: string, long: string) =>
      findingsOf(
        [
          scan(short, {
            items: [skill("long", { chars: { listed: 20, body: 0 } })],
            cells: [cell("long", 30, { byModel: 1 })],
          }),
          scan(long, {
            items: [skill("long", { chars: { listed: 400, body: 0 } })],
            cells: [cell("long", 30, { byModel: 1 })],
          }),
        ],
        "expensive-description",
      ).findings.map((f) => [f.where, f.evidence, f.fixes]);
    for (const [short, long] of [
      ["laptop", "server"],
      ["server", "laptop"],
    ] as const) {
      expect(copies(short, long)).toEqual([
        [
          [{ machine: long, harness: "claude-code" }],
          { listedChars: 400, maxChars: 300 },
          [
            {
              machine: long,
              action: "shorten",
              path: "~/.claude/skills/long/SKILL.md",
              harnesses: ["claude-code"],
            },
          ],
        ],
      ]);
    }
  });

  it("charges a session that listed the skill bare only `- name`", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", {
          items: [skill("long", { chars: { listed: 400, body: 0 } })],
          cells: [cell("long", 30, { bare: 20 })],
        }),
      ],
      "expensive-description",
    );
    // 10 full entries of 100 tokens, and 20 bare `- long` of 2.
    expect(findings[0]!.evidence.tokensPerUse).toBe(1040);
  });

  it.each([
    ["shadowed long command", "commands/deploy.md", 20, 400, {}, undefined],
    ["ambiguous copies", "skills/another-deploy", 20, 400, {}, undefined],
    [
      "long skill over a longer command",
      "commands/deploy.md",
      400,
      800,
      {
        sessions: 30,
        uses: 1,
        tokensPerUse: 3000,
      },
      { value: 25, basis: "estimated" },
    ],
  ] as const)(
    "attributes listing usage for %s",
    (_, other, listed, otherListed, usage, savings) => {
      const { findings } = findingsOf(
        [
          scan("laptop", {
            items: [
              skill("deploy", { path: "~/.claude/skills/deploy", chars: { listed, body: 0 } }),
              skill("deploy", {
                path: `~/.claude/${other}`,
                chars: { listed: otherListed, body: 0 },
              }),
            ],
            cells: [cell("deploy", 30, { byModel: 1 })],
          }),
        ],
        "expensive-description",
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]!.where).toEqual([{ machine: "laptop", harness: "claude-code" }]);
      expect(findings[0]!.evidence).toEqual({ listedChars: otherListed, maxChars: 300, ...usage });
      expect(findings[0]!.savesTokens).toEqual(savings);
      expect(findings[0]!.fixes).toContainEqual(
        expect.objectContaining({
          action: "shorten",
          path: `~/.claude/${other.endsWith(".md") ? other : `${other}/SKILL.md`}`,
        }),
      );
    },
  );

  it("orders by listing tokens per use, and shortens the SKILL.md on each machine", () => {
    const items = [
      skill("often", { chars: { listed: 800, body: 0 } }),
      skill("never", { chars: { listed: 400, body: 0 } }),
    ];
    const cells = [cell("often", 30, { byModel: 30 }), cell("never", 30)];
    const { findings } = findingsOf([scan("laptop", { items, cells })], "expensive-description");
    expect(findings.map((f) => [f.item, f.evidence])).toEqual([
      [
        "skill:never",
        { listedChars: 400, maxChars: 300, sessions: 30, uses: 0, tokensPerUse: 3000 },
      ],
      [
        "skill:often",
        { listedChars: 800, maxChars: 300, sessions: 30, uses: 30, tokensPerUse: 200 },
      ],
    ]);
    expect(findings[0]!.fixes).toEqual([
      {
        machine: "laptop",
        action: "shorten",
        path: "~/.claude/skills/never/SKILL.md",
        harnesses: ["claude-code"],
      },
    ]);
  });

  it.each([
    ["skills", "acme/skills", { managedBy: "skills", pack: "acme/skills" }],
    ["fleetrc", "mine", { managedBy: "fleetrc", pack: "mine" }],
    ["plugin", "tools", { managedBy: "plugin", pack: "tools" }],
    ["skills", undefined, { managedBy: "skills" }],
    ["hand", undefined, {}],
  ] as const)(
    "names the installer and source of a %s skill (%s), whose update would undo a local edit",
    (managedBy, pack, expected) => {
      const { findings } = findingsOf(
        [
          scan("laptop", {
            items: [
              skill("long", {
                managedBy,
                ...(pack ? { pack } : {}),
                chars: { listed: 400, body: 0 },
              }),
            ],
            cells: [cell("long", 30)],
          }),
        ],
        "expensive-description",
      );
      expect(findings[0]!.fixes).toEqual([
        {
          machine: "laptop",
          action: "shorten",
          path: "~/.claude/skills/long/SKILL.md",
          harnesses: ["claude-code"],
          ...expected,
        },
      ]);
    },
  );

  it("reads each line's installs once when judging effective descriptions", () => {
    const deploySkill = skill("deploy", {
      path: "~/.claude/skills/deploy",
      chars: { listed: 400, body: 0 },
    });
    const deployCmd = skill("deploy", {
      path: "~/.claude/commands/deploy.md",
      chars: { listed: 800, body: 0 },
    });
    const soloSkill = skill("solo", {
      path: "~/.claude/skills/solo",
      chars: { listed: 500, body: 0 },
    });
    const calls = new Map<string, number>();
    const installsByItem = new Map([
      [
        "skill:deploy",
        [
          { machine: "laptop", item: deploySkill },
          { machine: "laptop", item: deployCmd },
          { machine: "server", item: deploySkill },
        ],
      ],
      [
        "skill:solo",
        [
          { machine: "laptop", item: soloSkill },
          { machine: "server", item: soloSkill },
        ],
      ],
    ]);
    const sheet: RuleSheet = {
      harness: "claude-code",
      sessions: 60,
      days: 30,
      history: 30,
      machines: ["laptop", "server"],
      sessionsOn: () => 30,
      historyOn: () => 30,
      signals: EXACT,
      lines: [
        {
          item: "skill:deploy",
          ref: { kind: "skill", name: "deploy" },
          machines: ["laptop", "server"],
          chars: { listed: 800, body: 0 },
          tokens: { value: 200, basis: "estimated" },
          exposure: { sessions: 60, share: 1, bare: 0 },
          use: { byModel: 2, byUser: 0 },
        },
        {
          item: "skill:solo",
          ref: { kind: "skill", name: "solo" },
          machines: ["laptop", "server"],
          chars: { listed: 500, body: 0 },
          tokens: { value: 125, basis: "estimated" },
          exposure: { sessions: 60, share: 1, bare: 0 },
          use: { byModel: 1, byUser: 0 },
        },
      ],
      installs: (id) => {
        calls.set(id, (calls.get(id) ?? 0) + 1);
        return installsByItem.get(id) ?? [];
      },
      itemsOn: () => [],
      loadsOn: () => 0,
      usageOn: () => undefined,
      settingsOn: () => undefined,
    };
    const findings = expensiveDescription.run({
      mode: "fleet",
      sheets: [sheet],
      options: { maxChars: 300 },
      config: resolveConfig(),
      unfiltered: NOTHING_UNFILTERED,
    });
    expect(calls).toEqual(
      new Map([
        ["skill:deploy", 1],
        ["skill:solo", 1],
      ]),
    );
    expect(findings.find((f) => f.item === "skill:deploy")).toMatchObject({
      evidence: { listedChars: 800, maxChars: 300, sessions: 60, uses: 2, tokensPerUse: 3000 },
      savesTokens: { value: 25, basis: "estimated" },
    });
    expect(findings.find((f) => f.item === "skill:solo")).toMatchObject({
      evidence: { listedChars: 500, maxChars: 300, sessions: 60, uses: 1, tokensPerUse: 7500 },
      savesTokens: { value: 50, basis: "estimated" },
    });
  });

  it("treats duplicate non-claude-code copies on one machine as ambiguous", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", {
          coverage: [coverage("laptop", "codex")],
          sessions: sessions(30, {}, "codex"),
          items: [
            skill("deploy", {
              harnesses: ["codex"],
              path: "~/.codex/skills/deploy",
              chars: { listed: 400, body: 0 },
            }),
            skill("deploy", {
              harnesses: ["codex"],
              path: "~/.agents/skills/deploy",
              chars: { listed: 500, body: 0 },
            }),
          ],
          cells: [cell("deploy", 30, { harness: "codex", byModel: 1 })],
        }),
      ],
      "expensive-description",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence).toEqual({ listedChars: 500, maxChars: 300 });
    expect(findings[0]!.savesTokens).toBeUndefined();
  });

  it("keeps one edit for a skill file shared by two harnesses", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", {
          coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
          sessions: [...sessions(30), ...sessions(30, {}, "codex")],
          items: [
            skill("long", {
              harnesses: ["claude-code", "codex"],
              path: "~/.agents/skills/long",
              chars: { listed: 400, body: 0 },
            }),
          ],
          cells: [cell("long", 30), cell("long", 30, { harness: "codex" })],
        }),
      ],
      "expensive-description",
    );
    expect(findings[0]!.fixes).toEqual([
      {
        machine: "laptop",
        action: "shorten",
        path: "~/.agents/skills/long/SKILL.md",
        harnesses: ["claude-code", "codex"],
      },
    ]);
  });
});

/** An instruction file of `chars` characters. */
const instructions = (name: string, chars: number, extra: Partial<Item> = {}): Item => ({
  ...skill(name, { path: `~/.claude/${name}` }),
  id: `instructions:${name}`,
  ref: { kind: "instructions", name },
  chars: { listed: chars, body: 0 },
  ...extra,
});

/** An MCP server; its listing is measured from the sessions that listed it. */
const server = (name: string, extra: Partial<Item> = {}): Item => ({
  ...skill(name, { path: "~/.claude.json" }),
  id: `mcp:${name}`,
  ref: { kind: "mcp", name },
  chars: { listed: 0, body: 0 },
  ...extra,
});

const serverCell = (name: string, listed: number, extra: Partial<Omit<Cell, "item">> = {}) => ({
  ...cell(name, listed, { chars: listed * 200, ...extra }),
  item: `mcp:${name}`,
});

describe("dead-pack", () => {
  const NAMES = ["a", "b", "c", "d", "e"];
  const packed = (name: string, extra: Partial<Item> = {}) =>
    skill(name, { pack: "acme/kit", managedBy: "skills", ...extra });
  const kit = (names = NAMES, extra: Partial<Item> = {}, used: string[] = [], unlisted = 0) =>
    scan("laptop", {
      items: [
        ...names.map((name) => packed(name, extra)),
        ...Array.from({ length: unlisted }, (_, index) => packed(`quiet-${index}`, extra)),
      ],
      cells: names.map((name) => cell(name, 30, used.includes(name) ? { byModel: 1 } : {})),
    });
  /** Every finding, with dead-skill and expensive-description running beside dead-pack. */
  const both = (built: Scan) =>
    report([built], {
      rules: {
        ...only("dead-pack").rules,
        "dead-skill": {},
        "expensive-description": {},
      },
    }).findings;

  it.each([
    ["fires for a pack of minSkills skills none of which is invoked", kit(), ["acme/kit"]],
    ["holds when one of its skills is invoked", kit(NAMES, {}, ["c"]), []],
    ["fires with a skill never listed beside them", kit(NAMES, {}, [], 1), ["acme/kit"]],
    ["holds below minSkills", kit(NAMES.slice(0, 4)), []],
    ["holds below minSkills listed", kit(NAMES.slice(0, 4), {}, [], 3), []],
  ])("%s", (_, built, expected) => {
    const result = findingsOf([built], "dead-pack");
    expect(result.findings.map((f) => f.pack)).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("is one finding for the pack, with no item, saving every skill's listing", () => {
    const { findings } = findingsOf([kit()], "dead-pack");
    expect(findings).toEqual([
      {
        id: "dead-pack:acme/kit",
        rule: "dead-pack",
        level: "cut",
        pack: "acme/kit",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { skills: 5, sessions: 30, days: 26, byModel: 0, byUser: 0 },
        savesTokens: { value: 150, basis: "estimated" },
        fixes: NAMES.map((name) => ({
          machine: "laptop",
          action: "remove",
          path: `~/.claude/skills/${name}`,
          run: `npx skills remove ${name} --global --agent claude-code --yes`,
        })),
      },
    ]);
  });

  it("takes its skills' own findings away, and keeps them when one skill is in use", () => {
    const long = kit(NAMES, { chars: { listed: 400, body: 0 } });
    expect(both(long).map((f) => f.id)).toEqual(["dead-pack:acme/kit"]);
    expect(both(kit(NAMES, {}, ["c"])).map((f) => f.id)).toEqual(
      ["a", "b", "d", "e"].map((name) => `dead-skill:skill:${name}`),
    );
  });

  it("keeps the individual cut when only one historically listed pack skill still lists", () => {
    const built = kit();
    built.items = [
      packed("a"),
      ...NAMES.slice(1).map((name) =>
        packed(name, { modelInvocable: false, chars: { listed: 0, body: 900 } }),
      ),
    ];
    expect(both(built).map((finding) => finding.id)).toEqual(["dead-skill:skill:a"]);
  });

  it("does not cut a pack when a hidden member was invoked", () => {
    const built = kit([...NAMES, "f"], {}, ["f"]);
    built.items[built.items.length - 1] = packed("f", {
      modelInvocable: false,
      chars: { listed: 0, body: 900 },
    });
    expect(both(built).map((finding) => finding.id)).toEqual(
      NAMES.map((name) => `dead-skill:skill:${name}`),
    );
  });

  it("keeps fleetrc removals scoped to the pack and listed copies across 50 machines", () => {
    const machines = Array.from({ length: 50 }, (_, i) => `host-${String(i).padStart(2, "0")}`);
    const scans = machines.map((machine, i) =>
      scan(machine, {
        items: [
          ...NAMES.map((name) => packed(name, { managedBy: "fleetrc" })),
          packed("shared", {
            managedBy: "fleetrc",
            pack: i < 25 ? "acme/kit" : "other",
            scope: i % 2 ? "user" : "project",
          }),
          ...(i === 49
            ? []
            : [skill("partial", { managedBy: "fleetrc", modelInvocable: i !== 48 })]),
          // A single machine has a source whose name would make "remove b" remove the source.
          ...(i === 49 ? [packed("extra", { managedBy: "fleetrc", pack: "B" })] : []),
        ],
        cells: [...NAMES, "shared", "partial"].map((name) => cell(name, 25)),
      }),
    );
    const { findings } = report(scans, {
      rules: {
        ...only("dead-pack").rules,
        "dead-skill": {},
        "harness-mismatch": { minSessions: 31 },
      },
    });
    const pack = findings.find((f) => f.id === "dead-pack:acme/kit")!;
    expect(pack.where.map((w) => w.machine)).toEqual(machines);
    expect(pack.fixes.map((fix) => [fix.machine, fix.run])).toEqual(
      ["a", "c", "d", "e", "shared"].flatMap((name) =>
        machines
          .slice(0, name === "shared" ? 25 : 50)
          .map((machine) => [machine, `fleetrc remove ${name}`]),
      ),
    );
    const shared = findings.find((f) => f.id === "dead-skill:skill:shared")!;
    expect(shared.fixes.map((fix) => fix.machine)).toEqual(machines);
    const partial = findings.find((f) => f.id === "dead-skill:skill:partial")!;
    expect(partial.where.map((w) => w.machine)).toEqual(machines.filter((_, i) => i !== 48));
    expect(partial.fixes.map((fix) => [fix.machine, fix.action])).toEqual(
      machines.slice(0, 48).map((machine) => [machine, "hide-from-model"]),
    );
    const mismatch = findings.find((f) => f.id === "harness-mismatch:skill:partial")!;
    expect(mismatch.fixes.map((fix) => [fix.machine, fix.run])).toEqual(
      machines.slice(0, 49).map((machine) => [machine, "fleetrc remove partial"]),
    );
  });

  it("holds only for the machines whose install is the pack's, whatever their names", () => {
    // A sixth skill keeps minSkills listed, since `a`'s listings are not all the pack's.
    const six = [...NAMES, "f"];
    for (const other of ["z-server", "a-server"]) {
      const built = report(
        [
          { ...kit(six), machine: "a-laptop" },
          scan(other, { items: [skill("a")], cells: [cell("a", 30)] }),
        ],
        { rules: { ...only("dead-pack").rules, "dead-skill": {} } },
      );
      expect(
        built.findings.map((f) => [
          f.id,
          f.where.map((w) => w.machine),
          f.fixes.map((x) => x.machine),
        ]),
      ).toEqual([
        // The server's own copy of `a` is not the pack's, so its dead-skill finding stays.
        ["dead-skill:skill:a", ["a-laptop", other].sort(), ["a-laptop", other].sort()],
        ["dead-pack:acme/kit", ["a-laptop"], six.map(() => "a-laptop")],
      ]);
    }
  });

  it("lets the pack cut supersede a skill cut when the standalone copy is hidden", () => {
    const built = report(
      [
        kit([...NAMES, "f"]),
        scan("server", {
          items: [skill("a", { modelInvocable: false, chars: { listed: 0, body: 900 } })],
          cells: [cell("a", 30)],
        }),
      ],
      { rules: { ...only("dead-pack").rules, "dead-skill": {} } },
    );
    expect(built.findings.map((finding) => finding.id)).toEqual(["dead-pack:acme/kit"]);
  });

  it("counts only the listings that are the pack's, not another machine's copies", () => {
    const laptop = scan("laptop", { items: NAMES.map((name) => packed(name)) });
    const server = scan("server", {
      items: NAMES.map((name) => skill(name)),
      cells: NAMES.map((name) => cell(name, 29)),
    });
    const built = report([laptop, server], {
      rules: { ...only("dead-pack").rules, "dead-skill": {} },
    });
    expect(built.findings.map((f) => f.id)).toEqual(
      NAMES.map((name) => `dead-skill:skill:${name}`),
    );
  });

  it("needs a listing of the pack's own, whose line names the plugin, even with minSkills 0", () => {
    const plugin = (name: string) =>
      packed(name, { managedBy: "plugin", scope: "plugin", path: `~/.claude/plugins/${name}` });
    // The server's unpacked copies sort first, so no line says the skills come with a plugin.
    const laptop = scan("laptop", { items: NAMES.map(plugin) });
    const server = scan("a-server", {
      items: NAMES.map((name) => skill(name)),
      cells: NAMES.map((name) => cell(name, 30)),
    });
    const config = { rules: { ...only("dead-pack").rules, "dead-pack": { minSkills: 0 } } };
    expect(report([laptop, server], config).findings).toEqual([]);
    // With one skill listed on the laptop alone, its line carries the plugin.
    const own = scan("laptop", {
      items: [...NAMES.map(plugin), plugin("f")],
      cells: [cell("f", 30)],
    });
    const built = report([own, server], config);
    expect(built.findings.map((f) => f.id)).toEqual(["dead-pack:acme/kit"]);
    expect(renderText(built)).toContain("No fix: its skills come with a plugin.");
  });

  it("offers no fix for a plugin, whose hooks and commands loadsheet does not read", () => {
    const plugin = kit(NAMES, { managedBy: "plugin", scope: "plugin" });
    expect(both(plugin).map((f) => [f.id, f.fixes])).toEqual([["dead-pack:acme/kit", []]]);
  });

  it("skips a harness that cannot tell use, and one with less history than dead-skill wants", () => {
    const blind = kit();
    blind.coverage = [
      coverage("laptop", "claude-code", { signals: { ...EXACT, userUse: "none" } }),
    ];
    expect(findingsOf([blind], "dead-pack")).toMatchObject({
      items: [],
      skipped: [
        {
          rule: "dead-pack",
          harness: "claude-code",
          reason: "missing-signal",
          missing: ["userUse"],
        },
      ],
    });
    const young = { ...kit(), sessions: sessions(30, { day: "2026-11-20" }) };
    expect(findingsOf([young], "dead-pack").skipped).toEqual([
      { rule: "dead-pack", harness: "claude-code", reason: "not-enough-data" },
    ]);
  });
});

describe("duplicate", () => {
  const command = skill("deploy", { path: "~/.claude/commands/deploy.md" });
  const codex = (path: string, extra: Partial<Item> = {}) =>
    skill("deploy", { harnesses: ["codex"], path, ...extra });
  const onCodex = (items: Item[]) =>
    scan("laptop", {
      coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
      sessions: [...sessions(30), ...sessions(30, {}, "codex")],
      items,
    });
  const same = { digest: "c".repeat(64), pack: "acme/kit", managedBy: "skills" as const };

  it.each([
    [
      "fires for a skill and a command of one name",
      scan("laptop", { items: [skill("deploy"), command] }),
      ["skill:deploy"],
    ],
    [
      "fires for two contents in two Codex folders",
      onCodex([codex("~/.codex/skills/deploy"), codex("~/.agents/skills/deploy")]),
      ["skill:deploy"],
    ],
    [
      "holds for two links to one content from one source",
      onCodex([codex("~/.codex/skills/deploy", same), codex("~/.agents/skills/deploy", same)]),
      [],
    ],
    [
      "holds for one folder two harnesses load",
      onCodex([skill("deploy", { harnesses: ["claude-code", "codex"] })]),
      [],
    ],
    [
      "holds for one skill on each of two machines",
      scan("laptop", { items: [skill("deploy")] }),
      [],
    ],
  ])("%s", (_, built, expected) => {
    const result = findingsOf([built, scan("server", { items: [skill("deploy")] })], "duplicate");
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("dedupes the command Claude Code skips for the skill of its name, by its path", () => {
    const { findings } = findingsOf(
      [scan("laptop", { items: [skill("deploy"), command] })],
      "duplicate",
    );
    expect(findings).toEqual([
      {
        id: "duplicate:skill:deploy",
        rule: "duplicate",
        level: "fix",
        item: "skill:deploy",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { copies: 2 },
        fixes: [
          {
            machine: "laptop",
            action: "dedupe",
            path: "~/.claude/commands/deploy.md",
            run: "rm -r ~/.claude/commands/deploy.md",
          },
        ],
      },
    ]);
  });

  it.each([
    [
      "Codex, which lists both",
      onCodex([codex("~/.codex/skills/deploy"), codex("~/.agents/skills/deploy")]),
    ],
    [
      "a skill in use, whose copies share its id",
      scan("laptop", {
        items: [skill("deploy"), command],
        cells: [cell("deploy", 30, { byUser: 1 })],
      }),
    ],
    [
      "a skill Codex used, which no copy lists Codex for",
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        items: [skill("deploy"), command],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [cell("deploy", 5, { harness: "codex", byModel: 1 })],
      }),
    ],
    [
      "a command beside a project's skill, where precedence and kind disagree",
      scan("laptop", {
        items: [
          skill("deploy", { scope: "project", path: "~/work/app/.claude/skills/deploy" }),
          command,
        ],
      }),
    ],
    [
      "a command an installer manages, which removes by name",
      scan("laptop", { items: [skill("deploy"), { ...command, managedBy: "fleetrc" }] }),
    ],
    [
      "a command whose Scan does not say what removing it reaches",
      scan("laptop", {
        items: [skill("deploy"), skill("deploy", { ...command, reaches: undefined })],
      }),
    ],
    [
      "a command whose removal reaches the skill that is loaded",
      scan("laptop", {
        items: [skill("deploy"), { ...command, reaches: ["~/.claude/skills/deploy"] }],
      }),
    ],
  ])("gives no fix for %s", (_, built) => {
    const { findings } = findingsOf([built], "duplicate");
    expect(findings.map((f) => [f.id, f.fixes])).toEqual([["duplicate:skill:deploy", []]]);
  });
});

describe("heavy-instructions", () => {
  it.each([
    ["fires past maxChars", 12001, ["instructions:CLAUDE.md"]],
    ["holds at maxChars", 12000, []],
  ])("%s", (_, chars, expected) => {
    const result = findingsOf(
      [
        scan("laptop", {
          items: [instructions("CLAUDE.md", chars)],
          cells: [{ ...cell("x", 30, { chars: 30 * chars }), item: "instructions:CLAUDE.md" }],
        }),
      ],
      "heavy-instructions",
    );
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("names the size, the limit and the sessions that loaded it, with no fix", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", {
          items: [instructions("CLAUDE.md", 20000), instructions("rules/short.md", 400)],
          cells: [{ ...cell("x", 30, { chars: 600000 }), item: "instructions:CLAUDE.md" }],
        }),
      ],
      "heavy-instructions",
    );
    expect(findings).toEqual([
      {
        id: "heavy-instructions:instructions:CLAUDE.md",
        rule: "heavy-instructions",
        level: "info",
        item: "instructions:CLAUDE.md",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { chars: 20000, maxChars: 12000, sessions: 30 },
        fixes: [],
      },
    ]);
  });

  it("names only the machines over the limit, and no sessions it cannot tell apart", () => {
    const loaded = (chars: number, listed: number) => ({
      ...cell("x", listed, { chars: listed * chars }),
      item: "instructions:CLAUDE.md",
    });
    const { findings } = findingsOf(
      [
        scan("laptop", { items: [instructions("CLAUDE.md", 20000)], cells: [loaded(20000, 3)] }),
        scan("server", { items: [instructions("CLAUDE.md", 900)], cells: [loaded(900, 29)] }),
      ],
      "heavy-instructions",
    );
    expect(findings.map((f) => [f.where, f.evidence])).toEqual([
      [[{ machine: "laptop", harness: "claude-code" }], { chars: 20000, maxChars: 12000 }],
    ]);
  });
});

describe("dated-prompt", () => {
  const dated = (pressure: number, scaffolds = 0, fossils = 0) => ({
    dated: { pressure, scaffolds, fossils },
  });
  const loaded = (item: string) => ({ ...cell("x", 30, { chars: 30 * 900 }), item });

  it("counts each group in an instruction file or skill, with no fix", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", {
          items: [
            instructions("CLAUDE.md", 900, dated(5, 2, 3)),
            skill("old", dated(0, 0, 1)),
            instructions("rules/calm.md", 900, dated(2)),
            instructions("rules/clean.md", 900),
          ],
          cells: [
            loaded("instructions:CLAUDE.md"),
            loaded("instructions:rules/calm.md"),
            loaded("instructions:rules/clean.md"),
            cell("old", 30),
          ],
        }),
      ],
      "dated-prompt",
    );
    expect(findings).toEqual([
      {
        id: "dated-prompt:instructions:CLAUDE.md",
        rule: "dated-prompt",
        level: "info",
        item: "instructions:CLAUDE.md",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { pressure: 5, scaffolds: 2, fossils: 3, sessions: 30 },
        fixes: [],
      },
      {
        id: "dated-prompt:skill:old",
        rule: "dated-prompt",
        level: "info",
        item: "skill:old",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { pressure: 0, scaffolds: 0, fossils: 1, sessions: 30 },
        fixes: [],
      },
    ]);
  });

  it("takes minPressure from the config", () => {
    const { items } = findingsOf(
      [
        scan("laptop", {
          items: [instructions("CLAUDE.md", 900, dated(2))],
          cells: [loaded("instructions:CLAUDE.md")],
        }),
      ],
      "dated-prompt",
      { rules: { "dated-prompt": { minPressure: 2 } } },
    );
    expect(items).toEqual(["instructions:CLAUDE.md"]);
  });

  it("names only the machines whose copy is dated", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", {
          items: [instructions("CLAUDE.md", 900, dated(0, 1))],
          cells: [loaded("instructions:CLAUDE.md")],
        }),
        scan("server", {
          items: [instructions("CLAUDE.md", 900)],
          cells: [loaded("instructions:CLAUDE.md")],
        }),
      ],
      "dated-prompt",
    );
    expect(findings.map((f) => [f.where, f.evidence])).toEqual([
      [[{ machine: "laptop", harness: "claude-code" }], { pressure: 0, scaffolds: 1, fossils: 0 }],
    ]);
  });
});

describe("missing-reference", () => {
  const loaded = (item: string) => ({ ...cell("x", 30, { chars: 30 * 900 }), item });

  it("reports a skill or instruction file naming missing files, as a count with no fix", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", {
          items: [
            instructions("CLAUDE.md", 900, { missingReferences: 1 }),
            skill("refs", { missingReferences: 3 }),
            instructions("rules/clean.md", 900),
          ],
          cells: [
            loaded("instructions:CLAUDE.md"),
            loaded("instructions:rules/clean.md"),
            cell("refs", 30),
          ],
        }),
      ],
      "missing-reference",
    );
    expect(findings).toEqual([
      {
        id: "missing-reference:skill:refs",
        rule: "missing-reference",
        level: "fix",
        item: "skill:refs",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { missing: 3, sessions: 30 },
        fixes: [],
      },
      {
        id: "missing-reference:instructions:CLAUDE.md",
        rule: "missing-reference",
        level: "fix",
        item: "instructions:CLAUDE.md",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { missing: 1, sessions: 30 },
        fixes: [],
      },
    ]);
  });

  it("names only the machines whose copy names a missing file", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", {
          items: [instructions("CLAUDE.md", 900, { missingReferences: 2 })],
          cells: [loaded("instructions:CLAUDE.md")],
        }),
        scan("server", {
          items: [instructions("CLAUDE.md", 900)],
          cells: [loaded("instructions:CLAUDE.md")],
        }),
      ],
      "missing-reference",
    );
    expect(findings.map((f) => [f.where, f.evidence])).toEqual([
      [[{ machine: "laptop", harness: "claude-code" }], { missing: 2 }],
    ]);
  });
});

it("places heavy-instructions, dated-prompt and missing-reference by the copies that match", () => {
  const rules = ["heavy-instructions", "dated-prompt", "missing-reference"];
  const harnesses = ["claude-code", "codex"];
  const flagged = (name: string) =>
    instructions(name, 20000, {
      harnesses,
      dated: { pressure: 0, scaffolds: 1, fossils: 0 },
      missingReferences: 2,
    });
  const machine = (name: string, everywhere: boolean, somewhere: boolean) =>
    scan(name, {
      coverage: harnesses.map((harness) => coverage(name, harness)),
      sessions: harnesses.flatMap((harness) => sessions(30, {}, harness)),
      items: [
        everywhere ? flagged("AGENTS.md") : instructions("AGENTS.md", 900, { harnesses }),
        somewhere ? flagged("rules/some.md") : instructions("rules/some.md", 900, { harnesses }),
      ],
      cells: harnesses.flatMap((harness) =>
        ["AGENTS.md", "rules/some.md"].map((file) => ({
          ...cell("x", 10, { harness, chars: 10 * 900 }),
          item: `instructions:${file}`,
        })),
      ),
    });
  const built = report(
    [machine("laptop", true, true), machine("server", true, false), machine("mini", true, true)],
    {
      rules: Object.fromEntries(RULES.filter((id) => !rules.includes(id)).map((id) => [id, false])),
    },
  );
  const rows = built.findings.map(({ id, where, evidence }) =>
    [id, where.map((w) => `${w.harness}@${w.machine}`).join(" "), JSON.stringify(evidence)].join(
      " | ",
    ),
  );
  expect(rows).toMatchInlineSnapshot(`
    [
      "heavy-instructions:instructions:AGENTS.md | claude-code@laptop claude-code@mini claude-code@server codex@laptop codex@mini codex@server | {"chars":20000,"maxChars":12000,"sessions":60}",
      "heavy-instructions:instructions:rules/some.md | claude-code@laptop claude-code@mini codex@laptop codex@mini | {"chars":20000,"maxChars":12000}",
      "dated-prompt:instructions:AGENTS.md | claude-code@laptop claude-code@mini claude-code@server codex@laptop codex@mini codex@server | {"pressure":0,"scaffolds":1,"fossils":0,"sessions":60}",
      "dated-prompt:instructions:rules/some.md | claude-code@laptop claude-code@mini codex@laptop codex@mini | {"pressure":0,"scaffolds":1,"fossils":0}",
      "missing-reference:instructions:AGENTS.md | claude-code@laptop claude-code@mini claude-code@server codex@laptop codex@mini codex@server | {"missing":2,"sessions":60}",
      "missing-reference:instructions:rules/some.md | claude-code@laptop claude-code@mini codex@laptop codex@mini | {"missing":2}",
    ]
  `);
});

/** A project's MEMORY.md index of `lines` lines and `chars` characters, `stale` of its memories dated state. */
const memoryIndex = (name: string, lines: number, chars: number, stale = 0): Item => ({
  ...skill(name, { path: `~/.claude/projects/${name}/memory/MEMORY.md` }),
  id: `memory:${name}`,
  ref: { kind: "memory", name },
  scope: "project",
  chars: { listed: chars, body: 0 },
  memory: {
    lines,
    bytes: chars,
    files: stale + 1,
    stale,
    modified: LAST,
    folderDigest: createHash("sha256").update(name).digest("hex"),
  },
});

describe("heavy-memory", () => {
  it.each([
    ["fires past maxLines", 31, 900, ["memory:~-app"]],
    ["fires past maxChars", 12, 4001, ["memory:~-app"]],
    ["holds at both limits", 30, 4000, []],
  ])("%s", (_, lines, chars, expected) => {
    const result = findingsOf(
      [scan("laptop", { items: [memoryIndex("~-app", lines, chars)] })],
      "heavy-memory",
    );
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("names the index's size and limits, asks to shorten it, and is no line of the sheet", () => {
    const built = report(
      [scan("laptop", { items: [memoryIndex("~-app", 45, 5000)] })],
      only("heavy-memory"),
    );
    expect(built.findings).toEqual([
      {
        id: "heavy-memory:memory:~-app",
        rule: "heavy-memory",
        level: "fix",
        item: "memory:~-app",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { lines: 45, chars: 5000, files: 1, maxLines: 30, maxChars: 4000 },
        fixes: [
          {
            machine: "laptop",
            harnesses: ["claude-code"],
            action: "shorten",
            path: "~/.claude/projects/~-app/memory/MEMORY.md",
            run: expect.stringContaining("node -e"),
          },
        ],
      },
    ]);
    expect(built.sheet.flatMap((sheet) => sheet.lines.map((line) => line.item))).toEqual([]);
    expect(shareableReport(built).findings).toEqual([]);
  });

  it("follows maxLines from the config", () => {
    const result = findingsOf(
      [scan("laptop", { items: [memoryIndex("~-app", 12, 900)] })],
      "heavy-memory",
      { rules: { "heavy-memory": { maxLines: 10 } } },
    );
    expect(result.items).toEqual(["memory:~-app"]);
  });

  it("uses full index characters rather than the startup slice or byte count", () => {
    const item = memoryIndex("~-app", 1, 25_393);
    item.chars.body = 30_001;
    item.memory!.bytes = 40_000;
    const result = findingsOf([scan("laptop", { items: [item] })], "heavy-memory", {
      rules: { "heavy-memory": { maxChars: 28_000 } },
    });
    expect(result.findings).toMatchObject([{ evidence: { chars: 30_001 } }]);
  });
});

describe("stale-memory", () => {
  it.each([
    ["fires on a stale memory", 1, ["memory:~-app"]],
    ["holds with none", 0, []],
  ])("%s", (_, stale, expected) => {
    const result = findingsOf(
      [scan("laptop", { items: [memoryIndex("~-app", 3, 90, stale)] })],
      "stale-memory",
    );
    expect(result.items).toEqual(expected);
  });

  it("archives the stale memories with a command that deletes nothing and holds no home path", () => {
    const { findings } = findingsOf(
      [scan("laptop", { items: [memoryIndex("~-app", 3, 90, 2)] })],
      "stale-memory",
    );
    expect(findings.map((f) => [f.level, f.evidence])).toEqual([
      ["cut", { stale: 2, files: 3, days: 30 }],
    ]);
    const [archive, shorten] = findings[0]!.fixes;
    expect(archive).toMatchObject({ action: "remove", path: "~/.claude/projects/~-app/memory" });
    expect(archive!.run).toContain('cd "$memory_dir" && node -e');
    expect(archive!.run).not.toMatch(/\brm\b/u);
    expect(shorten).toMatchObject({
      action: "shorten",
      path: "~/.claude/projects/~-app/memory/MEMORY.md",
    });
  });

  it("leaves heavy-memory standing beside it on the same index", () => {
    const built = report([scan("laptop", { items: [memoryIndex("~-app", 45, 5000, 2)] })], {
      rules: Object.fromEntries(
        RULES.map((id) => [id, id === "heavy-memory" || id === "stale-memory"]),
      ),
    });
    expect(built.findings.map((f) => [f.rule, f.level])).toEqual([
      ["heavy-memory", "fix"],
      ["stale-memory", "cut"],
    ]);
  });

  it("finds the folder and index on disk from $HOME, and archives only old dated state", () => {
    const home = mkdtempSync(join(tmpdir(), "loadsheet-memory-"));
    try {
      const folder = join(
        home,
        ".claude",
        "projects",
        `${home.replace(/[^A-Za-z0-9]/gu, "-")}-app`,
        "memory",
      );
      mkdirSync(folder, { recursive: true });
      const old = (Date.now() - 40 * 86_400_000) / 1000;
      const write = (name: string, text: string, aged: boolean) => {
        writeFileSync(join(folder, name), text);
        if (aged) utimesSync(join(folder, name), old, old);
      };
      write("MEMORY.md", "- [a](a.md)\n", true);
      write("waiting.md", "---\nmodified: 2026-01-02\n---\nWaiting on PR #41\n", true);
      write("standing.md", "---\nmodified: 2026-01-02\n---\nAlways create a branch first\n", true);
      write("guidance.md", "---\ntype:\n  feedback\n---\nStanding policy from PR #41\n", true);
      const ambiguous =
        "---\nname: Branch policy\ndescription: Keep a branch for edits\n  type: feedback\n---\nStanding policy from PR #41\n";
      write("ambiguous.md", ambiguous, true);
      write("open.md", "---\nmodified: 2026-01-02\n---\nfix/login is open\n", false);
      write("unclosed.md", "---\nmodified: 2026-01-02\nPR #9\n", true);
      const item = memoryIndex("~-app", 3, 90, 1);
      item.memory!.folderDigest = createHash("sha256")
        .update(basename(join(folder, "..")))
        .digest("hex");
      const { findings } = findingsOf([scan("laptop", { items: [item] })], "stale-memory");
      const [archive, shorten] = findings[0]!.fixes;
      const env = { ...process.env, HOME: home };
      execFileSync("sh", ["-c", archive!.run!], { env, stdio: "inherit" });
      expect(readdirSync(folder).sort()).toEqual([
        "MEMORY.md",
        "ambiguous.md",
        "archive",
        "guidance.md",
        "open.md",
        "standing.md",
        "unclosed.md",
      ]);
      expect(readdirSync(join(folder, "archive"))).toEqual(["waiting.md"]);
      expect(readFileSync(join(folder, "ambiguous.md"), "utf8")).toBe(ambiguous);
      const index = execFileSync("sh", ["-c", shorten!.run!], {
        env,
        encoding: "utf8",
      });
      expect(index.trimEnd()).toBe(join(folder, "MEMORY.md"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("leaves out a memory the config ignores", () => {
    const result = findingsOf(
      [scan("laptop", { items: [memoryIndex("~-app", 3, 90, 2)] })],
      "stale-memory",
      { ignore: ["memory:~-app"] },
    );
    expect(result.items).toEqual([]);
  });

  it("follows minFiles from the config", () => {
    const result = findingsOf(
      [scan("laptop", { items: [memoryIndex("~-app", 3, 90, 2)] })],
      "stale-memory",
      { rules: { "stale-memory": { minFiles: 3 } } },
    );
    expect(result.items).toEqual([]);
  });
});

describe("idle-mcp", () => {
  it.each([true, false])(
    "uses MCP attribution, not the other bucket, to decide coverage (%s)",
    (unattributed) => {
      const result = findingsOf(
        [
          scan("laptop", {
            items: [server("docs")],
            cells: [serverCell("docs", 25)],
            usage: {
              sessions: [],
              tokens: [],
              tools: [
                {
                  day: LAST,
                  harness: "claude-code",
                  thread: "subagent",
                  tool: "other",
                  calls: 2,
                  ...(unattributed ? { unattributedMcp: 1 } : {}),
                },
              ],
            },
          }),
        ],
        "idle-mcp",
      );
      expect(result.items).toEqual(unattributed ? [] : ["mcp:docs"]);
      expect(result.skipped).toEqual(
        unattributed
          ? [
              {
                rule: "idle-mcp",
                harness: "claude-code",
                reason: "missing-signal",
                missing: ["mcp"],
              },
            ]
          : [],
      );
    },
  );

  it.each([
    ["fires for a server listed and never called", [serverCell("docs", 25)], ["mcp:docs"]],
    ["holds for a server called once", [serverCell("docs", 25, { byModel: 1 })], []],
    ["holds below minSessions", [serverCell("docs", 19)], []],
  ])("%s", (_, cells, expected) => {
    const result = findingsOf([scan("laptop", { items: [server("docs")], cells })], "idle-mcp");
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("evidences its sessions and what its listing costs, with no fix", () => {
    const { findings } = findingsOf(
      [scan("laptop", { items: [server("docs")], cells: [serverCell("docs", 25)] })],
      "idle-mcp",
    );
    expect(findings).toEqual([
      {
        id: "idle-mcp:mcp:docs",
        rule: "idle-mcp",
        level: "info",
        item: "mcp:docs",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { sessions: 25, calls: 0 },
        savesTokens: { value: 50, basis: "estimated" },
        fixes: [],
      },
    ]);
  });

  it("skips a harness that cannot tell MCP use and one with fewer sessions than minSessions", () => {
    const blind = scan("laptop", {
      coverage: [coverage("laptop", "claude-code", { signals: { ...EXACT, mcp: "none" } })],
      items: [server("docs")],
      cells: [serverCell("docs", 25)],
    });
    expect(findingsOf([blind], "idle-mcp")).toMatchObject({
      items: [],
      skipped: [
        { rule: "idle-mcp", harness: "claude-code", reason: "missing-signal", missing: ["mcp"] },
      ],
    });
    const few = scan("laptop", { sessions: sessions(10), items: [server("docs")] });
    expect(findingsOf([few], "idle-mcp").skipped).toEqual([
      { rule: "idle-mcp", harness: "claude-code", reason: "not-enough-data" },
    ]);
  });
});

describe("harness-mismatch", () => {
  const both = (codex: number, extra: Partial<Scan> = {}) =>
    scan("laptop", {
      coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
      sessions: [...sessions(30), ...(codex ? sessions(codex, {}, "codex") : [])],
      ...extra,
    });
  const agents = (name: string, extra: Partial<Item> = {}) =>
    skill(name, { harnesses: ["codex"], path: `~/.agents/skills/${name}`, ...extra });

  it.each([
    ["fires for a skill only an unused harness loads", 0, [agents("pdf")], ["skill:pdf"]],
    ["holds when that harness had a session", 1, [agents("pdf")], []],
    [
      "holds for a folder a used harness also loads",
      0,
      [agents("pdf", { harnesses: ["claude-code", "codex"] })],
      [],
    ],
  ])("%s", (_, codex, items, expected) => {
    const result = findingsOf([both(codex, { items })], "harness-mismatch");
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("checks split skill listings on the same machine even when their loader is filtered out", () => {
    const claude = skill("manual-display", { path: "~/.claude/skills/manual" });
    const windsurf = skill("manual", {
      path: claude.path,
      harnesses: ["windsurf"],
      modelInvocable: false,
      chars: { listed: 0, body: claude.chars.body },
    });
    const laptop = scan("laptop", {
      coverage: [
        coverage("laptop", "claude-code", { sessions: 0 }),
        coverage("laptop", "windsurf", { sessions: 0, signals: { ...EXACT, listing: "none" } }),
      ],
      sessions: [],
      items: [claude, windsurf, skill("claude-only")],
    });
    const server = scan("server", { sessions: [], items: [claude] });
    const result = findingsOf([laptop, server], "harness-mismatch", { harnesses: ["claude-code"] });
    expect(result.findings).toMatchObject([
      { item: "skill:claude-only", where: [{ machine: "laptop", harness: "claude-code" }] },
      { item: claude.id, where: [{ machine: "server", harness: "claude-code" }] },
    ]);
  });

  it("removes it through the dead skill's guard, on the machines where it is unused", () => {
    const { findings } = findingsOf(
      [both(0, { items: [agents("pdf")] }), scan("server", { items: [] })],
      "harness-mismatch",
    );
    expect(findings).toEqual([
      {
        id: "harness-mismatch:skill:pdf",
        rule: "harness-mismatch",
        level: "fix",
        item: "skill:pdf",
        where: [{ machine: "laptop", harness: "codex" }],
        evidence: { sessions: 0, minSessions: 1 },
        savesTokens: { value: 30, basis: "estimated" },
        fixes: [
          {
            machine: "laptop",
            action: "remove",
            path: "~/.agents/skills/pdf",
            run: "rm -r ~/.agents/skills/pdf",
          },
        ],
      },
    ]);
    // Claude Code uses a link to the same folder under its own path: hide it from Codex instead.
    const linked = findingsOf(
      [
        both(0, {
          items: [agents("pdf"), skill("pdf", { digest: agents("pdf").digest })],
          cells: [cell("pdf", 30, { byModel: 2 })],
        }),
      ],
      "harness-mismatch",
    ).findings;
    expect(linked.map((f) => f.fixes.map((fix) => fix.action))).toEqual([["hide-from-model"]]);
  });

  it("never judges a harness that cannot tell its sessions, on that machine or as a whole", () => {
    const none = Object.fromEntries(Object.keys(EXACT).map((s) => [s, "none"])) as Record<
      Signal,
      Grade
    >;
    // Codex reads nothing here, so the folder is not judged.
    const blind = both(0, {
      coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex", { signals: none })],
      items: [agents("pdf")],
    });
    expect(findingsOf([blind], "harness-mismatch").items).toEqual([]);
    // Codex is not covered on the server, so its folder there is not judged either.
    const server = scan("server", { items: [agents("pdf")] });
    expect(
      findingsOf([both(0, { items: [agents("pdf")] }), server], "harness-mismatch").findings,
    ).toMatchObject([{ where: [{ machine: "laptop", harness: "codex" }] }]);
  });

  it("skips a harness that no machine can tell sessions for, as missing listing", () => {
    const blind = both(0, {
      coverage: [
        coverage("laptop", "claude-code"),
        coverage("laptop", "codex", { signals: { ...EXACT, listing: "none" } }),
      ],
      items: [agents("pdf")],
    });
    expect(findingsOf([blind], "harness-mismatch")).toEqual({
      items: [],
      findings: [],
      skipped: [
        {
          rule: "harness-mismatch",
          harness: "codex",
          reason: "missing-signal",
          missing: ["listing"],
        },
      ],
    });
  });

  it("judges each machine by its own coverage, beside one whose harness cannot tell", () => {
    const blind = scan("server", {
      coverage: [
        coverage("server", "claude-code"),
        coverage("server", "codex", { signals: { ...EXACT, listing: "none" } }),
      ],
      items: [agents("pdf")],
    });
    expect(
      findingsOf([both(0, { items: [agents("pdf")] }), blind], "harness-mismatch"),
    ).toMatchObject({
      skipped: [],
      findings: [{ where: [{ machine: "laptop", harness: "codex" }] }],
    });
  });
});

describe("drift", () => {
  const copy = (digest: string) => skill("deploy", { digest: digest.repeat(64) });

  it.each([
    ["fires for one skill with two digests on two machines", "a", "b", ["skill:deploy"]],
    ["holds when both machines hold the same copy", "a", "a", []],
  ])("%s", (_, left, right, expected) => {
    const result = findingsOf(
      [scan("laptop", { items: [copy(left)] }), scan("server", { items: [copy(right)] })],
      "drift",
    );
    expect(result.items).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("counts versions and machines, and has no fix", () => {
    const { findings } = findingsOf(
      [
        scan("laptop", { items: [copy("a")] }),
        scan("server", { items: [copy("b")] }),
        scan("mini", { items: [copy("a")] }),
      ],
      "drift",
    );
    expect(findings).toEqual([
      {
        id: "drift:skill:deploy",
        rule: "drift",
        level: "fix",
        item: "skill:deploy",
        where: [
          { machine: "laptop", harness: "claude-code" },
          { machine: "mini", harness: "claude-code" },
          { machine: "server", harness: "claude-code" },
        ],
        evidence: { variants: 2, machines: 3 },
        fixes: [],
      },
    ]);
  });

  it("compares each machine's copies over every harness that loads them", () => {
    const codex = (digest: string) => ({ ...copy(digest), harnesses: ["codex"] });
    const on = (machine: string, harnesses: string[], items: Item[]) =>
      scan(machine, {
        coverage: harnesses.map((harness) => coverage(machine, harness)),
        sessions: harnesses.flatMap((harness) => sessions(30, {}, harness)),
        items,
      });
    // Each harness is on one machine only.
    expect(
      findingsOf(
        [on("laptop", ["claude-code"], [copy("a")]), on("server", ["codex"], [codex("b")])],
        "drift",
      ),
    ).toMatchObject({
      skipped: [],
      findings: [
        {
          where: [
            { machine: "laptop", harness: "claude-code" },
            { machine: "server", harness: "codex" },
          ],
          evidence: { variants: 2, machines: 2 },
        },
      ],
    });
    // Three digests in all: a and c on the laptop, b on the server.
    const both = ["claude-code", "codex"];
    expect(
      findingsOf(
        [on("laptop", both, [copy("a"), codex("c")]), on("server", both, [copy("b"), codex("b")])],
        "drift",
      ).findings.map((f) => f.evidence),
    ).toEqual([{ variants: 3, machines: 2 }]);
  });

  it("finds nothing in a local Report, whatever Scans it reads", () => {
    const built = buildReport({
      scans: [scan("laptop", { items: [copy("a")] }), scan("server", { items: [copy("b")] })],
      config: resolveConfig(only("drift")),
      now: NOW,
      tool: "loadsheet@0.0.1",
      mode: "local",
    });
    expect(built.findings).toEqual([]);
  });

  it("finds nothing on one machine, where two copies are a duplicate and not drift", () => {
    const one = scan("laptop", {
      items: [copy("a"), { ...copy("b"), path: "~/.claude/commands/deploy.md" }],
    });
    expect(findingsOf([one], "drift")).toMatchObject({ items: [], skipped: [] });
  });
});

describe("short-history", () => {
  const young = (extra: Partial<Scan> = {}) =>
    scan("laptop", { sessions: sessions(30, { day: "2026-11-20" }), ...extra });

  it.each([
    ["fires for a harness with days of history", young(), ["claude-code"]],
    ["holds with the whole window", scan("laptop"), []],
    ["holds for a harness without sessions", scan("laptop", { sessions: [] }), []],
  ])("%s", (_, built, expected) => {
    const result = findingsOf([built], "short-history");
    expect(result.findings.map((f) => f.where[0]?.harness)).toEqual(expected);
    expect(result.skipped).toEqual([]);
  });

  it("is about the harness, has no fix, and judges a shorter window by its own length", () => {
    const { findings } = findingsOf([young()], "short-history");
    expect(findings).toEqual([
      {
        id: "short-history:claude-code",
        rule: "short-history",
        level: "info",
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { days: 5, sessions: 30, minDays: 30 },
        fixes: [],
      },
    ]);
    const week = scan("laptop", {
      sessions: [...sessions(5, { day: "2026-11-18" }), ...sessions(5, { day: LAST })],
    });
    expect(findingsOf([week], "short-history", { window: 7 }).findings).toEqual([]);
  });

  it("skips a harness without listing", () => {
    const blind = young({
      coverage: [coverage("laptop", "claude-code", { signals: { ...EXACT, listing: "none" } })],
    });
    expect(findingsOf([blind], "short-history")).toMatchObject({
      items: [],
      skipped: [
        {
          rule: "short-history",
          harness: "claude-code",
          reason: "missing-signal",
          missing: ["listing"],
        },
      ],
    });
  });
});

describe("unparsed-frontmatter", () => {
  const scanOf = (items: Item[]) => scan("laptop", { items });

  it("asks for a fix when nothing parses it, tells when only the lenient retry does, and passes valid YAML", () => {
    const { findings } = findingsOf(
      [
        scanOf([
          skill("broken", { frontmatter: "invalid" }),
          skill("colon", { frontmatter: "lenient" }),
          skill("valid"),
        ]),
      ],
      "unparsed-frontmatter",
    );
    expect(findings).toEqual([
      {
        id: "unparsed-frontmatter:skill:broken",
        rule: "unparsed-frontmatter",
        level: "fix",
        item: "skill:broken",
        where: [{ machine: "laptop", harness: "claude-code" }],
        frontmatterFiles: [
          {
            machine: "laptop",
            harness: "claude-code",
            path: "~/.claude/skills/broken",
            status: "invalid",
          },
        ],
        evidence: { files: 1, invalid: 1 },
        fixes: [],
      },
      {
        id: "unparsed-frontmatter:skill:colon",
        rule: "unparsed-frontmatter",
        level: "info",
        item: "skill:colon",
        where: [{ machine: "laptop", harness: "claude-code" }],
        frontmatterFiles: [
          {
            machine: "laptop",
            harness: "claude-code",
            path: "~/.claude/skills/colon",
            status: "lenient",
          },
        ],
        evidence: { files: 1, invalid: 0 },
        fixes: [],
      },
    ]);
  });

  it("leaves an ignored skill alone", () => {
    expect(
      findingsOf([scanOf([skill("broken", { frontmatter: "invalid" })])], "unparsed-frontmatter", {
        ignore: ["skill:broken"],
      }).findings,
    ).toEqual([]);
  });
});

describe("dead-override", () => {
  const plugin = skill("tool:helper", {
    scope: "plugin",
    managedBy: "plugin",
    pack: "tool",
    path: "~/.claude/plugins/cache/market/tool/1.0.0/skills/helper",
  });
  const overriding = (skillOverrides: string[], extra: Partial<Scan> = {}) =>
    scan("laptop", {
      coverage: [
        coverage("laptop", "claude-code", {
          settings: { settingsPath: "~/.claude/settings.json", skillOverrides },
        }),
      ],
      items: [skill("live"), plugin],
      cells: [cell("seen", 3)],
      ...extra,
    });

  it("reports unobserved skill names without offering to remove their overrides", () => {
    const names = ["gone", "live", "tool:helper", "helper", "seen", "simplify", "old:helper"];
    expect(findingsOf([overriding(names)], "dead-override").findings).toEqual(
      ["gone", "old:helper"].map((name) => ({
        id: `dead-override:skill:${name}`,
        rule: "dead-override",
        level: "info",
        item: `skill:${name}`,
        where: [{ machine: "laptop", harness: "claude-code" }],
        evidence: { overrides: 1 },
        fixes: [],
      })),
    );
  });

  it("holds when every entry names a skill, and keeps one an ignore list hides", () => {
    expect(findingsOf([overriding(["live", "seen"])], "dead-override").findings).toEqual([]);
    expect(
      findingsOf([overriding(["live"])], "dead-override", { ignore: ["skill:live"] }).findings,
    ).toEqual([]);
  });
});

describe("fixes", () => {
  const dead = (items: Item[], extra: Partial<Scan> = {}) =>
    report([scan("laptop", { items, cells: [cell("idle", 25)], ...extra })]).findings;

  it("a cut finding takes the item's fix-level findings away", () => {
    const findings = dead([skill("idle", { chars: { listed: 900, body: 0 } })]);
    expect(findings.map((f) => f.id)).toEqual(["dead-skill:skill:idle"]);
  });

  it("a cut finding keeps a fix-level finding where the cut does not reach", () => {
    // Dead in Claude Code, used by hand only in Codex: the manual-only finding is Codex's alone.
    const findings = report([
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        items: [
          skill("idle", {
            managedBy: "plugin",
            scope: "plugin",
            pack: "kit",
            path: "~/.claude/plugins/cache/m/kit/1.0.0/skills/idle",
          }),
          skill("idle", { harnesses: ["codex"], path: "~/.agents/skills/idle" }),
        ],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [cell("idle", 25), cell("idle", 25, { harness: "codex", byUser: 3 })],
      }),
    ]).findings;
    expect(findings.map((f) => [f.rule, f.where.map((w) => w.harness)])).toEqual([
      ["dead-skill", ["claude-code"]],
      ["manual-only", ["codex"]],
    ]);
  });

  it("an item installed nowhere gets a finding with no fixes", () => {
    const [finding] = dead([]);
    expect(finding).toMatchObject({ id: "dead-skill:skill:idle", fixes: [] });
  });

  it("names only machines that have the Item", () => {
    const built = report([
      scan("laptop", { items: [skill("idle")], cells: [cell("idle", 15)] }),
      scan("server", { cells: [cell("idle", 15)] }),
    ]);
    const [finding] = built.findings;
    expect(finding!.where).toEqual([
      { machine: "laptop", harness: "claude-code" },
      { machine: "server", harness: "claude-code" },
    ]);
    expect(finding!.fixes.map((fix) => fix.machine)).toEqual(["laptop"]);
  });

  it("never removes a path another harness still uses; hides it from the unused one", () => {
    const shared = skill("idle", {
      harnesses: ["claude-code", "codex"],
      path: "~/.agents/skills/idle",
    });
    const extra = {
      coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
      sessions: [...sessions(30), ...sessions(30, {}, "codex")],
    };
    const used = dead([shared], {
      ...extra,
      cells: [cell("idle", 25), cell("idle", 25, { harness: "codex", byModel: 2 })],
    });
    expect(used.find((f) => f.rule === "dead-skill")!.fixes).toEqual([
      {
        machine: "laptop",
        action: "hide-from-model",
        path: "~/.agents/skills/idle/SKILL.md",
        set: { key: "disable-model-invocation", value: true },
      },
    ]);
    const unused = dead([shared], {
      ...extra,
      cells: [cell("idle", 25), cell("idle", 25, { harness: "codex" })],
    });
    expect(unused.find((f) => f.rule === "dead-skill")!.fixes.map((fix) => fix.action)).toEqual([
      "remove",
    ]);
  });

  it("keeps a folder another harness uses under an id of its own", () => {
    // `name: weekly  report` is `weekly` to Claude Code and `weekly report` to Codex.
    const path = "~/.agents/skills/weekly";
    const findings = report([
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        items: [skill("weekly", { path }), skill("weekly report", { harnesses: ["codex"], path })],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [
          cell("weekly", 25),
          cell("weekly report", 25, { harness: "codex", byUser: 2, byModel: 2 }),
        ],
      }),
    ]).findings;
    expect(findings.map((f) => [f.id, f.fixes])).toEqual([
      [
        "dead-skill:skill:weekly",
        [
          {
            machine: "laptop",
            action: "hide-from-model",
            path: "~/.agents/skills/weekly/SKILL.md",
            set: { key: "disable-model-invocation", value: true },
          },
        ],
      ],
    ]);
  });

  it("keeps a folder another harness reaches through a link", () => {
    // `~/.agents/skills/weekly` links to it. Codex reads its name its own way, and uses it.
    const mine = skill("weekly", { reaches: ["~/.agents/skills/weekly"] });
    const link = skill("weekly report", {
      harnesses: ["codex"],
      path: "~/.agents/skills/weekly",
      reaches: [mine.path],
    });
    const fixes = dead([mine, link], {
      coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
      sessions: [...sessions(30), ...sessions(30, {}, "codex")],
      cells: [cell("weekly", 25), cell("weekly report", 25, { harness: "codex", byUser: 2 })],
    }).find((f) => f.rule === "dead-skill")!.fixes;
    expect(fixes.map((fix) => [fix.action, fix.run])).toEqual([["hide-from-model", undefined]]);
  });

  it("keeps a folder holding a skill another harness reaches through a link to it", () => {
    // `~/.agents/skills/child` links to a folder inside `weekly`, and Codex uses it: `rm -r` of
    // `weekly` would take it.
    const child = skill("child", { harnesses: ["codex"], path: "~/.agents/skills/child" });
    const mine = skill("weekly", { reaches: [child.path] });
    const findings = report([
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        items: [mine, child],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [cell("weekly", 25), cell("child", 25, { harness: "codex", byModel: 2 })],
      }),
    ]).findings;
    expect(findings.find((f) => f.rule === "dead-skill")!.fixes).toEqual([
      {
        machine: "laptop",
        action: "hide-from-model",
        path: "~/.claude/skills/weekly/SKILL.md",
        set: { key: "disable-model-invocation", value: true },
      },
    ]);
  });

  it("removes nothing when the Scan does not say what the removal reaches", () => {
    const actions = (items: Item[], scans: Scan[] = []) =>
      report([scan("laptop", { items, cells: [cell("idle", 25)] }), ...scans])
        .findings.find((f) => f.rule === "dead-skill")!
        .fixes.map((fix) => [fix.action, fix.run]);
    const hidden = [["hide-from-model", undefined]];
    expect(actions([skill("idle")])).toEqual([["remove", "rm -r ~/.claude/skills/idle"]]);
    // A Scan written without it.
    expect(actions([skill("idle", { reaches: undefined })])).toEqual(hidden);
    // It names a path none of the Scan's Items is at.
    expect(actions([skill("idle", { reaches: ["~/.agents/skills/gone"] })])).toEqual(hidden);
    // fleetrc unlinks the name on every machine, and one machine's Scan does not say.
    const linked = skill("idle", { managedBy: "fleetrc", pack: "mine" });
    const removed = [["remove", "fleetrc remove idle"]];
    expect(actions([linked], [scan("server", { items: [linked] })])).toEqual([
      ...removed,
      ...removed,
    ]);
    expect(
      actions([linked], [scan("server", { items: [{ ...linked, reaches: undefined }] })]),
    ).toEqual([...hidden, ...hidden]);
  });

  it("keeps a folder holding another skill this harness uses", () => {
    const child = skill("child", { path: "~/.claude/skills/idle/child" });
    const fixes = dead([skill("idle", { reaches: [child.path] }), child], {
      cells: [cell("idle", 25), cell("child", 25, { byModel: 2 })],
    }).find((f) => f.id === "dead-skill:skill:idle")!.fixes;
    expect(fixes.map((fix) => [fix.action, fix.run])).toEqual([["hide-from-model", undefined]]);
  });

  it("gives no fix for a file this harness used under another id", () => {
    // One machine's Scans merged: the folder's skill was renamed between them.
    const before = skill("old-name", { path: "~/.claude/skills/idle" });
    const fixes = dead([skill("idle"), before], {
      cells: [cell("idle", 25), cell("old-name", 25, { byModel: 2 })],
    }).find((f) => f.id === "dead-skill:skill:idle")!.fixes;
    expect(fixes).toEqual([]);
  });

  it("turns off a skill Codex ships in `.system` in its config, never removing the folder", () => {
    const path = "~/.codex/skills/.system/imagegen";
    const [finding] = dead([skill("idle", { harnesses: ["codex"], path })], {
      coverage: [coverage("laptop", "codex")],
      sessions: sessions(30, {}, "codex"),
      cells: [cell("idle", 25, { harness: "codex" })],
    });
    expect(finding!.fixes).toEqual([
      {
        machine: "laptop",
        action: "set",
        path: "~/.codex/config.toml",
        set: { key: `skills.config[path="${path}/SKILL.md"].enabled`, value: false },
      },
    ]);
  });

  it("writes `rm -r` without a trailing slash, which would empty a link's folder", () => {
    const [finding] = dead([skill("idle", { path: "~/.claude/skills/idle/" })]);
    expect(finding!.fixes.map((fix) => fix.run)).toEqual(["rm -r ~/.claude/skills/idle"]);
  });

  it("removes each copy of a dead skill made by hand, unless one reaches the other", () => {
    const project = { scope: "project" as const, path: "~/work/app/.claude/skills/idle" };
    const runs = (mine: Partial<Item>, other: Partial<Item>) =>
      dead([skill("idle", mine), skill("idle", { ...project, ...other })])
        .find((f) => f.id === "dead-skill:skill:idle")!
        .fixes.map((fix) => fix.run);
    expect(runs({}, {})).toEqual(["rm -r ~/.claude/skills/idle", `rm -r ${project.path}`]);
    // The Scan says removing mine reaches the project's copy, and not the other way round.
    expect(runs({ reaches: [project.path] }, {})).toEqual([undefined, `rm -r ${project.path}`]);
  });

  it("removes a dead skill whose content another, used skill at another place shares", () => {
    const mine = skill("weekly");
    const other = skill("report", {
      harnesses: ["codex"],
      path: "~/.agents/skills/report",
      digest: mine.digest,
    });
    const findings = report([
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        items: [mine, other],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [cell("weekly", 25), cell("report", 25, { harness: "codex", byModel: 2 })],
      }),
    ]).findings;
    expect(findings.find((f) => f.rule === "dead-skill")!.fixes).toEqual([
      {
        machine: "laptop",
        action: "remove",
        path: "~/.claude/skills/weekly",
        run: "rm -r ~/.claude/skills/weekly",
      },
    ]);
  });

  it("reads another harness's use before any filter, and keeps a path whose other harness cannot tell use", () => {
    const shared = skill("idle", {
      harnesses: ["claude-code", "codex"],
      path: "~/.agents/skills/idle",
    });
    const hidden = [
      {
        machine: "laptop",
        action: "hide-from-model",
        path: "~/.agents/skills/idle/SKILL.md",
        set: { key: "disable-model-invocation", value: true },
      },
    ];
    const fixesOf = (extra: Partial<Scan>, config: Config = {}) =>
      report(
        [
          scan("laptop", {
            items: [shared],
            coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
            sessions: [
              ...sessions(30),
              ...sessions(30, {}, "codex"),
              ...sessions(5, { via: "app" }, "codex"),
            ],
            cells: [cell("idle", 25), cell("idle", 25, { harness: "codex" })],
            ...extra,
          }),
        ],
        config,
      ).findings.find((f) => f.rule === "dead-skill")!.fixes;
    const usedInApp = {
      cells: [
        cell("idle", 25),
        cell("idle", 25, { harness: "codex" }),
        cell("idle", 5, { harness: "codex", via: "app", byModel: 2 }),
      ],
    };
    // Codex used it only through an entrypoint the via filter leaves out, or outside the harnesses read.
    expect(fixesOf(usedInApp, { via: { include: ["cli"] } })).toEqual(hidden);
    expect(fixesOf(usedInApp, { harnesses: ["claude-code"] })).toEqual(hidden);
    // Codex is not covered on this machine, or cannot tell use there.
    expect(fixesOf({ coverage: [coverage("laptop", "claude-code")] })).toEqual(hidden);
    const blind = coverage("laptop", "codex", { signals: { ...EXACT, modelUse: "none" } });
    expect(fixesOf({ coverage: [coverage("laptop", "claude-code"), blind] })).toEqual(hidden);
    // Claude Code itself used it through an entrypoint the filter leaves out: no fix at all.
    expect(
      fixesOf(
        { cells: [cell("idle", 25), cell("idle", 3, { via: "app", byUser: 1 })] },
        { via: { include: ["cli"] } },
      ),
    ).toEqual([]);
  });

  it("turns a skill off in Codex's own config when an installer owns its folder and another harness uses it", () => {
    const shared = skill("idle", {
      harnesses: ["claude-code", "codex"],
      managedBy: "fleetrc",
      path: "~/.agents/skills/idle",
    });
    const fixes = (items: Item[]) =>
      dead(items, {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [cell("idle", 25, { byModel: 2 }), cell("idle", 25, { harness: "codex" })],
      }).find((f) => f.rule === "dead-skill")!.fixes;
    expect(fixes([shared])).toEqual([
      {
        machine: "laptop",
        action: "set",
        path: "~/.codex/config.toml",
        set: { key: 'skills.config[path="~/.agents/skills/idle/SKILL.md"].enabled', value: false },
      },
    ]);
    // CODEX_HOME moves the config: an MCP server's Item names the config.toml it came from.
    const server: Item = {
      ...skill("x"),
      id: "mcp:docs",
      ref: { kind: "mcp", name: "docs" },
      harnesses: ["codex"],
      path: "~/.config/codex/config.toml",
    };
    expect(fixes([shared, server]).map((fix) => fix.path)).toEqual(["~/.config/codex/config.toml"]);
    // A plugin's path holds its version, so an entry for it would not last.
    const plugin = { ...shared, managedBy: "plugin" as const, scope: "plugin" as const };
    expect(fixes([plugin])).toEqual([]);
  });

  it("offers no hide or turn-off for a copy the model already may not invoke", () => {
    const copy = skill("idle", {
      harnesses: ["codex"],
      managedBy: "fleetrc",
      path: "~/.agents/skills/idle",
    });
    const found = (item: Item) =>
      dead([item], {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [cell("idle", 25, { byModel: 2 }), cell("idle", 25, { harness: "codex" })],
      }).find((f) => f.rule === "dead-skill");
    expect(found(copy)!.fixes.map((fix) => fix.action)).toEqual(["set"]);
    // Turned off since: it is listed no more, so there is no finding left.
    expect(
      found({ ...copy, modelInvocable: false, chars: { listed: 0, body: 900 } }),
    ).toBeUndefined();
  });

  it.each([
    [
      "skills",
      { managedBy: "skills", pack: "acme/skills" },
      {
        action: "remove",
        path: "~/.claude/skills/idle",
        run: "npx skills remove idle --global --agent claude-code --yes",
      },
    ],
    // A local Report knows one machine, and `fleetrc remove` reaches every machine.
    [
      "fleetrc",
      { managedBy: "fleetrc" },
      {
        action: "hide-from-model",
        path: "~/.claude/settings.json",
        set: { key: "skillOverrides.idle", value: "user-invocable-only" },
      },
    ],
    // A plugin update replaces the file a hide would edit, so nothing lasts.
    [
      "plugin",
      {
        managedBy: "plugin",
        scope: "plugin",
        pack: "kit",
        path: "~/.claude/plugins/cache/m/kit/1.0.0/skills/idle",
      },
      undefined,
    ],
    [
      "hand, with a space",
      { path: "~/.claude/skills/my idle" },
      {
        action: "remove",
        path: "~/.claude/skills/my idle",
        run: "rm -r ~/'.claude/skills/my idle'",
      },
    ],
  ] as const)("a dead skill managed by %s", (_, extra, fix) => {
    const [finding] = dead([skill("idle", extra as Partial<Item>)]);
    expect(finding!.fixes).toEqual(fix ? [{ machine: "laptop", ...fix }] : []);
  });

  it("hides a hand-made skill whose folder holds another skill, which `rm -r` would delete too", () => {
    const [finding] = dead(
      [
        skill("idle", {
          harnesses: ["codex"],
          path: "~/.agents/skills/idle",
          reaches: ["~/.agents/skills/idle/child"],
        }),
        skill("child", { harnesses: ["codex"], path: "~/.agents/skills/idle/child" }),
      ],
      {
        coverage: [coverage("laptop", "codex")],
        sessions: [...sessions(30, {}, "codex")],
        cells: [cell("idle", 25, { harness: "codex" })],
      },
    );
    expect(finding!.fixes).toEqual([
      {
        machine: "laptop",
        action: "hide-from-model",
        path: "~/.agents/skills/idle/agents/openai.yaml",
        set: { key: "policy.allow_implicit_invocation", value: false },
      },
    ]);
  });

  it("gives a plugin's skill no fix in either harness, and keeps the finding", () => {
    const plugin = (harness: string, path: string) =>
      skill("manual", {
        harnesses: [harness],
        managedBy: "plugin",
        scope: "plugin",
        pack: "kit",
        path,
      });
    const findings = report([
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        items: [
          plugin("claude-code", "~/.claude/plugins/cache/m/kit/1.0.0/skills/manual"),
          plugin("codex", "~/.codex/plugins/cache/m/kit/1.0.0/skills/manual"),
        ],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [
          cell("manual", 30, { byUser: 3 }),
          cell("manual", 30, { byUser: 3, harness: "codex" }),
        ],
      }),
    ]).findings;
    expect(findings.map((f) => [f.rule, f.where.map((w) => w.harness), f.fixes])).toEqual([
      ["manual-only", ["claude-code", "codex"], []],
    ]);
    // Removing it from one harness while the other still uses it would hide it, which does not last.
    const dead = report([
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        items: [
          skill("idle", {
            harnesses: ["claude-code", "codex"],
            managedBy: "plugin",
            scope: "plugin",
            pack: "kit",
            path: "~/.claude/plugins/cache/m/kit/1.0.0/skills/idle",
          }),
        ],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [cell("idle", 25), cell("idle", 25, { harness: "codex", byModel: 2 })],
      }),
    ]).findings;
    expect(dead.map((f) => [f.rule, f.fixes])).toEqual([["dead-skill", []]]);
  });

  it.each(["skills", "fleetrc"] as const)(
    "gives a Codex skill %s manages no hide fix, since the file would not last; Claude Code's goes in settings",
    (managedBy) => {
      const installed = (harness: string, path: string) =>
        skill("manual", { harnesses: [harness], managedBy, pack: "acme", path });
      const findings = report([
        scan("laptop", {
          coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
          items: [
            installed("claude-code", "~/.claude/skills/manual"),
            installed("codex", "~/.agents/skills/manual"),
          ],
          sessions: [...sessions(30), ...sessions(30, {}, "codex")],
          cells: [
            cell("manual", 30, { byUser: 3 }),
            cell("manual", 30, { byUser: 3, harness: "codex" }),
          ],
        }),
      ]).findings;
      expect(findings.map((f) => [f.rule, f.fixes])).toEqual([
        [
          "manual-only",
          [
            {
              machine: "laptop",
              action: "hide-from-model",
              path: "~/.claude/settings.json",
              set: { key: "skillOverrides.manual", value: "user-invocable-only" },
            },
          ],
        ],
      ]);
    },
  );

  it("runs one command once on a machine: fleetrc removes the skill from every agent", () => {
    const linked = (harness: string, path: string) =>
      skill("idle", { harnesses: [harness], managedBy: "fleetrc", pack: "mine", path });
    const findings = report([
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        items: [
          linked("claude-code", "~/.claude/skills/idle"),
          linked("codex", "~/.agents/skills/idle"),
        ],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        cells: [cell("idle", 25), cell("idle", 25, { harness: "codex" })],
      }),
      scan("server"),
    ]).findings;
    expect(findings.map((f) => [f.rule, f.fixes])).toEqual([
      [
        "dead-skill",
        [
          {
            machine: "laptop",
            action: "remove",
            path: "~/.claude/skills/idle",
            run: "fleetrc remove idle",
          },
        ],
      ],
    ]);
  });

  it("gives no fleetrc command for a skill named like a source on any machine, which fleetrc would remove whole", () => {
    const built = report([
      scan("laptop", {
        items: [skill("idle", { managedBy: "fleetrc", pack: "mine" })],
        cells: [cell("idle", 25)],
      }),
      // The source is linked only on the server.
      scan("server", {
        items: [
          skill("other", { managedBy: "fleetrc", pack: "Idle", path: "~/.claude/skills/other" }),
        ],
      }),
    ]);
    expect(built.findings).toMatchObject([{ id: "dead-skill:skill:idle", fixes: [] }]);
  });

  it("rechecks fleetrc source names when rebuilding from a reused scan", () => {
    const laptop = scan("laptop", {
      items: [skill("idle", { managedBy: "fleetrc", pack: "mine" })],
      cells: [cell("idle", 25)],
    });
    const commands = () =>
      report([laptop, scan("server")]).findings.flatMap((f) => f.fixes.map((fix) => fix.run));
    expect(commands()).toContain("fleetrc remove idle");
    laptop.items.push(skill("other", { managedBy: "fleetrc", pack: "idle" }));
    expect(commands()).not.toContain("fleetrc remove idle");
  });

  it("gives `fleetrc remove` only in a fleet Report that read every machine and found no use", () => {
    const linked = skill("idle", { managedBy: "fleetrc", pack: "mine" });
    const laptop = scan("laptop", { items: [linked], cells: [cell("idle", 25)] });
    const fixesOf = (scans: Scan[], machines: BuildReportInput["machines"] = []) =>
      buildReport({ scans, machines, config: resolveConfig(), now: NOW, tool: "t" }).findings.find(
        (f) => f.rule === "dead-skill",
      )!.fixes;
    const hidden = [
      {
        machine: "laptop",
        action: "hide-from-model",
        path: "~/.claude/settings.json",
        set: { key: "skillOverrides.idle", value: "user-invocable-only" },
      },
    ];
    expect(fixesOf([laptop, scan("server")]).map((fix) => fix.run)).toEqual([
      "fleetrc remove idle",
    ]);
    // A machine could not be read, so its use is unknown.
    expect(fixesOf([laptop], [{ name: "mini", reachable: false, error: "timed out" }])).toEqual(
      hidden,
    );
    // A machine listed as reachable with no Scan: its use is unknown too.
    expect(fixesOf([laptop, scan("server")], [{ name: "mini", reachable: true }])).toEqual(hidden);
    // The server's copy is loaded by Codex too, which cannot tell use there.
    const blind = scan("server", {
      coverage: [
        coverage("server", "claude-code"),
        coverage("server", "codex", { signals: { ...EXACT, modelUse: "none" } }),
      ],
      items: [{ ...linked, harnesses: ["claude-code", "codex"] }],
    });
    expect(fixesOf([laptop, blind])).toEqual([...hidden, { ...hidden[0]!, machine: "server" }]);
    // The server reads the same linked folder under another name, and uses it.
    const renamed = scan("server", {
      items: [{ ...linked, id: "skill:idle-report", ref: { kind: "skill", name: "idle-report" } }],
      cells: [cell("idle-report", 25, { byModel: 3 })],
    });
    expect(fixesOf([laptop, renamed])).toEqual(hidden);
    // Codex on the server uses `~/.agents/skills/child`, a link through the linked folder to a
    // skill inside its source, which the unlink would take too.
    const nested = scan("server", {
      coverage: [coverage("server", "claude-code"), coverage("server", "codex")],
      items: [
        { ...linked, reaches: ["~/.agents/skills/child"] },
        skill("child", { harnesses: ["codex"], path: "~/.agents/skills/child" }),
      ],
      sessions: [...sessions(30), ...sessions(30, {}, "codex")],
      cells: [cell("child", 25, { harness: "codex", byModel: 3 })],
    });
    expect(fixesOf([laptop, nested])).toEqual([...hidden, { ...hidden[0]!, machine: "server" }]);
    // Codex on the server used it, which the sheet of the harnesses read does not show.
    const server = scan("server", {
      coverage: [coverage("server", "codex")],
      sessions: [...sessions(30, {}, "codex")],
      cells: [cell("idle", 5, { harness: "codex", byUser: 1 })],
    });
    expect(
      buildReport({
        scans: [laptop, server],
        config: resolveConfig({ harnesses: ["claude-code"] }),
        now: NOW,
        tool: "t",
      }).findings.find((f) => f.rule === "dead-skill")!.fixes,
    ).toEqual(hidden);
  });

  it("hides a skill another harness used, though the Scan lists no copy for that harness", () => {
    // Codex's use is read from the files it opened, so it can use a skill it does not load.
    const laptop = scan("laptop", {
      coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
      items: [skill("idle")],
      sessions: [...sessions(30), ...sessions(30, {}, "codex")],
      cells: [cell("idle", 25), cell("idle", 5, { harness: "codex", byModel: 1 })],
    });
    expect(
      report([laptop], { harnesses: ["claude-code"] }).findings.map((f) => [f.rule, f.fixes]),
    ).toEqual([
      [
        "dead-skill",
        [
          {
            machine: "laptop",
            action: "hide-from-model",
            path: "~/.claude/skills/idle/SKILL.md",
            set: { key: "disable-model-invocation", value: true },
          },
        ],
      ],
    ]);
  });

  it("a harness without a fix table gets nothing for a skill fleetrc links on another machine", () => {
    const linked = (harness: string, path: string) =>
      skill("idle", { harnesses: [harness], managedBy: "fleetrc", pack: "source", path });
    const laptop = scan("laptop", {
      coverage: [coverage("laptop", "cursor")],
      items: [linked("cursor", "~/.cursor/skills/idle")],
      sessions: [...sessions(30, {}, "cursor")],
      cells: [cell("idle", 25, { harness: "cursor" })],
    });
    // Pi loads the same name there and cannot tell use.
    const none = Object.fromEntries(Object.keys(EXACT).map((signal) => [signal, "none"]));
    const server = scan("server", {
      coverage: [coverage("server", "pi", { sessions: 0, signals: none as typeof EXACT })],
      items: [linked("pi", "~/.agents/skills/idle")],
      sessions: [],
    });
    expect(
      report([laptop, server], { harnesses: ["cursor"] }).findings.map((f) => [f.rule, f.fixes]),
    ).toEqual([["dead-skill", []]]);
  });

  it("a harness without a fix table gets the path and no command, and nothing to hide", () => {
    const item = skill("idle", { harnesses: ["cursor"], path: "~/.cursor/skills/idle" });
    const cursor = (cells: Cell[]) =>
      report([
        scan("laptop", {
          coverage: [coverage("laptop", "cursor")],
          items: [item],
          sessions: [...sessions(30, {}, "cursor")],
          cells,
        }),
      ]).findings;
    expect(cursor([cell("idle", 25, { harness: "cursor" })]).map((f) => [f.rule, f.fixes])).toEqual(
      [["dead-skill", [{ machine: "laptop", action: "remove", path: "~/.cursor/skills/idle" }]]],
    );
    expect(
      cursor([cell("idle", 25, { harness: "cursor", byUser: 5 })]).map((f) => [f.rule, f.fixes]),
    ).toEqual([["manual-only", []]]);
  });
});

describe("buildReport", () => {
  const sessionsIn = (day: string, harness: string, via: string, project: string, n: number) => ({
    day,
    harness,
    via,
    project,
    thread: "main" as const,
    sessions: n,
    compacted: 1,
    compactions: n,
    manualCompactions: 0,
  });
  const tokensIn = (day: string, harness: string, via: string, project: string, n: number) => ({
    day,
    harness,
    via,
    project,
    thread: "main" as const,
    model: "model-a",
    requests: n,
    input: n,
    output: 10 * n,
    reasoning: 0,
    cacheRead: 100 * n,
    cacheWrite: 30 * n,
    cacheWrite5m: 30 * n,
    cacheWrite1h: 0,
    cacheRewrite: n,
  });

  it("sums usage over machines, on every day, in the harnesses and the entrypoints kept", () => {
    const usageOf = (n: number): Scan["usage"] => ({
      sessions: [
        sessionsIn("2026-11-20", "claude-code", "cli", "acme/web", n),
        sessionsIn("2026-11-20", "claude-code", "sdk-ts", "acme/web", n),
        sessionsIn("2026-11-20", "codex", "cli", "acme/web", n),
        sessionsIn("2026-09-01", "claude-code", "cli", "acme/web", n),
      ],
      tokens: [
        tokensIn("2026-11-20", "claude-code", "cli", "acme/web", n),
        tokensIn("2026-11-21", "claude-code", "cli", "~/notes", n),
        tokensIn("2026-11-20", "codex", "cli", "acme/web", n),
      ],
    });
    const scans = [
      scan("laptop", { usage: usageOf(2) }),
      scan("server", { usage: usageOf(3) }),
      scan("desk"),
    ];
    const both = report(scans);
    // A day before the window is usage history too.
    expect(both.usage!.sessions).toEqual(
      [
        sessionsIn("2026-09-01", "claude-code", "cli", "acme/web", 5),
        sessionsIn("2026-11-20", "claude-code", "cli", "acme/web", 5),
        sessionsIn("2026-11-20", "claude-code", "sdk-ts", "acme/web", 5),
        sessionsIn("2026-11-20", "codex", "cli", "acme/web", 5),
      ].map((cell) => ({ ...cell, compacted: 2 })),
    );
    expect(both.usage!.tokens).toEqual([
      tokensIn("2026-11-20", "claude-code", "cli", "acme/web", 5),
      tokensIn("2026-11-20", "codex", "cli", "acme/web", 5),
      tokensIn("2026-11-21", "claude-code", "cli", "~/notes", 5),
    ]);

    const filtered = report(scans, { harnesses: ["claude-code"], via: { exclude: ["sdk-ts"] } });
    expect(filtered.usage!.sessions).toEqual(
      [
        sessionsIn("2026-09-01", "claude-code", "cli", "acme/web", 5),
        sessionsIn("2026-11-20", "claude-code", "cli", "acme/web", 5),
      ].map((cell) => ({ ...cell, compacted: 2 })),
    );
    expect(filtered.usage!.tokens.map((cell) => [cell.harness, cell.project])).toEqual([
      ["claude-code", "acme/web"],
      ["claude-code", "~/notes"],
    ]);

    expect(report(scans, { harnesses: ["opencode"] })).not.toHaveProperty("usage");
    expect(report([scan("laptop")])).not.toHaveProperty("usage");
  });

  it("sums turns, hours, tools and limits, keeping the cells without an entrypoint under a via filter", () => {
    const turn = (day: string, harness: string, via: string, n: number) => ({
      day,
      harness,
      via,
      project: "acme/web",
      thread: "main" as const,
      turns: n,
      interrupted: 0,
      timed: n,
      durationMs: 1000 * n,
      toolCalls: 3 * n,
      withSubagents: 1,
    });
    const usageOf = (n: number, at: number): Scan["usage"] => ({
      sessions: [],
      tokens: [],
      turns: [
        turn("2026-11-20", "claude-code", "cli", n),
        turn("2026-11-20", "claude-code", "sdk-ts", n),
        turn("2026-11-20", "codex", "cli", n),
        turn("2026-09-01", "claude-code", "cli", n),
      ],
      hours: [
        {
          day: "2026-11-20",
          harness: "claude-code",
          hour: 9,
          thread: "main",
          requests: n,
          turns: 1,
        },
        { day: "2026-11-20", harness: "codex", hour: 9, thread: "main", requests: n, turns: 0 },
      ],
      tools: [
        { day: "2026-11-20", harness: "claude-code", thread: "main", tool: "Bash", calls: n },
        { day: "2026-09-01", harness: "claude-code", thread: "main", tool: "Bash", calls: n },
      ],
      limits: [
        {
          day: "2026-11-20",
          harness: "codex",
          windowMinutes: 300,
          usedPercent: 10 * n,
          at,
          resetsAt: at + 1000,
          peakUsedPercent: 10 * n,
          reached: 1,
        },
      ],
    });
    const scans = [
      scan("laptop", { usage: usageOf(2, 2000) }),
      scan("server", { usage: usageOf(3, 1000) }),
    ];
    const history = report(scans).usage!;
    expect(history.turns?.[0]?.day).toBe("2026-09-01");
    expect(history.tools?.[0]?.day).toBe("2026-09-01");
    const both = report(scans, {}, 7).usage!;
    expect(both.sessions).toEqual([]);
    expect(both.turns).toEqual(
      [
        turn("2026-11-20", "claude-code", "cli", 5),
        turn("2026-11-20", "claude-code", "sdk-ts", 5),
        turn("2026-11-20", "codex", "cli", 5),
      ].map((cell) => ({ ...cell, withSubagents: 2 })),
    );
    expect(both.hours).toEqual([
      { day: "2026-11-20", harness: "claude-code", hour: 9, thread: "main", requests: 5, turns: 2 },
      { day: "2026-11-20", harness: "codex", hour: 9, thread: "main", requests: 5, turns: 0 },
    ]);
    expect(both.tools).toEqual([
      { day: "2026-11-20", harness: "claude-code", thread: "main", tool: "Bash", calls: 5 },
    ]);
    // The laptop read the limit later, at 20%; the server's 30% is the peak.
    expect(both.limits).toEqual([
      {
        day: "2026-11-20",
        harness: "codex",
        windowMinutes: 300,
        usedPercent: 20,
        at: 2000,
        resetsAt: 3000,
        peakUsedPercent: 30,
        reached: 2,
      },
    ]);

    const filtered = report(
      scans,
      { harnesses: ["claude-code"], via: { include: ["cli"] } },
      7,
    ).usage!;
    expect(filtered.turns!.map((cell) => [cell.harness, cell.via])).toEqual([
      ["claude-code", "cli"],
    ]);
    expect(filtered.hours!.map((cell) => cell.harness)).toEqual(["claude-code"]);
    expect(filtered.tools!.map((cell) => cell.calls)).toEqual([5]);
    expect(filtered).not.toHaveProperty("limits");
    expect(report(scans, { harnesses: ["opencode"] })).not.toHaveProperty("usage");
  });

  it("sums skill invocations by project, filtered by harness, entrypoint and usage window", () => {
    const skill = (day: string, harness: string, via: string, project: string, calls: number) => ({
      day,
      harness,
      via,
      project,
      thread: "main" as const,
      item: "skill:review",
      calls,
    });
    const usageOf = (n: number): Scan["usage"] => ({
      sessions: [],
      tokens: [],
      skills: [
        skill("2026-11-20", "claude-code", "cli", "acme/web", n),
        skill("2026-11-20", "claude-code", "cli", "acme/api", 1),
        skill("2026-11-20", "claude-code", "sdk-ts", "acme/web", n),
        skill("2026-11-20", "codex", "cli", "acme/web", n),
        skill("2026-09-01", "claude-code", "cli", "acme/web", n),
      ],
    });
    const scans = [scan("laptop", { usage: usageOf(2) }), scan("server", { usage: usageOf(3) })];
    expect(report(scans).usage!.skills?.[0]?.day).toBe("2026-09-01");
    expect(report(scans, {}, 7).usage!.skills).toEqual([
      skill("2026-11-20", "claude-code", "cli", "acme/api", 2),
      skill("2026-11-20", "claude-code", "cli", "acme/web", 5),
      skill("2026-11-20", "claude-code", "sdk-ts", "acme/web", 5),
      skill("2026-11-20", "codex", "cli", "acme/web", 5),
    ]);
    const filtered = report(
      scans,
      { harnesses: ["claude-code"], via: { include: ["cli"] } },
      7,
    ).usage!;
    expect(filtered.skills!.map((cell) => [cell.project, cell.calls])).toEqual([
      ["acme/api", 2],
      ["acme/web", 5],
    ]);
    expect(report(scans, { harnesses: ["opencode"] })).not.toHaveProperty("usage");
    expect(shareableReport(report(scans))).not.toHaveProperty("usage");
  });

  it("throws on two Scans of the same machine", () => {
    expect(() => report([scan("laptop"), scan("laptop")])).toThrow(/laptop/u);
    expect(() =>
      buildReport({
        scans: [scan("laptop")],
        machines: [{ name: "laptop", reachable: false }],
        config: resolveConfig(),
        now: NOW,
        tool: "t",
      }),
    ).toThrow(/laptop/u);
  });

  it("aggregates two machines by item id, and reports each machine and its coverage", () => {
    const built = report([
      scan("laptop", {
        items: [skill("tool")],
        sessions: [...sessions(10, { fixedTokens: 10000, measured: 5 })],
        cells: [cell("tool", 10, { byModel: 2, day: "2026-11-18" })],
      }),
      scan("server", {
        window: ["2026-11-01", "2026-11-23"],
        coverage: [coverage("server", "claude-code", { lastDay: "2026-11-23" })],
        items: [skill("tool", { chars: { listed: 140, body: 900 } })],
        sessions: [...sessions(30, { fixedTokens: 30000, measured: 5 })],
        cells: [
          cell("tool", 20, { bare: 3, byUser: 1, day: "2026-11-22" }),
          cell("gone", 4, { chars: 200 }),
        ],
      }),
    ]);
    expect(built).toMatchObject({
      mode: "fleet",
      window: [FIRST, LAST],
      machines: [
        { name: "laptop", reachable: true, scannedAt: NOW.toISOString() },
        { name: "server", reachable: true, scannedAt: NOW.toISOString() },
      ],
    });
    expect(built.coverage.map((c) => c.machine)).toEqual(["laptop", "server"]);
    const [sheet] = built.sheet;
    expect(sheet).toMatchObject({
      harness: "claude-code",
      sessions: 40,
      fixedTokens: { value: 4000, basis: "measured" },
    });
    expect(sheet!.lines).toEqual([
      {
        item: "skill:tool",
        ref: { kind: "skill", name: "tool" },
        scope: "user",
        managedBy: "hand",
        machines: ["laptop", "server"],
        listings: [
          { machine: "laptop", scope: "user", path: "~/.claude/skills/tool", listed: 120 },
          { machine: "server", scope: "user", path: "~/.claude/skills/tool", listed: 140 },
        ],
        path: "~/.claude/skills/tool",
        chars: { listed: 120, body: 900 },
        tokens: { value: 30, basis: "estimated" },
        exposure: { sessions: 30, share: 0.75, bare: 3 },
        use: { byModel: 2, byUser: 1, lastUsed: "2026-11-22" },
      },
      {
        item: "skill:gone",
        ref: { kind: "skill", name: "gone" },
        machines: ["server"],
        chars: { listed: 50, body: 0 },
        tokens: { value: 13, basis: "estimated" },
        exposure: { sessions: 4, share: 0.1, bare: 0 },
        use: { byModel: 0, byUser: 0 },
      },
    ]);
  });

  it("measures a line whose install lists nothing by what its sessions held", () => {
    // An MCP server's Item cannot know its listing's size; the transcripts saw 200 characters.
    const server: Item = {
      ...skill("x"),
      id: "mcp:docs",
      ref: { kind: "mcp", name: "docs" },
      chars: { listed: 0, body: 0 },
    };
    const [sheet] = report([
      scan("laptop", {
        items: [server],
        cells: [{ ...cell("x", 30, { chars: 6000 }), item: "mcp:docs" }],
      }),
    ]).sheet;
    expect(sheet!.lines[0]).toMatchObject({
      item: "mcp:docs",
      chars: { listed: 200, body: 0 },
      tokens: { value: 50, basis: "estimated" },
    });
  });

  it("is local for one machine, and lists machines that could not be read", () => {
    expect(report([scan("laptop")]).mode).toBe("local");
    const built = buildReport({
      scans: [scan("laptop")],
      machines: [{ name: "mini", reachable: false, error: "timed out" }],
      config: resolveConfig(),
      now: NOW,
      tool: "t",
    });
    expect(built.mode).toBe("fleet");
    expect(built.machines.map((m) => m.name)).toEqual(["laptop", "mini"]);
  });

  it("filters cells and sessions by via", () => {
    const scans = [
      scan("laptop", {
        items: [skill("tool")],
        sessions: [...sessions(10), ...sessions(30, { via: "app" })],
        cells: [cell("tool", 10, { byModel: 1 }), cell("tool", 30, { via: "app", byModel: 4 })],
      }),
    ];
    const line = (config: Config) => {
      const [sheet] = report(scans, config).sheet;
      return [sheet!.sessions, sheet!.lines[0]!.exposure.sessions, sheet!.lines[0]!.use.byModel];
    };
    expect(line({})).toEqual([40, 40, 5]);
    expect(line({ via: { include: ["cli"] } })).toEqual([10, 10, 1]);
    expect(line({ via: { exclude: ["cli"] } })).toEqual([30, 30, 4]);
  });

  it("keeps only the last `window` days of a Scan that covers more, and counts days after every filter", () => {
    const long = scan("laptop", {
      window: ["2026-09-26", LAST],
      items: [skill("tool")],
      sessions: [
        ...sessions(10, { day: "2026-10-01" }),
        ...sessions(20, { day: "2026-11-20" }),
        ...sessions(5, { day: FIRST, via: "app" }),
      ],
      cells: [
        cell("tool", 10, { day: "2026-10-01", byModel: 4 }),
        cell("tool", 20, { day: "2026-11-20", byModel: 1 }),
      ],
    });
    const built = report([long], { window: 30 });
    expect(built.window).toEqual([FIRST, LAST]);
    const [sheet] = built.sheet;
    expect([sheet!.sessions, sheet!.lines[0]!.exposure.sessions, sheet!.lines[0]!.use]).toEqual([
      25,
      20,
      { byModel: 1, byUser: 0, lastUsed: "2026-11-20" },
    ]);
    // Without the app's sessions, the history left is one day.
    const idle = { ...long, cells: [cell("tool", 20, { day: "2026-11-20" })] };
    expect(findingsOf([idle], "dead-skill").items).toEqual(["skill:tool"]);
    expect(findingsOf([idle], "dead-skill", { via: { include: ["cli"] } }).skipped).toEqual([
      { rule: "dead-skill", harness: "claude-code", reason: "not-enough-data" },
    ]);
  });

  it("counts coverage from the sessions the report kept, for the harnesses it is about", () => {
    const both = scan("laptop", {
      coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
      sessions: [
        ...sessions(10, { day: "2026-10-01" }),
        ...sessions(20, { day: "2026-11-20" }),
        ...sessions(5, { day: "2026-11-22", via: "app" }),
        ...sessions(5, {}, "codex"),
      ],
    });
    const rows = (config: Config) =>
      report([both], config).coverage.map(({ harness, sessions, firstDay, lastDay }) => ({
        harness,
        sessions,
        firstDay,
        lastDay,
      }));
    expect(rows({ window: 30, via: { include: ["cli"] }, harnesses: ["claude-code"] })).toEqual([
      { harness: "claude-code", sessions: 20, firstDay: "2026-11-20", lastDay: "2026-11-20" },
    ]);
    // A harness with no session kept has no first or last day.
    expect(rows({ window: 1 })).toEqual([
      { harness: "claude-code", sessions: 0, firstDay: undefined, lastDay: undefined },
      { harness: "codex", sessions: 0, firstDay: undefined, lastDay: undefined },
    ]);
    expect(report([both], { window: 1 }).coverage[0]).not.toHaveProperty("firstDay");
  });

  it("an ignored item keeps its line and gets no finding", () => {
    const built = report([scan("laptop", { items: [skill("idle")], cells: [cell("idle", 25)] })], {
      ignore: ["skill:idle"],
    });
    expect(built.findings).toEqual([]);
    expect(built.sheet[0]!.lines.map((line) => line.item)).toEqual(["skill:idle"]);
  });

  it("keeps only the configured harnesses' sheets", () => {
    const both = scan("laptop", {
      coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
      sessions: [...sessions(30), ...sessions(5, {}, "codex")],
    });
    expect(report([both]).sheet.map((s) => s.harness)).toEqual(["claude-code", "codex"]);
    expect(report([both], { harnesses: ["codex"] }).sheet.map((s) => s.harness)).toEqual(["codex"]);
  });

  it("gives no sheet to a harness that is not installed and has nothing", () => {
    const built = report([
      scan("laptop", {
        coverage: [
          coverage("laptop", "claude-code"),
          coverage("laptop", "codex", { installed: false, sessions: 0 }),
        ],
      }),
    ]);
    expect(built.sheet.map((s) => s.harness)).toEqual(["claude-code"]);
    expect(built.coverage).toHaveLength(2);
  });
});

describe("what a session starts with", () => {
  const cellOn = (day: string, fixedTokens: number, measured: number): SessionCell => ({
    day,
    harness: "claude-code",
    via: "cli",
    sessions: measured,
    fixedTokens,
    measured,
  });

  it("averages fixedTokens over the last 7 days, and over the window when none in them reported", () => {
    const recent = report([
      scan("laptop", {
        sessions: [
          cellOn(FIRST, 50_000, 5),
          cellOn("2026-11-17", 40_000, 2),
          cellOn("2026-11-18", 30_000, 3),
        ],
      }),
    ]);
    expect(recent.sheet[0]!.fixedTokens).toEqual({ value: 10_000, basis: "measured" });

    const old = report([
      scan("laptop", { sessions: [cellOn(FIRST, 50_000, 5), cellOn("2026-11-17", 40_000, 5)] }),
    ]);
    expect(old.sheet[0]!.fixedTokens).toEqual({ value: 9_000, basis: "measured" });
  });

  it("takes the newest days until 20 sessions measured, so a trimmed setup is not averaged with the old one", () => {
    const built = report([
      scan("laptop", {
        sessions: [
          cellOn("2026-11-17", 60_000 * 10, 10),
          cellOn("2026-11-18", 40_000 * 20, 20),
          cellOn("2026-11-19", 30_000 * 10, 10),
        ],
      }),
    ]);
    // The 19th's 10 sessions and the 18th's 20 are enough; the 17th's heavier 10 are left out.
    expect(built.sheet[0]!.fixedTokens).toEqual({ value: 36_667, basis: "measured" });
  });

  it("gives each sheet the largest context window any machine reports", () => {
    const built = report([
      scan("laptop", { coverage: [coverage("laptop", "claude-code", { contextWindow: 200_000 })] }),
      scan("server", {
        coverage: [coverage("server", "claude-code", { contextWindow: 1_000_000 })],
      }),
      scan("mini", { coverage: [coverage("mini", "claude-code")] }),
    ]);
    expect(built.sheet[0]!.contextWindow).toBe(1_000_000);
    expect(report([scan("laptop")]).sheet[0]!.contextWindow).toBeUndefined();
  });

  it("splits it into the setup, the lines with a scope, and the harness's own", () => {
    const built = report([
      scan("laptop", {
        items: [
          skill("a", { chars: { listed: 400, body: 0 } }),
          skill("b", { chars: { listed: 800, body: 0 } }),
        ],
        sessions: [cellOn("2026-11-20", 10_000, 1)],
        cells: [cell("a", 1, { chars: 400 }), cell("b", 1, { chars: 800 })],
      }),
    ]);
    const sheet = built.sheet[0]!;
    const setup = sheet.lines.reduce((sum, line) => sum + line.tokens.value, 0);
    expect(setup).toBeGreaterThan(0);
    expect(setupTokens(sheet)).toBe(setup);
    expect(harnessTokens(sheet)).toBe(10_000 - setup);
    expect(harnessTokens({ ...sheet, fixedTokens: { value: 1, basis: "measured" } })).toBe(0);
    const { fixedTokens: _fixed, ...unmeasured } = sheet;
    expect(harnessTokens(unmeasured)).toBeUndefined();
    expect(renderText(built)).toContain(
      `your setup ~${setup.toLocaleString("en-US")}, the harness's own`,
    );
  });

  it("puts a skill's or subagent's description on its line", () => {
    const built = report([
      scan("laptop", {
        items: [skill("a", { description: "Use when deploying." })],
        cells: [cell("a", 30)],
      }),
    ]);
    expect(built.sheet[0]!.lines[0]!.description).toBe("Use when deploying.");
  });

  it("offers older chats alongside findings from disk", () => {
    const built = report([
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code", { sessions: 0 })],
        sessions: [],
        items: [memoryIndex("~-app", 45, 5000)],
      }),
    ]);
    expect(built.findings.some((finding) => finding.rule === "heavy-memory")).toBe(true);
    expect(renderText(built)).toContain("Run `npx loadsheet --full --days 365` for older chats");
  });

  it("says when no session was found, instead of no findings", () => {
    const empty = report([
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code", { sessions: 0 })],
        sessions: [],
      }),
    ]);
    const text = renderText(empty);
    expect(text).toContain("No Claude Code or Codex sessions were found on this machine");
    for (const render of [renderSummary, renderText])
      expect(render(empty, { customConfig: true })).toContain(
        "Run the same command with `--days 365`",
      );
    expect(text).toContain("Run `npx loadsheet --full --days 365` for older chats");
    expect(renderText({ ...empty, mode: "fleet" }, { fleetFlag: "--fleet=laptop" })).toContain(
      "Run `npx loadsheet --full --days 365 --fleet=laptop` for older chats",
    );
    expect(text).not.toContain("No findings");
  });
});

describe("Report threads", () => {
  it("copies the last title when a scan repeats a thread", () => {
    const key = { harness: "claude-code", id: "t0" };
    const last = { ...key, title: "Last" };
    const usage = sumUsage([
      {
        sessions: [],
        tokens: [],
        threads: [{ ...key, day: LAST, via: "cli", project: "acme/app", requests: 1, tokens: 1 }],
        titles: [{ ...key, title: "First" }, last],
      },
    ]);
    expect(usage?.titles).toEqual([last]);
    expect(usage?.titles?.[0]).not.toBe(last);
  });

  it("keeps the heaviest threads and only their titles", () => {
    const threads = Array.from({ length: REPORT_THREADS + 2 }, (_, i) => ({
      day: LAST,
      harness: "claude-code",
      via: "cli",
      project: "acme/app",
      id: `t${i}`,
      requests: 1,
      tokens: i + 1,
    }));
    const titles = [
      { harness: "claude-code", id: "t0", title: "Lightest" },
      { harness: "claude-code", id: `t${REPORT_THREADS + 1}`, title: "Heaviest" },
    ];
    const built = report([
      scan("laptop", {
        usage: {
          sessions: [
            {
              day: LAST,
              harness: "claude-code",
              via: "cli",
              project: "acme/app",
              thread: "main",
              sessions: 1,
              compacted: 0,
              compactions: 0,
              manualCompactions: 0,
            },
          ],
          tokens: [],
          threads,
          titles,
        },
      }),
    ]);
    expect(built.usage?.threads).toHaveLength(REPORT_THREADS);
    expect(built.usage?.threads?.some((cell) => cell.id === "t0" || cell.id === "t1")).toBe(false);
    expect(built.usage?.titles).toEqual([titles[1]]);
    expect(renderUsage(built)).toContain("+ 490 more threads in this report\n");
  });

  it("keeps the title of a light thread on the Activity page, but not its cells", () => {
    const threads = Array.from({ length: REPORT_THREADS + 1 }, (_, i) => ({
      day: LAST,
      harness: "claude-code",
      via: "cli",
      project: "acme/app",
      id: `t${i}`,
      requests: 1,
      tokens: i + 1,
    }));
    const titles = [{ harness: "claude-code", id: "t0", title: "Lightest" }];
    const activity = [
      {
        harness: "claude-code",
        id: "t0",
        via: "cli",
        project: "acme/app",
        model: "claude-opus-5-5",
        runs: [1_800_000_000, 1_800_000_000, 1],
      },
    ];
    const built = report([
      scan("laptop", { usage: { sessions: [], tokens: [], threads, titles, activity } }),
    ]);
    expect(built.usage?.threads).toHaveLength(REPORT_THREADS);
    expect(built.usage?.threads?.some((cell) => cell.id === "t0")).toBe(false);
    expect(built.usage?.titles).toEqual(titles);
  });
});

describe("rules over the usage queries", () => {
  type Line =
    | { skill: { name: string; body: number; loads: number } }
    | { subagent: UsageSubagentCell }
    | { wake: UsageWakeCell }
    | { pullSpend: UsagePullSpendCell };

  /**
   * One machine's Scan from a fixture of 2026-11-16..30, made from a real machine's numbers with the
   * fixtures sanitizer: skills that were loaded 20 times or more, the subagent, pull wake and spend
   * after pull cells. The clean one keeps only what falls under each rule's defaults.
   */
  const fixture = (name: "dirty" | "clean"): Scan => {
    const lines = readFileSync(
      new URL(`fixtures/usage-rules.${name}.jsonl`, import.meta.url),
      "utf8",
    )
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Line);
    const skills = lines.flatMap((line) => ("skill" in line ? [line.skill] : []));
    return scan("laptop", {
      window: ["2026-11-16", "2026-11-30"],
      sessions: sessions(30, { day: "2026-11-20" }),
      items: skills.map(({ name, body }) => skill(name, { chars: { listed: 120, body } })),
      cells: skills.map(({ name, loads }) => cell(name, 30, { byModel: loads })),
      usage: {
        sessions: [],
        tokens: [],
        subagents: lines.flatMap((line) => ("subagent" in line ? [line.subagent] : [])),
        wakes: lines.flatMap((line) => ("wake" in line ? [line.wake] : [])),
        pullSpend: lines.flatMap((line) => ("pullSpend" in line ? [line.pullSpend] : [])),
      },
    });
  };
  const evidenceOf = (scans: Scan[], rule: string, config: Config = {}) =>
    Object.fromEntries(
      findingsOf(scans, rule, config).findings.map((finding) => [finding.id, finding.evidence]),
    );

  it("heavy-skill names each long skill loaded often, longest loaded first, and is quiet on short ones", () => {
    const heavy = evidenceOf([fixture("dirty")], "heavy-skill");
    expect(Object.keys(heavy)).toHaveLength(12);
    expect(Object.values(heavy)[0]).toEqual({
      chars: 6685,
      loads: 824,
      maxChars: 6000,
      minLoads: 20,
    });
    for (const { chars, loads } of Object.values(heavy)) {
      expect(chars).toBeGreaterThan(6000);
      expect(loads).toBeGreaterThanOrEqual(20);
    }
    const { findings, skipped } = findingsOf([fixture("clean")], "heavy-skill");
    expect(findings).toEqual([]);
    expect(skipped).toEqual([]);
  });

  it("heavy-skill fires on the plan's two shapes and holds below either limit", () => {
    const at = (body: number, loads: number, config: Config = {}) =>
      findingsOf(
        [
          scan("laptop", {
            items: [skill("s", { chars: { listed: 120, body } })],
            cells: [cell("s", 30, { byModel: loads })],
          }),
        ],
        "heavy-skill",
        config,
      ).items;
    expect(at(7292, 1000)).toEqual(["skill:s"]);
    expect(at(49160, 100)).toEqual(["skill:s"]);
    expect(at(4425, 1000)).toEqual([]);
    expect(at(6000, 1000)).toEqual([]);
    expect(at(49160, 19)).toEqual([]);
    expect(at(4425, 1000, { rules: { "heavy-skill": { maxChars: 4000 } } })).toEqual(["skill:s"]);
  });

  it("heavy-skill counts only in-window loads of qualifying fleet copies on selected entrypoints", () => {
    const short = scan("laptop", {
      items: [skill("shared", { chars: { listed: 120, body: 1200 } })],
      cells: [cell("shared", 30, { byModel: 25 })],
    });
    const long = scan("server", {
      items: [skill("shared", { chars: { listed: 120, body: 8000 } })],
      cells: [
        cell("shared", 0, { via: "app", byModel: 30 }),
        cell("shared", 0, { day: "2026-01-01", byModel: 35 }),
      ],
    });
    const idle = scan("idle", {
      items: [skill("shared", { chars: { listed: 120, body: 50000 } })],
      cells: [cell("shared", 0, { via: "app", byModel: 30 })],
    });
    const config = { via: { include: ["cli"] } };
    expect(findingsOf([short, long, idle], "heavy-skill", config).findings).toEqual([]);
    long.cells.push(cell("shared", 30, { byModel: 18, byUser: 2 }));
    expect(findingsOf([short, long, idle], "heavy-skill", config).findings).toMatchObject([
      {
        where: [{ machine: "server", harness: "claude-code" }],
        evidence: { chars: 8000, loads: 20 },
      },
    ]);
  });

  it("does not credit a shadowed command or an ambiguous copy with skill loads", () => {
    const active = skill("deploy", {
      path: "~/.claude/skills/deploy",
      chars: { listed: 120, body: 1100 },
    });
    const shadowed = skill("deploy", {
      path: "~/.claude/commands/deploy.md",
      chars: { listed: 120, body: 8250 },
    });
    const copies = (items: Item[]) =>
      findingsOf(
        [
          scan("laptop", {
            items,
            cells: [cell("deploy", 30, { byModel: 20 })],
          }),
        ],
        "heavy-skill",
      ).findings;
    expect(copies([active, shadowed])).toEqual([]);
    expect(copies([active, { ...shadowed, path: "~/.claude/skills/another-deploy" }])).toEqual([]);
    expect(copies([shadowed])).toMatchObject([{ evidence: { chars: 8250, loads: 20 } }]);
    const alias = { ...shadowed, path: "~/.claude/skills/deploy-staging" };
    expect(copies([{ ...active, path: shadowed.path }, alias])).toEqual([]);
    expect(copies([{ ...alias, path: active.path }, shadowed])).toMatchObject([
      { evidence: { chars: 8250, loads: 20 } },
    ]);
  });

  it("ranks fleet skills by their per-install invocation-weighted sizes", () => {
    const sized = (name: string, body: number) => skill(name, { chars: { listed: 120, body } });
    const input = [
      scan("laptop", {
        items: [sized("shared", 50_000), sized("larger-total", 10_000)],
        cells: [cell("shared", 1, { byModel: 1 }), cell("larger-total", 25, { byModel: 100 })],
      }),
      scan("server", {
        items: [sized("shared", 6_001)],
        cells: [cell("shared", 25, { byModel: 100 })],
      }),
    ];
    expect(findingsOf(input, "heavy-skill").findings.map(({ item }) => item)).toEqual([
      "skill:larger-total",
      "skill:shared",
    ]);
    expect(renderText(report(input, only("heavy-skill")))).toContain("101 recorded invocations");
  });

  it("oversized-subagent names each type and model over 100K of mean context, and is quiet under it", () => {
    expect(evidenceOf([fixture("dirty")], "oversized-subagent")).toEqual({
      "oversized-subagent:subagent:general-purpose@claude-opus-5-5": {
        context: 150507,
        requests: 165620,
        contextTokens: 24926986851,
        maxContext: 100000,
        minRequests: 500,
      },
      "oversized-subagent:subagent:general-purpose@claude-haiku-5-5": {
        context: 100725,
        requests: 3283,
        contextTokens: 330679435,
        maxContext: 100000,
        minRequests: 500,
      },
      "oversized-subagent:subagent:agent-1@claude-opus-5-5": {
        context: 118187,
        requests: 1280,
        contextTokens: 151279622,
        maxContext: 100000,
        minRequests: 500,
      },
    });
    expect(findingsOf([fixture("clean")], "oversized-subagent").findings).toEqual([]);
  });

  const subagentCell = {
    day: "2026-11-20",
    harness: "claude-code",
    via: "cli",
    type: "agent-1",
    model: "claude-opus-5-5",
    requests: 500,
    context: 60_000_000,
  } satisfies UsageSubagentCell;

  it.each([
    { label: "a potentially shadowed personal file", models: ["claude-opus-5-5"] },
    { label: "Opus and Sonnet history", models: ["claude-opus-5-5", "claude-sonnet-5"] },
  ])("oversized-subagent is informational with $label", ({ models }) => {
    const input = scan("laptop", {
      items: [
        {
          ...skill("agent-1"),
          id: "subagent:agent-1",
          ref: { kind: "subagent", name: "agent-1" },
          path: "~/.claude/agents/agent-1.md",
        },
      ],
      usage: {
        sessions: [],
        tokens: [],
        subagents: models.map((model) => ({ ...subagentCell, model })),
      },
    });
    const { findings } = findingsOf([input], "oversized-subagent");
    expect(findings).toHaveLength(models.length);
    for (const finding of findings) {
      expect(finding).toMatchObject({ item: "subagent:agent-1", level: "info", fixes: [] });
    }
  });

  it("oversized-subagent respects ignored types", () => {
    const ignored = findingsOf([fixture("dirty")], "oversized-subagent", {
      ignore: ["subagent:general-purpose"],
    });
    expect(ignored.items).toEqual(["subagent:agent-1"]);
  });

  it("preserves distinct type/model pairs and full models containing @", () => {
    const input = scan("laptop", {
      usage: {
        sessions: [],
        tokens: [],
        subagents: [
          { ...subagentCell, type: "helper", model: "opus@20261130" },
          { ...subagentCell, type: "helper@opus", model: "20261130" },
        ],
      },
    });
    const built = report([input], only("oversized-subagent"));
    expect(new Set(built.findings.map(({ id }) => id)).size).toBe(2);
    expect(renderText(built)).toContain("context on opus@20261130");
  });

  it("keeps transcript-only subagent labels out of the serialized share report", () => {
    const input = scan("laptop", {
      usage: {
        sessions: [],
        tokens: [],
        subagents: [{ ...subagentCell, type: "unlisted-canary" }],
      },
    });
    const built = report([input], only("oversized-subagent"));
    expect(built.findings).toMatchObject([{ item: "subagent:unlisted-canary" }]);
    const payload = JSON.stringify(shareableReport(built));
    expect(payload).not.toContain("unlisted-canary");
    expect(parseReport(JSON.parse(payload)).findings).toEqual([]);
  });

  it("pull-waiting fires over 8 pull wakes a thread, with the spend after pull as evidence", () => {
    expect(evidenceOf([fixture("dirty")], "pull-waiting")).toEqual({
      "pull-waiting:claude-code": {
        wakes: 2650,
        threads: 170,
        maxWakes: 8,
        minThreads: 10,
        pulls: 1984,
        joined: 1138,
        tokensAfterPull: 15982853335,
      },
    });
    // The clean fixture keeps the 92 threads woken 8 times or fewer: no spend, so no spend evidence.
    expect(findingsOf([fixture("clean")], "pull-waiting").findings).toEqual([]);
    expect(
      evidenceOf([fixture("clean")], "pull-waiting", {
        rules: { "pull-waiting": { maxWakes: 3 } },
      }),
    ).toEqual({
      "pull-waiting:claude-code": expect.not.objectContaining({ pulls: expect.anything() }),
    });
  });

  it("keeps pull wakes but omits inseparable spend from entrypoint-filtered scans", () => {
    const source = fixture("dirty");
    const day = source.window[1];
    const at = Date.parse(`${day}T12:00:00Z`) / 1000;
    const thread = { harness: "claude-code", via: "t3-code", id: "joined", project: "owner/repo" };
    const mixed = withRuleUsage(
      source,
      [
        {
          harness: thread.harness,
          items: [],
          tally: {
            sessions: [],
            cells: [],
            wakes: [{ ...thread, day, kind: "pull", wakes: 9 }],
            spend: [
              { ...thread, model: "unknown", runs: [at + 1, at + 1, 1, 100, 100, at - 1] },
              {
                ...thread,
                model: "unknown",
                via: "sdk-ts",
                agent: "worker",
                runs: [at + 2, at + 2, 1, 500, 500, -1],
              },
            ],
          },
        },
      ],
      { pulls: [{ ...thread, day, linkedAt: at, model: "unknown", state: "open" }] },
    );
    const evidence = (via?: Config["via"]) =>
      evidenceOf([mixed], "pull-waiting", {
        ...(via ? { via } : {}),
        rules: { "pull-waiting": { minThreads: 1 } },
      })["pull-waiting:claude-code"];
    expect(evidence()).toMatchObject({ wakes: 9, tokensAfterPull: 600 });
    for (const via of [{ include: ["t3-code"] }, { exclude: ["sdk-ts"] }]) {
      expect(evidence(via)).toMatchObject({ wakes: 9 });
      expect(evidence(via)).not.toHaveProperty("tokensAfterPull");
    }
  });

  it("keeps pull wakes but omits spend when the report narrows a scan's window", () => {
    const day = "2026-11-30";
    const midnight = Date.parse(`${day}T00:00:00Z`) / 1000;
    const thread = { harness: "claude-code", via: "t3-code", id: "joined", project: "owner/repo" };
    const input = withRuleUsage(
      scan("laptop", { window: ["2026-11-29", day] }),
      [
        {
          harness: thread.harness,
          items: [],
          tally: {
            sessions: [],
            cells: [],
            wakes: [{ ...thread, day, kind: "pull", wakes: 9 }],
            spend: [
              {
                ...thread,
                model: "unknown",
                runs: [midnight - 1, midnight - 1, 1, 100, 100, midnight - 3],
              },
            ],
          },
        },
      ],
      { pulls: [{ ...thread, day, linkedAt: midnight - 2, model: "unknown", state: "open" }] },
    );
    const evidence = (window: number) =>
      evidenceOf([input], "pull-waiting", {
        window,
        rules: { "pull-waiting": { minThreads: 1 } },
      })["pull-waiting:claude-code"];
    expect(evidence(2)).toMatchObject({ wakes: 9, tokensAfterPull: 100 });
    expect(evidence(1)).toMatchObject({ wakes: 9 });
    expect(evidence(1)).not.toHaveProperty("tokensAfterPull");
  });

  it("only lets narrowed scans suppress spend for their own harness", () => {
    const day = "2026-11-30";
    const yesterday = "2026-11-29";
    const via = "t3-code";
    const spend = { day, via, harness: "claude-code", pulls: 1, joined: 1, tokens: 100 };
    const current = scan("laptop", {
      window: [day, day],
      usage: {
        sessions: [],
        tokens: [],
        wakes: [{ day, via, harness: "claude-code", id: "joined", kind: "pull", wakes: 9 }],
        pullSpend: [spend],
      },
    });
    const evidence = (harness: string) => {
      const older = scan("server", {
        window: [yesterday, yesterday],
        coverage: [coverage("server", harness)],
        sessions: sessions(30, { day: yesterday }, harness),
        usage: { sessions: [], tokens: [], pullSpend: [{ ...spend, day: yesterday, harness }] },
      });
      return evidenceOf([current, older], "pull-waiting", {
        window: 1,
        harnesses: ["claude-code"],
        rules: { "pull-waiting": { minThreads: 1 } },
      })["pull-waiting:claude-code"];
    };
    expect(evidence("codex")).toMatchObject({ wakes: 9, tokensAfterPull: 100 });
    expect(evidence("claude-code")).toMatchObject({ wakes: 9 });
    expect(evidence("claude-code")).not.toHaveProperty("tokensAfterPull");
  });

  it("keeps the rule parts out of the Report's usage", () => {
    const built = report([fixture("dirty")]);
    expect(built.usage).toBeDefined();
    expect(Object.keys(built.usage!)).not.toEqual(expect.arrayContaining(["subagents"]));
    for (const key of ["subagents", "wakes", "pullSpend"])
      expect(built.usage).not.toHaveProperty(key);
  });

  it("evaluates invisible skills, dead packs and all usage rules identically on sorted and unsorted scans", () => {
    const days = ["2026-11-22", "2026-11-23", "2026-11-24"];
    const fullSignals: Record<Signal, Grade> = {
      ...EXACT,
      cacheTtl: "exact",
      turns: "exact",
      hours: "exact",
      tools: "exact",
      limits: "exact",
    };
    const makeScan = (machine: string, reverseUsage: boolean): Scan => {
      const items: Item[] = [];
      const cells: Cell[] = [];
      for (let i = 0; i < 12; i++) {
        const name = `invis-${i}`;
        items.push(skill(name, { chars: { listed: 300, body: 800 } }));
        cells.push(
          cell(name, 30, { bare: 25, chars: 5 * 300 + 25 * `- ${name}\n`.length, byModel: 2 }),
        );
      }
      for (let p = 0; p < 3; p++) {
        for (let s = 0; s < 5; s++) {
          const name = `pack${p}-s${s}`;
          items.push(skill(name, { pack: `pack-${p}`, chars: { listed: 400, body: 900 } }));
          cells.push(cell(name, 30, { chars: 30 * 400 }));
        }
      }
      items.push({
        id: "mcp:quiet",
        ref: { kind: "mcp", name: "quiet" },
        harnesses: ["claude-code"],
        scope: "user",
        managedBy: "hand",
        path: "~/.claude/settings.json",
        digest: digestOf(`${machine}:mcp:quiet`),
        chars: { listed: 800, body: 0 },
        modelInvocable: true,
        reaches: [],
      });
      cells.push({
        day: LAST,
        harness: "claude-code",
        via: "cli",
        item: "mcp:quiet",
        sessions: 30,
        bare: 0,
        chars: 30 * 800,
        byModel: 0,
        byUser: 0,
      });

      const usageSessions = days.map((day) => ({
        day,
        harness: "claude-code",
        via: "cli",
        project: "acme/app",
        thread: "main" as const,
        sessions: 5,
        compacted: 0,
        compactions: 0,
        manualCompactions: 0,
      }));
      const usageTokens = days.map((day) => ({
        day,
        harness: "claude-code",
        via: "cli",
        project: "acme/app",
        thread: "main" as const,
        model: "claude-opus-5-5",
        requests: 10,
        input: 500_000,
        output: 50_000,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 1_200_000,
        cacheWrite5m: 1_200_000,
        cacheWrite1h: 0,
        cacheRewrite: 200_000,
      }));
      const usageSubagents: UsageSubagentCell[] = days.map((day) => ({
        day,
        harness: "claude-code",
        via: "cli",
        type: "Explore",
        model: "claude-opus-5-5",
        requests: 200,
        context: 30_000_000,
      }));
      const usageWakes: UsageWakeCell[] = Array.from({ length: 12 }, (_, idx) => ({
        day: LAST,
        harness: "claude-code",
        via: "cli",
        id: `thr-${machine}-${idx}`,
        kind: "pull" as const,
        wakes: 10,
      }));
      const usagePullSpend: UsagePullSpendCell[] = [
        { day: LAST, harness: "claude-code", via: "cli", pulls: 3, joined: 2, tokens: 40_000 },
      ];
      const baseEpoch = Math.floor(Date.parse(`${LAST}T00:00:00Z`) / 1000);
      const usageActivity = [
        {
          harness: "claude-code",
          id: `t-${machine}-1`,
          via: "cli",
          project: "acme/app",
          model: "claude-opus-5-5",
          runs: [baseEpoch + 60, baseEpoch + 120, 2],
        },
        {
          harness: "claude-code",
          id: `t-${machine}-2`,
          via: "cli",
          project: "acme/app",
          model: "claude-opus-5-5",
          runs: [baseEpoch + 300, baseEpoch + 360, 1],
        },
      ];
      const usageTitles = [
        { harness: "claude-code", id: `t-${machine}-1`, title: "First" },
        { harness: "claude-code", id: `t-${machine}-2`, title: "Second" },
      ];

      return scan(machine, {
        coverage: [
          coverage(machine, "claude-code", {
            signals: fullSignals,
            settings: {
              settingsPath: "~/.claude/settings.json",
              cacheTtl: "5m",
              caching: "off",
              cachingFrom: "env.DISABLE_PROMPT_CACHING",
            },
          }),
        ],
        items,
        cells,
        usage: {
          sessions: reverseUsage ? [...usageSessions].reverse() : usageSessions,
          tokens: reverseUsage ? [...usageTokens].reverse() : usageTokens,
          tools: [{ day: LAST, harness: "claude-code", thread: "main", tool: "Read", calls: 5 }],
          activity: reverseUsage ? [...usageActivity].reverse() : usageActivity,
          titles: reverseUsage ? [...usageTitles].reverse() : usageTitles,
          subagents: reverseUsage ? [...usageSubagents].reverse() : usageSubagents,
          wakes: reverseUsage ? [...usageWakes].reverse() : usageWakes,
          pullSpend: usagePullSpend,
        },
      });
    };

    const sortedReport = report([makeScan("desk", false), makeScan("laptop", false)]);
    const unsortedReport = report([makeScan("desk", true), makeScan("laptop", true)]);
    expect(sortedReport).toEqual(unsortedReport);

    const rulesFired = new Set(sortedReport.findings.map((finding) => finding.rule));
    expect(rulesFired).toEqual(
      new Set([
        "dead-pack",
        "invisible-skill",
        "idle-mcp",
        "oversized-subagent",
        "pull-waiting",
        "cache-off",
        "cache-ttl",
      ]),
    );
    // Dead-pack findings must suppress individual dead-skill findings for pack skills.
    expect(sortedReport.findings.filter((f) => f.rule === "dead-pack")).toHaveLength(3);
    expect(sortedReport.findings.filter((f) => f.rule === "dead-skill")).toHaveLength(0);
    // All 12 invisible skills share the same per-machine listing budget fix value.
    const invisFindings = sortedReport.findings.filter((f) => f.rule === "invisible-skill");
    expect(invisFindings).toHaveLength(12);
    const expectedFixes = invisFindings[0]!.fixes;
    expect(expectedFixes).toHaveLength(2);
    for (const finding of invisFindings) expect(finding.fixes).toEqual(expectedFixes);
  });

  it("usageOn lazy getters match sumUsage across all 16 Usage fields on sorted and unsorted scans", () => {
    const fullSignals: Record<Signal, Grade> = {
      ...EXACT,
      cacheTtl: "exact",
      turns: "exact",
      hours: "exact",
      tools: "exact",
      limits: "exact",
    };
    const inSec = Date.parse(`${LAST}T10:00:00Z`) / 1000;
    const outSec = Date.parse("2026-10-01T10:00:00Z") / 1000;
    const fullUsage = {
      sessions: [
        {
          day: LAST,
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          thread: "main" as const,
          sessions: 4,
          compacted: 1,
          compactions: 1,
          manualCompactions: 0,
        },
        {
          day: "2026-10-01",
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          thread: "main" as const,
          sessions: 2,
          compacted: 0,
          compactions: 0,
          manualCompactions: 0,
        },
      ],
      tokens: [
        {
          day: LAST,
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          thread: "main" as const,
          model: "claude-opus-4-6",
          requests: 3,
          input: 1000,
          output: 200,
          reasoning: 0,
          cacheRead: 5000,
          cacheWrite: 1000,
          cacheWrite5m: 1000,
          cacheWrite1h: 0,
          cacheRewrite: 200,
        },
        {
          day: LAST,
          harness: "codex",
          via: "cli",
          project: "acme/app",
          thread: "main" as const,
          model: "gpt-5",
          requests: 1,
          input: 500,
          output: 50,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          cacheRewrite: 0,
        },
      ],
      turns: [
        {
          day: LAST,
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          thread: "main" as const,
          turns: 3,
          interrupted: 0,
          timed: 3,
          durationMs: 3000,
          toolCalls: 4,
          withSubagents: 1,
          longer: [3, 1, 0, 0, 0, 0, 0, 0, 0, 0],
        },
        {
          day: "2026-10-01",
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          thread: "main" as const,
          turns: 1,
          interrupted: 0,
          timed: 1,
          durationMs: 1000,
          toolCalls: 1,
          withSubagents: 0,
        },
      ],
      hours: [
        {
          day: LAST,
          hour: 10,
          harness: "claude-code",
          thread: "main" as const,
          requests: 3,
          turns: 2,
        },
        {
          day: LAST,
          hour: 11,
          harness: "claude-code",
          thread: "main" as const,
          requests: 1,
          turns: 1,
        },
      ],
      tools: [
        { day: LAST, harness: "claude-code", thread: "main" as const, tool: "Read", calls: 6 },
      ],
      skills: [
        {
          day: LAST,
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          thread: "main" as const,
          item: "skill:a",
          calls: 2,
        },
      ],
      limits: [
        {
          day: LAST,
          harness: "claude-code",
          windowMinutes: 300,
          usedPercent: 30,
          peakUsedPercent: 30,
          at: inSec,
          reached: 0,
        },
      ],
      pulls: [
        {
          day: LAST,
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          model: "claude-opus-4-6",
          pulls: 1,
          merged: 1,
          closed: 0,
          open: 0,
          stale: 0,
          mergeSeconds: 600,
          mergedIn1h: 1,
          mergedIn1d: 1,
          checked: 1,
          checkedMerged: 1,
          commits: 1,
          commitsAfterOpen: 0,
          oneShot: 1,
        },
      ],
      threads: [
        {
          day: LAST,
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          id: "t1",
          requests: 3,
          tokens: 6000,
        },
        {
          day: "2026-10-01",
          harness: "claude-code",
          via: "cli",
          project: "acme/app",
          id: "t-old",
          requests: 1,
          tokens: 100,
        },
      ],
      titles: [
        { harness: "claude-code", id: "t-old", title: "Old" },
        { harness: "claude-code", id: "t1", title: "In window" },
        { harness: "codex", id: "t1", title: "Other harness" },
      ],
      activity: [
        {
          harness: "claude-code",
          id: "t1",
          via: "cli",
          agent: "ag1",
          project: "acme/app",
          model: "claude-opus-4-6",
          runs: [outSec, outSec + 30, 1, inSec, inSec + 60, 2],
        },
      ],
      agents: [
        { harness: "claude-code", id: "t1", agent: "ag1", type: "Explore" },
        { harness: "claude-code", id: "t1", agent: "root", type: "Plan" },
      ],
      agentTree: [{ harness: "claude-code", id: "t1", agent: "ag1", parent: "root" }],
      subagents: [
        {
          day: LAST,
          harness: "claude-code",
          via: "cli",
          type: "Explore",
          model: "claude-opus-4-6",
          requests: 2,
          context: 100_000,
        },
      ],
      wakes: [{ day: LAST, harness: "claude-code", via: "cli", id: "t1", kind: "pull", wakes: 2 }],
      pullSpend: [
        { day: LAST, harness: "claude-code", via: "cli", pulls: 1, joined: 1, tokens: 500 },
      ],
    };

    const sortedUsage = sumUsage([fullUsage])!;
    const unsortedUsage = {
      ...sortedUsage,
      turns: [...sortedUsage.turns!].reverse(),
      hours: [...sortedUsage.hours!].reverse(),
      threads: [...sortedUsage.threads!].reverse(),
      titles: [...sortedUsage.titles!].reverse(),
      agents: [...sortedUsage.agents!].reverse(),
    };
    const lazyOnlyUsage = {
      sessions: [],
      tokens: [],
      threads: [fullUsage.threads[0]!],
      titles: [fullUsage.titles[1]!],
    };
    const emptyWindowUsage = {
      sessions: [fullUsage.sessions[1]!],
      tokens: [],
    };

    const captureUsageOn = (usage: Scan["usage"]) => {
      let captured: ReturnType<RuleSheet["usageOn"]>;
      const spy = vi.spyOn(rules["cache-off"], "run").mockImplementation(({ sheets }) => {
        captured = sheets[0]?.usageOn("desk");
        return [];
      });
      try {
        report(
          [
            scan("desk", {
              coverage: [coverage("desk", "claude-code", { signals: fullSignals })],
              usage,
            }),
          ],
          only("cache-off"),
        );
      } finally {
        spy.mockRestore();
      }
      return captured;
    };

    const expected = sumUsage(
      [sortedUsage],
      (cell) => cell.harness === "claude-code" && cell.day >= "2026-10-26" && cell.day <= LAST,
    )!;
    const allFields = [
      "sessions",
      "tokens",
      "turns",
      "hours",
      "tools",
      "skills",
      "limits",
      "pulls",
      "threads",
      "titles",
      "activity",
      "agents",
      "agentTree",
      "subagents",
      "wakes",
      "pullSpend",
    ] as const;

    for (const candidate of [sortedUsage, unsortedUsage]) {
      const lazy = captureUsageOn(candidate)!;
      expect(lazy).toBeDefined();
      for (const field of allFields) {
        expect(lazy[field], field).toEqual(expected[field]);
      }
    }

    const lazyOnly = captureUsageOn(lazyOnlyUsage)!;
    expect(lazyOnly).toBeDefined();
    expect(lazyOnly.threads).toEqual([fullUsage.threads[0]]);
    expect(lazyOnly.titles).toEqual([fullUsage.titles[1]]);
    expect(lazyOnly.activity).toBeUndefined();

    expect(captureUsageOn(emptyWindowUsage)).toBeUndefined();
  });

  it("harness-mismatch skips keptPaths when all harnesses meet minSessions and catches partial mismatch", () => {
    const activeBoth = [
      scan("desk", {
        coverage: [coverage("desk", "claude-code"), coverage("desk", "codex")],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        items: [skill("a", { harnesses: ["claude-code"] }), skill("b", { harnesses: ["codex"] })],
      }),
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        sessions: [...sessions(30), ...sessions(30, {}, "codex")],
        items: [skill("a", { harnesses: ["claude-code"] }), skill("b", { harnesses: ["codex"] })],
      }),
    ];
    expect(findingsOf(activeBoth, "harness-mismatch").findings).toEqual([]);

    const partialMismatch = [
      activeBoth[0]!,
      scan("laptop", {
        coverage: [coverage("laptop", "claude-code"), coverage("laptop", "codex")],
        sessions: sessions(30),
        items: [skill("a", { harnesses: ["claude-code"] }), skill("b", { harnesses: ["codex"] })],
      }),
    ];
    expect(findingsOf(partialMismatch, "harness-mismatch").findings).toMatchObject([
      { item: "skill:b", where: [{ machine: "laptop", harness: "codex" }] },
    ]);
  });

  it("drift handles single-digest matches, multi-digest sets and differing variants", () => {
    const d1 = "a".repeat(64);
    const d2 = "b".repeat(64);
    const d3 = "c".repeat(64);
    const sameSingle = [
      scan("desk", { items: [skill("same", { digest: d1 })] }),
      scan("laptop", { items: [skill("same", { digest: d1 })] }),
    ];
    expect(findingsOf(sameSingle, "drift").findings).toEqual([]);

    const sameSet = [
      scan("desk", {
        items: [
          skill("dup", { path: "~/.claude/skills/dup-1", digest: d1 }),
          skill("dup", { path: "~/.claude/skills/dup-2", digest: d2 }),
        ],
      }),
      scan("laptop", {
        items: [
          skill("dup", { path: "~/.claude/skills/dup-2", digest: d2 }),
          skill("dup", { path: "~/.claude/skills/dup-1", digest: d1 }),
        ],
      }),
    ];
    expect(findingsOf(sameSet, "drift").findings).toEqual([]);

    const different = [
      scan("desk", {
        items: [
          skill("mixed", { path: "~/.claude/skills/mixed-1", digest: d1 }),
          skill("mixed", { path: "~/.claude/skills/mixed-2", digest: d2 }),
        ],
      }),
      scan("laptop", { items: [skill("mixed", { digest: d3 })] }),
    ];
    expect(findingsOf(different, "drift").findings).toMatchObject([
      {
        id: "drift:skill:mixed",
        evidence: { variants: 3, machines: 2 },
      },
    ]);
  });

  it("guards /commands/ path matching in rule attribution and shadowed fixes against backtracking", () => {
    const repeatedNoMd = `${"/commands/".repeat(5000)}a`;
    const repeatedNlMd = `${"/commands/".repeat(5000)}\n.md`;
    const items = [
      skill("dup", { path: repeatedNoMd }),
      skill("dup", { path: repeatedNlMd }),
      skill("dup", { path: "~/.claude/commands/dup.md" }),
      skill("dup", { path: "~/.claude/skills/dup" }),
    ];
    const t0 = performance.now();
    const { findings } = findingsOf([scan("desk", { items })], "duplicate");
    const built = report([
      scan("desk", {
        items,
        sessions: sessions(50),
        cells: [cell("dup", 50, { byUser: 10 })],
      }),
    ]);
    expect(performance.now() - t0).toBeLessThan(250);
    expect(findings).toEqual([
      expect.objectContaining({
        id: "duplicate:skill:dup",
        fixes: [expect.objectContaining({ action: "dedupe", path: "~/.claude/commands/dup.md" })],
      }),
    ]);
    expect(built.findings.some((finding) => finding.id === "duplicate:skill:dup")).toBe(true);
  });
});
