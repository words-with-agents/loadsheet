import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import formats from "ajv-formats";
import * as v from "valibot";
import { format } from "vite-plus/fmt";
import { describe, expect, it } from "vite-plus/test";
import {
  defaultConfig,
  joinRuns,
  orgOf,
  parseConfig,
  parseId,
  parseReport,
  parseScan,
  refId,
  ReportSchema,
  resolveConfig,
  retainUsageAgents,
  RULES,
  SchemaError,
  shareableReport,
  type Report,
  type Scan,
} from "../src/index.ts";
import { isCalendarDay } from "../src/schemas.ts";
import { jsonSchemas } from "./json-schema.ts";

const read = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const example = (name: string) => read(`../../../examples/${name}`);
const committed = (name: string) => read(`../schema/${name}`);
const clone = <T>(value: T): T => structuredClone(value);

// strictRequired would reject `required` in a condition, away from the object's own properties.
const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false });
formats.default(ajv);
const validators = new Map(
  ["report.v1.json", "scan.v1.json", "config.v1.json"].map((file) => [
    file,
    ajv.compile(committed(file) as object),
  ]),
);

it("keeps v1 agent types required while allowing untyped nodes in ancestry", () => {
  const { usage: original, ...scan } = parseScan(example("scan.example.json"));
  const node = { harness: "codex", id: "thread", agent: "child" };
  const usage = {
    sessions: [],
    tokens: [],
    ...original,
    agents: [{ ...node, type: "worker" }],
    agentTree: [
      { ...node, parent: "opener" },
      { ...node, agent: "opener" },
    ],
  };
  expect(parseScan({ ...scan, usage }).usage?.agentTree).toEqual(usage.agentTree);
  expect(validators.get("scan.v1.json")!({ ...scan, usage })).toBe(true);
  expect(() => parseScan({ ...scan, usage: { ...usage, agents: [node] } })).toThrow(/type/u);
});

describe.each([
  ["report.example.json", "report.v1.json", parseReport],
  ["report.pack.example.json", "report.v1.json", parseReport],
  ["scan.example.json", "scan.v1.json", parseScan],
  ["loadsheet.config.example.json", "config.v1.json", parseConfig],
] as const)("examples/%s", (name, schemaFile, parse) => {
  it("parses", () => {
    expect(() => parse(example(name))).not.toThrow();
  });

  it(`validates against ${schemaFile}`, () => {
    const validate = validators.get(schemaFile)!;
    const valid = validate(example(name));
    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
  });
});

describe("JSON Schema files", () => {
  // `vp test schema -u` rewrites the files after a change to src/schemas.ts. They are formatted
  // here, with the formatter `vp fmt` runs, so that the committed bytes pass `vp check` too.
  it.each(Object.entries(jsonSchemas()))("%s matches the valibot schemas", async (name, schema) => {
    const { code, errors } = await format(name, JSON.stringify(schema, null, 2));
    expect(errors).toEqual([]);
    await expect(code).toMatchFileSnapshot(`../schema/${name}`);
  });

  it("describe every field with a doc comment from types.ts", () => {
    const types = readFileSync(new URL("../src/types.ts", import.meta.url), "utf8").replace(
      /\s+/g,
      " ",
    );
    const descriptions = new Set<string>();
    const collect = (node: unknown) => {
      if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "description" && typeof value === "string") descriptions.add(value);
          else collect(value);
        }
      }
    };
    Object.values(jsonSchemas()).forEach(collect);
    const missing = [...descriptions].filter((text) => !types.includes(text));
    expect(missing).toEqual([]);
  });

  it("forbid unknown keys in a config and allow them in a Report", () => {
    expect(committed("config.v1.json")).toMatchObject({ additionalProperties: false });
    expect(committed("report.v1.json")).not.toHaveProperty("additionalProperties");
  });
});

const fleet = () => clone(example("report.example.json")) as Report;
const issuesOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SchemaError);
    return (error as SchemaError).issues;
  }
  throw new Error("expected a SchemaError");
};

