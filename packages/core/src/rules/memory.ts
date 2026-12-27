import type { Finding, Fix, Id, Item, MemoryStats } from "@loadsheet/schema";
import type { RuleContext, RuleSheet } from "./rule.ts";

/** A project's memory index on one machine of one harness. */
export interface MemoryInstall {
  machine: string;
  harness: string;
  item: Item;
  memory: MemoryStats;
}

// runRules creates fresh visible sheets each run and shares them across rules.
const memoryItemsCache = new WeakMap<RuleSheet, Map<string, Item[]>>();

const memoryItemsOn = (sheet: RuleSheet, machine: string): Item[] => {
  let byMachine = memoryItemsCache.get(sheet);
  if (!byMachine) {
    byMachine = new Map();
    memoryItemsCache.set(sheet, byMachine);
  }
  let cached = byMachine.get(machine);
  if (cached !== undefined) return cached;
  cached = [];
  for (const item of sheet.itemsOn(machine)) {
    if (item.ref.kind === "memory" && item.memory?.folderDigest) cached.push(item);
  }
  byMachine.set(machine, cached);
  return cached;
};

/**
 * Every memory index the rules may judge, by item id: none in pack mode or for an ignored item.
 * Memory is no line of the sheet, so it comes from `itemsOn`, which the engine's ignore filter
 * does not reach.
 */
export const memoryInstalls = ({
  mode,
  sheets,
  config,
}: Pick<RuleContext, "mode" | "sheets" | "config">) => {
  const byItem = new Map<Id, MemoryInstall[]>();
  if (mode === "pack") return byItem;
  const ignored = config.ignore.length > 0 ? new Set(config.ignore) : null;
  for (const sheet of sheets) {
    for (const machine of sheet.machines) {
      const items = memoryItemsOn(sheet, machine);
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        if (ignored !== null && ignored.has(item.id)) continue;
        const install = { machine, harness: sheet.harness, item, memory: item.memory! };
        let list = byItem.get(item.id);
        if (!list) {
          list = [];
          byItem.set(item.id, list);
        }
        list.push(install);
      }
    }
  }
  return byItem;
};

/** One finding about a memory over the installs it holds on, with each install's fixes. */
export const memoryFinding = (
  rule: "heavy-memory" | "stale-memory",
  level: Finding["level"],
  item: Id,
  installs: MemoryInstall[],
  evidence: Record<string, number>,
  fixes: (install: MemoryInstall) => Fix[],
): Finding => ({
  id: `${rule}:${item}`,
  rule,
  level,
  item,
  where: installs.map(({ machine, harness }) => ({ machine, harness })),
  evidence,
  fixes: installs.flatMap(fixes),
});
