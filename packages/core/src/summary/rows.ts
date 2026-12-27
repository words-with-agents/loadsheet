import type { Finding, Fix, Line, Report, Sheet } from "@loadsheet/schema";
import { plural, num } from "../common.ts";
import { managedSource, skillFile } from "../fixes.ts";
import { estimateTokens } from "../rules/rule.ts";
import { visible } from "../text.ts";
import { k, monthly } from "./units.ts";
import {
  concerns,
  fixesFor,
  indexSheet,
  REMOVES,
  fixRemovesTarget,
  addMachineEdit,
  removesTarget,
  type MachineEditIndex,
  linesOf,
  survivingDescriptions,
  tally,
  unionSavings,
  type DescriptionSavingsOptions,
} from "./savings.ts";

export interface Row {
  text: string;
  saves: number;
  month: number;
  /** Where the change goes, for the breakdown. */
  places: string[];
}

export interface AskRow {
  text: string;
  saves: number;
  month: number;
  how?: string;
}

/** What a row is about; `brief` leaves out the window, for a row that names its source too. */
const NOUN: Record<string, (n: number, report: Report, brief?: boolean) => string> = {
  "dead-skill": (n, report, brief) =>
    `${plural(n, "skill")} never used${brief ? "" : ` in ${report.config.window} days`}`,
  "dead-pack": (n, report, brief) =>
    `${plural(n, "skill")} never used${brief ? "" : ` in ${report.config.window} days`}`,
  "expensive-description": (n, report) =>
    `${plural(n, "skill description")} over ${report.config.rules["expensive-description"].maxChars} chars`,
  "manual-only": (n) => `${plural(n, "skill")} only you invoke`,
  "idle-mcp": (n) => `${plural(n, "MCP server")} never called`,
  "heavy-instructions": (n, report) =>
    `${plural(n, "instruction file")} over ${num(report.config.rules["heavy-instructions"].maxChars)} chars`,
  "missing-reference": (n) => `${plural(n, "file")} naming files that are not there`,
  "heavy-memory": (n, report) =>
    `${plural(n, "memory index", "memory indexes")} over ${report.config.rules["heavy-memory"].maxLines} lines or ${report.config.rules["heavy-memory"].maxChars.toLocaleString("en-US")} characters`,
  "stale-memory": (n) => `${plural(n, "memory folder")} with stale memories`,
  "heavy-skill": (n, report) =>
    `${plural(n, "skill")} with a body over ${num(report.config.rules["heavy-skill"].maxChars)} chars`,
  "oversized-subagent": (n, report) =>
    `${plural(n, "subagent type")} over ${num(report.config.rules["oversized-subagent"].maxContext)} tokens a request`,
  "pull-waiting": () => "threads pull-request updates keep waking",
  duplicate: (n) => plural(n, "duplicate copy", "duplicate copies"),
  "harness-mismatch": (n) => `${plural(n, "item")} for a harness you do not use`,
  "invisible-skill": (n) => `${plural(n, "skill")} listed without a description`,
  "cache-ttl": () => "the prompt cache 1 hour",
  "cache-off": () => "prompt caching",
  "short-history": () => "transcripts a year",
};

const VERB: Record<string, string> = {
  "dead-skill": "hide",
  "dead-pack": "hide",
  "expensive-description": "shorten",
  "manual-only": "hide",
  "idle-mcp": "turn off",
  "heavy-instructions": "trim",
  "heavy-memory": "shorten",
  "stale-memory": "archive",
  "heavy-skill": "trim",
  "oversized-subagent": "downsize",
  "pull-waiting": "quiet",
  duplicate: "remove",
  "harness-mismatch": "remove",
  "invisible-skill": "make room for",
  "cache-ttl": "keep",
  "cache-off": "turn on",
  "short-history": "keep",
};

/** What a person calls each fix action. */
const ACTION: Record<Fix["action"], string> = {
  remove: "remove",
  "hide-from-model": "hide",
  shorten: "shorten",
  dedupe: "remove",
  set: "change",
};