describe("parsing", () => {
  it("rejects a document from a newer loadsheet with only that reason", () => {
    const report = { ...fleet(), schema: 2, sheet: "changed shape" };
    expect(() => parseReport(report)).toThrow(/written by a newer loadsheet \(schema 2\)/);
    expect(issuesOf(() => parseReport(report))).toHaveLength(1);
    expect(() => parseScan({ schema: 3 })).toThrow(/newer loadsheet/);
  });

  it.each([
    "/home/ada/.claude/skills/x",
    "/Users/ada/.claude/skills/x",
    "/var/home/ada/.claude/skills/x",
    "//home/ada/.claude/skills/x",
    "/./home/ada/.claude/skills/x",
    "/var//home/ada/.claude/skills/x",
    "/root/.codex/skills/x",
    "/root",
    "C:\\Users\\ada\\x",
    "D:/./uSeRs\\ada/x",
    "D:\\Documents and Settings\\ada\\x",
  ])("rejects the absolute home path %s in Item.path and Fix.path", (path) => {
    const scan = clone(example("scan.example.json")) as { items: { path: string }[] };
    scan.items[0]!.path = path;
    expect(issuesOf(() => parseScan(scan))).toContainEqual({
      path: "$.items[0].path",
      message: expect.stringMatching(/not an absolute home path/),
    });

    const report = fleet();
    report.findings[0]!.fixes[0]!.path = path;
    expect(issuesOf(() => parseReport(report)).map((issue) => issue.path)).toEqual([
      "$.findings[0].fixes[0].path",
    ]);
  });

  it.each(["/srv/app/.claude/skills/x", "D:/Portable/user-data/User/mcp.json"])(
    "accepts an external inventory path: %s",
    (path) => {
      const scan = clone(example("scan.example.json")) as { items: { path: string }[] };
      scan.items[0]!.path = path;
      expect(() => parseScan(scan)).not.toThrow();
    },
  );

  it("rejects an absolute home path in a name, an id and a pack", () => {
    const scan = clone(example("scan.example.json")) as Scan;
    const item = scan.items.find((entry) => entry.ref.kind === "instructions")!;
    const index = scan.items.indexOf(item);
    item.ref.name = "/home/ada/work/infra/CLAUDE.md";
    item.id = `instructions:${item.ref.name}`;
    item.pack = "/Users/ada/skills";
    scan.cells[0]!.item = "instructions:/root/CLAUDE.md";
    expect(issuesOf(() => parseScan(scan)).map((issue) => issue.path)).toEqual([
      `$.items[${index}].id`,
      `$.items[${index}].ref.name`,
      `$.items[${index}].pack`,
      "$.cells[0].item",
    ]);
  });

  it("keeps a one-letter plugin prefix and a name that only mentions home", () => {
    for (const name of ["x:deploy", "home/notes", "rooted"]) {
      expect(() => parseConfig({ ignore: [`skill:${name}`] })).not.toThrow();
    }
  });

  it("takes a description on a skill or subagent only, in a Scan and on a line", () => {
    const scan = clone(example("scan.example.json")) as Scan;
    expect(scan.items.some((item) => item.description !== undefined)).toBe(true);
    expect(validators.get("scan.v1.json")!(scan)).toBe(true);
    scan.items[0]!.description = "Use when the deploy fails.";
    expect(issuesOf(() => parseScan(scan))).toEqual([
      { path: "$.items[0]", message: "only a skill or subagent carries a description" },
    ]);

    const report = fleet();
    expect(report.sheet[0]!.lines.some((line) => line.description !== undefined)).toBe(true);
    report.sheet[0]!.lines[0]!.description = "Use when the deploy fails.";
    expect(issuesOf(() => parseReport(report))).toEqual([
      {
        path: "$.sheet[0].lines[0]",
        message: "only a skill or subagent line carries a description",
      },
    ]);
  });

  it("reads a Scan and a Report without usage or settings", () => {
    const scan = clone(example("scan.example.json")) as Scan;
    const report = fleet();
    for (const doc of [scan, report]) {
      delete doc.usage;
      for (const row of doc.coverage) delete row.settings;
    }
    expect(validators.get("scan.v1.json")!(scan)).toBe(true);
    expect(validators.get("report.v1.json")!(report)).toBe(true);
    for (const parsed of [parseScan(scan), parseReport(report)])
      expect("usage" in parsed).toBe(false);
  });

  it("reads usage and settings as the examples write them", () => {
    const scan = clone(example("scan.example.json")) as Scan;
    const report = fleet();
    expect(parseScan(scan).usage).toEqual(scan.usage);
    expect(parseReport(report).usage).toEqual(report.usage);
    expect(scan.usage!.sessions.length && scan.usage!.tokens.length).toBeTruthy();
    expect(parseScan(scan).coverage.find((row) => row.settings)?.settings).toEqual(
      scan.coverage.find((row) => row.settings)!.settings,
    );
  });

  it.each(["/home/ada/work/web", "/Users/ada/web", "/root/web", "C:\\Users\\ada\\web"])(
    "rejects the absolute home path %s as a usage project",
    (path) => {
      const scan = clone(example("scan.example.json")) as Scan;
      scan.usage!.sessions[0]!.project = path;
      scan.usage!.tokens[0]!.project = path;
      expect(issuesOf(() => parseScan(scan)).map((issue) => issue.path)).toEqual([
        "$.usage.sessions[0].project",
        "$.usage.tokens[0].project",
      ]);
      expect(validators.get("scan.v1.json")!(scan)).toBe(false);
    },
  );

  it.each(["acme/web", "~/notes", "~", "/srv/app", "unknown"])(
    "takes %s as a usage project",
    (path) => {
      const scan = clone(example("scan.example.json")) as Scan;
      scan.usage!.sessions[0]!.project = path;
      expect(parseScan(scan).usage!.sessions[0]!.project).toBe(path);
      expect(validators.get("scan.v1.json")!(scan)).toBe(true);
    },
  );

  it("a token cell with only unsplit validates", () => {
    const scan = clone(example("scan.example.json")) as Scan;
    const cell = {
      ...scan.usage!.tokens[0]!,
      requests: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      cacheRewrite: 0,
      unsplit: 1_234_567,
    };
    scan.usage!.tokens = [cell];
    expect(parseScan(scan).usage!.tokens).toEqual([cell]);
    expect(validators.get("scan.v1.json")!(scan)).toBe(true);
    scan.usage!.tokens = [{ ...cell, unsplit: -1 }];
    expect(issuesOf(() => parseScan(scan)).map((issue) => issue.path)).toEqual([
      "$.usage.tokens[0].unsplit",
    ]);
    expect(validators.get("scan.v1.json")!(scan)).toBe(false);
  });

  it("rejects a usage part above its whole, a thread it does not know and a store path", () => {
    const scan = clone(example("scan.example.json")) as Scan;
    const tokens = scan.usage!.tokens[0]!;
    tokens.reasoning = tokens.output + 1;
    tokens.cacheWrite1h = tokens.cacheWrite;
    const sessions = scan.usage!.sessions[0]!;
    sessions.compacted = sessions.compactions + 1;
    (scan.usage!.sessions[1] as { thread: string }).thread = "side";
    scan.coverage[0]!.unread = ["/home/ada/.local/share/opencode/opencode.db"];
    expect(issuesOf(() => parseScan(scan)).map((issue) => issue.message)).toEqual(
      expect.arrayContaining([
        "reasoning must not exceed output",
        "cacheWrite5m and cacheWrite1h must not exceed cacheWrite",
        "compacted must not exceed compactions",
        expect.stringMatching(/store name/),
      ]),
    );
    expect(issuesOf(() => parseScan(scan)).map((issue) => issue.path)).toContain(
      "$.usage.sessions[1].thread",
    );
  });

  it("shares a Report without usage, so no project name leaves the user's machines", () => {
    const report = fleet();
    const backfill = [
      { store: "codex-state", firstDay: "2026-11-20", lastDay: "2026-11-21", sessions: 2 },
    ] as const;
    report.coverage[0]!.backfill = [...backfill];
    expect(report.usage).toBeDefined();
    const shared = shareableReport(report);
    expect("usage" in shared).toBe(false);
    expect(shared.coverage.some((row) => "backfill" in row)).toBe(false);
    expect(report.coverage[0]!.backfill).toEqual(backfill);
    expect(JSON.stringify(shared)).not.toContain("acme/web");
    expect(report.usage).toBeDefined();
    expect(validators.get("report.v1.json")!(shared)).toBe(true);
  });

  it("shares a Report without auto memory, its findings or the config's ignores of it", () => {
    const report = fleet();
    report.config.ignore = ["memory:~-work-monorepo", "skill:legacy"];
    expect(JSON.stringify(report)).toContain("work-monorepo");
    const shared = shareableReport(report);
    expect(JSON.stringify(shared)).not.toContain("work-monorepo");
    expect(shared.config.ignore).toEqual(["skill:legacy"]);
    expect(report.config.ignore).toEqual(["memory:~-work-monorepo", "skill:legacy"]);
    expect(validators.get("report.v1.json")!(shared)).toBe(true);
  });

  it("shares a Report without any description and leaves the original as it was", () => {
    const report = fleet();
    const shared = shareableReport(report);
    expect(shared.sheet.flatMap((sheet) => sheet.lines).some((line) => "description" in line)).toBe(
      false,
    );
    expect(report.sheet[0]!.lines.some((line) => line.description !== undefined)).toBe(true);
    expect(parseReport(shared)).toEqual(shared);
    expect(validators.get("report.v1.json")!(shared)).toBe(true);
  });

  it("rejects a set fix with nothing to set and a fix without a machine outside pack mode", () => {
    const report = fleet();
    const fix = report.findings.flatMap((finding) => finding.fixes).find((entry) => entry.set)!;
    delete fix.set;
    expect(issuesOf(() => parseReport(report)).map((issue) => issue.message)).toEqual([
      "set and hide-from-model need set or run",
    ]);
    expect(validators.get("report.v1.json")!(report)).toBe(false);

    const other = fleet();
    delete other.findings[0]!.fixes[0]!.machine;
    expect(issuesOf(() => parseReport(other))).toEqual([
      { path: "$.findings", message: "outside pack mode every fix names its machine" },
    ]);
    expect(validators.get("report.v1.json")!(other)).toBe(false);
  });

  it("rejects a timestamp on a day that does not exist", () => {
    const report = fleet();
    report.generatedAt = "2026-02-30T00:00:00Z";
    expect(issuesOf(() => parseReport(report))).toEqual([
      { path: "$.generatedAt", message: "must be a real calendar day" },
    ]);
  });

  it("rejects an activity time no Date can hold", () => {
    const report = fleet();
    const cell = { harness: "codex", id: "a", via: "cli", project: "p", model: "m" };
    report.usage = { sessions: [], tokens: [], activity: [{ ...cell, runs: [0, 8.64e12, 1] }] };
    expect(() => parseReport(report)).not.toThrow();
    report.usage.activity![0]!.runs[1] = 8.64e12 + 1;
    expect(() => parseReport(report)).toThrow();
    expect(validators.get("report.v1.json")!(report)).toBe(false);
  });

  it("reads a finding and a skipped rule from a rule it does not know", () => {
    const report = fleet();
    report.findings[0] = { ...report.findings[0]!, id: "stale-hook:skill:x", rule: "stale-hook" };
    report.skipped.push({ rule: "stale-hook", harness: "codex", reason: "not-enough-data" });
    expect(() => parseReport(report)).not.toThrow();
    expect(validators.get("report.v1.json")!(report)).toBe(true);

    report.findings[0] = { ...report.findings[0]!, id: "/root/private:x", rule: "/root/private" };
    expect(issuesOf(() => parseReport(report)).map((issue) => issue.path)).toEqual([
      "$.findings[0].id",
      "$.findings[0].rule",
    ]);
    expect(validators.get("report.v1.json")!(report)).toBe(false);
  });

  it.each(["dead-pack:/Users/ada/skills", "dead-skill:skill:C:\\Users\\ada\\x"])(
    "rejects a home path in the finding id %s",
    (id) => {
      const report = fleet();
      const rule = id.split(":")[0]!;
      report.findings[0] = { ...report.findings[0]!, id, rule };
      expect(validators.get("report.v1.json")!(report)).toBe(false);
      expect(issuesOf(() => parseReport(report)).map((issue) => issue.path)).toEqual([
        "$.findings[0].id",
      ]);
    },
  );

  it.each(["2026-13-01", "2026-02-30", "26-11-01", "2026-11-01T00:00:00Z"])(
    "rejects the day %s",
    (day) => {
      const report = fleet();
      report.window[1] = day;
      expect(issuesOf(() => parseReport(report)).map((issue) => issue.path)).toContain(
        "$.window[1]",
      );
    },
  );

  it("rejects a count of bare sessions above the sessions", () => {
    const report = fleet();
    const exposure = report.sheet[0]!.lines[0]!.exposure;
    exposure.bare = exposure.sessions + 1;
    expect(issuesOf(() => parseReport(report))).toContainEqual({
      path: "$.sheet[0].lines[0].exposure",
      message: "bare must not exceed sessions",
    });
  });

  it("keeps unknown keys on a Report", () => {
    const report = { ...fleet(), addedLater: { x: 1 } };
    report.sheet[0]!.lines[0] = { ...report.sheet[0]!.lines[0]!, alsoNew: true } as never;
    const parsed = parseReport(report) as Report & Record<string, unknown>;
    expect(parsed.addedLater).toEqual({ x: 1 });
    expect(parsed.sheet[0]!.lines[0]).toHaveProperty("alsoNew", true);
  });

  it("rejects an unknown rule id in a config", () => {
    expect(issuesOf(() => parseConfig({ rules: { "dead-skils": false } }))).toEqual([
      { path: '$.rules["dead-skils"]', message: 'unknown key "dead-skils"' },
    ]);
  });

  it("rejects a filter that is not an entrypoint or a harness id", () => {
    expect(
      issuesOf(() =>
        parseConfig({
          via: { include: ["/home/someone/private"], exclude: ["claude-vscode", "a/b"] },
          harnesses: ["claude-code", "Claude Code"],
          ignore: [
            "mcp:@scope/server",
            "skill:/home/someone/private",
            "skill: /home/someone/private",
            "skill:\t/Users/someone/private",
          ],
        }),
      ).map((issue) => issue.path),
    ).toEqual([
      "$.harnesses[1]",
      "$.via.include[0]",
      "$.via.exclude[1]",
      "$.ignore[1]",
      "$.ignore[2]",
      "$.ignore[3]",
    ]);
    expect(() =>
      parseConfig({
        via: { include: ["sdk-ts", "codex_vscode", "Codex Desktop"] },
        ignore: [
          "skill:my skill",
          "skill:team/deploy",
          "instructions:~/.codex/AGENTS.md",
          "instructions:CLAUDE.md",
          "instructions:home/notes.md",
        ],
      }),
    ).not.toThrow();
  });

  it("rejects an unknown threshold and an unknown top-level key in a config", () => {
    expect(issuesOf(() => parseConfig({ rules: { "dead-skill": { minSesions: 3 } } }))).toEqual([
      { path: '$.rules["dead-skill"].minSesions', message: 'unknown key "minSesions"' },
    ]);
    expect(issuesOf(() => parseConfig({ windw: 14 })).map((issue) => issue.path)).toEqual([
      "$.windw",
    ]);
  });
});

