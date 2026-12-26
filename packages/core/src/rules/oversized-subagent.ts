import type { Finding, Where } from "@loadsheet/schema";
import { byId, defineRule } from "./rule.ts";

interface Group {
  type: string;
  model: string;
  requests: number;
  context: number;
  where: Map<string, Where>;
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
    const ignored = new Set(config.ignore);
    const groups = new Map<string, Group>();
    for (const sheet of sheets) {
      for (const machine of sheet.machines) {
        for (const cell of sheet.usageOn(machine)?.subagents ?? []) {
          if (ignored.has(`subagent:${cell.type}`)) continue;
          const key = JSON.stringify([cell.type, cell.model]);
          let group = groups.get(key);
          if (!group) {
            group = {
              type: cell.type,
              model: cell.model,
              requests: 0,
              context: 0,
              where: new Map(),
            };
            groups.set(key, group);
          }
          group.requests += cell.requests;
          group.context += cell.context;
          group.where.set(JSON.stringify([machine, sheet.harness]), {
            machine,
            harness: sheet.harness,
          });
        }
      }
    }
    const findings: Finding[] = [];
    for (const group of groups.values()) {
      if (group.requests < Math.max(1, options.minRequests)) continue;
      const context = Math.round(group.context / group.requests);
      if (context <= options.maxContext) continue;
      const item = `subagent:${group.type}`;
      findings.push({
        id: `${findingPrefix(item)}${group.model}`,
        rule: "oversized-subagent",
        level: "info",
        item,
        where: [...group.where.values()],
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
