// Usage counters summed over machines. core cannot import kit's Accumulator, so this sums the
// cells a Scan already holds; the cells are additive, so summing them is all a Report needs, but
// for the limits, a gauge that keeps the latest reading.
import { joinRuns, mergeUsageLimit, retainUsageAgents, titleKey } from "@loadsheet/schema/helpers";
import type {
  Usage,
  UsageActivityCell,
  UsageAgentNode,
  UsageHourCell,
  UsageLimitCell,
  UsagePullCell,
  UsagePullSpendCell,
  UsageSessionCell,
  UsageSkillCell,
  UsageSubagentCell,
  UsageThreadCell,
  UsageTitle,
  UsageTokenCell,
  UsageToolCell,
  UsageTurnCell,
  UsageWakeCell,
} from "@loadsheet/schema";
import { compare } from "./common.ts";
import { PULL_COUNTS } from "./pulls.ts";

const SEP = "\u0000";
const sessionKey = (cell: UsageSessionCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.thread}`;
const tokenKey = (cell: UsageTokenCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.thread}${SEP}${cell.model}`;
const turnKey = (cell: UsageTurnCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.thread}`;
const hourKey = (cell: UsageHourCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.thread}${SEP}${cell.hour >= 0 && cell.hour < 10 ? `0${cell.hour}` : String(cell.hour).padStart(2, "0")}`;
const toolKey = (cell: UsageToolCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.thread}${SEP}${cell.tool}`;
const skillKey = (cell: UsageSkillCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.thread}${SEP}${cell.item}`;
const threadKey = (cell: UsageThreadCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.id}`;
const activityKey = (cell: UsageActivityCell) =>
  `${cell.harness}${SEP}${cell.id}${SEP}${cell.via}${SEP}${cell.agent ?? ""}${SEP}${cell.project}${SEP}${cell.model}`;
const agentKey = (cell: { harness: string; id: string; agent?: string }) =>
  `${cell.harness}${SEP}${cell.id}${SEP}${cell.agent ?? ""}`;
const limitKey = (cell: UsageLimitCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${String(cell.windowMinutes).padStart(9, "0")}`;
const pullKey = (cell: UsagePullCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.project}${SEP}${cell.model}`;
const subagentKey = (cell: UsageSubagentCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.type}${SEP}${cell.model}`;
export const wakeKey = (cell: UsageWakeCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.id}${SEP}${cell.kind}`;
export const pullSpendKey = (cell: Pick<UsagePullSpendCell, "day" | "harness" | "via">) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}`;

const DAY_CACHE_LIMIT = 4096;
const dayCache = new Map<number, string>();
/** The UTC day of a time in seconds since the epoch, as the Accumulator dates a run. */
const dayOfSeconds = (seconds: number) => {
  const dayIndex = Math.floor(seconds / 86_400);
  let day = dayCache.get(dayIndex);
  if (day === undefined) {
    day = new Date(dayIndex * 86_400_000).toISOString().slice(0, 10);
    if (dayCache.size >= DAY_CACHE_LIMIT) dayCache.clear();
    dayCache.set(dayIndex, day);
  }
  return day;
};

export const cmpSession = (a: UsageSessionCell, b: UsageSessionCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1) ||
  (a.project === b.project ? 0 : a.project < b.project ? -1 : 1) ||
  (a.thread === b.thread ? 0 : a.thread < b.thread ? -1 : 1);

export const cmpToken = (a: UsageTokenCell, b: UsageTokenCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1) ||
  (a.project === b.project ? 0 : a.project < b.project ? -1 : 1) ||
  (a.thread === b.thread ? 0 : a.thread < b.thread ? -1 : 1) ||
  (a.model === b.model ? 0 : a.model < b.model ? -1 : 1);

export const cmpTurn = (a: UsageTurnCell, b: UsageTurnCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1) ||
  (a.project === b.project ? 0 : a.project < b.project ? -1 : 1) ||
  (a.thread === b.thread ? 0 : a.thread < b.thread ? -1 : 1);

