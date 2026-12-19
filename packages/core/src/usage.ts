// Usage counters summed over machines. core cannot import kit's Accumulator, so this sums the
// cells a Scan already holds; the cells are additive, so summing them is all a Report needs, but
// for the limits, a gauge that keeps the latest reading.
import {
  joinRuns,
  mergeUsageLimit,
  retainUsageAgents,
  titleKey,
  TONE_KEYS,
} from "@loadsheet/schema";
import type {
  Usage,
  UsageActivityCell,
  UsageAgent,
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

const SEP = "\u0000";
const sessionKey = (cell: UsageSessionCell) =>
  [cell.day, cell.harness, cell.via, cell.project, cell.thread].join(SEP);
const tokenKey = (cell: UsageTokenCell) =>
  [cell.day, cell.harness, cell.via, cell.project, cell.thread, cell.model].join(SEP);
const turnKey = (cell: UsageTurnCell) =>
  [cell.day, cell.harness, cell.via, cell.project, cell.thread].join(SEP);
const hourKey = (cell: UsageHourCell) =>
  [cell.day, cell.harness, cell.thread, String(cell.hour).padStart(2, "0")].join(SEP);
const toolKey = (cell: UsageToolCell) => [cell.day, cell.harness, cell.thread, cell.tool].join(SEP);
const skillKey = (cell: UsageSkillCell) =>
  [cell.day, cell.harness, cell.via, cell.project, cell.thread, cell.item].join(SEP);
const threadKey = (cell: UsageThreadCell) =>
  [cell.day, cell.harness, cell.via, cell.project, cell.id].join(SEP);
const activityKey = (cell: UsageActivityCell) =>
  [cell.harness, cell.id, cell.via, cell.agent ?? "", cell.project, cell.model].join(SEP);
const agentKey = (cell: { harness: string; id: string; agent?: string }) =>
  [cell.harness, cell.id, cell.agent ?? ""].join(SEP);
/** The UTC day of a time in seconds since the epoch, as the Accumulator dates a run. */
const dayOfSeconds = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
const limitKey = (cell: UsageLimitCell) =>
  [cell.day, cell.harness, String(cell.windowMinutes).padStart(9, "0")].join(SEP);

const pullKey = (cell: UsagePullCell) =>
  [cell.day, cell.harness, cell.via, cell.project, cell.model].join(SEP);

const subagentKey = (cell: UsageSubagentCell) =>
  [cell.day, cell.harness, cell.via, cell.type, cell.model].join(SEP);
const wakeKey = (cell: UsageWakeCell) =>
  [cell.day, cell.harness, cell.via, cell.id, cell.kind].join(SEP);
const pullSpendKey = (cell: UsagePullSpendCell) => [cell.day, cell.harness, cell.via].join(SEP);

const SESSION_COUNTS = ["sessions", "compacted", "compactions", "manualCompactions"] as const;
const TOKEN_COUNTS = [
  "requests",
  "input",
  "output",
  "reasoning",
  "cacheRead",
  "cacheWrite",
  "cacheWrite5m",
  "cacheWrite1h",
  "cacheRewrite",
] as const;
const TURN_COUNTS = [
  "turns",
  "interrupted",
  "timed",
  "durationMs",
  "toolCalls",
  "withSubagents",
] as const;
const HOUR_COUNTS = ["requests", "turns"] as const;
const SKILL_COUNTS = ["calls"] as const;
const THREAD_COUNTS = ["requests", "tokens"] as const;
const TURN_TONE = ["spoke", "yelled", "shouted", "swore", "thanked"] as const;
const PULL_COUNTS = [
  "pulls",
  "merged",
  "closed",
  "open",
  "stale",
  "mergeSeconds",
  "mergedIn1h",
  "mergedIn1d",
  "checked",
  "checkedMerged",
  "commits",
  "commitsAfterOpen",
  "oneShot",
] as const;

const sorted = <T>(cells: Map<string, T>): T[] =>
  [...cells.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, cell]) => cell);

