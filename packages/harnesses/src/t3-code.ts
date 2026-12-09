// T3 Code (`~/.t3/userdata/statev2.sqlite`): the threads of the agents it drives, for the agents
// loadsheet has no reader of its own for, such as Antigravity, and for Claude Code sessions whose
// transcripts are gone. Codex, Grok, Copilot CLI, OpenCode and Pi keep their own sessions, which
// their adapters read. Pi's T3 records attribute its transcripts and backfill missing files;
// the other providers' copies are left out rather than counted twice.
//
// Claude Code deletes old transcripts, and T3 keeps two copies of what they held. Its usage cache
// (`t3-scan-cache.ts`, bound as `$scanCache`) keeps every request of each transcript file it read,
// subagents' included; its database keeps each turn's sum for the sessions it drove, main
// conversations only. For tokens and requests, each file counts from the first source that has
// it: itself when its id is in `$native`, else the cache, else T3's turns
// for a main conversation. When the transcript is gone, turn activity comes from SQLite even
// when the cache supplies the requests and tokens.
// So a session whose main transcript is gone and whose subagents' remain counts each file once.
// A session the cache fills in takes its project, subagent flag and
// compactions from T3's database when T3 drove it, its project from T3's runtime record of the
// resumed session next, else from a T3 project whose folder Claude would have filed it under. Its
// via is `t3-code` when T3 knows it, as Claude Code's own transcripts name T3's sessions, else
// `unknown`.
//
// From T3's turns, a `claudeAgent` provider thread counts when its `nativeThreadRef.nativeId`, the
// Claude session id that names a transcript file, is not listed; one with no id is skipped. Each
// such provider thread is one session: a T3 thread holds several provider threads after a
// provider switch, and only its Claude ones count.
//
// Tokens come from each provider turn's `turnTokenUsage`: what that turn used, so turns sum. The
// thread's `tokenUsage` is the context's size at its last turn, which does not sum, and some
// providers leave it out. `inputTokens` holds `cachedInputTokens` and `cacheCreationTokens`, and
// `outputTokens` holds `reasoningTokens`. T3 records usage once per turn, so a turn counts as one
// request. Subagents, including those whose lineage names only a parent, count under their
// parent; forks count separately. Compactions are `compaction` turn items. A thread's project is
// its worktree, else its project's workspace root.
//
// Each provider turn is a turn, with or without usage, keyed by the day and hour it started; one
// with both stamps is timed, and one whose status is `interrupted` was stopped by the user.
//
// Every value is picked out with `json_extract` in the query, so no message or payload leaves
// SQLite; a thread's id leaves it only to be hashed, as its tokens' thread. `t3Titles` reads the
// threads' titles. The threads are filtered first: the turns' and items' indexes by thread keep the query
// at about 50 ms on a 40 GB database. The Claude provider threads are filtered once, then reach
// their turns through the index by provider thread: on that database, with ~2,700 listed ids and
// ~750 sessions to backfill, about 1 s when its pages are cached and up to 20 s when they are not.
import {
  threadHash,
  threadTitle,
  type DrivenSession,
  type Place,
  type SqliteSessionDriver,
  type SqliteStore,
  type StoreFact,
  type StoreRow,
} from "@loadsheet/kit";
import { trimSlash } from "./inventory.ts";
import { piSessionId, piSessionStarted } from "./pi-transcripts.ts";
import {
  count,
  harnessOf as providerHarness,
  instantOf,
  modelName,
  noTokens,
  projectOfCwd,
  tokensOf,
  utcDay,
} from "./store-facts.ts";
import {
  cachedColumns,
  claudeCacheFile,
  openScanCache,
  reduceScanCache,
  type OpenedScanCache,
  standaloneCacheRows,
  t3ScanCachePath,
} from "./t3-scan-cache.ts";

/** The id under which T3 Code's database is listed in a Coverage when it cannot be read. */
export const T3_CODE = "t3-code";

