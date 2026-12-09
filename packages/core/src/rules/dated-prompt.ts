import type { DatedPrompt, Finding, Id } from "@loadsheet/schema";
import { installsOf } from "../fixes.ts";
import { defineRule, sum, type Hit, type Install } from "./rule.ts";

interface Dated extends Hit {
  /** The installs whose text holds enough dated patterns. */
  installs: Install[];
}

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
    const hits = new Map<Id, Dated[]>();
    for (const sheet of sheets) {
      for (const line of sheet.lines) {
        if (line.ref.kind !== "instructions" && line.ref.kind !== "skill") continue;
        // A pack's Items are on no machine, so a line of it holds for every one of them.
        const all = mode === "pack" ? sheet.installs(line.item) : installsOf(sheet, line);
        const installs = all.filter(({ item }) => item.dated && enough(item.dated));
        if (!installs.length) continue;
        hits.set(line.item, [...(hits.get(line.item) ?? []), { sheet, line, installs }]);
      }
    }
    const findings: Finding[] = [];
    for (const [item, group] of hits) {
      const most = (key: keyof DatedPrompt) =>
        Math.max(...group.flatMap(({ installs }) => installs.map(({ item }) => item.dated![key])));
      const finding: Finding = {
        id: `dated-prompt:${item}`,
        rule: "dated-prompt",
        level: "info",
        item,
        where: [],
        evidence: {
          pressure: most("pressure"),
          scaffolds: most("scaffolds"),
          fossils: most("fossils"),
        },
        fixes: [],
      };
      if (mode !== "pack") {
        const machinesOf = ({ installs }: Dated) => [
          ...new Set(installs.map(({ machine }) => machine)),
        ];
        finding.where = group.flatMap((hit) =>
          machinesOf(hit).map((machine) => ({ machine, harness: hit.sheet.harness })),
        );
        // A line's sessions are over all its machines, so they are the finding's only when it
        // holds for every one of them.
        if (group.every((hit) => machinesOf(hit).length === hit.line.machines.length))
          finding.evidence.sessions = sum(group, ({ line }) => line.exposure.sessions);
      }
      findings.push(finding);
    }
    const weight = ({ evidence: e }: Finding) => e.scaffolds! + e.fossils! + e.pressure!;
    return findings.sort(
      (a, b) => weight(b) - weight(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  },
});
