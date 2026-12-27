// `loadsheet usage thread`: one thread's tokens, cost, subagents and tool calls, read from the
// query tables. Not a named query: it takes a thread, not a question.
import { compare, fit, pad } from "../common.ts";
import { tokens as tokenText } from "../usage-view.ts";
import type { QueryAnswer, QueryRow } from "./query.ts";
import type { QueryTables, ThreadLinkRow, ThreadTokenRow } from "./tables.ts";

/** Subagents and tools `usage thread` lists before "n more", and with `--full`, all. */
const TOP_SUBAGENTS = 10;
const TOP_TOOLS = 15;

/** A thread a `<match>` found, with what it spent in the range. */
export interface ThreadCandidate {
  harness: string;
  id: string;
  title: string | null;
  project: string;
  requests: number;
  usd: number;
  /** Last request, in whole seconds since the epoch. */
  last: number;
}

/**
 * The threads with tokens in the tables that `match` names: `hash` is `threadHash` of what the
 * user typed, so a native session id matches; else an id prefix of at least 6 characters, else a
 * case-insensitive substring of the title. The heaviest first.
 */
export const findThreads = (
  tables: Pick<QueryTables, "threadTokens" | "titles">,
  match: { hash: string; text: string },
): ThreadCandidate[] => {
  const text = match.text.toLowerCase();
  const threads = new Map<string, Map<string, ThreadCandidate>>();
  const found: ThreadCandidate[] = [];
  const add = (row: ThreadTokenRow, title: string | null = null) => {
    const { harness, id, project } = row;
    let byId = threads.get(harness);
    if (!byId) threads.set(harness, (byId = new Map()));
    let thread = byId.get(id);
    if (!thread) {
      thread = { harness, id, title, project, requests: 0, usd: 0, last: 0 };
      byId.set(id, thread);
      found.push(thread);
    }
    thread.requests += row.requests;
    thread.usd += row.usd ?? 0;
    thread.last = Math.max(thread.last, row.last);
  };

  for (const row of tables.threadTokens) if (row.id === match.hash) add(row);
  const exact = found.length > 0;
  if (!exact && text.length >= 6) {
    for (const row of tables.threadTokens) if (row.id.startsWith(text)) add(row);
  }
  if (found.length) {
    for (const row of tables.titles) {
      if (exact && row.id !== match.hash) continue;
      const thread = threads.get(row.harness)?.get(row.id);
      if (thread) thread.title = row.title;
    }
  } else {
    const titles = new Map<string, Map<string, string>>();
    for (const { harness, id, title } of tables.titles) {
      let byId = titles.get(harness);
      if (title.toLowerCase().includes(text)) {
        if (!byId) titles.set(harness, (byId = new Map()));
        byId.set(id, title);
      } else {
        // The last title for a thread wins, even if it no longer matches.
        byId?.delete(id);
      }
    }
    if (!titles.size) return [];
    for (const row of tables.threadTokens) {
      const title = titles.get(row.harness)?.get(row.id);
      if (title !== undefined) add(row, title);
    }
  }
  return found.sort((a, b) => b.usd - a.usd || compare(a.id, b.id));
};

/** The sums of a set of token rows. */
interface Sums {
  requests: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  activeSeconds: number;
  usd: number;
  /** Requests of a model with no list price, left out of `usd`. */
  unpriced: number;
}

const sumRows = (rows: readonly ThreadTokenRow[]): Sums => {
  const sums: Sums = {
    requests: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    activeSeconds: 0,
    usd: 0,
    unpriced: 0,
  };
  for (const row of rows) {
    sums.requests += row.requests;
    sums.input += row.input;
    sums.output += row.output;
    sums.reasoning += row.reasoning;
    sums.cacheRead += row.cacheRead;
    sums.cacheWrite += row.cacheWrite;
    sums.activeSeconds += row.activeSeconds;
    if (row.usd === null) sums.unpriced += row.requests;
    else sums.usd += row.usd;
  }
  return sums;
};

const append = <T>(groups: Map<string, T[]>, key: string, item: T) => {
  const group = groups.get(key);
  if (group) group.push(item);
  else groups.set(key, [item]);
};

const groupBy = <T>(items: readonly T[], key: (item: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const item of items) append(groups, key(item), item);
  return groups;
};

const span = (rows: readonly ThreadTokenRow[]) => {
  let first = Infinity;
  let last = -Infinity;
  for (const row of rows) {
    first = Math.min(first, row.first);
    last = Math.max(last, row.last);
  }
  return { first, last };
};

