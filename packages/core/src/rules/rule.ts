import type {
  Cell,
  Finding,
  Grade,
  Id,
  Item,
  Line,
  ResolvedConfig,
  RuleId,
  RuleOptions,
  Settings,
  Signal,
  Usage,
} from "@loadsheet/schema";
import { estimateTokens } from "../common.ts";
import { installsOf } from "../fixes.ts";

export { estimateTokens };

/** One machine's install of an item: the Item a Scan of that machine holds. */
export interface Install {
  /** The machine's name. */
  machine: string;
  /** The installed Item. */
  item: Item;
}

/** One harness's sheet as a rule sees it: its lines and what is behind them. */
export interface RuleSheet {
  /** The harness id. */
  harness: string;
  /** Its sessions in the window, over all machines. */
  sessions: number;
  /** Days of history: from the first day with a session left after every filter to the last, inclusive; 0 without sessions. */
  days: number;
  /** Days from the first day with a session left after every filter to the window's last day, inclusive; 0 without sessions. */
  history: number;
  /** The machines it is on: those with its coverage, an Item it loads or one of its sessions; empty in pack mode. */
  machines: string[];
  /** Its sessions on a machine, after every filter. */
  sessionsOn: (machine: string) => number;
  /** Days from this machine's first kept session to the window's last day. */
  historyOn: (machine: string) => number;
  /** How well each signal is provided: the worst grade among the machines read. */
  signals: Record<Signal, Grade>;
  /** The sheet's lines, without ignored items. */
  lines: Line[];
  /**
   * Every install of an item this harness loads, by machine then path; in pack mode, the pack's
   * Items of that id, on a machine named "".
   */
  installs: (item: Id) => Install[];
  /** Every Item this harness loads on a machine, by path; empty in pack mode. */
  itemsOn: (machine: string) => Item[];
  /** Loads of a skill on a machine, after the window and entrypoint filters. */
  loadsOn: (machine: string, item: Id) => number;
  /** Its usage counters on a machine, after every filter; undefined when that machine reports none. */
  usageOn: (machine: string) => Usage | undefined;
  /** What its settings set on a machine; undefined when that machine reads none. */
  settingsOn: (machine: string) => Settings | undefined;
  rejectedSkills?: { machine: string; item: Id; path: string }[];
}

/**
 * What the Scans hold before any harness, entrypoint or ignore filter: what the guards that keep a
 * Fix right for the machine it names read. Empty in pack mode.
 */
export interface Unfiltered {
  /** Whether the Report is in fleet mode and read every machine it names. */
  wholeFleet: boolean;
  /** The machines that have a Scan. */
  machines: string[];
  /** The harnesses, on any machine and through any entrypoint, whose model or user invoked the item. */
  usedBy: (item: Id) => string[];
  /** Whether a harness on a machine can tell use: the machine covers it and grades modelUse and userUse above none. */
  tellsUse: (machine: string, harness: string) => boolean;
  /** Every Item on a machine, of every harness; with no machine, every Item of every machine. */
  items: (machine?: string) => Item[];
  /** A machine's usage counters in the window, of every harness and entrypoint. */
  cells: (machine: string) => Cell[];
  /**
   * A harness's sessions on a machine in the window, through every entrypoint; undefined when the
   * machine does not cover the harness or its coverage grades listing none, so it cannot tell.
   */
  sessions: (machine: string, harness: string) => number | undefined;
}

/** What a pack, read without Scans, holds. */
export const NOTHING_UNFILTERED: Unfiltered = {
  wholeFleet: false,
  machines: [],
  usedBy: () => [],
  tellsUse: () => false,
  items: () => [],
  cells: () => [],
  sessions: () => undefined,
};

