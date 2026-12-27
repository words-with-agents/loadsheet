import { readFileSync } from "node:fs";
import {
  parseReport,
  resolveConfig,
  type Coverage,
  type Finding,
  type Fix,
  type Grade,
  type Line,
  type Report,
  type Signal,
} from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import { num } from "../src/common.ts";
import { PROMPT_DOC, renderText } from "../src/index.ts";

it("formats counts and exceptional numbers like en-US", () => {
  const values = [
    -0,
    0,
    999,
    -999,
    1000,
    -1000,
    -123456,
    1234567,
    -1234567890,
    1000.23456,
    -0.5,
    Number.MAX_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER,
    2 ** 53,
    NaN,
    Infinity,
    -Infinity,
  ];
  expect(values.map(num)).toStrictEqual(values.map((value) => value.toLocaleString("en-US")));
});

const example = (name: string) =>
  parseReport(
    JSON.parse(readFileSync(new URL(`../../../examples/${name}`, import.meta.url), "utf8")),
  );

const SIGNALS: Record<Signal, Grade> = {
  listing: "exact",
  modelUse: "exact",
  userUse: "inferred",
  instructions: "exact",
  mcp: "none",
  tokens: "exact",
  usage: "exact",
  cacheTtl: "none",
  turns: "none",
  hours: "none",
  tools: "none",
  limits: "none",
};

const line = (name: string, tokens: number, extra: Partial<Line> = {}): Line => ({
  item: `skill:${name}`,
  ref: { kind: "skill", name },
  scope: "user",
  managedBy: "hand",
  machines: ["desk"],
  path: `~/.claude/skills/${name}`,
  chars: { listed: tokens * 4, body: 1000 },
  tokens: { value: tokens, basis: "estimated" },
  exposure: { sessions: 40, share: 1, bare: 0 },
  use: { byModel: 0, byUser: 0 },
  ...extra,
});

const finding = (rule: string, name: string, fixes: Fix[], extra: Partial<Finding> = {}) =>
  ({
    id: `${rule}:skill:${name}`,
    rule,
    level: "cut",
    item: `skill:${name}`,
    where: [{ machine: "desk", harness: "claude-code" }],
    evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
    savesTokens: { value: 50, basis: "estimated" },
    fixes,
    ...extra,
  }) satisfies Finding;

const coverage = (machine: string, harness: string, extra: Partial<Coverage> = {}): Coverage => ({
  machine,
  harness,
  installed: true,
  sessions: 40,
  versions: [],
  firstDay: "2026-10-26",
  lastDay: "2026-11-24",
  signals: SIGNALS,
  ...extra,
});

/** A local Report of one machine, `desk`, with these lines on Claude Code and these findings. */
const report = (lines: Line[], findings: Finding[], extra: Partial<Report> = {}): Report =>
  parseReport({
    schema: 1,
    tool: "loadsheet@0.0.1",
    generatedAt: "2026-11-24T12:00:00.000Z",
    mode: "local",
    machines: [{ name: "desk", reachable: true, scannedAt: "2026-11-24T12:00:00.000Z" }],
    window: ["2026-10-26", "2026-11-24"],
    config: resolveConfig(),
    coverage: [coverage("desk", "claude-code")],
    sheet: [
      {
        harness: "claude-code",
        sessions: 40,
        fixedTokens: { value: 21500, basis: "measured" },
        lines,
      },
    ],
    findings,
    skipped: [],
    ...extra,
  });

const occurrences = (text: string, part: string) => text.split(part).length - 1;

it("measures columns across 150,000 rows, including a wider final machine", () => {
  const built = report([], []);
  const row = coverage("desk", "claude-code");
  built.coverage = Array.from({ length: 150_000 }, () => row);
  built.coverage.push(coverage("last-machine", "claude-code"));
  const text = renderText(built);
  expect(text).toContain("  desk          claude-code");
  expect(text).toContain("  last-machine  claude-code");
});

