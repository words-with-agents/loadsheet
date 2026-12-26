// The row builders `queryTables` calls, one per source of rows in a harness's Tally.
import type { Day, Usage } from "@loadsheet/schema";
import type { ModelPrice } from "../wrapped/types.ts";
import { PRICES, priceOf } from "../wrapped/usage.ts";
import type { QueryTables, TableRange, TallyPart } from "./tables.ts";

/** Per-call model-to-price cache for `addThreads` and `addUsage`. */
export type PriceCache = Map<string, ModelPrice | null>;

/** Format a UTC day number (days since Unix epoch) as `YYYY-MM-DD`, cached in `cache`. */
const dayOfNumber = (dayNum: number, cache: Map<number, string>): string => {
  let day = cache.get(dayNum);
  if (day === undefined) {
    day = new Date(dayNum * 86_400_000).toISOString().slice(0, 10);
    cache.set(dayNum, day);
  }
  return day;
};

/** Format epoch seconds as UTC to the minute (`YYYY-MM-DDTHH:MMZ`) using `cache`. */
export const utcMinuteOf = (at: number, cache: Map<number, string>): string => {
  const sec = Math.floor(Math.trunc(at * 1000) / 1000);
  const dayNum = Math.floor(sec / 86_400);
  const secOfDay = sec - dayNum * 86_400;
  const hour = (secOfDay / 3600) | 0;
  const minute = ((secOfDay - hour * 3600) / 60) | 0;
  const h = hour < 10 ? `0${hour}` : `${hour}`;
  const m = minute < 10 ? `0${minute}` : `${minute}`;
  return `${dayOfNumber(dayNum, cache)}T${h}:${m}Z`;
};

const rowUsd = (
  cell: {
    model: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite5m: number;
    cacheWrite1h: number;
  },
  cache: PriceCache,
): number | null => {
  let price = cache.get(cell.model);
  if (price === undefined) {
    price = priceOf(cell.model, PRICES) ?? null;
    cache.set(cell.model, price);
  }
  if (price === null) return null;
  const rest = cell.cacheWrite - cell.cacheWrite5m - cell.cacheWrite1h;
  return (
    (cell.input * price.input +
      cell.output * price.output +
      cell.cacheRead * price.cacheRead +
      (cell.cacheWrite5m + rest) * price.cacheWrite5m +
      cell.cacheWrite1h * price.cacheWrite1h) /
    1e6
  );
};

/** Which days and harnesses a TableRange keeps. */
export interface Keep {
  reads: (key: keyof QueryTables) => boolean;
  wanted: (harness: string) => boolean;
  inRange: (day: Day) => boolean;
}

interface AgentMeta {
  type: string | null;
  parent: string | null;
}

/** Subagent type and opener indexed by harness, thread id and subagent id. */
type AgentIndex = Map<string, Map<string, Map<string, AgentMeta>>>;

const agentMetaOf = (index: AgentIndex, harness: string, id: string, agent: string): AgentMeta => {
  let byId = index.get(harness);
  if (!byId) {
    byId = new Map();
    index.set(harness, byId);
  }
  let byAgent = byId.get(id);
  if (!byAgent) {
    byAgent = new Map();
    byId.set(id, byAgent);
  }
  let meta = byAgent.get(agent);
  if (!meta) {
    meta = { type: null, parent: null };
    byAgent.set(agent, meta);
  }
  return meta;
};

/**
 * Index the subagent types and openers a Tally's usage names, by harness, thread and subagent.
 * Returns null when the tally names neither so row builders can skip lookups entirely.
 */
export const indexAgents = (
  agents: Usage["agents"],
  tree?: Usage["agentTree"],
): AgentIndex | null => {
  if (!agents?.length && !tree?.length) return null;
  const index: AgentIndex = new Map();
  if (agents) {
    for (const each of agents) {
      agentMetaOf(index, each.harness, each.id, each.agent).type = each.type;
    }
  }
  if (tree) {
    for (const each of tree) {
      const parent = each.parent ?? null;
      if (parent !== null) {
        agentMetaOf(index, each.harness, each.id, each.agent).parent = parent;
      } else {
        const existing = index.get(each.harness)?.get(each.id)?.get(each.agent);
        if (existing) existing.parent = null;
      }
    }
  }
  return index.size > 0 ? index : null;
};

/** Reject runs outside the UTC window before formatting each distinct day once. */
export const runDays = ({ since, until }: TableRange, days = new Map<number, string>()) => {
  const start = Date.parse(since) / 1000;
  const end = Date.parse(until) / 1000 + 86_400;
  return (first: number) => {
    if (first < start || first >= end) return;
    return dayOfNumber(Math.floor(first / 86_400), days);
  };
};

