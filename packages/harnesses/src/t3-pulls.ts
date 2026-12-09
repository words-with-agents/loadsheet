// T3 Code's pull requests (`~/.t3/userdata/statev2.sqlite`): each thread lists the pull requests
// linked to it in `$.pullRequests`, with T3's last copy of each one's state. A pull request linked
// from several threads counts once, under the thread that linked it first. Its provider and model
// are those of that thread's last run started by the time it was linked, as a thread's current
// model is whatever it was switched to last, and a run still queued never ran; T3 does not record
// which run linked it. With none started by then, a thread imported from T3's first version takes
// the model its `thread.created` event in `orchestration_events` names, as its runs since are
// later; a thread with no runs, a provider's subagent, keeps the model it started with; any other
// is unknown. Its state is from the copy synced last.
//
// Only the machine's own pull requests count: those whose author is the one most of them name, so
// a pull request an agent was only pointed at is left out, as is one first linked by hand
// (`source: "manual"`, pasted into a thread while it was already open), one first linked after it
// was merged or closed, and one GitHub says was opened before the second the thread that linked it
// started, as when an agent takes over an old pull request. The author's login stays in SQLite.
//
// `loadsheet usage --github` asks GitHub for the state, dates and commits of each and keeps the
// answers in `github-pulls.json` in loadsheet's cache folder, which the query reads as `$github`.
// A pull request GitHub answered for takes its opening time from GitHub, and its state from GitHub
// or T3, whichever looked last. Its commits are GitHub's unless T3 later saw another state: those
// were counted before the follow-ups that state may have had. T3 stops syncing a pull request's
// state some time after it is linked, so an open one whose last look, by T3 or GitHub, is more
// than 7 days old is `stale`, as is one neither has looked at, which counts as open. GitHub not
// finding one is no look: it keeps T3's state and staleness.
//
// The query picks out the host, repository, number, dates and state with `json_extract`; no title
// or branch leaves SQLite, and the id of the thread that linked it leaves only to be hashed: the
// native session id of the linking provider's thread for Claude Code, Codex and Pi, the ids their
// transcripts are keyed by, else T3's own thread id, so pulls join to their thread's tokens.
import {
  threadHash,
  type Place,
  type SqliteStore,
  type StoreFact,
  type StoreRow,
} from "@loadsheet/kit";
import { trimSlash } from "./inventory.ts";
import { piSessionId } from "./pi-transcripts.ts";
import { count, instantOf, modelName } from "./store-facts.ts";
import { PI_REFS, T3_CODE, harnessOf, isPiProvider, nativeId, t3StatePath } from "./t3-code.ts";

/** A GitHub repository as T3 names it: `owner/repo`. */
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/u;

/** What `loadsheet usage --github` keeps of one pull request. */
export interface GithubPull {
  readonly state: "open" | "merged" | "closed";
  readonly createdAt: string;
  readonly mergedAt?: string;
  readonly closedAt?: string;
  /** Commits in the pull request; absent, with `after`, when GitHub did not date them all. */
  readonly commits?: number;
  /** Of those, how many were written after it was opened, by their author date. */
  readonly after?: number;
  /** When GitHub was asked, as an ISO 8601 timestamp. */
  readonly checkedAt: string;
}

/** A pull request GitHub did not find, such as in a deleted repository or one out of reach. */
export interface GithubGone {
  readonly gone: true;
  readonly checkedAt: string;
}

/** `github-pulls.json`: GitHub's answers by `owner/repo#number`. */
export interface GithubPulls {
  readonly version: 2;
  readonly pulls: Readonly<Record<string, GithubPull | GithubGone>>;
}

/** Where `loadsheet usage --github` keeps GitHub's answers: loadsheet's default cache folder. */
export const githubPullsPath = (place: Place): string =>
  `${trimSlash(place.env.XDG_CACHE_HOME || `${trimSlash(place.home)}/.cache`)}/loadsheet/github-pulls.json`;

const STATES = new Set(["open", "merged", "closed"]);

/** One row of `$github`. */
interface GithubRow {
  readonly k: string;
  readonly s: string;
  readonly c: string;
  readonly m: string | null;
  readonly n: number | null;
  readonly a: number | null;
  /** `checkedAt`, to weigh against T3's `syncedAt`. */
  readonly t: string | null;
}

/**
 * The rows `$github` binds, from `github-pulls.json`; unsupported versions bind no rows. Only
 * pull requests GitHub found bind: one it did not find tells nothing of its state, so T3's stands,
 * stale or not. One with no commit count keeps its state and dates but binds no commits.
 */
export const githubRows = (document: unknown): GithubRow[] => {
  const doc = document as {
    version?: unknown;
    pulls?: Readonly<Record<string, GithubPull | GithubGone | null>> | null;
  } | null; // Checked below.
  if (typeof doc?.version === "number" && doc.version !== 2) return [];
  if (doc?.version !== 2 || typeof doc.pulls !== "object" || doc.pulls === null) {
    throw new Error("unknown github-pulls.json");
  }
  return Object.entries(doc.pulls).flatMap(([key, pull]): GithubRow[] => {
    if (!pull || "gone" in pull || !STATES.has(pull.state) || typeof pull.createdAt !== "string") {
      return [];
    }
    const known = typeof pull.commits === "number";
    return [
      {
        k: key,
        s: pull.state,
        c: pull.createdAt,
        m: pull.mergedAt ?? null,
        n: known ? count(pull.commits) : null,
        a: known ? count(pull.after) : null,
        t: typeof pull.checkedAt === "string" ? pull.checkedAt : null,
      },
    ];
  });
};