export const cmpHour = (a: UsageHourCell, b: UsageHourCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.thread === b.thread ? 0 : a.thread < b.thread ? -1 : 1) ||
  a.hour - b.hour;

export const cmpTool = (a: UsageToolCell, b: UsageToolCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.thread === b.thread ? 0 : a.thread < b.thread ? -1 : 1) ||
  (a.tool === b.tool ? 0 : a.tool < b.tool ? -1 : 1);

export const cmpSkill = (a: UsageSkillCell, b: UsageSkillCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1) ||
  (a.project === b.project ? 0 : a.project < b.project ? -1 : 1) ||
  (a.thread === b.thread ? 0 : a.thread < b.thread ? -1 : 1) ||
  (a.item === b.item ? 0 : a.item < b.item ? -1 : 1);

export const cmpLimit = (a: UsageLimitCell, b: UsageLimitCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  a.windowMinutes - b.windowMinutes;

export const cmpPull = (a: UsagePullCell, b: UsagePullCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1) ||
  (a.project === b.project ? 0 : a.project < b.project ? -1 : 1) ||
  (a.model === b.model ? 0 : a.model < b.model ? -1 : 1);

export const cmpThread = (a: UsageThreadCell, b: UsageThreadCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1) ||
  (a.project === b.project ? 0 : a.project < b.project ? -1 : 1) ||
  (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);

export const cmpTitle = (a: UsageTitle, b: UsageTitle) =>
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);

export const cmpActivity = (a: UsageActivityCell, b: UsageActivityCell) =>
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.id === b.id ? 0 : a.id < b.id ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1) ||
  compare(a.agent ?? "", b.agent ?? "") ||
  (a.project === b.project ? 0 : a.project < b.project ? -1 : 1) ||
  (a.model === b.model ? 0 : a.model < b.model ? -1 : 1);

export const cmpAgent = (
  a: { harness: string; id: string; agent?: string },
  b: { harness: string; id: string; agent?: string },
) =>
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.id === b.id ? 0 : a.id < b.id ? -1 : 1) ||
  compare(a.agent ?? "", b.agent ?? "");

export const cmpSubagent = (a: UsageSubagentCell, b: UsageSubagentCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1) ||
  (a.type === b.type ? 0 : a.type < b.type ? -1 : 1) ||
  (a.model === b.model ? 0 : a.model < b.model ? -1 : 1);

export const cmpWake = (a: UsageWakeCell, b: UsageWakeCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1) ||
  (a.id === b.id ? 0 : a.id < b.id ? -1 : 1) ||
  (a.kind === b.kind ? 0 : a.kind < b.kind ? -1 : 1);

export const cmpPullSpend = (a: UsagePullSpendCell, b: UsagePullSpendCell) =>
  (a.day === b.day ? 0 : a.day < b.day ? -1 : 1) ||
  (a.harness === b.harness ? 0 : a.harness < b.harness ? -1 : 1) ||
  (a.via === b.via ? 0 : a.via < b.via ? -1 : 1);

const sorted = <T>(cells: Map<string, T>): T[] =>
  [...cells.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, cell]) => cell);

const cloneTurn = (cell: UsageTurnCell): UsageTurnCell =>
  cell.longer ? { ...cell, longer: [...cell.longer] } : { ...cell };
const identity = <T>(cell: T): T => cell;

const combineSession = (into: UsageSessionCell, from: UsageSessionCell): UsageSessionCell => {
  into.sessions += from.sessions;
  into.compacted += from.compacted;
  into.compactions += from.compactions;
  into.manualCompactions += from.manualCompactions;
  if (from.spoke) into.spoke = (into.spoke ?? 0) + from.spoke;
  if (from.yelled) into.yelled = (into.yelled ?? 0) + from.yelled;
  return into;
};