/** Add one row per run in the harness's spend, with the agent type and opener its usage names. */
export const addRuns = (
  tables: QueryTables,
  tally: TallyPart["tally"],
  dayOfRun: ReturnType<typeof runDays>,
  byAgent: AgentIndex | null,
  include: (harness: string, id: string, type: string | null) => boolean,
) => {
  for (const cell of tally.spend ?? []) {
    const { harness, via, project, id, model, runs } = cell;
    const agent = cell.agent ?? null;
    const meta = agent === null ? undefined : byAgent?.get(harness)?.get(id)?.get(agent);
    const thread = agent === null ? ("main" as const) : ("subagent" as const);
    const agentType = meta?.type ?? null;
    if (!include(harness, id, agentType)) continue;
    const parent = meta?.parent ?? null;
    for (let index = 0; index + 5 < runs.length; index += 6) {
      const first = runs[index]!;
      const day = dayOfRun(first);
      if (day === undefined) continue;
      const since = runs[index + 5]!;
      tables.runs.push({
        day,
        harness,
        via,
        project,
        thread,
        id,
        agent,
        agentType,
        parent,
        model,
        first,
        last: runs[index + 1]!,
        requests: runs[index + 2]!,
        tokens: runs[index + 3]!,
        context: runs[index + 4]!,
        since: agent === null && since >= 0 ? since : null,
      });
    }
  }
};

/** The thread token, tool and compaction rows of one harness's Tally, added to `tables`. */
export const addThreads = (
  tables: QueryTables,
  tally: TallyPart["tally"],
  keep: Keep,
  byAgent: AgentIndex | null,
  priceCache: PriceCache,
) => {
  const threadTokens = keep.reads("threadTokens") ? tally.threadTokens : undefined;
  if (threadTokens?.length) {
    for (const cell of threadTokens) {
      if (!keep.inRange(cell.day) || !keep.wanted(cell.harness)) continue;
      const agent = cell.agent ?? null;
      const meta =
        agent === null ? undefined : byAgent?.get(cell.harness)?.get(cell.id)?.get(agent);
      tables.threadTokens.push({
        day: cell.day,
        harness: cell.harness,
        via: cell.via,
        project: cell.project,
        thread: agent === null ? "main" : "subagent",
        id: cell.id,
        agent,
        agentType: meta?.type ?? null,
        parent: meta?.parent ?? null,
        model: cell.model,
        requests: cell.requests,
        input: cell.input,
        output: cell.output,
        reasoning: cell.reasoning,
        cacheRead: cell.cacheRead,
        cacheWrite: cell.cacheWrite,
        cacheWrite5m: cell.cacheWrite5m,
        cacheWrite1h: cell.cacheWrite1h,
        unsplit: cell.unsplit,
        activeSeconds: cell.activeSeconds,
        first: cell.first,
        last: cell.last,
        usd: rowUsd(cell, priceCache),
      });
    }
  }
  for (const cell of keep.reads("threadTools") ? (tally.threadTools ?? []) : []) {
    if (!keep.inRange(cell.day) || !keep.wanted(cell.harness)) continue;
    const { day, harness, id, tool, calls, errors } = cell;
    tables.threadTools.push({ day, harness, id, agent: cell.agent ?? null, tool, calls, errors });
  }
  for (const cell of keep.reads("threadCompactions") ? (tally.threadCompactions ?? []) : []) {
    if (!keep.inRange(cell.day) || !keep.wanted(cell.harness)) continue;
    const { day, harness, id, thread, compactions, manual } = cell;
    tables.threadCompactions.push({
      day,
      harness,
      id,
      thread,
      agent: cell.agent ?? null,
      compactions,
      manual,
    });
  }
};

/** The ids an Item or a listing names: only a call of one of them is known to be a skill's. */
export const namedItems = ({ items, tally }: TallyPart): Set<string> => {
  const named = new Set<string>();
  for (const item of items) named.add(item.id);
  for (const cell of tally.cells) if (cell.sessions > 0) named.add(cell.item);
  for (const listed of tally.listedSkills ?? []) named.add(listed.item);
  return named;
};

/** The token, conversation and skill-call rows of one harness's usage, added to `tables`. */
export const addUsage = (
  tables: QueryTables,
  part: TallyPart,
  usage: Usage,
  keep: Keep,
  priceCache: PriceCache,
) => {
  for (const cell of keep.reads("tokens") ? usage.tokens : []) {
    if (!keep.inRange(cell.day) || !keep.wanted(cell.harness)) continue;
    tables.tokens.push({
      day: cell.day,
      harness: cell.harness,
      via: cell.via,
      project: cell.project,
      thread: cell.thread,
      model: cell.model,
      requests: cell.requests,
      input: cell.input,
      output: cell.output,
      reasoning: cell.reasoning,
      cacheRead: cell.cacheRead,
      cacheWrite: cell.cacheWrite,
      cacheWrite5m: cell.cacheWrite5m,
      cacheWrite1h: cell.cacheWrite1h,
      unsplit: cell.unsplit ?? 0,
      activeSeconds: cell.activeSeconds ?? 0,
      usd: rowUsd(cell, priceCache),
    });
  }
  for (const cell of keep.reads("conversations") ? usage.sessions : []) {
    if (!keep.inRange(cell.day) || !keep.wanted(cell.harness)) continue;
    tables.conversations.push({
      day: cell.day,
      harness: cell.harness,
      via: cell.via,
      project: cell.project,
      thread: cell.thread,
      sessions: cell.sessions,
      compacted: cell.compacted,
      compactions: cell.compactions,
      manualCompactions: cell.manualCompactions,
    });
  }
  if (keep.reads("skillCalls") && usage.skills?.length) {
    const named = namedItems(part);
    for (const cell of usage.skills) {
      if (!keep.inRange(cell.day) || !keep.wanted(cell.harness) || !named.has(cell.item)) continue;
      const { day, via, project, thread, item, calls } = cell;
      tables.skillCalls.push({ day, harness: cell.harness, via, project, thread, item, calls });
    }
  }
};
