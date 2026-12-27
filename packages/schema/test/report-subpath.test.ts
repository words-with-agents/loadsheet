import { readFileSync } from "node:fs";
import { toJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { describe, expect, it, vi } from "vite-plus/test";
import { parser } from "../src/parser.ts";
import {
  parseReport as parseRootReport,
  ReportSchema as rootReportSchema,
  SchemaError as RootSchemaError,
  type Report,
} from "../src/index.ts";
import {
  ACTIVITY_SECONDS,
  joinRuns,
  orgOf,
  parseReport,
  parseReportDirect,
  ReportSchema,
  RULES,
  SchemaError,
  shareableReport,
  SIGNALS,
  TURN_LENGTH_SECONDS,
} from "../src/report.ts";

const parseDescribedReport = parser(() => rootReportSchema, "Report");
const read = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const example = (name: string) => read(`../../../examples/${name}`);
const clone = <T>(value: T): T => structuredClone(value);

const issuesOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SchemaError);
    expect(error).toBeInstanceOf(RootSchemaError);
    return (error as SchemaError).issues;
  }
  throw new Error("expected a SchemaError");
};

const hasDescriptionKey = (node: unknown): boolean => {
  if (Array.isArray(node)) return node.some(hasDescriptionKey);
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if ((key === "description" && typeof value === "string") || hasDescriptionKey(value)) {
        return true;
      }
    }
  }
  return false;
};

