import type { Finding } from "@loadsheet/schema";
import { byEvidence, defineRule, overListedLimit, placeByInstalls } from "./rule.ts";

/**
 * An instruction file longer than maxChars characters: every session that loads it pays for all of
 * it. Size only, so it needs no signal; what to cut from the file is the user's call, so no fix.
 */
export const heavyInstructions = defineRule({
  id: "heavy-instructions",
  needs: [],
  run: ({ mode, sheets, options }) => {
    const hits = overListedLimit(sheets, "instructions", options.maxChars);
    const findings: Finding[] = [];
    for (const [item, group] of hits) {
      let chars = 0;
      for (const hit of group) if (hit.listed > chars) chars = hit.listed;
      const finding: Finding = {
        id: `heavy-instructions:${item}`,
        rule: "heavy-instructions",
        level: "info",
        item,
        where: [],
        evidence: { chars, maxChars: options.maxChars },
        fixes: [],
      };
      placeByInstalls(mode, finding, group);
      findings.push(finding);
    }
    return findings.sort(byEvidence("chars"));
  },
});
