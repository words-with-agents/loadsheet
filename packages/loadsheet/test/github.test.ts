import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createProgress } from "readerly";
import {
  batchQuery,
  GITHUB_PROGRESS,
  keptOf,
  pageQuery,
  readCache,
  refreshPulls,
  stale,
  tellRefresh,
} from "../src/github.ts";

const NOW = new Date("2026-11-24T15:00:00.000Z");
const pull = (createdAt: string, authored: string[], extra: object = {}) => ({
  state: "MERGED",
  createdAt,
  mergedAt: "2026-11-24T12:00:00Z",
  closedAt: "2026-11-24T12:00:00Z",
  commits: {
    totalCount: authored.length,
    nodes: authored.map((authoredDate) => ({ commit: { authoredDate } })),
  },
  ...extra,
});

let tmp: string;
let path: string;
beforeEach(async () => {
  tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-github-"));
  path = NodePath.join(tmp, "cache", "github-pulls.json");
});
afterEach(async () => {
  await NodeFSP.rm(tmp, { recursive: true, force: true });
});

describe("--github", () => {
  it("counts the commits written after a pull request opened", () => {
    const kept = keptOf(
      pull("2026-11-24T10:00:00Z", [
        "2026-11-24T09:00:00Z",
        "2026-11-24T09:59:59Z",
        "2026-11-24T10:30:00Z",
      ]),
      NOW.toISOString(),
    );
    expect(kept).toEqual({
      state: "merged",
      createdAt: "2026-11-24T10:00:00Z",
      mergedAt: "2026-11-24T12:00:00Z",
      closedAt: "2026-11-24T12:00:00Z",
      commits: 3,
      after: 1,
      checkedAt: NOW.toISOString(),
    });
    expect(keptOf(null, NOW.toISOString())).toBeUndefined();
  });

  it("asks again while GitHub has earlier commits, and keeps no count that leaves one undated", () => {
    const at = NOW.toISOString();
    const opened = "2026-11-24T10:00:00Z";
    const later = Array.from({ length: 40 }, () => "2026-11-24T11:00:00Z");
    const commits = (totalCount: number, pageInfo?: object) => ({
      ...pull(opened, later).commits,
      totalCount,
      ...(pageInfo ? { pageInfo } : {}),
    });
    // 85 commits, the last 40 read, and GitHub says there are more: asked again.
    const more = { hasPreviousPage: true, startCursor: "c45" };
    expect(keptOf(pull(opened, later, { commits: commits(85, more) }), at)).toBeUndefined();
    const undated = {
      state: "merged",
      createdAt: opened,
      mergedAt: "2026-11-24T12:00:00Z",
      closedAt: "2026-11-24T12:00:00Z",
      checkedAt: at,
    };
    // GitHub lists no earlier commit, yet fewer than it counts, as when it stops at 250 of 1,244.
    const none = { hasPreviousPage: false, startCursor: "c0" };
    expect(keptOf(pull(opened, later, { commits: commits(1244, none) }), at)).toEqual(undated);
    // No page info, and fewer commits listed than there are.
    expect(keptOf(pull(opened, later, { commits: commits(85) }), at)).toEqual(undated);
    // A commit GitHub gave no date for.
    expect(keptOf(pull(opened, [], { commits: { totalCount: 1, nodes: [null] } }), at)).toEqual(
      undated,
    );
  });

  it("keeps a pull request whose commits GitHub stops listing, without counting them", async () => {
    const queries: string[] = [];
    const opened = "2026-11-24T10:00:00Z";
    const nodes = (length: number) =>
      Array.from({ length }, () => ({ commit: { authoredDate: "2026-11-24T11:00:00Z" } }));
    const ask = async (query: string) => {
      queries.push(query);
      const pageInfo = query.includes("before:")
        ? { hasPreviousPage: false, startCursor: "c0" }
        : { hasPreviousPage: true, startCursor: "c40" };
      const commits = {
        totalCount: 1244,
        pageInfo,
        nodes: nodes(query.includes("before:") ? 100 : 40),
      };
      return {
        data: {
          p0: {
            pullRequest: query.includes("before:") ? { commits } : pull(opened, [], { commits }),
          },
        },
      };
    };
    const keys = [{ repo: "acme/app", number: 6 }];
    expect(await refreshPulls(keys, path, { ask, now: () => NOW })).toEqual({
      asked: 1,
      answered: 1,
    });
    const kept = (await readCache(path)).pulls["acme/app#6"];
    expect(kept).toMatchObject({ state: "merged", createdAt: opened });
    expect(kept).not.toHaveProperty("commits");
    expect(kept).not.toHaveProperty("after");
    // Merged and kept: not asked about again.
    await refreshPulls(keys, path, { ask, now: () => NOW });
    expect(queries).toHaveLength(2);
  });

  it("asks again about open pull requests after an hour, and gone ones after a week", () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    const open = { state: "open", createdAt: "x", commits: 0, after: 0 } as const;
    expect(stale(undefined, NOW.getTime())).toBe(true);
    expect(stale({ ...open, checkedAt: at(30 * 60_000) }, NOW.getTime())).toBe(false);
    expect(stale({ ...open, checkedAt: at(2 * 3_600_000) }, NOW.getTime())).toBe(true);
    expect(stale({ ...open, state: "merged", checkedAt: at(1e10) }, NOW.getTime())).toBe(false);
    expect(stale({ gone: true, checkedAt: at(86_400_000) }, NOW.getTime())).toBe(false);
    expect(stale({ gone: true, checkedAt: at(8 * 86_400_000) }, NOW.getTime())).toBe(true);
  });

  it("names only owner, repo and number in its query", () => {
    expect(batchQuery([{ repo: "acme/app.js", number: 12 }])).toContain(
      'p0: repository(owner: "acme", name: "app.js") { pullRequest(number: 12)',
    );
  });

  it("names the cursor to read back from in its query for further commits", () => {
    expect(pageQuery([{ pull: { repo: "acme/app", number: 3 }, before: "Y3Vyc29y" }])).toContain(
      'p0: repository(owner: "acme", name: "app") { pullRequest(number: 3) { commits(last: 100, before: "Y3Vyc29y")',
    );
  });

  it("asks in batches, keeps the answers in a private file, and skips what is up to date", async () => {
    const queries: string[] = [];
    const ask = async (query: string) => {
      queries.push(query);
      const aliases = [...query.matchAll(/(p\d+): repository/gu)].map((match) => match[1]!);
      return {
        data: Object.fromEntries(
          aliases.map((alias) => [
            alias,
            alias === "p1" ? null : { pullRequest: pull("2026-11-24T10:00:00Z", []) },
          ]),
        ),
      };
    };
    const keys = Array.from({ length: 45 }, (_, number) => ({ repo: "acme/app", number }));
    // Not owner/repo: never asked about.
    const odd = [{ repo: 'acme/app") { x }', number: 1 }];

    const first = await refreshPulls([...keys, ...keys, ...odd], path, { ask, now: () => NOW });
    expect(first).toEqual({ asked: 45, answered: 43 });
    expect(queries).toHaveLength(2);
    expect((await NodeFSP.stat(path)).mode & 0o777).toBe(0o600);
    const cache = await readCache(path);
    expect(cache.pulls["acme/app#0"]).toMatchObject({ state: "merged", after: 0 });
    expect(cache.pulls["acme/app#1"]).toEqual({ gone: true, checkedAt: NOW.toISOString() });

    const again = await refreshPulls(keys, path, { ask, now: () => NOW });
    expect(again).toEqual({ asked: 0, answered: 0 });
    expect(queries).toHaveLength(2);
  });

  it("stops at GitHub's rate limit and keeps what it was told", async () => {
    let calls = 0;
    const ask = async (query: string) => {
      calls += 1;
      if (calls > 1)
        return { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] };
      const aliases = [...query.matchAll(/(p\d+): repository/gu)].map((match) => match[1]!);
      return {
        data: Object.fromEntries(
          aliases.map((alias) => [alias, { pullRequest: pull("2026-11-24T10:00:00Z", []) }]),
        ),
      };
    };
    const keys = Array.from({ length: 200 }, (_, number) => ({ repo: "acme/app", number }));
    const result = await refreshPulls(keys, path, { ask, now: () => NOW });
    expect(result.stopped).toBe("GitHub's rate limit was reached");
    expect(result.asked).toBe(40);
    expect(Object.keys((await readCache(path)).pulls)).toHaveLength(40);
  });

  it("reads every commit of a pull request with more than 40", async () => {
    const queries: string[] = [];
    const opened = "2026-11-24T10:00:00Z";
    const before = Array.from({ length: 15 }, () => "2026-11-24T09:00:00Z");
    const after = Array.from({ length: 70 }, () => "2026-11-24T11:00:00Z");
    const nodes = (dates: string[]) => dates.map((authoredDate) => ({ commit: { authoredDate } }));
    const ask = async (query: string) => {
      queries.push(query);
      if (query.includes('before: "c45"')) {
        const commits = {
          totalCount: 85,
          pageInfo: { hasPreviousPage: true, startCursor: "c5" },
          nodes: nodes([...before.slice(5), ...after.slice(0, 30)]),
        };
        return { data: { p0: { pullRequest: { commits } } } };
      }
      if (query.includes('before: "c5"')) {
        const commits = {
          totalCount: 85,
          pageInfo: { hasPreviousPage: false, startCursor: "c0" },
          nodes: nodes(before.slice(0, 5)),
        };
        return { data: { p0: { pullRequest: { commits } } } };
      }
      const commits = {
        totalCount: 85,
        pageInfo: { hasPreviousPage: true, startCursor: "c45" },
        nodes: nodes(after.slice(30)),
      };
      return { data: { p0: { pullRequest: pull(opened, [], { commits }) } } };
    };
    const result = await refreshPulls([{ repo: "acme/app", number: 7 }], path, {
      ask,
      now: () => NOW,
    });
    expect(result).toEqual({ asked: 1, answered: 1 });
    expect(queries).toHaveLength(3);
    expect((await readCache(path)).pulls["acme/app#7"]).toMatchObject({ commits: 85, after: 70 });
  });

  it("asks again about a pull request whose commits it could not all read", async () => {
    const commits = {
      totalCount: 85,
      pageInfo: { hasPreviousPage: true, startCursor: "c45" },
      nodes: [],
    };
    const ask = async (query: string) =>
      query.includes("before:")
        ? { errors: [{ type: "SERVICE_UNAVAILABLE", message: "Something went wrong" }] }
        : { data: { p0: { pullRequest: pull("2026-11-24T10:00:00Z", [], { commits }) } } };
    const result = await refreshPulls([{ repo: "acme/app", number: 7 }], path, {
      ask,
      now: () => NOW,
    });
    expect(result).toEqual({ asked: 1, answered: 0, retry: 1, stopped: "GitHub gave no answer" });
    expect((await readCache(path)).pulls).toEqual({});
  });

  it("skips malformed entries without discarding valid cached answers", async () => {
    const kept = { gone: true, checkedAt: NOW.toISOString() };
    const pulls = { "acme/app#1": null, "acme/app#2": kept, "acme/app#3": false };
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFSP.writeFile(path, JSON.stringify({ version: 2, pulls }));
    expect((await readCache(path)).pulls).toEqual({ "acme/app#2": kept });
  });

  it("asks again when T3 has since seen a pull request in another state", async () => {
    const closed = {
      state: "closed",
      createdAt: "x",
      commits: 2,
      after: 1,
      checkedAt: NOW.toISOString(),
    } as const;
    const now = NOW.getTime() + 86_400_000;
    const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
    // Reopened and merged after GitHub was asked.
    expect(stale(closed, now, { state: "merged", syncedAt: at(60_000) })).toBe(true);
    // T3 saw it before GitHub was asked, or saw the same state.
    expect(stale(closed, now, { state: "merged", syncedAt: at(-60_000) })).toBe(false);
    expect(stale(closed, now, { state: "closed", syncedAt: at(60_000) })).toBe(false);
    expect(stale(closed, now)).toBe(false);
    // One GitHub could not list every commit of stays unchecked, and is not asked about again.
    const {
      commits: _commits,
      after: _after,
      ...unlisted
    } = { ...closed, state: "merged" as const };
    expect(stale(unlisted, now, { state: "merged", syncedAt: at(60_000) })).toBe(false);
    // Once asked again, GitHub's answer is the newer one.
    expect(
      stale({ ...closed, state: "merged", checkedAt: at(120_000) }, now, {
        state: "merged",
        syncedAt: at(60_000),
      }),
    ).toBe(false);
  });

  it("keeps a partial reply's answers, asks again about what failed, and stops at its rate limit", async () => {
    const queries: string[] = [];
    const ask = async (query: string) => {
      queries.push(query);
      const aliases = [...query.matchAll(/(p\d+): repository/gu)].map((match) => match[1]!);
      return {
        data: Object.fromEntries(
          aliases.map((alias) => [
            alias,
            alias === "p1"
              ? null
              : alias === "p2"
                ? { pullRequest: null }
                : { pullRequest: pull("2026-11-24T10:00:00Z", []) },
          ]),
        ),
        errors: [
          { type: "NOT_FOUND", path: ["p2", "pullRequest"], message: "Could not resolve" },
          { type: "RATE_LIMITED", message: "API rate limit exceeded" },
        ],
      };
    };
    const keys = Array.from({ length: 200 }, (_, number) => ({ repo: "acme/app", number }));
    const first = await refreshPulls(keys, path, { ask, now: () => NOW });
    // All four queries in flight say so; the fifth batch is never asked. Of each batch, p1 failed
    // with the query (asked again), p2 was not found (kept as gone), and 38 were answered.
    expect(queries).toHaveLength(4);
    expect(first).toEqual({
      asked: 160,
      answered: 152,
      retry: 4,
      stopped: "GitHub's rate limit was reached",
    });
    const cache = await readCache(path);
    expect(cache.pulls["acme/app#0"]).toMatchObject({ state: "merged" });
    expect(cache.pulls["acme/app#1"]).toBeUndefined();
    expect(cache.pulls["acme/app#2"]).toEqual({ gone: true, checkedAt: NOW.toISOString() });

    const answer = async (query: string) => {
      queries.push(query);
      return { data: {} };
    };
    await refreshPulls(keys, path, { ask: answer, now: () => NOW });
    // The failed alias of each batch, and the batch never asked.
    expect(
      queries
        .slice(4)
        .join("\n")
        .match(/p\d+: repository/gu),
    ).toHaveLength(44);
    expect(queries[4]).toContain("pullRequest(number: 1)");
    expect(queries[4]).not.toContain("pullRequest(number: 2)");
  });

  it("asks again about a pull request whose part of the reply failed", async () => {
    const ask = async () => ({
      data: { p0: { pullRequest: pull("2026-11-24T10:00:00Z", []) }, p1: null },
      errors: [{ type: "SERVICE_UNAVAILABLE", path: ["p1"], message: "Something went wrong" }],
    });
    const keys = [0, 1].map((number) => ({ repo: "acme/app", number }));
    expect(await refreshPulls(keys, path, { ask, now: () => NOW })).toEqual({
      asked: 2,
      answered: 1,
      retry: 1,
    });
    expect(Object.keys((await readCache(path)).pulls)).toEqual(["acme/app#0"]);
  });

  it("shows readerly's progress off a terminal while it asks, then says how it went", async () => {
    let clock = 0;
    const said: string[] = [];
    const ask = async (query: string) => {
      clock += 3000;
      const aliases = [...query.matchAll(/(p\d+): repository/gu)].map((match) => match[1]!);
      return {
        data: Object.fromEntries(
          aliases.map((alias) => [alias, { pullRequest: pull("2026-11-24T10:00:00Z", []) }]),
        ),
      };
    };
    const keys = Array.from({ length: 90 }, (_, number) => ({ repo: "acme/app", number }));
    let started = 0;
    const startProgress = () => {
      started++;
      return createProgress(GITHUB_PROGRESS, {
        unit: "pull requests",
        stderr: { write: (text: string) => said.push(text), isTTY: false },
        now: () => clock,
      });
    };

    await tellRefresh(keys, path, (text) => said.push(text), startProgress, {
      ask,
      now: () => NOW,
    });
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(/^--github: asking GitHub: \d+ of 90 pull requests, \d+%.*\n$/u);
    expect(said[1]).toBe("--github: asked GitHub about 90 pull requests, 90 found\n");

    said.length = 0;
    await tellRefresh([], path, (text) => said.push(text), startProgress);
    expect(said).toEqual(["--github: no host lists a pull request on this machine\n"]);
    expect(started).toBe(1);
  });
});