describe("renderText on the fleet example", () => {
  const fleet = example("report.example.json");
  const text = renderText(fleet);

  it("opens with the window, the machines and each harness's sessions and fixed tokens", () => {
    expect(text).toMatch(
      /^loadsheet@0\.0\.1: fleet report, 2026-10-25 to 2026-11-23 \(30 days\)\n/u,
    );
    expect(text).toContain("Machines: laptop, server\n");
    expect(text).toContain("not read: mini (ssh: connect to host mini port 22");
    expect(text).toContain(
      "  claude-code  598 sessions  each starts with ~17,317 of ~200,000 tokens (measured)\n" +
        "                             your setup ~11,696, the harness's own ~5,621\n" +
        "  codex        204 sessions  each starts with ~11,677 of ~258,400 tokens (measured)\n" +
        "                             your setup ~6,731, the harness's own ~4,946\n",
    );
  });

  it("prints every fix in full: machines, action, path, command and key", () => {
    for (const { fixes } of fleet.findings) {
      for (const fix of fixes) {
        expect(text).toContain(`${fix.action} ${fix.path}`);
        if (fix.run) expect(text).toContain(`$ ${fix.run}`);
        if (fix.set) expect(text).toContain(`${fix.set.key} = ${JSON.stringify(fix.set.value)}`);
      }
    }
    expect(text).toContain(
      "on laptop, server: remove ~/.claude/skills/sql-tuner  $ npx skills remove sql-tuner",
    );
    expect(text).toContain(
      "on laptop: hide-from-model ~/.claude/skills/release-checklist/SKILL.md\n      disable-model-invocation = true",
    );
  });

  it("identifies unobserved overrides without an exact removal or a zero-count row", () => {
    expect(text).toContain("dead-override (info), 1");
    expect(text).toContain("skill:pr-reviewer");
    expect(text).toMatch(/Check whether it belongs to a project before changing\s+its override\./u);
    expect(text).not.toContain("remove 0 skillOverrides entries");
    const finding = fleet.findings.find((finding) => finding.rule === "dead-override")!;
    const fleetFinding = {
      ...finding,
      where: [...finding.where, { machine: "desktop", harness: "claude-code" }],
      evidence: { overrides: 2 },
    };
    expect(renderText({ ...fleet, findings: [fleetFinding] })).toContain(
      "2 entries on laptop, desktop",
    );
    expect(text).not.toContain("unset ~/.claude/settings.json");
  });

  it("has one coverage row per machine and harness, a grade per signal", () => {
    const rows = text.split("\n").filter((row) => /^ {2}(laptop|server) {3}\S/u.test(row));
    expect(rows).toHaveLength(fleet.coverage.length);
    expect(rows).toContain(
      "  laptop   codex             140  exact    inferred  -        exact         exact  exact",
    );
    expect(rows).toContain(
      "  server   opencode            0  -        -         -        -             -      -",
    );
  });

  it("names the rules that did not run and why, and closes on --json and the prompt", () => {
    expect(text).toMatch(/dead-skill {7}codex: no userUse; cursor: no listing, modelUse, userUse/u);
    expect(text).toMatch(/idle-mcp {9}opencode: too little data/u);
    expect(text).toContain("run it again with --json");
    expect(text.trimEnd().endsWith(PROMPT_DOC)).toBe(true);
  });

  it("ends on the summary of the findings, where a terminal leaves the reader", () => {
    const summary = text.indexOf(`${fleet.findings.length} findings; the number is tokens`);
    const lastFix = Math.max(
      ...fleet.findings.flatMap(({ fixes }) => fixes.map(({ path }) => text.lastIndexOf(path))),
    );
    expect(summary).toBeGreaterThan(lastFix);
    // Its heading, one row for each rule with findings, a blank line and the three closing lines.
    const rules = new Set(fleet.findings.map(({ rule }) => rule)).size;
    expect(text.slice(summary).trimEnd().split("\n")).toHaveLength(rules + 5);
  });

  it("says why a finding has no fix, in the rule's own words", () => {
    expect(text).toContain("No fix: its copies on laptop, server differ;");
    expect(text).toContain("No fix: loadsheet cannot tell which copy the harness skips");
    expect(text).toContain(
      "No fix: its skills come with a plugin. Turning the plugin off in /plugin",
    );
    expect(text).toContain("No fix: the sessions that listed the server never called it;");
    expect(text).toContain("No fix: Claude Code and Codex read it after quoting the values");
    expect(text).toContain(
      "No fix: the harness kept too little history for the usage rules to judge.",
    );
  });

  it("identifies a memory index without a fix as on-disk inventory", () => {
    const finding = fleet.findings.find(({ rule }) => rule === "heavy-memory")!;
    expect(renderText({ ...fleet, findings: [{ ...finding, fixes: [] }] })).toContain(
      "No fix: this is the index on disk, not a confirmed session load.",
    );
  });

  it("fits 100 columns except for memory commands, which are copied whole", () => {
    const commands = fleet.findings
      .find((finding) => finding.rule === "stale-memory")!
      .fixes.map((fix) => `$ ${fix.run}`);
    const rows = text.split("\n");
    const wide = rows.filter((row) => row.length > 100 && !commands.includes(row.trimStart()));
    expect(wide).toEqual([]);
    expect(rows.map((row) => row.trimStart())).toEqual(expect.arrayContaining(commands));
  });
});

