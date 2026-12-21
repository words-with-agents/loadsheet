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
  Sheet,
  Signal,
} from "@loadsheet/schema";
import { parseId, SIGNALS } from "@loadsheet/schema";
import { NO_SIGNALS, runRules } from "./engine.ts";
import { estimateTokens, type Install, type RuleSheet, type Unfiltered } from "./rules/rule.ts";
import { heaviestThreads, sumUsage, withoutPullSpend, withoutRuleParts } from "./usage.ts";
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
  machines: Set<string>;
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

/** Each item the harness has installed, by id and by machine, sorted. */
const harnessInstalls = (harness: string, scans: Scan[]) => {
  const installs = new Map<Id, Install[]>();
  const itemsOn = new Map<string, Item[]>();
  for (const scan of scans) {
    let onMachine = itemsOn.get(scan.machine);
    for (const item of scan.items) {
      if (!item.harnesses.includes(harness)) continue;
      let list = installs.get(item.id);
      if (!list) {
        list = [];
        installs.set(item.id, list);
      }
      list.push({ machine: scan.machine, item });
      if (!onMachine) {
        onMachine = [];
        itemsOn.set(scan.machine, onMachine);
      }
      onMachine.push(item);
    }
  }
  for (const list of installs.values()) {
    list.sort((a, b) => compare(a.machine, b.machine) || compare(a.item.path, b.item.path));
  }
  for (const list of itemsOn.values()) list.sort((a, b) => compare(a.path, b.path));
  return { installs, itemsOn };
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
    skillLoads: Map<string, Map<Id, number>>;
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
      skillLoads: new Map(),
    });
  }
  const unfilteredUsers = new Map<Id, Set<string>>();
  for (const scan of scans) {
    const machine = scan.machine;
    for (const state of states.values()) {
      let localUsage = state.listingUsage.get(machine);
      if (!localUsage) {
        localUsage = new Map();
        state.listingUsage.set(machine, localUsage);
      }
      state.localUsage = localUsage;
      let loads = state.skillLoads.get(machine);
      if (!loads) {
        loads = new Map();
        state.skillLoads.set(machine, loads);
      }
      state.loads = loads;
    }
    for (const cell of scan.sessions) {
      const state = states.get(cell.harness);
      if (!state || !keep(cell)) continue;
      if (cell.sessions > 0) {
        const first = state.firstOn.get(machine);
        if (!first || cell.day < first) state.firstOn.set(machine, cell.day);
        if (!state.firstDay || cell.day < state.firstDay) state.firstDay = cell.day;
        if (!state.lastDay || cell.day > state.lastDay) state.lastDay = cell.day;
      }
      state.sessions += cell.sessions;
      state.perMachine.set(machine, (state.perMachine.get(machine) ?? 0) + cell.sessions);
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
      const localUsage = state.localUsage!;
      let local = localUsage.get(cell.item);
      if (!local) {
        local = { sessions: 0, chars: 0 };
        localUsage.set(cell.item, local);
      }
      local.sessions += cell.sessions;
      local.chars += cell.chars;
      let known = state.usage.get(cell.item);
      if (!known) {
        known = {
          sessions: 0,
          bare: 0,
          chars: 0,
          byModel: 0,
          byUser: 0,
          machines: new Set<string>(),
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
      known.machines.add(machine);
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
    const machines = new Set([...copies.map(({ machine }) => machine), ...(used?.machines ?? [])]);
    // An item installed nowhere, or whose install measured no listing (an MCP server's size is not
    // on disk), is measured by what its sessions held.
    const chars = install ? { ...install.chars } : { listed: 0, body: 0 };
    if (first?.ref.kind === "skill" && !listed) chars.listed = 0;
    if (chars.listed === 0 && used?.sessions && (!install || install.modelInvocable))
      chars.listed = Math.round(used.chars / used.sessions);
    const line: Line = {
      item: id,
      ref: install ? { ...install.ref } : parseId(id),
      machines: [...machines].sort(compare),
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
      const loaded = copies.filter(({ item }) => item.ref.kind !== "skill" || item.modelInvocable);
      line.listings = loaded.map(({ machine, item }) => {
        const local = listingUsage.get(machine)?.get(id);
        const listed =
          item.chars.listed || (local?.sessions ? Math.round(local.chars / local.sessions) : 0);
        return {
          machine,
          scope: item.scope,
          path: item.path,
          listed,
          ...(item.pack === undefined ? {} : { pack: item.pack }),
        };
      });
    }
    lines.push(line);
  }
  return lines.sort(byTokens);
};

/** One harness's sheet and what its rules see behind it. */
const buildSheet = (
  harness: string,
  scans: Scan[],
  keep: (cell: { day: Day; via?: string }) => boolean,
  last: Day,
  omitPullSpend: boolean,
  kept: KeptSessionsResult,
): { sheet: Sheet; rules: RuleSheet } => {
  const { installs, itemsOn } = harnessInstalls(harness, scans);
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
      usageOn: (machine) =>
        sumUsage(
          scans
            .filter((scan) => scan.machine === machine)
            .map(({ usage }) => (usage && omitPullSpend ? withoutPullSpend(usage) : usage)),
          (cell) => cell.harness === harness && keep(cell),
        ),
      settingsOn: (machine) => coverage.find((row) => row.machine === machine)?.settings,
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
  const inWindow = (day: Day) => day >= first && day <= last;
  const include = new Set(config.via.include);
  const exclude = new Set(config.via.exclude);
  // Hour, tool and limit cells name no entrypoint: only the window filters them.
  const keep = ({ day, via }: { day: Day; via?: string }) =>
    inWindow(day) &&
    (via === undefined || ((include.size === 0 || include.has(via)) && !exclude.has(via)));
  const filterEntrypoints = include.size > 0 || exclude.size > 0;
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
  const { byHarness, unfilteredUsers } = collectKeptSessions(selectedHarnesses, scans, keep, last);
  const built = selectedHarnesses.map((harness) =>
    buildSheet(
      harness,
      scans,
      keep,
      last,
      filterEntrypoints || narrowedSpendHarnesses.has(harness),
      byHarness.get(harness)!,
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
  const usage = sumUsage(
    scans.map((scan) => scan.usage),
    (cell) =>
      (!wanted || wanted.has(cell.harness)) &&
      (usageSince === undefined || (cell.day >= usageSince && cell.day <= last)) &&
      (cell.via === undefined ||
        ((include.size === 0 || include.has(cell.via)) && !exclude.has(cell.via))),
  );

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
    ...(usage ? { usage: heaviestThreads(withoutRuleParts(usage)) } : {}),
  };
};
