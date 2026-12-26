import { adapters } from "whohosts/adapters";
import { orgOf } from "@loadsheet/schema";
import type { Backfill, Coverage, Day, Finding, Report, Settings, Usage } from "@loadsheet/schema";
import { promptCacheDays } from "./prompt-cache.ts";
import { pullTotals, sumPullRows, type PullRow } from "./pulls.ts";
import { harnessName, reportCommand } from "./summary.ts";
import { visible } from "./text.ts";
import { REPORT_THREADS, threadTotals, type ThreadTotal } from "./usage.ts";
import { at, cell, fit, num, plain, plural, type Format, type Style } from "./common.ts";

/** The row every project without a repository counts under, by orgs and by projects alike. */
export const NO_REPOSITORY = "no repository";

/** Whether a usage project is a repository, `owner/repo`, rather than a folder or `unknown`. */
const isRepository = (project: string) =>
  project !== "unknown" && !project.startsWith("~") && !project.startsWith("/");

/** One row of a usage table: main sessions, how many compacted, every token and its share. */
export interface UsageRow {
  name: string;
  /** Main conversations started. */
  sessions: number;
  /** Of those, how many compacted at least once. */
  compacted: number;
  /** Input, output, cache read and cache write tokens, subagents' included. */
  tokens: number;
  /** Percent of every token, rounded so a table's shares sum to 100. */
  share: number;
}

export interface UsageTotals {
  /** Every harness, the same counters summed. */
  all: UsageRow;
  /** Subagents' conversations, counted apart from the sessions. */
  subagentSessions: number;
  /** One row per harness, by tokens. */
  harnesses: UsageRow[];
  /** One row per organisation, by tokens; every folder that is no repository in one. */
  orgs: UsageRow[];
  /** One row per repository, by tokens; every folder that is no repository in one. */
  projects: UsageRow[];
}

/** Whole percents of `values` that sum to 100, by largest remainder; all 0 when the total is. */
const shares = (values: number[]) => {
  const total = values.reduce((a, b) => a + b, 0);
  if (!total) return values.map(() => 0);
  const exact = values.map((value) => (value / total) * 100);
  const out = exact.map(Math.floor);
  const order = exact
    .map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (let left = 100 - out.reduce((a, b) => a + b, 0), i = 0; left > 0; left--, i++)
    out[order[i % order.length]!.index]!++;
  return out;
};

const finalizeRows = (rows: Map<string, UsageRow>) => {
  const sorted = [...rows.values()].sort(
    (a, b) =>
      b.tokens - a.tokens || b.sessions - a.sessions || (a.name < b.name ? -1 : +(a.name > b.name)),
  );
  if (sorted.length) {
    const pct = shares(sorted.map((each) => each.tokens));
    for (let i = 0; i < sorted.length; i++) sorted[i]!.share = pct[i]!;
  }
  return sorted;
};

const getOrCreateRow = (rows: Map<string, UsageRow>, name: string) => {
  let known = rows.get(name);
  if (!known) {
    known = { name, sessions: 0, compacted: 0, tokens: 0, share: 0 };
    rows.set(name, known);
  }
  return known;
};

/** The days usage's sessions and tokens span, `2026-08-01 to 2026-11-28` or `on 2026-11-28`; undefined without any. */
export const usageRange = (usage: Usage | undefined): string | undefined => {
  if (!usage) return undefined;
  let first: Day | undefined;
  let last: Day | undefined;
  for (const cell of usage.sessions) {
    if (!first || cell.day < first) first = cell.day;
    if (!last || cell.day > last) last = cell.day;
  }
  for (const cell of usage.tokens) {
    if (!first || cell.day < first) first = cell.day;
    if (!last || cell.day > last) last = cell.day;
  }
  if (!first || !last) return undefined;
  return first === last ? `on ${first}` : `${first} to ${last}`;
};

/** The days usage's pull requests were opened on, as `usageRange` writes them; undefined without any. */
export const pullRange = (usage: Usage | undefined): string | undefined => {
  const pulls = usage?.pulls;
  if (!pulls?.length) return undefined;
  let first: Day | undefined;
  let last: Day | undefined;
  for (const cell of pulls) {
    if (cell.pulls <= 0) continue;
    if (!first || cell.day < first) first = cell.day;
    if (!last || cell.day > last) last = cell.day;
  }
  if (!first || !last) return undefined;
  return first === last ? `on ${first}` : `${first} to ${last}`;
};