const combineToken = (into: UsageTokenCell, from: UsageTokenCell): UsageTokenCell => {
  into.requests += from.requests;
  into.input += from.input;
  into.output += from.output;
  into.reasoning += from.reasoning;
  into.cacheRead += from.cacheRead;
  into.cacheWrite += from.cacheWrite;
  into.cacheWrite5m += from.cacheWrite5m;
  into.cacheWrite1h += from.cacheWrite1h;
  into.cacheRewrite += from.cacheRewrite;
  if (from.unsplit) into.unsplit = (into.unsplit ?? 0) + from.unsplit;
  if (from.activeSeconds) into.activeSeconds = (into.activeSeconds ?? 0) + from.activeSeconds;
  return into;
};

const combineTurn = (into: UsageTurnCell, from: UsageTurnCell): UsageTurnCell => {
  into.turns += from.turns;
  into.interrupted += from.interrupted;
  into.timed += from.timed;
  into.durationMs += from.durationMs;
  into.toolCalls += from.toolCalls;
  into.withSubagents += from.withSubagents;
  if (from.spoke) into.spoke = (into.spoke ?? 0) + from.spoke;
  if (from.yelled) into.yelled = (into.yelled ?? 0) + from.yelled;
  if (from.shouted) into.shouted = (into.shouted ?? 0) + from.shouted;
  if (from.swore) into.swore = (into.swore ?? 0) + from.swore;
  if (from.thanked) into.thanked = (into.thanked ?? 0) + from.thanked;
  if (from.longer) {
    if (!into.longer) {
      into.longer = [...from.longer];
    } else {
      for (let i = 0; i < from.longer.length; i++) into.longer[i]! += from.longer[i]!;
    }
  }
  return into;
};

const combineHour = (into: UsageHourCell, from: UsageHourCell): UsageHourCell => {
  into.requests += from.requests;
  into.turns += from.turns;
  if (from.activeSeconds) into.activeSeconds = (into.activeSeconds ?? 0) + from.activeSeconds;
  return into;
};

const combineTool = (into: UsageToolCell, from: UsageToolCell): UsageToolCell => {
  into.calls += from.calls;
  if (from.unattributedMcp) {
    into.unattributedMcp = (into.unattributedMcp ?? 0) + from.unattributedMcp;
  }
  return into;
};

const combineSkill = (into: UsageSkillCell, from: UsageSkillCell): UsageSkillCell => {
  into.calls += from.calls;
  return into;
};

const combinePull = (into: UsagePullCell, from: UsagePullCell): UsagePullCell => {
  for (const count of PULL_COUNTS) into[count] += from[count];
  return into;
};

const combineThread = (into: UsageThreadCell, from: UsageThreadCell): UsageThreadCell => {
  into.requests += from.requests;
  into.tokens += from.tokens;
  return into;
};

const combineSubagent = (into: UsageSubagentCell, from: UsageSubagentCell): UsageSubagentCell => {
  into.requests += from.requests;
  into.context += from.context;
  return into;
};

const combineWake = (into: UsageWakeCell, from: UsageWakeCell): UsageWakeCell => {
  into.wakes += from.wakes;
  return into;
};

const combinePullSpend = (
  into: UsagePullSpendCell,
  from: UsagePullSpendCell,
): UsagePullSpendCell => {
  into.pulls += from.pulls;
  into.joined += from.joined;
  into.tokens += from.tokens;
  return into;
};

const combineActivity = (into: UsageActivityCell, from: UsageActivityCell): UsageActivityCell => {
  into.runs = joinRuns(into.runs, from.runs);
  return into;
};

const takeLater = <T>(_into: T, from: T): T => from;

const combineAgentNode = (into: UsageAgentNode, from: UsageAgentNode): UsageAgentNode =>
  from.parent !== undefined ? from : into;

