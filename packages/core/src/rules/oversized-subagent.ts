import type { Finding, Where } from "@loadsheet/schema";
import { byId, defineRule } from "./rule.ts";

interface Group {
  type: string;
  model: string;
  requests: number;
  context: number;
  where: Where[];
  lastWhere: Where | undefined;
}

const findingPrefix = (item: string) =>
  item.includes("@")
    ? `oversized-subagent:pair:${JSON.stringify(item)}@`
    : `oversized-subagent:${item}@`;

/** Read the full model from a finding. */
export const oversizedSubagentModel = ({ id, item }: Finding): string | undefined => {
  if (!item) return undefined;
  const prefix = findingPrefix(item);
  return id.startsWith(prefix) ? id.slice(prefix.length) : undefined;
};

/**
 * A subagent type whose requests on one model sent over maxContext input and cache tokens on
 * average, over at least minRequests requests in the window: every request pays for that context
 * again, so a large one on a large model costs the most. The history does not identify the
 * effective agent definition or model setting, so the rule cannot propose an exact edit.
 */
export const oversizedSubagent = defineRule({
  id: "oversized-subagent",
  needs: ["usage"],
  run: ({ sheets, options, config }) => {
    // Usage is no line of the sheet, so the engine's ignore filter does not reach it.
    let ignoredTypes: Set<string> | null = null;
    if (config.ignore.length > 0) {
      for (const id of config.ignore) {
        if (id.startsWith("subagent:")) {
          (ignoredTypes ??= new Set()).add(id.slice("subagent:".length));
        }
      }
    }
    const byType = new Map<string, Map<string, Group>>();
    const groups: Group[] = [];
    const seenWhere = new Map<string, Set<string>>();
    let hasDuplicateWhere = false;
    for (const sheet of sheets) {
      const harness = sheet.harness;
      let seenMachines = seenWhere.get(harness);
      if (!seenMachines) {
        seenMachines = new Set();
        seenWhere.set(harness, seenMachines);
      }
      for (const machine of sheet.machines) {
        const subagents = sheet.usageOn(machine)?.subagents;
        if (!subagents?.length) continue;
        if (seenMachines.has(machine)) hasDuplicateWhere = true;
        else seenMachines.add(machine);
        const whereObj: Where = { machine, harness };
        let lastType: string | undefined;
        let lastByModel: Map<string, Group> | undefined;
        for (let i = 0; i < subagents.length; i++) {
          const cell = subagents[i]!;
          if (ignoredTypes !== null && ignoredTypes.has(cell.type)) continue;
          if (cell.type !== lastType) {
            lastType = cell.type;
            lastByModel = byType.get(lastType);
            if (!lastByModel) {
              lastByModel = new Map();
              byType.set(lastType, lastByModel);
            }
          }
          let group = lastByModel!.get(cell.model);
          if (!group) {
            group = {
              type: cell.type,
              model: cell.model,
              requests: 0,
              context: 0,
              where: [whereObj],
              lastWhere: whereObj,
            };
            lastByModel!.set(cell.model, group);
            groups.push(group);
          } else if (group.lastWhere !== whereObj) {
            group.lastWhere = whereObj;
            if (
              !hasDuplicateWhere ||
              !group.where.some((w) => w.machine === machine && w.harness === harness)
            ) {
              group.where.push(whereObj);
            }
          }
          group.requests += cell.requests;
          group.context += cell.context;
        }
      }
    }
    const findings: Finding[] = [];
    const minRequests = Math.max(1, options.minRequests);
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!;
      if (group.requests < minRequests) continue;
      const context = Math.round(group.context / group.requests);
      if (context <= options.maxContext) continue;
      const item = `subagent:${group.type}`;
      findings.push({
        id: `${findingPrefix(item)}${group.model}`,
        rule: "oversized-subagent",
        level: "info",
        item,
        where: group.where,
        evidence: {
          context,
          requests: group.requests,
          contextTokens: group.context,
          maxContext: options.maxContext,
          minRequests: options.minRequests,
        },
        fixes: [],
      });
    }
    // The most context sent first: mean context times requests.
    const sent = (finding: Finding) => finding.evidence.context! * finding.evidence.requests!;
    return findings.sort((a, b) => sent(b) - sent(a) || byId(a, b));
  },
});