/** A fix's file and change with the item's name replaced by `<name>`. */
const placeOf = (fix: Fix, mask: (text: string) => string) => {
  const managed = fix.action === "shorten" ? managedSource(fix) : undefined;
  if (managed)
    return visible(
      `${managed.source}${managed.upstream ? " (or ask its author)" : ""}: ${managed.reason}`,
    );
  const detail = fix.run
    ? `$ ${fix.run}`
    : fix.set
      ? `${fix.set.key} = ${JSON.stringify(fix.set.value)}`
      : "";
  return visible(mask(`${fix.path}${detail ? `  ${detail}` : ""}`));
};

const isUnsafeMaskName = (name: string) =>
  "<name>".includes(name) || name.includes("<") || name.includes(">");

// A single left-to-right pass works unless a later replacement can match the placeholder
// or starts before and overlaps a higher-priority name (e.g. "ab" and "bcd" in "abcd").
const maskNames = (finding: Finding, sheet: Sheet) => {
  const lines = linesOf(finding, sheet);
  if (lines.length === 1) {
    const name = lines[0]!.ref.name;
    if (!name) return (text: string) => text;
    const colon = name.lastIndexOf(":");
    if (colon === -1) {
      return isUnsafeMaskName(name)
        ? (text: string) => text.replaceAll(name, "<name>").replaceAll(name, "<name>")
        : (text: string) => text.replaceAll(name, "<name>");
    }
    const shortName = name.slice(colon + 1);
    if (!shortName) return (text: string) => text.replaceAll(name, "<name>");
    return (text: string) => text.replaceAll(name, "<name>").replaceAll(shortName, "<name>");
  }
  const names = lines
    .flatMap((line) => [line.ref.name, line.ref.name.split(":").pop()!])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (names.some(isUnsafeMaskName)) {
    return (text: string) => {
      for (const name of names) text = text.replaceAll(name, "<name>");
      return text;
    };
  }
  const unique = [...new Set(names)];
  const sequential = (text: string) => {
    for (const name of unique) text = text.replaceAll(name, "<name>");
    return text;
  };
  if (unique.length <= 2) return sequential;
  const rank = new Map(unique.map((name, i) => [name, i]));
  const pattern = unique.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
  const matcher = new RegExp(pattern, "g");
  return (text: string) => {
    let end = 0;
    let prevRank = 0;
    let masked = "";
    matcher.lastIndex = 0;
    for (let match = matcher.exec(text); match; match = matcher.exec(text)) {
      const priority = rank.get(match[0])!;
      if (match.index < end) {
        // A shorter alias such as "skill" in "pack:skill" was already replaced.
        if (priority < prevRank) return sequential(text);
      } else {
        masked += text.slice(end, match.index) + "<name>";
        end = matcher.lastIndex;
        prevRank = priority;
      }
      // Check for a higher-priority name starting inside this match.
      matcher.lastIndex = match.index + 1;
    }
    return masked + text.slice(end);
  };
};

export const exactSavings = (
  findings: Finding[],
  sheet: Sheet,
  options?: DescriptionSavingsOptions,
) => {
  const descriptions: Finding[] = [];
  const other: Finding[] = [];
  for (const finding of findings) {
    if (finding.rule === "expensive-description") descriptions.push(finding);
    else other.push(finding);
  }
  if (!descriptions.length) {
    return unionSavings(other, sheet, { exactRemovals: true }).tokensPerChat;
  }
  const edits: Fix[] = [];
  const everyInstall = options?.everyInstall;
  for (const finding of findings) {
    const fixes = fixesFor(finding, sheet.harness);
    if (!fixes.length) continue;
    if (!everyInstall) {
      for (const fix of fixes) edits.push(fix);
      continue;
    }
    const whereMachines = new Set<string>();
    for (const where of finding.where) {
      if (where.harness === sheet.harness) whereMachines.add(where.machine);
    }
    for (const fix of fixes) {
      if (fix.machine !== undefined && whereMachines.has(fix.machine)) edits.push(fix);
    }
  }
  return unionSavings(
    [...other, ...survivingDescriptions(descriptions, edits, sheet, options)],
    sheet,
    { exactRemovals: true },
  ).tokensPerChat;
};

type Listing = NonNullable<Line["listings"]>[number];

export interface ScopedMachine {
  name: string;
  sessions: number;
  packs?: Map<string, { line: Line; listing?: Listing }[]>;
}