describe("renderText on the pack example", () => {
  const text = renderText(example("report.pack.example.json"));

  it("weighs the pack with no usage and no coverage", () => {
    expect(text).toMatch(
      /^loadsheet@0\.0\.1: pack https:\/\/github\.com\/northwind-ai\/agent-skills\n/u,
    );
    expect(text).toContain("a pack has no sessions, so no usage");
    expect(text).toMatch(/tokens {2}listed {3}body {2}item/u);
    expect(text).not.toContain("What each harness lets loadsheet see");
    expect(text).not.toContain("sessions over");
  });

  it("prints its fix with no machine, and the rules a pack cannot run", () => {
    expect(text).toMatch(/\n {4}shorten skills\/dependency-audit\/SKILL\.md\n/u);
    expect(text).toContain(
      "Not run on a pack, which has no usage and no other machine: invisible-skill,",
    );
  });
});

describe("renderText", () => {
  it("shows the ten heaviest lines and sums the rest", () => {
    const lines = Array.from({ length: 14 }, (_, index) => line(`s${index}`, 100 - index));
    const text = renderText(report(lines, []));
    expect(text).toContain("claude-code: 14 lines, your setup ~1,309 tokens; the 10 heaviest");
    expect(text).toContain("skill:s9\n");
    expect(text).not.toContain("skill:s10");
    expect(text).toContain("and 4 more lines, ~354 tokens together");
    expect(text).toContain("No findings.");
  });

  it("prints a fix several findings share once, with the findings it covers", () => {
    const budget: Fix = {
      machine: "desk",
      action: "set",
      path: "~/.claude/settings.json",
      set: { key: "env.SLASH_COMMAND_TOOL_CHAR_BUDGET", value: "24000" },
    };
    const invisible = (name: string) =>
      finding("invisible-skill", name, [budget], {
        level: "fix",
        evidence: { sessions: 40, bare: 30, bareShare: 0.75, byModel: 0, byUser: 0 },
      });
    const text = renderText(
      report(
        ["a", "b", "c"].map((name) => line(name, 30)),
        ["a", "b", "c"].map(invisible),
      ),
    );
    expect(occurrences(text, 'env.SLASH_COMMAND_TOOL_CHAR_BUDGET = "24000"')).toBe(1);
    expect(text).toContain(
      'One fix for all 3 above:\n    set ~/.claude/settings.json  env.SLASH_COMMAND_TOOL_CHAR_BUDGET = "24000"\n',
    );
    expect(text).toContain("bare in 30 of 40 sessions, never invoked");
  });

  it("lists the findings a shared fix covers when it covers only some", () => {
    const shared: Fix = {
      machine: "desk",
      action: "set",
      path: "~/.codex/config.toml",
      set: { key: 'skills.config[path="~/.agents/skills/x/SKILL.md"].enabled', value: false },
    };
    const own: Fix = {
      machine: "desk",
      action: "remove",
      path: "~/.claude/skills/c",
      run: "rm -r ~/.claude/skills/c",
    };
    const text = renderText(
      report(
        ["a", "b", "c"].map((name) => line(name, 30)),
        [
          finding("dead-skill", "a", [shared]),
          finding("dead-skill", "b", [shared]),
          finding("dead-skill", "c", [own]),
        ],
      ),
    );
    expect(text).toContain("One fix for 2: skill:a, skill:b\n");
    expect(
      occurrences(text, 'skills.config[path="~/.agents/skills/x/SKILL.md"].enabled = false'),
    ).toBe(1);
    expect(text).toContain("remove ~/.claude/skills/c  $ rm -r ~/.claude/skills/c");
  });

  it("keeps machine order when a fix repeats before it is shared", () => {
    const names = ["d", "b", "c", "a", "e", "f", "g", "h", "i"];
    const remove = (machine: string): Fix => ({ machine, action: "remove", path: "~/pack" });
    const text = renderText(
      report(
        [],
        [
          finding("dead-skill", "a", [...names.map(remove), remove("d"), remove("i")]),
          finding("dead-skill", "b", names.toReversed().map(remove)),
        ],
        { machines: names.map((name) => ({ name, reachable: true })) },
      ),
    );
    expect(occurrences(text, "remove ~/pack")).toBe(1);
    expect(text).toContain(`One fix for all 2 above:\n    on ${names.join(", ")}: remove ~/pack`);
  });

  it("regroups fixes after a path changes between renders", () => {
    const box: Fix = { machine: "box", action: "remove", path: "~/a" };
    const input = report(
      [line("a", 30)],
      [finding("dead-skill", "a", [{ ...box, machine: "desk" }, box])],
      {
        machines: [
          { name: "desk", reachable: true },
          { name: "box", reachable: true },
        ],
      },
    );
    expect(renderText(input)).toContain("on desk, box: remove ~/a");
    input.findings[0]!.fixes[1]!.path = "~/b";
    expect(renderText(input)).toContain("on box: remove ~/b");
  });

  it("prints a machine's fix once, and joins machines only when it covers the same findings", () => {
    const budget = (machine: string): Fix => ({
      machine,
      action: "set",
      path: "~/.claude/settings.json",
      set: { key: "env.SLASH_COMMAND_TOOL_CHAR_BUDGET", value: "24000" },
    });
    const fleet = (fixesOfB: Fix[]) =>
      renderText(
        report(
          ["a", "b"].map((name) => line(name, 30)),
          [
            finding("invisible-skill", "a", [budget("desk"), budget("box")]),
            finding("invisible-skill", "b", fixesOfB),
          ],
          {
            machines: [
              { name: "desk", reachable: true },
              { name: "box", reachable: true },
            ],
          },
        ),
      );
    // b is bare on desk only: desk's fix covers both, box's fix covers a alone.
    const uneven = fleet([budget("desk")]);
    expect(occurrences(uneven, "on desk: set ~/.claude/settings.json")).toBe(1);
    expect(uneven).toMatch(/skill:a .*\n {4}on box: set ~\/\.claude\/settings\.json/u);
    expect(uneven).toContain("One fix for all 2 above:\n    on desk: set ~/.claude/settings.json");
    const even = fleet([budget("desk"), budget("box")]);
    expect(occurrences(even, "env.SLASH_COMMAND_TOOL_CHAR_BUDGET")).toBe(1);
    expect(even).toContain(
      "One fix for all 2 above:\n    on desk, box: set ~/.claude/settings.json",
    );
  });

  it("shows a control character in a name, path or command instead of sending it", () => {
    const text = renderText(
      report(
        [line("a\u001b[2J", 30)],
        [
          finding("dead-skill", "a\u001b[2J", [
            {
              machine: "desk",
              action: "remove",
              path: "~/.claude/skills/a\tb",
              run: "rm -r ~/.claude/skills/a\u009bb",
            },
            {
              machine: "desk",
              action: "set",
              path: "~/.claude/settings.json",
              set: { key: "env.X", value: "a\u007fb\n" },
            },
          ]),
          finding("made-up", "b", [], { evidence: { "odd\u001b[2J": 1 } }),
        ],
      ),
    );
    expect(text).not.toMatch(/[\p{Cc}--\n]/v);
    expect(text).toContain("remove ~/.claude/skills/a\\u0009b  $ rm -r ~/.claude/skills/a\\u009bb");
    expect(text).toContain('env.X = "a\\u007fb\\n"');
    expect(text).toContain("skill:a\\u001b[2J");
    expect(text).toContain("odd\\u001b[2J 1");
  });

  it("names the machine only when the report has more than one", () => {
    const fix: Fix = { machine: "desk", action: "shorten", path: "~/.claude/skills/a/SKILL.md" };
    const one = renderText(
      report([line("a", 120)], [finding("expensive-description", "a", [fix])]),
    );
    expect(one).toContain("    shorten ~/.claude/skills/a/SKILL.md\n");
    expect(one).not.toContain("on desk");
    const two = renderText(
      report([line("a", 120)], [finding("expensive-description", "a", [fix])], {
        machines: [
          { name: "desk", reachable: true },
          { name: "box", reachable: true },
        ],
      }),
    );
    expect(two).toContain("on desk: shorten ~/.claude/skills/a/SKILL.md");
  });

  it("sends a shortening to the source of a skill an installer manages, and not a hand-made one", () => {
    const fix: Fix = { machine: "desk", action: "shorten", path: "~/.claude/skills/a/SKILL.md" };
    const text = (extra: Partial<Fix>) =>
      renderText(
        report([line("a", 120)], [finding("expensive-description", "a", [{ ...fix, ...extra }])]),
      );
    expect(text({ managedBy: "skills", pack: "acme/skills" })).toContain(
      "    shorten ~/.claude/skills/a/SKILL.md\n      in acme/skills, or ask its author: `npx skills update` replaces the installed copy\n",
    );
    expect(text({ managedBy: "fleetrc", pack: "mine" })).toContain(
      "      in fleetrc's mine source: an edit of the installed copy blocks fleetrc's later syncs\n",
    );
    expect(text({ managedBy: "plugin", pack: "tools" })).toContain(
      "      in the tools plugin's source, or ask its author: a plugin update replaces the installed copy\n",
    );
    expect(text({})).toContain("    shorten ~/.claude/skills/a/SKILL.md\n");
    expect(text({})).not.toContain("installed copy");
  });

  it("does not infer a heavy skill's source from a representative copy", () => {
    const heavy = finding("heavy-skill", "a", [], {
      level: "info",
      where: [{ machine: "server", harness: "claude-code" }],
    });
    const setup = report([line("a", 120, { managedBy: "skills", pack: "acme/skills" })], [heavy]);
    const note = renderText(setup).replace(/\s+/gu, " ");
    expect(note).toContain(
      "If an installer manages that copy, make the change in its source rather than editing the installed copy.",
    );
    expect(note).not.toContain("Do it in acme/skills");
    expect(renderText({ ...setup, mode: "pack" })).not.toContain("installed copy");
  });

  it("never cuts a long path or command, putting it on its own line", () => {
    const path = `~/${"deep/".repeat(20)}skill`;
    const run = `npx skills remove ${"a-very-long-name-".repeat(6)}x --global --agent claude-code --yes`;
    const text = renderText(
      report(
        [line("a", 30)],
        [finding("dead-skill", "a", [{ machine: "desk", action: "remove", path, run }])],
      ),
    );
    expect(text).toContain(`    remove ${path}\n      $ ${run}\n`);
  });

  it("says in one sentence why a finding has no fix", () => {
    const lines = [
      line("from-plugin", 60, { managedBy: "plugin", pack: "acme" }),
      line("nowhere", 50, { scope: undefined, managedBy: undefined, path: undefined }),
      line("by-fleetrc", 40, { managedBy: "fleetrc" }),
      line("by-hand", 30),
    ];
    const text = renderText(
      report(lines, [
        finding("dead-skill", "from-plugin", []),
        finding("dead-skill", "nowhere", []),
        finding("manual-only", "by-fleetrc", [], {
          level: "fix",
          where: [{ machine: "desk", harness: "codex" }],
          evidence: { sessions: 40, byModel: 0, byUser: 3 },
        }),
        finding("dead-skill", "by-hand", []),
      ]),
    );
    expect(text).toContain(
      "No fix for 1: it comes with a plugin, whose updates would undo any change to its files.\n  ~50  skill:from-plugin",
    );
    expect(text).toContain(
      "No fix for 1: it is installed nowhere loadsheet reads, so there is no file to change.",
    );
    expect(text).toContain("invoked by you 3 times, never by the model");
    expect(text).toContain(
      "No fix: fleetrc manages its files, and loadsheet has no safe change to offer for codex.",
    );
    expect(text).toContain(
      "No fix for 1: loadsheet has no safe change to offer.\n  ~50  skill:by-hand",
    );
  });

  it("reads well with eight coverage rows", () => {
    const harnesses = [
      "claude-code",
      "codex",
      "cursor",
      "opencode",
      "gemini-cli",
      "copilot",
      "amp",
      "pi",
    ];
    const none = Object.fromEntries(Object.keys(SIGNALS).map((s) => [s, "none"])) as Record<
      Signal,
      Grade
    >;
    const text = renderText(
      report([line("a", 30)], [], {
        coverage: harnesses.map((harness, index) =>
          index < 2
            ? coverage("desk", harness)
            : coverage("desk", harness, { signals: none, sessions: 0, installed: index % 2 === 0 }),
        ),
      }),
    );
    const rows = text.split("\n").filter((row) => row.startsWith("  desk  "));
    expect(rows).toHaveLength(8);
    expect(rows[0]).toBe(
      "  desk     claude-code        40  exact    exact     inferred  exact         -    exact",
    );
    expect(rows[3]).toBe(
      "  desk     opencode            -  -        -         -         -             -    -",
    );
    expect(text).toContain("sessions - : not installed");
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(100);
  });

  it("sanitizes ANSI, control and bidi chars across printed fields while keeping fix.set.value raw", () => {
    const cleanWithRawValue = report(
      [line("clean", 30, { description: "desc\u202e\u001b[31m" })],
      [
        finding("dead-skill", "clean", [
          {
            machine: "desk",
            action: "set",
            path: "~/.claude/settings.json",
            set: { key: "env.RAW", value: "line1\nline2\u007f\u202e" },
          },
        ]),
      ],
      {
        usage: {
          sessions: [],
          tokens: [],
          titles: [{ harness: "claude-code", id: "t1", title: "title\u001b[2J\u202e" }],
        },
      },
    );
    const cleanText = renderText(cleanWithRawValue);
    // fix.set.value stays untouched before JSON.stringify, so \n renders as \n (not \\u000a),
    // while \u007f and bidi \u202e are escaped by visible(JSON.stringify(value)).
    expect(cleanText).toContain('env.RAW = "line1\\nline2\\u007f\\u202e"');
    expect(cleanText).not.toContain("\\u000a");

    const dirty: Report = {
      ...report(
        [line("bad\u202e", 30, { path: "~/.claude/skills/bad\u0007", pack: "pk\u2066" })],
        [
          finding("dead-skill", "bad\u202e", [
            {
              machine: "box\u001b[31m",
              action: "set",
              path: "~/.claude/settings\u0008.json",
              set: { key: "env.K\u202a", value: "v\n\u007f" },
            },
          ]),
          finding("unparsed-frontmatter", "fm", [], {
            level: "fix",
            where: [{ machine: "box\u001b[31m", harness: "claude-code" }],
            evidence: { files: 1, invalid: 1 },
            frontmatterFiles: [
              {
                machine: "box\u001b[31m",
                harness: "claude-code",
                path: "~/.claude/skills/fm\u202e/SKILL.md",
                status: "invalid",
              },
            ],
          }),
        ],
        {
          machines: [
            { name: "box\u001b[31m", reachable: true },
            { name: "offline\u2069", reachable: false, error: "err\u001b[2J" },
          ],
        },
      ),
      coverage: [
        coverage("box\u001b[31m", "claude-code", {
          settings: { cacheTtl: "1h", cacheTtlFrom: "env.X\u202e" },
        }),
      ],
      skipped: [
        {
          rule: "idle-mcp",
          harness: "claude-code",
          reason: "missing-signal",
          missing: ["mcp\u001b[1m" as Signal],
        },
      ],
    };
    const dirtyText = renderText(dirty);
    expect(dirtyText).not.toMatch(/[[\p{Cc}\u202a-\u202e\u2066-\u2069]--\n]/v);
    expect(dirtyText).toContain("box\\u001b[31m");
    expect(dirtyText).toContain("offline\\u2069 (err\\u001b[2J)");
    expect(dirtyText).toContain("skill:bad\\u202e");
    expect(dirtyText).toContain('env.K\\u202a = "v\\n\\u007f"');
    expect(dirtyText).toContain("~/.claude/skills/fm\\u202e/SKILL.md");
    expect(dirtyText).toContain("no mcp\\u001b[1m");
  });
});
