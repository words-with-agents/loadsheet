// From Facts to a Scan's counters, and Scans of one machine back into one. Every step is a sum or
// a union, so folding sessions A and B together equals merging the Scan of A with the Scan of B.
import { joinRuns, retainUsageAgents } from "@loadsheet/schema/helpers";
import type {
  Backfill,
  Cell,
  Coverage,
  Day,
  Grade,
  Item,
  Scan,
  SessionCell,
  Settings,
  Signal,
  Usage,
  UsageSessionCell,
} from "@loadsheet/schema";
import type { Fact } from "./index.ts";
import { byKey, SEP } from "./sum-cells.ts";
import {
  Accumulator,
  takeAccumulator,
  releaseAccumulator,
  type QueryMode,
  addSession,
  addCell,
  addUsageSession,
  addUsageTokens,
  addUsageHour,
  addUsageThread,
  addUsageTurn,
} from "./sum.ts";

/** A harness version a session that started on `day` ran. */
export interface VersionSeen {
  readonly harness: string;
  readonly day: Day;
  readonly version: string;
}

/** The context window of the model a session that started on `day` ran. */
export interface WindowSeen {
  readonly harness: string;
  readonly day: Day;
  readonly tokens: number;
}

/**
 * Counters folded from Facts, keyed by day so a window can be cut from them later. Plain JSON,
 * sorted, with one entry per key: the cache keeps one per transcript file.
 */
/** A skill a session listed on a day. */
export interface SkillListed {
  readonly day: Day;
  readonly item: string;
}

/**
 * Tokens of one conversation's runs of requests, by project and model. `runs` is flat: first and
 * last request's time in seconds since the epoch, requests, tokens, context (input and cache
 * tokens, the request's prompt), and `since`, the time of the user's prompt that started the turn
 * (0 when unknown), for each run. Runs within one turn at most `RUN_GAP_SECONDS` apart are one.
 */
export interface SpendCell {
  readonly harness: string;
  /** The thread, as `threadHash` gives it; a subagent's is its parent's. */
  readonly id: string;
  readonly via: string;
  /** The subagent's own conversation; absent for the main one. */
  readonly agent?: string;
  readonly project: string;
  readonly model: string;
  readonly runs: number[];
}

/** The counters of a `ThreadTokenCell` that sum. */
export const THREAD_TOKEN_COUNTS = [
  "requests",
  "input",
  "output",
  "reasoning",
  "cacheRead",
  "cacheWrite",
  "cacheWrite5m",
  "cacheWrite1h",
  "unsplit",
  "activeSeconds",
] as const;

/**
 * One conversation's tokens on one UTC day, by project and model, split as `UsageTokenCell`
 * splits them, with when its first and last request were made in seconds since the epoch. What
 * `loadsheet usage thread` prices.
 */
export type ThreadTokenCell = {
  readonly day: Day;
  readonly harness: string;
  /** The thread, as `threadHash` gives it; a subagent's is its parent's. */
  readonly id: string;
  /** The subagent's own conversation; absent for the main one. */
  readonly agent?: string;
  readonly via: string;
  readonly project: string;
  readonly model: string;
  first: number;
  last: number;
} & { [K in (typeof THREAD_TOKEN_COUNTS)[number]]: number };

/** Calls of one tool by one conversation on one UTC day, and how many failed. `tool` is a `toolName`. */
export interface ThreadToolCell {
  readonly day: Day;
  readonly harness: string;
  readonly id: string;
  readonly agent?: string;
  readonly tool: string;
  calls: number;
  /** The calls that returned an error. */
  errors: number;
}

/** Compactions of one conversation on one UTC day, and how many the user asked for. */
export interface ThreadCompactionCell {
  readonly day: Day;
  readonly harness: string;
  readonly id: string;
  readonly thread: "main" | "subagent";
  readonly agent?: string;
  compactions: number;
  manual: number;
}

/** The input tokens of one thread's first request, and when it was made, in seconds since the epoch. */
export interface FirstTurn {
  readonly day: Day;
  readonly harness: string;
  readonly via: string;
  readonly project: string;
  readonly id: string;
  readonly at: number;
  readonly tokens: number;
}

