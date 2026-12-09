import type { Finding, Id, Where } from "@loadsheet/schema";
import { defineRule } from "./rule.ts";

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
  run: ({ sheets }) => {
    const found = new Map<Id, { invalid: boolean; files: Set<string>; where: Where[] }>();
    for (const sheet of sheets) {
      for (const line of sheet.lines) {
        for (const { machine, item } of sheet.installs(line.item)) {
          if (!item.frontmatter) continue;
          const entry = found.get(line.item) ?? { invalid: false, files: new Set(), where: [] };
          entry.invalid ||= item.frontmatter === "invalid";
          entry.files.add(`${machine}\0${item.path}`);
          // A pack's Items sit on a machine named "", which is no place to fix.
          const here = entry.where.some(
            (where) => where.machine === machine && where.harness === sheet.harness,
          );
          if (machine && !here) entry.where.push({ machine, harness: sheet.harness });
          found.set(line.item, entry);
        }
      }
    }
    return [...found].map(([item, { invalid, files, where }]): Finding => ({
      id: `unparsed-frontmatter:${item}`,
      rule: "unparsed-frontmatter",
      level: invalid ? "fix" : "info",
      item,
      where,
      evidence: { files: files.size, invalid: invalid ? 1 : 0 },
      fixes: [],
    }));
  },
});