describe("parseReport parity with Valibot", () => {
  const skill = {
    day: "2026-11-20",
    harness: "codex",
    via: "cli",
    project: "acme/web",
    thread: "main",
    item: "skill:review",
    calls: 2,
  };
  const activity = {
    harness: "codex",
    id: "thread",
    via: "cli",
    project: "acme/web",
    model: "model",
    runs: [100, 120, 2],
  };

  const expectIssues = (input: unknown) => {
    const result = v.safeParse(ReportSchema, input);
    if (result.success) throw new Error("expected invalid report");
    const expected = result.issues.map(({ message, path }) => ({
      path:
        "$" +
        path!.map(({ key }) => (typeof key === "number" ? `[${key}]` : `.${String(key)}`)).join(""),
      message,
    }));
    expect(issuesOf(() => parseReport(input))).toEqual(expected);
  };

  it("accepts every setting type and preserves optional fields in listings", () => {
    const report = fleet();
    const finding = report.findings[0]!;
    finding.fixes = ["", 0, false].map((value) => ({
      ...finding.fixes[0]!,
      set: { key: "setting", value },
    }));
    const listing = {
      machine: "laptop",
      scope: "user",
      path: "~/file",
      listed: 1,
      pack: undefined,
      extra: true,
    } as const;
    report.sheet[0]!.lines[0]!.listings = [listing];
    expect(parseReport(report)).toStrictEqual(v.parse(ReportSchema, report));
  });

  it.each([null, {}, Number.NaN])("rejects a setting value of %s", (value) => {
    const report = fleet();
    Object.assign(report.findings[0]!.fixes[0]!.set!, { value });
    expectIssues(report);
  });

  it("copies large skill and activity lists, including extra keys and optional agents", () => {
    const report = fleet();
    const skills = Array.from({ length: 5000 }, (_, calls) => ({ ...skill, calls }));
    const lanes = Array.from({ length: 5000 }, (_, i) =>
      i % 2 ? { ...activity, agent: String(i) } : activity,
    );
    const usage = {
      ...report.usage,
      skills: [...skills, { ...skill, extra: true }],
      activity: [...lanes, { ...activity, agent: undefined, extra: true }],
    };
    const input = { ...report, usage };
    const parsed = parseReport(input);
    expect(parsed).toStrictEqual(v.parse(ReportSchema, input));
    expect(parsed.usage!.activity![0]!.runs).not.toBe(activity.runs);
    expectIssues({
      ...input,
      usage: { ...usage, activity: [...lanes, { ...activity, runs: [1, 2, -1] }] },
    });
  });

  it("reports all errors in usage arrays, cells, fields and individual run values", () => {
    const report = fleet();
    for (const usage of [
      null,
      { sessions: [], tokens: [], skills: {}, activity: false },
      { sessions: [], tokens: [], skills: [null], activity: [null] },
      { sessions: [], tokens: [], skills: [{ ...skill, item: "mcp:bad" }] },
      { sessions: [], tokens: [], activity: [{ ...activity, agent: "" }] },
      { sessions: [], tokens: [], activity: [{ ...activity, runs: [1, 2] }] },
      {
        sessions: [],
        tokens: [],
        skills: [{ ...skill, item: "mcp:bad", project: "/home/ada", calls: -1 }],
        activity: [
          { ...activity, agent: "" },
          { ...activity, runs: [1, 2] },
          { ...activity, runs: [1.5, 8_640_000_000_001, -1] },
        ],
      },
    ])
      expectIssues({ ...report, usage });
  });
});