/**
 * Where a store that backfills a harness's gone sessions read them, and what they lack, by store
 * name: neither a host's usage cache nor Codex's state database records compactions, and
 * Codex's state database gives session metadata but no attributable token usage.
 */
interface HostStore {
  readonly host: (typeof adapters)[number]["host"];
  readonly store: string;
}

let cachedHostStores: HostStore[] | undefined;
const hostStores = (): readonly HostStore[] =>
  (cachedHostStores ??= adapters.flatMap((adapter) => {
    const stateDb = adapter.sessions ? adapter.paths("/").stateDb : undefined;
    return stateDb === undefined
      ? []
      : [{ host: adapter.host, store: stateDb.slice(stateDb.lastIndexOf("/") + 1) }];
  }));

let cachedBackfillWords: Readonly<Record<string, string>> | undefined;
const backfillWords = (): Readonly<Record<string, string>> => {
  if (!cachedBackfillWords) {
    const hosts = hostStores();
    const hostNames = hosts.map(({ host }) => host.name).join(", ");
    cachedBackfillWords = {
      ...Object.fromEntries(
        hosts.map(({ host, store }) => [store, `${host.name}, no compactions`]),
      ),
      "codex-state": `${hostNames} or state db, no compactions; state-only sessions have no token counts`,
    };
  }
  return cachedBackfillWords;
};

/** Where a harness's older days came from and what they lack, in one clause; empty without any. */
const backfillClause = (backfill: readonly Backfill[]): string => {
  const stores = [...new Set(backfill.map((each) => each.store))].sort();
  if (!stores.length) return "";
  const words = backfillWords();
  return `older days: ${stores.map((store) => words[store] ?? store).join("; ")}`;
};

const projectName = (project: string) => (isRepository(project) ? project : NO_REPOSITORY);

/**
 * What `loadsheet usage` counts from a Report's usage: totals, and rows by harness, organisation
 * and project. Tokens are what ccusage counts: input, output, cache reads and cache writes, plus
 * the tokens whose split is unknown.
 */
export const usageTotals = (usage: Usage | undefined): UsageTotals => {
  if (!usage || (usage.sessions.length === 0 && usage.tokens.length === 0)) {
    return {
      all: { name: "all", sessions: 0, compacted: 0, tokens: 0, share: 0 },
      subagentSessions: 0,
      harnesses: [],
      orgs: [],
      projects: [],
    };
  }
  let allSessions = 0;
  let allCompacted = 0;
  let allTokens = 0;
  let subagentSessions = 0;
  const harnessMap = new Map<string, UsageRow>();
  const projectMap = new Map<string, UsageRow>();

  for (const cell of usage.sessions) {
    if (cell.thread === "subagent") {
      subagentSessions += cell.sessions;
      continue;
    }
    allSessions += cell.sessions;
    allCompacted += cell.compacted;
    const h = getOrCreateRow(harnessMap, cell.harness);
    h.sessions += cell.sessions;
    h.compacted += cell.compacted;
    const p = getOrCreateRow(projectMap, projectName(cell.project));
    p.sessions += cell.sessions;
    p.compacted += cell.compacted;
  }

  for (const cell of usage.tokens) {
    const count = cell.input + cell.output + cell.cacheRead + cell.cacheWrite + (cell.unsplit ?? 0);
    allTokens += count;
    getOrCreateRow(harnessMap, cell.harness).tokens += count;
    getOrCreateRow(projectMap, projectName(cell.project)).tokens += count;
  }

  const orgMap = new Map<string, UsageRow>();
  for (const row of projectMap.values()) {
    const org = row.name === NO_REPOSITORY ? NO_REPOSITORY : orgOf(row.name);
    const o = getOrCreateRow(orgMap, org);
    o.sessions += row.sessions;
    o.compacted += row.compacted;
    o.tokens += row.tokens;
  }

  return {
    all: {
      name: "all",
      sessions: allSessions,
      compacted: allCompacted,
      tokens: allTokens,
      share: allTokens > 0 ? 100 : 0,
    },
    subagentSessions,
    harnesses: finalizeRows(harnessMap),
    orgs: finalizeRows(orgMap),
    projects: finalizeRows(projectMap),
  };
};

// Rendering, in the default view's terminal look: 80 columns, numbers right-aligned.

export interface UsageViewOptions {
  /** Colours the output; plain text when absent. */
  style?: Style;
  /** Shell-ready fleet selector for follow-up commands, if explicitly chosen. */
  fleetFlag?: string;
}

