// Codex's state database, `$CODEX_HOME/state_N.sqlite`: one `threads` row per thread, kept after
// its rollout file is deleted. It fills in the threads whose rollouts are gone; a thread whose
// rollout this scan read is skipped through `$native`, the thread ids in rollout names. `N` is
// the schema version Codex names the file by, so kit reads the highest one there.
//
// A gone thread's tokens come from the host's usage cache when it has the rollout
// (`adapter.sessions.usageCache`, bound as `$scanCache`): the host's reading of each request, split as the rollout
// reader splits it, on the day it was made. On the machine this was written on, the cache and the
// rollout reader agreed within 0.25% per day and token kind on the 1,768 rollouts both still had.
// The state database gives a thread its session, via, project and subagent flag, and a spawned
// subagent the thread that opened it; its tokens count in the thread at the root of that chain.
// Its token snapshot is not thread-owned spend: it can include inherited usage or a context
// limit. Its `name` column is the thread's title, which `codexNames` reads for every thread,
// read from a rollout or not.
import {
  activeGap,
  recordedProject,
  repoOfRemote,
  threadHash,
  threadTitle,
  type Place,
  type SqliteStore,
  type StoreFact,
  type StoreRow,
} from "@loadsheet/kit";
import { codexSessionId, codexVia } from "./codex-transcripts.ts";
import { trimSlash } from "./inventory.ts";
import { count, modelName, noTokens, projectOfCwd, utcDay } from "./store-facts.ts";
import { hostAdapters } from "./host-code.ts";

// `source` is a client name such as `vscode`, or JSON such as `{"subagent":...}` for a spawned
// subagent; only the name or the flag leaves SQLite. `json_type` throws on text that is not JSON,
// so it runs only under `json_valid`. A thread is a subagent's as its rollout says:
// spawned, or started with `thread_source` `subagent`, as a host's subagent threads are.
const THREAD = `originator,
  CASE WHEN json_valid(source) THEN NULL ELSE source END AS source,
  CASE WHEN json_valid(source) THEN json_type(source, '$.subagent') IS NOT NULL ELSE 0 END AS spawned,
  thread_source = 'subagent' AS subagentSource,
  git_origin_url AS remote, cwd`;

// The cache's rows for the threads no listed rollout counts: a `start` row per thread, which
// counts as a session only for a thread the state database lacks, and token rows per day and
// model, which take the state database's fields for their thread.
//
// `roots` climbs from each spawned thread to the thread that opened it, and on to that one's, so
// a subagent a subagent opened counts in the thread the user started, as its rollout would have
// it. It stops after `MAX_DEPTH` threads, which also ends a chain that loops.
const MAX_DEPTH = 16;
// The first host that keeps such a cache; whohosts lists one.
const cacheHost = hostAdapters.find((adapter) => adapter.sessions.usageCache)!;
const cache = cacheHost.sessions.usageCache!;

/** A Codex rollout's thread, by the id in its name; the cache keeps no project folder for it. */
const codexCacheFile = (path: string) => {
  const id = codexSessionId(path);
  return id ? { id, session: id, subagent: false, dir: "" } : undefined;
};

const QUERY = `WITH RECURSIVE cached AS MATERIALIZED (SELECT ${cache.columns(["s", "day", "start", "model", "u", "c", "w", "o", "r", "n", "a"])}
FROM json_each($scanCache)),
driven AS MATERIALIZED (
  SELECT json_extract(value, '$.id') AS id, min(json_extract(value, '$.via')) AS via
  FROM json_each($driven) GROUP BY json_extract(value, '$.id')
),
since AS (SELECT strftime('%Y-%m-%d', $since / 1000, 'unixepoch') AS day),
opened AS MATERIALIZED (
  SELECT id, CASE WHEN json_valid(source) THEN json_extract(source, '$.subagent.thread_spawn.parent_thread_id') END AS parent
  FROM threads
),
roots(id, root, hops) AS (
  SELECT id, parent, 1 FROM opened WHERE parent IS NOT NULL
  UNION ALL
  SELECT roots.id, opened.parent, roots.hops + 1 FROM roots JOIN opened ON opened.id = roots.root
  WHERE opened.parent IS NOT NULL AND roots.hops < ${MAX_DEPTH}
),
rooted AS MATERIALIZED (SELECT id, root, max(hops) FROM roots GROUP BY id),
unlisted AS MATERIALIZED (SELECT id, COALESCE(created_at_ms, created_at * 1000) AS at, ${THREAD}
FROM threads
WHERE id NOT IN (SELECT value FROM json_each($native)))
SELECT 'thread' AS kind, at, originator, source, spawned, subagentSource, remote, cwd, NULL AS model,
  NULL AS input, NULL AS cacheRead, NULL AS cacheWrite, NULL AS output, NULL AS reasoning,
  NULL AS requests, NULL AS active, NULL AS threadId, driven.via
FROM unlisted LEFT JOIN driven USING (id) WHERE at >= $since
UNION ALL
SELECT CASE WHEN x.start THEN 'thread' ELSE 'cached' END, x.day, t.originator, t.source, t.spawned,
  t.subagentSource, t.remote, t.cwd, x.model, x.u, x.c, x.w, x.o, x.r, x.n, x.a,
  coalesce(rooted.root, x.s), driven.via
FROM cached x LEFT JOIN unlisted t ON t.id = x.s LEFT JOIN rooted ON rooted.id = x.s
  LEFT JOIN driven ON driven.id = x.s
WHERE x.day >= (SELECT day FROM since) AND (x.start IS NULL OR t.id IS NULL)`;

