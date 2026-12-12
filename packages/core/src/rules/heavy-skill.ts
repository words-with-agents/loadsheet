import type { Finding, Id } from "@loadsheet/schema";
import { installsOf } from "../fixes.ts";
import { byId, defineRule, type RuleSheet } from "./rule.ts";

interface Heavy {
  sheet: RuleSheet;
  machine: string;
  chars: number;
  loads: number;
}

const effectiveInstalls = (sheet: RuleSheet, line: RuleSheet["lines"][number]) => {
  const machines = new Map<string, ReturnType<typeof installsOf>>();
  for (const install of installsOf(sheet, line)) {
    const copies = machines.get(install.machine) ?? [];
    copies.push(install);
    machines.set(install.machine, copies);
  }
  return [...machines.values()].flatMap((copies) => {
    if (sheet.harness === "claude-code") {
      const paths = new Set(copies.map(({ item }) => item.path));
      copies = copies.filter(({ item }) => {
        const command = /^(.*\/)?commands\/(.+)\.md$/u.exec(item.path);
        if (!command) return true;
        const skill = `${command[1] ?? ""}skills/${command[2]!.replaceAll("/", ":")}`;
        return !paths.has(skill) && !paths.has(`${skill}/SKILL.md`);
      });
    }
    return copies.length === 1 ? copies : [];
  });
};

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
    for (const sheet of sheets) {
      for (const line of sheet.lines) {
        if (line.ref.kind !== "skill") continue;
        for (const { item, machine } of effectiveInstalls(sheet, line)) {
          const chars = item.chars.body;
          const loads = sheet.loadsOn(machine, line.item);
          if (chars <= options.maxChars || loads === 0) continue;
          const group = hits.get(line.item) ?? [];
          group.push({ sheet, machine, chars, loads });
          hits.set(line.item, group);
        }
      }
    }
    const findings: { finding: Finding; weight: number }[] = [];
    for (const [item, group] of hits) {
      const loads = group.reduce((total, hit) => total + hit.loads, 0);
      if (loads < Math.max(1, options.minLoads)) continue;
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
          chars: Math.max(...group.map((hit) => hit.chars)),
          loads,
          maxChars: options.maxChars,
          minLoads: options.minLoads,
        },
        fixes: [],
      };
      const weight = group.reduce((total, hit) => total + hit.chars * hit.loads, 0);
      findings.push({ finding, weight });
    }
    return findings
      .sort((a, b) => b.weight - a.weight || byId(a.finding, b.finding))
      .map(({ finding }) => finding);
  },
});
