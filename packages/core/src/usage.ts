// Usage counters summed over machines. core cannot import kit's Accumulator, so this sums the
// cells a Scan already holds; the cells are additive, so summing them is all a Report needs, but
// for the limits, a gauge that keeps the latest reading.
import { joinRuns, mergeUsageLimit, retainUsageAgents, titleKey } from "@loadsheet/schema";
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
const wakeKey = (cell: UsageWakeCell) =>
  `${cell.day}${SEP}${cell.harness}${SEP}${cell.via}${SEP}${cell.id}${SEP}${cell.kind}`;
const pullSpendKey = (cell: UsagePullSpendCell) =>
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
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.via, b.via) ||
  compare(a.project, b.project) ||
  compare(a.thread, b.thread);

export const cmpToken = (a: UsageTokenCell, b: UsageTokenCell) =>
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.via, b.via) ||
  compare(a.project, b.project) ||
  compare(a.thread, b.thread) ||
  compare(a.model, b.model);

export const cmpTurn = (a: UsageTurnCell, b: UsageTurnCell) =>
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.via, b.via) ||
  compare(a.project, b.project) ||
  compare(a.thread, b.thread);

export const cmpHour = (a: UsageHourCell, b: UsageHourCell) =>
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.thread, b.thread) ||
  a.hour - b.hour;

export const cmpTool = (a: UsageToolCell, b: UsageToolCell) =>
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.thread, b.thread) ||
  compare(a.tool, b.tool);

export const cmpSkill = (a: UsageSkillCell, b: UsageSkillCell) =>
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.via, b.via) ||
  compare(a.project, b.project) ||
  compare(a.thread, b.thread) ||
  compare(a.item, b.item);

export const cmpLimit = (a: UsageLimitCell, b: UsageLimitCell) =>
  compare(a.day, b.day) || compare(a.harness, b.harness) || a.windowMinutes - b.windowMinutes;

export const cmpPull = (a: UsagePullCell, b: UsagePullCell) =>
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.via, b.via) ||
  compare(a.project, b.project) ||
  compare(a.model, b.model);

export const cmpThread = (a: UsageThreadCell, b: UsageThreadCell) =>
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.via, b.via) ||
  compare(a.project, b.project) ||
  compare(a.id, b.id);

export const cmpTitle = (a: UsageTitle, b: UsageTitle) =>
  compare(a.harness, b.harness) || compare(a.id, b.id);

export const cmpActivity = (a: UsageActivityCell, b: UsageActivityCell) =>
  compare(a.harness, b.harness) ||
  compare(a.id, b.id) ||
  compare(a.via, b.via) ||
  compare(a.agent ?? "", b.agent ?? "") ||
  compare(a.project, b.project) ||
  compare(a.model, b.model);

export const cmpAgent = (
  a: { harness: string; id: string; agent?: string },
  b: { harness: string; id: string; agent?: string },
) => compare(a.harness, b.harness) || compare(a.id, b.id) || compare(a.agent ?? "", b.agent ?? "");

export const cmpSubagent = (a: UsageSubagentCell, b: UsageSubagentCell) =>
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.via, b.via) ||
  compare(a.type, b.type) ||
  compare(a.model, b.model);

export const cmpWake = (a: UsageWakeCell, b: UsageWakeCell) =>
  compare(a.day, b.day) ||
  compare(a.harness, b.harness) ||
  compare(a.via, b.via) ||
  compare(a.id, b.id) ||
  compare(a.kind, b.kind);

export const cmpPullSpend = (a: UsagePullSpendCell, b: UsagePullSpendCell) =>
  compare(a.day, b.day) || compare(a.harness, b.harness) || compare(a.via, b.via);

const sorted = <T>(cells: Map<string, T>): T[] =>
  [...cells.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, cell]) => cell);

const cloneShallow = <T extends object>(cell: T): T => ({ ...cell });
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

const mergeTwo = <T>(
  a: T[],
  b: T[],
  cmp: (x: T, y: T) => number,
  combine: (into: T, from: T) => T,
): T[] => {
  const out: T[] = [];
  let i = 0;
  let j = 0;
  const lenA = a.length;
  const lenB = b.length;
  while (i < lenA && j < lenB) {
    const c = cmp(a[i]!, b[j]!);
    if (c < 0) out.push(a[i++]!);
    else if (c > 0) out.push(b[j++]!);
    else out.push(combine(a[i++]!, b[j++]!));
  }
  while (i < lenA) out.push(a[i++]!);
  while (j < lenB) out.push(b[j++]!);
  return out;
};