/** T3 Code's state database. */
export const t3StatePath = (place: Place): string =>
  `${trimSlash(place.home)}/.t3/userdata/statev2.sqlite`;

/** T3's provider ids that are loadsheet harnesses by another name. */
const HARNESS_OF: Readonly<Record<string, string>> = {
  claudeAgent: "claude-code",
  codex: "codex",
  grok: "grok",
  copilot: "copilot",
  opencode: "opencode",
  cursor: "cursor",
  gemini: "gemini",
  pi: "pi",
  kiro: "kiro",
};

/** The providers whose sessions loadsheet reads from the harness's own files. */
const NATIVE = ["claudeAgent", "codex", "grok", "copilot", "opencode", "pi"];
/** T3's provider for Claude Code, whose sessions it keeps after their transcripts are gone. */
const CLAUDE = "claudeAgent";
const NATIVE_LIST = NATIVE.map((provider) => `'${provider}'`).join(", ");

const SUBAGENT_PARENT_ID = `(CASE WHEN coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), 'subagent') = 'subagent'
  THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END)`;
const THREAD = `json_extract(t.payload_json, '$.modelSelection.model') AS model,
  coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
  ${SUBAGENT_PARENT_ID} IS NOT NULL AS subagent`;
const USAGE = (field: string) => `json_extract(pt.payload_json, '$.turnTokenUsage.${field}')`;

export const nativeId = (alias: string) =>
  `json_extract(${alias}.payload_json, '$.nativeThreadRef.nativeId')`;
/** T3's provider column is an instance ID; older records can omit the driver. */
const providerDriver = (alias: string) =>
  `coalesce(json_extract(${alias}.payload_json, '$.nativeThreadRef.driver'),
    json_extract(${alias}.payload_json, '$.driver'), ${alias}.provider)`;
export const isPiProvider = (alias: string) => `(${providerDriver(alias)} = 'pi')`;
const CURRENT_PI = `EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads pi
  WHERE pi.thread_id = t.thread_id AND pi.provider = t.default_provider AND ${isPiProvider("pi")})`;
const NATIVE_ID = nativeId("pth");
/** A T3 thread's id as a usage thread: a subagent's is its parent's. */
const THREAD_ID = `coalesce(${SUBAGENT_PARENT_ID}, t.thread_id)`;
const CLAUDE_THREAD_ID = `coalesce((SELECT ${nativeId("parent")}
  FROM orchestration_v2_projection_provider_threads parent
  WHERE parent.thread_id = ${SUBAGENT_PARENT_ID} AND parent.provider = '${CLAUDE}'
    AND ${nativeId("parent")} IS NOT NULL
  ORDER BY json_extract(parent.payload_json, '$.createdAt') DESC, parent.provider_thread_id DESC
  LIMIT 1), ${NATIVE_ID})`;

/**
 * The Claude session each T3 thread's runtime last resumed, which can be one no provider thread
 * names: `id`, with the T3 `thread_id` and the runtime's payload.
 */
export const RESUMED_SESSIONS = `SELECT json_extract(resume_cursor_json, '$.resume') AS id, thread_id,
  runtime_payload_json
FROM provider_session_runtime
WHERE provider_name = '${CLAUDE}' AND json_valid(resume_cursor_json)`;

/** How Claude Code names a project's folder under `projects/`: every other character is `-`. */
const FOLDER = (path: string) =>
  ["/", ".", "_", " "].reduce((sql, char) => `replace(${sql}, '${char}', '-')`, path);

