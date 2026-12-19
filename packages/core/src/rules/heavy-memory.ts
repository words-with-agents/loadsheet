import type { Finding, Item } from "@loadsheet/schema";
import { shortenMemoryFix } from "../fixes.ts";
import { memoryFinding, memoryInstalls } from "./memory.ts";
import { byEvidence, defineRule } from "./rule.ts";

const indexChars = (item: Item) => item.chars.body || item.chars.listed;

/**
 * A project's MEMORY.md index over maxLines lines or maxChars characters: every session in that
 * project loads it, so it should point to memories, not hold them. Size only, so it needs no signal.
 */
export const heavyMemory = defineRule({
  id: "heavy-memory",
  needs: [],
  run: (context) => {
    const { maxLines, maxChars } = context.options;
    const findings: Finding[] = [];
    for (const [item, all] of memoryInstalls(context)) {
      const over = all.filter(
        ({ item, memory }) =>
          memory.lines === null || memory.lines > maxLines || indexChars(item) > maxChars,
      );
      if (!over.length) continue;
      const measured = over.filter(({ memory }) => memory.lines !== null);
      const oversized = over.filter(({ memory }) => memory.lines === null);
      const evidence = {
        ...(measured.length && {
          lines: Math.max(...measured.map(({ memory }) => memory.lines!)),
          chars: Math.max(...measured.map(({ item }) => indexChars(item))),
        }),
        ...(oversized.length && {
          oversizedBytes: Math.max(...oversized.map(({ memory }) => memory.bytes)),
        }),
        files: Math.max(...over.map(({ memory }) => memory.files)),
        maxLines,
        maxChars,
      };
      findings.push(
        memoryFinding("heavy-memory", "fix", item, over, evidence, ({ machine, item }) =>
          shortenMemoryFix(machine, item),
        ),
      );
    }
    return findings.sort(
      (a, b) =>
        (b.evidence.oversizedBytes ?? 0) - (a.evidence.oversizedBytes ?? 0) ||
        byEvidence("chars")(a, b),
    );
  },
});
