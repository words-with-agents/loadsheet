import type { DatedPrompt, Finding } from "@loadsheet/schema";
import { installsOf } from "../fixes.ts";
import { byId, defineRule, groupByItem, placeByInstalls } from "./rule.ts";

/**
 * A skill or instruction file whose text holds prompt patterns written for older models, the
 * Claude Code prompt audit's group 1: at least minPressure pressure signals, or any scaffold or
 * fossil. The scan counts them where it reads the file, so no text reaches the rule. Which lines
 * to rewrite is the user's call, so no fix.
 */
export const datedPrompt = defineRule({
  id: "dated-prompt",
  needs: [],
  run: ({ mode, sheets, options }) => {
    const enough = ({ pressure, scaffolds, fossils }: DatedPrompt) =>
      pressure >= options.minPressure || scaffolds > 0 || fossils > 0;
    const hits = groupByItem(sheets, (sheet, line) => {
      if (line.ref.kind !== "instructions" && line.ref.kind !== "skill") return;
      // A pack's Items are on no machine, so a line of it holds for every one of them.
      const all = mode === "pack" ? sheet.installs(line.item) : installsOf(sheet, line);
      const installs = all.filter(({ item }) => item.dated && enough(item.dated));
      return installs.length ? { sheet, line, installs } : undefined;
    });
    const findings: Finding[] = [];
    for (const [item, group] of hits) {
      let pressure = 0;
      let scaffolds = 0;
      let fossils = 0;
      for (const { installs } of group) {
        for (const { item: copy } of installs) {
          const dated = copy.dated!;
          if (dated.pressure > pressure) pressure = dated.pressure;
          if (dated.scaffolds > scaffolds) scaffolds = dated.scaffolds;
          if (dated.fossils > fossils) fossils = dated.fossils;
        }
      }
      const finding: Finding = {
        id: `dated-prompt:${item}`,
        rule: "dated-prompt",
        level: "info",
        item,
        where: [],
        evidence: { pressure, scaffolds, fossils },
        fixes: [],
      };
      placeByInstalls(mode, finding, group);
      findings.push(finding);
    }
    const weight = ({ evidence: e }: Finding) => e.scaffolds! + e.fossils! + e.pressure!;
    return findings.sort((a, b) => weight(b) - weight(a) || byId(a, b));
  },
});