// The scan cache's rows for the Claude sessions no listed transcript counts (`t3-scan-cache.ts`).
// The Claude provider threads whose transcript this scan did not list, with their T3 thread's
// project and lineage. `known` supplies metadata for cache-backed sessions, and `gone_sessions`
// supplies the sessions SQLite alone fills in. Use the T3 thread's model only for its current provider.
const CLAUDE_CTES = `cached AS MATERIALIZED (SELECT ${cachedColumns(["s", "sub", "dir", "day", "start", "model", "u", "c", "w", "w1h", "rw", "o", "r", "n", "hour", "a"])}
FROM json_each($scanCache)),
claude AS MATERIALIZED (SELECT ${NATIVE_ID} AS id, pth.provider_thread_id, pth.thread_id, pth.provider,
  ${NATIVE_ID} IN (SELECT s FROM cached WHERE sub = 0) AS has_main_cache,
  coalesce(json_extract(pth.payload_json, '$.createdAt'), t.created_at) AS created,
  CASE WHEN t.default_provider = pth.provider
    THEN json_extract(t.payload_json, '$.modelSelection.model') END AS model,
  coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
  ${SUBAGENT_PARENT_ID} IS NOT NULL AS subagent, ${CLAUDE_THREAD_ID} AS usageThreadId
FROM orchestration_v2_projection_provider_threads pth
JOIN orchestration_v2_projection_threads t ON t.thread_id = pth.thread_id
LEFT JOIN projection_projects p ON p.project_id = t.project_id
WHERE pth.provider = '${CLAUDE}' AND ${NATIVE_ID} IS NOT NULL
  AND ${NATIVE_ID} NOT IN (SELECT value FROM json_each($native))),
gone_sessions AS (SELECT g.*,
  row_number() OVER (PARTITION BY id ORDER BY created, provider_thread_id) AS first_row,
  sum((SELECT count(*) FROM orchestration_v2_projection_turn_items ti
    WHERE ti.thread_id = g.thread_id AND ti.type = 'compaction'
      AND ti.provider_thread_id = g.provider_thread_id)) OVER (PARTITION BY id) AS compactions
FROM claude g WHERE NOT g.has_main_cache),
known AS MATERIALIZED (SELECT c.id, min(c.cwd) AS cwd, max(c.subagent) AS subagent,
  min(CASE WHEN c.usageThreadId != c.id THEN c.usageThreadId END) AS parentNativeId,
  sum((SELECT count(*) FROM orchestration_v2_projection_turn_items ti
    WHERE ti.thread_id = c.thread_id AND ti.type = 'compaction'
      AND ti.provider_thread_id = c.provider_thread_id)) AS compactions
FROM claude c WHERE c.id IN (SELECT s FROM cached) GROUP BY c.id),
resumed AS MATERIALIZED (SELECT id, min(json_extract(runtime_payload_json, '$.cwd')) AS cwd
FROM (${RESUMED_SESSIONS} AND json_valid(runtime_payload_json))
GROUP BY 1),
folders AS MATERIALIZED (SELECT ${FOLDER("root")} AS dir, min(root) AS cwd
FROM (SELECT workspace_root AS root FROM projection_projects
  UNION SELECT json_extract(payload_json, '$.worktreePath') FROM orchestration_v2_projection_threads)
WHERE root IS NOT NULL GROUP BY 1),
filled AS (SELECT x.*, k.id IS NOT NULL OR r.id IS NOT NULL AS t3,
  coalesce(k.cwd, r.cwd, f.cwd) AS cwd,
  x.sub OR coalesce(k.subagent, 0) AS subagent, k.compactions,
  coalesce(k.parentNativeId, x.s) AS usageThreadId
FROM cached x LEFT JOIN known k ON k.id = x.s LEFT JOIN resumed r ON r.id = x.s
LEFT JOIN folders f ON f.dir = x.dir
WHERE x.day >= substr($since, 1, 10))`;

