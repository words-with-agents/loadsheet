import type { Finding } from "@loadsheet/schema";
import { STALE_MEMORY_DAYS } from "@loadsheet/schema/helpers";
import { staleMemoryFixes } from "../fixes.ts";
import { memoryFinding, memoryInstalls } from "./memory.ts";
import { byEvidence, defineRule } from "./rule.ts";

/**
 * A project's memory folder with at least minFiles memories that look like dated state, a pull
 * request, a branch or a date, and have gone unchanged for STALE_MEMORY_DAYS. The scan judges each
 * file where it reads it and keeps only the count, so no memory's text reaches the rule.
 */
export const staleMemory = defineRule({
  id: "stale-memory",
  needs: [],
  run: (context) => {
    const least = Math.max(1, context.options.minFiles);
    const findings: Finding[] = [];
    for (const [item, all] of memoryInstalls(context)) {
      const stale = all.filter(({ memory }) => memory.stale >= least);
      if (!stale.length) continue;
      const evidence = {
        stale: Math.max(...stale.map(({ memory }) => memory.stale)),
        files: Math.max(...stale.map(({ memory }) => memory.files)),
        days: STALE_MEMORY_DAYS,
      };
      findings.push(
        memoryFinding("stale-memory", "cut", item, stale, evidence, ({ machine, item }) =>
          staleMemoryFixes(machine, item),
        ),
      );
    }
    return findings.sort(byEvidence("stale"));
  },
});