/** Turns a harness's notification started in one thread on one day, by kind (`WAKE_KINDS`). */
export interface WakeCell {
  readonly day: Day;
  readonly harness: string;
  readonly via: string;
  readonly project: string;
  readonly id: string;
  readonly kind: string;
  wakes: number;
}

/**
 * One pull request a session store counted, with the thread that linked it, as `threadHash`
 * gives it, and when, in seconds since the epoch. Never in a Scan or the cache: stores are read
 * on every scan.
 */
export interface PullLink {
  readonly day: Day;
  readonly harness: string;
  readonly via: string;
  readonly project: string;
  readonly model: string;
  readonly state: "open" | "merged" | "closed";
  readonly id?: string;
  readonly linkedAt?: number;
}

/** A session's the host thread and the thread that opened it, as `UsageLineageFact` says. */
export interface ThreadLink {
  readonly harness: string;
  readonly id: string;
  readonly thread: string;
  readonly title?: string;
  readonly opener?: string;
  readonly relation?: "subagent" | "fork" | "other";
}

export interface Tally {
  readonly sessions: SessionCell[];
  readonly cells: Cell[];
  readonly versions: VersionSeen[];
  /** Absent in a Tally cached before context windows were read. */
  readonly windows?: WindowSeen[];
  /** Sessions and tokens per project; absent when no Fact said any. */
  readonly usage?: Usage;
  /**
   * The skills its sessions listed, by day: what a skill call's name is checked against. They are
   * kept by the usage window, not the window, so a call stays in the usage as long as its session
   * does. Never in a Scan.
   */
  readonly listedSkills?: SkillListed[];
  /** Tokens per run of requests, by conversation; kept by the usage window. Never in a Scan. */
  readonly spend?: SpendCell[];
  /** Tokens per conversation and day, for `loadsheet usage thread`; kept by the usage window. Never in a Scan. */
  readonly threadTokens?: ThreadTokenCell[];
  /** Tool calls per conversation and day; kept by the usage window. Never in a Scan. */
  readonly threadTools?: ThreadToolCell[];
  /** Compactions per conversation and day; kept by the usage window. Never in a Scan. */
  readonly threadCompactions?: ThreadCompactionCell[];
  /** Each thread's first request; kept by the usage window. Never in a Scan. */
  readonly firsts?: FirstTurn[];
  /** Turns a notification started; kept by the usage window. Never in a Scan. */
  readonly wakes?: WakeCell[];
}

/**
 * Folds one harness's Facts into counters: `session` and `tokens` into SessionCells, `listed` and
 * `used` into Cells, the usage Facts into the usage part.
 */
export const foldFacts = (
  harness: string,
  facts: Iterable<Fact>,
  queries: QueryMode = "all",
): Tally => {
  if (Array.isArray(facts) && !facts.length) return { sessions: [], cells: [], versions: [] };
  const accumulator = takeAccumulator(queries);
  try {
    for (const fact of facts) accumulator.fact(harness, fact);
    return accumulator.result();
  } finally {
    releaseAccumulator(accumulator);
  }
};

/**
 * Sums tallies. Sessions, cells, versions and context windows keep only the days inside `window`
 * when it is given, and none when it is false; usage keeps only the days inside `usageWindow`
 * when it is given, whatever the window.
 */
export const sumTallies = (
  tallies: Iterable<Tally>,
  window?: readonly [Day, Day] | false,
  usageWindow?: readonly [Day, Day],
): Tally => {
  const accumulator = new Accumulator(window, usageWindow);
  for (const tally of tallies) accumulator.tally(tally);
  return accumulator.result();
};