const WIDTH = 80;
/** Projects listed before the rest fold into one line. */
const TOP = 10;
/** Column ends: the name, sessions, compacted, tokens and share. */
const NAME = 30;
const SESSIONS = 40;
const COMPACTED = 54;
const TOKENS = 66;
const SHARE = 74;
/** Settings: a harness's name, then a setting's label, are padded to these widths. */
const HARNESS = 15;
const LABEL = 18;
/** Days Claude Code keeps a transcript when `cleanupPeriodDays` is unset. */
const CLAUDE_RETENTION_DAYS = 30;
const LIFETIME = { "5m": "5 minutes", "1h": "1 hour" } as const;

/** Tokens as the default view writes them, `12.3k`, and in millions and billions past those. */
export const tokens = (n: number) =>
  n < 100
    ? String(Math.round(n))
    : n < 999_950
      ? `${(n / 1000).toFixed(1)}k`
      : n < 999_950_000
        ? `${(n / 1_000_000).toFixed(1)}M`
        : `${(n / 1_000_000_000).toFixed(2)}B`;
const percent = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);

const tableHead = (style: Style, title: string) => {
  const columns: [number, string][] = [
    [SESSIONS, "sessions"],
    [COMPACTED, "compacted"],
    [TOKENS, "tokens"],
    [SHARE, "share"],
  ];
  let line = title;
  let styled = style("bold", title);
  for (const [end, label] of columns) {
    const gap = at(line.length, end, label);
    line += gap;
    styled += style("dim", gap);
  }
  return styled;
};

const tableRow = (style: Style, row: UsageRow, format?: Format) => {
  const name = `  ${fit(visible(row.name), NAME - 3)}`;
  let line = name;
  const add = (end: number, text: string) => (line += at(line.length, end, text));
  add(SESSIONS, num(row.sessions));
  add(COMPACTED, `${num(row.compacted)} ${`${percent(row.compacted, row.sessions)}%`.padStart(4)}`);
  add(TOKENS, tokens(row.tokens));
  add(SHARE, `${row.share}%`);
  return format ? `  ${cell(style, format, name.slice(2))}${line.slice(name.length)}` : line;
};

/** The first `TOP` rows, then the rest summed into one `+ N more` row. */
const topRows = (rows: UsageRow[], noun: string): UsageRow[] => {
  // One row left over is shown as itself.
  if (rows.length <= TOP + 1) return rows;
  const rest = rows.slice(TOP);
  const more: UsageRow = { name: `+ ${plural(rest.length, `more ${noun}`)}`, ...sumRows(rest) };
  return [...rows.slice(0, TOP), more];
};

const sumRows = (rows: UsageRow[]) =>
  rows.reduce(
    (total, row) => ({
      sessions: total.sessions + row.sessions,
      compacted: total.compacted + row.compacted,
      tokens: total.tokens + row.tokens,
      share: total.share + row.share,
    }),
    { sessions: 0, compacted: 0, tokens: 0, share: 0 },
  );

/** Where a setting's value came from, as Settings names it. */
const source = (from: string | undefined) => (from && from !== "default" ? `, from ${from}` : "");

/** A setting's label and value per line, for one harness. */
const settingLines = (
  harness: string,
  settings: Settings,
  stoppedDay: () => Day | undefined,
): [string, string][] => {
  if (harness === "claude-code") {
    const cache: string =
      settings.caching === "off"
        ? "off"
        : settings.cacheTtl
          ? `${LIFETIME[settings.cacheTtl]}${source(settings.cacheTtlFrom)}`
          : "Claude Code's default";
    // A cache now kept for an hour that was kept for 5 minutes earlier in the window says since when.
    const stopped = settings.caching === "off" ? undefined : stoppedDay();
    return [
      ["prompt cache", cache],
      ...(stopped ? [["", `5-minute writes stopped ${stopped}`] satisfies [string, string]] : []),
      [
        "subagent cache",
        settings.subagentCacheTtl ? LIFETIME[settings.subagentCacheTtl] : "Claude Code's default",
      ],
      [
        "transcripts kept",
        settings.retentionDays === undefined
          ? `${CLAUDE_RETENTION_DAYS} days, Claude Code's default`
          : plural(settings.retentionDays, "day"),
      ],
    ];
  }
  if (harness === "codex")
    return [
      [
        "auto-compact",
        settings.autoCompactWindow === undefined
          ? "Codex's default limit"
          : `at ${tokens(settings.autoCompactWindow)} tokens`,
      ],
    ];
  return [];
};