/** Read each sorted run once. A duplicate or out-of-order key restarts this field in the Map path. */
const mergeRuns = <T>(
  runs: (readonly T[])[],
  cmp: (a: T, b: T) => number,
  clone: (cell: T) => T,
  combine: (into: T, from: T) => T,
  valid?: (cell: T) => boolean,
): T[] | undefined => {
  const count = runs.length;
  if (!count) return [];
  const first = runs[0]!;
  if (count === 1) {
    const out: T[] = [];
    for (let i = 0; i < first.length; i++) {
      const cell = first[i]!;
      if ((valid && !valid(cell)) || (i && cmp(first[i - 1]!, cell) >= 0)) return;
      out[i] = clone(cell);
    }
    return out;
  }

  const out: T[] = [];
  if (count === 2) {
    const second = runs[1]!;
    let i = 0;
    let j = 0;
    while (i < first.length || j < second.length) {
      const order = i === first.length ? 1 : j === second.length ? -1 : cmp(first[i]!, second[j]!);
      if (order <= 0) {
        const cell = first[i++]!;
        if ((valid && !valid(cell)) || (i < first.length && cmp(cell, first[i]!) >= 0)) return;
        out.push(clone(cell));
      }
      if (order >= 0) {
        const cell = second[j++]!;
        if ((valid && !valid(cell)) || (j < second.length && cmp(cell, second[j]!) >= 0)) return;
        if (order === 0) out[out.length - 1] = combine(out[out.length - 1]!, cell);
        else out.push(clone(cell));
      }
    }
    return out;
  }

  // Each branch remembers the loser of its last comparison. Only the winning run
  // advances, so replay just its path to the root. Earlier scans win ties.
  const positions = new Uint32Array(count);
  const heads = runs.map((run) => run[0]);
  const losers = new Int32Array(count).fill(-1);
  const replay = (winner: number) => {
    for (let branch = (winner + count) >> 1; branch; branch >>= 1) {
      const other = losers[branch]!;
      if (other === -1) {
        losers[branch] = winner;
        return;
      }
      const a = heads[winner];
      const b = heads[other];
      if (b === undefined) continue;
      const order = a === undefined ? 1 : cmp(a, b);
      if (order > 0 || (order === 0 && other < winner)) {
        losers[branch] = winner;
        winner = other;
      }
    }
    losers[0] = winner;
  };
  for (let i = count - 1; i >= 0; i--) replay(i);
  let last: T | undefined;
  for (;;) {
    const run = losers[0]!;
    const cell = heads[run];
    if (cell === undefined) return out;
    const source = runs[run]!;
    const position = ++positions[run]!;
    const next = position < source.length ? source[position] : undefined;
    if ((valid && !valid(cell)) || (next !== undefined && cmp(cell, next) >= 0)) return;
    heads[run] = next;
    replay(run);
    if (last !== undefined && cmp(last, cell) === 0) {
      last = combine(last, cell);
      out[out.length - 1] = last;
    } else {
      last = clone(cell);
      out.push(last);
    }
  }
};

const mergeUsageField = <T>(
  list: readonly Usage[],
  get: (usage: Usage) => readonly T[] | undefined,
  cmp: (a: T, b: T) => number,
  key: (cell: T) => string,
  clone: (cell: T) => T,
  combine: (into: T, from: T) => T,
  keep?: (cell: T) => boolean,
  valid?: (cell: T) => boolean,
): T[] => {
  const runs: (readonly T[])[] = [];
  for (const usage of list) {
    const src = get(usage);
    if (!src?.length) continue;
    const run = keep ? src.filter((cell) => keep(cell)) : src;
    if (run.length) runs.push(run);
  }
  const merged = mergeRuns(runs, cmp, clone, combine, valid);
  if (merged) return merged;
  const map = new Map<string, T>();
  for (const src of runs) {
    for (const cell of src) {
      const id = key(cell);
      const known = map.get(id);
      if (known === undefined) map.set(id, clone(cell));
      else map.set(id, combine(known, cell));
    }
  }
  return sorted(map);
};

