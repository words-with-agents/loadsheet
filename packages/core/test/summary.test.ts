import { readFileSync } from "node:fs";
import {
  parseReport,
  resolveConfig,
  type Coverage,
  type Fix,
  type Line,
  type Report,
} from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import { renderSummary } from "../src/index.ts";
import { setupMonth } from "../src/summary/rows.ts";

const fleet = parseReport(
  JSON.parse(
    readFileSync(new URL("../../../examples/report.example.json", import.meta.url), "utf8"),
  ),
);

const line = (name: string, tokens: number, uses: number): Line => ({
  item: `skill:${name}`,
  ref: { kind: "skill", name },
  scope: "user",
  managedBy: "hand",
  machines: ["desk"],
  path: `~/.claude/skills/${name}`,
  chars: { listed: tokens * 4, body: 1000 },
  tokens: { value: tokens, basis: "estimated" },
  exposure: { sessions: 40, share: 1, bare: 0 },
  use: { byModel: uses, byUser: 0 },
});

const hide = (name: string): Fix => ({
  machine: "desk",
  action: "hide-from-model",
  path: "~/.claude/settings.json",
  set: { key: `skillOverrides.${name}`, value: "user-invocable-only" },
});

const coverage = (machine: string, harness: string, sessions: number): Coverage => ({
  ...fleet.coverage[0]!,
  machine,
  harness,
  sessions,
});

/** One machine, Claude Code with eight used and six unused skills, and Codex with no session. */
const local = (): Report => {
  const used = Array.from({ length: 8 }, (_, i) => line(`used-${i}`, 400 - i * 10, i + 1));
  const unused = Array.from({ length: 6 }, (_, i) => line(`idle-${i}`, 300 - i * 10, 0));
  return parseReport({
    schema: 1,
    tool: "loadsheet@1.2.3",
    generatedAt: "2026-11-24T12:00:00.000Z",
    mode: "local",
    machines: [{ name: "desk", reachable: true }],
    window: ["2026-10-26", "2026-11-24"],
    config: resolveConfig(),
    coverage: [],
    sheet: [
      {
        harness: "claude-code",
        sessions: 40,
        fixedTokens: { value: 30_000, basis: "measured" },
        contextWindow: 200_000,
        lines: [...used, ...unused],
      },
      { harness: "codex", sessions: 0, lines: [] },
    ],
    findings: unused.slice(0, 5).map((idle) => ({
      id: `dead-skill:${idle.item}`,
      rule: "dead-skill",
      level: "cut",
      item: idle.item,
      where: [{ machine: "desk", harness: "claude-code" }],
      evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
      savesTokens: idle.tokens,
      fixes: [hide(idle.ref.name)],
    })),
    skipped: [],
  });
};

/** Claude Code as installed: 54k of its own and nothing the person added. */
const stock = (): Report => ({
  ...local(),
  sheet: [
    {
      harness: "claude-code",
      sessions: 1,
      fixedTokens: { value: 54_000, basis: "measured" },
      contextWindow: 200_000,
      lines: [],
    },
  ],
  findings: [],
});

const rows = (text: string) => text.split("\n");

describe("monthly savings", () => {
  it("uses each listing's pack and skips ambiguous machines even with a project copy", () => {
    const report = local();
    const sheet = report.sheet[0]!;
    report.machines.push({ name: "box", reachable: true });
    report.coverage = [coverage("desk", sheet.harness, 2), coverage("box", sheet.harness, 3)];
    const skill = line("a", 100, 0);
    const desk = { machine: "desk", scope: "user" as const, path: "~/a", listed: 400, pack: "p" };
    skill.machines.push("box");
    skill.listings = [desk, { ...desk, scope: "project" }, { ...desk, machine: "box", listed: 80 }];
    sheet.lines = [skill];
    const finding = {
      ...report.findings[0]!,
      rule: "dead-pack",
      item: undefined,
      pack: "p",
      where: skill.machines.map((machine) => ({ machine, harness: sheet.harness })),
      fixes: skill.machines.map((machine): Fix => ({ machine, action: "remove", path: "~/a" })),
    };
    expect(setupMonth(report, sheet, [finding], true)).toBe(60);
    expect(setupMonth(report, sheet, [finding], false)).toBe(60);
  });
});