/** The tally with every via field set to `via`, without merging cells yet. */
export const withVia = (tally: Tally, via: string): Tally => {
  const usage = tally.usage;
  return {
    ...tally,
    sessions: tally.sessions.map((cell) => ({ ...cell, via })),
    cells: tally.cells.map((cell) => ({ ...cell, via })),
    ...(usage
      ? {
          usage: {
            ...usage,
            sessions: usage.sessions.map((cell) => ({ ...cell, via })),
            tokens: usage.tokens.map((cell) => ({ ...cell, via })),
            ...(usage.turns ? { turns: usage.turns.map((cell) => ({ ...cell, via })) } : {}),
            ...(usage.skills ? { skills: usage.skills.map((cell) => ({ ...cell, via })) } : {}),
            ...(usage.pulls ? { pulls: usage.pulls.map((cell) => ({ ...cell, via })) } : {}),
            ...(usage.activity
              ? { activity: usage.activity.map((cell) => ({ ...cell, via })) }
              : {}),
            ...(usage.threads ? { threads: usage.threads.map((cell) => ({ ...cell, via })) } : {}),
          },
        }
      : {}),
    ...(tally.spend ? { spend: tally.spend.map((cell) => ({ ...cell, via })) } : {}),
    ...(tally.threadTokens
      ? { threadTokens: tally.threadTokens.map((cell) => ({ ...cell, via })) }
      : {}),
    ...(tally.firsts ? { firsts: tally.firsts.map((first) => ({ ...first, via })) } : {}),
    ...(tally.wakes ? { wakes: tally.wakes.map((cell) => ({ ...cell, via })) } : {}),
  };
};

/**
 * The tally with every via set to `via`, as when another tool drove the session: its cells that
 * then share a key are summed. Versions and context windows carry no via.
 */
export const relabelTally = (tally: Tally, via: string): Tally => sumTallies([withVia(tally, via)]);

/** What one harness on one machine could tell, from its counters. */
export const coverageOf = (
  tally: Tally,
  base: {
    machine: string;
    harness: string;
    installed: boolean;
    signals: Record<Signal, Grade>;
    /** The window the harness's settings give, used when no session reported one. */
    contextWindow?: number;
    settings?: Settings;
    unread?: readonly string[];
    backfill?: readonly Backfill[];
  },
): Coverage => {
  let sessionCount = 0;
  let firstDay: Day | undefined;
  let lastDay: Day | undefined;
  for (const cell of tally.sessions) {
    if (cell.harness !== base.harness || cell.sessions <= 0) continue;
    sessionCount += cell.sessions;
    if (firstDay === undefined || cell.day < firstDay) firstDay = cell.day;
    if (lastDay === undefined || cell.day > lastDay) lastDay = cell.day;
  }
  const versions = new Set<string>();
  for (const seen of tally.versions) {
    if (seen.harness === base.harness) versions.add(seen.version);
  }
  // The latest day's largest: the model the user runs now.
  let latest: WindowSeen | undefined;
  for (const seen of tally.windows ?? []) {
    if (seen.harness !== base.harness) continue;
    if (
      !latest ||
      seen.day > latest.day ||
      (seen.day === latest.day && seen.tokens > latest.tokens)
    ) {
      latest = seen;
    }
  }
  const contextWindow = latest?.tokens ?? base.contextWindow;
  return {
    machine: base.machine,
    harness: base.harness,
    installed: base.installed,
    sessions: sessionCount,
    versions: [...versions].sort(),
    ...(firstDay !== undefined ? { firstDay, lastDay: lastDay! } : {}),
    signals: { ...base.signals },
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(base.settings === undefined ? {} : { settings: { ...base.settings } }),
    ...(base.unread?.length ? { unread: [...new Set(base.unread)].sort() } : {}),
    ...(base.backfill?.length ? { backfill: sumBackfill(base.backfill) } : {}),
  };
};

/** Backfills summed by store: their sessions added, their days spanned. */
export const sumBackfill = (backfills: Iterable<Backfill>): Backfill[] => {
  const byStore = new Map<string, Backfill>();
  for (const each of backfills) {
    const known = byStore.get(each.store);
    byStore.set(
      each.store,
      known
        ? {
            store: each.store,
            firstDay: each.firstDay < known.firstDay ? each.firstDay : known.firstDay,
            lastDay: each.lastDay > known.lastDay ? each.lastDay : known.lastDay,
            sessions: known.sessions + each.sessions,
          }
        : { ...each },
    );
  }
  return [...byStore.values()].sort(byKey((each) => each.store));
};

