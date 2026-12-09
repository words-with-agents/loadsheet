import type { Finding, Id } from "@loadsheet/schema";
import { installsOf } from "../fixes.ts";
import { defineRule, sum, type Hit, type Install } from "./rule.ts";

interface Missing extends Hit {
  /** The installs whose text names a missing file. */
  installs: Install[];
}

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
    const hits = new Map<Id, Missing[]>();
    for (const sheet of sheets) {
      for (const line of sheet.lines) {
        if (line.ref.kind !== "instructions" && line.ref.kind !== "skill") continue;
        // A pack's Items are on no machine, so a line of it holds for every one of them.
        const all = mode === "pack" ? sheet.installs(line.item) : installsOf(sheet, line);
        const installs = all.filter(({ item }) => item.missingReferences);
        if (!installs.length) continue;
        hits.set(line.item, [...(hits.get(line.item) ?? []), { sheet, line, installs }]);
      }
    }
    const findings: Finding[] = [];
    for (const [item, group] of hits) {
      const finding: Finding = {
        id: `missing-reference:${item}`,
        rule: "missing-reference",
        level: "fix",
        item,
        where: [],
        evidence: {
          missing: Math.max(
            ...group.flatMap(({ installs }) => installs.map(({ item }) => item.missingReferences!)),
          ),
        },
        fixes: [],
      };
      if (mode !== "pack") {
        const machinesOf = ({ installs }: Missing) => [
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
    return findings.sort(
      (a, b) =>
        b.evidence.missing! - a.evidence.missing! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  },
});