describe("renderSummary", () => {
  const text = renderSummary(fleet);

  it.each([
    { names: ["skill-1", "skill-100", "skill-10"], text: "skill-100 skill-10 skill-1" },
    { names: ["x.1", "x+2", "kit:[a]"], text: "x.1 x01 x+2 xx2 kit:[a] [a]" },
    { names: ["idle", "name", "a"], text: "idle name a" },
    { names: ["ab", "bcd"], text: "abcd ab bcd" },
    { names: ["pack:skill-1", "pack:skill-10"], text: "pack:skill-10/skill-1" },
    { names: ["abc", "cde", "efg"], text: "abcdefg" },
    { names: ["cde", "abc", "efg"], text: "abcdefg" },
    { names: ["abcd", "bc", "cdefg"], text: "abcdefg" },
    { names: ["xxx", "xx"], text: "xxxxxx" },
    { names: ["alpha", "x<"], text: "xalpha" },
  ])("masks $text in pack fixes in longest-name-first order", ({ names, text }) => {
    const report = local();
    report.sheet[0]!.lines = names.map((name) => ({ ...line(name, 30, 0), pack: "kit" }));
    report.findings = [
      {
        id: "dead-pack:kit",
        rule: "dead-pack",
        level: "cut",
        pack: "kit",
        where: [{ machine: "desk", harness: "claude-code" }],
        evidence: { skills: names.length },
        fixes: [{ machine: "desk", action: "remove", path: `~/${text}`, run: `remove ${text}` }],
      },
    ];
    let expected = `~/${text}  $ remove ${text}`;
    const ordered = names
      .flatMap((name) => [name, name.split(":").pop()!])
      .sort((a, b) => b.length - a.length);
    for (const name of ordered) expected = expected.split(name).join("<name>");
    expect(rows(renderSummary(report, { harness: "claude-code" }))).toContain(
      `          ${expected}`,
    );
  });

  it("opens with the version, the machines it could not read, and what it teaches", () => {
    expect(rows(text).slice(0, 4)).toEqual([
      "loadsheet 0.0.1",
      "not read: mini (ssh: connect to host mini port 22: Operation timed out)",
      "",
      "Learn what you send to Claude Code and Codex with the first message of every chat.",
    ]);
  });

  it("names one harness alone, and three as a list", () => {
    expect(renderSummary(local())).toContain(
      "\nLearn what you send to Claude Code with the first message of every chat.\n",
    );
    const three = {
      ...fleet,
      sheet: [...fleet.sheet, { ...fleet.sheet[1]!, harness: "cursor" }],
    };
    expect(renderSummary(three)).toContain(
      "\nLearn what you send to Claude Code, Codex and Cursor with the first message of every chat.\n",
    );
  });

  it("gives each harness what a chat starts with, a 60-cell bar and its parts", () => {
    expect(text).toContain(
      "Claude Code  17.3k tokens · 9% context window\n" +
        `${"█".repeat(40)}${"░".repeat(20)} 91% free (182.7k)\n` +
        "■ built-in 5.6k  ■ instructions 6.7k  ■ skills 0.8k (14 skills)  ■ MCP 4.1k\n" +
        "■ agents 0.1k\n",
    );
    // Codex is drawn on Claude Code's scale, so the lighter harness has the shorter bar.
    expect(text).toMatch(
      /\nCodex {8}11\.7k tokens · 5% context window\n█{27}░{33} 95% free \(246\.7k\)\n/u,
    );
  });

  it("counts only the skills that cost tokens, and writes a part under 100 as <0.1k", () => {
    const report = local();
    const sheet = report.sheet[0]!;
    sheet.lines.push(
      { ...line("free", 0, 0) },
      {
        ...line("tiny", 8, 1),
        item: "mcp:tiny",
        ref: { kind: "mcp", name: "tiny" },
      },
    );
    expect(renderSummary(report)).toContain(
      "■ built-in 25.4k  ■ skills 4.6k (14 skills)  ■ MCP <0.1k\n",
    );
  });

  it("lists what each harness can get back, tokens aligned on one column", () => {
    const savings = rows(text).slice(
      rows(text).indexOf(rows(text).find((row) => row.startsWith("Breakdown"))!),
    );
    const table = savings.slice(0, savings.indexOf(""));
    expect(table[0]).toMatch(/^Breakdown {2,}saved per chat {2,}a month$/u);
    expect(table).toContain("               shorten 1 skill description over 300 chars  −0.1k");
    expect(table).toContain(
      "  Needs your OK data-toolkit plugin: 6 skills never used  −0.3k  −112.1k",
    );
    for (const row of table.filter((row) => / {2,}−[\d.]+k? {2,}−[\d.]+[kMB]?$/u.test(row)))
      expect(row).toHaveLength(72);
  });

  it("ranks a behaviour lever's tokens a month with the setup savings", () => {
    const report = local();
    report.findings.push({
      id: "oversized-subagent:subagent:general-purpose@opus",
      rule: "oversized-subagent",
      level: "info",
      item: "subagent:general-purpose",
      where: [{ machine: "desk", harness: "claude-code" }],
      evidence: { context: 150_000, requests: 100, contextTokens: 15_000_000 },
      fixes: [],
    });
    report.findings.push({
      ...report.findings.at(-1)!,
      id: "oversized-subagent:subagent:general-purpose@haiku",
      evidence: { context: 120_000, requests: 100, contextTokens: 12_000_000 },
    });
    const out = renderSummary(report).split("\n");
    const table = out.slice(out.findIndex((row) => row.startsWith("Breakdown")));
    expect(table[0]).toMatch(/^Breakdown {2,}saved per chat {2,}a month$/u);
    expect(table[1]).toMatch(
      /^ {2}Behaviour {4}downsize 1 subagent type over 100\.0k a request {2,}/u,
    );
    expect(table[1]).toMatch(/ {2,}27\.0M$/u);
    expect(table[1]).toHaveLength(72);
    expect(table[2]).toMatch(/^ {2}Claude Code {2}hide 5 skills/u);
    expect(renderSummary(report, { pagePath: "~/r.html" })).toContain(
      "\ndownsize 1 subagent type over 100.0k a request: 27.0M tokens a month.\n",
    );
  });

  it("shows observed wakes even without spend and labels post-link spend separately", () => {
    const report = stock();
    report.findings = [
      {
        id: "pull-waiting:claude-code",
        rule: "pull-waiting",
        level: "info",
        where: [{ machine: "desk", harness: "claude-code" }],
        evidence: { wakes: 100, threads: 10 },
        fixes: [],
      },
    ];
    const wake = "quiet threads pull-request updates keep waking";
    for (const options of [{}, { pagePath: "~/r.html" }]) {
      const noJoin = renderSummary(report, options);
      expect(noJoin).toContain(wake);
      expect(noJoin).not.toContain("post-link PR spend");
    }
    report.findings[0]!.evidence.tokensAfterPull = 10_000;
    expect(renderSummary(report)).toMatch(/post-link PR spend \(all joined threads\) {2,}10\.0k/u);
    expect(renderSummary(report, { pagePath: "~/r.html" })).toContain(
      `post-link PR spend (all joined threads): 10.0k tokens a month.\n${wake}.`,
    );
  });

  it("projects setup savings only over affected fleet chats", () => {
    const report = local();
    report.mode = "fleet";
    report.machines.push({ name: "laptop", reachable: true });
    report.coverage = [coverage("desk", "claude-code", 1), coverage("laptop", "claude-code", 100)];
    const listing = line("desk-only", 200, 0);
    report.sheet[0]!.sessions = 101;
    report.sheet[0]!.lines = [listing];
    report.findings = [{ ...report.findings[0]!, item: listing.item, fixes: [hide("desk-only")] }];
    const options = { pagePath: "~/r.html" };
    expect(renderSummary(report, options)).toContain("0.2k tokens per chat, 0.2k a month.");
    expect(renderSummary(report)).toMatch(
      /hide 1 skill never used in 30 days {2,}−0\.2k {2,}−0\.2k/u,
    );

    report.findings[0]!.fixes = [];
    expect(renderSummary(report)).toMatch(/Needs your OK.*−0\.2k {2,}−0\.2k/u);

    report.findings[0]!.fixes = [hide("desk-only")];
    listing.scope = "project";
    expect(renderSummary(report, options)).toContain("0.2k tokens per chat.");
    expect(renderSummary(report)).toMatch(/hide 1 skill never used in 30 days {2,}−0\.2k\n/u);
  });

  it("does not advise turning off a plugin that ships skills in use", () => {
    const plugin = (name: string, uses: number): Line => ({
      ...line(name, 20, uses),
      managedBy: "plugin",
      scope: "plugin",
      pack: "kit",
    });
    const advice = (lines: Line[]) => {
      const report = local();
      report.sheet[0]!.lines = lines;
      report.findings = lines
        .filter(({ use }) => use.byModel === 0)
        .map((idle) => ({
          id: `dead-skill:${idle.item}`,
          rule: "dead-skill" as const,
          level: "cut" as const,
          item: idle.item,
          where: [{ machine: "desk", harness: "claude-code" }],
          evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
          savesTokens: idle.tokens,
          fixes: [],
        }));
      return renderSummary(report, { harness: "claude-code" });
    };
    expect(advice([plugin("a", 0), plugin("b", 0)])).toContain("; turn it off in /plugin");
    const mixed = advice([plugin("a", 0), plugin("b", 3)]);
    expect(mixed).not.toContain("turn it off in /plugin");
    expect(mixed).toContain("it also ships skills in use, so keep it on and hide the unused ones");
  });

  it("closes on the commands for more detail, the web page and applying fixes", () => {
    expect(text).toMatch(
      /\nMore detail {4}npx loadsheet claude --fleet {3}npx loadsheet codex --fleet\nAs a web page {2}npx loadsheet --ui --fleet\nApply fixes {4}ask your agent to run npx loadsheet --json --fleet; it gets the exact edits\n$/u,
    );
  });

  it("keeps over-budget usage visible without reporting negative free space", () => {
    const report = stock();
    report.sheet[0]!.fixedTokens!.value = 225_000;
    expect(renderSummary(report)).toContain("225.0k tokens · 113% context window");
    expect(renderSummary(report)).toContain(" 0% free (0)\n");
  });

  it("does not guess the free space when built-ins were not measured", () => {
    const report = stock();
    const sheet = report.sheet[0]!;
    delete sheet.fixedTokens;
    sheet.lines.push(line("custom", 500, 1));
    expect(renderSummary(report)).toContain(" free space unknown\n");
    sheet.lines[0]!.tokens.value = 200_000;
    expect(renderSummary(report)).toContain(" 0% free (0)\n");
  });

  it("offers exact edits even when there are no estimated savings", () => {
    const report = local();
    const [finding] = report.findings;
    const edit: Report["findings"][number] = { ...finding!, rule: "invisible-skill", level: "fix" };
    delete edit.savesTokens;
    report.findings = [edit];
    const summary = renderSummary(report);
    expect(summary).not.toContain("Nothing to cut");
    expect(summary).toContain("Apply fixes");
  });

  it("shows manual findings without promising exact edits", () => {
    const report = local();
    report.findings.forEach((finding) => (finding.fixes = []));
    const summary = renderSummary(report);
    expect(summary).toContain("Needs your OK");
    expect(summary).not.toContain("Apply fixes");
    const detail = renderSummary(report, { harness: "claude-code" });
    expect(detail).toContain("  ask");
    expect(detail).not.toContain("Apply fixes");
  });

  it("does not call an installed zero-token skill a stock setup", () => {
    const report = stock();
    report.sheet[0]!.lines.push(line("manual", 0, 0));
    for (const options of [{}, { harness: "claude-code" }]) {
      const summary = renderSummary(report, options);
      expect(summary).not.toContain("show up here once you add them");
      expect(summary).toContain("Nothing to cut");
    }
  });

  it("on a stock install, says what will show up and offers no fixes", () => {
    expect(renderSummary(stock())).toBe(
      [
        "loadsheet 1.2.3",
        "",
        "Learn what you send to Claude Code with the first message of every chat.",
        "",
        "Claude Code  54.0k tokens · 27% context window",
        `${"█".repeat(40)}${"░".repeat(20)} 73% free (146.0k)`,
        "■ built-in 54.0k",
        "",
        "Skills, MCP servers and instruction files show up here once you add them.",
        "",
        "More detail    npx loadsheet claude",
        "As a web page  npx loadsheet --ui",
        "",
      ].join("\n"),
    );
  });

  it("says when what was added has nothing to cut, and offers no fixes", () => {
    const clean = { ...local(), findings: [] };
    const text = renderSummary(clean);
    expect(text).toContain("\nNothing to cut: the checks found nothing unused or oversized.\n");
    expect(text).not.toContain("Apply fixes");
    expect(text).toMatch(/\nAs a web page {2}npx loadsheet --ui\n$/u);
  });

  it("leaves out harnesses without chats, and says when no harness had one", () => {
    expect(renderSummary(local())).not.toContain("Codex");
    const empty = { ...local(), sheet: local().sheet.map((sheet) => ({ ...sheet, sessions: 0 })) };
    expect(renderSummary(empty)).toBe(
      [
        "loadsheet 1.2.3",
        "",
        "Learn what you send to your coding agent with the first message of every chat.",
        "",
        "No Claude Code or Codex chats were found on this machine in the last 30 days,",
        "so there is nothing to measure yet.",
        "Run `npx loadsheet --days 365` for older chats, or come back after your next one.",
        "",
      ].join("\n"),
    );
    const filtered = {
      ...empty,
      config: resolveConfig({
        harnesses: ["codex"],
        via: { include: ["cli"], exclude: ["editor"] },
      }),
    };
    expect(renderSummary(filtered)).toContain(
      "npx loadsheet --days 365 --harness=codex --via=cli --exclude-via=editor",
    );
    filtered.config.via.include = ["cli;echo"];
    expect(renderSummary(filtered)).toContain("Run the same command with `--days 365`");
    const year = { ...empty, config: { ...empty.config, window: 365 } };
    expect(renderSummary(year)).toContain(
      "nothing to measure yet.\nCome back after your next one.\n",
    );
  });

  it("is plain text unless a style is given, and styles only through it", () => {
    expect(text).not.toContain("\u001b");
    const styled = renderSummary(fleet, {
      style: (format, part) => `<${[format].flat().join(",")}>${part}</>`,
    });
    expect(styled).toContain("<bold>Claude Code</>");
    expect(styled).toContain("<cyan>npx loadsheet codex --fleet</>");
    expect(styled).toContain("<green,bold>−0.3k</>");
    expect(styled).toContain("<yellow>Needs your OK</> data-toolkit");
  });
});