export const scopedSheets = (report: Report, sheet: Sheet): ScopedMachine[] => {
  const machines = report.machines.filter((machine) => machine.reachable);
  const coverageSessions = new Map<string, number>();
  for (const row of report.coverage) {
    if (row.harness === sheet.harness && !coverageSessions.has(row.machine))
      coverageSessions.set(row.machine, row.sessions);
  }
  const active: ScopedMachine[] = [];
  for (const { name } of machines) {
    const sessions = coverageSessions.get(name) ?? (machines.length === 1 ? sheet.sessions : 0);
    if (sessions) active.push({ name, sessions });
  }
  return active;
};

// A touched slot belongs to this line only. Two copies on one machine are ambiguous,
// even if only one of them is a project install.
const listingVisitor = (machines: Map<string, number>) => {
  const seen = new Int32Array(machines.size);
  const slots: (Listing | undefined)[] = [];
  const touched: number[] = [];
  let generation = 0;
  return (line: Line, visit: (m: number, line: Line, listing?: Listing) => void) => {
    if (!line.listings) {
      if (line.machines.length === 1 && line.scope !== "project") {
        const m = machines.get(line.machines[0]!);
        if (m !== undefined) visit(m, line);
      }
      return;
    }
    generation++;
    touched.length = 0;
    for (const listing of line.listings) {
      const m = machines.get(listing.machine);
      if (m === undefined) continue;
      if (seen[m] === generation) slots[m] = undefined;
      else {
        seen[m] = generation;
        slots[m] = listing;
        touched.push(m);
      }
    }
    for (const m of touched) {
      const listing = slots[m];
      if (listing && listing.scope !== "project") visit(m, line, listing);
    }
  };
};

const fastSetupMonthRemoves = (
  report: Report,
  sheet: Sheet,
  findings: Finding[],
  active: ScopedMachine[],
): number | undefined => {
  const nMachines = active.length;
  for (let m = 1; m < nMachines; m++) {
    if (active[m]!.name <= active[m - 1]!.name) return undefined;
  }
  const seenItems = new Set<string>();
  for (const finding of findings) {
    if (!REMOVES.has(finding.rule) || finding.item === undefined || seenItems.has(finding.item))
      return undefined;
    seenItems.add(finding.item);
  }
  const index = indexSheet(sheet);
  const { harness } = sheet;
  const totals = new Float64Array(nMachines);
  let machines: Map<string, number> | undefined;
  let whereMark: Int32Array | undefined;
  let gen = 0;

  for (const finding of findings) {
    const lines = index.byItem.get(finding.item!);
    if (!lines || lines.length === 0) continue;
    if (lines.length !== 1) return undefined;
    const fixes = fixesFor(finding, harness);
    if (fixes.length === 0) continue;
    const line = lines[0]!;
    const { listings } = line;
    if (!listings || listings.length !== nMachines || fixes.length !== nMachines) return undefined;
    for (let m = 0; m < nMachines; m++) {
      const name = active[m]!.name;
      if (listings[m]!.machine !== name || fixes[m]!.machine !== name) return undefined;
    }
    const { where } = finding;
    let allWhere = where.length === nMachines;
    if (allWhere) {
      for (let m = 0; m < nMachines; m++) {
        const loc = where[m]!;
        if (loc.harness !== harness || loc.machine !== active[m]!.name) {
          allWhere = false;
          break;
        }
      }
    }
    if (!allWhere) {
      gen++;
      machines ??= new Map(active.map(({ name }, i) => [name, i]));
      whereMark ??= new Int32Array(nMachines);
      for (const loc of where) {
        if (loc.harness !== harness) continue;
        const m = machines.get(loc.machine);
        if (m !== undefined) whereMark[m] = gen;
      }
    }
    const isSkill = line.ref.kind === "skill";
    for (let m = 0; m < nMachines; m++) {
      if (!allWhere && whereMark![m] !== gen) continue;
      const listing = listings[m]!;
      if (listing.scope === "project") continue;
      const target = isSkill ? skillFile(listing.path) : listing.path;
      if (fixRemovesTarget(fixes[m]!, target, line.item)) {
        totals[m] = totals[m]! + estimateTokens(listing.listed);
      }
    }
  }
  let tokens = 0;
  for (let m = 0; m < nMachines; m++) tokens += active[m]!.sessions * totals[m]!;
  return monthly(report, tokens);
};

