import { readFileSync } from "node:fs";
import { parseReport, resolveConfig, type Item } from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import { packReport } from "../src/index.ts";

const item = (name: string, listed: number, body: number, extra: Partial<Item> = {}): Item => ({
  id: `skill:${name}`,
  ref: { kind: "skill", name },
  harnesses: ["claude-code"],
  scope: "user",
  pack: "acme/skills",
  managedBy: "skills",
  path: `skills/${name}`,
  digest: "0".repeat(64),
  chars: { listed, body },
  modelInvocable: true,
  description: `${name} description`,
  ...extra,
});

const items = [
  item("small", 101, 900),
  item("long", 410, 5000),
  item("manual", 0, 700, { modelInvocable: false }),
];
const now = new Date("2026-11-24T10:00:00.000Z");
const input = {
  items,
  harness: { id: "claude-code" },
  source: "https://github.com/acme/skills",
  config: resolveConfig(),
  now,
  tool: "loadsheet@0.0.1",
};

describe("packReport", () => {
  it("weighs every item with no usage and finds long descriptions", () => {
    const report = packReport(input);
    expect(parseReport(report)).toEqual(report);
    expect(report).toMatchObject({
      schema: 1,
      tool: "loadsheet@0.0.1",
      generatedAt: "2026-11-24T10:00:00.000Z",
      mode: "pack",
      source: "https://github.com/acme/skills",
      machines: [],
      window: ["2026-11-24", "2026-11-24"],
      coverage: [],
    });
    expect(report.sheet).toEqual([
      {
        harness: "claude-code",
        sessions: 0,
        lines: [
          {
            item: "skill:long",
            ref: { kind: "skill", name: "long" },
            scope: "user",
            pack: "acme/skills",
            managedBy: "skills",
            machines: [],
            path: "skills/long",
            chars: { listed: 410, body: 5000 },
            tokens: { value: 103, basis: "estimated" },
            exposure: { sessions: 0, share: 0, bare: 0 },
            use: { byModel: 0, byUser: 0 },
            description: "long description",
          },
          expect.objectContaining({
            item: "skill:small",
            tokens: { value: 25, basis: "estimated" },
          }),
          expect.objectContaining({
            item: "skill:manual",
            tokens: { value: 0, basis: "estimated" },
          }),
        ],
      },
    ]);
    expect(report.findings).toEqual([
      {
        id: "expensive-description:skill:long",
        rule: "expensive-description",
        level: "fix",
        item: "skill:long",
        where: [],
        evidence: { listedChars: 410, maxChars: 300 },
        savesTokens: { value: 28, basis: "estimated" },
        fixes: [{ action: "shorten", path: "skills/long/SKILL.md" }],
      },
    ]);
    expect(report.skipped).toEqual([
      {
        rule: "invisible-skill",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["listing"],
      },
      {
        rule: "dead-skill",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["listing", "modelUse", "userUse"],
      },
      {
        rule: "manual-only",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["modelUse", "userUse"],
      },
      {
        rule: "dead-pack",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["listing", "modelUse", "userUse"],
      },
      { rule: "idle-mcp", harness: "claude-code", reason: "missing-signal", missing: ["mcp"] },
      { rule: "harness-mismatch", harness: "claude-code", reason: "not-enough-data" },
      { rule: "drift", harness: "claude-code", reason: "not-enough-data" },
      {
        rule: "short-history",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["listing"],
      },
      {
        rule: "cache-ttl",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["usage", "cacheTtl"],
      },
      {
        rule: "cache-off",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["usage", "cacheTtl"],
      },
      {
        rule: "heavy-skill",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["modelUse"],
      },
      {
        rule: "oversized-subagent",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["usage"],
      },
      {
        rule: "pull-waiting",
        harness: "claude-code",
        reason: "missing-signal",
        missing: ["usage"],
      },
    ]);
  });

  it("follows the config: a threshold, a disabled rule and an ignored item", () => {
    const tighter = packReport({
      ...input,
      config: resolveConfig({ rules: { "expensive-description": { maxChars: 100 } } }),
    });
    expect(tighter.findings.map((finding) => finding.item)).toEqual(["skill:long", "skill:small"]);
    const off = packReport({
      ...input,
      config: resolveConfig({ rules: { "expensive-description": false, "dead-skill": false } }),
    });
    expect(off.findings).toEqual([]);
    expect(off.skipped.map((skip) => skip.rule)).not.toContain("dead-skill");
    const ignored = packReport({ ...input, config: resolveConfig({ ignore: ["skill:long"] }) });
    expect(ignored.findings).toEqual([]);
  });

  it("counts dated patterns and missing references in a pack, with no machine", () => {
    const report = packReport({
      ...input,
      items: [
        item("old", 101, 900, {
          dated: { pressure: 1, scaffolds: 0, fossils: 2 },
          missingReferences: 3,
        }),
        item("fresh", 101, 900),
      ],
    });
    expect(report.findings.map(({ id, where, evidence }) => ({ id, where, evidence })))
      .toMatchInlineSnapshot(`
      [
        {
          "evidence": {
            "fossils": 2,
            "pressure": 1,
            "scaffolds": 0,
          },
          "id": "dated-prompt:skill:old",
          "where": [],
        },
        {
          "evidence": {
            "missing": 3,
          },
          "id": "missing-reference:skill:old",
          "where": [],
        },
      ]
    `);
  });

  it("finds a skill the pack installs twice, with no machine and no fix", () => {
    const deploy = (path: string, digest: string) =>
      item("kit:deploy", 120, 900, {
        managedBy: "plugin",
        scope: "plugin",
        pack: "kit",
        path,
        digest: digest.repeat(64),
      });
    const report = packReport({
      ...input,
      items: [deploy("commands/deploy.md", "a"), deploy("skills/deploy", "b")],
      config: resolveConfig({ rules: { "expensive-description": false } }),
    });
    expect(parseReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
    expect(report.findings).toEqual([
      {
        id: "duplicate:skill:kit:deploy",
        rule: "duplicate",
        level: "fix",
        item: "skill:kit:deploy",
        where: [],
        evidence: { copies: 2 },
        fixes: [],
      },
    ]);
  });

  it("indexes installs once for large packs with duplicates and expensive descriptions", () => {
    const many: Item[] = [];
    for (let i = 0; i < 200; i++) {
      many.push(item(`s-${i}`, i % 10 === 0 ? 420 : 120, 800));
    }
    many.push(item("s-0", 420, 800, { path: "alt/s-0", digest: "1".repeat(64) }));
    const report = packReport({ ...input, items: many });
    expect(report.sheet[0]!.lines).toHaveLength(201);
    expect(report.findings.filter((f) => f.rule === "duplicate")).toEqual([
      {
        id: "duplicate:skill:s-0",
        rule: "duplicate",
        level: "fix",
        item: "skill:s-0",
        where: [],
        evidence: { copies: 2 },
        fixes: [],
      },
    ]);
    expect(report.findings.filter((f) => f.rule === "expensive-description")).toHaveLength(20);
  });
});

describe("examples/report.pack.example.json", () => {
  it("is what packReport builds from its own lines", () => {
    const { $schema: _, ...json } = JSON.parse(
      readFileSync(new URL("../../../examples/report.pack.example.json", import.meta.url), "utf8"),
    );
    const example = parseReport(json);
    const report = packReport({
      items: example.sheet[0]!.lines.map((line) => ({
        id: line.item,
        ref: line.ref,
        harnesses: ["claude-code"],
        scope: line.scope!,
        pack: line.pack,
        managedBy: line.managedBy!,
        path: line.path!,
        digest: "0".repeat(64),
        chars: line.chars,
        modelInvocable: true,
        description: line.description,
      })),
      harness: { id: "claude-code" },
      source: example.source!,
      config: example.config,
      now: new Date(example.generatedAt),
      tool: example.tool,
    });
    expect(report).toEqual(example);
  });
});