/** The arrays of counts a cell may hold, each summed entry by entry: a turn cell's lengths and word counts. */
const COUNT_ARRAYS = ["longer", ...TONE_KEYS] as const;
// Only a turn cell has them; any other reads as having none.
const arraysOf = (cell: object) => cell as { [K in (typeof COUNT_ARRAYS)[number]]?: number[] };

/**
 * Adds `cells` that `keep` keeps into `into`, summing `counts` of cells with the same key, and
 * the optional `extras`, which are written only when some are counted.
 */
const sumInto = <T extends object, C extends keyof T, E extends keyof T>(
  into: Map<string, T>,
  cells: readonly T[] | undefined,
  key: (cell: T) => string,
  counts: readonly C[],
  keep: (cell: T) => boolean,
  extras: readonly E[] = [],
): void => {
  for (const cell of cells ?? []) {
    if (!keep(cell)) continue;
    const id = key(cell);
    const known = into.get(id);
    if (!known) {
      const copy = { ...cell };
      // the sum must not change the Scan's arrays
      for (const name of COUNT_ARRAYS) {
        const from = arraysOf(cell)[name];
        if (from) arraysOf(copy)[name] = [...from];
      }
      into.set(id, copy);
      continue;
    }
    // Callers pass counts and extras that are number fields only; TypeScript cannot narrow T[C].
    for (const count of counts) (known[count] as number) += cell[count] as number;
    for (const extra of extras) {
      const n = cell[extra] as number | undefined;
      if (n) (known[extra] as number) = ((known[extra] as number | undefined) ?? 0) + n;
    }
    for (const name of COUNT_ARRAYS) {
      const from = arraysOf(cell)[name];
      if (!from) continue;
      const sum = (arraysOf(known)[name] ??= from.map(() => 0));
      from.forEach((n, index) => (sum[index]! += n));
    }
  }
};

/**
 * The usage cells of `usages` that `keep` keeps, summed by key and sorted; undefined when none
 * is left. Hour, tool and limit cells have no `via`, so `keep` sees them without one.
 */