const mergeRuns = <T>(
  runs: T[][],
  cmp: (a: T, b: T) => number,
  combine: (into: T, from: T) => T,
): T[] => {
  if (runs.length === 0) return [];
  let current = runs;
  while (current.length > 1) {
    const next: T[][] = [];
    for (let i = 0; i < current.length; i += 2) {
      const a = current[i]!;
      const b = current[i + 1];
      next.push(b ? mergeTwo(a, b, cmp, combine) : a);
    }
    current = next;
  }
  return current[0]!;
};

/**
 * Merges already-sorted usage arrays pairwise without building a Map or sorting, falling back to
 * the Map path if any input array is unsorted, holds duplicate keys, or fails `valid`.
 */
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
  const runs: T[][] = [];
  let ordered = true;
  for (let s = 0; s < list.length; s++) {
    const src = get(list[s]!);
    if (!src?.length) continue;
    const filtered: T[] = [];
    let prev: T | undefined;
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      if (keep && !keep(cell)) continue;
      if (valid && !valid(cell)) {
        ordered = false;
        break;
      }
      if (prev !== undefined && cmp(prev, cell) >= 0) {
        ordered = false;
        break;
      }
      prev = cell;
      filtered.push(clone(cell));
    }
    if (!ordered) break;
    if (filtered.length) runs.push(filtered);
  }
  if (ordered) return mergeRuns(runs, cmp, combine);
  const map = new Map<string, T>();
  for (let s = 0; s < list.length; s++) {
    const src = get(list[s]!);
    if (!src?.length) continue;
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      if (keep && !keep(cell)) continue;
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
  const runs: UsageActivityCell[][] = [];
  let ordered = true;
  for (let s = 0; s < list.length; s++) {
    const src = list[s]!.activity;
    if (!src?.length) continue;
    const filtered: UsageActivityCell[] = [];
    let prev: UsageActivityCell | undefined;
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      let keptRuns: number[];
      if (!keep) {
        const len = cell.runs.length - (cell.runs.length % 3);
        if (len === 0) continue;
        keptRuns = cell.runs.slice(0, len);
      } else {
        keptRuns = [];
        for (let index = 0; index + 2 < cell.runs.length; index += 3) {
          const day = dayOfSeconds(cell.runs[index + 1]!);
          if (keep({ day, harness: cell.harness, via: cell.via }))
            keptRuns.push(cell.runs[index]!, cell.runs[index + 1]!, cell.runs[index + 2]!);
        }
        if (!keptRuns.length) continue;
      }
      if (prev !== undefined && cmpActivity(prev, cell) >= 0) {
        ordered = false;
        break;
      }
      prev = cell;
      filtered.push({ ...cell, runs: keptRuns });
    }
    if (!ordered) break;
    if (filtered.length) runs.push(filtered);
  }
  if (ordered) return mergeRuns(runs, cmpActivity, combineActivity);
  const map = new Map<string, UsageActivityCell>();
  for (let s = 0; s < list.length; s++) {
    const src = list[s]!.activity;
    if (!src?.length) continue;
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      let keptRuns: number[];
      if (!keep) {
        const len = cell.runs.length - (cell.runs.length % 3);
        if (len === 0) continue;
        keptRuns = cell.runs.slice(0, len);
      } else {
        keptRuns = [];
        for (let index = 0; index + 2 < cell.runs.length; index += 3) {
          const day = dayOfSeconds(cell.runs[index + 1]!);
          if (keep({ day, harness: cell.harness, via: cell.via }))
            keptRuns.push(cell.runs[index]!, cell.runs[index + 1]!, cell.runs[index + 2]!);
        }
        if (!keptRuns.length) continue;
      }
      const id = activityKey(cell);
      const known = map.get(id);
      map.set(id, { ...cell, runs: known ? joinRuns(known.runs, keptRuns) : keptRuns });
    }
  }
  return sorted(map);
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
): Usage | undefined => {
  const list: Usage[] = [];
  for (const usage of usages) {
    if (usage) list.push(usage);
  }
  if (list.length === 0) return undefined;

  const sessions = mergeUsageField(
    list,
    (u) => u.sessions,
    cmpSession,
    sessionKey,
    cloneShallow,
    combineSession,
    keep,
  );
  const tokens = mergeUsageField(
    list,
    (u) => u.tokens,
    cmpToken,
    tokenKey,
    cloneShallow,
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
    cloneShallow,
    combineHour,
    keep,
    isValidHour,
  );
  const tools = mergeUsageField(
    list,
    (u) => u.tools,
    cmpTool,
    toolKey,
    cloneShallow,
    combineTool,
    keep,
  );
  const skills = mergeUsageField(
    list,
    (u) => u.skills,
    cmpSkill,
    skillKey,
    cloneShallow,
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
    cloneShallow,
    combinePull,
    keep,
  );
  const threads = mergeUsageField(
    list,
    (u) => u.threads,
    cmpThread,
    threadKey,
    cloneShallow,
    combineThread,
    keep,
  );
  const activity = mergeActivity(list, keep);
  const subagents = mergeUsageField(
    list,
    (u) => u.subagents,
    cmpSubagent,
    subagentKey,
    cloneShallow,
    combineSubagent,
    keep,
  );
  const wakes = mergeUsageField(
    list,
    (u) => u.wakes,
    cmpWake,
    wakeKey,
    cloneShallow,
    combineWake,
    keep,
  );
  const pullSpend = mergeUsageField(
    list,
    (u) => u.pullSpend,
    cmpPullSpend,
    pullSpendKey,
    cloneShallow,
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
    return undefined;
  }

  // A title stays with its thread, and a subagent's type and opener with its runs or with the runs
  // of a subagent it opened: what `keep` dropped goes.
  let titles: UsageTitle[] = [];
  if (threads.length > 0 || activity.length > 0) {
    const counted = new Set<string>();
    for (const cell of threads) counted.add(titleKey(cell));
    for (const cell of activity) counted.add(titleKey(cell));
    titles = mergeUsageField(
      list,
      (u) => u.titles,
      cmpTitle,
      titleKey,
      cloneShallow,
      (_into, from) => cloneShallow(from),
      (title) => counted.has(titleKey(title)),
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
      const ran = new Set<string>();
      for (const cell of activity) ran.add(agentKey(cell));
      metadata = retainUsageAgents(agents, agentTree, (agent) => ran.has(agentKey(agent)));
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

/** Each thread of `usage`, heaviest first, its cells summed over days, vias and projects. */
export const threadTotals = (usage: Usage | undefined): ThreadTotal[] => {
  const titles = new Map((usage?.titles ?? []).map((each) => [titleKey(each), each.title]));
  const totals = new Map<string, ThreadTotal & { projects: Map<string, number> }>();
  for (const cell of usage?.threads ?? []) {
    const key = titleKey(cell);
    let total = totals.get(key);
    if (!total) {
      const title = titles.get(key);
      total = {
        harness: cell.harness,
        id: cell.id,
        ...(title === undefined ? {} : { title }),
        project: cell.project,
        firstDay: cell.day,
        lastDay: cell.day,
        requests: 0,
        tokens: 0,
        projects: new Map(),
      };
      totals.set(key, total);
    }
    total.requests += cell.requests;
    total.tokens += cell.tokens;
    if (cell.day < total.firstDay) total.firstDay = cell.day;
    if (cell.day > total.lastDay) total.lastDay = cell.day;
    total.projects.set(cell.project, (total.projects.get(cell.project) ?? 0) + cell.tokens);
  }
  return [...totals.values()]
    .map(({ projects, ...total }) => {
      let project = total.project;
      let most = -1;
      for (const [name, tokens] of projects) {
        if (tokens > most || (tokens === most && name < project)) [project, most] = [name, tokens];
      }
      return { ...total, project };
    })
    .sort(
      (a, b) =>
        b.tokens - a.tokens ||
        b.requests - a.requests ||
        (titleKey(a) < titleKey(b) ? -1 : +(titleKey(a) > titleKey(b))),
    );
};

/** The most threads a Report keeps, heaviest first: enough for any table, small to inline. */
export const REPORT_THREADS = 500;

/** `usage` with the cells and titles of only its `limit` heaviest threads. */
export const heaviestThreads = (usage: Usage, limit = REPORT_THREADS): Usage => {
  if (!usage.threads) return usage;
  const kept = new Set(threadTotals(usage).slice(0, limit).map(titleKey));
  // The threads on the Activity page keep their titles too, however light, but not their cells.
  const named = new Set([...kept, ...(usage.activity ?? []).map(titleKey)]);
  const { threads, titles, ...rest } = usage;
  const keptTitles = (titles ?? []).filter((each) => named.has(titleKey(each)));
  return {
    ...rest,
    threads: threads.filter((cell) => kept.has(titleKey(cell))),
    ...(keptTitles.length ? { titles: keptTitles } : {}),
  };
};

/**
 * `usage` without the parts a Scan carries for the rules alone: subagents by type, wakes by thread
 * and the spend after each pull request's link. A Report's usage is the history view's, and the
 * rules read these through `sheet.usageOn`.
 */
export const withoutRuleParts = ({
  subagents: _subagents,
  wakes: _wakes,
  pullSpend: _pullSpend,
  ...usage
}: Usage): Usage => usage;