const setupMonthWithScoped = (
  report: Report,
  sheet: Sheet,
  findings: Finding[],
  exact: boolean,
  active: ScopedMachine[],
) => {
  if (!findings.length || !active.length) return 0;
  if (exact) {
    const fast = fastSetupMonthRemoves(report, sheet, findings, active);
    if (fast !== undefined) return fast;
  }
  const maxChars = report.config.rules["expensive-description"].maxChars;
  const machines = new Map(active.map(({ name }, i) => [name, i]));
  const visit = listingVisitor(machines);
  const index = indexSheet(sheet);
  const indexPack = (m: number, line: Line, listing?: Listing) => {
    const pack = listing ? listing.pack : line.pack;
    if (pack === undefined) return;
    const packs = active[m]!.packs!;
    let entries = packs.get(pack);
    if (!entries) packs.set(pack, (entries = []));
    entries.push({ line, listing });
  };

  const where = new Int32Array(active.length);
  const applied = new Int32Array(active.length);
  const first: (Fix | undefined)[] = [];
  const extra: (Fix[] | undefined)[] = [];
  const multiple: (MachineEditIndex | undefined)[] = [];
  const items = active.map(() => new Map<string, number>());
  const other = active.map(() => 0);
  const descriptions = exact && findings.some((f) => f.rule === "expensive-description");
  const removals: (MachineEditIndex | undefined)[] = [];
  const pending: {
    m: number;
    item: string;
    path: string;
    saves: number;
    fix: Fix;
    more?: Fix[];
  }[] = [];

  let generation = 0;
  let finding: Finding;
  let removes: boolean;
  const apply = (m: number, line: Line, listing?: Listing) => {
    if (where[m] !== generation) return;
    const fix = first[m];
    if (exact && !fix) return;
    const more = extra[m];
    const once = applied[m] !== generation;
    if (once) {
      applied[m] = generation;
      // A pack can list many skills and fixes. Index its edits once per machine.
      if (removes && more && fix) {
        let edits = addMachineEdit(undefined, fix);
        for (const edit of more) edits = addMachineEdit(edits, edit);
        multiple[m] = edits;
      }
      if (descriptions && fix) {
        removals[m] = addMachineEdit(removals[m], fix);
        if (more) for (const edit of more) removals[m] = addMachineEdit(removals[m], edit);
      }
    } else if (!removes) return;

    const local = items[m]!;
    const path = listing ? listing.path : line.path;
    if (removes) {
      const tokens = listing ? estimateTokens(listing.listed) : line.tokens.value;
      if (!exact) local.set(line.item, tokens);
      else if (path !== undefined && fix) {
        const target = line.ref.kind === "skill" ? skillFile(path) : path;
        const removed = more
          ? removesTarget(multiple[m], target, line.item)
          : fixRemovesTarget(fix, target, line.item);
        if (removed) local.set(line.item, Math.max(local.get(line.item) ?? 0, tokens));
      }
      return;
    }
    let saves = finding.savesTokens?.value ?? 0;
    if (finding.rule === "expensive-description") {
      const listed = listing?.listed ?? line.chars.listed;
      saves = estimateTokens(Math.max(0, listed - (finding.evidence.maxChars ?? maxChars)));
      if (exact) {
        if (fix && path !== undefined && finding.item !== undefined && saves)
          pending.push({ m, item: finding.item, path: skillFile(path), saves, fix, more });
        return;
      }
    }
    if (finding.item === undefined) {
      if (!exact) other[m] = other[m]! + saves;
    } else if (exact) local.set(finding.item, Math.max(local.get(finding.item) ?? 0, saves));
    else if (!local.has(finding.item)) local.set(finding.item, saves);
  };

  for (finding of findings) {
    generation++;
    removes = REMOVES.has(finding.rule);
    for (const location of finding.where) {
      if (location.harness !== sheet.harness) continue;
      const m = machines.get(location.machine);
      if (m === undefined) continue;
      where[m] = generation;
      first[m] = undefined;
      extra[m] = undefined;
    }
    if (exact) {
      for (const fix of fixesFor(finding, sheet.harness)) {
        if (fix.machine === undefined) continue;
        const m = machines.get(fix.machine);
        if (m === undefined || where[m] !== generation) continue;
        if (!first[m]) first[m] = fix;
        else (extra[m] ??= []).push(fix);
      }
    }
    if (finding.item !== undefined) {
      const lines = index.byItem.get(finding.item);
      if (lines) for (const line of lines) visit(line, apply);
    } else if (finding.pack !== undefined) {
      if (!active[0]!.packs) {
        for (const machine of active) machine.packs = new Map();
        for (const line of index.byKind.get("skill") ?? []) visit(line, indexPack);
      }
      for (let m = 0; m < active.length; m++) {
        const entries = active[m]!.packs!.get(finding.pack);
        if (entries) for (const { line, listing } of entries) apply(m, line, listing);
      }
    }
  }

  // A later removal may cancel a shortening. Only one surviving edit can be priced.
  for (const { m, item, path, saves, fix, more } of pending) {
    const survives = (edit: Fix) =>
      edit.action === "shorten" && !removesTarget(removals[m], edit.path, item);
    let remaining = survives(fix) ? 1 : 0;
    let match = fix.path === path;
    if (more)
      for (const edit of more) {
        if (!survives(edit)) continue;
        remaining++;
        match = edit.path === path;
      }
    if (remaining === 1 && match) items[m]!.set(item, Math.max(items[m]!.get(item) ?? 0, saves));
  }
  let tokens = 0;
  for (let m = 0; m < active.length; m++) {
    let saves = other[m]!;
    for (const value of items[m]!.values()) saves += value;
    tokens += active[m]!.sessions * saves;
  }
  return monthly(report, tokens);
};

