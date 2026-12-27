import { readFileSync } from "node:fs";
import { toJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { describe, expect, it, vi } from "vite-plus/test";
import { parser } from "../src/compile.ts";
import {
  ReportSchema as rootReportSchema,
  SchemaError as RootSchemaError,
  type Report,
} from "../src/index.ts";
import {
  ACTIVITY_SECONDS,
  joinRuns,
  orgOf,
  parseReport,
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
    expect(withoutComments).not.toContain("stripFallback");
    expect(withoutComments).not.toContain("SESSION_CELL_KEYS");
    expect(withoutComments).not.toContain("parseScan");
    expect(withoutComments).not.toContain("parseConfig");
    expect(withoutComments).not.toContain("v.description");
    expect(withoutComments).not.toContain("v.strictObject");
  });

  it("defers Valibot schema construction until first use on both root and report entries", async () => {
    vi.resetModules();
    const looseSpy = vi.fn(v.looseObject);
    const strictSpy = vi.fn(v.strictObject);
    const descSpy = vi.fn(v.description);
    vi.doMock("valibot", async (importOriginal) => {
      const actual = await importOriginal<typeof import("valibot")>();
      return {
        ...actual,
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

      // Calling parseReport only builds the description-free Report schema.
      reportMod.parseReport(example("report.example.json"));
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
});
