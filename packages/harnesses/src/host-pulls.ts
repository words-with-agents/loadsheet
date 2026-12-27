// The host's pull requests (`adapter.paths(home).stateDb`): each thread lists the pull requests
// linked to it in `$.pullRequests`, with the host's last copy of each one's state. A pull request linked
// from several threads counts once, under the thread that linked it first. Its provider and model
// are those of that thread's last run started by the time it was linked, as a thread's current
// model is whatever it was switched to last, and a run still queued never ran; the host does not record
// which run linked it. With none started by then, a thread imported from the host's first version takes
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
// or the host, whichever looked last. Its commits are GitHub's unless the host later saw another state: those
// were counted before the follow-ups that state may have had. the host stops syncing a pull request's
// state some time after it is linked, so an open one whose last look, by the host or GitHub, is more
// than 7 days old is `stale`, as is one neither has looked at, which counts as open. GitHub not
// finding one is no look: it keeps the host's state and staleness.
//
// The query picks out the host, repository, number, dates and state with `json_extract`; no title
// or branch leaves SQLite, and the id of the thread that linked it leaves only to be hashed: the
// native session id of the linking provider's thread for Claude Code, Codex and Pi, the ids their
// transcripts are keyed by, else the host's own thread id, so pulls join to their thread's tokens.
import { type Place, type StoreFact } from "@loadsheet/kit";
import { trimSlash } from "./inventory.ts";
import { piSessionId } from "./pi-transcripts.ts";
import {
  type StreamingStore,
  count,
  instantOf,
  lastLookup,
  modelName,
  threadHashes,
} from "./store-facts.ts";
import type { HostStores } from "./host-code.ts";

/** A GitHub repository as the host names it: `owner/repo`. */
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
  /** `checkedAt`, to weigh against the host's `syncedAt`. */
  readonly t: string | null;
}

/**
 * The rows `$github` binds, from `github-pulls.json`; unsupported versions bind no rows. Only
 * pull requests GitHub found bind: one it did not find tells nothing of its state, so the host's stands,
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
  const rows: GithubRow[] = [];
  for (const key of Object.keys(doc.pulls)) {
    const pull = doc.pulls[key];
    if (!pull || "gone" in pull || !STATES.has(pull.state) || typeof pull.createdAt !== "string") {
      continue;
    }
    const known = typeof pull.commits === "number";
    rows.push({
      k: key,
      s: pull.state,
      c: pull.createdAt,
      m: pull.mergedAt ?? null,
      n: known ? count(pull.commits) : null,
      a: known ? count(pull.after) : null,
      t: typeof pull.checkedAt === "string" ? pull.checkedAt : null,
    });
  }
  return rows;
};

/** The pull requests the host's agents opened, read from its database. */
export const hostPulls = (stores: HostStores) => {
  const { host } = stores;
  /** The host's database read for the pull requests its agents opened. */
  const pulls: StreamingStore & { readonly harness: string } = {
    kind: "sqlite",
    stream: true,
    harness: host.id,
    id: `${stores.stateName}-pulls`,
    name: stores.stateName,
    path: stores.statePath,
    inputs: [{ param: "$github", path: githubPullsPath, read: githubRows }],
    // Also project the instant whohosts already chose for its stale check, in Julian days.
    query: stores.sessions.queries.pulls.replace(" AS stale,", " AS stale, p.seen AS seen,"),
    since: "iso",
    facts(rows, _place, expires) {
      let earliest = Infinity;
      let missingSeen = false;
      const hash = threadHashes();
      const validRepo = lastLookup((repo: string) => REPOSITORY.test(repo));
      const facts: StoreFact[] = [];
      for (const row of rows) {
        // The query checks staleness even for rows we cannot attribute to a harness.
        if (row.state === "open" && !count(row.stale)) {
          if (typeof row.seen === "number") earliest = Math.min(earliest, row.seen);
          else missingSeen = true;
        }
        const harness = stores.harnessOf(row.provider);
        const opened = instantOf(row.opened);
        const project = row.repo;
        const state = row.state;
        if (!harness || !opened || typeof project !== "string" || !validRepo(project)) continue;
        if (state !== "open" && state !== "merged" && state !== "closed") continue;
        const merged = state === "merged" ? instantOf(row.merged) : undefined;
        const checked = row.commits !== null && row.commits !== undefined;
        const linked = instantOf(row.linked);
        const ref = typeof row.native === "string" && row.native ? row.native : undefined;
        const native = ref && harness === "pi" ? piSessionId(ref) : ref;
        facts.push({
          type: "usage-pull",
          harness,
          day: opened.day,
          via: host.id,
          project,
          model: modelName(row.model),
          state,
          ...(state === "open" && count(row.stale) ? { stale: true } : {}),
          ...(merged
            ? { mergeSeconds: Math.max(0, Math.round((merged.ms - opened.ms) / 1000)) }
            : {}),
          ...(checked ? { commits: count(row.commits), commitsAfterOpen: count(row.after) } : {}),
          ...(native ? { threadId: hash(native) } : {}),
          ...(linked ? { linkedAt: Math.floor(linked.ms / 1000) } : {}),
        });
      }
      if (missingSeen) expires?.(0);
      else if (earliest !== Infinity)
        expires?.(Math.round((earliest - 2440587.5 + 7) * 86_400_000));
      return facts;
    },
  };

  return pulls;
};