describe("joinRuns", () => {
  it("merges overlaps, ties and gaps of at most 300 seconds across lists", () => {
    expect(joinRuns()).toEqual([]);
    expect(joinRuns([1, 10, 3, 1, 20, 2], [], [10, 30, 2, 330, 340, 1, 641, 641, 1])).toEqual([
      1, 340, 8, 641, 641, 1,
    ]);
  });

  it("sorts the whole input when a later list starts earlier or a list is out of order", () => {
    const expected = [10, 50, 3, 500, 530, 4];
    expect(joinRuns([10, 30, 1, 500, 530, 4], [40, 50, 2])).toEqual(expected);
    expect(joinRuns([500, 530, 4, 40, 50, 2, 10, 30, 1])).toEqual(expected);
    expect(joinRuns([1000, 1200, 1, 1000, 100, 1])).toEqual([1000, 100, 1, 1000, 1200, 1]);
  });
});

it("retains active agents and their openers in tree order, including cycles and missing parents", () => {
  const root = { harness: "codex", id: "thread", agent: "a", parent: "b" };
  const child = { ...root, agent: "b", parent: "a" };
  const orphan = { ...root, agent: "c", parent: "missing" };
  const tree = [root, { ...root, id: "other" }, child, orphan];
  const agents = tree.map(({ harness, id, agent }) => ({ harness, id, agent, type: "worker" }));
  expect(retainUsageAgents(agents, tree, () => false)).toEqual({});
  expect(retainUsageAgents(agents, tree, (node) => node.agent !== "a")).toEqual({
    agents: [agents[0], agents[2], agents[3]],
    agentTree: [root, child, orphan, { harness: "codex", id: "thread", agent: "missing" }],
  });
});

it.each([
  ["owner/repo", "owner"],
  ["owner/", "owner"],
  ["~/work/site", "~/work"],
  ["~/", "~"],
  ["~//site", "~"],
  ["/abs/path", "/abs"],
  ["/abs/", "/abs"],
  ["/", "/"],
  ["unknown", "unknown"],
  ["", ""],
])("orgOf(%s) returns %s", (project, org) => {
  expect(orgOf(project)).toBe(org);
});