const FIELD = (name: string, path: string) => `json_extract(pr.value, '$.${path}') AS ${name}`;

// Every link of a pull request to a thread; the first link and the latest copy of each; the author
// most of them name; and the filter that keeps the machine's own, opened before they were linked.
const LINKS = `WITH links AS MATERIALIZED (SELECT t.thread_id AS thread, t.default_provider AS provider,
  json_extract(t.payload_json, '$.modelSelection.model') AS model,
  json_extract(t.payload_json, '$.historyOrigin') AS origin, t.created_at AS started,
  ${[
    ["host", "host"],
    ["repo", "repository"],
    ["number", "number"],
    ["source", "source"],
    ["linked", "linkedAt"],
    ["state", "snapshot.state"],
    ["synced", "snapshot.syncedAt"],
    ["merged", "snapshot.mergedAt"],
    ["closed", "snapshot.closedAt"],
    ["author", "snapshot.author.login"],
  ]
    .map(([name, path]) => FIELD(name!, path!))
    .join(",\n  ")}
FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.pullRequests') pr
WHERE json_array_length(t.payload_json, '$.pullRequests') > 0),
first AS (SELECT *, row_number() OVER (PARTITION BY host, repo, number ORDER BY linked) AS n FROM links),
latest AS (SELECT *, row_number() OVER (PARTITION BY host, repo, number ORDER BY synced DESC) AS n FROM links),
me AS (SELECT author FROM latest WHERE n = 1 AND author IS NOT NULL
  GROUP BY author ORDER BY count(*) DESC LIMIT 1)`;
const OWN = `f.n = 1 AND f.source IS NOT 'manual'
  AND (l.author IS NULL OR l.author = (SELECT author FROM me))
  AND NOT coalesce(l.state IN ('merged', 'closed') AND f.linked > coalesce(l.merged, l.closed), 0)`;
const LATEST = "l.host IS f.host AND l.repo IS f.repo AND l.number IS f.number AND l.n = 1";

// Prefer the files recorded by the linking run. Without that evidence, only a sole file across
// the eligible provider threads is safe; the mutable provider-thread payload may name a replacement.
const PI_PULL_FILE = `(WITH eligible AS (
  SELECT id FROM pi_threads WHERE app = p.thread AND provider = p.instance
    AND (p.provider_thread IS NULL OR id = p.provider_thread)
), historical AS (
  SELECT ${nativeId("pt")} AS file
  FROM orchestration_v2_projection_run_attempts attempt
  JOIN orchestration_v2_projection_provider_turns pt ON pt.run_attempt_id = attempt.attempt_id
  WHERE attempt.run_id = p.run_id AND pt.provider_thread_id IN (SELECT id FROM eligible)
)
SELECT CASE WHEN count(file) = 0 THEN (
    SELECT CASE WHEN count(DISTINCT file) = 1 THEN max(file) END
    FROM pi_refs WHERE id IN (SELECT id FROM eligible)
  ) WHEN count(DISTINCT file) = 1 AND count(file) = count(*) THEN max(file) END
FROM historical)`;

/**
 * The pull requests the store counts, one row each. `github` is materialized so SQLite indexes it
 * once, rather than reading `$github` again for every pull request. GitHub's `createdAt` has whole
 * seconds, so it is compared with the thread's start by the second.
 */