describe("@loadsheet/schema/report subpath", () => {
  it("matches the described schema on valid reports and retains unknown keys", () => {
    for (const file of ["report.example.json", "report.pack.example.json"]) {
      const raw = example(file) as Record<string, unknown>;
      const withExtra = { ...clone(raw), futureField: { ok: true } };
      const parsed = parseReport(withExtra);
      expect(parsed).toStrictEqual(v.parse(ReportSchema, withExtra));
      expect(parsed).toStrictEqual(v.parse(rootReportSchema, withExtra));
    }
  });

  it("matches the described schema diagnostics on invalid reports and newer schema versions", () => {
    const fleet = clone(example("report.example.json")) as Report;

    const newer = { ...clone(fleet), schema: 2, sheet: "changed shape" };
    expect(issuesOf(() => parseReport(newer))).toEqual(issuesOf(() => parseDescribedReport(newer)));
    expect(issuesOf(() => parseReport(newer))).toEqual([
      {
        path: "$.schema",
        message: "was written by a newer loadsheet (schema 2); update loadsheet to read it",
      },
    ]);

    const badPath = clone(fleet);
    badPath.findings[0]!.fixes[0]!.path = "/home/ada/.claude/skills/x";
    expect(issuesOf(() => parseReport(badPath))).toEqual(
      issuesOf(() => parseDescribedReport(badPath)),
    );

    const badExposure = clone(fleet);
    badExposure.sheet[0]!.lines[0]!.exposure.bare =
      badExposure.sheet[0]!.lines[0]!.exposure.sessions + 1;
    expect(issuesOf(() => parseReport(badExposure))).toEqual(
      issuesOf(() => parseDescribedReport(badExposure)),
    );

    const badDate = clone(fleet);
    badDate.sheet[0]!.lines[0]!.use.lastUsed = "2026-02-31";
    expect(issuesOf(() => parseReport(badDate))).toEqual(
      issuesOf(() => parseDescribedReport(badDate)),
    );

    const badPack = clone(example("report.pack.example.json")) as Report;
    badPack.machines = [{ name: "laptop", reachable: true }];
    expect(issuesOf(() => parseReport(badPack))).toEqual(
      issuesOf(() => parseDescribedReport(badPack)),
    );
  });

  it("strips JSON Schema descriptions from report ReportSchema while preserving them on root", () => {
    const browserJson = toJsonSchema(ReportSchema, {
      target: "draft-07",
      ignoreActions: ["check"],
    });
    const rootJson = toJsonSchema(rootReportSchema, {
      target: "draft-07",
      ignoreActions: ["check"],
    });
    expect(hasDescriptionKey(browserJson)).toBe(false);
    expect(hasDescriptionKey(rootJson)).toBe(true);
  });

  it("exports browser helpers and omits Scan/Config/description code from built dist/report.mjs", () => {
    const fleet = parseReport(example("report.example.json"));
    expect(shareableReport(fleet).usage).toBeUndefined();
    expect(orgOf("acme/web")).toBe("acme");
    expect(joinRuns([1, 10, 1], [20, 30, 2])).toEqual([1, 30, 3]);
    expect(ACTIVITY_SECONDS).toBe(3 * 24 * 60 * 60);
    expect(RULES.length).toBeGreaterThan(0);
    expect(SIGNALS.length).toBeGreaterThan(0);
    expect(TURN_LENGTH_SECONDS[0]).toBe(0);

    const distDir = new URL("../dist/", import.meta.url);
    const seen = new Set<string>();
    let combined = "";
    const collect = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const code = readFileSync(new URL(file, distDir), "utf8");
      combined += `\n${code}`;
      for (const match of code.matchAll(/from\s+["'](\.\/[^"']+)["']/g)) {
        collect(match[1]!);
      }
    };
    collect("report.mjs");

    const withoutComments = combined.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(withoutComments).not.toContain("One installed piece of context found on disk");
    expect(withoutComments).not.toContain("What loadsheet found: one sheet per harness");
    expect(withoutComments).not.toContain("User config file. Every field is optional.");
    expect(withoutComments).not.toContain("readScan");
    expect(withoutComments).not.toContain("parseScan");
    expect(withoutComments).not.toContain("parseConfig");
    expect(withoutComments).not.toContain("v.description");
    expect(withoutComments).not.toContain("v.strictObject");
  });

  it("defers Valibot schema construction until first use on both root and report entries", async () => {
    vi.resetModules();
    const parseSpy = vi.fn(v.safeParse);
    const looseSpy = vi.fn(v.looseObject);
    const strictSpy = vi.fn(v.strictObject);
    const descSpy = vi.fn(v.description);
    vi.doMock("valibot", async (importOriginal) => {
      const actual = await importOriginal<typeof import("valibot")>();
      return {
        ...actual,
        safeParse: parseSpy,
        looseObject: looseSpy,
        strictObject: strictSpy,
        description: descSpy,
      };
    });

    try {
      const rootMod = await import("../src/index.ts");
      const reportMod = await import("../src/report.ts");
      expect(looseSpy).not.toHaveBeenCalled();
      expect(strictSpy).not.toHaveBeenCalled();
      expect(descSpy).not.toHaveBeenCalled();

      // Valid documents never construct a Valibot schema.
      reportMod.parseReport(example("report.example.json"));
      reportMod.parseReport(example("report.pack.example.json"));
      rootMod.parseScan(example("scan.example.json"));
      rootMod.parseScan(example("scan.example.json"), { strip: true });
      expect(looseSpy).not.toHaveBeenCalled();
      expect(descSpy).not.toHaveBeenCalled();

      expect(parseSpy).not.toHaveBeenCalled();
      expect(() => rootMod.parseScan({})).toThrow(rootMod.SchemaError);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(() => reportMod.parseReport({})).toThrow(reportMod.SchemaError);
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(looseSpy).toHaveBeenCalled();
      expect(strictSpy).not.toHaveBeenCalled();
      expect(descSpy).not.toHaveBeenCalled();

      // Calling parseConfig builds only the strict Config schema.
      rootMod.parseConfig({ window: 14 });
      expect(strictSpy).toHaveBeenCalled();
      expect(descSpy).toHaveBeenCalled();
    } finally {
      vi.doUnmock("valibot");
      vi.resetModules();
    }
  });

  it("keeps direct.ts free of valibot and validates via parseReportDirect without calling valibot", () => {
    const directSource = readFileSync(new URL("../src/direct.ts", import.meta.url), "utf8");
    expect(directSource).not.toContain('from "valibot"');
    expect(directSource).toContain(v.ISO_TIMESTAMP_REGEX.source);

    for (const file of ["report.example.json", "report.pack.example.json"]) {
      const raw = example(file) as Record<string, unknown>;
      const withExtra = { ...clone(raw), futureField: { ok: true } };
      expect(parseReportDirect(withExtra)).toStrictEqual(parseReport(withExtra));
    }

    const newer = { ...clone(example("report.example.json") as Report), schema: 2 };
    expect(issuesOf(() => parseReportDirect(newer))).toEqual([
      {
        path: "$.schema",
        message: "was written by a newer loadsheet (schema 2); update loadsheet to read it",
      },
    ]);
    expect(issuesOf(() => parseReportDirect({}))).toEqual([
      { path: "$", message: "Invalid Report" },
    ]);
  });
});