describe("resolveConfig", () => {
  it("resolves an empty config to the defaults", () => {
    expect(resolveConfig({})).toEqual(defaultConfig);
    expect(resolveConfig()).toEqual(defaultConfig);
  });

  it("turns a rule off and keeps its thresholds", () => {
    expect(resolveConfig({ rules: { "dead-skill": false } }).rules["dead-skill"]).toEqual({
      ...defaultConfig.rules["dead-skill"],
      enabled: false,
    });
  });

  it("merges a partial override over the defaults", () => {
    const resolved = resolveConfig(parseConfig(example("loadsheet.config.example.json")));
    expect(resolved.window).toBe(45);
    expect(resolved.via).toEqual({ include: [], exclude: ["t3code"] });
    expect(resolved.rules["dead-skill"]).toEqual({ enabled: true, minSessions: 40, minDays: 14 });
    expect(resolved.rules["short-history"].enabled).toBe(false);
    expect(resolved.rules["idle-mcp"]).toEqual(defaultConfig.rules["idle-mcp"]);
  });

  it("keeps the default of an option set to undefined", () => {
    const resolved = resolveConfig({ rules: { "dead-skill": { minDays: undefined } } });
    expect(resolved.rules["dead-skill"]).toEqual(defaultConfig.rules["dead-skill"]);
  });

  it("returns objects the caller may change without touching the defaults", () => {
    resolveConfig().rules["dead-skill"].minDays = 1;
    expect(defaultConfig.rules["dead-skill"].minDays).toBe(14);
  });
});

describe("ids", () => {
  it("round-trips a name that contains a colon", () => {
    const ref = { kind: "skill", name: "data-toolkit:csv-clean" } as const;
    expect(parseId(refId(ref))).toEqual(ref);
  });

  it.each(["skill", "skill:", "agent:x"])("rejects %s", (id) => {
    expect(() => parseId(id)).toThrow(/Invalid id/);
  });
});

describe("examples/report.example.json is coherent", () => {
  const report = parseReport(example("report.example.json"));
  const lines = report.sheet.flatMap((sheet) => sheet.lines);

  it("uses the default config, so its evidence can be checked against default thresholds", () => {
    expect(report.config).toEqual(defaultConfig);
  });

  it("has a finding for every rule, with item references where expected", () => {
    expect(new Set(report.findings.map((finding) => finding.rule))).toEqual(new Set(RULES));
    for (const finding of report.findings) {
      expect(RULES).toContain(finding.rule);
      // A project's memory is no line: it loads only in that project's sessions. Nor is a
      // subagent type a harness builds in, an unobserved skill, or a rejected skill.
      if (
        finding.item &&
        !finding.item.startsWith("memory:") &&
        finding.rule !== "oversized-subagent" &&
        finding.rule !== "dead-override" &&
        !(finding.rule === "unparsed-frontmatter" && finding.evidence.invalid)
      )
        expect(lines.map((line) => line.item)).toContain(finding.item);
      if (finding.pack) expect(lines.map((line) => line.pack)).toContain(finding.pack);
      // oversized-subagent judges a type on each model apart, so its id ends with the model.
      const model = finding.rule === "oversized-subagent" ? /@[^@]+$/u.exec(finding.id)![0] : "";
      expect(finding.id).toBe(
        `${finding.rule}:${finding.item ?? finding.pack ?? finding.where[0]!.harness}${model}${finding.via ? `:${finding.via}` : ""}`,
      );
    }
  });

  it("keeps a line seen in sessions but no longer installed, without scope, owner or path", () => {
    const gone = lines.filter((line) => !line.path);
    expect(gone.length).toBeGreaterThan(0);
    for (const line of gone) {
      expect(line.scope).toBeUndefined();
      expect(line.managedBy).toBeUndefined();
      expect(line.exposure.sessions).toBeGreaterThan(0);
      expect(report.findings.map((finding) => finding.item)).not.toContain(line.item);
    }
  });

  it("estimates each line's tokens from the characters every session pays", () => {
    for (const line of lines) {
      if (line.ref.kind === "instructions" || line.ref.kind === "mcp")
        expect(line.chars.body).toBe(0);
      expect(line.tokens.value, line.item).toBe(Math.round(line.chars.listed / 4));
    }
  });

  it("gives every line a share of its sheet's sessions", () => {
    for (const sheet of report.sheet) {
      for (const { exposure } of sheet.lines) {
        expect(exposure.share).toBeGreaterThanOrEqual(0);
        expect(exposure.share).toBeLessThanOrEqual(1);
        expect(exposure.share).toBeCloseTo(exposure.sessions / sheet.sessions, 3);
      }
    }
  });

  it("totals each sheet's sessions from its coverage", () => {
    for (const sheet of report.sheet) {
      const covered = report.coverage.filter((row) => row.harness === sheet.harness);
      expect(covered.reduce((sum, row) => sum + row.sessions, 0)).toBe(sheet.sessions);
    }
  });
});

describe("examples/report.pack.example.json reads no machine", () => {
  const report = parseReport(example("report.pack.example.json"));

  it.each(["D:/Profiles/Synthetic/private-pack", "D:\\Profiles\\Synthetic\\private-pack"])(
    "rejects an absolute drive path as the pack source: %s",
    (source) => {
      const pack = { ...report, source };
      expect(issuesOf(() => parseReport(pack)).map((issue) => issue.path)).toEqual(["$.source"]);
      expect(validators.get("report.v1.json")!(pack)).toBe(false);
    },
  );

  it.each(["public-pack", "https://github.com/example/public-pack"])(
    "accepts a public pack source: %s",
    (source) => {
      const pack = { ...report, source };
      expect(shareableReport(parseReport(pack)).source).toBe(source);
      expect(validators.get("report.v1.json")!(pack)).toBe(true);
    },
  );

  it("names no machine in machines, coverage, where or fixes", () => {
    expect(report.mode).toBe("pack");
    expect(report.machines).toEqual([]);
    expect(report.coverage).toEqual([]);
    for (const finding of report.findings) {
      expect(finding.where).toEqual([]);
      for (const fix of finding.fixes) expect(fix).not.toHaveProperty("machine");
    }
  });

  const fleetReport = fleet();
  it.each([
    ["machines", (pack: Report) => pack.machines.push(fleetReport.machines[0]!)],
    ["coverage", (pack: Report) => pack.coverage.push(fleetReport.coverage[0]!)],
    ["line machines", (pack: Report) => pack.sheet[0]!.lines[0]!.machines.push("desktop")],
    [
      "where",
      (pack: Report) => pack.findings[0]!.where.push({ machine: "desktop", harness: "codex" }),
    ],
    [
      "fix machine",
      (pack: Report) => Object.assign(pack.findings[0]!.fixes[0]!, { machine: "desktop" }),
    ],
  ] as const)("rejects machine data in %s", (_, addMachine) => {
    const pack = clone(report);
    addMachine(pack);
    expect(validators.get("report.v1.json")!(pack)).toBe(false);
    expect(() => parseReport(pack)).toThrow(SchemaError);
  });
});