/** What a rule sees: every sheet that can answer it, and its thresholds. */
export interface RuleContext<R extends RuleId = RuleId> {
  /** local, fleet or pack. */
  mode: "local" | "fleet" | "pack";
  /** The sheets whose harness provides the signals the rule needs and holds enough data. */
  sheets: RuleSheet[];
  /** This rule's thresholds. */
  options: RuleOptions[R];
  /** The whole config, for rules that need more than their own thresholds. */
  config: ResolvedConfig;
  /** The Scans before any filter. */
  unfiltered: Unfiltered;
}

/** A rule: the signals it cannot judge without, how much data it needs, and what it finds. One file per rule. */
export interface Rule<R extends RuleId = RuleId> {
  id: R;
  /** Signals the rule needs; a sheet is skipped as missing-signal when any of them is graded none. */
  needs: Signal[];
  /** Signals no machine of a sheet provides, for a rule that judges each machine on its own; a sheet with any is skipped as missing-signal. */
  blind?: (sheet: RuleSheet, unfiltered: Unfiltered) => Signal[];
  /** Whether a sheet holds enough history to judge; a sheet that does not is skipped as not-enough-data. */
  enough?: (sheet: RuleSheet, options: RuleOptions[R], config: ResolvedConfig) => boolean;
  /** Runs once per Report over the sheets that can answer it, and gives one Finding per item. */
  run: (context: RuleContext<R>) => Finding[];
}

/** Declares a rule; it only checks the shape. */
export const defineRule = <R extends RuleId>(rule: Rule<R>): Rule<R> => rule;

/** Tokens estimated from characters, at four characters a token. */
/** A line of one sheet that a rule judged. */
export interface Hit {
  sheet: RuleSheet;
  line: Line;
}

/** The hits a rule judged, grouped by item id across sheets, in first-seen order. */
export const groupByItem = <H extends Hit>(
  sheets: RuleSheet[],
  judge: (sheet: RuleSheet, line: Line) => H | undefined,
) => {
  const hits = new Map<Id, H[]>();
  for (const sheet of sheets) {
    for (const line of sheet.lines) {
      const hit = judge(sheet, line);
      if (!hit) continue;
      let group = hits.get(line.item);
      if (!group) {
        group = [];
        hits.set(line.item, group);
      }
      group.push(hit);
    }
  }
  return hits;
};

/** The lines that match, grouped by item id across sheets, in first-seen order. */
export const hitsByItem = (sheets: RuleSheet[], match: (line: Line, sheet: RuleSheet) => boolean) =>
  groupByItem(sheets, (sheet, line) => (match(line, sheet) ? { sheet, line } : undefined));

/** Every machine and harness a group of hits holds for. */
export const whereOf = (hits: Hit[]) =>
  hits.flatMap(({ sheet, line }) =>
    line.machines.map((machine) => ({ machine, harness: sheet.harness })),
  );

/** A line and the installs of it a rule judged; none for a line installed nowhere loadsheet reads. */
export interface InstallHit extends Hit {
  installs: Install[];
}

/** A line over a listing limit, retaining all installs on its machines to avoid re-walking them. */
export interface ListedHit extends InstallHit {
  all: Install[];
  listed: number;
}

/** Installs are ordered by machine. Only repeated machines need grouping. */
export const distinctMachines = (all: readonly Install[]) => {
  for (let i = 1; i < all.length; i++) {
    if (all[i]!.machine <= all[i - 1]!.machine) return false;
  }
  return true;
};

const CLAUDE_COMMAND_PATH = /^(.*\/)?commands\/(.+)\.md$/u;
const LINE_BREAK = /[\r\n\u2028\u2029]/u;

