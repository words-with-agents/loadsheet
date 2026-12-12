import type { Finding, Fix, Line, Report, Sheet } from "@loadsheet/schema";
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
const placeOf = (fix: Fix, names: string[]) => {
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
  let text = `${fix.path}${detail ? `  ${detail}` : ""}`;
  for (const name of names) if (name) text = text.split(name).join("<name>");
  return visible(text);
};

const namesOf = (finding: Finding, sheet: Sheet) =>
  linesOf(finding, sheet)
    .flatMap((line) => [line.ref.name, line.ref.name.split(":").pop()!])
    .sort((a, b) => b.length - a.length);

export const exactSavings = (
  findings: Finding[],
  sheet: Sheet,
  options?: DescriptionSavingsOptions,
) => {
  const edits = findings.flatMap((finding) =>
    fixesFor(finding, sheet.harness).filter(
      (edit) =>
        !options?.everyInstall ||
        finding.where.some(
          ({ machine, harness }) => machine === edit.machine && harness === sheet.harness,
        ),
    ),
  );
  const descriptions = findings.filter((finding) => finding.rule === "expensive-description");
  const other = findings.filter((finding) => finding.rule !== "expensive-description");
  return unionSavings(
    [...other, ...survivingDescriptions(descriptions, edits, sheet, options)],
    sheet,
    { exactRemovals: true },
  ).tokensPerChat;
};

/** Project only affected chats; the report does not count sessions by project install. */
export const setupMonth = (report: Report, sheet: Sheet, findings: Finding[], exact: boolean) => {
  if (!findings.length) return 0;
  const machines = report.machines.filter((machine) => machine.reachable);
  const tokens = machines.reduce((total, { name }) => {
    const coverage = report.coverage.find(
      (row) => row.machine === name && row.harness === sheet.harness,
    );
    const sessions = coverage?.sessions ?? (machines.length === 1 ? sheet.sessions : 0);
    if (!sessions) return total;
    const scoped = {
      ...sheet,
      lines: installed(sheet).flatMap((line): Line[] => {
        if (line.listings === undefined) {
          return line.machines.length === 1 && line.machines[0] === name && line.scope !== "project"
            ? [line]
            : [];
        }
        const local = line.listings.filter(({ machine }) => machine === name);
        if (local.length !== 1 || local[0]!.scope === "project") return [];
        const { path, pack, scope, listed } = local[0]!;
        return [
          {
            ...line,
            machines: [name],
            listings: local,
            path,
            pack,
            scope,
            chars: { ...line.chars, listed },
            tokens: { value: estimateTokens(listed), basis: "estimated" },
          },
        ];
      }),
    };
    const maxChars = report.config.rules["expensive-description"].maxChars;
    const applicable = findings.flatMap((finding) => {
      const where = finding.where.filter(
        ({ machine, harness }) => machine === name && harness === sheet.harness,
      );
      const lines = linesOf(finding, scoped);
      if (!where.length || !lines.length) return [];
      const fixes = fixesFor(finding, sheet.harness).filter((fix) => fix.machine === name);
      if (exact && !fixes.length) return [];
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
      return [{ ...finding, ...savings, where, fixes }];
    });
    const saves = exact
      ? exactSavings(applicable, scoped, { maxCharsFallback: maxChars })
      : tally(applicable, scoped).saves;
    return total + sessions * saves;
  }, 0);
  return monthly(report, tokens);
};

export const fixRows = (report: Report, sheet: Sheet, project = false): Row[] => {
  const groups = new Map<string, Finding[]>();
  for (const finding of report.findings) {
    if (!concerns(finding, sheet) || !fixesFor(finding, sheet.harness).length) continue;
    // A pack never used and a skill never used are hidden the same way, so they share a row.
    const key = finding.rule === "dead-pack" ? "dead-skill" : finding.rule;
    groups.set(key, [...(groups.get(key) ?? []), finding]);
  }
  return [...groups].map(([rule, findings]) => {
    const { count } = tally(findings, sheet);
    // The same per-chat figure the linked summary prints: a fix on one machine saves nothing in a fleet chat.
    const saves = exactSavings(findings, sheet);
    const noun = NOUN[rule]?.(count, report) ?? `${plural(count, "item")} (${rule})`;
    const fixes = findings.flatMap((finding) =>
      fixesFor(finding, sheet.harness).map((fix) => ({ fix, finding })),
    );
    const places = new Set(fixes.map(({ fix, finding }) => placeOf(fix, namesOf(finding, sheet))));
    const actions = new Set(fixes.map(({ fix }) => fix.action));
    const action = actions.size === 1 ? [...actions][0]! : "set";
    const verb = action === "set" ? (VERB[rule] ?? "fix") : ACTION[action];
    const month = project ? setupMonth(report, sheet, findings, true) : 0;
    return { text: `${verb} ${noun}`, saves, month, places: [...places] };
  });
};

const INSTALLER: Record<string, string> = { skills: "the skills CLI", fleetrc: "fleetrc" };

/** Findings with no fix, grouped by what installed their lines: those are the person's call. */
export const askRows = (report: Report, sheet: Sheet, project = false): AskRow[] => {
  const { include, exclude } = report.config.via;
  const filteredByEntrypoint = include.length > 0 || exclude.length > 0;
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
      const inUse = sheet.lines.some(
        (other) => other.pack === line.pack && other.use.byModel + other.use.byUser > 0,
      );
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
    const group = groups.get(key) ?? { rule, source, how, findings: [] };
    group.findings.push(finding);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ rule, source, how, findings }) => {
    const { count, saves } = tally(findings, sheet);
    const noun = NOUN[rule]?.(count, report, true) ?? `${plural(count, "item")} (${rule})`;
    const month = project ? setupMonth(report, sheet, findings, false) : 0;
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