// CROSS JOIN keeps the threads as the outer loop, so SQLite filters them by provider first and
// reaches each one's turns through their index by thread.
const QUERY = `WITH ${CLAUDE_CTES}
SELECT 'turn' AS kind, pth.provider AS provider,
  coalesce(pt.completed_at, pt.started_at) AS at, ${THREAD},
  ${USAGE("inputTokens")} AS input, ${USAGE("cachedInputTokens")} AS cacheRead,
  ${USAGE("cacheCreationTokens")} AS cacheWrite, ${USAGE("outputTokens")} AS output,
  ${USAGE("reasoningTokens")} AS reasoning, NULL AS compactions, NULL AS cacheWrite1h,
  NULL AS cacheRewrite, NULL AS requests, 1 AS t3,
  pt.started_at AS startedAt, pt.completed_at AS completedAt, pt.status AS status, NULL AS hour,
  NULL AS active, ${THREAD_ID} AS threadId
FROM orchestration_v2_projection_threads t
CROSS JOIN orchestration_v2_projection_provider_turns pt ON pt.thread_id = t.thread_id
JOIN orchestration_v2_projection_provider_threads pth ON pth.provider_thread_id = pt.provider_thread_id
LEFT JOIN projection_projects p ON p.project_id = t.project_id
WHERE t.default_provider NOT IN (${NATIVE_LIST}) AND pth.provider NOT IN (${NATIVE_LIST})
  AND NOT ${isPiProvider("pth")}
  AND coalesce(pt.completed_at, pt.started_at) >= $since
UNION ALL
SELECT 'thread', t.default_provider, t.created_at, ${THREAD},
  NULL, NULL, NULL, NULL, NULL,
  (SELECT count(*) FROM orchestration_v2_projection_turn_items ti
    WHERE ti.thread_id = t.thread_id AND ti.type = 'compaction'
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads pi
        WHERE pi.provider_thread_id = ti.provider_thread_id AND ${isPiProvider("pi")})), NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL,
  NULL
FROM orchestration_v2_projection_threads t
LEFT JOIN projection_projects p ON p.project_id = t.project_id
WHERE t.default_provider NOT IN (${NATIVE_LIST}) AND t.created_at >= $since AND NOT ${CURRENT_PI}
UNION ALL
SELECT CASE WHEN g.has_main_cache THEN 'activity' ELSE 'turn' END,
  g.provider, coalesce(pt.completed_at, pt.started_at), g.model, g.cwd, g.subagent,
  ${["inputTokens", "cachedInputTokens", "cacheCreationTokens", "outputTokens", "reasoningTokens"].map((field) => `CASE WHEN NOT g.has_main_cache THEN ${USAGE(field)} END`).join(", ")},
  NULL, NULL, NULL, NULL, 1, pt.started_at, pt.completed_at, pt.status, NULL, NULL, g.usageThreadId
FROM claude g
CROSS JOIN orchestration_v2_projection_provider_turns pt ON pt.provider_thread_id = g.provider_thread_id
WHERE coalesce(pt.completed_at, pt.started_at) >= $since
UNION ALL
SELECT 'thread', g.provider, g.created, g.model, g.cwd, g.subagent, NULL, NULL, NULL, NULL, NULL,
  g.compactions, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL
FROM gone_sessions g
WHERE g.first_row = 1 AND g.created >= $since
UNION ALL
SELECT CASE WHEN start THEN 'thread' WHEN hour IS NOT NULL THEN 'hour' ELSE 'cached' END,
  '${CLAUDE}', day, model, cwd, subagent,
  u, c, w, o, r, CASE WHEN start AND NOT sub THEN compactions END, w1h, rw, n, t3, NULL, NULL, NULL, hour, a,
  usageThreadId
FROM filled`;

/** A provider as a harness id: loadsheet's name for it, else its own, lowercased and hyphenated. */
export const harnessOf = (provider: unknown): string | undefined =>
  providerHarness(provider, HARNESS_OF);

/** A row's thread, hashed, for its tokens to count in. */
const threadOf = (row: StoreRow): { threadId?: string } =>
  typeof row.threadId === "string" && row.threadId ? { threadId: threadHash(row.threadId) } : {};

