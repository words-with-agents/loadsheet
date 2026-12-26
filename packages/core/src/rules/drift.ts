import type { Finding, Id, Where } from "@loadsheet/schema";
import { byId, defineRule } from "./rule.ts";

/** Where a skill is installed, and its digests by machine. */
interface Seen {
  where: Where[];
  digests: Map<string, string | Set<string>>;
}

/**
 * In fleet mode, a skill whose copies differ between machines: the same id with different digests.
 * Each machine holds the set of digests every harness there loads, and machines are compared by
 * that set, so two copies on one machine are a duplicate, not drift. Bringing a copy up to date is
 * its installer's work, so there is no fix.
 */
export const drift = defineRule({
  id: "drift",
  needs: [],
  // A sheet with no machine is a pack's; the machines are compared over every sheet.
  enough: (sheet) => sheet.machines.length > 0,
  run: ({ mode, sheets }) => {
    if (mode !== "fleet") return [];
    // Most skills have just one digest across the fleet. Only collect locations
    // and per-machine digest sets for skills with a second version.
    const first = new Map<Id, string>();
    const found = new Map<Id, Seen>();
    for (const sheet of sheets) {
      for (const { ref, item } of sheet.lines) {
        if (ref.kind !== "skill" || found.has(item)) continue;
        const copies = sheet.installs(item);
        if (!copies.length) continue;
        const digest = first.get(item) ?? copies[0]!.item.digest;
        first.set(item, digest);
        for (const copy of copies) {
          if (copy.item.digest !== digest) {
            found.set(item, { where: [], digests: new Map() });
            break;
          }
        }
      }
    }
    if (!found.size) return [];
    for (const sheet of sheets) {
      for (const line of sheet.lines) {
        const known = found.get(line.item);
        if (!known || line.ref.kind !== "skill") continue;
        for (const { machine, item } of sheet.installs(line.item)) {
          const prev = known.digests.get(machine);
          if (prev === undefined) {
            known.digests.set(machine, item.digest);
          } else if (typeof prev === "string") {
            if (prev !== item.digest) known.digests.set(machine, new Set([prev, item.digest]));
          } else {
            prev.add(item.digest);
          }
          const last = known.where.at(-1);
          // Installs come by machine, so a machine's second copy follows its first.
          if (last?.machine !== machine || last.harness !== sheet.harness)
            known.where.push({ machine, harness: sheet.harness });
        }
      }
    }
    const findings: Finding[] = [];
    for (const [item, { where, digests }] of found) {
      if (digests.size < 2) continue;
      let firstVersion: string | undefined;
      let differs = false;
      for (const entry of digests.values()) {
        const version = typeof entry === "string" ? entry : [...entry].sort().join(",");
        if (firstVersion === undefined) firstVersion = version;
        else if (version !== firstVersion) {
          differs = true;
          break;
        }
      }
      if (!differs) continue;
      const variants = new Set<string>();
      for (const entry of digests.values()) {
        if (typeof entry === "string") variants.add(entry);
        else for (const digest of entry) variants.add(digest);
      }
      findings.push({
        id: `drift:${item}`,
        rule: "drift",
        level: "fix",
        item,
        where,
        evidence: {
          variants: variants.size,
          machines: digests.size,
        },
        fixes: [],
      });
    }
    return findings.sort(byId);
  },
});
