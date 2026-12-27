import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import * as root from "../src/index.ts";
import * as helpers from "../src/helpers.ts";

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

describe("@loadsheet/schema/helpers subpath", () => {
  it("exports runtime helpers matching @loadsheet/schema root", () => {
    const names = [
      "ACTIVITY_SECONDS",
      "DATED_STATE",
      "isProjectKey",
      "isRepositoryKey",
      "joinRuns",
      "MAX_FILE_BYTES",
      "MEMORY_ARCHIVABLE_FRONTMATTER",
      "MEMORY_FRONTMATTER",
      "MEMORY_FRONTMATTER_START",
      "mergeUsageLimit",
      "orgOf",
      "parseId",
      "refId",
      "retainUsageAgents",
      "RULES",
      "RUN_GAP_SECONDS",
      "shareableReport",
      "SIGNALS",
      "STALE_MEMORY_DAYS",
      "titleKey",
      "TURN_LENGTH_SECONDS",
    ] as const;
    for (const name of names) {
      expect(helpers[name], name).toBe(root[name]);
    }
  });

  it("matches root behavior for retainUsageAgents and mergeUsageLimit", () => {
    const agents = [
      { harness: "claude-code", id: "t1", agent: "a1", type: "Explore" },
      { harness: "claude-code", id: "t1", agent: "a2", type: "Plan" },
    ];
    const tree = [
      { harness: "claude-code", id: "t1", agent: "a1" },
      { harness: "claude-code", id: "t1", agent: "a2", parent: "a1" },
    ];
    expect(helpers.retainUsageAgents(agents, tree, (node) => node.agent === "a2")).toEqual({
      agents,
      agentTree: tree,
    });

    const into = {
      day: "2026-11-10",
      harness: "codex",
      windowMinutes: 300,
      usedPercent: 40,
      at: 1000,
      peakUsedPercent: 40,
      reached: 1,
    };
    helpers.mergeUsageLimit(into, {
      day: "2026-11-10",
      harness: "codex",
      windowMinutes: 300,
      usedPercent: 75,
      at: 2000,
      resetsAt: 5000,
      reached: 2,
    });
    expect(into).toEqual({
      day: "2026-11-10",
      harness: "codex",
      windowMinutes: 300,
      usedPercent: 75,
      at: 2000,
      resetsAt: 5000,
      peakUsedPercent: 75,
      reached: 3,
    });
  });

  it("ships zero Valibot or Node imports in built dist/helpers.mjs", () => {
    const combined = collectClosure("helpers.mjs").join("\n");
    expect(combined).not.toContain("valibot");
    expect(combined).not.toContain("node:");
    expect(combined).not.toContain("parseScan");
    expect(combined).not.toContain("parseReport");
    expect(combined).not.toContain("parseConfig");
  });
});
