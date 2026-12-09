import type { Finding, Id, Where } from "@loadsheet/schema";
import { defineRule } from "./rule.ts";

type FrontmatterFile = NonNullable<Finding["frontmatterFiles"]>[number];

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
    const found = new Map<Id, { files: Map<string, FrontmatterFile>; where: Where[] }>();
    const ignored = new Set(config.ignore);
    const add = (
      id: Id,
      path: string,
      machine: string,
      harness: string,
      status: FrontmatterFile["status"],
    ) => {
      const entry = found.get(id) ?? { files: new Map<string, FrontmatterFile>(), where: [] };
      const key = JSON.stringify([machine, harness, path]);
      if (entry.files.get(key)?.status !== "invalid") {
        entry.files.set(key, { ...(machine ? { machine } : {}), harness, path, status });
      }
      if (
        machine &&
        !entry.where.some((where) => where.machine === machine && where.harness === harness)
      )
        entry.where.push({ machine, harness });
      found.set(id, entry);
    };
    for (const sheet of sheets) {
      for (const { item, path, machine } of sheet.rejectedSkills ?? [])
        if (!ignored.has(item)) add(item, path, machine, sheet.harness, "invalid");
      for (const line of sheet.lines) {
        for (const { machine, item } of sheet.installs(line.item)) {
          if (!item.frontmatter) continue;
          add(line.item, item.path, machine, sheet.harness, item.frontmatter);
        }
      }
    }
    return [...found].map(([item, { files, where }]): Finding => {
      const frontmatterFiles = [...files.values()];
      const invalid = frontmatterFiles.some((file) => file.status === "invalid");
      return {
        id: `unparsed-frontmatter:${item}`,
        rule: "unparsed-frontmatter",
        level: invalid ? "fix" : "info",
        item,
        where,
        frontmatterFiles,
        evidence: {
          files: new Set(
            frontmatterFiles.map(({ machine, path }) => JSON.stringify([machine, path])),
          ).size,
          invalid: invalid ? 1 : 0,
        },
        fixes: [],
      };
    });
  },
});