/** The skill copy on each machine where its usage can be attributed to one install. */
export const effectiveSkillInstalls = (
  sheet: RuleSheet,
  line: Line,
  all: readonly Install[] = installsOf(sheet, line),
): Install[] => {
  if (distinctMachines(all)) return all.slice();
  const machines = new Map<string, Install | Install[]>();
  for (const install of all) {
    const existing = machines.get(install.machine);
    if (!existing) machines.set(install.machine, install);
    else if (Array.isArray(existing)) existing.push(install);
    else machines.set(install.machine, [existing, install]);
  }
  const effective: Install[] = [];
  const isClaude = sheet.harness === "claude-code";
  for (const entry of machines.values()) {
    if (!Array.isArray(entry)) {
      effective.push(entry);
      continue;
    }
    if (!isClaude) continue;
    const paths = new Set<string>();
    for (const { item } of entry) paths.add(item.path);
    let survivor: Install | undefined;
    let count = 0;
    for (const install of entry) {
      const command =
        install.item.path.endsWith(".md") && !LINE_BREAK.test(install.item.path)
          ? CLAUDE_COMMAND_PATH.exec(install.item.path)
          : null;
      if (command) {
        const skill = `${command[1] ?? ""}skills/${command[2]!.replaceAll("/", ":")}`;
        if (paths.has(skill) || paths.has(`${skill}/SKILL.md`)) continue;
      }
      survivor = install;
      if (++count > 1) break;
    }
    if (count === 1) effective.push(survivor!);
  }
  return effective;
};

/** Group the installs over the limit, using the line's own size when it has no install. */
export const overListedLimit = (
  sheets: RuleSheet[],
  kind: "instructions" | "skill",
  maxChars: number,
) =>
  groupByItem<ListedHit>(sheets, (sheet, line) => {
    if (line.ref.kind !== kind) return;
    const all = installsOf(sheet, line);
    if (!all.length) {
      return line.chars.listed > maxChars
        ? { sheet, line, all, installs: all, listed: line.chars.listed }
        : undefined;
    }
    const installs: Install[] = [];
    let listed = 0;
    for (const install of all) {
      const chars = install.item.chars.listed;
      if (chars > maxChars) {
        installs.push(install);
        if (chars > listed) listed = chars;
      }
    }
    return listed > maxChars ? { sheet, line, all, installs, listed } : undefined;
  });

/**
 * Names where a finding holds, outside pack mode. A line's sessions are over all its machines, so
 * they are the finding's only when it holds on every one of them.
 */
export const placeByInstalls = (
  mode: RuleContext["mode"],
  finding: Finding,
  group: InstallHit[],
) => {
  if (mode === "pack") return;
  const where: Finding["where"] = [];
  let totalMachines = 0;
  let totalSessions = 0;
  for (const { line, sheet, installs } of group) {
    totalMachines += line.machines.length;
    totalSessions += line.exposure.sessions;
    if (installs.length === 0) {
      for (const machine of line.machines) where.push({ machine, harness: sheet.harness });
    } else if (installs.length === 1) {
      where.push({ machine: installs[0]!.machine, harness: sheet.harness });
    } else {
      const seen = new Set<string>();
      for (const { machine } of installs) {
        if (seen.has(machine)) continue;
        seen.add(machine);
        where.push({ machine, harness: sheet.harness });
      }
    }
  }
  finding.where = where;
  if (where.length === totalMachines) finding.evidence.sessions = totalSessions;
};

/** A sum over hits. */
export const sum = (hits: Hit[], value: (hit: Hit) => number) =>
  hits.reduce((total, hit) => total + value(hit), 0);

/** Findings by id, the tie-break of every rule's order. */
export const byId = (a: Finding, b: Finding) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Findings by one number of their evidence, most first, then by id. */
export const byEvidence =
  (key: string) =>
  (a: Finding, b: Finding): number =>
    b.evidence[key]! - a.evidence[key]! || byId(a, b);

const waste = (finding: Finding) =>
  (finding.savesTokens?.value ?? 1) * (finding.evidence.sessions ?? 0);

/** Findings by tokens spent in vain over the window, most first, then by id. */
export const byWaste = (a: Finding, b: Finding) => waste(b) - waste(a) || byId(a, b);

/** The largest line tokens over hits, as an estimate of what one session pays. */
export const tokensOf = (hits: Hit[]) => ({
  value: Math.max(0, ...hits.map(({ line }) => line.tokens.value)),
  basis: "estimated" as const,
});
