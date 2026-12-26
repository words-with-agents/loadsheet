import type { Finding } from "@loadsheet/schema";
import { removeFixes, uniqueFixes } from "../fixes.ts";
import { byWaste, defineRule, groupByItem, sum, tokensOf } from "./rule.ts";

/**
 * A skill listed in at least minSessions sessions over at least minDays days, and never invoked by
 * the model or the user. One every install already hides from the model is listed no more: its
 * finding would count history, not what a session loads now.
 */
export const deadSkill = defineRule({
  id: "dead-skill",
  needs: ["listing", "modelUse", "userUse"],
  enough: (sheet, options) => sheet.days >= options.minDays,
  run: ({ sheets, options, unfiltered }) => {
    const hits = groupByItem(sheets, (sheet, line) => {
      if (
        line.ref.kind !== "skill" ||
        line.exposure.sessions < options.minSessions ||
        line.use.byModel + line.use.byUser !== 0
      )
        return;
      // A machine still lists the skill if any copy allows it, or no install is known.
      const installed = new Set<string>();
      const listed = new Set<string>();
      for (const { machine, item } of sheet.installs(line.item)) {
        installed.add(machine);
        if (item.modelInvocable) listed.add(machine);
      }
      if (installed.size && !listed.size) return;
      const machines = line.machines.filter(
        (machine) => listed.has(machine) || !installed.has(machine),
      );
      return { sheet, line, machines };
    });
    const findings: Finding[] = [];
    for (const [item, group] of hits) {
      findings.push({
        id: `dead-skill:${item}`,
        rule: "dead-skill",
        level: "cut",
        item,
        where: group.flatMap(({ sheet, machines }) =>
          machines.map((machine) => ({ machine, harness: sheet.harness })),
        ),
        evidence: {
          sessions: sum(group, ({ line }) => line.exposure.sessions),
          days: Math.min(...group.map(({ sheet }) => sheet.days)),
          byModel: 0,
          byUser: 0,
        },
        savesTokens: tokensOf(group),
        fixes: uniqueFixes(
          group.flatMap(({ sheet, line }) => removeFixes(sheet, line, unfiltered, "listed")),
        ),
      });
    }
    return findings.sort(byWaste);
  },
});
