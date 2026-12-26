import type { Finding, Fix, Line, Report, Sheet, Where } from "@loadsheet/schema";
import { plural, num } from "../common.ts";
import { managedSource } from "../fixes.ts";
import { estimateTokens } from "../rules/rule.ts";
import { visible } from "../text.ts";
import { k, monthly } from "./units.ts";
import {
  concerns,
  fixesFor,
  installed,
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

// A single left-to-right pass works unless a later replacement can match the placeholder
// or starts before and overlaps a higher-priority name (e.g. "ab" and "bcd" in "abcd").
const maskNames = (finding: Finding, sheet: Sheet) => {
  const names = linesOf(finding, sheet)
    .flatMap((line) => [line.ref.name, line.ref.name.split(":").pop()!])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const sequential = (text: string) => {
    for (const name of names) text = text.split(name).join("<name>");
    return text;
  };
  if (names.length <= 2 || names.some((name) => "<name>".includes(name) || /[<>]/u.test(name)))
    return sequential;
  const unique = [...new Set(names)];
  const pattern = unique.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
  const matcher = new RegExp(pattern, "g");
  return (text: string) => {
    let end = 0;
    let masked = "";
    matcher.lastIndex = 0;
    for (let match = matcher.exec(text); match; match = matcher.exec(text)) {
      if (match.index < end) return sequential(text);
      masked += text.slice(end, match.index) + "<name>";
      end = matcher.lastIndex;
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

export interface ScopedMachine {
  name: string;
  sessions: number;
  scoped: Sheet;
}

export const scopedSheets = (report: Report, sheet: Sheet): ScopedMachine[] => {
  const machines = report.machines.filter((machine) => machine.reachable);
  if (!machines.length) return [];
  const coverageSessions = new Map<string, number>();
  for (const row of report.coverage) {
    if (row.harness === sheet.harness && !coverageSessions.has(row.machine)) {
      coverageSessions.set(row.machine, row.sessions);
    }
  }
  const active: ScopedMachine[] = [];
  const linesByMachine = new Map<string, Line[]>();
  for (const { name } of machines) {
    const sessions = coverageSessions.get(name) ?? (machines.length === 1 ? sheet.sessions : 0);
    if (!sessions) continue;
    const lines: Line[] = [];
    linesByMachine.set(name, lines);
    active.push({ name, sessions, scoped: { ...sheet, lines } });
  }
  if (!active.length) return [];
  for (const line of installed(sheet)) {
    if (line.listings === undefined) {
      if (line.machines.length === 1 && line.scope !== "project") {
        linesByMachine.get(line.machines[0]!)?.push(line);
      }
      continue;
    }
    if (line.listings.length === 1) {
      const listing = line.listings[0]!;
      const target = linesByMachine.get(listing.machine);
      if (target && listing.scope !== "project") {
        target.push({
          ...line,
          machines: [listing.machine],
          listings: [listing],
          path: listing.path,
          pack: listing.pack,
          scope: listing.scope,
          chars: { ...line.chars, listed: listing.listed },
          tokens: { value: estimateTokens(listing.listed), basis: "estimated" },
        });
      }
      continue;
    }
    const single = new Map<string, NonNullable<Line["listings"]>[number] | null>();
    for (const listing of line.listings) {
      if (!linesByMachine.has(listing.machine)) continue;
      single.set(listing.machine, single.has(listing.machine) ? null : listing);
    }
    for (const [name, listing] of single) {
      if (!listing || listing.scope === "project") continue;
      linesByMachine.get(name)!.push({
        ...line,
        machines: [name],
        listings: [listing],
        path: listing.path,
        pack: listing.pack,
        scope: listing.scope,
        chars: { ...line.chars, listed: listing.listed },
        tokens: { value: estimateTokens(listing.listed), basis: "estimated" },
      });
    }
  }
  return active;
};

const setupMonthWithScoped = (
  report: Report,
  sheet: Sheet,
  findings: Finding[],
  exact: boolean,
  scopedMachines: ScopedMachine[],
) => {
  if (!findings.length || !scopedMachines.length) return 0;
  const maxChars = report.config.rules["expensive-description"].maxChars;
  const scopedByMachine = new Map<string, Sheet>();
  const applicableByMachine = new Map<string, Finding[]>();
  for (const { name, scoped } of scopedMachines) {
    scopedByMachine.set(name, scoped);
    applicableByMachine.set(name, []);
  }
  for (const finding of findings) {
    const whereByMachine = new Map<string, Where[]>();
    for (const where of finding.where) {
      if (where.harness !== sheet.harness || !scopedByMachine.has(where.machine)) continue;
      let list = whereByMachine.get(where.machine);
      if (!list) {
        list = [];
        whereByMachine.set(where.machine, list);
      }
      list.push(where);
    }
    if (!whereByMachine.size) continue;
    const fixesByMachine = new Map<string, Fix[]>();
    for (const fix of fixesFor(finding, sheet.harness)) {
      if (fix.machine === undefined || !whereByMachine.has(fix.machine)) continue;
      let list = fixesByMachine.get(fix.machine);
      if (!list) {
        list = [];
        fixesByMachine.set(fix.machine, list);
      }
      list.push(fix);
    }
    for (const [name, where] of whereByMachine) {
      const fixes = fixesByMachine.get(name) ?? [];
      if (exact && !fixes.length) continue;
      const scoped = scopedByMachine.get(name)!;
      const lines = linesOf(finding, scoped);
      if (!lines.length) continue;
      const savings =
        !exact && finding.rule === "expensive-description"
          ? {
              savesTokens: {
                value: estimateTokens(
                  Math.max(0, lines[0]!.chars.listed - (finding.evidence.maxChars ?? maxChars)),
                ),
                basis: "estimated" as const,
              },
            }
          : {};
      applicableByMachine.get(name)!.push({ ...finding, ...savings, where, fixes });
    }
  }
  let tokens = 0;
  for (const { name, sessions, scoped } of scopedMachines) {
    const applicable = applicableByMachine.get(name)!;
    if (!applicable.length) continue;
    const saves = exact
      ? exactSavings(applicable, scoped, { maxCharsFallback: maxChars })
      : tally(applicable, scoped).saves;
    tokens += sessions * saves;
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
      const mask = places ? maskNames(finding, sheet) : undefined;
      for (const fix of fixes) {
        actions.add(fix.action);
        if (places && mask) places.add(placeOf(fix, mask));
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