const rowFacts = (row: StoreRow, place: Place): StoreFact[] => {
  const harness = harnessOf(row.provider);
  const day = utcDay(row.at);
  if (!harness || !day) return [];
  const base = {
    harness,
    day,
    via: count(row.t3) ? T3_CODE : "unknown",
    project: projectOfCwd(row.cwd, place),
    thread: count(row.subagent) ? "subagent" : "main",
  } as const;
  if (row.kind === "thread") {
    const facts: StoreFact[] = [{ type: "usage-session", ...base }];
    const compactions = count(row.compactions);
    for (let index = 0; index < compactions; index += 1) {
      facts.push({ type: "compaction", ...base, manual: false, first: index === 0 });
    }
    return facts;
  }
  if (row.kind === "hour") {
    const hour = row.hour;
    if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) return [];
    return [
      {
        type: "usage-hour",
        harness,
        day,
        hour,
        thread: base.thread,
        requests: count(row.requests),
      },
    ];
  }
  if (row.kind === "cached") {
    // The cache's own split: input without the cache, the write's hour part and rewrites apart.
    const cacheWrite = count(row.cacheWrite);
    const cacheWrite1h = Math.min(count(row.cacheWrite1h), cacheWrite);
    const output = count(row.output);
    const tokens = {
      input: count(row.input),
      output,
      reasoning: Math.min(count(row.reasoning), output),
      cacheRead: count(row.cacheRead),
      cacheWrite,
      cacheWrite5m: cacheWrite - cacheWrite1h,
      cacheWrite1h,
      cacheRewrite: Math.min(count(row.cacheRewrite), cacheWrite - cacheWrite1h),
    };
    const requests = count(row.requests);
    if (!requests && noTokens(tokens)) return [];
    const activeSeconds = count(row.active);
    return [
      {
        type: "usage-tokens",
        ...base,
        model: modelName(row.model),
        requests,
        ...tokens,
        ...(activeSeconds ? { activeSeconds } : {}),
        ...threadOf(row),
      },
    ];
  }
  const facts = turnFacts(row, base);
  // A turn T3 has no usage for, such as one that failed before the provider answered.
  if (row.kind === "activity" || (row.input === null && row.output === null)) return facts;
  const tokens = tokensOf({
    input: count(row.input),
    cacheRead: count(row.cacheRead),
    cacheWrite: count(row.cacheWrite),
    output: count(row.output),
    reasoning: count(row.reasoning),
  });
  if (noTokens(tokens)) return facts;
  facts.push({
    type: "usage-tokens",
    ...base,
    model: modelName(row.model),
    requests: 1,
    ...tokens,
    ...threadOf(row),
  });
  const at = instantOf(row.at);
  if (at) {
    facts.push({
      type: "usage-hour",
      harness,
      day: at.day,
      hour: at.hour,
      thread: base.thread,
      requests: 1,
    });
  }
  return facts;
};

/** A provider turn as a turn: started, timed when it says when it ended, maybe interrupted. */
const turnFacts = (
  row: StoreRow,
  base: { harness: string; day: string; via: string; project: string; thread: "main" | "subagent" },
): StoreFact[] => {
  const started = instantOf(row.startedAt);
  const ended = instantOf(row.completedAt);
  const ms =
    started && ended && ended.ms >= started.ms ? Math.round(ended.ms - started.ms) : undefined;
  const facts: StoreFact[] = [
    {
      type: "usage-turn",
      ...base,
      day: started?.day ?? base.day,
      turns: 1,
      ...(row.status === "interrupted" ? { interrupted: 1 } : {}),
      ...(ms === undefined ? {} : { timed: 1, durationMs: ms }),
    },
  ];
  if (started) {
    facts.push({
      type: "usage-hour",
      harness: base.harness,
      day: started.day,
      hour: started.hour,
      thread: base.thread,
      turns: 1,
    });
  }
  return facts;
};

/**
 * T3 Code's database, read for the usage of the agents loadsheet has no reader for, and of the
 * Claude Code sessions whose transcripts are gone.
 */