const rowFacts = (row: StoreRow, place: Place): StoreFact[] => {
  // Epoch milliseconds from the state database, a UTC day from the cache.
  const day = utcDay(row.at);
  if (!day) return [];
  const spawned = count(row.spawned) > 0;
  const remote = typeof row.remote === "string" ? repoOfRemote(row.remote) : undefined;
  const base = {
    day,
    via: typeof row.via === "string" ? row.via : codexVia(row.originator, row.source, spawned),
    project:
      remote === undefined
        ? projectOfCwd(row.cwd, place)
        : recordedProject(remote, projectOfCwd(row.cwd, place)),
    thread: spawned || count(row.subagentSource) ? "subagent" : "main",
  } as const;
  if (row.kind === "cached") {
    // The cache's input is without what was read from and written to the cache, as the rollout
    // reader counts it.
    const output = count(row.output);
    const tokens = {
      input: count(row.input),
      output,
      reasoning: Math.min(count(row.reasoning), output),
      cacheRead: count(row.cacheRead),
      cacheWrite: count(row.cacheWrite),
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      cacheRewrite: 0,
    };
    if (noTokens(tokens)) return [];
    const activeSeconds = count(row.active);
    return [
      {
        type: "usage-tokens",
        ...base,
        model: modelName(row.model),
        requests: count(row.requests),
        ...tokens,
        ...(activeSeconds ? { activeSeconds } : {}),
        ...(typeof row.threadId === "string" && row.threadId
          ? { threadId: threadHash(row.threadId) }
          : {}),
      },
    ];
  }
  return [{ type: "usage-session", ...base }];
};

/** The threads' titles, as Codex names them in its list of threads. */
const NAMES = `SELECT id, name FROM threads WHERE name IS NOT NULL AND name != ''
ORDER BY coalesce(updated_at_ms, updated_at * 1000), id`;

/**
 * The titles of Codex's threads, from its state database: a store of its own, so a database
 * without the `name` column leaves the backfill read.
 */
export const codexNames = (home: (place: Place) => string): SqliteStore => ({
  kind: "sqlite",
  name: "codex-state-titles",
  titles: true,
  path: (place) => ({ dir: home(place), pattern: /^state_(\d+)\.sqlite$/ }),
  query: NAMES,
  since: "none",
  facts: (rows) =>
    rows.flatMap((row): StoreFact[] => {
      const title = threadTitle(row.name);
      return typeof row.id === "string" && row.id && title
        ? [{ type: "usage-title", threadId: threadHash(row.id), title }]
        : [];
    }),
});

/** Codex's state database under its home, read for the threads whose rollouts are gone. */
export const codexStateDb = (home: (place: Place) => string): SqliteStore => ({
  kind: "sqlite",
  name: "codex-state",
  path: (place) => ({ dir: home(place), pattern: /^state_(\d+)\.sqlite$/ }),
  query: QUERY,
  since: "ms",
  native: "codex",
  driven: "codex",
  supplies: ["codex"],
  inputs: [
    {
      param: "$scanCache",
      path: (place) => cache.locate(cacheHost.paths(trimSlash(place.home)).home),
      open: cache.open,
      read: (document, native) =>
        cache.reduce(document, {
          agent: "codex",
          file: codexCacheFile,
          native,
          gap: activeGap,
        }),
      fallback: (value, place, sinceMs, driven) =>
        cache.standalone(value, sinceMs, "codex").flatMap((row) => {
          const via = typeof row.threadId === "string" ? driven.get(row.threadId) : undefined;
          return rowFacts(via === undefined ? row : { ...row, via }, place);
        }),
    },
  ],
  facts: (rows, place) => rows.flatMap((row) => rowFacts(row, place)),
});