const mergeActivity = (
  list: readonly Usage[],
  keep?: (cell: { day: string; harness: string; via?: string }) => boolean,
): UsageActivityCell[] => {
  const runs: (readonly UsageActivityCell[])[] = [];
  for (const { activity } of list) {
    if (!activity?.length) continue;
    if (!keep) {
      runs.push(activity);
      continue;
    }
    const filtered: UsageActivityCell[] = [];
    for (const cell of activity) {
      const kept: number[] = [];
      for (let i = 0; i + 2 < cell.runs.length; i += 3) {
        const day = dayOfSeconds(cell.runs[i + 1]!);
        if (keep({ day, harness: cell.harness, via: cell.via }))
          kept.push(cell.runs[i]!, cell.runs[i + 1]!, cell.runs[i + 2]!);
      }
      if (kept.length) filtered.push({ ...cell, runs: kept });
    }
    if (filtered.length) runs.push(filtered);
  }
  const merged = mergeRuns(
    runs,
    cmpActivity,
    (cell) => ({ ...cell, runs: cell.runs.slice() }),
    combineActivity,
    (cell) => cell.runs.length > 0 && cell.runs.length % 3 === 0,
  );
  if (merged) return merged;
  const map = new Map<string, UsageActivityCell>();
  for (const src of runs) {
    for (const cell of src) {
      const len = cell.runs.length - (cell.runs.length % 3);
      if (!len) continue;
      const keptRuns = cell.runs.slice(0, len);
      const id = activityKey(cell);
      const known = map.get(id);
      map.set(id, { ...cell, runs: known ? joinRuns(known.runs, keptRuns) : keptRuns });
    }
  }
  return sorted(map);
};

/** Activity, agent types and openers are each sorted by harness and thread. */
export const activeAgents = (activity: UsageActivityCell[]) => {
  const ran = new Map<string, Map<string, Set<string>>>();
  let lastHarness: string | undefined;
  let lastId: string | undefined;
  let ids: Map<string, Set<string>> | undefined;
  let names: Set<string> | undefined;
  for (const cell of activity) {
    // A main thread has no agent metadata.
    if (cell.agent === undefined) continue;
    if (cell.harness !== lastHarness) {
      lastHarness = cell.harness;
      lastId = undefined;
      ids = new Map();
      ran.set(lastHarness, ids);
    }
    if (cell.id !== lastId) {
      lastId = cell.id;
      names = new Set();
      ids!.set(lastId, names);
    }
    names!.add(cell.agent);
  }
  return ({ harness, id, agent }: UsageAgentNode) => {
    if (harness !== lastHarness) {
      lastHarness = harness;
      lastId = undefined;
      ids = ran.get(harness);
    }
    if (id !== lastId) {
      lastId = id;
      names = ids?.get(id);
    }
    return names?.has(agent) ?? false;
  };
};

const isValidHour = (cell: UsageHourCell) =>
  Number.isInteger(cell.hour) && cell.hour >= 0 && cell.hour <= 99;

/**
 * The usage cells of `usages` that `keep` keeps, summed by key and sorted; undefined when none
 * is left. Hour, tool and limit cells have no `via`, so `keep` sees them without one.
 */
