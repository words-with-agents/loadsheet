import type { Finding, Id } from "@loadsheet/schema";
import { installsOf, removeFixes, uniqueFixes } from "../fixes.ts";
import { byWaste, defineRule, tokensOf, type Hit, type Install, type RuleSheet } from "./rule.ts";

interface Mismatch extends Hit {
  /** The installs every harness that loads them leaves unused on their machine. */
  installs: Install[];
  /** Sessions of this harness on those machines. */
  sessions: number;
}

/**
 * A skill path loaded on a machine only by harnesses that had fewer than minSessions sessions there
 * in the window. Loaders and sessions are read before filtering, and a harness that cannot tell
 * its sessions on that machine counts as used. Fixes go through the same guard as a dead skill.
 */
export const harnessMismatch = defineRule({
  id: "harness-mismatch",
  // Each install is judged by its own machine's coverage, so a machine that cannot tell does not
  // silence one that can; a sheet none of whose machines can tell is skipped, and one with no
  // machine is a pack's.
  needs: [],
  blind: (sheet, unfiltered) =>
    sheet.machines.length > 0 &&
    sheet.machines.every((machine) => unfiltered.sessions(machine, sheet.harness) === undefined)
      ? ["listing"]
      : [],
  enough: (sheet) => sheet.machines.length > 0,
  run: ({ sheets, options, unfiltered }) => {
    const unusedByMachine = new Map<string, Map<string, boolean>>();
    const isUnusedOn = (machine: string, harness: string) => {
      let map = unusedByMachine.get(machine);
      if (!map) {
        map = new Map();
        unusedByMachine.set(machine, map);
      }
      const known = map.get(harness);
      if (known !== undefined) return known;
      const sessions = unfiltered.sessions(machine, harness);
      const belowMinimum = sessions !== undefined && sessions < options.minSessions;
      map.set(harness, belowMinimum);
      return belowMinimum;
    };
    const unusedMachines = new Set<string>();
    const unusedSheets: RuleSheet[] = [];
    for (const sheet of sheets) {
      let hasUnused = false;
      for (const machine of sheet.machines) {
        if (isUnusedOn(machine, sheet.harness)) {
          unusedMachines.add(machine);
          hasUnused = true;
        }
      }
      if (hasUnused) unusedSheets.push(sheet);
    }
    if (unusedMachines.size === 0) return [];

    const keptPaths = new Map<string, Set<string>>();
    for (const machine of unfiltered.machines) {
      if (!unusedMachines.has(machine)) continue;
      const paths = new Set<string>();
      for (const item of unfiltered.items(machine)) {
        if (
          item.ref.kind === "skill" &&
          !item.harnesses.every((harness) => isUnusedOn(machine, harness))
        ) {
          paths.add(item.path);
        }
      }
      keptPaths.set(machine, paths);
    }
    const hits = new Map<Id, Mismatch[]>();
    for (const sheet of unusedSheets) {
      for (const line of sheet.lines) {
        if (line.ref.kind !== "skill") continue;
        const installs = installsOf(sheet, line).filter(
          ({ machine, item }) =>
            isUnusedOn(machine, sheet.harness) && !keptPaths.get(machine)?.has(item.path),
        );
        if (!installs.length) continue;
        const machines = [...new Set(installs.map(({ machine }) => machine))];
        const sessions = machines.reduce(
          (total, machine) => total + (unfiltered.sessions(machine, sheet.harness) ?? 0),
          0,
        );
        const hit = { sheet, line: { ...line, machines }, installs, sessions };
        let group = hits.get(line.item);
        if (!group) {
          group = [];
          hits.set(line.item, group);
        }
        group.push(hit);
      }
    }
    const findings: Finding[] = [];
    for (const [item, group] of hits) {
      findings.push({
        id: `harness-mismatch:${item}`,
        rule: "harness-mismatch",
        level: "fix",
        item,
        where: group.flatMap(({ sheet, line }) =>
          line.machines.map((machine) => ({ machine, harness: sheet.harness })),
        ),
        evidence: {
          sessions: group.reduce((total, hit) => total + hit.sessions, 0),
          minSessions: options.minSessions,
        },
        savesTokens: tokensOf(group),
        // Only the installs judged are removed, through a sheet that holds no other.
        fixes: uniqueFixes(
          group.flatMap(({ sheet, line, installs }) =>
            removeFixes({ ...sheet, installs: () => installs }, line, unfiltered),
          ),
        ),
      });
    }
    return findings.sort(byWaste);
  },
});