export const t3Code: SqliteStore & { readonly harness: string } = {
  kind: "sqlite",
  harness: T3_CODE,
  name: "statev2.sqlite",
  native: "claude-code",
  supplies: ["claude-code"],
  path: t3StatePath,
  inputs: [
    {
      param: "$scanCache",
      path: (place) => t3ScanCachePath(trimSlash(place.home)),
      open: openScanCache,
      read: (document, native) =>
        reduceScanCache(document as OpenedScanCache /* what `open` returned */, {
          provider: "claude",
          file: claudeCacheFile,
          native,
          rewrites: true,
          hours: true,
        }),
      fallback: (value, place, sinceMs) =>
        standaloneCacheRows(value, sinceMs).flatMap((row) =>
          rowFacts({ ...row, provider: CLAUDE }, place),
        ),
    },
  ],
  query: QUERY,
  since: "iso",
  facts: (rows, place) => rows.flatMap((row) => rowFacts(row, place)),
};

const piTurnFile = `coalesce(${nativeId("pt")}, pth.file)`;
export const PI_REFS = `pi_threads AS MATERIALIZED (
 SELECT pth.provider_thread_id AS id, pth.thread_id AS app, pth.provider, ${NATIVE_ID} AS file,
   json_extract(pth.payload_json, '$.createdAt') AS created
 FROM orchestration_v2_projection_provider_threads pth WHERE ${isPiProvider("pth")}
), pi_refs AS MATERIALIZED (
 SELECT pth.id, pth.app, pth.file FROM pi_threads pth
 WHERE pth.file IS NOT NULL OR NOT EXISTS (
   SELECT 1 FROM orchestration_v2_projection_provider_turns pt WHERE pt.provider_thread_id = pth.id)
 UNION
 SELECT pth.id, pth.app, ${piTurnFile}
 FROM pi_threads pth CROSS JOIN orchestration_v2_projection_provider_turns pt
   ON pt.provider_thread_id = pth.id
)`;

const PI_TURN_USAGE = (field: string) => `CASE
  WHEN json_type(pt.payload_json, '$.turnTokenUsage') = 'object' THEN ${USAGE(field)}
  ELSE json_extract(pt.payload_json, '$.tokenUsage.${field}') END`;

const PI_SESSIONS = `WITH ${PI_REFS}, metadata AS MATERIALIZED (
 SELECT t.thread_id AS app, t.default_provider, t.created_at, ${THREAD}
 FROM orchestration_v2_projection_threads t
 LEFT JOIN projection_projects p ON p.project_id = t.project_id
 WHERE t.thread_id IN (SELECT app FROM pi_threads) OR t.default_provider = 'pi'
)
SELECT 'thread' AS kind, m.app AS app, ref.file AS file, m.model, m.cwd, m.subagent,
  coalesce(pth.created, m.created_at) AS at,
  (SELECT count(*) FROM orchestration_v2_projection_turn_items ti
   LEFT JOIN orchestration_v2_projection_provider_turns owner
     ON owner.provider_turn_id = ti.provider_turn_id AND owner.provider_thread_id = ref.id
   WHERE ti.thread_id = m.app AND ti.provider_thread_id = ref.id AND ti.type = 'compaction'
     AND CASE WHEN coalesce(${nativeId("owner")}, ${nativeId("ti")}) IS NOT NULL
       THEN coalesce(${nativeId("owner")}, ${nativeId("ti")}) = ref.file
       ELSE (SELECT count(*) FROM pi_refs other WHERE other.id = ref.id) = 1 END) AS compactions,
  NULL AS startedAt, NULL AS completedAt, NULL AS status, NULL AS input, NULL AS cacheRead,
  NULL AS cacheWrite, NULL AS output, NULL AS reasoning, $since AS since, ref.id AS providerThread
FROM metadata m LEFT JOIN pi_refs ref ON ref.app = m.app
LEFT JOIN pi_threads pth ON pth.id = ref.id
WHERE ref.id IS NOT NULL OR m.default_provider = 'pi'
UNION ALL
SELECT 'turn', pth.app, ${piTurnFile},
  coalesce(json_extract(pt.payload_json, '$.model'), json_extract(pt.payload_json, '$.modelSelection.model'),
    CASE WHEN m.default_provider = pth.provider THEN m.model END),
  m.cwd, m.subagent, coalesce(pt.completed_at, pt.started_at),
  NULL, pt.started_at, pt.completed_at, pt.status,
  ${["inputTokens", "cachedInputTokens", "cacheCreationTokens", "outputTokens", "reasoningTokens"].map(PI_TURN_USAGE).join(", ")},
  NULL, pth.id
FROM pi_threads pth CROSS JOIN orchestration_v2_projection_provider_turns pt
  ON pt.provider_thread_id = pth.id
JOIN metadata m ON m.app = pth.app
WHERE coalesce(pt.completed_at, pt.started_at) >= $since
ORDER BY at, app, file`;

