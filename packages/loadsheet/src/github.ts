// `--github`: asks GitHub, through the GitHub CLI, for the state, dates and commits of the pull
// requests the hosts' agents opened, and keeps the answers in `github-pulls.json` in loadsheet's
// cache folder, which the hosts' pull-request stores read. Only `owner/repo#number` goes to GitHub, and
// only for pull requests not asked about yet, or still open when last asked more than an hour ago.
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  githubPullsPath,
  hostAdapters,
  type GithubGone,
  type GithubPull,
  type HostAdapter,
} from "@loadsheet/harnesses";
import type { Place } from "@loadsheet/kit";
import { querySqlite } from "@loadsheet/kit/node";
import type { Progress } from "readerly";
import { fieldsOf, messageOf } from "./common.ts";

/** Pull requests asked about in one GraphQL query: about 16 of GitHub's 5,000 points an hour. */
const BATCH = 40;
/** Queries in flight at once. */
const PARALLEL = 4;
/** Commits read from the end of each pull request: those written after it opened come last. */
const COMMITS = 40;
/** Commits read per query, further back, from a pull request with more than `COMMITS`. */
const PAGE = 100;
const HOUR_MS = 3_600_000;
/** How long a pull request GitHub did not find is not asked about again. */
const GONE_MS = 7 * 24 * HOUR_MS;

const REPOSITORY = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/u;

/**
 * A pull request GitHub answered for but whose commits it did not all date, as when it has more
 * than GitHub lists: its state and dates count, its commits are unknown.
 */
type Undated = Omit<GithubPull, "commits" | "after">;
/** A kept answer, or a pull request GitHub did not find. */
type Kept = GithubPull | Undated | GithubGone;
interface Cache {
  readonly version: 2;
  pulls: Record<string, Kept>;
}

interface PullKey {
  readonly repo: string;
  readonly number: number;
  /** The host's last state of it, and when it saw that, to tell when GitHub's kept answer is older. */
  readonly host?: { readonly state: string; readonly syncedAt: string };
}

/** What one refresh did, for its line on stderr. */
interface Refreshed {
  readonly asked: number;
  readonly answered: number;
  /** Pull requests GitHub gave no usable answer for, such as for an error of its own: asked again next time. */
  readonly retry?: number;
  /** Why it stopped before asking about every pull request, when it did. */
  readonly stopped?: string;
}

const keyOf = (pull: PullKey) => `${pull.repo}#${pull.number}`;

/**
 * The cache file's contents, or an empty cache when it is missing or not one loadsheet wrote.
 * @internal
 */
export const readCache = async (path: string): Promise<Cache> => {
  try {
    const doc = fieldsOf(JSON.parse(await readFile(path, "utf8")));
    const listed = fieldsOf(doc?.pulls);
    if (doc?.version === 2 && listed) {
      for (const [key, value] of Object.entries(listed)) if (!fieldsOf(value)) delete listed[key];
      // The remaining objects in a version 2 file are the answers loadsheet kept.
      const pulls = listed as Record<string, Kept>;
      return { version: 2, pulls };
    }
  } catch {
    // No file yet, or one that isn't JSON: start from an empty cache.
  }
  return { version: 2, pulls: {} };
};

const writeCache = async (path: string, cache: Cache) => {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(cache)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
};

/**
 * Whether a pull request needs asking about at `now`: never asked, open an hour ago, gone a week
 * ago, or seen by the host in another state since GitHub was asked.
 * @internal
 */
export const stale = (kept: Kept | undefined, now: number, host?: PullKey["host"]): boolean => {
  if (!kept) return true;
  const age = now - Date.parse(kept.checkedAt);
  if (!Number.isFinite(age)) return true;
  if ("gone" in kept) return age > GONE_MS;
  if (host && host.state !== kept.state && Date.parse(host.syncedAt) > Date.parse(kept.checkedAt)) {
    return true;
  }
  return kept.state === "open" && age > HOUR_MS;
};

const COMMIT_FIELDS =
  "totalCount pageInfo { hasPreviousPage startCursor } nodes { commit { authoredDate } }";