describe("examples/scan.example.json is coherent", () => {
  const scan = parseScan(example("scan.example.json"));
  const key = (row: { day: string; harness: string; via: string }) =>
    `${row.day} ${row.harness} ${row.via}`;
  const sessions = new Map(scan.sessions.map((row) => [key(row), row.sessions]));

  it("has one sessions row per day, harness and entrypoint, inside the window", () => {
    expect(sessions.size).toBe(scan.sessions.length);
    const [first, last] = scan.window;
    for (const row of [...scan.sessions, ...scan.cells]) {
      expect(row.day >= first && row.day <= last, row.day).toBe(true);
    }
  });

  it("counts each cell's item among the items and its sessions within its sessions row", () => {
    const items = new Set(scan.items.map((item) => item.id));
    for (const cell of scan.cells) {
      expect(items, cell.item).toContain(cell.item);
      expect(sessions.get(key(cell)), key(cell)).toBeGreaterThanOrEqual(cell.sessions);
      expect(cell.bare).toBeLessThanOrEqual(cell.sessions);
    }
  });

  it("totals each coverage row from its harness's sessions rows", () => {
    for (const row of scan.coverage) {
      expect(row.machine).toBe(scan.machine);
      const total = scan.sessions
        .filter((cell) => cell.harness === row.harness)
        .reduce((sum, cell) => sum + cell.sessions, 0);
      expect(total, row.harness).toBe(row.sessions);
    }
  });

  it("covers every kind and both harnesses", () => {
    expect(new Set(scan.items.map((item) => item.ref.kind))).toEqual(
      new Set(["skill", "instructions", "mcp", "subagent"]),
    );
    expect(new Set(scan.items.flatMap((item) => item.harnesses))).toEqual(
      new Set(["claude-code", "codex"]),
    );
  });
});

describe("isCalendarDay", () => {
  it.each([
    "2000-02-29",
    "2024-02-29",
    "2400-02-29",
    "0000-02-29",
    "2026-01-31",
    "2026-02-28",
    "2026-04-30",
    "2026-12-31",
  ])("accepts valid calendar day %s", (day) => {
    expect(isCalendarDay(day)).toBe(true);
  });

  it.each([
    "1900-02-29",
    "2100-02-29",
    "2025-02-29",
    "2026-02-29",
    "2026-04-31",
    "2026-06-31",
    "2026-09-31",
    "2026-11-31",
    "2026-00-01",
    "2026-13-01",
    "2026-01-00",
    "2026-01-32",
    "",
    "2026-1-1",
    "2026/01/01",
    "2026-01-01T00:00:00Z",
    "2026-01-01 ",
    " 2026-01-01",
    "-001-01-01",
    "abcd-ef-gh",
    "٢٠٢٦-01-01",
  ])("rejects invalid calendar day %s", (day) => {
    expect(isCalendarDay(day)).toBe(false);
  });

  it("matches Date round-trip across >4,096 distinct days (past cache bound)", () => {
    for (let year = 2000; year <= 2015; year++) {
      const y = String(year).padStart(4, "0");
      for (let month = 1; month <= 12; month++) {
        const m = String(month).padStart(2, "0");
        for (let day = 1; day <= 31; day++) {
          const d = `${y}-${m}-${String(day).padStart(2, "0")}`;
          const parsed = new Date(`${d}T00:00:00Z`);
          const expected =
            !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
          expect(isCalendarDay(d), d).toBe(expected);
        }
      }
    }
  });
});