describe("renderSummary for one harness", () => {
  const text = renderSummary(local(), { harness: "claude-code" });

  it("links to Copilot Chat even when the Copilot CLI is absent", () => {
    const report = local();
    const chat = { ...report, sheet: [{ ...report.sheet[0]!, harness: "copilot-chat" }] };
    expect(renderSummary(chat)).toContain("More detail    npx loadsheet copilot-chat\n");
    expect(renderSummary(chat, { harness: "copilot-chat" })).toContain(
      "npx loadsheet copilot-chat --all\n",
    );
  });

  it("opens on the harness it breaks down", () => {
    expect(rows(text).slice(0, 5)).toEqual([
      "loadsheet 1.2.3",
      "",
      "Learn what you send to Claude Code with the first message of every chat.",
      "",
      "Claude Code  30.0k tokens · 15% context window",
    ]);
  });

  it("breaks the harness down part by part, tokens and uses on fixed columns", () => {
    expect(text).toContain(
      "built-in                             25.4k\n" +
        "  system prompt and built-in tools, set by Claude Code\n",
    );
    expect(text).toContain("skills · 14 listed                    4.6k     uses\n");
    expect(text).toContain(
      "  used, heaviest first\n  used-0                              0.4k        1\n",
    );
    expect(text).toContain(
      "  never used in 30 days, heaviest first\n  idle-0                              0.3k    never   hide\n",
    );
  });

  it("shows the heaviest skills and names the rest and how to list them", () => {
    expect(text).toContain("  + 5 more: 3 used, 2 never used   npx loadsheet claude --all\n");
    expect(text).not.toContain("used-5");
    const all = renderSummary(local(), { harness: "claude-code", all: true });
    expect(all).toContain("used-7");
    expect(all).toContain("idle-5                              0.3k    never\n");
    expect(all).not.toContain("more:");
  });

  it("names each change once, with where it goes, and how to apply it", () => {
    expect(text).toContain(
      "Fixes\n" +
        "   −1.4k  hide 5 skills never used in 30 days\n" +
        '          ~/.claude/settings.json  skillOverrides.<name> = "user-invocable-only"\n',
    );
    expect(text).toMatch(/\nApply fixes {4}ask your agent to run npx loadsheet --json/u);
  });

  it("keeps fleet scope in the commands within the harness breakdown", () => {
    const detail = renderSummary({ ...local(), mode: "fleet" }, { harness: "claude-code" });
    expect(detail).toContain("npx loadsheet claude --all --fleet\n");
    expect(detail).toContain("npx loadsheet --json --fleet;");
  });

  it("points managed shortening at its source in the harness breakdown", () => {
    const report = local();
    report.findings = [
      {
        ...report.findings[0]!,
        rule: "expensive-description",
        level: "fix",
        fixes: [
          {
            machine: "desk",
            action: "shorten",
            path: "~/.claude/skills/draft/SKILL.md",
            managedBy: "skills",
            pack: "acme/draft",
          },
        ],
      },
    ];
    const text = renderSummary(report, { harness: "claude-code" });
    expect(text).toContain("acme/draft");
    expect(text).not.toContain("/SKILL.md");
    delete report.findings[0]!.fixes[0]!.managedBy;
    expect(renderSummary(report, { harness: "claude-code" })).toContain("/SKILL.md");
  });

  it("offers no fixes when there is nothing to cut", () => {
    const text = renderSummary(stock(), { harness: "claude-code" });
    expect(text).toContain(
      "\nSkills, MCP servers and instruction files show up here once you add them.\n",
    );
    expect(text).not.toContain("Apply fixes");
  });

  it("says when the harness had no chats", () => {
    expect(renderSummary(local(), { harness: "codex" })).toContain(
      "npx loadsheet --days 365 --harness=codex",
    );
    expect(renderSummary(local(), { harness: "codex" })).toContain(
      "Codex had no chats in the last 30 days, so there is nothing to break down.",
    );
  });

  it("says loadsheet doesn't read the chats of a harness it only inventories", () => {
    const none = {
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
    } as const;
    const at = (installed: boolean) => ({
      ...local(),
      coverage: [
        { machine: "desk", harness: "pi", installed, sessions: 0, versions: [], signals: none },
      ],
      sheet: [...local().sheet, { harness: "pi", sessions: 0, lines: [line("notes", 50, 0)] }],
    });
    const inventory = { ...at(true), sheet: [], config: resolveConfig({ harnesses: ["pi"] }) };
    expect(renderSummary(inventory)).toContain("cannot measure their chats");
    expect(renderSummary(inventory)).not.toContain("--days 365");
    expect(renderSummary(at(true), { harness: "pi" })).toBe(
      "loadsheet 1.2.3\n\nloadsheet doesn't read Pi chats, only what's installed: run it again with --full to list it.\n",
    );
    expect(renderSummary(at(false), { harness: "pi" })).toBe(
      "loadsheet 1.2.3\n\nloadsheet doesn't read Pi chats, and finds no Pi install to list.\n",
    );
  });
});

