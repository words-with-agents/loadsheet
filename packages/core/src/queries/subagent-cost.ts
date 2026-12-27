import { defineQuery, periods, titled, type QueryRow } from "./query.ts";
import type { RunRow } from "./tables.ts";

interface Group {
  type: string;
  model: string;
  agents: Map<string, Map<string, Set<string | null>>>;
  last?: RunRow;
  subagents: number;
  requests: number;
  tokens: number;
  context: number;
}

export const subagentCost = defineQuery({
  id: "subagent-cost",
  title: "Subagent cost by type and model",
  why: "Which subagent types, on which models, take the most tokens, and how large each request's context is: where a cheaper model or a smaller brief saves the most.",
  when: "After changing subagent definitions, their models or how often agents delegate, with --split-at the day of the change.",
  related: ["spend-share", "wakes"],
  run: (tables, options) => {
    const buckets = periods(options.splitAt).map((period) => ({
      ...period,
      groups: new Map<string, Map<string, Group>>(),
    }));
    let requests = 0;
    let typed = 0;
    let runTokens = 0;
    for (const row of tables.runs) {
      if (row.thread !== "subagent") continue;
      requests += row.requests;
      runTokens += row.tokens;
      if (row.agentType !== null) typed += row.requests;

      const { groups } = buckets[0]!.has(row.day) ? buckets[0]! : buckets[1]!;
      const type = row.agentType ?? "(untyped)";
      let models = groups.get(type);
      if (!models) groups.set(type, (models = new Map()));
      let group = models.get(row.model);
      if (!group) {
        group = {
          type,
          model: row.model,
          agents: new Map(),
          subagents: 0,
          requests: 0,
          tokens: 0,
          context: 0,
        };
        models.set(row.model, group);
      }
      group.requests += row.requests;
      group.tokens += row.tokens;
      group.context += row.context;

      // Consecutive runs often belong to one agent. Count it once even if it returns later.
      const { last } = group;
      if (last?.agent === row.agent && last.id === row.id && last.harness === row.harness) continue;
      group.last = row;
      let threads = group.agents.get(row.harness);
      if (!threads) group.agents.set(row.harness, (threads = new Map()));
      let agents = threads.get(row.id);
      if (!agents) threads.set(row.id, (agents = new Set()));
      if (!agents.has(row.agent)) {
        agents.add(row.agent);
        group.subagents++;
      }
    }
    const sections = buckets.map(({ name, groups }) => {
      const rows: QueryRow[] = [...groups.values()]
        .flatMap((models) => [...models.values()])
        .sort((a, b) => b.tokens - a.tokens || (a.type < b.type ? -1 : +(a.type > b.type)))
        .map((group) => ({
          type: group.type,
          model: group.model,
          subagents: group.subagents,
          requests: group.requests,
          tokens: group.tokens,
          context: group.requests ? Math.round(group.context / group.requests) : null,
        }));
      return {
        title: titled("Subagents", name),
        columns: [
          { key: "type", label: "type" },
          { key: "model", label: "model" },
          { key: "subagents", label: "subagents", format: "count" as const },
          { key: "requests", label: "requests", format: "count" as const },
          { key: "tokens", label: "tokens", format: "tokens" as const },
          { key: "context", label: "mean context", format: "tokens" as const },
        ],
        rows,
      };
    });
    // Every harness's subagent tokens, so one whose subagents add no runs shows as unmatched.
    let tokens = 0;
    for (const row of tables.tokens) {
      if (row.thread === "subagent")
        tokens += row.input + row.output + row.cacheRead + row.cacheWrite + row.unsplit;
    }
    return {
      sections,
      coverage: [
        {
          join: "subagent requests whose type is known",
          matched: typed,
          total: requests,
          unit: "requests",
        },
        {
          join: "subagent tokens (tokens table) found in runs",
          matched: Math.min(runTokens, tokens),
          total: tokens,
          unit: "tokens",
        },
      ],
      notes: [
        "Mean context: input and cache tokens per request, the prompt each request sent.",
        "A subagent whose transcript does not name it adds no runs, so its tokens are in the tokens table only.",
        "(untyped): the call that started the subagent was not read, as when it started before the range.",
      ],
    };
  },
});
