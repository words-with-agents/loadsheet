import type { Finding } from "@loadsheet/schema";
import { installsOf } from "../fixes.ts";
import { byEvidence, defineRule, groupByItem, placeByInstalls } from "./rule.ts";

/**
 * An instruction file longer than maxChars characters: every session that loads it pays for all of
 * it. Size only, so it needs no signal; what to cut from the file is the user's call, so no fix.
 */
export const heavyInstructions = defineRule({
  id: "heavy-instructions",
  needs: [],
  run: ({ mode, sheets, options }) => {
    const hits = groupByItem(sheets, (sheet, line) => {
      if (line.ref.kind !== "instructions") return;
      const all = installsOf(sheet, line);
      const installs = all.filter(({ item }) => item.chars.listed > options.maxChars);
      // A line installed nowhere loadsheet reads is judged by its own characters.
      const chars = all.length
        ? Math.max(0, ...installs.map(({ item }) => item.chars.listed))
        : line.chars.listed;
      return chars > options.maxChars ? { sheet, line, installs, chars } : undefined;
    });
    const findings: Finding[] = [];
    for (const [item, group] of hits) {
      const finding: Finding = {
        id: `heavy-instructions:${item}`,
        rule: "heavy-instructions",
        level: "info",
        item,
        where: [],
        evidence: { chars: Math.max(...group.map((hit) => hit.chars)), maxChars: options.maxChars },
        fixes: [],
      };
      placeByInstalls(mode, finding, group);
      findings.push(finding);
    }
    return findings.sort(byEvidence("chars"));
  },
});
