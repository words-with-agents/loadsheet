import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import * as root from "../src/index.ts";
import * as pack from "../src/pack.ts";
import * as queries from "../src/queries-entry.ts";
import * as report from "../src/report-entry.ts";

const distDir = fileURLToPath(new URL("../dist/", import.meta.url));

const collectClosure = (entry: string, seen = new Set<string>()): string[] => {
  const full = join(distDir, entry);
  if (seen.has(full)) return [];
  seen.add(full);
  const code = readFileSync(full, "utf8");
  const out = [code];
  for (const match of code.matchAll(/(?:import|export)[^;]*?from\s+["'](\.[^"']+)["']/gu)) {
    const target = join(dirname(full), match[1]!);
    const rel = target.slice(distDir.length);
    out.push(...collectClosure(rel, seen));
  }
  return out;
};

describe("@loadsheet/core narrow subpaths", () => {
  it("exports ./pack matching @loadsheet/core root", () => {
    expect(pack.packReport).toBe(root.packReport);
  });

  it("exports ./report matching @loadsheet/core root", () => {
    expect(report.buildReport).toBe(root.buildReport);
    expect(report.RECENT_DAYS).toBe(root.RECENT_DAYS);
    expect(report.withRuleUsage).toBe(root.withRuleUsage);
    expect(report.ruleUsage).toBe(root.ruleUsage);
  });

  it("exports ./queries matching @loadsheet/core root", () => {
    const names = [
      "queries",
      "findQuery",
      "QUERY_TABLES",
      "queryTables",
      "namedItems",
      "renderQuery",
      "renderQueryList",
      "findThreads",
      "threadStats",
      "threadAnswer",
      "candidatesAnswer",
      "coverageLine",
      "defineQuery",
    ] as const;
    for (const name of names) {
      expect(queries[name], name).toBe(root[name]);
    }
  });

  it("keeps ./pack, ./report and ./queries browser-safe and free of valibot and whohosts", () => {
    for (const entry of ["pack.mjs", "report.mjs", "queries.mjs"]) {
      const combined = collectClosure(entry).join("\n");
      expect(combined, entry).not.toContain("valibot");
      expect(combined, entry).not.toContain("whohosts");
      expect(combined, entry).not.toMatch(/(?:from|import\()\s*["']node:/u);
    }
    const queriesCode = collectClosure("queries.mjs").join("\n");
    expect(queriesCode).not.toContain("renderSummary");
    expect(queriesCode).not.toContain("renderUsage");
    expect(queriesCode).not.toContain("buildReport");
  });
});