const sameSettings = (rows: Coverage[]) =>
  rows.every((row) => JSON.stringify(row.settings) === JSON.stringify(rows[0]!.settings));

const settingsBlock = (report: Report, style: Style, used: Set<string>) => {
  const out: string[] = [];
  const harnesses = [...new Set(report.coverage.map((row) => row.harness))].filter((harness) =>
    used.has(harness),
  );
  for (const harness of harnesses) {
    const rows = report.coverage.filter((row) => row.harness === harness && row.settings);
    const each = rows.length > 1 && !sameSettings(rows) ? rows : rows.slice(0, 1);
    let stopped: Day | undefined;
    let stoppedLoaded = false;
    const stoppedDay = () => {
      if (!stoppedLoaded) {
        stoppedLoaded = true;
        stopped = promptCacheDays(report.usage, { byVia: false })[0]?.stopped;
      }
      return stopped;
    };
    for (const row of each) {
      const name =
        each.length > 1 ? `${harnessName(harness)} on ${row.machine}` : harnessName(harness);
      const lines = settingLines(harness, row.settings!, stoppedDay);
      if (!lines.length) continue;
      // Older days a store filled in are said on the harness's last line.
      const clause = backfillClause(
        (each.length > 1
          ? [row]
          : report.coverage.filter((other) => other.harness === harness)
        ).flatMap((other) => other.backfill ?? []),
      );
      if (clause) {
        const [label, value] = lines.at(-1)!;
        lines[lines.length - 1] = [label, `${value}; ${clause}`];
      }
      // A name too long for its column goes on a line of its own.
      const own = name.length + 2 > HARNESS;
      if (own) out.push(`  ${style("bold", name)}`);
      lines.forEach(([label, value], index) => {
        const head =
          index === 0 && !own ? `  ${cell(style, "bold", name, HARNESS - 2)}` : " ".repeat(HARNESS);
        const backfilled = value.indexOf("; older days: ");
        const from = backfilled > 0 ? backfilled : value.indexOf(", from ");
        if (HARNESS + LABEL + value.length > WIDTH && from > 0) {
          out.push(`${head}${label.padEnd(LABEL)}${value.slice(0, from)}`);
          const indent = " ".repeat(HARNESS + LABEL);
          const rest = value.slice(from + 2);
          const continuations = indent.length + rest.length > WIDTH ? rest.split("; ") : [rest];
          for (const line of continuations) out.push(`${indent}${style("dim", line)}`);
        } else out.push(`${head}${label.padEnd(LABEL)}${value}`);
      });
    }
  }
  return out;
};

/** The usage rules whose findings this view lists, and what each asks for. */
const FIX_WORDS: Record<string, (finding: Finding) => string> = {
  "cache-ttl": (finding) =>
    finding.fixes.length
      ? "consider keeping the prompt cache 1 hour"
      : "the prompt cache lasted 5 minutes",
  "cache-off": () => "turn the prompt cache back on",
  "short-history": (finding) =>
    typeof finding.evidence.days === "number"
      ? `${plural(finding.evidence.days, "day")} of transcripts${finding.fixes.length ? "; keep them longer" : ""}`
      : "keep transcripts longer",
};

/** Unread stores that could have contributed to the selected usage. */
export const unreadUsageStores = (report: Report): string[] => {
  const { include, exclude } = report.config.via;
  const unread = report.coverage.flatMap((row) =>
    (row.unread ?? []).filter((store) => {
      // A host's database is unread on its own row and on each harness it backfills.
      const host = hostStores().find((each) => each.store === store);
      const vias = host
        ? [host.host.id]
        : store === "paseo-agents"
          ? ["paseo"]
          : row.harness === "opencode" && store === "opencode.db"
            ? ["cli", "paseo"]
            : undefined;
      return (
        !vias ||
        vias.some((via) => !exclude.includes(via) && (!include.length || include.includes(via)))
      );
    }),
  );
  return [...new Set(unread)].sort();
};

/** Column ends of the Threads table: the title, the harness, tokens and share. */
const THREAD_TITLE = 44;
const THREAD_HARNESS = 58;

const threadsHead = (style: Style) => {
  const title = "Threads";
  let line = `${title.padEnd(THREAD_TITLE + 2)}harness`;
  line += at(line.length, TOKENS, "tokens");
  line += at(line.length, SHARE, "share");
  return style("bold", title) + style("dim", line.slice(title.length));
};

