import {
  resolveConfig,
  shareableReport,
  type Finding,
  type Fix,
  type Report,
} from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import { doctorSummary } from "../src/doctor.ts";

const SECRET = "SENTINEL-acme-private";

const fix = (path: string, overrides: Partial<Fix> = {}): Fix => ({
  machine: `${SECRET}-box`,
  action: "remove",
  path,
  run: `rm -rf ${path} # ${SECRET}`,
  ...overrides,
});

const finding = (
  rule: string,
  item: string,
  fixes: Fix[],
  extra: Partial<Finding> = {},
): Finding => ({
  id: `${rule}:${item}`,
  rule,
  level: "cut",
  item,
  where: [{ machine: `${SECRET}-box`, harness: "claude-code" }],
  evidence: { [`${SECRET}-key`]: 1, sessions: 40 },
  savesTokens: { value: 100, basis: "estimated" },
  fixes,
  ...extra,
});

const line = (name: string) => ({
  item: `skill:${name}`,
  ref: { kind: "skill" as const, name },
  scope: "project" as const,
  managedBy: "hand" as const,
  machines: [`${SECRET}-box`],
  path: `/work/${SECRET}/.claude/skills/${name}`,
  chars: { listed: 400, body: 1000 },
  tokens: { value: 100, basis: "estimated" as const },
  exposure: { sessions: 40, share: 1, bare: 0 },
  use: { byModel: 0, byUser: 0 },
  description: `${SECRET} description`,
});

const project = `/work/${SECRET}/.claude/skills/a`;

const report = (): Report => ({
  schema: 1,
  tool: "loadsheet@1.2.3",
  generatedAt: "2026-12-01T00:00:00.000Z",
  mode: "local",
  machines: [
    { name: `${SECRET}-box`, reachable: true },
    { name: "lost", reachable: false, error: SECRET },
  ],
  window: ["2026-11-01", "2026-11-30"],
  config: resolveConfig({ ignore: [`skill:${SECRET}`] }),
  coverage: [
    {
      machine: `${SECRET}-box`,
      harness: "claude-code",
      installed: true,
      sessions: 40,
      versions: ["9.9.9"],
      signals: {
        listing: "exact",
        modelUse: "exact",
        userUse: "none",
        instructions: "inferred",
        mcp: "exact",
        tokens: "exact",
        usage: "none",
        cacheTtl: "none",
        turns: "none",
        hours: "none",
        tools: "none",
        limits: "none",
      },
    },
  ],
  sheet: [
    {
      harness: "claude-code",
      sessions: 40,
      lines: [line("a"), line("b")],
    },
  ],
  findings: [
    // Two rules whose fixes share one edit, and one item both save: counted once.
    finding("dead-skill", "skill:a", [fix(project)]),
    finding("manual-only", "skill:a", [fix(project)]),
    finding("dead-skill", "skill:b", [
      fix(`${line("b").path}/SKILL.md`, { action: "hide-from-model" }),
    ]),
    finding("heavy-instructions", "instructions:x", [], { level: "fix", savesTokens: undefined }),
    finding(
      `${SECRET}-rule`,
      "skill:z",
      [fix("/z", { action: `${SECRET}-action` as Fix["action"] })],
      {
        level: `${SECRET}-level` as Finding["level"],
      },
    ),
  ],
  skipped: [
    { rule: "cache-ttl", harness: "claude-code", reason: "missing-signal", missing: ["cacheTtl"] },
    { rule: "cache-off", harness: "claude-code", reason: "not-enough-data" },
    { rule: `${SECRET}-rule`, harness: SECRET, reason: "not-enough-data" },
  ],
  usage: { projects: [{ key: `~/${SECRET}`, sessions: 1 }] } as unknown as Report["usage"],
});

describe("shareableReport", () => {
  it("keeps a project-scoped fix path and command, which is why doctorSummary exists", () => {
    const text = JSON.stringify(shareableReport(report()));
    expect(text).toContain(project);
    expect(text).toContain(`rm -rf ${project}`);
  });
});