export const sumUsage = (
  usages: Iterable<Usage | undefined>,
  keep: (cell: { day: string; harness: string; via?: string }) => boolean = () => true,
): Usage | undefined => {
  const sessions = new Map<string, UsageSessionCell>();
  const tokens = new Map<string, UsageTokenCell>();
  const turns = new Map<string, UsageTurnCell>();
  const hours = new Map<string, UsageHourCell>();
  const tools = new Map<string, UsageToolCell>();
  const skills = new Map<string, UsageSkillCell>();
  const limits = new Map<string, UsageLimitCell>();
  const threads = new Map<string, UsageThreadCell>();
  const titles = new Map<string, UsageTitle>();
  const pulls = new Map<string, UsagePullCell>();
  const activity = new Map<string, UsageActivityCell>();
  const agents = new Map<string, UsageAgent>();
  const agentTree = new Map<string, UsageAgentNode>();
  const subagents = new Map<string, UsageSubagentCell>();
  const wakes = new Map<string, UsageWakeCell>();
  const pullSpend = new Map<string, UsagePullSpendCell>();
  for (const usage of usages) {
    if (!usage) continue;
    sumInto(sessions, usage.sessions, sessionKey, SESSION_COUNTS, keep, ["spoke", "yelled"]);
    for (const cell of usage.tokens) {
      if (!keep(cell)) continue;
      const key = tokenKey(cell);
      const known = tokens.get(key);
      if (!known) tokens.set(key, { ...cell });
      else {
        for (const count of TOKEN_COUNTS) known[count] += cell[count];
        if (cell.unsplit) known.unsplit = (known.unsplit ?? 0) + cell.unsplit;
        if (cell.activeSeconds)
          known.activeSeconds = (known.activeSeconds ?? 0) + cell.activeSeconds;
      }
    }
    sumInto(turns, usage.turns, turnKey, TURN_COUNTS, keep, TURN_TONE);
    sumInto(hours, usage.hours, hourKey, HOUR_COUNTS, keep, ["activeSeconds"]);
    for (const cell of usage.tools ?? []) {
      if (!keep(cell)) continue;
      const key = toolKey(cell);
      const known = tools.get(key);
      if (!known) tools.set(key, { ...cell });
      else {
        known.calls += cell.calls;
        if (cell.unattributedMcp) {
          known.unattributedMcp = (known.unattributedMcp ?? 0) + cell.unattributedMcp;
        }
      }
    }
    sumInto(skills, usage.skills, skillKey, SKILL_COUNTS, keep);
    for (const cell of usage.limits ?? []) {
      if (!keep(cell)) continue;
      const id = limitKey(cell);
      const known = limits.get(id);
      if (known) mergeUsageLimit(known, cell);
      else limits.set(id, { ...cell });
    }
    sumInto(pulls, usage.pulls, pullKey, PULL_COUNTS, keep);
    sumInto(threads, usage.threads, threadKey, THREAD_COUNTS, keep);
    for (const title of usage.titles ?? []) titles.set(titleKey(title), { ...title });
    // `keep` sees each run on the day it ended, as the Accumulator keeps runs.
    for (const cell of usage.activity ?? []) {
      const runs: number[] = [];
      for (let index = 0; index + 2 < cell.runs.length; index += 3) {
        const day = dayOfSeconds(cell.runs[index + 1]!);
        if (keep({ day, harness: cell.harness, via: cell.via }))
          runs.push(cell.runs[index]!, cell.runs[index + 1]!, cell.runs[index + 2]!);
      }
      if (!runs.length) continue;
      const id = activityKey(cell);
      const known = activity.get(id);
      activity.set(id, { ...cell, runs: known ? joinRuns(known.runs, runs) : runs });
    }
    for (const agent of usage.agents ?? []) agents.set(agentKey(agent), agent);
    for (const node of usage.agentTree ?? []) {
      const key = agentKey(node);
      if (node.parent !== undefined || !agentTree.has(key)) agentTree.set(key, node);
    }
    sumInto(subagents, usage.subagents, subagentKey, ["requests", "context"], keep);
    sumInto(wakes, usage.wakes, wakeKey, ["wakes"], keep);
    sumInto(pullSpend, usage.pullSpend, pullSpendKey, ["pulls", "joined", "tokens"], keep);
  }
  // A title stays with its thread, and a subagent's type and opener with its runs or with the runs
  // of a subagent it opened: what `keep` dropped goes.
  const counted = new Set([...threads.values(), ...activity.values()].map(titleKey));
  for (const key of titles.keys()) if (!counted.has(key)) titles.delete(key);
  const ran = new Set([...activity.values()].map(agentKey));
  const metadata = retainUsageAgents(sorted(agents), sorted(agentTree), (agent) =>
    ran.has(agentKey(agent)),
  );
  const parts = [
    sessions,
    tokens,
    turns,
    hours,
    tools,
    skills,
    limits,
    threads,
    pulls,
    activity,
    subagents,
    wakes,
    pullSpend,
  ];
  if (parts.every((part) => part.size === 0)) return undefined;
  return {
    sessions: sorted(sessions),
    tokens: sorted(tokens),
    ...(turns.size ? { turns: sorted(turns) } : {}),
    ...(hours.size ? { hours: sorted(hours) } : {}),
    ...(tools.size ? { tools: sorted(tools) } : {}),
    ...(skills.size ? { skills: sorted(skills) } : {}),
    ...(limits.size ? { limits: sorted(limits) } : {}),
    ...(pulls.size ? { pulls: sorted(pulls) } : {}),
    ...(threads.size ? { threads: sorted(threads) } : {}),
    ...(titles.size ? { titles: sorted(titles) } : {}),
    ...(activity.size ? { activity: sorted(activity) } : {}),
    ...metadata,
    ...(subagents.size ? { subagents: sorted(subagents) } : {}),
    ...(wakes.size ? { wakes: sorted(wakes) } : {}),
    ...(pullSpend.size ? { pullSpend: sorted(pullSpend) } : {}),
  };
};

/** Pull spend is keyed by the link's via, not the vias of the runs that contribute to it. */
export const withoutPullSpend = ({ pullSpend: _pullSpend, ...usage }: Usage): Usage => usage;

/** One thread's cells summed over its days: what the Threads tables list. */
export interface ThreadTotal {
  harness: string;
  id: string;
  /** Its title; undefined when neither its harness nor T3 Code names it. */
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