/** A host thread another one opened, with what its sessions spent in the range. */
interface Delegate extends Sums {
  /** Its representative session's harness and key. */
  harness: string;
  id: string;
  idKind: "session" | "agent";
  title: string | null;
  relation: string;
  /** How many threads sit between it and the one asked about: 1 for a direct child. */
  depth: number;
  models: string[];
}

const titleOf = (tables: QueryTables, { harness, id }: { harness: string; id: string }) =>
  tables.titles.find((row) => row.harness === harness && row.id === id)?.title;

/**
 * The host subagent threads this thread opened, and the ones they opened, each with the tokens of its
 * sessions and their subagents. A thread is the sessions `thread_links` gives one `thread`.
 */
const delegatesOf = (
  tables: QueryTables,
  thread: { harness: string; id: string },
  countedRows: Set<ThreadTokenRow>,
): Delegate[] => {
  const own = tables.threadLinks.find(
    (link) => link.harness === thread.harness && link.id === thread.id,
  );
  if (!own) return [];
  const byThread = new Map<string, ThreadLinkRow[]>();
  const children = new Map<string, Map<string, string | null>>();
  for (const link of tables.threadLinks) {
    append(byThread, link.thread, link);
    if (link.opener === null || link.relation !== "subagent") continue;
    let opened = children.get(link.opener);
    if (!opened) children.set(link.opener, (opened = new Map()));
    opened.set(link.thread, opened.get(link.thread) ?? link.title);
  }
  if (!children.has(own.thread)) return [];
  const byHarness = new Map<
    string,
    {
      needed: Set<string>;
      sessions: Map<string, ThreadTokenRow[]>;
      agents: Map<string, ThreadTokenRow[]>;
    }
  >();
  const descendants: { sessions: ThreadLinkRow[]; title: string | null; depth: number }[] = [];
  const seen = new Set([own.thread]);
  let level = [own.thread];
  for (let depth = 1; level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const parent of level) {
      const opened = children.get(parent);
      if (!opened) continue;
      for (const [child, title] of opened) {
        if (seen.has(child)) continue;
        seen.add(child);
        next.push(child);
        const sessions = byThread.get(child)!;
        for (const { harness, id } of sessions) {
          let index = byHarness.get(harness);
          if (!index) {
            index = { needed: new Set(), sessions: new Map(), agents: new Map() };
            byHarness.set(harness, index);
          }
          index.needed.add(id);
        }
        descendants.push({ sessions, depth, title });
      }
    }
    level = next;
  }

  // A native subagent can also be a linked session. Keep both matches until we resolve it.
  for (const row of tables.threadTokens) {
    const index = byHarness.get(row.harness);
    if (!index) continue;
    if (index.needed.has(row.id)) append(index.sessions, row.id, row);
    if (row.agent !== null && index.needed.has(row.agent)) append(index.agents, row.agent, row);
  }
  const delegates: Delegate[] = [];
  const targets: { link: ThreadLinkRow; delegate: Delegate }[] = [];
  type Match = { link: ThreadLinkRow; idKind: Delegate["idKind"]; rows: ThreadTokenRow[] };
  for (const { sessions, depth, title } of descendants) {
    const matching: Match[] = [];
    for (const link of sessions) {
      const index = byHarness.get(link.harness)!;
      const agents = index.agents.get(link.id);
      const rows = agents ?? index.sessions.get(link.id);
      if (rows) matching.push({ link, idKind: agents ? "agent" : "session", rows });
    }
    const primary = matching.find(({ idKind }) => idKind === "session") ?? matching[0];
    if (!primary) continue;
    const rows = matching.length === 1 ? primary.rows : matching.flatMap((match) => match.rows);
    const before = countedRows.size;
    const model = rows[0]!.model;
    let models: Set<string> | undefined;
    for (const row of rows) {
      countedRows.add(row);
      if (row.model !== model) (models ??= new Set([model])).add(row.model);
    }
    // If every row was new, none can have appeared twice within this delegate.
    const unique = countedRows.size - before === rows.length ? rows : [...new Set(rows)];
    const delegate: Delegate = {
      harness: primary.link.harness,
      id: primary.link.id,
      idKind: primary.idKind,
      title,
      relation: "subagent",
      depth,
      models: models ? [...models].sort() : [model],
      ...sumRows(unique),
    };
    delegates.push(delegate);
    for (const { link } of matching) targets.push({ link, delegate });
  }
  if (targets.length === 0) return [];
  if (targets.length === 1) {
    const { link, delegate } = targets[0]!;
    delegate.title = titleOf(tables, link) ?? delegate.title;
    return delegates;
  }
  const byId = groupBy(targets, ({ link }) => link.id);
  // The first transcript title across all matching sessions wins over the host's title.
  const titled = new Set<Delegate>();
  for (const { id, harness, title } of tables.titles) {
    const matches = byId.get(id);
    if (!matches) continue;
    for (const { link, delegate } of matches) {
      if (link.harness !== harness || titled.has(delegate)) continue;
      delegate.title = title;
      titled.add(delegate);
    }
    if (titled.size === delegates.length) break;
  }
  return delegates.sort((a, b) => a.depth - b.depth || b.usd - a.usd || compare(a.id, b.id));
};