export const sumUsage = (
  usages: Iterable<Usage | undefined>,
  keep?: (cell: { day: string; harness: string; via?: string }) => boolean,
  options?: { maxThreads?: number; omitRuleParts?: boolean },
): Usage | undefined => {
  const list: Usage[] = [];
  for (const usage of usages) {
    if (usage) list.push(usage);
  }
  if (list.length === 0) return undefined;
  const maxThreads = options?.maxThreads;
  const omitRuleParts = options?.omitRuleParts ?? false;

  const sessions = mergeUsageField(
    list,
    (u) => u.sessions,
    cmpSession,
    sessionKey,
    (cell) => ({ ...cell }),
    combineSession,
    keep,
  );
  const tokens = mergeUsageField(
    list,
    (u) => u.tokens,
    cmpToken,
    tokenKey,
    (cell) => ({ ...cell }),
    combineToken,
    keep,
  );
  const turns = mergeUsageField(
    list,
    (u) => u.turns,
    cmpTurn,
    turnKey,
    cloneTurn,
    combineTurn,
    keep,
  );
  const hours = mergeUsageField(
    list,
    (u) => u.hours,
    cmpHour,
    hourKey,
    (cell) => ({ ...cell }),
    combineHour,
    keep,
    isValidHour,
  );
  const tools = mergeUsageField(
    list,
    (u) => u.tools,
    cmpTool,
    toolKey,
    (cell) => ({ ...cell }),
    combineTool,
    keep,
  );
  const skills = mergeUsageField(
    list,
    (u) => u.skills,
    cmpSkill,
    skillKey,
    (cell) => ({ ...cell }),
    combineSkill,
    keep,
  );

  // Limits fold strictly left-to-right because mergeUsageLimit updates peak from each incoming cell.
  const limitsMap = new Map<string, UsageLimitCell>();
  for (let s = 0; s < list.length; s++) {
    const src = list[s]!.limits;
    if (!src?.length) continue;
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      if (keep && !keep(cell)) continue;
      const id = limitKey(cell);
      const known = limitsMap.get(id);
      if (known) mergeUsageLimit(known, cell);
      else limitsMap.set(id, { ...cell });
    }
  }
  const limits = limitsMap.size ? sorted(limitsMap) : [];

  const pulls = mergeUsageField(
    list,
    (u) => u.pulls,
    cmpPull,
    pullKey,
    (cell) => ({ ...cell }),
    combinePull,
    keep,
  );
  let threads: UsageThreadCell[];
  let keptThreadIds: Map<string, Set<string>> | undefined;
  let anyThread = false;
  if (maxThreads !== undefined) {
    const totals = new Map<string, Map<string, ThreadWeight>>();
    let distinct = 0;
    for (let s = 0; s < list.length; s++) {
      const src = list[s]!.threads;
      if (!src?.length) continue;
      let lastHarness: string | undefined;
      let lastIds: Map<string, ThreadWeight> | undefined;
      for (let i = 0; i < src.length; i++) {
        const cell = src[i]!;
        if (keep && !keep(cell)) continue;
        anyThread = true;
        if (cell.harness !== lastHarness) {
          lastHarness = cell.harness;
          lastIds = totals.get(lastHarness);
          if (!lastIds) totals.set(lastHarness, (lastIds = new Map()));
        }
        let entry = lastIds!.get(cell.id);
        if (!entry) {
          entry = { harness: cell.harness, id: cell.id, requests: 0, tokens: 0 };
          lastIds!.set(cell.id, entry);
          distinct += 1;
        }
        entry.requests += cell.requests;
        entry.tokens += cell.tokens;
      }
    }
    if (!anyThread) {
      threads = [];
    } else if (maxThreads <= 0) {
      keptThreadIds = new Map();
      threads = [];
    } else if (distinct <= maxThreads) {
      threads = mergeUsageField(
        list,
        (u) => u.threads,
        cmpThread,
        threadKey,
        (cell) => ({ ...cell }),
        combineThread,
        keep,
      );
    } else {
      keptThreadIds = threadIds(topWeights(totals, maxThreads));
      let lastHarness: string | undefined;
      let lastSet: Set<string> | undefined;
      const keepThread = (cell: UsageThreadCell) => {
        if (cell.harness !== lastHarness) {
          lastHarness = cell.harness;
          lastSet = keptThreadIds!.get(lastHarness);
        }
        return (lastSet?.has(cell.id) ?? false) && (!keep || keep(cell));
      };
      threads = mergeUsageField(
        list,
        (u) => u.threads,
        cmpThread,
        threadKey,
        (cell) => ({ ...cell }),
        combineThread,
        keepThread,
      );
    }
  } else {
    threads = mergeUsageField(
      list,
      (u) => u.threads,
      cmpThread,
      threadKey,
      (cell) => ({ ...cell }),
      combineThread,
      keep,
    );
  }
  const activity = mergeActivity(list, keep);
  const subagents = omitRuleParts
    ? []
    : mergeUsageField(
        list,
        (u) => u.subagents,
        cmpSubagent,
        subagentKey,
        (cell) => ({ ...cell }),
        combineSubagent,
        keep,
      );
  const wakes = omitRuleParts
    ? []
    : mergeUsageField(
        list,
        (u) => u.wakes,
        cmpWake,
        wakeKey,
        (cell) => ({ ...cell }),
        combineWake,
        keep,
      );
  const pullSpend = omitRuleParts
    ? []
    : mergeUsageField(
        list,
        (u) => u.pullSpend,
        cmpPullSpend,
        pullSpendKey,
        (cell) => ({ ...cell }),
        combinePullSpend,
        keep,
      );

  if (
    sessions.length === 0 &&
    tokens.length === 0 &&
    turns.length === 0 &&
    hours.length === 0 &&
    tools.length === 0 &&
    skills.length === 0 &&
    limits.length === 0 &&
    threads.length === 0 &&
    pulls.length === 0 &&
    activity.length === 0 &&
    subagents.length === 0 &&
    wakes.length === 0 &&
    pullSpend.length === 0
  ) {
    if (!omitRuleParts && !anyThread) return undefined;
    if (!anyThread) {
      const anyKept = (
        get: (
          usage: Usage,
        ) => readonly { day: string; harness: string; via?: string }[] | undefined,
      ) => {
        for (let s = 0; s < list.length; s++) {
          const cells = get(list[s]!);
          if (!cells?.length) continue;
          if (!keep) return true;
          for (let i = 0; i < cells.length; i++) {
            if (keep(cells[i]!)) return true;
          }
        }
        return false;
      };
      if (
        !anyKept((u) => u.subagents) &&
        !anyKept((u) => u.wakes) &&
        !anyKept((u) => u.pullSpend)
      ) {
        return undefined;
      }
    }
  }

  // A title stays with its thread, and a subagent's type and opener with its runs or with the runs
  // of a subagent it opened: what `keep` dropped goes.
  let titles: UsageTitle[] = [];
  if ((threads.length > 0 || activity.length > 0) && list.some((u) => u.titles?.length)) {
    const counted = keptThreadIds
      ? activity.length > 0
        ? threadIds(activity, keptThreadIds)
        : keptThreadIds
      : threadIds(activity, threadIds(threads));
    let lastHarness: string | undefined;
    let lastSet: Set<string> | undefined;
    titles = mergeUsageField(
      list,
      (u) => u.titles,
      cmpTitle,
      titleKey,
      (cell) => ({ ...cell }),
      (_into, from) => ({ ...from }),
      (title) => {
        if (title.harness !== lastHarness) {
          lastHarness = title.harness;
          lastSet = counted.get(lastHarness);
        }
        return lastSet?.has(title.id) ?? false;
      },
    );
  }

  let metadata: Pick<Usage, "agents" | "agentTree"> = {};
  if (activity.length > 0) {
    const agents = mergeUsageField(list, (u) => u.agents, cmpAgent, agentKey, identity, takeLater);
    const agentTree = mergeUsageField(
      list,
      (u) => u.agentTree,
      cmpAgent,
      agentKey,
      identity,
      combineAgentNode,
    );
    if (agents.length > 0 || agentTree.length > 0) {
      metadata = retainUsageAgents(agents, agentTree, activeAgents(activity));
    }
  }

  return {
    sessions,
    tokens,
    ...(turns.length ? { turns } : {}),
    ...(hours.length ? { hours } : {}),
    ...(tools.length ? { tools } : {}),
    ...(skills.length ? { skills } : {}),
    ...(limits.length ? { limits } : {}),
    ...(pulls.length ? { pulls } : {}),
    ...(threads.length ? { threads } : {}),
    ...(titles.length ? { titles } : {}),
    ...(activity.length ? { activity } : {}),
    ...metadata,
    ...(subagents.length ? { subagents } : {}),
    ...(wakes.length ? { wakes } : {}),
    ...(pullSpend.length ? { pullSpend } : {}),
  };
};

