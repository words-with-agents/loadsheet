import type {
  Coverage,
  Day,
  Grade,
  Id,
  Item,
  Line,
  Machine,
  Report,
  ResolvedConfig,
  Scan,
  Settings,
  Sheet,
  Signal,
  Usage as ScanUsage,
  UsageActivityCell,
  UsageAgent,
  UsageAgentNode,
  UsageThreadCell,
  UsageTitle,
  UsageTurnCell,
} from "@loadsheet/schema";
import { parseId, retainUsageAgents, SIGNALS } from "@loadsheet/schema/helpers";
import { NO_SIGNALS, runRules } from "./engine.ts";
import { estimateTokens, type Install, type RuleSheet, type Unfiltered } from "./rules/rule.ts";
import {
  activeAgents,
  threadIds,
  cmpActivity,
  cmpAgent,
  cmpHour,
  cmpLimit,
  cmpPull,
  cmpPullSpend,
  cmpSession,
  cmpSkill,
  cmpSubagent,
  cmpThread,
  cmpTitle,
  cmpToken,
  cmpTool,
  cmpTurn,
  cmpWake,
  heaviestThreads,
  REPORT_THREADS,
  sumUsage,
  withoutPullSpend,
  withoutRuleParts,
} from "./usage.ts";
import { byTokens, compare, daysBetween } from "./common.ts";

/** Input for buildReport. */
export interface BuildReportInput {
  /** One Scan per machine read. */
  scans: Scan[];
  config: ResolvedConfig;
  /** When the report is generated. */
  now: Date;
  /** The tool and version, such as loadsheet@0.0.1. */
  tool: string;
  /** Default local for one machine, fleet for more. */
  mode?: "local" | "fleet";
  /** Machines that could not be read, listed after the Scans' machines. */
  machines?: Machine[];
}

const RANK: Record<Grade, number> = { none: 0, inferred: 1, exact: 2 };
const DAY_MS = 24 * 60 * 60 * 1000;
/** Days the headline figure, what a session starts with, is averaged over at most: a setup grows. */
export const RECENT_DAYS = 7;
/**
 * Measured sessions that settle the headline figure: the newest days are taken until they hold this
 * many, so a setup trimmed yesterday is not averaged with the heavier days before it.
 */
const RECENT_SESSIONS = 20;

/** Each signal at the worst grade among these coverages: a rule needs it from every machine. */
const worstSignals = (coverage: Coverage[]): Record<Signal, Grade> => {
  if (!coverage.length) return { ...NO_SIGNALS };
  const signals = { ...coverage[0]!.signals };
  for (const entry of coverage.slice(1)) {
    for (const signal of SIGNALS) {
      if (RANK[entry.signals[signal]] < RANK[signals[signal]])
        signals[signal] = entry.signals[signal];
    }
  }
  return signals;
};

interface Usage {
  sessions: number;
  bare: number;
  chars: number;
  byModel: number;
  byUser: number;
  lastUsed?: Day;
  machines: string[];
}

const EMPTY_STRINGS: string[] = [];

/** The Scans as they are, before the harness, entrypoint and ignore filters. */
const unfilteredOf = (
  scans: Scan[],
  wholeFleet: boolean,
  inWindow: (day: Day) => boolean,
  usersByItem: Map<Id, Set<string>>,
): Unfiltered => {
  const tells = new Map<string, Set<string>>();
  for (const scan of scans) {
    for (const c of scan.coverage) {
      if (c.signals.modelUse === "none" || c.signals.userUse === "none") continue;
      let set = tells.get(c.machine);
      if (!set) {
        set = new Set();
        tells.set(c.machine, set);
      }
      set.add(c.harness);
    }
  }
  const byMachine = new Map(scans.map((scan) => [scan.machine, scan]));
  const usedByCache = new Map<Id, string[]>();
  const cellsByMachine = new Map<string, Scan["cells"]>();
  const sessionsCache = new Map<string, number | undefined>();
  let allItems: Item[] | undefined;
  const harnessSessions = (machine: string, harness: string) => {
    const cacheKey = `${machine}\0${harness}`;
    if (sessionsCache.has(cacheKey)) return sessionsCache.get(cacheKey);
    const scan = byMachine.get(machine);
    const row = scan?.coverage.find((c) => c.harness === harness);
    if (!scan || !row || row.signals.listing === "none") {
      sessionsCache.set(cacheKey, undefined);
      return undefined;
    }
    let total = 0;
    for (const cell of scan.sessions) {
      if (cell.harness === harness && inWindow(cell.day)) total += cell.sessions;
    }
    sessionsCache.set(cacheKey, total);
    return total;
  };
  return {
    wholeFleet,
    machines: scans.map((scan) => scan.machine),
    usedBy: (item) => {
      const cached = usedByCache.get(item);
      if (cached) return cached;
      const set = usersByItem.get(item);
      if (!set) return EMPTY_STRINGS;
      const sorted = [...set].sort(compare);
      usedByCache.set(item, sorted);
      return sorted;
    },
    tellsUse: (machine, harness) => tells.get(machine)?.has(harness) ?? false,
    items: (machine) => {
      if (machine !== undefined) return byMachine.get(machine)?.items ?? [];
      return (allItems ??= scans.flatMap((scan) => scan.items));
    },
    cells: (machine) => {
      let cached = cellsByMachine.get(machine);
      if (cached) return cached;
      const raw = byMachine.get(machine)?.cells;
      cached = raw ? raw.filter((cell) => inWindow(cell.day)) : [];
      cellsByMachine.set(machine, cached);
      return cached;
    },
    sessions: harnessSessions,
  };
};

/** A coverage row whose sessions and days count only the sessions the report kept. */
const keptCoverage = (
  row: Coverage,
  scan: Scan,
  keep: (cell: { day: Day; via?: string }) => boolean,
): Coverage => {
  const kept: Coverage = { ...row, sessions: 0 };
  delete kept.firstDay;
  delete kept.lastDay;
  for (const cell of scan.sessions) {
    if (cell.harness !== row.harness || !keep(cell)) continue;
    kept.sessions += cell.sessions;
    if (cell.sessions === 0) continue;
    if (!kept.firstDay || cell.day < kept.firstDay) kept.firstDay = cell.day;
    if (!kept.lastDay || cell.day > kept.lastDay) kept.lastDay = cell.day;
  }
  return kept;
};