export const PULLS_QUERY = `${LINKS}, ${PI_REFS},
github AS MATERIALIZED (SELECT json_extract(value, '$.k') AS k, json_extract(value, '$.s') AS s,
  json_extract(value, '$.c') AS c, json_extract(value, '$.m') AS m,
  json_extract(value, '$.n') AS commits, json_extract(value, '$.a') AS after,
  json_extract(value, '$.t') AS checked
FROM json_each($github)),
pulls AS (SELECT f.thread, f.provider, f.model, f.origin, f.repo, coalesce(g.c, f.linked) AS opened,
  f.linked,
  coalesce(l.state, 'open') AS t3, l.merged AS t3merged, g.s, g.m, g.commits, g.after,
  g.s IS NOT NULL AND (l.synced IS NULL OR julianday(g.checked) >= julianday(l.synced)) AS newer,
  max(coalesce(julianday(l.synced), 0), coalesce(julianday(g.checked), 0)) AS seen,
  (SELECT r.run_id FROM orchestration_v2_projection_runs r WHERE r.thread_id = f.thread
    AND julianday(json_extract(r.payload_json, '$.startedAt')) <= julianday(f.linked)
    ORDER BY julianday(json_extract(r.payload_json, '$.startedAt')) DESC, r.ordinal DESC
    LIMIT 1) AS run,
  EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = f.thread) AS ran
FROM first f JOIN latest l ON ${LATEST}
LEFT JOIN github g ON f.host = 'github.com' AND g.k = f.repo || '#' || f.number
WHERE ${OWN} AND f.linked >= $since
  AND (g.c IS NULL OR unixepoch(g.c) >= unixepoch(f.started))),
linking AS (SELECT p.*, r.run_id, r.payload_json AS run_payload,
  coalesce(r.provider, p.provider) AS instance,
  json_extract(r.payload_json, '$.providerThreadId') AS provider_thread
FROM pulls p LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = p.run),
classified AS (SELECT l.*, CASE WHEN EXISTS (
  SELECT 1 FROM orchestration_v2_projection_provider_threads pth
  WHERE pth.thread_id = l.thread AND pth.provider = l.instance AND ${isPiProvider("pth")}
    AND (l.provider_thread IS NULL OR pth.provider_thread_id = l.provider_thread)
) THEN 'pi' ELSE l.instance END AS harness_provider FROM linking l)
SELECT p.harness_provider AS provider,
  CASE WHEN p.run_id IS NOT NULL THEN json_extract(p.run_payload, '$.modelSelection.model')
    WHEN p.origin IS NOT NULL THEN (SELECT json_extract(e.payload_json, '$.modelSelection.model')
      FROM orchestration_events e WHERE e.aggregate_kind = 'thread' AND e.stream_id = p.thread
        AND e.event_type = 'thread.created' ORDER BY e.sequence LIMIT 1)
    WHEN NOT p.ran THEN p.model END AS model, p.repo, p.opened,
  CASE WHEN p.newer THEN p.s ELSE p.t3 END AS state,
  CASE WHEN p.newer THEN p.m ELSE p.t3merged END AS merged,
  CASE WHEN p.newer THEN p.s ELSE p.t3 END = 'open' AND julianday('now') - p.seen > 7 AS stale,
  CASE WHEN p.newer OR p.s = p.t3 THEN p.commits END AS commits,
  CASE WHEN p.newer OR p.s = p.t3 THEN p.after END AS after,
  p.linked, CASE WHEN p.harness_provider = 'pi' THEN ${PI_PULL_FILE}
    WHEN p.harness_provider NOT IN ('claudeAgent', 'codex') THEN p.thread
    WHEN p.provider_thread IS NOT NULL
    THEN (SELECT ${nativeId("pth")}
      FROM orchestration_v2_projection_provider_threads pth
      WHERE pth.thread_id = p.thread
        AND pth.provider = p.instance AND pth.provider_thread_id = p.provider_thread)
    ELSE (SELECT CASE WHEN count(DISTINCT n) = 1 THEN max(n) END FROM (
      SELECT ${nativeId("pth")} AS n
      FROM orchestration_v2_projection_provider_threads pth
      WHERE pth.thread_id = p.thread AND pth.provider = p.instance
        AND n IS NOT NULL)) END AS native
FROM classified p`;

/**
 * The GitHub pull requests the store counts, as `owner/repo`, number, and T3's last state and when
 * T3 saw it, for `loadsheet usage --github` to ask GitHub about. Binds no parameter.
 */
export const PULL_KEYS_QUERY = `${LINKS}
SELECT f.repo, f.number, l.state, l.synced FROM first f JOIN latest l ON ${LATEST}
WHERE ${OWN} AND f.host = 'github.com'`;

const rowFacts = (row: StoreRow): StoreFact[] => {
  const harness = harnessOf(row.provider);
  const opened = instantOf(row.opened);
  const project = row.repo;
  const state = row.state;
  if (!harness || !opened || typeof project !== "string" || !REPOSITORY.test(project)) return [];
  if (state !== "open" && state !== "merged" && state !== "closed") return [];
  const merged = state === "merged" ? instantOf(row.merged) : undefined;
  const checked = row.commits !== null && row.commits !== undefined;
  const linked = instantOf(row.linked);
  const ref = typeof row.native === "string" && row.native ? row.native : undefined;
  const native = ref && harness === "pi" ? piSessionId(ref) : ref;
  return [
    {
      type: "usage-pull",
      harness,
      day: opened.day,
      via: T3_CODE,
      project,
      model: modelName(row.model),
      state,
      ...(state === "open" && count(row.stale) ? { stale: true } : {}),
      ...(merged ? { mergeSeconds: Math.max(0, Math.round((merged.ms - opened.ms) / 1000)) } : {}),
      ...(checked ? { commits: count(row.commits), commitsAfterOpen: count(row.after) } : {}),
      ...(native ? { threadId: threadHash(native) } : {}),
      ...(linked ? { linkedAt: Math.floor(linked.ms / 1000) } : {}),
    },
  ];
};

/** T3 Code's database read for the pull requests its agents opened. */
export const t3Pulls: SqliteStore & { readonly harness: string } = {
  kind: "sqlite",
  harness: T3_CODE,
  name: "statev2.sqlite",
  path: t3StatePath,
  inputs: [{ param: "$github", path: githubPullsPath, read: githubRows }],
  query: PULLS_QUERY,
  since: "iso",
  facts: (rows) => rows.flatMap(rowFacts),
};