/** Pull spend is keyed by the link's via, not the vias of the runs that contribute to it. */
export const withoutPullSpend = ({ pullSpend: _pullSpend, ...usage }: Usage): Usage => usage;

/** One thread's cells summed over its days: what the Threads tables list. */
export interface ThreadTotal {
  harness: string;
  id: string;
  /** Its title; undefined when neither its harness nor the host names it. */
  title?: string;
  /** The project of most of its tokens. */
  project: string;
  /** The first and last day it made requests on. */
  firstDay: string;
  lastDay: string;
  requests: number;
  tokens: number;
}

export type ThreadWeight = Pick<ThreadTotal, "harness" | "id" | "requests" | "tokens">;

const byWeight = (a: ThreadWeight, b: ThreadWeight) =>
  b.tokens - a.tokens ||
  b.requests - a.requests ||
  compare(a.harness, b.harness) ||
  compare(a.id, b.id);

/**
 * Selects the `limit` heaviest threads in O(N log limit) using a bounded heap whose root is the
 * worst kept entry under `byWeight` (matching `entries.sort(byWeight).slice(0, limit)`).
 */
export const topWeights = (
  totals: Map<string, Map<string, ThreadWeight>>,
  limit: number,
): ThreadWeight[] => {
  const heap: ThreadWeight[] = [];
  if (limit <= 0) return heap;
  const half = limit >> 1;
  for (const ids of totals.values()) {
    for (const entry of ids.values()) {
      if (heap.length < limit) {
        let i = heap.length;
        heap.push(entry);
        while (i > 0) {
          const parent = (i - 1) >> 1;
          if (byWeight(entry, heap[parent]!) <= 0) break;
          heap[i] = heap[parent]!;
          i = parent;
        }
        heap[i] = entry;
      } else if (byWeight(entry, heap[0]!) < 0) {
        let i = 0;
        while (i < half) {
          let child = (i << 1) + 1;
          const right = child + 1;
          if (right < limit && byWeight(heap[right]!, heap[child]!) > 0) child = right;
          if (byWeight(heap[child]!, entry) <= 0) break;
          heap[i] = heap[child]!;
          i = child;
        }
        heap[i] = entry;
      }
    }
  }
  return heap;
};