describe("parseScan keep vs strip", () => {
  const fullScan = () => {
    const scan = clone(example("scan.example.json")) as Record<string, unknown>;
    const usage = scan.usage as Record<string, unknown>;
    scan.rejectedSkills = [
      { harness: "claude-code", item: "skill:broken", path: "~/.claude/skills/broken" },
    ];
    (scan.coverage as Record<string, unknown>[])[0]!.backfill = [
      { store: "codex-state", firstDay: "2026-11-20", lastDay: "2026-11-21", sessions: 2 },
    ];
    (scan.items as Record<string, unknown>[]).push({
      id: "memory:~/work/app",
      ref: { kind: "memory", name: "~/work/app" },
      harnesses: ["claude-code"],
      scope: "project",
      managedBy: "hand",
      path: "~/.claude/projects/app/memory",
      digest: "0".repeat(64),
      chars: { listed: 100, body: 0 },
      modelInvocable: true,
      memory: {
        folderDigest: "a".repeat(64),
        lines: null,
        bytes: 100,
        files: 2,
        modified: "2026-11-21",
        stale: 0,
      },
      dated: { pressure: 1, scaffolds: 0, fossils: 0 },
    });
    usage.turns = [
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "cli",
        project: "acme/web",
        thread: "main",
        turns: 4,
        interrupted: 0,
        timed: 3,
        durationMs: 60000,
        toolCalls: 9,
        withSubagents: 1,
        longer: [3, 2, 1, 1, 0, 0, 0, 0, 0, 0],
        spoke: 3,
        yelled: 1,
        shouted: 1,
        swore: 0,
        thanked: 1,
      },
    ];
    usage.hours = [
      {
        day: "2026-11-21",
        hour: 9,
        harness: "claude-code",
        thread: "main",
        requests: 5,
        turns: 2,
        activeSeconds: 120,
      },
    ];
    usage.tools = [
      {
        day: "2026-11-21",
        harness: "claude-code",
        thread: "main",
        tool: "mcp:github",
        calls: 7,
        unattributedMcp: 1,
      },
    ];
    usage.skills = [
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "cli",
        project: "acme/web",
        thread: "main",
        item: "skill:commit-style",
        calls: 2,
      },
    ];
    usage.limits = [
      {
        day: "2026-11-21",
        harness: "codex",
        windowMinutes: 300,
        usedPercent: 45.5,
        at: 1763712000.25,
        resetsAt: 1763730000,
        peakUsedPercent: 72.5,
        reached: 1,
      },
    ];
    usage.threads = [
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "cli",
        project: "acme/web",
        id: "thread-1",
        requests: 5,
        tokens: 12000,
      },
    ];
    usage.titles = [{ harness: "claude-code", id: "thread-1", title: "Ship release" }];
    usage.pulls = [
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "t3code",
        project: "acme/web",
        model: "claude-opus-4-6",
        pulls: 2,
        merged: 1,
        closed: 0,
        open: 1,
        stale: 0,
        mergeSeconds: 1800,
        mergedIn1h: 1,
        mergedIn1d: 1,
        checked: 1,
        checkedMerged: 1,
        commits: 2,
        commitsAfterOpen: 0,
        oneShot: 1,
      },
    ];
    usage.activity = [
      {
        harness: "claude-code",
        id: "thread-1",
        via: "cli",
        agent: "agent-1",
        project: "acme/web",
        model: "claude-opus-4-6",
        runs: [1763712000, 1763712100, 3],
      },
    ];
    usage.agents = [{ harness: "claude-code", id: "thread-1", agent: "agent-1", type: "Explore" }];
    usage.agentTree = [
      { harness: "claude-code", id: "thread-1", agent: "agent-1", parent: "agent-0" },
      { harness: "claude-code", id: "thread-1", agent: "agent-0" },
    ];
    usage.subagents = [
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "cli",
        type: "Explore",
        model: "claude-sonnet-4-6",
        requests: 8,
        context: 240000,
      },
    ];
    usage.wakes = [
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "t3code",
        id: "thread-1",
        kind: "pull",
        wakes: 2,
      },
    ];
    usage.pullSpend = [
      {
        day: "2026-11-21",
        harness: "claude-code",
        via: "t3code",
        pulls: 1,
        joined: 1,
        tokens: 15000,
      },
    ];
    return scan;
  };

  it("strips unknown keys at every nesting level when strip is true, and retains them by default", () => {
    const clean = fullScan();
    delete clean.$schema;
    const dirty = clone(clean) as Record<string, unknown>;
    dirty.extraTop = "DROP";
    const cov0 = (dirty.coverage as Record<string, unknown>[])[0]!;
    cov0.extraCov = "DROP";
    (cov0.signals as Record<string, unknown>).extraSig = "DROP";
    (cov0.settings as Record<string, unknown>).extraSet = "DROP";
    (cov0.backfill as Record<string, unknown>[])[0]!.extraBackfill = "DROP";
    (dirty.rejectedSkills as Record<string, unknown>[])[0]!.extraRej = "DROP";
    const items = dirty.items as Record<string, unknown>[];
    const memItem = items.at(-1)!;
    memItem.extraItem = "DROP";
    (memItem.ref as Record<string, unknown>).extraRef = "DROP";
    (memItem.chars as Record<string, unknown>).extraChars = "DROP";
    (memItem.memory as Record<string, unknown>).extraMem = "DROP";
    (memItem.dated as Record<string, unknown>).extraDated = "DROP";
    (dirty.sessions as Record<string, unknown>[])[0]!.extraSess = "DROP";
    (dirty.cells as Record<string, unknown>[])[0]!.extraCell = "DROP";
    const usage = dirty.usage as Record<string, unknown>;
    usage.extraUsage = "DROP";
    for (const key of [
      "sessions",
      "tokens",
      "turns",
      "hours",
      "tools",
      "skills",
      "limits",
      "threads",
      "titles",
      "pulls",
      "activity",
      "agents",
      "agentTree",
      "subagents",
      "wakes",
      "pullSpend",
    ]) {
      (usage[key] as Record<string, unknown>[])[0]!.extraNested = "DROP";
    }

    const kept = parseScan(dirty);
    expect(JSON.stringify(kept)).toContain("DROP");
    expect((kept as unknown as Record<string, unknown>).extraTop).toBe("DROP");

    const stripped = parseScan(dirty, { strip: true });
    expect(JSON.stringify(stripped)).not.toContain("DROP");
    expect(stripped).toEqual(parseScan(clean, { strip: true }));
    expect(JSON.stringify(stripped)).toBe(JSON.stringify(parseScan(clean, { strip: true })));
  });

  it("produces exact SchemaError paths and messages for malformed inputs in both keep and strip modes", () => {
    const cases: Array<[string, (scan: Record<string, unknown>) => void, string, RegExp]> = [
      [
        "future schema version",
        (s) => {
          s.schema = 2;
        },
        "$.schema",
        /newer loadsheet/,
      ],
      [
        "invalid window day",
        (s) => {
          (s.window as string[])[1] = "2025-02-29";
        },
        "$.window[1]",
        /real calendar day/,
      ],
      [
        "sessions measured > sessions",
        (s) => {
          const row = (s.sessions as Record<string, number>[])[0]!;
          row.measured = row.sessions! + 1;
        },
        "$.sessions[0]",
        /measured must not exceed sessions/,
      ],
      [
        "cell bare > sessions",
        (s) => {
          const row = (s.cells as Record<string, number>[])[0]!;
          row.bare = row.sessions! + 1;
        },
        "$.cells[0]",
        /bare must not exceed sessions/,
      ],
      [
        "usage.sessions negative count",
        (s) => {
          const u = s.usage as Record<string, Record<string, unknown>[]>;
          u.sessions![0]!.sessions = -1;
        },
        "$.usage.sessions[0].sessions",
        />=0|minimum/i,
      ],
      [
        "usage.tokens cacheRewrite > cacheWrite",
        (s) => {
          const u = s.usage as Record<string, Record<string, number>[]>;
          u.tokens![0]!.cacheRewrite = u.tokens![0]!.cacheWrite! + 1;
        },
        "$.usage.tokens[0]",
        /cacheRewrite must not exceed cacheWrite/,
      ],
      [
        "usage.turns rising longer histogram",
        (s) => {
          const u = s.usage as Record<string, Record<string, unknown>[]>;
          u.turns![0]!.longer = [2, 3, 1, 0, 0, 0, 0, 0, 0, 0];
        },
        "$.usage.turns[0].longer",
        /must never rise/,
      ],
      [
        "usage.turns longer[0] > timed",
        (s) => {
          const u = s.usage as Record<string, Record<string, unknown>[]>;
          u.turns![0]!.longer = [99, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        },
        "$.usage.turns[0]",
        /longer\[0\] must not exceed timed/,
      ],
      [
        "usage.hours hour out of range",
        (s) => {
          const u = s.usage as Record<string, Record<string, unknown>[]>;
          u.hours![0]!.hour = 24;
        },
        "$.usage.hours[0].hour",
        /<=23|23/,
      ],
      [
        "usage.tools invalid tool name",
        (s) => {
          const u = s.usage as Record<string, Record<string, unknown>[]>;
          u.tools![0]!.tool = "bad tool/name";
        },
        "$.usage.tools[0].tool",
        /must be 1 to 64/,
      ],
      [
        "usage.threads float tokens",
        (s) => {
          const u = s.usage as Record<string, Record<string, unknown>[]>;
          u.threads![0]!.tokens = 12.5;
        },
        "$.usage.threads[0].tokens",
        /integer/,
      ],
      [
        "usage.activity runs not multiple of 3",
        (s) => {
          const u = s.usage as Record<string, Record<string, unknown>[]>;
          u.activity![0]!.runs = [1763712000, 1763712100];
        },
        "$.usage.activity[0].runs",
        /runs of three numbers/,
      ],
    ];

    for (const [label, mutate, expectedPath, expectedMessage] of cases) {
      const bad = fullScan();
      mutate(bad);
      const keepIssues = issuesOf(() => parseScan(bad));
      const stripIssues = issuesOf(() => parseScan(bad, { strip: true }));
      expect(stripIssues, label).toEqual(keepIssues);
      expect(keepIssues, label).toContainEqual({
        path: expectedPath,
        message: expect.stringMatching(expectedMessage),
      });
    }
  });

  it("handles undefined optional fields and __proto__ keys identically to valibot", () => {
    const scan = fullScan();
    delete scan.$schema;
    const tok0 = ((scan.usage as Record<string, unknown>).tokens as Record<string, unknown>[])[0]!;
    tok0.activeSeconds = undefined;

    const stripped = parseScan(scan, { strip: true });
    expect("activeSeconds" in stripped.usage!.tokens[0]!).toBe(false);

    const kept = parseScan(scan);
    expect("activeSeconds" in kept.usage!.tokens[0]!).toBe(true);
    expect(kept.usage!.tokens[0]!.activeSeconds).toBeUndefined();

    const withProto = JSON.parse(
      JSON.stringify(scan).replace(/^\{/u, '{"__proto__":{"polluted":1},'),
    ) as Record<string, unknown>;
    const strippedProto = parseScan(withProto, { strip: true }) as unknown as Record<
      string,
      unknown
    >;
    expect(Object.hasOwn(strippedProto, "__proto__")).toBe(false);
    expect(strippedProto.polluted).toBeUndefined();
    const keptProto = parseScan(withProto) as unknown as Record<string, unknown>;
    expect(Object.hasOwn(keptProto, "__proto__")).toBe(false);
    expect(keptProto.polluted).toBeUndefined();
  });

  it("matches valibot on Report fast-path cells, home-path rejections, and bad ids", () => {
    const valid = fleet();
    valid.sheet[0]!.lines[0]!.listings = [
      { machine: "laptop", scope: "user", path: "~/.claude/CLAUDE.md", listed: 120 },
      {
        machine: "server",
        scope: "plugin",
        path: "~/.claude/plugins/p/SKILL.md",
        listed: 80,
        pack: "acme/p",
      },
    ];
    valid.usage = {
      ...valid.usage!,
      titles: [{ harness: "claude-code", id: "thread-1", title: "Fix parser" }],
      agents: [{ harness: "claude-code", id: "thread-1", agent: "sub-1", type: "Explore" }],
      agentTree: [
        { harness: "claude-code", id: "thread-1", agent: "sub-1" },
        { harness: "claude-code", id: "thread-1", agent: "sub-2", parent: "sub-1" },
      ],
    };
    const fast = parseReport(valid);
    const valibot = v.parse(ReportSchema, valid);
    expect(fast).toEqual(valibot);

    for (const badPath of [
      "/home/alice/x",
      "/Users/bob/x",
      "/root/x",
      "C:\\Users\\bob\\x",
      "/var/home/a/x",
    ]) {
      const bad = clone(valid);
      bad.sheet[0]!.lines[0]!.path = badPath;
      expect(
        issuesOf(() => parseReport(bad)),
        badPath,
      ).toContainEqual({
        path: "$.sheet[0].lines[0].path",
        message: expect.stringMatching(/home directory/u),
      });
    }

    for (const badId of [
      "skill:/home/alice/x",
      "skill: /Users/bob/x",
      "skill:C:/foo",
      "unknown:foo",
      "skill:",
      "skill:foo\nbar",
      "skill:foo\u2028bar",
    ]) {
      const bad = clone(valid);
      bad.sheet[0]!.lines[0]!.item = badId as Report["sheet"][number]["lines"][number]["item"];
      expect(() => parseReport(bad), badId).toThrow(SchemaError);
    }

    const badExposure = clone(valid);
    badExposure.sheet[0]!.lines[0]!.exposure.bare =
      badExposure.sheet[0]!.lines[0]!.exposure.sessions + 1;
    expect(issuesOf(() => parseReport(badExposure))).toContainEqual({
      path: "$.sheet[0].lines[0].exposure",
      message: expect.stringMatching(/bare must not exceed sessions/u),
    });

    const badBasis = clone(valid);
    (badBasis.sheet[0]!.lines[0]!.tokens as { basis: string }).basis = "guessed";
    expect(issuesOf(() => parseReport(badBasis))).toContainEqual({
      path: "$.sheet[0].lines[0].tokens.basis",
      message: expect.any(String),
    });

    const badLastUsed = clone(valid);
    badLastUsed.sheet[0]!.lines[0]!.use.lastUsed = "2026-02-31";
    expect(issuesOf(() => parseReport(badLastUsed))).toContainEqual({
      path: "$.sheet[0].lines[0].use.lastUsed",
      message: expect.stringMatching(/calendar day/u),
    });
  });
});

it("keeps the first position of a repeated agent and follows its latest parent within its thread", () => {
  const root = { harness: "codex", id: "thread", agent: "root" };
  const child = { ...root, agent: "child", parent: "root" };
  const updated = { ...root, parent: "other" };
  const other = { ...root, agent: "other" };
  const agents = [root, other, { ...other, harness: "claude-code" }].map((node) => ({
    ...node,
    type: "worker",
  }));
  expect(
    retainUsageAgents(agents, [root, child, agents[2]!, updated], (node) => node === child),
  ).toEqual({
    agents: agents.slice(0, 2),
    agentTree: [updated, child, other],
  });
});