/** One thread's numbers. Times are whole seconds since the epoch. */
export interface ThreadStats {
  harness: string;
  /** The thread's key, a hash of its session id. */
  id: string;
  title: string | null;
  via: string[];
  project: string[];
  first: number;
  last: number;
  wallSeconds: number;
  /** Seconds of work, summed over the main thread and every subagent. */
  activeSeconds: number;
  totals: Sums & {
    /** Cache read of input, cache read and cache write; null with none of them. */
    cacheHitRate: number | null;
  };
  models: (Sums & { thread: "main" | "subagent"; model: string })[];
  subagents: {
    count: number;
    rows: (Sums & {
      agent: string;
      type: string | null;
      models: string[];
      first: number;
      last: number;
    })[];
  };
  tools: {
    total: number;
    main: number;
    subagent: number;
    /** Calls that returned an error, all tools. */
    errors: number;
    errorsTracked: boolean;
    rows: { tool: string; main: number; subagent: number; errors: number }[];
  };
  /** Compactions of the main conversation and subagents, or null when not tracked per thread. */
  compactions: { main: number; subagent: number; manual: number } | null;
  /** host threads this one opened, and theirs, with what they spent; empty for any other thread. */
  delegates: Delegate[];
  /** USD of the thread and delegates, with shared usage counted once. */
  usdWithDelegates: number;
  wakes: Record<string, number>;
  pulls: Record<string, number>;
}

/** The stats of one thread, from the tables built for the range the user asked for. */
export const threadStats = (
  tables: QueryTables,
  thread: { harness: string; id: string },
): ThreadStats => {
  const { harness, id } = thread;
  const rows = tables.threadTokens.filter((row) => row.harness === harness && row.id === id);
  const all = sumRows(rows);
  const { first, last } = span(rows);
  const context = all.input + all.cacheRead + all.cacheWrite;
  const modelRows = groupBy(rows, (row) => `${row.thread} ${row.model}`);
  const agentRows = groupBy(
    rows.filter((row) => row.agent !== null),
    (row) => row.agent!,
  );
  const calls = new Map<string, { main: number; subagent: number; errors: number }>();
  for (const row of tables.threadTools) {
    if (row.harness !== harness || row.id !== id) continue;
    const entry = calls.get(row.tool) ?? { main: 0, subagent: 0, errors: 0 };
    entry[row.agent === null ? "main" : "subagent"] += row.calls;
    entry.errors += row.errors;
    calls.set(row.tool, entry);
  }
  const toolRows = [...calls].map(([tool, entry]) => ({ tool, ...entry }));
  toolRows.sort((a, b) => b.main + b.subagent - a.main - a.subagent || compare(a.tool, b.tool));
  const countedRows = new Set(rows);
  const delegates = delegatesOf(tables, thread, countedRows);
  const compactions = ["claude-code", "codex", "pi"].includes(harness)
    ? { main: 0, subagent: 0, manual: 0 }
    : null;
  if (compactions) {
    for (const row of tables.threadCompactions) {
      if (row.harness !== harness || row.id !== id) continue;
      compactions[row.thread] += row.compactions;
      compactions.manual += row.manual;
    }
  }
  const wakes: Record<string, number> = {};
  for (const row of tables.wakes)
    if (row.harness === harness && row.id === id)
      wakes[row.kind] = (wakes[row.kind] ?? 0) + row.wakes;
  const pulls: Record<string, number> = {};
  for (const row of tables.pulls)
    if (row.harness === harness && row.thread === id)
      pulls[row.state] = (pulls[row.state] ?? 0) + 1;
  return {
    harness,
    id,
    title: titleOf(tables, thread) ?? null,
    via: [...new Set(rows.map((row) => row.via))].sort(),
    project: [...new Set(rows.map((row) => row.project))].sort(),
    first,
    last,
    wallSeconds: last - first,
    activeSeconds: all.activeSeconds,
    totals: { ...all, cacheHitRate: context ? all.cacheRead / context : null },
    models: [...modelRows.values()]
      .map((group) => ({ thread: group[0]!.thread, model: group[0]!.model, ...sumRows(group) }))
      .sort((a, b) => compare(a.thread, b.thread) || b.usd - a.usd || compare(a.model, b.model)),
    subagents: {
      count: agentRows.size,
      rows: [...agentRows]
        .map(([agent, group]) => ({
          agent,
          type: group.find((row) => row.agentType !== null)?.agentType ?? null,
          models: [...new Set(group.map((row) => row.model))].sort(),
          ...span(group),
          ...sumRows(group),
        }))
        .sort((a, b) => b.usd - a.usd || compare(a.agent, b.agent)),
    },
    tools: {
      total: toolRows.reduce((sum, row) => sum + row.main + row.subagent, 0),
      main: toolRows.reduce((sum, row) => sum + row.main, 0),
      subagent: toolRows.reduce((sum, row) => sum + row.subagent, 0),
      errors: toolRows.reduce((sum, row) => sum + row.errors, 0),
      errorsTracked: harness === "claude-code",
      rows: toolRows,
    },
    compactions,
    delegates,
    usdWithDelegates: [...countedRows].reduce((sum, row) => sum + (row.usd ?? 0), 0),
    wakes,
    pulls,
  };
};