/** Attribute native Pi sessions and keep T3's usage when their transcripts are unavailable. */
export const t3Pi: SqliteSessionDriver = {
  kind: "sqlite",
  name: t3Code.name,
  harness: T3_CODE,
  path: t3StatePath,
  query: PI_SESSIONS,
  readRows(rows, place) {
    const sessions = new Map<string, DrivenSession & { facts: StoreFact[] }>();
    const counted = new Set<string>();
    for (const row of rows) {
      if (typeof row.app !== "string") continue;
      const id = typeof row.file === "string" ? piSessionId(row.file) : undefined;
      const key = id
        ? `native:${id}`
        : typeof row.providerThread === "string"
          ? `provider:${row.providerThread}`
          : `app:${row.app}`;
      let session = sessions.get(key);
      if (!session) {
        session = {
          harness: "pi",
          ids: id ? [id] : [],
          via: T3_CODE,
          fallback: "missing-transcript",
          facts: [],
        };
        sessions.set(key, session);
      }
      const at =
        row.kind === "thread" && typeof row.file === "string"
          ? (piSessionStarted(row.file) ?? row.at)
          : row.at;
      if (row.kind === "thread") {
        const start = instantOf(at);
        const since = instantOf(row.since);
        if (!start || (since && start.ms < since.ms)) continue;
        if (counted.has(key)) continue;
        counted.add(key);
      }
      session.facts.push(
        ...rowFacts(
          { ...row, at: at ?? null, provider: "pi", t3: 1, threadId: id ?? row.app },
          place,
        ),
      );
    }
    return [...sessions.values()];
  },
};

/**
 * The sessions a harness keeps of its own, each with the T3 thread (`app`) it is a provider thread
 * of: a Claude Code or Codex provider thread by the session id its transcript names (`id`), a Pi
 * one by the session file T3 records. A T3 thread holds several provider threads after a provider
 * switch, so it has a row for each. Reads `pi_refs`, so `PI_REFS` comes first in the WITH.
 */
export const NATIVE_THREADS = `native_threads AS (
 SELECT ${providerDriver("pth")} AS provider, ${NATIVE_ID} AS id, pth.thread_id AS app
 FROM orchestration_v2_projection_provider_threads pth
 WHERE ${providerDriver("pth")} IN ('${CLAUDE}', 'codex')
   AND ${NATIVE_ID} IS NOT NULL
 UNION
 SELECT 'pi', ref.file, ref.app FROM pi_refs ref WHERE ref.file IS NOT NULL
)`;

// Each T3 thread's title, for the thread its harness keeps: a native session's by the id
// `NATIVE_THREADS` gives it, any other by T3's own thread id, as the usage above keys it. Each
// provider thread of a T3 thread gets the title. The latest thread updated wins where two name the
// same session.
const TITLES = `WITH ${PI_REFS}, ${NATIVE_THREADS}
SELECT n.provider AS provider, n.id AS id, t.title AS title, t.updated_at AS at
FROM native_threads n
JOIN orchestration_v2_projection_threads t ON t.thread_id = n.app
WHERE t.title IS NOT NULL
UNION ALL
SELECT t.default_provider, t.thread_id, t.title, t.updated_at
FROM orchestration_v2_projection_threads t
WHERE t.default_provider NOT IN (${NATIVE_LIST}) AND t.title IS NOT NULL AND NOT ${CURRENT_PI}
  AND ${SUBAGENT_PARENT_ID} IS NULL
ORDER BY at, id`;