interface HarnessInstalls {
  installs: Map<Id, Install[]>;
  itemsOn: Map<string, Item[]>;
  needsLocalUsage: Set<Id>;
}

/** Scans arrive by machine. Order each machine's items once for every harness and item id. */
const collectAllInstalls = (harnesses: string[], scans: Scan[]) => {
  const byHarness = new Map<string, HarnessInstalls>();
  for (const harness of harnesses)
    byHarness.set(harness, { installs: new Map(), itemsOn: new Map(), needsLocalUsage: new Set() });
  for (const scan of scans) {
    const { machine } = scan;
    let items = scan.items;
    if (items.some((item, i) => i > 0 && item.path < items[i - 1]!.path))
      items = items.slice().sort((a, b) => compare(a.path, b.path));
    for (const item of items) {
      const needsLocal =
        !item.chars.listed &&
        !item.id.startsWith("memory:") &&
        !(item.ref.kind === "skill" && !item.modelInvocable);
      for (let i = 0; i < item.harnesses.length; i++) {
        const harness = item.harnesses[i]!;
        const group = byHarness.get(harness);
        if (!group || (i && item.harnesses.indexOf(harness) !== i)) continue;
        const copies = group.installs.get(item.id);
        if (copies) copies.push({ machine, item });
        else group.installs.set(item.id, [{ machine, item }]);
        const local = group.itemsOn.get(machine);
        if (local) local.push(item);
        else group.itemsOn.set(machine, [item]);
        if (needsLocal) group.needsLocalUsage.add(item.id);
      }
    }
  }
  return byHarness;
};

interface KeptSessionsResult {
  sessions: number;
  perMachine: Map<string, number>;
  firstOn: Map<string, Day>;
  firstDay: Day | undefined;
  lastDay: Day | undefined;
  usage: Map<Id, Usage>;
  listingUsage: Map<string, Map<Id, { sessions: number; chars: number }>>;
  skillLoads: Map<string, Map<Id, number>>;
  startsWith: number | undefined;
}

/**
 * Each requested harness's kept sessions and per-item usage, plus unfiltered item users across all
 * harnesses, collected in a single pass over every Scan's sessions and cells.
 */
const collectKeptSessions = (
  harnesses: readonly string[],
  scans: Scan[],
  keep: (cell: { day: Day; via?: string }) => boolean,
  last: Day,
  allInstalls: Map<string, HarnessInstalls>,
): { byHarness: Map<string, KeptSessionsResult>; unfilteredUsers: Map<Id, Set<string>> } => {
  const recentSince = new Date(Date.parse(`${last}T00:00:00Z`) - (RECENT_DAYS - 1) * DAY_MS)
    .toISOString()
    .slice(0, 10);
  interface HarnessAccumulator {
    sessions: number;
    perMachine: Map<string, number>;
    firstOn: Map<string, Day>;
    fixedTokens: number;
    measured: number;
    recentByDay: Map<Day, { tokens: number; measured: number }>;
    firstDay: Day | undefined;
    lastDay: Day | undefined;
    usage: Map<Id, Usage>;
    listingUsage: Map<string, Map<Id, { sessions: number; chars: number }>>;
    needsLocalUsage: Set<Id>;
    skillLoads: Map<string, Map<Id, number>>;
    scanSessions?: number;
    scanFirstDay?: Day;
    localUsage?: Map<Id, { sessions: number; chars: number }>;
    loads?: Map<Id, number>;
  }
  const states = new Map<string, HarnessAccumulator>();
  for (const harness of harnesses) {
    states.set(harness, {
      sessions: 0,
      perMachine: new Map(),
      firstOn: new Map(),
      fixedTokens: 0,
      measured: 0,
      recentByDay: new Map(),
      firstDay: undefined,
      lastDay: undefined,
      usage: new Map(),
      listingUsage: new Map(),
      needsLocalUsage: allInstalls.get(harness)!.needsLocalUsage,
      skillLoads: new Map(),
    });
  }
  const unfilteredUsers = new Map<Id, Set<string>>();
  for (const scan of scans) {
    const machine = scan.machine;
    for (const state of states.values()) {
      state.scanSessions = undefined;
      state.scanFirstDay = undefined;
      state.localUsage = undefined;
      state.loads = new Map();
      state.skillLoads.set(machine, state.loads);
    }
    for (const cell of scan.sessions) {
      const state = states.get(cell.harness);
      if (!state || !keep(cell)) continue;
      if (cell.sessions > 0) {
        if (!state.scanFirstDay || cell.day < state.scanFirstDay) state.scanFirstDay = cell.day;
        if (!state.firstDay || cell.day < state.firstDay) state.firstDay = cell.day;
        if (!state.lastDay || cell.day > state.lastDay) state.lastDay = cell.day;
      }
      state.sessions += cell.sessions;
      state.scanSessions = (state.scanSessions ?? 0) + cell.sessions;
      state.fixedTokens += cell.fixedTokens;
      state.measured += cell.measured;
      if (cell.day >= recentSince) {
        let day = state.recentByDay.get(cell.day);
        if (!day) {
          day = { tokens: 0, measured: 0 };
          state.recentByDay.set(cell.day, day);
        }
        day.tokens += cell.fixedTokens;
        day.measured += cell.measured;
      }
    }
    for (const state of states.values()) {
      if (state.scanSessions !== undefined) state.perMachine.set(machine, state.scanSessions);
      if (state.scanFirstDay) state.firstOn.set(machine, state.scanFirstDay);
    }
    for (const cell of scan.cells) {
      const usedCount = cell.byModel + cell.byUser;
      if (usedCount > 0) {
        let users = unfilteredUsers.get(cell.item);
        if (!users) {
          users = new Set();
          unfilteredUsers.set(cell.item, users);
        }
        users.add(cell.harness);
      }
      const state = states.get(cell.harness);
      if (!state || !keep(cell)) continue;
      if (state.needsLocalUsage.size > 0 && state.needsLocalUsage.has(cell.item)) {
        let localUsage = state.localUsage;
        if (!localUsage) {
          localUsage = new Map();
          state.localUsage = localUsage;
          state.listingUsage.set(machine, localUsage);
        }
        let local = localUsage.get(cell.item);
        if (!local) {
          local = { sessions: 0, chars: 0 };
          localUsage.set(cell.item, local);
        }
        local.sessions += cell.sessions;
        local.chars += cell.chars;
      }
      let known = state.usage.get(cell.item);
      if (!known) {
        known = {
          sessions: 0,
          bare: 0,
          chars: 0,
          byModel: 0,
          byUser: 0,
          machines: [],
        };
        state.usage.set(cell.item, known);
      }
      known.sessions += cell.sessions;
      known.bare += cell.bare;
      known.chars += cell.chars;
      known.byModel += cell.byModel;
      known.byUser += cell.byUser;
      if (usedCount > 0) {
        if (cell.item.startsWith("skill:")) {
          const loads = state.loads!;
          loads.set(cell.item, (loads.get(cell.item) ?? 0) + usedCount);
        }
        if (!known.lastUsed || cell.day > known.lastUsed) known.lastUsed = cell.day;
      }
      if (known.machines.at(-1) !== machine) known.machines.push(machine);
    }
  }
  const byHarness = new Map<string, KeptSessionsResult>();
  for (const [harness, state] of states) {
    // The newest days' sessions, as the setup is now; the whole window's when none of those reported.
    let recentTokens = 0;
    let recentMeasured = 0;
    for (const [, day] of [...state.recentByDay].sort(([a], [b]) => compare(b, a))) {
      if (recentMeasured >= RECENT_SESSIONS) break;
      recentTokens += day.tokens;
      recentMeasured += day.measured;
    }
    const startsWith =
      recentMeasured > 0
        ? Math.round(recentTokens / recentMeasured)
        : state.measured > 0
          ? Math.round(state.fixedTokens / state.measured)
          : undefined;
    byHarness.set(harness, {
      sessions: state.sessions,
      perMachine: state.perMachine,
      firstOn: state.firstOn,
      firstDay: state.firstDay,
      lastDay: state.lastDay,
      usage: state.usage,
      listingUsage: state.listingUsage,
      skillLoads: state.skillLoads,
      startsWith,
    });
  }
  return { byHarness, unfilteredUsers };
};

