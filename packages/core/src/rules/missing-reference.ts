import type { Finding } from "@loadsheet/schema";
import { installsOf } from "../fixes.ts";
import { byEvidence, defineRule, groupByItem, placeByInstalls } from "./rule.ts";

/**
 * A skill or instruction file that names relative paths that are not there: a stale reference
 * sends the agent after a file that moved or was deleted, the prompt audit's volatile specifics
 * (group 2). The scan counts them where it reads the file, so no path or text reaches the rule.
 * Which reference to repoint or drop is the user's call, so no fix.
 */
export const missingReference = defineRule({
  id: "missing-reference",
  needs: [],
  run: ({ mode, sheets }) => {
    const hits = groupByItem(sheets, (sheet, line) => {
      if (line.ref.kind !== "instructions" && line.ref.kind !== "skill") return;
      // A pack's Items are on no machine, so a line of it holds for every one of them.
      const all = mode === "pack" ? sheet.installs(line.item) : installsOf(sheet, line);
      const installs = all.filter(({ item }) => item.missingReferences);
      return installs.length ? { sheet, line, installs } : undefined;
    });
    const findings: Finding[] = [];
    for (const [item, group] of hits) {
      let missing = 0;
      for (const { installs } of group) {
        for (const { item: copy } of installs) {
          if (copy.missingReferences! > missing) missing = copy.missingReferences!;
        }
      }
      const finding: Finding = {
        id: `missing-reference:${item}`,
        rule: "missing-reference",
        level: "fix",
        item,
        where: [],
        evidence: { missing },
        fixes: [],
      };
      placeByInstalls(mode, finding, group);
      findings.push(finding);
    }
    return findings.sort(byEvidence("missing"));
  },
});
