import type { Finding, Id } from "@loadsheet/schema";
import { installsOf } from "../fixes.ts";
import { byId, defineRule, effectiveSkillInstalls, type RuleSheet } from "./rule.ts";

interface Heavy {
  sheet: RuleSheet;
  machine: string;
  chars: number;
  loads: number;
}

/**
 * A skill whose body is over maxChars characters with at least minLoads recorded invocations in
 * the window. Invocations are a proxy for body use, not proof it loaded. What to cut is the user's
 * call, so no fix.
 */
export const heavySkill = defineRule({
  id: "heavy-skill",
  needs: ["modelUse"],
  run: ({ mode, sheets, options }) => {
    const hits = new Map<Id, Heavy[]>();
    const maxChars = options.maxChars;
    for (const sheet of sheets) {
      for (const line of sheet.lines) {
        if (line.ref.kind !== "skill") continue;
        const all = installsOf(sheet, line);
        let anyHeavy = false;
        for (let i = 0; i < all.length; i++) {
          if (all[i]!.item.chars.body > maxChars) {
            anyHeavy = true;
            break;
          }
        }
        if (!anyHeavy) continue;
        const effective = effectiveSkillInstalls(sheet, line, all);
        for (let i = 0; i < effective.length; i++) {
          const { item, machine } = effective[i]!;
          const chars = item.chars.body;
          if (chars <= maxChars) continue;
          const loads = sheet.loadsOn(machine, line.item);
          if (loads === 0) continue;
          let group = hits.get(line.item);
          if (!group) {
            group = [];
            hits.set(line.item, group);
          }
          group.push({ sheet, machine, chars, loads });
        }
      }
    }
    const findings: { finding: Finding; weight: number }[] = [];
    const minLoads = Math.max(1, options.minLoads);
    for (const [item, group] of hits) {
      let loads = 0;
      let chars = 0;
      let weight = 0;
      for (const hit of group) {
        loads += hit.loads;
        if (hit.chars > chars) chars = hit.chars;
        weight += hit.chars * hit.loads;
      }
      if (loads < minLoads) continue;
      const finding: Finding = {
        id: `heavy-skill:${item}`,
        rule: "heavy-skill",
        level: "info",
        item,
        where:
          mode === "pack"
            ? []
            : group.map(({ machine, sheet }) => ({ machine, harness: sheet.harness })),
        evidence: {
          chars,
          loads,
          maxChars: options.maxChars,
          minLoads: options.minLoads,
        },
        fixes: [],
      };
      findings.push({ finding, weight });
    }
    return findings
      .sort((a, b) => b.weight - a.weight || byId(a.finding, b.finding))
      .map(({ finding }) => finding);
  },
});
