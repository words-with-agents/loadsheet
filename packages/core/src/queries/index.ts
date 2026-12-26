import { costPerMergedPull } from "./cost-per-merged-pull.ts";
import { firstTurnContext } from "./first-turn-context.ts";
import { memoryWeight } from "./memory-weight.ts";
import type { NamedQuery } from "./query.ts";
import { skillWeight } from "./skill-weight.ts";
import { spendAfterPull } from "./spend-after-pull.ts";
import { spendShare } from "./spend-share.ts";
import { subagentCost } from "./subagent-cost.ts";
import type { QueryTables } from "./tables.ts";
import { wakes } from "./wakes.ts";

type RegisteredQuery = NamedQuery & { tables: ReadonlySet<keyof QueryTables> };

const reads = (query: NamedQuery, ...keys: (keyof QueryTables)[]): RegisteredQuery => ({
  ...query,
  tables: new Set(keys),
});

/** The named queries and the tables each reads. */
export const queries: readonly RegisteredQuery[] = [
  reads(spendShare, "tokens"),
  reads(skillWeight, "items", "skillCalls"),
  reads(firstTurnContext, "sessions", "firstTurns"),
  reads(subagentCost, "runs", "tokens"),
  reads(wakes, "wakes", "runs"),
  reads(spendAfterPull, "pulls", "runs"),
  reads(costPerMergedPull, "pulls", "runs"),
  reads(memoryWeight, "items"),
];

export const findQuery = (id: string) => queries.find((query) => query.id === id);