/**
 * One line per item installed or used, the heaviest first. A project's auto memory loads only in
 * that project's sessions, which the sheet does not split by, so it is no line of the setup: the
 * memory rules read it from `itemsOn`.
 */
const sheetLines = (
  installs: Map<Id, Install[]>,
  usage: Map<Id, Usage>,
  sessions: number,
  listingUsage: KeptSessionsResult["listingUsage"],
) => {
  const ids = new Set(
    [...installs.keys(), ...usage.keys()].filter((id) => !id.startsWith("memory:")),
  );
  const lines: Line[] = [];
  for (const id of ids) {
    const copies = installs.get(id) ?? [];
    const first = copies[0]?.item;
    const listed =
      first?.ref.kind === "skill" ? copies.find(({ item }) => item.modelInvocable)?.item : first;
    const install = listed ?? first;
    const used = usage.get(id);
    // Both sources follow scan order. A machine can have several copies and also usage.
    const machines: string[] = [];
    const users = used?.machines ?? EMPTY_STRINGS;
    let user = 0;
    for (const { machine } of copies) {
      while (user < users.length && users[user]! < machine) machines.push(users[user++]!);
      if (users[user] === machine) user++;
      if (machines.at(-1) !== machine) machines.push(machine);
    }
    while (user < users.length) machines.push(users[user++]!);
    // An item installed nowhere, or whose install measured no listing (an MCP server's size is not
    // on disk), is measured by what its sessions held.
    const chars = install ? { ...install.chars } : { listed: 0, body: 0 };
    if (first?.ref.kind === "skill" && !listed) chars.listed = 0;
    if (chars.listed === 0 && used?.sessions && (!install || install.modelInvocable))
      chars.listed = Math.round(used.chars / used.sessions);
    const line: Line = {
      item: id,
      ref: install ? { ...install.ref } : parseId(id),
      machines,
      chars,
      tokens: { value: estimateTokens(chars.listed), basis: "estimated" },
      exposure: {
        sessions: used?.sessions ?? 0,
        share: sessions && used ? Math.round((used.sessions / sessions) * 10000) / 10000 : 0,
        bare: used?.bare ?? 0,
      },
      use: { byModel: used?.byModel ?? 0, byUser: used?.byUser ?? 0 },
    };
    if (used?.lastUsed) line.use.lastUsed = used.lastUsed;
    if (
      install?.description !== undefined &&
      (id.startsWith("skill:") || id.startsWith("subagent:"))
    )
      line.description = install.description;
    if (install) {
      line.scope = install.scope;
      if (install.pack !== undefined) line.pack = install.pack;
      line.managedBy = install.managedBy;
      line.path = install.path;
      // A skill copy the model cannot invoke lists nothing, as with `listed` above.
      line.listings = [];
      for (const { machine, item } of copies) {
        if (item.ref.kind === "skill" && !item.modelInvocable) continue;
        let listed = item.chars.listed;
        if (!listed) {
          const local = listingUsage.get(machine)?.get(id);
          listed = local?.sessions ? Math.round(local.chars / local.sessions) : 0;
        }
        line.listings.push({
          machine,
          scope: item.scope,
          path: item.path,
          listed,
          ...(item.pack === undefined ? {} : { pack: item.pack }),
        });
      }
    }
    lines.push(line);
  }
  return lines.sort(byTokens);
};

interface SingleUsageFilter {
  harness?: string;
  wanted?: Set<string>;
  first?: Day;
  last?: Day;
  firstSec?: number;
  lastEndSec?: number;
  include: Set<string>;
  exclude: Set<string>;
  omitPullSpend: boolean;
  omitRuleParts?: boolean;
  maxThreads?: number;
  copyCells: boolean;
}

interface ThreadWeight {
  harness: string;
  id: string;
  requests: number;
  tokens: number;
}

const cmpThreadWeight = (a: ThreadWeight, b: ThreadWeight) =>
  b.tokens - a.tokens ||
  b.requests - a.requests ||
  compare(a.harness, b.harness) ||
  compare(a.id, b.id);

