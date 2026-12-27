import type { Finding, Where } from "@loadsheet/schema";
import { defineRule } from "./rule.ts";

/**
 * A harness whose threads a pull request's updates woke more than maxWakes times each, on average
 * over at least minThreads woken threads in the window: each wake is a turn that runs, and costs,
 * while nobody asked for it. The spend after a pull request's link is evidence only, with how many
 * pull requests joined a thread: a store names the thread of only some of them, so it cannot be a
 * threshold. How agents watch pull requests is the user's call, so no fix.
 */
export const pullWaiting = defineRule({
  id: "pull-waiting",
  needs: ["usage"],
  run: ({ sheets, options }) => {
    const findings: Finding[] = [];
    for (const sheet of sheets) {
      const byMachine = new Map<string, Set<string>>();
      let threads = 0;
      const where: Where[] = [];
      let wakes = 0;
      let pulls = 0;
      let joined = 0;
      let tokens = 0;
      for (const machine of sheet.machines) {
        const usage = sheet.usageOn(machine);
        let ids = byMachine.get(machine);
        if (!ids) byMachine.set(machine, (ids = new Set()));
        const previous = ids.size;
        let woke = false;
        for (const cell of usage?.wakes ?? []) {
          if (cell.kind !== "pull") continue;
          ids.add(cell.id);
          wakes += cell.wakes;
          woke = true;
        }
        threads += ids.size - previous;
        if (woke) where.push({ machine, harness: sheet.harness });
        for (const cell of usage?.pullSpend ?? []) {
          pulls += cell.pulls;
          joined += cell.joined;
          tokens += cell.tokens;
        }
      }
      if (threads < Math.max(1, options.minThreads)) continue;
      if (wakes <= options.maxWakes * threads) continue;
      findings.push({
        id: `pull-waiting:${sheet.harness}`,
        rule: "pull-waiting",
        level: "info",
        where,
        evidence: {
          wakes,
          threads,
          maxWakes: options.maxWakes,
          minThreads: options.minThreads,
          ...(pulls ? { pulls, joined, tokensAfterPull: tokens } : {}),
        },
        fixes: [],
      });
    }
    return findings;
  },
});