export const threadIds = (
  group: Pick<ThreadWeight, "harness" | "id">[],
  counted = new Map<string, Set<string>>(),
) => {
  let last: string | undefined;
  let ids: Set<string>;
  for (const cell of group) {
    if (last !== cell.harness) {
      last = cell.harness;
      ids = counted.get(last) ?? new Set();
      counted.set(last, ids);
    }
    ids!.add(cell.id);
  }
  return counted;
};

/** Each thread of `usage`, heaviest first, its cells summed over days, vias and projects. */
export const threadTotals = (usage: Usage | undefined): ThreadTotal[] => {
  const totals = new Map<string, Map<string, ThreadTotal>>();
  const entries: ThreadTotal[] = [];
  let splits: Map<ThreadTotal, Map<string, number>> | undefined;
  let last: string | undefined;
  let ids: Map<string, ThreadTotal> | undefined;
  for (const cell of usage?.threads ?? []) {
    if (!ids || last !== cell.harness) {
      last = cell.harness;
      ids = totals.get(last);
      if (!ids) totals.set(last, (ids = new Map()));
    }
    let total = ids.get(cell.id);
    if (!total) {
      total = {
        harness: cell.harness,
        id: cell.id,
        project: cell.project,
        firstDay: cell.day,
        lastDay: cell.day,
        requests: 0,
        tokens: 0,
      };
      ids.set(cell.id, total);
      entries.push(total);
    }
    let projects = splits?.get(total);
    if (!projects && cell.project !== total.project) {
      projects = new Map([[total.project, total.tokens]]);
      (splits ??= new Map()).set(total, projects);
    }
    if (projects) projects.set(cell.project, (projects.get(cell.project) ?? 0) + cell.tokens);
    total.requests += cell.requests;
    total.tokens += cell.tokens;
    if (cell.day < total.firstDay) total.firstDay = cell.day;
    if (cell.day > total.lastDay) total.lastDay = cell.day;
  }
  for (const [total, projects] of splits ?? []) {
    let most = -1;
    for (const [name, tokens] of projects) {
      if (tokens > most || (tokens === most && name < total.project)) {
        total.project = name;
        most = tokens;
      }
    }
  }
  for (const { harness, id, title } of usage?.titles ?? []) {
    const total = totals.get(harness)?.get(id);
    if (total) total.title = title;
  }
  return entries.sort(byWeight);
};

/** The most threads a Report keeps, heaviest first: enough for any table, small to inline. */
export const REPORT_THREADS = 500;