/** Windsurf skills have their own trigger and listing rules even for a shared file. */
const itemKey = (item: Item) =>
  item.ref.kind === "skill" && item.harnesses.includes("windsurf")
    ? `${item.id}${SEP}${item.path}${SEP}windsurf`
    : `${item.id}${SEP}${item.path}`;

/**
 * Items by id and path; the same item from two harnesses or two Scans lists both harnesses, except
 * for Windsurf skill listings. Separate listings retain the same path for removal checks. Its
 * other fields come from the first list that has it, or from the last when `wins` is `last`: they
 * are one list's whole, so what an Item reaches is never joined from two Scans.
 */
const unionItems = (lists: Iterable<readonly Item[]>, wins: "first" | "last"): Item[] => {
  const items = new Map<string, Item>();
  for (const list of lists) {
    for (const item of list) {
      const key = itemKey(item);
      const known = items.get(key);
      if (!known) {
        const harnesses =
          item.harnesses.length < 2 ? item.harnesses.slice() : [...new Set(item.harnesses)].sort();
        items.set(key, { ...item, harnesses });
        continue;
      }
      const { harnesses } = known;
      const before = harnesses.length;
      for (const id of item.harnesses) if (!harnesses.includes(id)) harnesses.push(id);
      if (before !== harnesses.length) harnesses.sort();
      if (wins === "last") items.set(key, { ...item, harnesses });
    }
  }
  return [...items.entries()].sort((a, b) => compare(a[0], b[0])).map((pair) => pair[1]);
};

/** One harness's part of a machine's Scan. */
export interface HarnessScan {
  readonly harness: string;
  readonly installed: boolean;
  readonly signals: Record<Signal, Grade>;
  readonly items: readonly Item[];
  readonly rejectedSkills?: readonly Omit<NonNullable<Scan["rejectedSkills"]>[number], "harness">[];
  readonly tally: Tally;
  /** The context window the harness's settings give, for when no session reported one. */
  readonly contextWindow?: number;
  /** What the harness's settings set, as derived values. */
  readonly settings?: Settings;
  /** The harness's session stores that could not be read, by name. */
  readonly unread?: readonly string[];
  /** What each store that filled in the harness's gone sessions added. */
  readonly backfill?: readonly Backfill[];
}

type Order<T> = (a: T, b: T) => number;
const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
const bySession: Order<SessionCell> = (a, b) =>
  a.day !== b.day
    ? compare(a.day, b.day)
    : a.harness !== b.harness
      ? compare(a.harness, b.harness)
      : compare(a.via, b.via);
const byCell: Order<Cell> = (a, b) =>
  a.day !== b.day
    ? compare(a.day, b.day)
    : a.harness !== b.harness
      ? compare(a.harness, b.harness)
      : a.via !== b.via
        ? compare(a.via, b.via)
        : compare(a.item, b.item);
const byProject = (a: Pick<UsageSessionCell, "day" | "harness" | "via" | "project">, b: typeof a) =>
  a.day !== b.day
    ? compare(a.day, b.day)
    : a.harness !== b.harness
      ? compare(a.harness, b.harness)
      : a.via !== b.via
        ? compare(a.via, b.via)
        : compare(a.project, b.project);
const byUsage = (
  a: Pick<UsageSessionCell, "day" | "harness" | "via" | "project" | "thread">,
  b: typeof a,
) => byProject(a, b) || compare(a.thread, b.thread);

const sorted = <T>(rows: readonly T[], order: Order<T>): boolean => {
  for (let i = 1; i < rows.length; i++) if (order(rows[i - 1]!, rows[i]!) >= 0) return false;
  return true;
};

/** Each table has its own comparison, copy and update operations. Only intermediate
 * rows are owned. Paired inputs with the same keys need no new array after round one. */
