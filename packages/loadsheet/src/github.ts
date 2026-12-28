// `--github`: asks GitHub, with the GitHub CLI's credentials, for the state, dates and commits of the pull
// requests the hosts' agents opened, and keeps the answers in `github-pulls.json` in loadsheet's
// cache folder, which the hosts' pull-request stores read. Only `owner/repo#number` goes to GitHub, and
// only for pull requests not asked about yet, or still open when last asked more than an hour ago.
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  githubPullsPath,
  hostAdapters,
  type GithubGone,
  type GithubPull,
  type HostAdapter,
} from "@loadsheet/harnesses";
import { isRecord, type Place } from "@loadsheet/kit";
import { querySqlite } from "@loadsheet/kit/node";
import type { Progress } from "readerly";
import { codeOf, messageOf } from "./common.ts";

/** Pull requests asked about in one GraphQL query, at most 8,000 commit nodes. */
const BATCH = 80;
const PARALLEL = 6;
const COMMITS = 100;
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
    const doc: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      isRecord(doc) &&
      Object.hasOwn(doc, "version") &&
      doc.version === 2 &&
      Object.hasOwn(doc, "pulls") &&
      isRecord(doc.pulls)
    ) {
      const listed = doc.pulls;
      for (const key of Object.keys(listed)) if (!isRecord(listed[key])) delete listed[key];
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

interface Request extends PullKey {
  readonly page?: { before: string; node: PullNode; checkedAt: string };
}

const repositories = (pulls: readonly PullKey[]) =>
  Array.from(
    Map.groupBy(pulls.keys(), (index) => pulls[index]!.repo),
    ([repo, indices], index) => ({ repo, indices, alias: `r${index}` }),
  );

/**
 * One repository field per repo. Pull aliases keep their index in the original batch.
 * @internal
 */
export const batchQuery = (pulls: readonly Request[]): string => {
  const groups = repositories(pulls).map(({ repo, indices, alias }) => {
    const [, owner, name] = REPOSITORY.exec(repo)!;
    const fields = indices.map((index) => {
      const { number, page } = pulls[index]!;
      const dates = page ? "" : "state createdAt mergedAt closedAt ";
      const before = page ? `, before: ${JSON.stringify(page.before)}` : "";
      return `p${index}: pullRequest(number: ${number}) { ${dates}commits(last: ${COMMITS}${before}) { ${COMMIT_FIELDS} } }`;
    });
    return `${alias}: repository(owner: "${owner}", name: "${name}") { ${fields.join("\n")} }`;
  });
  return `query { ${groups.join("\n")} }`;
};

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
 * GitHub's parsed reply: `data` holds what GitHub answered even when `errors` says some
 * of it failed; `message` is GitHub's when it refused the request as a whole.
 */
interface Reply {
  data?: Record<string, Record<string, PullNode | null> | null> | null;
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
          resolve(parseReply(stdout, stderr));
        } catch (failure) {
          reject(failure);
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

const TRANSIENT =
  /\b(?:EOF|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|HTTP 5\d\d)\b|socket hang up|connection reset|fetch failed|timed out/iu;

// gh can return a GraphQL body on stdout and the HTTP failure on stderr.
// Keep partial answers. Neither the response body nor stderr belongs in a thrown error.
const parseReply = (body: string, status: string): Reply => {
  let reply: Reply;
  try {
    reply = JSON.parse(body);
  } catch {
    reply = {};
  }
  if (RATE_LIMIT.test(status) || status.includes("HTTP 429"))
    return { ...reply, message: "rate limit" };
  if (
    !reply.data &&
    TRANSIENT.test(status) &&
    !isRateLimit(reply) &&
    !reply.errors?.some(
      ({ type }) => type === "NOT_FOUND" || type === "FORBIDDEN" || type === "UNAUTHORIZED",
    )
  )
    throw new Error("GitHub fetch failed");
  return reply;
};

// Read the token once per refresh. Never surface the command's output or a fetch error.
const githubClient = async (): Promise<Ask> => {
  const token =
    process.env.GH_TOKEN?.trim() ||
    process.env.GITHUB_TOKEN?.trim() ||
    (await new Promise<string>((resolve) => {
      execFile("gh", ["auth", "token", "--hostname", "github.com"], (error, stdout) =>
        resolve(error ? "" : stdout.trim()),
      );
    }));
  if (!token) return askGh;
  return async (query) => {
    let response: Response;
    let body: string;
    try {
      response = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": "loadsheet",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      body = await response.text();
    } catch {
      throw new Error("GitHub fetch failed");
    }
    return parseReply(body, `HTTP ${response.status}`);
  };
};

/** An error on a repository applies to all its pulls. An error on one pull spares its siblings. */
const answersOf = (reply: Reply, batch: readonly Request[]) => {
  const groups = repositories(batch);
  const errors = reply.errors ?? [];
  const unexplained = errors.some(
    ({ path }) =>
      !groups.some(
        ({ alias, indices }) =>
          path?.[0] === alias && (path.length === 1 || indices.some((i) => path[1] === `p${i}`)),
      ),
  );
  const answers: (PullNode | "gone" | undefined)[] = [];
  for (const { alias, indices } of groups) {
    const repo = reply.data?.[alias];
    for (const index of indices) {
      const key = `p${index}`;
      const relevant = errors.filter(
        ({ path }) => path?.[0] === alias && (path.length === 1 || path[1] === key),
      );
      if (relevant.some((error) => error.type !== "NOT_FOUND")) continue;
      const node = repo?.[key];
      if (node) answers[index] = node;
      else if (relevant.length || (!unexplained && (repo === null || node === null)))
        answers[index] = "gone";
    }
  }
  return answers;
};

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
  if (!wanted.length) return { asked: 0, answered: 0 };
  const ask = options.ask ?? (await githubClient());
  let asked = 0;
  let answered = 0;
  let settled = 0;
  let stopped: string | undefined;

  /** GitHub's reply to `query`, or undefined when it holds no data; notes why to stop. */
  const send = async (query: string): Promise<Reply | undefined> => {
    for (let attempt = 0; !stopped; attempt++) {
      try {
        const reply = await ask(query);
        if (isRateLimit(reply)) stopped = "GitHub's rate limit was reached";
        if (reply.data) return reply;
        stopped ??= "GitHub gave no answer";
      } catch (error) {
        const message = messageOf(error);
        if (
          attempt === 2 ||
          !TRANSIENT.test(`${String(codeOf(error))} ${message}`) ||
          RATE_LIMIT.test(message)
        )
          stopped ??= message;
        else if (!stopped) await delay(100 * 2 ** attempt + Math.random() * 50);
      }
    }
    return undefined;
  };
  const keep = (pull: PullKey, kept: Kept) => {
    cache.pulls[keyOf(pull)] = kept;
    settled += 1;
    if (!("gone" in kept)) answered += 1;
  };
  const accept = (pull: Request, answer: PullNode, checkedAt: string, more: Request[]) => {
    const { page } = pull;
    if (!answer.commits) return;
    const node = page?.node ?? answer;
    if (page) {
      node.commits = {
        ...answer.commits,
        totalCount: node.commits?.totalCount,
        nodes: [...(answer.commits.nodes ?? []), ...(node.commits?.nodes ?? [])],
      };
    }
    const info = node.commits?.pageInfo;
    if (info?.hasPreviousPage && info.startCursor) {
      more.push({ ...pull, page: { before: info.startCursor, node, checkedAt } });
    } else {
      const kept = keptOf(node, checkedAt);
      if (kept) keep(pull, kept);
    }
  };

  // Keep a repository's pulls together across batch boundaries so fewer queries look it up.
  wanted.sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.number - b.number));
  let pending: Request[] = wanted;
  // Pool the next page across the whole round, keeping each pull's original reading time.
  while (pending.length && !stopped) {
    const initial = !pending[0]!.page;
    const more: Request[] = [];
    let offset = 0;
    const next = async () => {
      while (offset < pending.length && !stopped) {
        const batch = pending.slice(offset, offset + BATCH);
        offset += BATCH;
        const reply = await send(batchQuery(batch));
        if (!reply) return;
        const checkedAt = now().toISOString();
        const answers = answersOf(reply, batch);
        batch.forEach((pull, index) => {
          const answer = answers[index];
          if (answer === "gone") {
            if (!pull.page) keep(pull, { gone: true, checkedAt });
          } else if (answer) accept(pull, answer, pull.page?.checkedAt ?? checkedAt, more);
        });
        if (initial) {
          asked += batch.length;
          options.onProgress?.(asked, wanted.length);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PARALLEL, Math.ceil(pending.length / BATCH)) }, next),
    );
    pending = more;
  }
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