describe("compiled lines, findings and fixes", () => {
  const fleet = example("report.example.json") as Report;
  const line = {
    item: "skill:demo",
    ref: { kind: "skill", name: "demo" },
    machines: ["desktop"],
    chars: { listed: 0, body: 1 },
    tokens: { value: 0, basis: "estimated" },
    exposure: { sessions: 1, share: 0, bare: 1 },
    use: { byModel: 0, byUser: 1 },
  };
  const path = "~/demo/SKILL.md";
  const listing = { machine: "desktop", scope: "plugin", path, listed: 0 };
  const where = { machine: "desktop", harness: "codex" };
  const fix = { machine: "desktop", action: "remove", path };
  const finding = {
    id: "new-rule:skill:demo",
    rule: "new-rule",
    level: "info",
    where: [where],
    evidence: { change: -1.5 },
    fixes: [fix],
  };
  const input = (lines: unknown[], findings: unknown[]) => ({
    ...fleet,
    sheet: [{ ...fleet.sheet[0], lines }],
    findings,
  });
  const valid = (report: unknown) => {
    const expected = v.parse(rootReportSchema, report);
    for (const parse of [parseRootReport, parseReport]) {
      const result = parse(report);
      expect(result).toStrictEqual(expected);
      const raw = report as Report;
      const parsedLine = result.sheet[0]!.lines[0]!;
      expect(parsedLine.machines).not.toBe(raw.sheet[0]!.lines[0]!.machines);
      expect(parsedLine.ref).not.toBe(raw.sheet[0]!.lines[0]!.ref);
      expect(result.findings[0]!.fixes[0]).not.toBe(raw.findings[0]!.fixes[0]);
    }
  };
  const invalid = (report: unknown) => {
    const expected = issuesOf(() => parseDescribedReport(report));
    for (const parse of [parseRootReport, parseReport])
      expect(issuesOf(() => parse(report))).toStrictEqual(expected);
  };

  it("copies every kind, level, action and setting type, with and without optional fields", () => {
    const kinds = ["skill", "instructions", "memory", "mcp", "subagent"];
    const lines = kinds.map((kind) => ({
      ...line,
      item: kind + ":demo",
      ref: { kind, name: "demo" },
    }));
    const fixes = ["remove", "shorten", "dedupe"].map((action) => ({ ...fix, action }));
    valid(
      input(
        [
          ...lines,
          ...["fleetrc", "skills", "hand", "plugin"].map((managedBy) => ({
            ...line,
            managedBy,
            scope: "project",
            pack: "org/demo",
            path,
            listings: [listing, { ...listing, scope: "user", pack: "org/demo" }],
            tokens: { value: 1, basis: "measured" },
            use: { ...line.use, lastUsed: "2024-02-29" },
            exposure: { ...line.exposure, share: 1 },
            description: "",
          })),
          { ...lines[4], description: "worker" },
        ],
        [
          finding,
          { ...finding, level: "cut", where: [], fixes: [] },
          {
            ...finding,
            level: "fix",
            item: line.item,
            pack: "org/demo",
            via: "cli",
            frontmatterFiles: [
              { ...where, path, status: "lenient" },
              { harness: "codex", path, status: "invalid" },
            ],
            savesTokens: line.tokens,
            fixes: [
              ...fixes,
              ...[true, 0, ""].map((value) => ({
                ...fix,
                action: "set",
                set: { key: "key", value },
              })),
              {
                ...fix,
                action: "hide-from-model",
                run: "disable",
                harnesses: ["codex"],
                managedBy: "plugin",
                pack: "org/demo",
              },
              { ...fix, action: "set", run: "configure" },
              { ...fix, action: "hide-from-model", set: { key: "key", value: false } },
            ],
          },
        ],
      ),
    );
    valid(example("report.pack.example.json"));
  });

  it("keeps loose fields and explicit undefined, and strips extra listing keys", () => {
    const extra = { docs: { url: "guide" } };
    valid(
      input(
        [
          {
            ...line,
            ...extra,
            scope: undefined,
            ref: { ...line.ref, ...extra },
            listings: [{ ...listing, ...extra }],
          },
        ],
        [
          {
            ...finding,
            ...extra,
            item: undefined,
            fixes: [
              { ...fix, ...extra, run: undefined, set: { key: "key", value: true, ...extra } },
            ],
          },
        ],
      ),
    );
  });

  it("reports each missing required field at the same path", () => {
    const missing = (row: Record<string, unknown>) =>
      Object.keys(row).map((key) => {
        const copy = { ...row };
        delete copy[key];
        return copy;
      });
    for (const row of missing(line)) invalid(input([row], []));
    for (const row of missing(finding)) invalid(input([], [row]));
    for (const row of missing(fix)) invalid(input([], [{ ...finding, fixes: [row] }]));
  });

  it("matches each type, bound, enum, path and cross-field diagnostic", () => {
    for (const patch of [
      { item: 42 },
      { item: "skill:other" },
      { item: "skill: /home/ada/x" },
      { ref: { kind: "bad", name: "demo" } },
      { ref: { kind: "skill", name: "" } },
      { machines: [0] },
      { scope: "local" },
      { pack: "" },
      { managedBy: "unknown" },
      { listings: {} },
      { listings: [{ ...listing, listed: -1 }] },
      { listings: [{ ...listing, scope: "all" }] },
      { path: "/home/ada/x" },
      { chars: { listed: 0.1, body: 0 } },
      { tokens: { value: -1, basis: "estimated" } },
      { tokens: { value: 0, basis: "bad" } },
      { exposure: { ...line.exposure, bare: 2 } },
      ...[-1, 1.1, NaN].map((share) => ({ exposure: { ...line.exposure, share } })),
      { use: { ...line.use, lastUsed: "2025-02-29" } },
      { description: 3 },
      { item: "mcp:demo", ref: { kind: "mcp", name: "demo" }, description: "invalid" },
    ])
      invalid(input([{ ...line, ...patch }], []));
    for (const patch of [
      { id: 42 },
      { id: "other:demo" },
      { id: "new-rule:skill:/home/ada/x" },
      { rule: "BAD" },
      { level: "warning" },
      { item: "oops" },
      { pack: "" },
      { via: "" },
      { where: [{ ...where, machine: "" }] },
      { frontmatterFiles: [{ ...where, path, status: "ok" }] },
      { evidence: { count: "1" } },
      { savesTokens: { ...line.tokens, value: -1 } },
      { fixes: [null] },
    ])
      invalid(input([], [{ ...finding, ...patch }]));
    for (const patch of [
      { machine: "" },
      { harnesses: "codex" },
      { harnesses: [""] },
      { action: "delete" },
      { path: "/Users/ada/x" },
      { run: "" },
      { managedBy: "unknown" },
      { pack: "" },
      { action: "set" },
      { action: "hide-from-model" },
      { set: { key: "", value: 0 } },
      { set: { key: "key" } },
      { set: { key: "key", value: null } },
      { set: { key: "key", value: NaN } },
    ])
      invalid(input([], [{ ...finding, fixes: [{ ...fix, ...patch }] }]));
  });
});