const makeTreeMerger = <T>(
  order: Order<T>,
  clone: (row: T) => T,
  addInto: (from: T, into: T) => void,
) => {
  const pair = (a: T[], aOwned: boolean, b: T[]): T[] => {
    if (aOwned && a.length === b.length) {
      let i = 0;
      while (i < a.length && order(a[i]!, b[i]!) === 0) i++;
      if (i === a.length) {
        for (let j = 0; j < i; j++) addInto(b[j]!, a[j]!);
        return a;
      }
    }
    const merged: T[] = [];
    let left = 0;
    let right = 0;
    while (left < a.length && right < b.length) {
      const result = order(a[left]!, b[right]!);
      if (result > 0) merged.push(clone(b[right++]!));
      else {
        const cell = aOwned ? a[left++]! : clone(a[left++]!);
        if (result === 0) addInto(b[right++]!, cell);
        merged.push(cell);
      }
    }
    while (left < a.length) merged.push(aOwned ? a[left++]! : clone(a[left++]!));
    while (right < b.length) merged.push(clone(b[right++]!));
    return merged;
  };
  return (lists: (T[] | undefined)[]): T[] | undefined => {
    const queue: { rows: T[]; owned: boolean }[] = [];
    for (const rows of lists) {
      if (!rows?.length) continue;
      if (!sorted(rows, order)) return;
      queue.push({ rows, owned: false });
    }
    if (!queue.length) return [];
    if (queue.length === 1) return queue[0]!.rows.map(clone);
    while (queue.length > 1) {
      let n = 0;
      for (let i = 0; i < queue.length; i += 2) {
        const left = queue[i]!;
        const right = queue[i + 1];
        if (right) {
          left.rows = pair(left.rows, left.owned, right.rows);
          left.owned = true;
        }
        queue[n++] = left;
      }
      queue.length = n;
    }
    return queue[0]!.rows;
  };
};

type Row<K extends keyof Usage> = NonNullable<Usage[K]>[number];
const mergeSessions = makeTreeMerger<SessionCell>(
  bySession,
  ({ day, harness, via, sessions, fixedTokens, measured }) => ({
    day,
    harness,
    via,
    sessions,
    fixedTokens,
    measured,
  }),
  addSession,
);
const mergeCells = makeTreeMerger<Cell>(
  byCell,
  ({ day, harness, via, item, sessions, bare, chars, byModel, byUser }) => ({
    day,
    harness,
    via,
    item,
    sessions,
    bare,
    chars,
    byModel,
    byUser,
  }),
  addCell,
);
const mergeProjects = makeTreeMerger<UsageSessionCell>(
  byUsage,
  (row) => addUsageSession(row),
  addUsageSession,
);
const mergeTokens = makeTreeMerger<Row<"tokens">>(
  (a, b) => byUsage(a, b) || compare(a.model, b.model),
  (row) => addUsageTokens(row),
  addUsageTokens,
);
const mergeTurns = makeTreeMerger<Row<"turns">>(byUsage, (row) => addUsageTurn(row), addUsageTurn);
const mergeHours = makeTreeMerger<Row<"hours">>(
  (a, b) =>
    a.day !== b.day
      ? compare(a.day, b.day)
      : a.harness !== b.harness
        ? compare(a.harness, b.harness)
        : a.thread !== b.thread
          ? compare(a.thread, b.thread)
          : a.hour - b.hour,
  (row) => addUsageHour(row),
  addUsageHour,
);
const mergeTools = makeTreeMerger<Row<"tools">>(
  (a, b) =>
    a.day !== b.day
      ? compare(a.day, b.day)
      : a.harness !== b.harness
        ? compare(a.harness, b.harness)
        : a.thread !== b.thread
          ? compare(a.thread, b.thread)
          : compare(a.tool, b.tool),
  ({ day, harness, thread, tool, calls, unattributedMcp }) => ({
    day,
    harness,
    thread,
    tool,
    calls,
    ...(unattributedMcp ? { unattributedMcp } : {}),
  }),
  (from, cell) => {
    cell.calls += from.calls;
    if (from.unattributedMcp)
      cell.unattributedMcp = (cell.unattributedMcp ?? 0) + from.unattributedMcp;
  },
);
const mergeSkills = makeTreeMerger<Row<"skills">>(
  (a, b) => byUsage(a, b) || compare(a.item, b.item),
  ({ day, harness, via, project, thread, item, calls }) => ({
    day,
    harness,
    via,
    project,
    thread,
    item,
    calls,
  }),
  (from, cell) => {
    cell.calls += from.calls;
  },
);
const mergeThreads = makeTreeMerger<Row<"threads">>(
  (a, b) => byProject(a, b) || compare(a.id, b.id),
  ({ day, harness, via, project, id, requests, tokens }) => ({
    day,
    harness,
    via,
    project,
    id,
    requests,
    tokens,
  }),
  addUsageThread,
);
const mergeTitles = makeTreeMerger<Row<"titles">>(
  (a, b) => (a.harness !== b.harness ? compare(a.harness, b.harness) : compare(a.id, b.id)),
  ({ harness, id, title }) => ({ harness, id, title }),
  (from, cell) => {
    cell.title = from.title;
  },
);
const mergeActivity = makeTreeMerger<Row<"activity">>(
  (a, b) =>
    a.harness !== b.harness
      ? compare(a.harness, b.harness)
      : a.id !== b.id
        ? compare(a.id, b.id)
        : a.via !== b.via
          ? compare(a.via, b.via)
          : compare(a.agent ?? "", b.agent ?? "") ||
            compare(a.project, b.project) ||
            compare(a.model, b.model),
  ({ harness, id, via, agent, project, model, runs }) => ({
    harness,
    id,
    via,
    ...(agent === undefined ? {} : { agent }),
    project,
    model,
    runs: runs.length === 3 ? runs.slice() : joinRuns(runs),
  }),
  (from, cell) => {
    cell.runs = joinRuns(cell.runs, from.runs);
  },
);