const cloneTurnCell = (cell: UsageTurnCell): UsageTurnCell =>
  cell.longer ? { ...cell, longer: [...cell.longer] } : { ...cell };

const makeUsageMatcher = (filter: SingleUsageFilter) => {
  const { harness, wanted, first, last, include, exclude, copyCells } = filter;
  const hasViaFilter = include.size > 0 || exclude.size > 0;
  const hasHarnessFilter = harness !== undefined || wanted !== undefined;
  const unfiltered = !hasHarnessFilter && first === undefined && !hasViaFilter;
  const matchHarness =
    harness !== undefined
      ? (value: string) => value === harness
      : wanted !== undefined
        ? (value: string) => wanted.has(value)
        : () => true;
  const matchVia = !hasViaFilter
    ? () => true
    : (via: string | undefined) =>
        via === undefined || ((include.size === 0 || include.has(via)) && !exclude.has(via));
  const keepCell = unfiltered
    ? () => true
    : !hasViaFilter
      ? (cell: { day: Day; harness: string }) =>
          matchHarness(cell.harness) &&
          (first === undefined || (cell.day >= first && cell.day <= last!))
      : (cell: { day: Day; harness: string; via?: string }) =>
          matchHarness(cell.harness) &&
          (first === undefined || (cell.day >= first && cell.day <= last!)) &&
          matchVia(cell.via);

  const filterSorted = <T extends { day: Day; harness: string; via?: string }>(
    cells: readonly T[] | undefined,
    cmp: (a: T, b: T) => number,
    valid?: (cell: T) => boolean,
    copyLonger = false,
  ): T[] | null => {
    if (!cells?.length) return [];
    const len = cells.length;
    if (unfiltered) {
      const out: T[] = [];
      let prev: T | undefined;
      for (let i = 0; i < len; i++) {
        const cell = cells[i]!;
        if (valid && !valid(cell)) return null;
        if (prev !== undefined && cmp(prev, cell) >= 0) return null;
        prev = cell;
        out.push(
          copyCells
            ? copyLonger
              ? (cloneTurnCell(cell as unknown as UsageTurnCell) as unknown as T)
              : { ...cell }
            : cell,
        );
      }
      return out;
    }
    const out: T[] = [];
    let prev: T | undefined;
    for (let i = 0; i < len; i++) {
      const cell = cells[i]!;
      if (!keepCell(cell)) continue;
      if (valid && !valid(cell)) return null;
      if (prev !== undefined && cmp(prev, cell) >= 0) return null;
      prev = cell;
      out.push(
        copyCells
          ? copyLonger
            ? (cloneTurnCell(cell as unknown as UsageTurnCell) as unknown as T)
            : { ...cell }
          : cell,
      );
    }
    return out;
  };

  const filterActivity = (
    cells: readonly UsageActivityCell[] | undefined,
  ): UsageActivityCell[] | null => {
    const activity: UsageActivityCell[] = [];
    if (!cells?.length) return activity;
    const { firstSec, lastEndSec } = filter;
    let prevActivity: UsageActivityCell | undefined;
    for (const cell of cells) {
      if (!unfiltered && (!matchHarness(cell.harness) || !matchVia(cell.via))) continue;
      let runs: number[];
      if (firstSec === undefined) {
        const len = cell.runs.length - (cell.runs.length % 3);
        if (len === 0) continue;
        runs = copyCells || len !== cell.runs.length ? cell.runs.slice(0, len) : cell.runs;
      } else {
        runs = [];
        for (let index = 0; index + 2 < cell.runs.length; index += 3) {
          const end = cell.runs[index + 1]!;
          if (end >= firstSec && end < lastEndSec!) {
            runs.push(cell.runs[index]!, end, cell.runs[index + 2]!);
          }
        }
        if (!runs.length) continue;
      }
      if (prevActivity !== undefined && cmpActivity(prevActivity, cell) >= 0) return null;
      prevActivity = cell;
      activity.push(runs === cell.runs && !copyCells ? cell : { ...cell, runs });
    }
    return activity;
  };

  return { unfiltered, matchHarness, matchVia, keepCell, filterSorted, filterActivity };
};

const isValidHour = (cell: { hour: number }) =>
  Number.isInteger(cell.hour) && cell.hour >= 0 && cell.hour <= 99;
const isValidLimit = (cell: { windowMinutes: number }) =>
  Number.isInteger(cell.windowMinutes) &&
  cell.windowMinutes >= 0 &&
  cell.windowMinutes < 1_000_000_000;

/**
 * Filters a single Scan's usage without re-summing or re-sorting when its arrays are already
 * strictly sorted by key (as Scans produced by `toScan` are). Returns `null` when an array is
 * unsorted or holds duplicate keys so the caller falls back to `sumUsage`.
 */
