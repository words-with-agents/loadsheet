// `loadsheet usage query`: a named query, or one SELECT with --sql, over typed tables built from the
// scan cache's Tally and the installed Items of this machine; `loadsheet usage audit`: every named
// query, one after another. Nothing here leaves the machine.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import type { Tally } from "@loadsheet/kit";
import type {
  QueryAnswer,
  QueryRow,
  QuerySection,
  QueryTables,
  Style,
  TallyPart,
} from "@loadsheet/core";
import type { QueryMode, ScanProgress, StoresQueried } from "@loadsheet/kit/node";
import type { LoadTables } from "./sql.ts";
import pkg from "../package.json" with { type: "json" };
import {
  ADAPTER_MODULES,
  answer as print,
  exit,
  argumentError,
  messageOf,
  PROGRESS,
  READER_OPTIONS,
  reader,
  SCAN_WORKER,
  terminalStyle,
  TOOL,
  usageError,
} from "./common.ts";

/** Days a query reads when --since is not given, as the default report's window. */
const DEFAULT_DAYS = 30;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;

const usageText = async () => {
  const { queries, QUERY_TABLES } = await import("@loadsheet/core/queries");
  const schema = QUERY_TABLES.map(
    (table) => `  ${table.name}(${Object.keys(table.columns).join(", ")})`,
  ).join("\n");
  return `loadsheet ${pkg.version}
Answers a question about this machine's usage history from loadsheet's scan cache.

Usage: loadsheet usage thread <match> [options]  One thread's cost, tokens, subagents and tools
       loadsheet usage query                     List the named queries
       loadsheet usage query <id> [options]      Run one
       loadsheet usage query --sql "<select>"    Run one SELECT over the tables (experimental)
       loadsheet usage audit [options]           Run every named query, each with its join coverage

Named queries: ${queries.map((query) => query.id).join(", ")}.

Options:
  --since <YYYY-MM-DD>     First day to read, UTC (default ${DEFAULT_DAYS} days ago)
  --until <YYYY-MM-DD>     Last day to read, UTC (default today)
  --split-at <YYYY-MM-DD>  Count the days before it and from it apart, such as the day of a change
  --harness <id>           Only this harness, repeatable
  --sql "<select>"         One read-only SELECT over the tables below, in an in-memory database.
                           Requires node:sqlite with setAuthorizer (for example, Node 24.10+).
                           Experimental: tables and columns may change in any release
  --json                   Print the answer as JSON
  --no-cache               Read every transcript in full and write no cache
  --full                   Lift the output budget
  -h, --help               Print this help

Tables (days are UTC; tokens are counted on the day of the request, runs on the day of their first
request, wakes on the day they were written, pulls on the day they were opened, and sessions, skill
calls and first turns on the day the session started; project is as the transcript has it):
${schema}

thread_tokens is one conversation's tokens a day (id is the thread's hash, agent the subagent's,
null for the main one), with usd; thread_tools its tool calls and how many errored; thread_compactions its compactions;
thread_links the host's thread of a session and the one that opened it; titles each thread's title.
\`loadsheet usage thread --help\` names a thread by id, id prefix or title.

Every answer says how much of each join found its other side.
`;
};

const fail: (message: string) => never = usageError("loadsheet usage query");

const dayOf = (date: Date) => date.toISOString().slice(0, 10);
const daysBefore = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
const daysFrom = (since: string, until: string) =>
  Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86_400_000) +
  1;