/** One GraphQL query asking for `fields` of each of `pulls`, under the alias `p<index>`. */
const aliased = (pulls: readonly PullKey[], fields: (index: number) => string) => {
  const each = pulls.map((pull, index) => {
    const [, owner, name] = REPOSITORY.exec(pull.repo)!;
    return `p${index}: repository(owner: "${owner}", name: "${name}") { pullRequest(number: ${pull.number}) { ${fields(index)} } }`;
  });
  return `query { ${each.join("\n")} }`;
};

/**
 * One GraphQL query for `pulls`, each under the alias `p<index>`.
 * @internal
 */
export const batchQuery = (pulls: readonly PullKey[]): string =>
  aliased(
    pulls,
    () => `state createdAt mergedAt closedAt commits(last: ${COMMITS}) { ${COMMIT_FIELDS} }`,
  );

/**
 * One GraphQL query for the commits before `before` in each pull request, under the same aliases.
 * @internal
 */
export const pageQuery = (pages: readonly { pull: PullKey; before: string }[]): string =>
  aliased(
    pages.map((page) => page.pull),
    (index) =>
      `commits(last: ${PAGE}, before: ${JSON.stringify(pages[index]!.before)}) { ${COMMIT_FIELDS} }`,
  );

interface Commits {
  totalCount?: number;
  pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null };
  nodes?: ({ commit?: { authoredDate?: string } | null } | null)[];
}

interface PullNode {
  state?: string;
  createdAt?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  commits?: Commits | null;
}

/**
 * A pull request as GitHub answered for it, as the cache keeps it; undefined when the answer is not
 * one, or GitHub has commits before those read. When the commits read fall short of `totalCount`,
 * as GitHub lists no more than 250, or one has no date, it keeps no commit counts.
 * @internal
 */
export const keptOf = (node: PullNode | null | undefined, checkedAt: string): Kept | undefined => {
  const state = node?.state?.toLowerCase();
  if (!node || !node.createdAt || (state !== "open" && state !== "merged" && state !== "closed"))
    return undefined;
  const commits = node.commits;
  if (typeof commits?.totalCount !== "number") return undefined;
  const dates = (commits.nodes ?? []).map((each) => Date.parse(each?.commit?.authoredDate ?? ""));
  if (commits.pageInfo?.hasPreviousPage) return undefined;
  const opened = Date.parse(node.createdAt);
  const pull: Undated = {
    state,
    createdAt: node.createdAt,
    ...(node.mergedAt ? { mergedAt: node.mergedAt } : {}),
    ...(node.closedAt ? { closedAt: node.closedAt } : {}),
    checkedAt,
  };
  if (dates.length < commits.totalCount || dates.some(Number.isNaN)) return pull;
  return {
    ...pull,
    commits: commits.totalCount,
    after: dates.filter((date) => date > opened).length,
  };
};

interface GraphqlError {
  type?: string;
  message?: string;
  path?: readonly (string | number)[];
}

/**
 * `gh api graphql`'s parsed output: `data` holds what GitHub answered even when `errors` says some
 * of it failed; `message` is GitHub's when it refused the request as a whole.
 */
interface Reply {
  /** Each alias's repository, holding the pull request asked about or null when not found. */
  data?: Record<string, { pullRequest?: PullNode | null } | null> | null;
  errors?: GraphqlError[];
  message?: string;
}
type Ask = (query: string) => Promise<Reply>;

// Always github.com: gh would otherwise send the query to GH_HOST or its only signed-in host,
// such as a GitHub Enterprise server, and its answers would be kept as github.com's.
const askGh: Ask = (query) =>
  new Promise((resolve, reject) => {
    execFile(
      "gh",
      ["api", "graphql", "--hostname", "github.com", "-f", `query=${query}`],
      { maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error?.code === "ENOENT") {
          reject(new Error("the GitHub CLI, gh, is not installed"));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(stderr.trim().split("\n")[0] || "gh api graphql failed"));
        }
      },
    );
  });