type ScanCounters = Pick<Tally, "sessions" | "cells" | "usage">;

/** Merge the large sorted sections directly. The accumulator still handles gauges, rule
 * counters and agent metadata, where a reading can replace just one field. */
const scanCounters = (parts: ScanCounters[]): ScanCounters => {
  const usage = parts.flatMap((part) => (part.usage ? [part.usage] : []));
  const sessions = mergeSessions(parts.map((part) => part.sessions));
  const cells = mergeCells(parts.map((part) => part.cells));
  const projects = mergeProjects(usage.map((u) => u.sessions));
  const tokens = mergeTokens(usage.map((u) => u.tokens));
  const turns = mergeTurns(usage.map((u) => u.turns));
  const hours = mergeHours(usage.map((u) => u.hours));
  const tools = mergeTools(usage.map((u) => u.tools));
  const skills = mergeSkills(usage.map((u) => u.skills));
  const threads = mergeThreads(usage.map((u) => u.threads));
  const titles = mergeTitles(usage.map((u) => u.titles));
  const activity = mergeActivity(
    usage.map((u) => u.activity?.filter((cell) => cell.runs.length >= 3)),
  );
  if (
    !sessions ||
    !cells ||
    !projects ||
    !tokens ||
    !turns ||
    !hours ||
    !tools ||
    !skills ||
    !threads ||
    !titles ||
    !activity
  )
    return sumTallies(
      parts.map(({ sessions, cells, usage }) => ({ sessions, cells, usage, versions: [] })),
    );
  const rest = new Accumulator();
  for (const u of usage) rest.usageDetails(u);
  const combined = rest.usageResult() ?? { sessions: [], tokens: [] };
  combined.sessions = projects;
  combined.tokens = tokens;
  if (turns.length) combined.turns = turns;
  if (hours.length) combined.hours = hours;
  if (tools.length) combined.tools = tools;
  if (skills.length) combined.skills = skills;
  if (threads.length) combined.threads = threads;
  if (titles.length) combined.titles = titles;
  if (activity.length) combined.activity = activity;
  return {
    sessions,
    cells,
    ...(Object.values(combined).some((rows) => rows.length) ? { usage: combined } : {}),
  };
};

/**
 * A machine's Scan from each harness's part, keeping only the counters inside `window`. Usage is
 * not cut by it: a Scan's usage holds every day its parts hold.
 */
