// The row builders `queryTables` calls, one per source of rows in a harness's Tally.
import type { Day } from "@loadsheet/schema";
import type { Usage } from "@loadsheet/schema";
import { cellUsd } from "../wrapped.ts";
import type { QueryTables, TallyPart } from "./tables.ts";

/** Which days and harnesses a TableRange keeps. */
export interface Keep {
  wanted: (harness: string) => boolean;
  inRange: (day: Day) => boolean;
}

/**
 * The thread columns of a row: main or subagent, and the subagent's type and opener as the Tally's
 * usage names them.
 */
const threadColumns = (tally: TallyPart["tally"]) => {
  const types = new Map(
    (tally.usage?.agents ?? []).map((each) => [
      [each.harness, each.id, each.agent].join(" "),
      each.type,
    ]),
  );
  const openers = new Map(
    (tally.usage?.agentTree ?? []).map((each) => [
      [each.harness, each.id, each.agent].join(" "),
      each.parent,
    ]),
  );
  return (harness: string, id: string, agent: string | null) => {
    const key = [harness, id, agent].join(" ");
    return {
      thread: agent === null ? ("main" as const) : ("subagent" as const),
      id,
      agent,
      agentType: types.get(key) ?? null,
      parent: openers.get(key) ?? null,
    };
  };
};

/** Add one row per run in the harness's spend, with the agent type and opener its usage names. */
export const addRuns = (tables: QueryTables, tally: TallyPart["tally"], keep: Keep) => {
  const columnsOf = threadColumns(tally);
  for (const cell of tally.spend ?? []) {
    if (!keep.wanted(cell.harness)) continue;
    const { via, project, model } = cell;
    const agent = cell.agent ?? null;
    const thread = columnsOf(cell.harness, cell.id, agent);
    for (let index = 0; index + 5 < cell.runs.length; index += 6) {
      const [first, last, requests, tokens, context, since] = cell.runs.slice(index, index + 6);
      const day = new Date(first! * 1000).toISOString().slice(0, 10);
      if (!keep.inRange(day)) continue;
      tables.runs.push({
        day,
        harness: cell.harness,
        via,
        project,
        ...thread,
        model,
        first: first!,
        last: last!,
        requests: requests!,
        tokens: tokens!,
        context: context!,
        since: agent === null && since! >= 0 ? since! : null,
      });
    }
  }
};

/** The thread token, thread tool and title rows of one harness's Tally, added to `tables`. */
export const addThreads = (tables: QueryTables, tally: TallyPart["tally"], keep: Keep) => {
  const columnsOf = threadColumns(tally);
  for (const cell of tally.threadTokens ?? []) {
    if (!keep.inRange(cell.day) || !keep.wanted(cell.harness)) continue;
    tables.threadTokens.push({
      day: cell.day,
      harness: cell.harness,
      via: cell.via,
      project: cell.project,
      ...columnsOf(cell.harness, cell.id, cell.agent ?? null),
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
      usd: cellUsd(cell) ?? null,
    });
  }
  for (const cell of tally.threadTools ?? []) {
    if (!keep.inRange(cell.day) || !keep.wanted(cell.harness)) continue;
    const { day, harness, id, tool, calls, errors } = cell;
    tables.threadTools.push({ day, harness, id, agent: cell.agent ?? null, tool, calls, errors });
  }
  for (const cell of tally.threadCompactions ?? []) {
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

/** The token, conversation and skill-call rows of one harness's usage, added to `tables`. */
export const addUsage = (
  tables: QueryTables,
  { items, tally }: TallyPart,
  usage: Usage,
  keep: Keep,
) => {
  for (const cell of usage.tokens) {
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
      usd: cellUsd(cell) ?? null,
    });
  }
  for (const cell of usage.sessions) {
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
  const named = new Set([
    ...items.map((item) => item.id),
    ...tally.cells.filter((cell) => cell.sessions > 0).map((cell) => cell.item),
    ...(tally.listedSkills ?? []).map((listed) => listed.item),
  ]);
  for (const cell of usage.skills ?? []) {
    if (!keep.inRange(cell.day) || !keep.wanted(cell.harness) || !named.has(cell.item)) continue;
    const { day, via, project, thread, item, calls } = cell;
    tables.skillCalls.push({ day, harness: cell.harness, via, project, thread, item, calls });
  }
};