const RATE_LIMIT = /rate limit/iu;
const isRateLimit = (reply: Reply) =>
  RATE_LIMIT.test(String(reply.message)) ||
  (reply.errors ?? []).some(
    (each) => each.type === "RATE_LIMITED" || RATE_LIMIT.test(String(each.message)),
  );

/** The errors `reply` names under `alias`. */
const errorsOf = (reply: Reply, alias: string) =>
  (reply.errors ?? []).filter((error) => error.path?.[0] === alias);

/** Whether part of `reply` under `alias` failed other than as not found, so it may be missing. */
const failed = (reply: Reply, alias: string) =>
  errorsOf(reply, alias).some((error) => error.type !== "NOT_FOUND");

/**
 * What `reply` says of the pull request under `alias`: its node; "gone" when GitHub did not find
 * it; undefined when it failed some other way, or an error of the whole query may be why it is
 * missing, so it is asked about again.
 */
const answerOf = (
  reply: Reply,
  alias: string,
  aliases: ReadonlySet<string>,
): PullNode | "gone" | undefined => {
  if (failed(reply, alias)) return undefined;
  const repository = reply.data?.[alias];
  if (repository?.pullRequest) return repository.pullRequest;
  const errors = reply.errors ?? [];
  if (errorsOf(reply, alias).length) return "gone";
  const unexplained = errors.some((error) => !aliases.has(String(error.path?.[0])));
  const missing = repository === null || repository?.pullRequest === null;
  return missing && !unexplained ? "gone" : undefined;
};

interface Found {
  readonly pull: PullKey;
  readonly node: PullNode;
}

/**
 * Asks GitHub about the pull requests in `pulls` that need it and keeps the answers in the cache
 * at `path`. A pull request with more commits than the first query read is asked about again for
 * the rest. One GitHub failed to answer for is left to ask about next time. It stops at a query
 * that fails as a whole, or at GitHub's rate limit, and keeps what it was told before.
 * @internal
 */