/** A thread's name in a Threads table: its title, else `untitled` and its project. */
export const threadName = (thread: ThreadTotal) =>
  thread.title ?? `untitled, ${projectName(thread.project)}`;

const threadRow = (style: Style, thread: ThreadTotal, all: number) => {
  const name = fit(visible(threadName(thread)), THREAD_TITLE - 2);
  const harness = fit(harnessName(thread.harness), THREAD_HARNESS - THREAD_TITLE - 2);
  let line = `  ${name.padEnd(THREAD_TITLE)}${harness}`;
  line += at(line.length, TOKENS, tokens(thread.tokens));
  line += at(line.length, SHARE, `${percent(thread.tokens, all)}%`);
  return thread.title ? line : `  ${style("dim", name)}${line.slice(2 + name.length)}`;
};

/** The heaviest threads, with their titles; empty when no harness keeps its threads apart. */
const threadsBlock = (report: Report, style: Style, all: number) => {
  const threads = threadTotals(report.usage);
  if (!threads.length) return [];
  const out = ["", threadsHead(style)];
  for (const thread of threads.slice(0, TOP)) out.push(threadRow(style, thread, all));
  const rest = threads.length - TOP;
  if (rest > 0) {
    const scope = threads.length >= REPORT_THREADS ? " in this report" : "";
    out.push(`  ${style("dim", `+ ${plural(rest, "more thread")}${scope}`)}`);
  }
  return out;
};

const fixesBlock = (report: Report, style: Style, fleetFlag?: string) => {
  const findings = report.findings.filter((finding) => FIX_WORDS[finding.rule]);
  if (!findings.length) return [];
  const out = ["", style("bold", "Fixes")];
  const harnesses = new Set(findings.flatMap((f) => f.where.map((where) => where.harness)));
  for (const finding of findings) {
    const where = [...new Set(finding.where.map((each) => harnessName(each.harness)))];
    const text = `${harnesses.size > 1 && where.length ? `${where.join(", ")}: ` : ""}${FIX_WORDS[finding.rule]!(finding)}`;
    const label = finding.fixes.length ? "fix" : "ask";
    out.push(`  ${cell(style, "yellow", label, 6)}  ${visible(text)}`);
    for (const fix of finding.fixes.slice(0, 2)) {
      const detail = fix.run
        ? `$ ${fix.run}`
        : fix.set
          ? `${fix.set.key} = ${JSON.stringify(fix.set.value)}`
          : "";
      out.push(`          ${style("dim", visible(`${fix.path}${detail ? `  ${detail}` : ""}`))}`);
    }
  }
  if (findings.some((finding) => finding.fixes.length)) {
    const run = reportCommand(report, "--json", fleetFlag);
    const line = `${cell(style, "dim", "Apply fixes", 15)}ask your agent to run ${style("cyan", run)}`;
    const tail = "; it gets the exact edits";
    // The explanation goes when it would push the line past the width.
    out.push(
      "",
      visible(line).length + tail.length > WIDTH ? line : `${line}${style("dim", tail)}`,
    );
  }
  return out;
};

/** Pull requests: column ends of opened, merged, merged within a day, follow-ups and one-shot. */
const PULL_COLUMNS: readonly [number, string][] = [
  [38, "opened"],
  [50, "merged"],
  [60, "in a day"],
  [71, "follow-ups"],
  [80, "one-shot"],
];

const pullRow = (style: Style, row: PullRow, format?: Format) => {
  const label = `  ${fit(visible(row.name), NAME - 3)}`;
  const checked = row.checked > 0;
  const texts = [
    num(row.pulls),
    `${num(row.merged)} ${`${percent(row.merged, row.pulls)}%`.padStart(4)}`,
    row.merged ? `${percent(row.mergedIn1d, row.merged)}%` : "–",
    checked ? (row.commitsAfterOpen / row.checked).toFixed(1) : "–",
    row.checkedMerged ? `${percent(row.oneShot, row.checkedMerged)}%` : "–",
  ];
  let line = label;
  PULL_COLUMNS.forEach(([end], index) => (line += at(line.length, end, texts[index]!)));
  return format ? `  ${cell(style, format, label.slice(2))}${line.slice(label.length)}` : line;
};