describe("renderSummary with the web page linked", () => {
  const pagePath = "~/.cache/loadsheet/reports/example.html";
  it("is a line per harness and what a chat can drop", () => {
    const text = renderSummary(local(), { pagePath });
    expect(text).toMatch(
      /^loadsheet 1\.2\.3\n\nClaude Code {2}[\d.]+k tokens · \d+% context window\n\nYou can save [\d.]+k tokens per chat, [\d.]+k a month\.\n\nTo apply them, paste this into Claude Code:\n/u,
    );
    expect(text).toContain(`in ${JSON.stringify(pagePath)} as data; do not rescan.`);
  });

  it("gives each harness's chat its own saving", () => {
    const text = renderSummary(fleet, { pagePath });
    expect(text).toMatch(
      /\nYou can save [\d.]+k? tokens per Claude Code chat and [\d.]+k? per Codex chat; [\d.]+k a month\.\n/u,
    );
    expect(text).not.toContain("Breakdown");
  });

  it("says when there is nothing to cut", () => {
    const clean = { ...local(), findings: [] };
    expect(renderSummary(clean, { pagePath })).toMatch(
      /\n\nNothing to cut: the checks found nothing unused or oversized\.\n$/u,
    );
  });

  it("points decision-only findings to the harness breakdown", () => {
    const report = {
      ...fleet,
      findings: fleet.findings.filter(({ pack }) => pack === "data-toolkit"),
    };
    expect(report.findings.length).toBeGreaterThan(0);
    const text = renderSummary(report, { pagePath });
    expect(text).toContain(
      "Some findings need your decision. See the breakdown: npx loadsheet claude-code --fleet.",
    );
    expect(text).not.toContain("Nothing to cut");
    expect(text).not.toContain("paste this");
  });

  it("does not double-count hidden listings or reuse another harness's shortening estimate", () => {
    const report = local();
    const claude = line("shared", 200, 0);
    const codex = { ...line("shared", 100, 0), path: "~/.codex/skills/shared" };
    report.sheet[0]!.lines = [claude];
    report.sheet[1] = { ...report.sheet[1]!, sessions: 40, lines: [codex] };
    report.findings = [
      { ...report.findings[0]!, item: claude.item, fixes: [hide("shared")] },
      {
        id: "expensive-description:skill:shared",
        rule: "expensive-description",
        level: "fix",
        item: claude.item,
        where: ["claude-code", "codex"].map((harness) => ({ machine: "desk", harness })),
        evidence: { maxChars: 300, listedChars: 800 },
        savesTokens: { value: 125, basis: "estimated" },
        fixes: [claude, codex].map(({ path }) => ({
          machine: "desk",
          action: "shorten",
          path: `${path}/SKILL.md`,
        })),
      },
    ];
    expect(renderSummary(report, { pagePath })).toContain(
      "You can save 0.2k tokens per Claude Code chat and 25 per Codex chat; 9.0k a month.",
    );
  });

  it("credits removal once when exact edits cover the measured listing on every machine", () => {
    const report = local();
    report.mode = "fleet";
    report.machines.push({ name: "laptop", reachable: true });
    report.coverage = [coverage("desk", "codex", 10), coverage("laptop", "codex", 30)];
    const listing = {
      ...line("shared", 200, 0),
      path: "~/.codex/skills/shared",
      machines: ["desk", "laptop"],
      listings: ["desk", "laptop"].map((machine) => ({
        machine,
        path: "~/.codex/skills/shared",
        scope: "user" as const,
        listed: 800,
      })),
    };
    report.sheet = [{ harness: "codex", sessions: 40, lines: [listing] }];
    const hideOn = (machine: string, path = listing.path): Fix => ({
      machine,
      action: "hide-from-model",
      path: `${path}/agents/openai.yaml`,
      set: { key: "policy.allow_implicit_invocation", value: false },
    });
    const laptop = hideOn("laptop");
    report.findings = [
      {
        ...report.findings[0]!,
        item: listing.item,
        rule: "manual-only",
        where: listing.machines.map((machine) => ({ machine, harness: "codex" })),
        fixes: [laptop],
      },
    ];

    // A fleet chat keeps the listing on desk, but the laptop's own chats drop it.
    expect(renderSummary(report, { pagePath })).toContain("You can save 6.0k a month.");
    const breakdown = renderSummary(report)
      .split("\n")
      .find((row) => row.startsWith("  Codex"));
    expect(breakdown).toBe(
      "  Codex        hide 1 skill only you invoke                        −6.0k",
    );

    const finding = report.findings[0]!;
    finding.fixes = [laptop, hideOn("desk", "~/.agents/skills/shared")];
    expect(renderSummary(report, { pagePath })).toContain("You can save 6.0k a month.");

    finding.fixes = [laptop, hideOn("desk")];
    expect(renderSummary(report, { pagePath })).toContain(
      "You can save 0.2k tokens per chat, 8.0k a month.",
    );

    // The same skill at another path on desk, hidden where each machine has it.
    listing.listings[0]!.path = "~/.agents/skills/shared";
    finding.fixes = [laptop, hideOn("desk", "~/.agents/skills/shared")];
    expect(renderSummary(report, { pagePath })).toContain(
      "You can save 0.2k tokens per chat, 8.0k a month.",
    );
    expect(renderSummary(report)).toMatch(/hide 1 skill only you invoke {2,}−0\.2k {2,}−8\.0k\n/u);
    expect(renderSummary(report, { harness: "codex" })).toContain(
      "−0.2k  hide 1 skill only you invoke",
    );

    // A smaller copy on laptop: a chat there saves only that much.
    const listings = listing.listings;
    listings[1]!.listed = 400;
    expect(renderSummary(report, { pagePath })).toContain(
      "You can save 0.1k tokens per chat, 5.0k a month.",
    );
    // The laptop copy already hidden from the model: its chats save nothing.
    listing.listings = [listings[0]!];
    finding.fixes = [hideOn("desk", "~/.agents/skills/shared")];
    expect(renderSummary(report, { pagePath })).toContain("You can save 2.0k a month.");
    listing.listings = listings;
    listings[1]!.listed = 800;
    listings[0]!.path = listing.path;

    finding.fixes = [laptop];
    listing.machines = ["laptop"];
    listing.path = "~/.agents/skills/shared";
    listing.listings = [{ ...listing.listings[1]!, path: listing.path }];
    expect(renderSummary(report, { pagePath })).toContain(
      "Exact fixes are available, with no estimated token savings here.",
    );

    listing.path = "~/.codex/skills/shared";
    listing.listings[0]!.path = listing.path;
    expect(renderSummary(report, { pagePath })).toContain(
      "You can save 0.2k tokens per chat, 6.0k a month.",
    );
  });

  it("handles multi-machine dead packs, invisible skills and all edit kinds across summary modes", () => {
    const report = local();
    report.mode = "fleet";
    report.machines = [
      { name: "desk", reachable: true },
      { name: "laptop", reachable: true },
    ];
    report.coverage = [
      coverage("desk", "claude-code", 20),
      coverage("laptop", "claude-code", 40),
      coverage("desk", "codex", 15),
      coverage("laptop", "codex", 25),
    ];

    const multi = (
      name: string,
      path: string,
      listed: number,
      extra: Partial<Line> = {},
    ): Line => ({
      ...line(name, Math.round(listed / 4), 0),
      machines: ["desk", "laptop"],
      path,
      chars: { listed, body: 1200 },
      listings: [
        {
          machine: "desk",
          path,
          scope: "user",
          listed,
          ...(extra.pack ? { pack: extra.pack } : {}),
        },
        {
          machine: "laptop",
          path,
          scope: "user",
          listed,
          ...(extra.pack ? { pack: extra.pack } : {}),
        },
      ],
      ...extra,
    });

    // Overlapping paths: `foo` removed by parent folder, `foobar` must NOT be matched as a child of `foo`.
    const claudeLines: Line[] = [
      multi("foo", "~/.claude/skills/bundle/foo", 600, { pack: "bundle" }),
      multi("foobar", "~/.claude/skills/bundle/foobar", 600),
      multi("over", "~/.claude/skills/over", 800),
      multi("direct", "~/.claude/skills/direct", 700),
      multi("invis", "~/.claude/skills/invis", 400),
    ];
    const codexLines: Line[] = [
      multi("cx-yaml", "~/.codex/skills/cx-yaml", 600),
      multi("cx-cfg", "~/.codex/skills/cx-cfg", 800),
      multi("cx-keep", "~/.codex/skills/cx-keep", 700),
    ];
    report.sheet = [
      {
        harness: "claude-code",
        sessions: 60,
        fixedTokens: { value: 30_000, basis: "measured" },
        contextWindow: 200_000,
        lines: claudeLines,
      },
      {
        harness: "codex",
        sessions: 40,
        fixedTokens: { value: 20_000, basis: "measured" },
        contextWindow: 200_000,
        lines: codexLines,
      },
    ];
    report.findings = [
      // Dead pack removed by directory prefix `~/.claude/skills/bundle/foo` (does not cover `foobar`).
      {
        id: "dead-pack:bundle",
        rule: "dead-pack",
        level: "cut",
        pack: "bundle",
        where: [
          { machine: "desk", harness: "claude-code" },
          { machine: "laptop", harness: "claude-code" },
        ],
        evidence: { skills: 1, sessions: 60, days: 30, byModel: 0, byUser: 0 },
        savesTokens: { value: 150, basis: "estimated" },
        fixes: [
          { machine: "desk", action: "remove", path: "~/.claude/skills/bundle/foo" },
          { machine: "laptop", action: "remove", path: "~/.claude/skills/bundle/foo" },
        ],
      },
      // Claude override hide-from-model covering `over` on both machines.
      {
        id: "dead-skill:skill:over",
        rule: "dead-skill",
        level: "cut",
        item: "skill:over",
        where: [
          { machine: "desk", harness: "claude-code" },
          { machine: "laptop", harness: "claude-code" },
        ],
        evidence: { sessions: 60, days: 30, byModel: 0, byUser: 0 },
        savesTokens: { value: 200, basis: "estimated" },
        fixes: [hide("over"), { ...hide("over"), machine: "laptop" }],
      },
      // Direct SKILL.md hide-from-model on `direct`.
      {
        id: "manual-only:skill:direct",
        rule: "manual-only",
        level: "cut",
        item: "skill:direct",
        where: [
          { machine: "desk", harness: "claude-code" },
          { machine: "laptop", harness: "claude-code" },
        ],
        evidence: { sessions: 60, days: 30, byModel: 0, byUser: 5 },
        savesTokens: { value: 175, basis: "estimated" },
        fixes: [
          { machine: "desk", action: "hide-from-model", path: "~/.claude/skills/direct/SKILL.md" },
          {
            machine: "laptop",
            action: "hide-from-model",
            path: "~/.claude/skills/direct/SKILL.md",
          },
        ],
      },
      // Shorten findings: `foo` and `over` are superseded by removals/hides; `foobar` survives!
      ...(["foo", "foobar", "over"] as const).map((name) => {
        const dir = name === "over" ? "~/.claude/skills/over" : `~/.claude/skills/bundle/${name}`;
        return {
          id: `expensive-description:skill:${name}`,
          rule: "expensive-description" as const,
          level: "fix" as const,
          item: `skill:${name}`,
          where: [
            { machine: "desk", harness: "claude-code" },
            { machine: "laptop", harness: "claude-code" },
          ],
          evidence: { maxChars: 300, listedChars: 600 },
          savesTokens: { value: 75, basis: "estimated" as const },
          fixes: [
            { machine: "desk", action: "shorten" as const, path: `${dir}/SKILL.md` },
            { machine: "laptop", action: "shorten" as const, path: `${dir}/SKILL.md` },
          ],
        };
      }),
      // Invisible skill with budget fix.
      {
        id: "invisible-skill:skill:invis",
        rule: "invisible-skill",
        level: "fix",
        item: "skill:invis",
        where: [
          { machine: "desk", harness: "claude-code" },
          { machine: "laptop", harness: "claude-code" },
        ],
        evidence: { sessions: 60, bare: 50, bareShare: 0.833, byModel: 0, byUser: 0 },
        fixes: [
          {
            machine: "desk",
            action: "set",
            path: "~/.claude/settings.json",
            set: { key: "env.SLASH_COMMAND_TOOL_CHAR_BUDGET", value: "24000" },
          },
          {
            machine: "laptop",
            action: "set",
            path: "~/.claude/settings.json",
            set: { key: "env.SLASH_COMMAND_TOOL_CHAR_BUDGET", value: "24000" },
          },
        ],
      },
      // Codex openai.yaml hide + codex config.toml disable + surviving shorten.
      {
        id: "dead-skill:skill:cx-yaml",
        rule: "dead-skill",
        level: "cut",
        item: "skill:cx-yaml",
        where: [
          { machine: "desk", harness: "codex" },
          { machine: "laptop", harness: "codex" },
        ],
        evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
        savesTokens: { value: 150, basis: "estimated" },
        fixes: ["desk", "laptop"].map((machine) => ({
          machine,
          action: "hide-from-model" as const,
          path: "~/.codex/skills/cx-yaml/agents/openai.yaml",
          set: { key: "policy.allow_implicit_invocation", value: false },
        })),
      },
      {
        id: "dead-skill:skill:cx-cfg",
        rule: "dead-skill",
        level: "cut",
        item: "skill:cx-cfg",
        where: [
          { machine: "desk", harness: "codex" },
          { machine: "laptop", harness: "codex" },
        ],
        evidence: { sessions: 40, days: 30, byModel: 0, byUser: 0 },
        savesTokens: { value: 200, basis: "estimated" },
        fixes: ["desk", "laptop"].map((machine) => ({
          machine,
          action: "set" as const,
          path: "~/.codex/config.toml",
          set: {
            key: 'skills.config[path="~/.codex/skills/cx-cfg/SKILL.md"].enabled',
            value: false,
          },
        })),
      },
      ...(["cx-yaml", "cx-cfg", "cx-keep"] as const).map((name) => ({
        id: `expensive-description:skill:${name}`,
        rule: "expensive-description" as const,
        level: "fix" as const,
        item: `skill:${name}`,
        where: [
          { machine: "desk", harness: "codex" },
          { machine: "laptop", harness: "codex" },
        ],
        evidence: { maxChars: 300, listedChars: 700 },
        savesTokens: { value: 100, basis: "estimated" as const },
        fixes: ["desk", "laptop"].map((machine) => ({
          machine,
          action: "shorten" as const,
          path: `~/.codex/skills/${name}/SKILL.md`,
        })),
      })),
    ];

    const overviewText = renderSummary(report);
    const briefText = renderSummary(report, { pagePath });
    const claudeDetail = renderSummary(report, { harness: "claude-code" });
    const codexDetail = renderSummary(report, { harness: "codex" });

    // Claude Code: foo (150) + over (200) + direct (175) + surviving foobar shorten (75) = 600/chat, 36.0k/month.
    // Codex: cx-yaml (150) + cx-cfg (200) + surviving cx-keep shorten (100) = 450/chat, 18.0k/month.
    // Total monthly: 54.0k.
    expect(briefText).toContain(
      "You can save 0.6k tokens per Claude Code chat and 0.5k per Codex chat; 54.0k a month.",
    );
    expect(overviewText).toContain("Claude Code");
    expect(overviewText).toContain("Codex");
    expect(claudeDetail).toContain("hide 2 skills never used in 30 days");
    expect(claudeDetail).toContain("make room for 1 skill listed without a description");
    expect(codexDetail).toContain("hide 2 skills never used in 30 days");
    expect(claudeDetail).toContain("~/.claude/skills/bundle/<name>");
    expect(overviewText).not.toContain("~/.claude/skills/bundle/<name>");
  });
});