/** Project only affected chats; the report does not count sessions by project install. */
export const setupMonth = (report: Report, sheet: Sheet, findings: Finding[], exact: boolean) => {
  if (!findings.length) return 0;
  return setupMonthWithScoped(report, sheet, findings, exact, scopedSheets(report, sheet));
};

interface FixRowsOptions {
  project?: boolean;
  places?: boolean;
  scoped?: () => ScopedMachine[];
}

interface AskRowsOptions {
  project?: boolean;
  scoped?: () => ScopedMachine[];
}

const samePlaceFix = (a: Fix, b: Fix) =>
  a.action === b.action &&
  a.path === b.path &&
  a.run === b.run &&
  a.managedBy === b.managedBy &&
  a.pack === b.pack &&
  (a.set === b.set ||
    (a.set !== undefined &&
      b.set !== undefined &&
      a.set.key === b.set.key &&
      a.set.value === b.set.value));

export const fixRows = (report: Report, sheet: Sheet, options: FixRowsOptions = {}): Row[] => {
  const { project = false, places: includePlaces = true, scoped: getScoped } = options;
  const groups = new Map<string, Finding[]>();
  for (const finding of report.findings) {
    if (!concerns(finding, sheet) || !fixesFor(finding, sheet.harness).length) continue;
    // A pack never used and a skill never used are hidden the same way, so they share a row.
    const key = finding.rule === "dead-pack" ? "dead-skill" : finding.rule;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(finding);
  }
  const scoped =
    project && groups.size ? (getScoped ? getScoped() : scopedSheets(report, sheet)) : undefined;
  return [...groups].map(([rule, findings]) => {
    const { count } = tally(findings, sheet);
    // The same per-chat figure the linked summary prints: a fix on one machine saves nothing in a fleet chat.
    const saves = exactSavings(findings, sheet);
    const noun = NOUN[rule]?.(count, report) ?? `${plural(count, "item")} (${rule})`;
    const places = includePlaces ? new Set<string>() : undefined;
    const actions = new Set<Fix["action"]>();
    for (const finding of findings) {
      const fixes = fixesFor(finding, sheet.harness);
      let mask: ((text: string) => string) | undefined;
      let prev: Fix | undefined;
      for (const fix of fixes) {
        if (prev && samePlaceFix(prev, fix)) continue;
        prev = fix;
        actions.add(fix.action);
        if (places) {
          mask ??= maskNames(finding, sheet);
          places.add(placeOf(fix, mask));
        }
      }
    }
    const action = actions.size === 1 ? actions.values().next().value! : "set";
    const verb = action === "set" ? (VERB[rule] ?? "fix") : ACTION[action];
    const month = scoped ? setupMonthWithScoped(report, sheet, findings, true, scoped) : 0;
    return { text: `${verb} ${noun}`, saves, month, places: places ? [...places] : [] };
  });
};

