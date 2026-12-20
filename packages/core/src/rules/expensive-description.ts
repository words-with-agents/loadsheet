import type { Finding, Line } from "@loadsheet/schema";
import { bareEntry, shortenFixes } from "../fixes.ts";
import {
  defineRule,
  effectiveSkillInstalls,
  estimateTokens,
  sum,
  overListedLimit,
  placeByInstalls,
  type Hit,
  type ListedHit,
} from "./rule.ts";

const usesOf = (hits: Hit[]) => sum(hits, ({ line }) => line.use.byModel + line.use.byUser);

const effectiveListing = ({ sheet, line, all, installs, listed }: ListedHit, maxChars: number) => {
  if (!installs.length) return { listed, everyMachine: true };
  let maxListed = 0;
  let overCount = 0;
  for (const { item } of effectiveSkillInstalls(sheet, line, all)) {
    const chars = item.chars.listed;
    if (chars > maxChars) {
      overCount++;
      if (chars > maxListed) maxListed = chars;
    }
  }
  return { listed: maxListed, everyMachine: overCount === line.machines.length };
};

/**
 * Listing tokens paid per use: what every session that listed it paid, the full entry or, listed
 * bare, `- name`, over the times it was invoked (at least one), so a long description nobody
 * invokes comes first.
 */
const tokensPerUse = (hits: { line: Line; listed: number }[], uses: number) => {
  let paid = 0;
  for (const { line, listed } of hits) {
    const { sessions, bare } = line.exposure;
    const bareChars = Math.min(bareEntry(line.ref.name), listed);
    paid += estimateTokens(listed) * (sessions - bare) + estimateTokens(bareChars) * bare;
  }
  return Math.round(paid / Math.max(1, uses));
};

/** A skill whose listing entry is longer than maxChars; shortening it saves the excess in every session. */
export const expensiveDescription = defineRule({
  id: "expensive-description",
  needs: [],
  run: ({ mode, sheets, options }) => {
    const hits = overListedLimit(sheets, "skill", options.maxChars);
    const found: Finding[] = [];
    for (const [item, group] of hits) {
      let listedChars = 0;
      for (const hit of group) if (hit.listed > listedChars) listedChars = hit.listed;
      const finding: Finding = {
        id: `expensive-description:${item}`,
        rule: "expensive-description",
        level: "fix",
        item,
        where: [],
        evidence: { listedChars, maxChars: options.maxChars },
        fixes: [],
      };
      let savingsChars = listedChars;
      if (mode === "pack") {
        // In pack mode the change goes to the pack's source, so it names no machine.
        const path = group[0]!.line.path;
        if (path) {
          finding.fixes = [
            { action: "shorten", path: path.endsWith(".md") ? path : `${path}/SKILL.md` },
          ];
        }
      } else {
        placeByInstalls(mode, finding, group);
        let maxSavings = 0;
        let allEffective = finding.evidence.sessions !== undefined;
        const effectiveHits: { line: Line; listed: number }[] | undefined = allEffective
          ? []
          : undefined;
        for (const hit of group) {
          const { listed, everyMachine } = effectiveListing(hit, options.maxChars);
          if (listed > maxSavings) maxSavings = listed;
          if (!everyMachine) allEffective = false;
          else if (effectiveHits && allEffective) effectiveHits.push({ line: hit.line, listed });
        }
        savingsChars = maxSavings;
        if (finding.evidence.sessions !== undefined) {
          if (!allEffective) delete finding.evidence.sessions;
          else {
            const uses = usesOf(group);
            finding.evidence.uses = uses;
            finding.evidence.tokensPerUse = tokensPerUse(effectiveHits!, uses);
          }
        }
        finding.fixes = shortenFixes(group);
      }
      if (savingsChars > options.maxChars)
        finding.savesTokens = {
          value: estimateTokens(savingsChars - options.maxChars),
          basis: "estimated",
        };
      found.push(finding);
    }
    // Sorting is stable, so pack mode keeps the sheet's order, heaviest first.
    return found.sort((a, b) => (b.evidence.tokensPerUse ?? 0) - (a.evidence.tokensPerUse ?? 0));
  },
});