/** The pull requests agents opened, by model: how many merged, how fast, and with how much rework. */
const pullsBlock = (report: Report, style: Style): string[] => {
  const totals = pullTotals(report.usage);
  if (!totals) return [];
  let head = "Pull requests";
  let styled = style("bold", head);
  for (const [end, label] of PULL_COLUMNS) {
    const gap = at(head.length, end, label);
    head += gap;
    styled += style("dim", gap);
  }
  const out = ["", styled];
  const models = totals.models;
  const shown = models.length <= TOP + 1 ? models : models.slice(0, TOP);
  for (const row of shown) out.push(pullRow(style, row));
  if (shown.length < models.length) {
    const rest = models.slice(TOP);
    out.push(pullRow(style, sumPullRows(rest, `+ ${plural(rest.length, "more model")}`)));
  }
  if (models.length > 1) out.push(pullRow(style, totals.all, "bold"));
  const note = (text: string) => out.push(`  ${style("dim", text)}`);
  if (totals.all.checked) {
    note("follow-ups: commits written after a PR opened, per PR GitHub was asked about;");
    note("one-shot: merged PRs that got none.");
  }
  const unchecked = totals.all.pulls - totals.all.checked;
  if (totals.all.stale)
    note(
      `${plural(totals.all.stale, "open PR")} not seen in a week; run \`loadsheet usage --github\` to check.`,
    );
  else if (!totals.all.checked)
    note("`loadsheet usage --github` asks GitHub for their commits, for follow-ups and one-shot.");
  else if (unchecked)
    note(`${plural(unchecked, "PR")} not asked about yet; \`loadsheet usage --github\` asks.`);
  return out;
};

/**
 * What a person reads after `npx loadsheet usage`: sessions, compactions and tokens over the days
 * the usage holds, by harness, organisation and project, the heaviest threads by title, then the
 * settings behind them and their fixes.
 */
export const renderUsage = (report: Report, options: UsageViewOptions = {}): string => {
  const style = options.style ?? plain;
  const out = [report.tool.replace("@", " ")];
  for (const machine of report.machines.filter((m) => !m.reachable))
    out.push(`not read: ${machine.name}${machine.error ? ` (${visible(machine.error)})` : ""}`);
  const read = report.machines.filter((machine) => machine.reachable).length;
  const where = read > 1 ? `on ${num(read)} machines` : "on this machine";
  const range = usageRange(report.usage);
  const totals = usageTotals(report.usage);
  const unread = unreadUsageStores(report);
  if (unread.length) {
    out.push("", "Usage is incomplete; these stores could not be read:");
    for (const store of unread) out.push(`  ${visible(store).slice(0, WIDTH - 2)}`);
  }
  if (!totals.all.sessions && !totals.all.tokens && !totals.subagentSessions) {
    const bound =
      report.config.usageWindow === undefined
        ? ""
        : ` in the last ${plural(report.config.usageWindow, "day")}`;
    // Pull requests can outlast the sessions that opened them: `--days` keeps a pull request opened
    // in the window from a thread whose usage fell before it.
    const pulls = pullsBlock(report, style);
    if (pulls.length) {
      out.push(
        "",
        `No session${bound} ${where} said its project or tokens.`,
        `Pull requests agents opened, ${pullRange(report.usage)}, ${where}.`,
        ...pulls,
      );
      return `${out.join("\n")}\n`;
    }
    if (unread.length) return `${out.join("\n")}\n`;
    out.push(
      "",
      `No session${bound} ${where} said its project or tokens,`,
      "so there is nothing to count yet.",
    );
    return `${out.join("\n")}\n`;
  }
  out.push("", `Sessions, compactions and tokens, ${range}, ${where}.`);

  out.push("", tableHead(style, "Totals"));
  for (const row of totals.harnesses)
    out.push(tableRow(style, { ...row, name: harnessName(row.name) }));
  if (totals.harnesses.length > 1) out.push(tableRow(style, totals.all, "bold"));
  if (totals.subagentSessions)
    out.push(
      `  ${style("dim", `plus ${plural(totals.subagentSessions, "subagent session")}, whose tokens are counted above`)}`,
    );

  out.push("", tableHead(style, "Orgs"));
  for (const row of topRows(totals.orgs, "org")) out.push(tableRow(style, row));

  out.push("", tableHead(style, "Projects"));
  for (const row of topRows(totals.projects, "project")) out.push(tableRow(style, row));
  out.push(...threadsBlock(report, style, totals.all.tokens));

  out.push(...pullsBlock(report, style));

  const used = new Set(totals.harnesses.map((row) => row.name));
  const settings = settingsBlock(report, style, used);
  if (settings.length) out.push("", style("bold", "Settings"), ...settings);
  out.push(...fixesBlock(report, style, options.fleetFlag));
  return `${out.join("\n")}\n`;
};
