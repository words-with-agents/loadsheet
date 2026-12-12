import type { Finding, Id } from "@loadsheet/schema";
import { bareEntry, installsOf, shortenFixes } from "../fixes.ts";
import {
  defineRule,
  estimateTokens,
  sum,
  whereOfInstalls,
  type Hit,
  type InstallHit,
} from "./rule.ts";

const usesOf = (hits: Hit[]) => sum(hits, ({ line }) => line.use.byModel + line.use.byUser);

/**
 * A line of a sheet over maxChars: its installs over it, and the largest of their listing entries.
 * A line with no install, such as one in pack mode, is judged by the line's own characters.
 */
interface Over extends InstallHit {
  listed: number;
}

/**
 * Listing tokens paid per use: what every session that listed it paid, the full entry or, listed
 * bare, `- name`, over the times it was invoked (at least one), so a long description nobody
 * invokes comes first.
 */
const tokensPerUse = (hits: Over[]) => {
  let paid = 0;
  for (const { line, listed } of hits) {
    const { sessions, bare } = line.exposure;
    const bareChars = Math.min(bareEntry(line.ref.name), listed);
    paid += estimateTokens(listed) * (sessions - bare) + estimateTokens(bareChars) * bare;
  }
  return Math.round(paid / Math.max(1, usesOf(hits)));
};

/** A skill whose listing entry is longer than maxChars; shortening it saves the excess in every session. */
export const expensiveDescription = defineRule({
  id: "expensive-description",
  needs: [],
  run: ({ mode, sheets, options }) => {
    const hits = new Map<Id, Over[]>();
    for (const sheet of sheets) {
      for (const line of sheet.lines) {
        if (line.ref.kind !== "skill") continue;
        const all = installsOf(sheet, line);
        const installs = all.filter(({ item }) => item.chars.listed > options.maxChars);
        const listed = all.length
          ? Math.max(0, ...installs.map(({ item }) => item.chars.listed))
          : line.chars.listed;
        if (listed <= options.maxChars) continue;
        hits.set(line.item, [...(hits.get(line.item) ?? []), { sheet, line, installs, listed }]);
      }
    }
    const found: { finding: Finding; cost: number }[] = [];
    for (const [item, group] of hits) {
      const listedChars = Math.max(...group.map(({ listed }) => listed));
      const finding: Finding = {
        id: `expensive-description:${item}`,
        rule: "expensive-description",
        level: "fix",
        item,
        where: [],
        evidence: { listedChars, maxChars: options.maxChars },
        savesTokens: { value: estimateTokens(listedChars - options.maxChars), basis: "estimated" },
        fixes: [],
      };
      if (mode === "pack") {
        // In pack mode the change goes to the pack's source, so it names no machine.
        const path = group[0]!.line.path;
        if (path) {
          finding.fixes = [
            { action: "shorten", path: path.endsWith(".md") ? path : `${path}/SKILL.md` },
          ];
        }
      } else {
        // Only the installs over maxChars are where it applies; a line with none holds everywhere.
        finding.where = whereOfInstalls(group);
        finding.evidence.sessions = sum(group, ({ line }) => line.exposure.sessions);
        finding.evidence.uses = usesOf(group);
        finding.evidence.tokensPerUse = tokensPerUse(group);
        finding.fixes = shortenFixes(group);
      }
      found.push({ finding, cost: mode === "pack" ? 0 : tokensPerUse(group) });
    }
    // Sorting is stable, so pack mode keeps the sheet's order, heaviest first.
    return found.sort((a, b) => b.cost - a.cost).map(({ finding }) => finding);
  },
});