export const buildScan = (input: {
  tool: string;
  machine: string;
  scannedAt: string;
  window: [Day, Day];
  harnesses: readonly HarnessScan[];
}): Scan => {
  // Coverage and listings use the window, while usage spans every day.
  const inside = (cell: { day: Day }) => cell.day >= input.window[0] && cell.day <= input.window[1];
  const windowed = input.harnesses.map((part) => {
    const { sessions, cells, versions, windows } = part.tally;
    const tally =
      sorted(sessions, bySession) && sorted(cells, byCell)
        ? {
            sessions: sessions.filter(inside),
            cells: cells.filter(inside),
            versions: versions.filter(inside),
            ...(windows ? { windows: windows.filter(inside) } : {}),
          }
        : sumTallies(
            [{ sessions, cells, versions, ...(windows ? { windows } : {}) }],
            input.window,
          );
    return { part, tally };
  });
  const total = scanCounters(
    windowed.map(({ part, tally }) =>
      part.tally.usage ? { ...tally, usage: part.tally.usage } : tally,
    ),
  );
  const rejectedSkills: NonNullable<Scan["rejectedSkills"]> = [];
  for (const { harness, rejectedSkills: rejected } of input.harnesses) {
    if (!rejected) continue;
    for (const skill of rejected) rejectedSkills.push({ harness, ...skill });
  }
  // A name reaches a Scan from installed files or a harness's own listing, never from a use alone:
  // a use's name comes from transcript text, so a cell no Item and no listing names is dropped.
  // Only a listing in the window counts, so a Scan depends on its window's sessions alone.
  const named = new Set<string>();
  for (const { part, tally } of windowed) {
    for (const item of part.items) named.add(item.id);
    for (const cell of tally.cells) if (cell.sessions > 0) named.add(cell.item);
  }
  let usage: Usage | undefined;
  if (total.usage) {
    const closed = closeAgentTree(total.usage);
    if (closed.skills) {
      const usageNamed = new Set(named);
      for (const part of input.harnesses) {
        const listedSkills = part.tally.listedSkills;
        if (!listedSkills) continue;
        for (const listed of listedSkills) usageNamed.add(listed.item);
      }
      usage = namedUsage(closed, usageNamed);
    } else {
      usage = closed;
    }
  }
  return {
    schema: 1,
    tool: input.tool,
    machine: input.machine,
    scannedAt: input.scannedAt,
    window: [...input.window],
    coverage: windowed
      .map(({ part, tally }) => coverageOf(tally, { ...part, machine: input.machine }))
      .sort(byKey((coverage) => coverage.harness)),
    // Within one machine the harness listed first describes an item: the full adapters come first
    // and measure what an inventory-only adapter can only estimate, such as whether Codex lets
    // the model invoke a skill. A later harness only adds itself to the item's `harnesses`.
    items: unionItems(
      input.harnesses.map((part) => part.items),
      "first",
    ),
    ...(rejectedSkills.length ? { rejectedSkills } : {}),
    sessions: total.sessions,
    cells: total.cells.filter((cell) => named.has(cell.item)),
    ...(usage ? { usage } : {}),
  };
};

const closeAgentTree = (usage: Usage): Usage => {
  if (!usage.agentTree) return usage;
  return { ...usage, ...retainUsageAgents(usage.agents ?? [], usage.agentTree, () => true) };
};

/**
 * The usage with only the calls of named skills. A call's name comes from transcript text, as a
 * use's does, so it needs an Item or a listing too; but the listing may be on any day its session
 * kept usage for, since usage reaches further back than the window.
 */
const namedUsage = (usage: Usage, named: ReadonlySet<string>): Usage => {
  if (!usage.skills) return usage;
  const { skills, ...rest } = usage;
  const kept = skills.filter((cell) => named.has(cell.item));
  return kept.length ? { ...rest, skills: kept } : rest;
};

/**
 * The millisecond of a timestamp the schema takes. Date.parse reads fewer spellings than the
 * schema: not a space for the `T` or before the offset, nor an offset of hours alone, as in `+02`.
 */
const instantOf = (timestamp: string): number => {
  const [, day, time, zone, minutes = "00"] =
    /^(.{10})[T ](.{8}(?:\.\d{1,3})?)\d* ?(Z|[+-]\d\d)(?::?(\d\d))?$/u.exec(timestamp) ?? [];
  return Date.parse(`${day}T${time}${zone === "Z" ? "Z" : `${zone}:${minutes}`}`);
};

