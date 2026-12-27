// Codex's state database, `$CODEX_HOME/state_N.sqlite`: one `threads` row per thread, kept after
// its rollout file is deleted. It fills in the threads whose rollouts are gone; a thread whose
// rollout this scan read is skipped through `native`, the thread ids in rollout names. `N` is
// the schema version Codex names the file by, so kit reads the highest one there.
//
// A gone thread's tokens come from the host's usage cache when it has the rollout
// (`adapter.sessions.usageCache`, read as `$scanCache`): the host's reading of each request, split as the rollout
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
  threadTitle,
  type Place,
  type StoreFact,
  type StoreRow,
} from "@loadsheet/kit";
import { codexSessionId, codexVia } from "./codex-transcripts.ts";
import { trimSlash } from "./inventory.ts";
import {
  type StreamingStore,
  count,
  lastLookup,
  modelName,
  noTokens,
  projectOfCwd,
  threadHashes,
  utcDay,
} from "./store-facts.ts";
import { hostAdapters } from "./host-code.ts";

// `source` is a client name such as `vscode`, or JSON such as `{"subagent":...}` for a spawned
// subagent; only the name, flag and parent id leave SQLite. `json_type` throws on text that is not JSON,
// so it runs only under `json_valid`. A thread is a subagent's as its rollout says:
// spawned, or started with `thread_source` `subagent`, as a host's subagent threads are.
// OFFSET 0 prevents SQLite from flattening the subquery and repeating json_valid for each column.
const QUERY = `SELECT id, at, originator,
  CASE WHEN vj THEN json_extract(source, '$.subagent.thread_spawn.parent_thread_id') END AS parent,
  CASE WHEN NOT vj AND length(source) BETWEEN 1 AND 64
    AND source NOT GLOB '*[^a-zA-Z0-9_. -]*' AND instr(source, char(0)) = 0
    THEN source END AS source,
  CASE WHEN vj THEN json_type(source, '$.subagent') IS NOT NULL ELSE 0 END AS spawned,
  thread_source = 'subagent' AS subagentSource,
  git_origin_url AS remote, cwd FROM (
    SELECT id, COALESCE(created_at_ms, created_at * 1000) AS at, originator, source,
      json_valid(source) AS vj, thread_source, git_origin_url, cwd FROM threads
    WHERE $hasCache = 1 OR COALESCE(created_at_ms, created_at * 1000) >= $since
    LIMIT -1 OFFSET 0
  )`;

const MAX_DEPTH = 16;
// The first host that keeps such a cache; whohosts lists one.
const cacheHost = hostAdapters.find((adapter) => adapter.sessions.usageCache)!;
const cache = cacheHost.sessions.usageCache!;

/** A Codex rollout's thread, by the id in its name; the cache keeps no project folder for it. */
const codexCacheFile = (path: string) => {
  const id = codexSessionId(path);
  return id ? { id, session: id, subagent: false, dir: "" } : undefined;
};

// With cached usage keep every parent link, even when a rollout counts that thread or it predates the
// window. A cycle, like a deeper tree, stops at exactly the sixteenth parent.
function* joinState(
  rows: Iterable<StoreRow>,
  sinceMs: number,
  native: ReadonlySet<string>,
  driven: ReadonlyMap<string, string>,
  [value]: readonly unknown[],
): Iterable<StoreRow> {
  const standalone = cache.standalone(value, sinceMs, "codex");
  const threads = standalone.length ? new Map<string, StoreRow>() : undefined;
  for (const row of rows) {
    if (typeof row.id !== "string") continue;
    threads?.set(row.id, row);
    if (!native.has(row.id) && Number(row.at) >= sinceMs) {
      const via = driven.get(row.id);
      yield via === undefined ? row : { ...row, via };
    }
  }
  if (!threads) return;
  for (const cached of standalone) {
    const id = cached.threadId;
    if (typeof id !== "string" || native.has(id)) continue;
    const thread = threads.get(id);
    // A cached start counts only if state has no session, even before the window.
    if (cached.kind === "thread" && thread) continue;
    let root: StoreRow[string] = id;
    for (let hop = 0; hop < MAX_DEPTH; hop++) {
      const parent: StoreRow[string] | undefined = threads.get(String(root))?.parent;
      if (parent == null) break;
      root = parent;
    }
    // standalone projects fresh rows. Enrich those, leaving the shared cache input untouched.
    const row: Record<string, StoreRow[string]> = cached;
    row.threadId = root;
    row.via = driven.get(id) ?? null;
    row.originator = thread?.originator ?? null;
    row.source = thread?.source ?? null;
    row.spawned = thread?.spawned ?? null;
    row.subagentSource = thread?.subagentSource ?? null;
    row.remote = thread?.remote ?? null;
    row.cwd = thread?.cwd ?? null;
    yield row;
  }
}

const stateFacts = (rows: Iterable<StoreRow>, place: Place) => {
  const hash = threadHashes();
  const repo = lastLookup(repoOfRemote);
  const facts: StoreFact[] = [];
  for (const row of rows) {
    // Epoch milliseconds from the state database, a UTC day from the cache.
    const day = utcDay(row.at);
    if (!day) continue;
    const spawned = count(row.spawned) > 0;
    const remote = typeof row.remote === "string" ? repo(row.remote) : undefined;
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
      if (noTokens(tokens)) continue;
      const activeSeconds = count(row.active);
      facts.push({
        type: "usage-tokens",
        ...base,
        model: modelName(row.model),
        requests: count(row.requests),
        ...tokens,
        ...(activeSeconds ? { activeSeconds } : {}),
        ...(typeof row.threadId === "string" && row.threadId
          ? { threadId: hash(row.threadId) }
          : {}),
      });
    } else facts.push({ type: "usage-session", ...base });
  }
  return facts;
};

/** The threads' titles, as Codex names them in its list of threads. */
const NAMES = `SELECT id, name FROM threads WHERE name IS NOT NULL AND name != ''
ORDER BY coalesce(updated_at_ms, updated_at * 1000), id`;

/**
 * The titles of Codex's threads, from its state database: a store of its own, so a database
 * without the `name` column leaves the backfill read.
 */
export const codexNames = (home: (place: Place) => string): StreamingStore => ({
  kind: "sqlite",
  stream: true,
  name: "codex-state-titles",
  titles: true,
  path: (place) => ({ dir: home(place), pattern: /^state_(\d+)\.sqlite$/ }),
  query: NAMES,
  since: "none",
  facts: (rows) => {
    const hash = threadHashes();
    const facts: StoreFact[] = [];
    for (const row of rows) {
      const title = threadTitle(row.name);
      if (typeof row.id === "string" && row.id && title)
        facts.push({ type: "usage-title", threadId: hash(row.id), title });
    }
    return facts;
  },
});

/** Codex's state database under its home, read for the threads whose rollouts are gone. */
export const codexStateDb = (
  home: (place: Place) => string,
): StreamingStore & { join: typeof joinState } => ({
  kind: "sqlite",
  stream: true,
  name: "codex-state",
  path: (place) => ({ dir: home(place), pattern: /^state_(\d+)\.sqlite$/ }),
  query: QUERY,
  join: joinState,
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
        stateFacts(joinState([], sinceMs, new Set(), driven, [value]), place),
    },
  ],
  facts: stateFacts,
});