describe("doctorSummary", () => {
  it("counts findings, distinct fixes, savings and coverage by allowlisted keys", () => {
    const summary = doctorSummary(report());
    expect(summary).toEqual({
      findings: {
        total: 5,
        byLevel: { cut: 3, fix: 1, info: 0 },
        byRule: { "dead-skill": 2, "manual-only": 1, "heavy-instructions": 1 },
        unknownRules: 1,
      },
      fixes: {
        references: 4,
        distinct: 3,
        byAction: { remove: 1, "hide-from-model": 1, shorten: 0, dedupe: 0, set: 0 },
        unknownActions: 1,
      },
      savings: { tokensPerChat: 200 },
      coverage: {
        machines: { read: 1, unread: 1 },
        harnesses: 1,
        signals: {
          listing: { exact: 1, inferred: 0, none: 0 },
          modelUse: { exact: 1, inferred: 0, none: 0 },
          userUse: { exact: 0, inferred: 0, none: 1 },
          instructions: { exact: 0, inferred: 1, none: 0 },
          mcp: { exact: 1, inferred: 0, none: 0 },
          tokens: { exact: 1, inferred: 0, none: 0 },
          usage: { exact: 0, inferred: 0, none: 1 },
          cacheTtl: { exact: 0, inferred: 0, none: 1 },
          turns: { exact: 0, inferred: 0, none: 1 },
          hours: { exact: 0, inferred: 0, none: 1 },
          tools: { exact: 0, inferred: 0, none: 1 },
          limits: { exact: 0, inferred: 0, none: 1 },
        },
      },
      skipped: {
        byReason: { "missing-signal": 1, "not-enough-data": 2 },
        byRule: { "cache-ttl": 1, "cache-off": 1 },
        unknownRules: 1,
      },
    });
  });

  it("lets no identifier, path, command, title, key or usage through", () => {
    const text = JSON.stringify(doctorSummary(report()));
    for (const leak of [SECRET, "/work", "rm -rf", "9.9.9", "claude-code", "skill:", "~/"])
      expect(text).not.toContain(leak);
  });

  it("does not claim savings on every machine for a single removal", () => {
    const input = report();
    input.sheet[0]!.lines[0]!.machines.push("second");
    input.findings = [finding("harness-mismatch", "skill:a", [fix(project)])];
    expect(doctorSummary(input).savings.tokensPerChat).toBe(0);
  });

  it.each([
    { firstListed: 20, tokens: 0 },
    { firstListed: 500, tokens: 50 },
  ])(
    "uses the smallest shortening saving ($firstListed chars on the first install)",
    ({ firstListed, tokens }) => {
      const input = report();
      input.mode = "fleet";
      const first = `${SECRET}-box`;
      const second = "second";
      input.machines.push({ name: second, reachable: true });
      const secondPath = "/other/.claude/skills/a";
      const line = input.sheet[0]!.lines[0]!;
      line.machines = [first, second];
      line.chars.listed = 800;
      line.tokens.value = 200;
      line.listings = [
        { machine: first, path: project, scope: "project", listed: firstListed },
        { machine: second, path: secondPath, scope: "project", listed: 800 },
      ];
      const affected = line.listings.filter(({ listed }) => listed > 300);
      input.findings = [
        finding(
          "expensive-description",
          line.item,
          affected.map(({ machine, path }) => ({
            machine,
            path: `${path}/SKILL.md`,
            action: "shorten",
          })),
          {
            level: "fix",
            where: affected.map(({ machine }) => ({ machine, harness: "claude-code" })),
            evidence: { maxChars: 300, listedChars: 800 },
            savesTokens: { value: 125, basis: "estimated" },
          },
        ),
      ];
      expect(doctorSummary(input).savings.tokensPerChat).toBe(tokens);
    },
  );

  it("combines removal and shortening before taking the smallest install saving", () => {
    const input = report();
    input.mode = "fleet";
    const first = input.machines[0]!.name;
    const second = "second";
    const secondPath = "/other/.claude/skills/a";
    input.machines.push({ name: second, reachable: true });
    const skill = input.sheet[0]!.lines[0]!;
    skill.machines.push(second);
    skill.chars.listed = 800;
    skill.tokens.value = 200;
    skill.listings = [
      { machine: first, path: project, scope: "project", listed: 200 },
      { machine: second, path: secondPath, scope: "project", listed: 800 },
    ];
    input.findings = [
      finding("harness-mismatch", skill.item, [fix(project)]),
      finding(
        "expensive-description",
        skill.item,
        [{ machine: second, path: `${secondPath}/SKILL.md`, action: "shorten" }],
        {
          level: "fix",
          where: [{ machine: second, harness: "claude-code" }],
          evidence: { maxChars: 300, listedChars: 800 },
        },
      ),
    ];
    expect(doctorSummary(input).savings.tokensPerChat).toBe(50);
  });

  it("counts installed harnesses separately from coverage of missing ones", () => {
    const input = report();
    input.coverage.push({ ...input.coverage[0]!, harness: "codex", installed: false });
    const { coverage } = doctorSummary(input);
    expect(coverage.harnesses).toBe(1);
    expect(coverage.signals.listing.exact).toBe(2);
  });

  it("counts the same setting once regardless of key order", () => {
    const fixes = [
      fix(project, { action: "set", set: { key: "key", value: false } }),
      fix(project, { action: "set", set: { value: false, key: "key" } }),
    ];
    const summary = doctorSummary({ findings: [finding("cache-off", "skill:a", fixes)] });
    expect(summary.fixes.distinct).toBe(1);
  });

  it("distinguishes commands and typed settings even on a crowded target", () => {
    const target: Fix = { action: "set", path: "settings.json" };
    const edits: Fix[] = [
      target,
      { ...target, run: "" },
      ...[true, "true", false, "false", 0, "0", "", "a|b"].map((value) => ({
        ...target,
        set: { key: "key", value },
      })),
      { ...target, run: "x|y", set: { key: "z", value: 1 } },
      { ...target, run: "x", set: { key: "y|z", value: 1 } },
      { ...target, machine: "" },
      { ...target, machine: "box|set", path: "file" },
      { ...target, machine: "box", path: "set|file" },
    ];
    const fixes = edits.flatMap((edit) => [edit, { ...edit }]).concat(edits);
    const summary = doctorSummary({ findings: [finding("cache-off", "skill:a", fixes)] });
    expect(summary.fixes).toMatchObject({
      references: fixes.length,
      distinct: edits.length,
      byAction: { set: edits.length },
    });
  });

  it("counts a finding with no fixes without claiming savings", () => {
    const input = report();
    input.findings = input.findings.filter((f) => f.fixes.length === 0);
    expect(doctorSummary(input).fixes).toMatchObject({ references: 0, distinct: 0 });
    input.findings = [finding("dead-skill", "skill:a", []), finding("manual-only", "skill:a", [])];
    expect(doctorSummary(input).savings.tokensPerChat).toBe(0);
  });

  it("summarises empty and partial input without throwing", () => {
    const empty = doctorSummary({});
    expect(empty.findings).toEqual({
      total: 0,
      byLevel: { cut: 0, fix: 0, info: 0 },
      byRule: {},
      unknownRules: 0,
    });
    expect(empty.savings.tokensPerChat).toBe(0);
    expect(empty.coverage.harnesses).toBe(0);
    const partial = doctorSummary({ findings: report().findings });
    expect(partial.findings.total).toBe(5);
    expect(partial.coverage.machines).toEqual({ read: 0, unread: 0 });
  });

  it("does not change its input", () => {
    const input = report();
    const before = structuredClone(input);
    doctorSummary(input);
    expect(input).toEqual(before);
  });
});