/**
 * Merges Scans of the same machine: counters are summed, everything else is unioned. The Scans
 * must cover different sessions, or those are counted twice. Where two Scans describe the same
 * item or harness differently, the later scan wins. Throws on Scans of different machines.
 */
export const mergeScans = (first: Scan, ...rest: Scan[]): Scan => {
  const scans = [first, ...rest];
  const machine = first.machine;
  if (scans.some((scan) => scan.machine !== machine)) {
    throw new Error(
      "mergeScans merges Scans of one machine; Scans of different machines stay separate",
    );
  }
  // Oldest first, by instant rather than by spelling, so the later scan's description of an item
  // or harness is the one kept.
  const instant = (scan: Scan) => instantOf(scan.scannedAt);
  const ordered = [...scans].sort((a, b) => instant(a) - instant(b));
  const latest = ordered.at(-1)!;
  // An instant is a millisecond: two Scans within the last one cannot be put in order, and neither
  // can one whose time does not read.
  const tied =
    ordered.length > 1 &&
    (scans.some((scan) => Number.isNaN(instant(scan))) ||
      instant(ordered.at(-2)!) === instant(latest));

  const total = scanCounters(ordered);

  const coverage = new Map<string, Coverage>();
  for (const scan of ordered) {
    for (const next of scan.coverage) {
      const known = coverage.get(next.harness);
      if (!known) {
        coverage.set(next.harness, { ...next, versions: [...next.versions], machine });
        continue;
      }
      const days = [known.firstDay, known.lastDay, next.firstDay, next.lastDay]
        .filter((day) => day !== undefined)
        .sort();
      // The later Scan's, as it saw the model the user runs now and read the settings as they are now.
      const contextWindow = next.contextWindow ?? known.contextWindow;
      const settings = next.settings ?? known.settings;
      coverage.set(next.harness, {
        machine,
        harness: next.harness,
        installed: known.installed || next.installed,
        sessions: known.sessions + next.sessions,
        versions: [...new Set([...known.versions, ...next.versions])].sort(),
        ...(days.length ? { firstDay: days[0]!, lastDay: days.at(-1)! } : {}),
        signals: { ...next.signals },
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(settings === undefined ? {} : { settings: { ...settings } }),
        ...(known.unread?.length || next.unread?.length
          ? { unread: [...new Set([...(known.unread ?? []), ...(next.unread ?? [])])].sort() }
          : {}),
        ...(known.backfill?.length || next.backfill?.length
          ? { backfill: sumBackfill([...(known.backfill ?? []), ...(next.backfill ?? [])]) }
          : {}),
      });
    }
  }

  // What an Item reaches was worked out on the disk as it was at its Scan. Only the latest Scan
  // speaks for the disk now, so an Item it does not hold keeps none, and neither does one that
  // reaches a path the latest Scan does not hold, which an older Scan's Item must not stand in for.
  // When two Scans tie for latest, or one's time cannot be read, none does.
  const current = new Set(latest.items.map(itemKey));
  const paths = new Set(latest.items.map((item) => item.path));
  const asOf = (item: Item): Item => {
    if (item.reaches === undefined) return item;
    if (!tied && current.has(itemKey(item)) && item.reaches.every((path) => paths.has(path)))
      return item;
    const rest = { ...item };
    delete rest.reaches;
    return rest;
  };

  const starts = scans.map((scan) => scan.window[0]).sort();
  const ends = scans.map((scan) => scan.window[1]).sort();
  return {
    schema: 1,
    tool: latest.tool,
    machine,
    scannedAt: latest.scannedAt,
    window: [starts[0]!, ends.at(-1)!],
    coverage: [...coverage.values()].sort(byKey((entry) => entry.harness)),
    // Across Scans the newest describes an item: it saw the files as they are now.
    items: unionItems(
      ordered.map((scan) => scan.items),
      "last",
    ).map(asOf),
    ...(latest.rejectedSkills?.length ? { rejectedSkills: latest.rejectedSkills } : {}),
    sessions: total.sessions,
    cells: total.cells,
    ...(total.usage ? { usage: closeAgentTree(total.usage) } : {}),
  };
};