const filterSingleUsage = (
  usage: ScanUsage,
  filter: SingleUsageFilter,
): ScanUsage | undefined | null => {
  const { copyCells, omitRuleParts, maxThreads } = filter;
  const { unfiltered, matchHarness, keepCell, filterSorted, filterActivity } =
    makeUsageMatcher(filter);

  const sessions = filterSorted(usage.sessions, cmpSession);
  if (!sessions) return null;
  const tokens = filterSorted(usage.tokens, cmpToken);
  if (!tokens) return null;
  const turns = filterSorted(usage.turns, cmpTurn, undefined, true);
  if (!turns) return null;
  const hours = filterSorted(usage.hours, cmpHour, isValidHour);
  if (!hours) return null;
  const tools = filterSorted(usage.tools, cmpTool);
  if (!tools) return null;
  const skills = filterSorted(usage.skills, cmpSkill);
  if (!skills) return null;
  const limits = filterSorted(usage.limits, cmpLimit, isValidLimit);
  if (!limits) return null;
  const pulls = filterSorted(usage.pulls, cmpPull);
  if (!pulls) return null;

  let threads: UsageThreadCell[];
  let keptThreadIds: Map<string, Set<string>> | undefined;
  let allThreadWeights: Map<string, Map<string, ThreadWeight>> | undefined;
  if (maxThreads !== undefined) {
    const rawThreads = usage.threads;
    if (!rawThreads?.length) {
      threads = [];
    } else {
      const totals = new Map<string, Map<string, ThreadWeight>>();
      const entries: ThreadWeight[] = [];
      const matched: UsageThreadCell[] | undefined = unfiltered ? undefined : [];
      let prev: UsageThreadCell | undefined;
      let lastHarness: string | undefined;
      let lastIds: Map<string, ThreadWeight> | undefined;
      for (let i = 0; i < rawThreads.length; i++) {
        const cell = rawThreads[i]!;
        if (!unfiltered && !keepCell(cell)) continue;
        if (prev !== undefined && cmpThread(prev, cell) >= 0) return null;
        prev = cell;
        if (matched) matched.push(cell);
        if (cell.harness !== lastHarness) {
          lastHarness = cell.harness;
          lastIds = totals.get(lastHarness);
          if (!lastIds) totals.set(lastHarness, (lastIds = new Map()));
        }
        let entry = lastIds!.get(cell.id);
        if (!entry) {
          entry = { harness: cell.harness, id: cell.id, requests: 0, tokens: 0 };
          lastIds!.set(cell.id, entry);
          entries.push(entry);
        }
        entry.requests += cell.requests;
        entry.tokens += cell.tokens;
      }
      const source = matched ?? rawThreads;
      if (entries.length <= maxThreads) {
        threads = copyCells ? source.map((cell) => ({ ...cell })) : source.slice();
        allThreadWeights = totals;
      } else {
        const top = entries.sort(cmpThreadWeight).slice(0, maxThreads);
        keptThreadIds = threadIds(top);
        threads = [];
        let keepHarness: string | undefined;
        let keepSet: Set<string> | undefined;
        for (let i = 0; i < source.length; i++) {
          const cell = source[i]!;
          if (cell.harness !== keepHarness) {
            keepHarness = cell.harness;
            keepSet = keptThreadIds.get(keepHarness);
          }
          if (keepSet?.has(cell.id)) threads.push(copyCells ? { ...cell } : cell);
        }
      }
    }
  } else {
    const filtered = filterSorted(usage.threads, cmpThread);
    if (!filtered) return null;
    threads = filtered;
  }

  const subagents = omitRuleParts ? [] : filterSorted(usage.subagents, cmpSubagent);
  if (!subagents) return null;
  const wakes = omitRuleParts ? [] : filterSorted(usage.wakes, cmpWake);
  if (!wakes) return null;
  const pullSpend =
    omitRuleParts || filter.omitPullSpend ? [] : filterSorted(usage.pullSpend, cmpPullSpend);
  if (!pullSpend) return null;

  const activity = filterActivity(usage.activity);
  if (!activity) return null;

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
    if (!omitRuleParts) return undefined;
    const anyKept = (cells: readonly { day: Day; harness: string; via?: string }[] | undefined) => {
      if (!cells?.length) return false;
      if (unfiltered) return true;
      for (const cell of cells) {
        if (keepCell(cell)) return true;
      }
      return false;
    };
    if (
      !anyKept(usage.subagents) &&
      !anyKept(usage.wakes) &&
      (filter.omitPullSpend || !anyKept(usage.pullSpend))
    ) {
      return undefined;
    }
  }

  const titles: UsageTitle[] = [];
  if (usage.titles?.length && (threads.length > 0 || activity.length > 0)) {
    let counted: Map<string, Set<string>> | undefined;
    let activityIds: Map<string, Set<string>> | undefined;
    if (keptThreadIds) {
      counted = activity.length > 0 ? threadIds(activity, keptThreadIds) : keptThreadIds;
    } else if (allThreadWeights) {
      activityIds = activity.length > 0 ? threadIds(activity) : undefined;
    } else {
      counted = threadIds(activity, threadIds(threads));
    }
    let prevTitle: UsageTitle | undefined;
    for (const title of usage.titles) {
      if (!unfiltered && !matchHarness(title.harness)) continue;
      const keep = counted
        ? counted.get(title.harness)?.has(title.id)
        : allThreadWeights!.get(title.harness)?.has(title.id) ||
          activityIds?.get(title.harness)?.has(title.id);
      if (!keep) continue;
      if (prevTitle !== undefined && cmpTitle(prevTitle, title) >= 0) return null;
      prevTitle = title;
      titles.push(copyCells ? { ...title } : title);
    }
  }

  let metadata: Pick<ScanUsage, "agents" | "agentTree"> = {};
  if (activity.length > 0 && (usage.agents?.length || usage.agentTree?.length)) {
    const keptAgents: UsageAgent[] = [];
    let prevAgent: UsageAgent | undefined;
    for (const agent of usage.agents ?? []) {
      if (!unfiltered && !matchHarness(agent.harness)) continue;
      if (prevAgent !== undefined && cmpAgent(prevAgent, agent) >= 0) return null;
      prevAgent = agent;
      keptAgents.push(agent);
    }
    const keptTree: UsageAgentNode[] = [];
    let prevNode: UsageAgentNode | undefined;
    for (const node of usage.agentTree ?? []) {
      if (!unfiltered && !matchHarness(node.harness)) continue;
      if (prevNode !== undefined && cmpAgent(prevNode, node) >= 0) return null;
      prevNode = node;
      keptTree.push(node);
    }
    metadata = retainUsageAgents(keptAgents, keptTree, activeAgents(activity));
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

/**
 * Filters one machine's usage for `sheet.usageOn(machine)`: eagerly filters only the six fields
 * rules inspect (`sessions`, `tokens`, `tools`, `subagents`, `wakes`, `pullSpend`), and exposes
 * the remaining ten fields through memoized lazy getters that preserve the full `Usage` contract.
 */
const filterUsageLazy = (
  usage: ScanUsage,
  filter: SingleUsageFilter,
  fallbackKeep: (cell: { day: string; harness: string; via?: string }) => boolean,
): ScanUsage | undefined | null => {
  const { matchHarness, matchVia, keepCell, filterSorted, filterActivity } =
    makeUsageMatcher(filter);

  const sessions = filterSorted(usage.sessions, cmpSession);
  if (!sessions) return null;
  const tokens = filterSorted(usage.tokens, cmpToken);
  if (!tokens) return null;
  const tools = filterSorted(usage.tools, cmpTool);
  if (!tools) return null;
  const subagents = filterSorted(usage.subagents, cmpSubagent);
  if (!subagents) return null;
  const wakes = filterSorted(usage.wakes, cmpWake);
  if (!wakes) return null;
  const pullSpend = filter.omitPullSpend ? [] : filterSorted(usage.pullSpend, cmpPullSpend);
  if (!pullSpend) return null;

  let nonEmpty =
    sessions.length > 0 ||
    tokens.length > 0 ||
    tools.length > 0 ||
    subagents.length > 0 ||
    wakes.length > 0 ||
    pullSpend.length > 0;

  if (!nonEmpty) {
    const anyCell = (cells: readonly { day: Day; harness: string; via?: string }[] | undefined) => {
      if (!cells?.length) return false;
      for (const cell of cells) {
        if (keepCell(cell)) return true;
      }
      return false;
    };
    nonEmpty =
      anyCell(usage.turns) ||
      anyCell(usage.hours) ||
      anyCell(usage.skills) ||
      anyCell(usage.limits) ||
      anyCell(usage.pulls) ||
      anyCell(usage.threads);
    if (!nonEmpty && usage.activity?.length) {
      const { firstSec, lastEndSec } = filter;
      for (const cell of usage.activity) {
        if (!matchHarness(cell.harness) || !matchVia(cell.via)) continue;
        if (firstSec === undefined) {
          if (cell.runs.length >= 3) {
            nonEmpty = true;
            break;
          }
        } else {
          for (let index = 0; index + 2 < cell.runs.length; index += 3) {
            const end = cell.runs[index + 1]!;
            if (end >= firstSec && end < lastEndSec!) {
              nonEmpty = true;
              break;
            }
          }
          if (nonEmpty) break;
        }
      }
    }
    if (!nonEmpty) return undefined;
  }

  const out: ScanUsage = {
    sessions,
    tokens,
    ...(tools.length ? { tools } : {}),
    ...(subagents.length ? { subagents } : {}),
    ...(wakes.length ? { wakes } : {}),
    ...(pullSpend.length ? { pullSpend } : {}),
  };

  const defineLazy = <K extends keyof ScanUsage>(key: K, compute: () => ScanUsage[K]) => {
    let loaded = false;
    let value: ScanUsage[K];
    Object.defineProperty(out, key, {
      enumerable: true,
      configurable: true,
      get() {
        if (!loaded) {
          loaded = true;
          value = compute();
        }
        return value;
      },
    });
  };

  const lazyArray = <
    K extends "turns" | "hours" | "skills" | "limits" | "pulls" | "threads",
    T extends { day: Day; harness: string; via?: string },
  >(
    key: K,
    raw: readonly T[] | undefined,
    cmp: (a: T, b: T) => number,
    valid?: (cell: T) => boolean,
  ) => {
    if (!raw?.length) return () => [] as T[];
    let cached: T[] | undefined;
    const get = () => {
      if (cached !== undefined) return cached;
      const fast = filterSorted(raw, cmp, valid);
      if (fast !== null) {
        cached = fast;
      } else {
        const fallback = sumUsage([{ sessions: [], tokens: [], [key]: raw }], fallbackKeep);
        cached = (fallback?.[key] as T[] | undefined) ?? [];
      }
      return cached;
    };
    defineLazy(key, () => {
      const list = get();
      return (list.length ? list : undefined) as ScanUsage[K];
    });
    return get;
  };

  lazyArray("turns", usage.turns, cmpTurn);
  lazyArray("hours", usage.hours, cmpHour, isValidHour);
  lazyArray("skills", usage.skills, cmpSkill);
  lazyArray("limits", usage.limits, cmpLimit, isValidLimit);
  lazyArray("pulls", usage.pulls, cmpPull);
  const getThreads = lazyArray("threads", usage.threads, cmpThread);

  let cachedActivity: UsageActivityCell[] | undefined;
  const getActivity = (): UsageActivityCell[] => {
    if (cachedActivity !== undefined) return cachedActivity;
    if (!usage.activity?.length) {
      cachedActivity = [];
      return cachedActivity;
    }
    const fast = filterActivity(usage.activity);
    if (fast !== null) {
      cachedActivity = fast;
    } else {
      const fallback = sumUsage(
        [{ sessions: [], tokens: [], activity: usage.activity }],
        fallbackKeep,
      );
      cachedActivity = fallback?.activity ?? [];
    }
    return cachedActivity;
  };
  if (usage.activity?.length) {
    defineLazy("activity", () => {
      const list = getActivity();
      return list.length ? list : undefined;
    });
  }

  if (usage.titles?.length && (usage.threads?.length || usage.activity?.length)) {
    defineLazy("titles", () => {
      const threads = getThreads();
      const activity = getActivity();
      if (!threads.length && !activity.length) return undefined;
      const counted = threadIds(activity, threadIds(threads));
      const kept: UsageTitle[] = [];
      let prev: UsageTitle | undefined;
      let ordered = true;
      for (const title of usage.titles!) {
        if (!matchHarness(title.harness) || !counted.get(title.harness)?.has(title.id)) continue;
        if (prev !== undefined && cmpTitle(prev, title) >= 0) {
          ordered = false;
          break;
        }
        prev = title;
        kept.push(title);
      }
      if (ordered) return kept.length ? kept : undefined;
      const fallback = sumUsage(
        [
          {
            sessions: [],
            tokens: [],
            threads: usage.threads,
            activity: usage.activity,
            titles: usage.titles,
          },
        ],
        fallbackKeep,
      );
      return fallback?.titles;
    });
  }

  if (usage.activity?.length && (usage.agents?.length || usage.agentTree?.length)) {
    let cachedMeta: Pick<ScanUsage, "agents" | "agentTree"> | undefined;
    const getMeta = (): Pick<ScanUsage, "agents" | "agentTree"> => {
      if (cachedMeta !== undefined) return cachedMeta;
      const activity = getActivity();
      if (!activity.length) {
        cachedMeta = {};
        return cachedMeta;
      }
      const keptAgents: UsageAgent[] = [];
      let prevAgent: UsageAgent | undefined;
      let ordered = true;
      for (const agent of usage.agents ?? []) {
        if (!matchHarness(agent.harness)) continue;
        if (prevAgent !== undefined && cmpAgent(prevAgent, agent) >= 0) {
          ordered = false;
          break;
        }
        prevAgent = agent;
        keptAgents.push(agent);
      }
      const keptTree: UsageAgentNode[] = [];
      if (ordered) {
        let prevNode: UsageAgentNode | undefined;
        for (const node of usage.agentTree ?? []) {
          if (!matchHarness(node.harness)) continue;
          if (prevNode !== undefined && cmpAgent(prevNode, node) >= 0) {
            ordered = false;
            break;
          }
          prevNode = node;
          keptTree.push(node);
        }
      }
      if (ordered) {
        cachedMeta = retainUsageAgents(keptAgents, keptTree, activeAgents(activity));
      } else {
        const fallback = sumUsage(
          [
            {
              sessions: [],
              tokens: [],
              activity: usage.activity,
              agents: usage.agents,
              agentTree: usage.agentTree,
            },
          ],
          fallbackKeep,
        );
        cachedMeta = {
          ...(fallback?.agents ? { agents: fallback.agents } : {}),
          ...(fallback?.agentTree ? { agentTree: fallback.agentTree } : {}),
        };
      }
      return cachedMeta;
    };
    if (usage.agents?.length) defineLazy("agents", () => getMeta().agents);
    if (usage.agentTree?.length) defineLazy("agentTree", () => getMeta().agentTree);
  }

  return out;
};

/** One harness's sheet and what its rules see behind it. */
const buildSheet = (
  harness: string,
  scans: Scan[],
  scanByMachine: Map<string, Scan>,
  keep: (cell: { day: Day; via?: string }) => boolean,
  first: Day,
  last: Day,
  firstSec: number,
  lastEndSec: number,
  include: Set<string>,
  exclude: Set<string>,
  omitPullSpend: boolean,
  kept: KeptSessionsResult,
  { installs, itemsOn }: HarnessInstalls,
): { sheet: Sheet; rules: RuleSheet } => {
  const {
    sessions,
    perMachine,
    firstOn,
    firstDay,
    lastDay,
    usage,
    listingUsage,
    skillLoads,
    startsWith,
  } = kept;
  const lines = sheetLines(installs, usage, sessions, listingUsage);

  const coverage = scans.flatMap((scan) => scan.coverage.filter((c) => c.harness === harness));
  const settingsByMachine = new Map<string, Settings | undefined>();
  for (const row of coverage) {
    if (!settingsByMachine.has(row.machine)) settingsByMachine.set(row.machine, row.settings);
  }
  const usageCache = new Map<string, ScanUsage | undefined>();
  const active = coverage.filter((c) => c.installed || c.sessions > 0);
  const machines = new Set([
    ...active.map((c) => c.machine),
    ...itemsOn.keys(),
    ...perMachine.keys(),
  ]);

  const sheet: Sheet = { harness, sessions, lines };
  if (startsWith !== undefined) sheet.fixedTokens = { value: startsWith, basis: "measured" };
  const windows = coverage.flatMap((row) =>
    row.contextWindow === undefined ? [] : [row.contextWindow],
  );
  if (windows.length) sheet.contextWindow = Math.max(...windows);
  return {
    sheet,
    rules: {
      harness,
      sessions,
      days: firstDay && lastDay ? daysBetween(firstDay, lastDay) : 0,
      history: firstDay ? daysBetween(firstDay, last) : 0,
      machines: [...machines].sort(compare),
      sessionsOn: (machine) => perMachine.get(machine) ?? 0,
      historyOn: (machine) => {
        const first = firstOn.get(machine);
        return first ? daysBetween(first, last) : 0;
      },
      signals: worstSignals(active.length ? active : coverage),
      lines,
      installs: (item) => installs.get(item) ?? [],
      itemsOn: (machine) => itemsOn.get(machine) ?? [],
      loadsOn: (machine, item) => skillLoads.get(machine)?.get(item) ?? 0,
      usageOn: (machine) => {
        if (usageCache.has(machine)) return usageCache.get(machine);
        const raw = scanByMachine.get(machine)?.usage;
        if (!raw) {
          usageCache.set(machine, undefined);
          return undefined;
        }
        const fallbackKeep = (cell: { day: string; harness: string; via?: string }) =>
          cell.harness === harness && keep(cell);
        const fast = filterUsageLazy(
          raw,
          {
            harness,
            first,
            last,
            firstSec,
            lastEndSec,
            include,
            exclude,
            omitPullSpend,
            copyCells: false,
          },
          fallbackKeep,
        );
        const resolved =
          fast !== null
            ? fast
            : sumUsage([omitPullSpend ? withoutPullSpend(raw) : raw], fallbackKeep);
        usageCache.set(machine, resolved);
        return resolved;
      },
      settingsOn: (machine) => settingsByMachine.get(machine),
      rejectedSkills: scans.flatMap(({ machine, rejectedSkills }) =>
        (rejectedSkills ?? [])
          .filter((skill) => skill.harness === harness)
          .map(({ item, path }) => ({ machine, item, path })),
      ),
    },
  };
};

/**
 * A Report from one Scan per machine: one sheet per harness, aggregated over machines by item id,
 * and what the rules find in them. Throws when two Scans name the same machine.
 */
export const buildReport = ({
  scans,
  config,
  now,
  tool,
  mode,
  machines = [],
}: BuildReportInput): Report => {
  const names = [...scans.map((scan) => scan.machine), ...machines.map((machine) => machine.name)];
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice !== undefined) {
    throw new Error(
      `Two Scans name the machine ${JSON.stringify(twice)}; merge them with mergeScans first`,
    );
  }

  // The window is the last `config.window` days up to the Scans' last day, as a Scan's own is.
  const today = now.toISOString().slice(0, 10);
  const firsts = scans.map((scan) => scan.window[0]).sort(compare);
  const lasts = scans.map((scan) => scan.window[1]).sort(compare);
  const last = lasts.at(-1) ?? today;
  const since = new Date(Date.parse(`${last}T00:00:00Z`) - (config.window - 1) * DAY_MS)
    .toISOString()
    .slice(0, 10);
  const first = firsts[0] !== undefined && firsts[0] > since ? firsts[0] : since;
  const firstSec = Date.parse(`${first}T00:00:00Z`) / 1000;
  const lastEndSec = Date.parse(`${last}T00:00:00Z`) / 1000 + 86_400;
  const inWindow = (day: Day) => day >= first && day <= last;
  const include = new Set(config.via.include);
  const exclude = new Set(config.via.exclude);
  // Hour, tool and limit cells name no entrypoint: only the window filters them.
  const filterEntrypoints = include.size > 0 || exclude.size > 0;
  const keep = !filterEntrypoints
    ? (cell: { day: Day; via?: string }) => inWindow(cell.day)
    : ({ day, via }: { day: Day; via?: string }) =>
        inWindow(day) &&
        (via === undefined || ((include.size === 0 || include.has(via)) && !exclude.has(via)));
  const scanByMachine = new Map(scans.map((scan) => [scan.machine, scan]));
  const narrowedSpendHarnesses = new Set<string>();
  for (const scan of scans) {
    if (scan.window[0] < first) {
      for (const cell of scan.usage?.pullSpend ?? []) narrowedSpendHarnesses.add(cell.harness);
    }
  }

  // A harness gets a sheet when some machine has it installed, or has its items or sessions.
  const harnesses = new Set<string>();
  for (const scan of scans) {
    for (const coverage of scan.coverage) {
      if (coverage.installed || coverage.sessions > 0) harnesses.add(coverage.harness);
    }
    for (const item of scan.items) for (const harness of item.harnesses) harnesses.add(harness);
    for (const cell of scan.sessions) harnesses.add(cell.harness);
  }
  const wanted = config.harnesses ? new Set(config.harnesses) : undefined;
  // A store no harness owns, such as the host's, has a row only to say it could not be read, and
  // grades no signal: a harness's own store reads usage, so its row grades `usage`. The store's
  // usage is about harnesses it names itself: a selected one that reads no usage of its own on that
  // machine could have had some from it. A harness the store supplies carries the store in its own
  // row's `unread`.
  const unownedSupplies = (scan: Scan, row: Coverage) =>
    !row.installed &&
    row.sessions === 0 &&
    !!row.unread?.length &&
    Object.values(row.signals).every((grade) => grade === "none") &&
    !!wanted &&
    [...wanted].some((harness) =>
      scan.coverage.every((each) => each.harness !== harness || each.signals.usage === "none"),
    );
  const selectedHarnesses = [...harnesses]
    .filter((harness) => !wanted || wanted.has(harness))
    .sort(compare);
  // Only these indexes use machine order. Usage metadata ties depend on the caller's scan order.
  const sortedScans = scans.slice().sort((a, b) => compare(a.machine, b.machine));
  const allInstalls = collectAllInstalls(selectedHarnesses, sortedScans);
  const { byHarness, unfilteredUsers } = collectKeptSessions(
    selectedHarnesses,
    sortedScans,
    keep,
    last,
    allInstalls,
  );
  const built = selectedHarnesses.map((harness) =>
    buildSheet(
      harness,
      scans,
      scanByMachine,
      keep,
      first,
      last,
      firstSec,
      lastEndSec,
      include,
      exclude,
      filterEntrypoints || narrowedSpendHarnesses.has(harness),
      byHarness.get(harness)!,
      allInstalls.get(harness)!,
    ),
  );

  const reportMode = mode ?? (names.length > 1 ? "fleet" : "local");
  // Every machine the report names has a Scan: one listed without, reachable or not, is unknown.
  const wholeFleet = reportMode === "fleet" && machines.length === 0;
  const { findings, skipped } = runRules({
    mode: reportMode,
    sheets: built.map(({ rules }) => rules),
    config,
    unfiltered: unfilteredOf(scans, wholeFleet, inWindow, unfilteredUsers),
  });

  // Usage history is not cut by the window, only by `usageWindow` when one is set; the rules
  // read it through `usageOn`, inside the window.
  const usageSince =
    config.usageWindow === undefined
      ? undefined
      : new Date(Date.parse(`${last}T00:00:00Z`) - (config.usageWindow - 1) * DAY_MS)
          .toISOString()
          .slice(0, 10);
  const usagePredicate =
    !wanted && usageSince === undefined && !filterEntrypoints
      ? undefined
      : (cell: { day: string; harness: string; via?: string }) =>
          (!wanted || wanted.has(cell.harness)) &&
          (usageSince === undefined || (cell.day >= usageSince && cell.day <= last)) &&
          (cell.via === undefined ||
            ((include.size === 0 || include.has(cell.via)) && !exclude.has(cell.via)));
  let usage: ScanUsage | undefined;
  const onlyUsage = scans.length === 1 ? scans[0]?.usage : undefined;
  if (onlyUsage) {
    const fast = filterSingleUsage(onlyUsage, {
      wanted,
      first: usageSince,
      last: usageSince === undefined ? undefined : last,
      firstSec: usageSince === undefined ? undefined : Date.parse(`${usageSince}T00:00:00Z`) / 1000,
      lastEndSec: usageSince === undefined ? undefined : lastEndSec,
      include,
      exclude,
      omitPullSpend: false,
      omitRuleParts: true,
      maxThreads: REPORT_THREADS,
      copyCells: true,
    });
    if (fast !== null) {
      usage = fast;
    } else {
      const summed = sumUsage([onlyUsage], usagePredicate);
      usage = summed ? heaviestThreads(withoutRuleParts(summed)) : undefined;
    }
  } else {
    const summed = sumUsage(
      scans.map((scan) => scan.usage),
      usagePredicate,
    );
    usage = summed ? heaviestThreads(withoutRuleParts(summed)) : undefined;
  }

  return {
    schema: 1,
    tool,
    generatedAt: now.toISOString(),
    mode: reportMode,
    machines: [
      ...scans.map((scan) => ({ name: scan.machine, reachable: true, scannedAt: scan.scannedAt })),
      ...machines,
    ],
    window: scans.length ? [first, last] : [today, today],
    config,
    coverage: scans
      .flatMap((scan) =>
        scan.coverage
          .filter(
            (row) =>
              !wanted ||
              wanted.has(row.harness) ||
              row.unread?.includes("paseo-agents") ||
              unownedSupplies(scan, row),
          )
          .map((row) => keptCoverage(row, scan, keep)),
      )
      .sort((a, b) => compare(a.machine, b.machine) || compare(a.harness, b.harness)),
    sheet: built.map(({ sheet }) => sheet),
    findings,
    skipped,
    ...(usage ? { usage } : {}),
  };
};