export const LINEAGE = (field: string) => `json_extract(t.payload_json, '$.lineage.${field}')`;
const LINEAGE_COLUMNS = `t.thread_id AS thread, t.title AS title, t.updated_at AS at,
  ${LINEAGE("parentThreadId")} AS opener, ${LINEAGE("relationshipToParent")} AS relation`;

// Each session's T3 thread and the thread that opened it, as T3's lineage says: the sessions
// `NATIVE_THREADS` names, then the Claude session a runtime last resumed where no provider thread
// names it. A session a provider thread names comes after one only a runtime resumed, and a thread
// updated later after an earlier one, so the last row of a session is the one to keep.
const LINEAGE_QUERY = `WITH ${PI_REFS}, ${NATIVE_THREADS}
SELECT n.provider AS provider, n.id AS id, 1 AS named, ${LINEAGE_COLUMNS}
FROM native_threads n
JOIN orchestration_v2_projection_threads t ON t.thread_id = n.app
UNION ALL
SELECT '${CLAUDE}', r.id, 0, ${LINEAGE_COLUMNS}
FROM (${RESUMED_SESSIONS}) r
JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
WHERE r.id IS NOT NULL
ORDER BY named, at, id`;

/**
 * Which T3 Code thread each session belongs to and which thread opened it, as hashes, with the
 * thread's title: what `loadsheet usage thread` rolls a thread's delegates up by. It names threads only.
 */
export const t3Lineage: SqliteStore & { readonly harness: string } = {
  kind: "sqlite",
  harness: T3_CODE,
  name: "statev2.sqlite-lineage",
  titles: true,
  path: t3StatePath,
  query: LINEAGE_QUERY,
  since: "none",
  facts: (rows) => {
    // The last row of a session wins.
    const sessions = new Map<string, StoreFact>();
    for (const row of rows) {
      const harness = harnessOf(row.provider);
      const native = typeof row.id === "string" ? row.id : undefined;
      const id = native && harness === "pi" ? piSessionId(native) : native;
      const thread = typeof row.thread === "string" ? row.thread : undefined;
      if (!harness || !id || !thread) continue;
      const opener =
        typeof row.opener === "string" && row.opener !== thread ? row.opener : undefined;
      // A lineage older than the relationship names only the parent, which was a subagent's.
      const relation = row.relation ?? "subagent";
      const title = threadTitle(row.title);
      sessions.set(`${harness} ${id}`, {
        type: "usage-lineage",
        harness,
        threadId: threadHash(id),
        thread: threadHash(thread),
        ...(title ? { title } : {}),
        ...(opener
          ? {
              opener: threadHash(opener),
              relation: relation === "subagent" || relation === "fork" ? relation : "other",
            }
          : {}),
      });
    }
    return [...sessions.values()];
  },
};

/** T3 Code's thread titles, for the threads loadsheet counts from any source. */
export const t3Titles: SqliteStore & { readonly harness: string } = {
  kind: "sqlite",
  harness: T3_CODE,
  name: "statev2.sqlite-titles",
  titles: true,
  path: t3StatePath,
  query: TITLES,
  since: "none",
  facts: (rows) =>
    rows.flatMap((row): StoreFact[] => {
      const harness = harnessOf(row.provider);
      const title = threadTitle(row.title);
      const id =
        typeof row.id !== "string" ? undefined : harness === "pi" ? piSessionId(row.id) : row.id;
      return harness && title && id
        ? [{ type: "usage-title", harness, threadId: threadHash(id), title }]
        : [];
    }),
};