const INSTALLER: Record<string, string> = { skills: "the skills CLI", fleetrc: "fleetrc" };

/** Findings with no fix, grouped by what installed their lines: those are the person's call. */
export const askRows = (report: Report, sheet: Sheet, options: AskRowsOptions = {}): AskRow[] => {
  const { project = false, scoped: getScoped } = options;
  const { include, exclude } = report.config.via;
  const filteredByEntrypoint = include.length > 0 || exclude.length > 0;
  let usedPacks: Set<string | undefined> | undefined;
  const groups = new Map<
    string,
    { rule: string; source?: string; how?: string; findings: Finding[] }
  >();
  for (const finding of report.findings) {
    if (!concerns(finding, sheet) || fixesFor(finding, sheet.harness).length) continue;
    const line = linesOf(finding, sheet)[0];
    const rule = finding.rule === "dead-pack" ? "dead-skill" : finding.rule;
    let source: string | undefined;
    let how: string | undefined;
    if (line?.managedBy === "plugin") {
      source = `${line.pack ?? "a"} plugin`;
      // Turning the plugin off would also take the skills of it in use.
      if (!usedPacks) {
        usedPacks = new Set();
        for (const other of sheet.lines) {
          if (other.use.byModel + other.use.byUser > 0) usedPacks.add(other.pack);
        }
      }
      const inUse = usedPacks.has(line.pack);
      if (inUse) {
        how = "it also ships skills in use, so keep it on and hide the unused ones at its source";
      } else if (!filteredByEntrypoint) {
        how = "turn it off in /plugin";
      }
    } else if (line?.managedBy && INSTALLER[line.managedBy]) {
      source = line.pack ?? INSTALLER[line.managedBy];
      how = `change it with ${INSTALLER[line.managedBy]}`;
    }
    const key = `${rule}\0${source ?? ""}`;
    let group = groups.get(key);
    if (!group) {
      group = { rule, source, how, findings: [] };
      groups.set(key, group);
    }
    group.findings.push(finding);
  }
  const scoped =
    project && groups.size ? (getScoped ? getScoped() : scopedSheets(report, sheet)) : undefined;
  return [...groups.values()].map(({ rule, source, how, findings }) => {
    const { count, saves } = tally(findings, sheet);
    const noun = NOUN[rule]?.(count, report, true) ?? `${plural(count, "item")} (${rule})`;
    const month = scoped ? setupMonthWithScoped(report, sheet, findings, false, scoped) : 0;
    return { text: visible(source ? `${source}: ${noun}` : noun), saves, month, how };
  });
};

export const leverRows = (report: Report) => {
  const rows: { text: string; month: number }[] = [];
  const subagents = report.findings.filter(({ rule }) => rule === "oversized-subagent");
  if (subagents.length) {
    const types = new Set(subagents.map(({ item }) => item));
    const tokens = subagents.reduce(
      (total, { evidence }) => total + (evidence.contextTokens ?? 0),
      0,
    );
    rows.push({
      text: `downsize ${plural(types.size, "subagent type")} over ${k(report.config.rules["oversized-subagent"].maxContext)} a request`,
      month: monthly(report, tokens),
    });
  }
  const pulls = report.findings.filter(({ rule }) => rule === "pull-waiting");
  if (pulls.length) {
    rows.push({ text: `quiet ${NOUN["pull-waiting"]!(pulls.length, report)}`, month: 0 });
    const tokens = pulls.reduce(
      (total, { evidence }) => total + (evidence.tokensAfterPull ?? 0),
      0,
    );
    if (tokens > 0)
      rows.push({
        text: "post-link PR spend (all joined threads)",
        month: monthly(report, tokens),
      });
  }
  return rows.sort((a, b) => b.month - a.month);
};

export const bySaves = <T extends { saves: number }>(rows: T[]) =>
  [...rows].sort((a, b) => b.saves - a.saves);