export const refreshPulls = async (
  pulls: readonly PullKey[],
  path: string,
  options: { ask?: Ask; now?: () => Date; onProgress?: (done: number, total: number) => void } = {},
): Promise<Refreshed> => {
  const ask = options.ask ?? askGh;
  const now = options.now ?? (() => new Date());
  const cache = await readCache(path);
  const start = now().getTime();
  const wanted = [
    ...new Map(
      pulls
        .filter((pull) => REPOSITORY.test(pull.repo) && Number.isInteger(pull.number))
        .map((pull) => [keyOf(pull), pull]),
    ).values(),
  ].filter((pull) => stale(cache.pulls[keyOf(pull)], start, pull.host));
  const batches: PullKey[][] = [];
  for (let index = 0; index < wanted.length; index += BATCH)
    batches.push(wanted.slice(index, index + BATCH));
  let asked = 0;
  let answered = 0;
  let settled = 0;
  let stopped: string | undefined;

  /** GitHub's reply to `query`, or undefined when it holds no data; notes why to stop. */
  const send = async (query: string): Promise<Reply | undefined> => {
    const reply = await ask(query);
    if (isRateLimit(reply)) stopped = "GitHub's rate limit was reached";
    if (reply.data) return reply;
    stopped ??= "GitHub gave no answer";
    return undefined;
  };
  const keep = (pull: PullKey, kept: Kept) => {
    cache.pulls[keyOf(pull)] = kept;
    settled += 1;
    if (!("gone" in kept)) answered += 1;
  };
  /** Keeps each of `found`, after asking for the commits before those read, while there are more. */
  const complete = async (found: readonly Found[], checkedAt: string) => {
    let left: Found[] = [...found];
    while (left.length) {
      const more = left.filter((each) => each.node.commits?.pageInfo?.hasPreviousPage);
      for (const each of left) {
        const kept = more.includes(each) ? undefined : keptOf(each.node, checkedAt);
        if (kept) keep(each.pull, kept);
      }
      const pages = more.flatMap((each) => {
        const before = each.node.commits?.pageInfo?.startCursor;
        return before ? [{ ...each, before }] : [];
      });
      left = [];
      for (let index = 0; index < pages.length && !stopped; index += BATCH) {
        const chunk = pages.slice(index, index + BATCH);
        const reply = await send(pageQuery(chunk));
        if (!reply) continue;
        chunk.forEach((each, at) => {
          const commits = reply.data?.[`p${at}`]?.pullRequest?.commits;
          if (!commits || failed(reply, `p${at}`)) return;
          const nodes = [...(commits.nodes ?? []), ...(each.node.commits?.nodes ?? [])];
          const totalCount = each.node.commits?.totalCount;
          left.push({
            pull: each.pull,
            node: { ...each.node, commits: { ...commits, totalCount, nodes } },
          });
        });
      }
    }
  };
  const next = async (): Promise<void> => {
    while (!stopped) {
      const batch = batches.shift();
      if (!batch) return;
      try {
        const reply = await send(batchQuery(batch));
        if (!reply) return;
        asked += batch.length;
        const checkedAt = now().toISOString();
        const aliases = new Set(batch.map((_, index) => `p${index}`));
        const found: Found[] = [];
        batch.forEach((pull, index) => {
          const answer = answerOf(reply, `p${index}`, aliases);
          if (answer === "gone") keep(pull, { gone: true, checkedAt });
          else if (answer) found.push({ pull, node: answer });
        });
        await complete(found, checkedAt);
      } catch (error) {
        stopped = messageOf(error);
        return;
      }
      options.onProgress?.(asked, wanted.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, next));
  if (settled) await writeCache(path, cache);
  return {
    asked,
    answered,
    ...(asked > settled ? { retry: asked - settled } : {}),
    ...(stopped ? { stopped } : {}),
  };
};

/** The GitHub pull requests the hosts' agents opened on this machine; none for a host with no database. */
const hostPullKeys = async (place: Place): Promise<PullKey[]> =>
  (await Promise.all(hostAdapters.map((adapter) => pullKeysOf(adapter, place)))).flat();

const pullKeysOf = async (adapter: HostAdapter, place: Place): Promise<PullKey[]> => {
  const stateDb = adapter.paths(place.home).stateDb;
  if (stateDb === undefined) return [];
  const rows = await querySqlite(stateDb, adapter.sessions.queries.pullKeys, {});
  if (typeof rows === "string") return [];
  return rows.flatMap((row) =>
    typeof row.repo === "string" &&
    (typeof row.number === "number" || typeof row.number === "bigint")
      ? [
          {
            repo: row.repo,
            number: Number(row.number),
            ...(typeof row.state === "string" && typeof row.synced === "string"
              ? { host: { state: row.state, syncedAt: row.synced } }
              : {}),
          },
        ]
      : [],
  );
};

/** The label of the progress line while GitHub answers. */
export const GITHUB_PROGRESS = "--github: asking GitHub";

/**
 * Asks GitHub about `keys` and says how it went on `write`. `startProgress` is called only when
 * there is something to ask; `options` go to `refreshPulls`.
 * @internal
 */
export const tellRefresh = async (
  keys: readonly PullKey[],
  path: string,
  write: (text: string) => void,
  startProgress: () => Progress,
  options: { ask?: Ask; now?: () => Date } = {},
): Promise<void> => {
  if (!keys.length) {
    write("--github: no host lists a pull request on this machine\n");
    return;
  }
  const progress = startProgress();
  let result;
  try {
    result = await refreshPulls(keys, path, {
      ...options,
      onProgress: (done, total) => progress.update({ done, total }),
    });
  } finally {
    progress.stop();
  }
  const told = result.asked
    ? `asked GitHub about ${result.asked} pull requests, ${result.answered} found${result.retry ? `, ${result.retry} to ask again` : ""}`
    : "every pull request is up to date";
  write(`--github: ${told}${result.stopped ? `; stopped: ${result.stopped}` : ""}\n`);
};

/**
 * `--github` for this machine: lists the hosts' pull requests, asks GitHub, and says how it went on
 * `write`, with the progress `startProgress` gives.
 */
export const githubRefresh = async (
  place: Place,
  write: (text: string) => void,
  startProgress: () => Progress,
): Promise<void> =>
  tellRefresh(await hostPullKeys(place), githubPullsPath(place), write, startProgress);