const dayFlag = (name: string, value: string | undefined) => {
  if (value === undefined) return undefined;
  const date = new Date(`${value}T00:00:00Z`);
  if (!DAY.test(value) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    fail(`--${name} takes a day as YYYY-MM-DD, got ${value}`);
  return value;
};

/**
 * The SQL result as one table in the same style as a named query's.
 * @internal
 */
export const sqlAnswer = (columns: string[], rows: (string | number | null)[][]): QueryAnswer => {
  const fields = columns.map((label, index) => ({ key: String(index), label }));
  const section: QuerySection = {
    title: "Result",
    columns: fields,
    rows: rows.map((row) => {
      const result: QueryRow = {};
      for (let i = 0; i < fields.length; i++) result[fields[i]!.key] = row[i]!;
      return result;
    }),
  };
  return { sections: [section], coverage: [], notes: [`${rows.length} rows`] };
};

const THREAD_OPTIONS = {
  since: { type: "string" },
  until: { type: "string" },
  harness: { type: "string", multiple: true },
  json: { type: "boolean" },
  ...READER_OPTIONS,
  full: { type: "boolean" },
  "no-cache": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

const OPTIONS = {
  ...THREAD_OPTIONS,
  "split-at": { type: "string" },
  sql: { type: "string" },
} as const;

const parse = (argv: string[]) => {
  try {
    return parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (error) {
    return fail(argumentError(error));
  }
};

type Values = ReturnType<typeof parse>["values"];
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The scan already folded each tally. Only a change of project can make two rows coincide.
 * @internal
 */
export const queryTally = (
  tally: Tally,
  splitRecordedProject: typeof import("@loadsheet/kit").splitRecordedProject,
  sumTallies: typeof import("@loadsheet/kit").sumTallies,
  only: ReadonlySet<keyof QueryTables>,
): Tally => {
  const repositories = new Map<string, string | undefined>();
  const recordedNames = <Cell extends { project: string }>(
    table: keyof QueryTables,
    cells: Cell[] | undefined,
  ) => {
    if (!cells || !only.has(table)) return;
    let renamed: Cell[] | undefined;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]!;
      if (!repositories.has(cell.project))
        repositories.set(cell.project, splitRecordedProject(cell.project)?.repo);
      const repo = repositories.get(cell.project);
      if (repo === undefined) continue;
      renamed ??= cells.slice();
      renamed[i] = { ...cell, project: repo };
    }
    return renamed;
  };
  const { usage } = tally;
  const sessions = recordedNames("conversations", usage?.sessions);
  const tokens = recordedNames("tokens", usage?.tokens);
  const skills = recordedNames("skillCalls", usage?.skills);
  const spend = recordedNames("runs", tally.spend);
  const threadTokens = recordedNames("threadTokens", tally.threadTokens);
  const firsts = recordedNames("firstTurns", tally.firsts);
  const wakes = recordedNames("wakes", tally.wakes);
  if (!sessions && !tokens && !skills && !spend && !threadTokens && !firsts && !wakes) return tally;

  // Spend and thread tokens are sorted by thread id before project. Only neighboring
  // checkouts of the same thread can merge or change order. First turns key on id alone.
  const multipleProjects = (rows: readonly { id: string; project: string }[]) =>
    rows.some(
      (row, i) => i > 0 && row.id === rows[i - 1]!.id && row.project !== rows[i - 1]!.project,
    );
  const merged = sumTallies([
    {
      sessions: [],
      cells: [],
      versions: [],
      usage: { sessions: sessions ?? [], tokens: tokens ?? [], skills },
      spend: spend && multipleProjects(tally.spend!) ? spend : undefined,
      threadTokens:
        threadTokens && multipleProjects(tally.threadTokens!) ? threadTokens : undefined,
      wakes,
    },
  ]);
  return {
    ...tally,
    ...(usage && {
      usage: {
        ...usage,
        ...(sessions && { sessions: merged.usage!.sessions }),
        ...(tokens && { tokens: merged.usage!.tokens }),
        ...(skills && { skills: merged.usage!.skills }),
      },
    }),
    ...(spend && { spend: merged.spend ?? spend }),
    ...(threadTokens && { threadTokens: merged.threadTokens ?? threadTokens }),
    ...(firsts && { firsts }),
    ...(wakes && { wakes: merged.wakes }),
  };
};

const threadTables = new Set<keyof QueryTables>([
  "threadTokens",
  "threadTools",
  "threadCompactions",
  "threadLinks",
  "titles",
  "wakes",
  "pulls",
]);
const auditTables = new Set<keyof QueryTables>([
  "tokens",
  "items",
  "skillCalls",
  "sessions",
  "firstTurns",
  "runs",
  "wakes",
  "pulls",
]);

/** @internal */
export const queryMode = (only: ReadonlySet<keyof QueryTables>): QueryMode => {
  if (only.has("firstTurns"))
    return [...only].every((key) => auditTables.has(key)) ? "audit" : "all";
  if (only.has("threadTokens") || only.has("threadTools") || only.has("threadCompactions"))
    return [...only].every((key) => threadTables.has(key)) ? "thread" : "all";
  return only.has("runs") || only.has("wakes") ? "rules" : "none";
};

/**
 * The transcript tallies, stored titles and linked pull requests as typed tables for `range`, from
 * the sessions that changed in the last `days` days. SQL can ask for every title, and a call
 * is in `skill_calls` when any session on the machine listed its skill.
 */
async function scanTables(
  values: Values,
  range: { since: string; until: string; includeAllThreadLinks?: boolean },
  days: number,
  only: ReadonlySet<keyof QueryTables>,
  now: Date,
  allTitles = false,
): Promise<QueryTables> {
  const [
    { splitRecordedProject, sumTallies },
    { namedItems, queryTables },
    { harnesses, hostLineage, hostPullStores, hostTitles, paseo, pi, sessionDrivers },
    { scanMachine },
  ] = await Promise.all([
    import("@loadsheet/kit"),
    import("@loadsheet/core/queries"),
    import("@loadsheet/harnesses"),
    import("@loadsheet/kit/node"),
  ]);
  const selected = harnesses.filter(({ id }) => !values.harness || values.harness.includes(id));
  const reads = (...tables: (keyof QueryTables)[]) => tables.some((table) => only.has(table));
  const queries = queryMode(only);
  const via = reads(
    "runs",
    "firstTurns",
    "wakes",
    "threadTokens",
    "tokens",
    "conversations",
    "sessions",
    "skillCalls",
  );
  const titles = only.has("titles");
  const transcripts = queries !== "none" || via || titles;
  // Host drivers attribute Pi transcripts. Paseo can attribute other harnesses too.
  const piSessions =
    via &&
    selected.includes(pi) &&
    pi.machine
      .roots({
        home: homedir(),
        env: process.env,
        cwd: process.cwd(),
        pathStyle: process.platform === "win32" ? "win32" : "posix",
      })
      .some(existsSync);
  let parts: (TallyPart & { tally: Tally })[];
  let stores: StoresQueried;
  const progress = reader.progress(PROGRESS);
  // The cache is shared with every other command: the same tool, so the same cached tallies.
  const options = {
    days,
    now,
    tool: TOOL,
    adapterModules: ADAPTER_MODULES,
    onProgress: (read: ScanProgress) => progress.update(read),
    worker: SCAN_WORKER,
    storeWorker: SCAN_WORKER,
    ...(values["no-cache"] ? { cacheDir: false as const } : {}),
  };
  /** Whether a skill called in `range` has no name yet, which an older session's listing may give. */
  const unnamedSkill = (part: TallyPart) => {
    const named = namedItems(part);
    return part.tally.usage?.skills?.some(
      ({ harness, day, item }) =>
        (values.harness?.includes(harness) ?? true) &&
        day >= range.since &&
        day <= range.until &&
        !named.has(item),
    );
  };
  try {
    ({ parts, stores } = await scanMachine({
      ...options,
      harnesses: selected,
      talliesOnly: { items: reads("items", "skillCalls"), transcripts, titles },
      queries,
      drivers: !via ? [] : piSessions ? sessionDrivers : [paseo],
      stores: [
        ...(titles ? hostTitles : []),
        ...(only.has("pulls") ? hostPullStores : []),
        ...(only.has("threadLinks") ? hostLineage : []),
      ],
      // A day more than asked, for a disk whose file times are local or a clock set back since.
      ...(allTitles ? {} : { transcriptDays: days + 1 }),
    }));
    const unnamed = allTitles || !only.has("skillCalls") ? [] : parts.filter(unnamedSkill);
    // Only the names are missing, so no driver or shared store is read again.
    if (unnamed.length) {
      const older = await scanMachine({
        ...options,
        harnesses: selected.filter(({ id }) => unnamed.some(({ harness }) => harness === id)),
        talliesOnly: { items: false, transcripts: true, titles: false },
        queries: "none",
      });
      for (const { harness, tally } of older.parts) {
        const part = unnamed.find((each) => each.harness === harness);
        if (part && tally.listedSkills)
          part.tally = { ...part.tally, listedSkills: tally.listedSkills };
      }
    }
  } catch (error) {
    progress.stop();
    exit(`Cannot scan this machine: ${messageOf(error)}`, 1);
  }
  progress.stop();
  return queryTables(
    parts.map((part) =>
      part.harness === "codex"
        ? { ...part, tally: queryTally(part.tally, splitRecordedProject, sumTallies, only) }
        : part,
    ),
    { ...range, ...(values.harness ? { harnesses: values.harness } : {}) },
    stores,
    only,
  );
}

async function printSql(
  load: LoadTables,
  sql: string,
  range: { since: string; until: string },
  style: Style | undefined,
): Promise<number> {
  const [{ renderQuery }, { runSql, SqlError }] = await Promise.all([
    import("@loadsheet/core/queries"),
    import("./sql.ts"),
  ]);
  let result;
  try {
    result = await runSql(sql, load);
  } catch (error) {
    if (!(error instanceof SqlError)) throw error;
    exit(`--sql: ${error.message}`);
  }
  if (reader.profile.format === "json")
    return print(json({ experimental: true, range, ...result }));
  const answer = sqlAnswer(result.columns, result.rows);
  return print(
    renderQuery(
      { id: "sql", title: "SQL (experimental)", why: "", when: "", related: [], run: () => answer },
      answer,
      {
        tool: `loadsheet ${pkg.version}`,
        range: `${range.since} to ${range.until}`,
        layout: "full",
      },
      style,
    ),
  );
}

/** `audit` runs every named query in turn, from one scan, and takes no id or --sql. */
export async function run(argv: string[], { audit = false } = {}): Promise<void> {
  const { values, positionals } = parse(argv);
  if (values.help) {
    process.exitCode = print(await usageText());
    return;
  }
  const style = terminalStyle();

  if (audit && positionals.length) fail("usage audit runs every named query; it takes no id");
  if (audit && values.sql !== undefined)
    fail("usage audit runs the named queries; --sql is for usage query");
  if (positionals.length > 1) fail(`Expected at most one query id, got ${positionals.length}`);
  const [id] = positionals;
  if (id !== undefined && values.sql !== undefined) fail("Give a query id or --sql, not both");
  if (values.sql !== undefined && values["split-at"] !== undefined)
    fail("--split-at is for a named query; with --sql, compare days in the SELECT");
  const { findQuery, queries, renderQuery, renderQueryList } =
    await import("@loadsheet/core/queries");
  if (!audit && id === undefined && values.sql === undefined) {
    process.exitCode = print(
      reader.profile.format === "json"
        ? json(
            queries.map(({ id, title, why, when, related }) => ({ id, title, why, when, related })),
          )
        : renderQueryList(queries, style),
    );
    return;
  }
  const query = id === undefined ? undefined : findQuery(id);
  if (id !== undefined && !query)
    fail(`Unknown query ${id}; the named queries are ${queries.map((each) => each.id).join(", ")}`);
  if (values.harness?.length) {
    const { harnesses } = await import("@loadsheet/harnesses");
    for (const harness of values.harness)
      if (!harnesses.some((each) => each.id === harness)) fail(`Unknown harness ${harness}`);
  }

  const now = new Date();
  const currentDay = dayOf(now);
  const until = dayFlag("until", values.until) ?? currentDay;
  const since = dayFlag("since", values.since) ?? daysBefore(until, DEFAULT_DAYS - 1);
  const splitAt = dayFlag("split-at", values["split-at"]);
  if (since > until) fail(`--since ${since} is after --until ${until}`);
  const range = { since, until };
  const days = Math.max(1, daysFrom(since, currentDay));
  if (values.sql !== undefined) {
    const load: LoadTables = (only) =>
      scanTables(values, range, days, only, now, only.has("titles"));
    process.exitCode = await printSql(load, values.sql, range, style);
    return;
  }

  const selected = audit ? queries : query ? [query] : [];
  const only = new Set(selected.flatMap((each) => [...each.tables]));
  const tables = await scanTables(values, range, days, only, now);
  const split = splitAt ? { splitAt } : {};
  const meta = { tool: `loadsheet ${pkg.version}`, range: `${since} to ${until}` };
  const answers = selected.map((each) => ({
    query: each,
    answer: each.run(tables, split),
  }));
  if (reader.profile.format === "json") {
    process.exitCode = print(
      audit
        ? json({
            range,
            ...split,
            queries: answers.map(({ query, answer }) => ({ query: query.id, ...answer })),
          })
        : answers
            .map(({ query, answer }) => json({ query: query.id, range, ...split, ...answer }))
            .join(""),
    );
    return;
  }
  process.exitCode = print(
    answers.map(({ query, answer }) => renderQuery(query, answer, meta, style)).join("\n"),
  );
}

const threadUsage = `loadsheet ${pkg.version}
One thread's cost, tokens by model, time, subagents and tool calls, on this machine.

Usage: loadsheet usage thread <match> [options]

<match> names the thread: a session id as its harness writes it (it is hashed here, never stored),
an id prefix of at least 6 characters as \`--sql\` shows it in thread_tokens.id, or part of its
title, in any case. No match, or several, lists what was found and exits 1.

Options:
  --since <YYYY-MM-DD>     First day to read, UTC (default ${DEFAULT_DAYS} days ago)
  --until <YYYY-MM-DD>     Last day to read, UTC (default today)
  --harness <id>           Only this harness, repeatable
  --json                   Print the answer as JSON
  --no-cache               Read every transcript in full and write no cache
  --full                   List every subagent and tool
  -h, --help               Print this help

Only the days from --since to --until count, so a thread older than that shows part of its spend.
`;

/** `usage thread <match>`: one thread's stats, from the same scan as `usage query`. */
export async function runThread(argv: string[]): Promise<void> {
  const failThread: (message: string) => never = usageError("loadsheet usage thread");
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: THREAD_OPTIONS });
  } catch (error) {
    return failThread(argumentError(error));
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.exitCode = print(threadUsage);
    return;
  }
  if (positionals.length !== 1)
    failThread("Give one thread to match: an id, an id prefix or part of its title");
  const [match] = positionals as [string];
  if (values.harness?.length) {
    const { harnesses } = await import("@loadsheet/harnesses");
    for (const harness of values.harness)
      if (!harnesses.some((each) => each.id === harness)) failThread(`Unknown harness ${harness}`);
  }
  const now = new Date();
  const currentDay = dayOf(now);
  const until = dayFlag("until", values.until) ?? currentDay;
  const since = dayFlag("since", values.since) ?? daysBefore(until, DEFAULT_DAYS - 1);
  if (since > until) failThread(`--since ${since} is after --until ${until}`);
  const range = { since, until };
  const [
    tables,
    { threadHash },
    { candidatesAnswer, findThreads, renderQuery, threadAnswer, threadStats },
  ] = await Promise.all([
    scanTables(
      values,
      { ...range, includeAllThreadLinks: true },
      Math.max(1, daysFrom(since, currentDay)),
      threadTables,
      now,
    ),
    import("@loadsheet/kit"),
    import("@loadsheet/core/queries"),
  ]);

  const found = findThreads(tables, { hash: threadHash(match), text: match });
  const meta = { tool: `loadsheet ${pkg.version}`, range: `${since} to ${until}` };
  const render = (title: string, answer: QueryAnswer) =>
    renderQuery(
      { id: "thread", title, why: "", when: "", related: [], run: () => answer },
      answer,
      meta,
      terminalStyle(),
    );
  if (found.length === 0)
    exit(`No thread matches that between ${since} and ${until}. Try a wider --since.`, 1);
  if (found.length > 1) {
    const listed = found.slice(0, 20);
    const more = found.length - listed.length;
    process.exitCode =
      print(
        reader.profile.format === "json"
          ? json({ range, matches: listed })
          : render(`${found.length} threads match`, candidatesAnswer(listed, more)),
      ) || 1;
    return;
  }
  const stats = threadStats(tables, found[0]!);
  const full = values.full === true;
  process.exitCode = print(
    reader.profile.format === "json"
      ? json({ range, ...stats })
      : render(stats.title ?? "Thread", threadAnswer(stats, full)),
  );
}