/** `2026-12-03 10:04Z`. */
const utc = (seconds: number) =>
  `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")}Z`;

/** `1d 2h`, `3h 5m`, `4m 12s`. */
const duration = (seconds: number) => {
  const total = Math.round(seconds);
  const [d, h, m, s] = [
    Math.floor(total / 86_400),
    Math.floor((total % 86_400) / 3600),
    Math.floor((total % 3600) / 60),
    total % 60,
  ];
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${pad(m)}m`;
  return m > 0 ? `${m}m ${pad(s)}s` : `${s}s`;
};

const usdText = (value: number) =>
  value >= 100 ? `$${Math.round(value)}` : `$${value.toFixed(2)}`;
const shortModel = (model: string) => model.replace(/^claude-/u, "");

const compactionsText = ({ main, subagent, manual }: NonNullable<ThreadStats["compactions"]>) =>
  `${main} main, ${subagent} in subagents, ${manual} manual`;

const row = (name: string, values: Record<string, string | number | null>): QueryRow => ({
  name,
  ...values,
});

/** The tables `loadsheet usage thread` prints, as a query answer `renderQuery` writes. */
export const threadAnswer = (stats: ThreadStats, full: boolean): QueryAnswer => {
  const { totals } = stats;
  const sections: QueryAnswer["sections"] = [
    {
      title: "Thread",
      columns: [
        { key: "name", label: "" },
        { key: "value", label: "" },
      ],
      rows: [
        row("Harness", { value: stats.harness }),
        row("Via", { value: stats.via.join(", ") }),
        row("Project", { value: stats.project.join(", ") }),
        row("First request", { value: utc(stats.first) }),
        row("Last request", { value: utc(stats.last) }),
        row("Wall span", { value: duration(stats.wallSeconds) }),
        row("Active time", { value: duration(stats.activeSeconds) }),
        row("Compactions", {
          value: stats.compactions ? compactionsText(stats.compactions) : "Not tracked",
        }),
      ],
    },
    {
      title: "Totals",
      columns: [
        { key: "name", label: "" },
        { key: "value", label: "" },
      ],
      rows: [
        row("Requests", { value: totals.requests.toLocaleString("en-US") }),
        row("Input tokens", { value: tokenText(totals.input) }),
        row("Output tokens", { value: tokenText(totals.output) }),
        row("Reasoning tokens", { value: tokenText(totals.reasoning) }),
        row("Cache read tokens", { value: tokenText(totals.cacheRead) }),
        row("Cache write tokens", { value: tokenText(totals.cacheWrite) }),
        row("Cache hit rate", {
          value: totals.cacheHitRate === null ? "–" : `${(totals.cacheHitRate * 100).toFixed(1)}%`,
        }),
        row("USD at list prices", { value: usdText(totals.usd) }),
        ...(stats.delegates.length
          ? [row("USD with delegates", { value: usdText(stats.usdWithDelegates) })]
          : []),
      ],
    },
    {
      title: "By model",
      columns: [
        { key: "name", label: "" },
        { key: "requests", label: "requests", format: "count" },
        { key: "output", label: "output", format: "tokens" },
        { key: "cacheRead", label: "cache read", format: "tokens" },
        { key: "active", label: "active" },
        { key: "usd", label: "usd", format: "usd" },
      ],
      rows: stats.models.map((each) =>
        row(`${each.thread} ${shortModel(each.model)}`, {
          requests: each.requests,
          output: each.output,
          cacheRead: each.cacheRead,
          active: duration(each.activeSeconds),
          usd: each.unpriced === each.requests ? null : each.usd,
        }),
      ),
    },
  ];
  const agents = full ? stats.subagents.rows : stats.subagents.rows.slice(0, TOP_SUBAGENTS);
  sections.push({
    title: `Subagents (${stats.subagents.count})`,
    columns: [
      { key: "name", label: "" },
      { key: "model", label: "model" },
      { key: "requests", label: "requests", format: "count" },
      { key: "tokens", label: "tokens", format: "tokens" },
      { key: "span", label: "span" },
      { key: "usd", label: "usd", format: "usd" },
    ],
    rows: agents.map((each) =>
      row(`${each.agent.slice(0, 8)} ${each.type ?? "–"}`, {
        model: each.models.map(shortModel).join(", "),
        requests: each.requests,
        tokens: each.input + each.output + each.cacheRead + each.cacheWrite,
        span: duration(each.last - each.first),
        usd: each.unpriced === each.requests ? null : each.usd,
      }),
    ),
  });
  if (stats.delegates.length)
    sections.push({
      title: `Delegates (${stats.delegates.length})`,
      columns: [
        { key: "name", label: "" },
        { key: "harness", label: "harness" },
        { key: "model", label: "model" },
        { key: "requests", label: "requests", format: "count" },
        { key: "usd", label: "usd", format: "usd" },
      ],
      rows: stats.delegates.map((each) =>
        row(
          `${"  ".repeat(each.depth - 1)}${each.idKind === "agent" ? "agent:" : ""}${each.id.slice(0, 8)} ${each.title ?? "(no title)"}`,
          {
            harness: each.harness,
            model: each.models.map(shortModel).join(", "),
            requests: each.requests,
            usd: each.unpriced === each.requests ? null : each.usd,
          },
        ),
      ),
    });
  const tools = full ? stats.tools.rows : stats.tools.rows.slice(0, TOP_TOOLS);
  sections.push({
    title: `Tools (${stats.tools.total.toLocaleString("en-US")} calls)`,
    keepNames: true,
    columns: [
      { key: "name", label: "" },
      { key: "main", label: "main", format: "count" },
      { key: "subagent", label: "subagents", format: "count" },
      { key: "errors", label: "errors", format: "count" },
    ],
    rows: tools.map((each) =>
      row(each.tool, {
        main: each.main,
        subagent: each.subagent,
        errors: stats.tools.errorsTracked ? each.errors : null,
      }),
    ),
  });
  const linked = [
    ...Object.entries(stats.wakes).map(([kind, count]) => row(`wake: ${kind}`, { count })),
    ...Object.entries(stats.pulls).map(([state, count]) => row(`pull: ${state}`, { count })),
  ];
  if (linked.length)
    sections.push({
      title: "Wakes and pulls",
      columns: [
        { key: "name", label: "" },
        { key: "count", label: "count", format: "count" },
      ],
      rows: linked,
    });
  const notes: string[] = [];
  if (!stats.tools.errorsTracked) notes.push("Tool errors are tracked for Claude Code only.");
  const hidden = stats.subagents.rows.length - agents.length;
  if (hidden > 0) notes.push(`${hidden} more subagents; --full lists all`);
  const hiddenTools = stats.tools.rows.length - tools.length;
  if (hiddenTools > 0) notes.push(`${hiddenTools} more tools; --full lists all`);
  if (totals.unpriced)
    notes.push(`${totals.unpriced} requests of a model with no list price are left out of the USD`);
  return { sections, coverage: [], notes };
};

/** The candidates of an ambiguous `<match>`, as a query answer. */
export const candidatesAnswer = (
  candidates: readonly ThreadCandidate[],
  more = 0,
): QueryAnswer => ({
  sections: [
    {
      title: "Threads",
      columns: [
        { key: "name", label: "" },
        { key: "harness", label: "harness" },
        { key: "project", label: "project" },
        { key: "requests", label: "requests", format: "count" },
        { key: "usd", label: "usd", format: "usd" },
        { key: "last", label: "last active" },
      ],
      rows: candidates.map((each) =>
        row(`${each.id.slice(0, 8)} ${each.title ?? "(no title)"}`, {
          harness: each.harness,
          project: fit(each.project, 20, true),
          requests: each.requests,
          usd: each.usd,
          last: utc(each.last),
        }),
      ),
    },
  ],
  coverage: [],
  notes: [
    ...(more > 0 ? [`${more} more with less spend not shown`] : []),
    "Give a longer match, or an id prefix of at least 6 characters, to pick one.",
  ],
});
