import type { Finding, Id, Where } from "@loadsheet/schema";
import { defineRule } from "./rule.ts";

type FrontmatterFile = NonNullable<Finding["frontmatterFiles"]>[number];

interface Entry {
  files: FrontmatterFile[];
  byMachine: Map<string, Map<string, Map<string, FrontmatterFile>>>;
  where: Where[];
  whereSeen: Map<string, Set<string>>;
  fileCount: number;
  invalid: boolean;
}

/**
 * A skill or subagent whose frontmatter is not valid YAML. When nothing parses it, Claude Code
 * drops the frontmatter, so the skill goes by its folder with its first body line for a description
 * and loses settings such as `disable-model-invocation`, and Codex skips the skill: fix. When only
 * quoting the values that hold `: ` parses it, Claude Code and Codex read it whole, but a strict
 * parser, such as the skills CLI's, skips it: info.
 */
export const unparsedFrontmatter = defineRule({
  id: "unparsed-frontmatter",
  needs: [],
  run: ({ sheets, config }) => {
    const found = new Map<Id, Entry>();
    const ignored = config.ignore.length > 0 ? new Set(config.ignore) : null;
    const add = (
      id: Id,
      path: string,
      machine: string,
      harness: string,
      status: FrontmatterFile["status"],
    ) => {
      let entry = found.get(id);
      if (!entry) {
        entry = {
          files: [],
          byMachine: new Map(),
          where: [],
          whereSeen: new Map(),
          fileCount: 0,
          invalid: false,
        };
        found.set(id, entry);
      }
      let byPath = entry.byMachine.get(machine);
      if (!byPath) {
        byPath = new Map();
        entry.byMachine.set(machine, byPath);
      }
      let byHarness = byPath.get(path);
      if (!byHarness) {
        byHarness = new Map();
        byPath.set(path, byHarness);
        entry.fileCount += 1;
      }
      const existing = byHarness.get(harness);
      if (existing === undefined) {
        const file: FrontmatterFile = { ...(machine ? { machine } : {}), harness, path, status };
        byHarness.set(harness, file);
        entry.files.push(file);
        if (status === "invalid") entry.invalid = true;
      } else if (existing.status !== "invalid") {
        existing.status = status;
        if (status === "invalid") entry.invalid = true;
      }
      if (machine) {
        let harnesses = entry.whereSeen.get(machine);
        if (!harnesses) {
          harnesses = new Set();
          entry.whereSeen.set(machine, harnesses);
        }
        if (!harnesses.has(harness)) {
          harnesses.add(harness);
          entry.where.push({ machine, harness });
        }
      }
    };
    for (const sheet of sheets) {
      for (const { item, path, machine } of sheet.rejectedSkills ?? [])
        if (ignored === null || !ignored.has(item))
          add(item, path, machine, sheet.harness, "invalid");
      for (const line of sheet.lines) {
        for (const { machine, item } of sheet.installs(line.item)) {
          if (!item.frontmatter) continue;
          add(line.item, item.path, machine, sheet.harness, item.frontmatter);
        }
      }
    }
    const findings: Finding[] = [];
    for (const [item, entry] of found) {
      findings.push({
        id: `unparsed-frontmatter:${item}`,
        rule: "unparsed-frontmatter",
        level: entry.invalid ? "fix" : "info",
        item,
        where: entry.where,
        frontmatterFiles: entry.files,
        evidence: {
          files: entry.fileCount,
          invalid: entry.invalid ? 1 : 0,
        },
        fixes: [],
      });
    }
    return findings;
  },
});
