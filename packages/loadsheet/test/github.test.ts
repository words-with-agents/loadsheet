import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createProgress } from "readerly";
import {
  batchQuery,
  GITHUB_PROGRESS,
  keptOf,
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

const keysOf = (length: number) =>
  Array.from({ length }, (_, number) => ({ repo: "acme/app", number }));
const openedAt = "2026-11-24T10:00:00Z";
const replies = (query: string) =>
  Object.fromEntries(
    [...query.matchAll(/(p\d+): pullRequest/gu)].map((match) => [match[1]!, pull(openedAt, [])]),
  );
let tmp: string;
let path: string;
beforeEach(async () => {
  tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-github-"));
  path = NodePath.join(tmp, "cache", "github-pulls.json");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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
      const remaining = query.includes('before: "c50"')
        ? 0
        : query.includes('before: "c150"')
          ? 50
          : 150;
      const commits = {
        totalCount: 1244,
        pageInfo: { hasPreviousPage: remaining > 0, startCursor: `c${remaining}` },
        nodes: nodes(remaining ? 100 : 50),
      };
      return { data: { r0: { p0: pull(opened, [], { commits }) } } };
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
    expect(queries).toHaveLength(3);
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

  it("groups interleaved pulls by repository and keeps their original aliases", () => {
    const query = batchQuery([
      { repo: "acme/app.js", number: 12 },
      { repo: "other/app.js", number: 12 },
      { repo: "acme/app.js", number: 13 },
    ]);
    expect(query.match(/repository\(/gu)).toHaveLength(2);
    expect(query).toContain(
      'r0: repository(owner: "acme", name: "app.js") { p0: pullRequest(number: 12)',
    );
    expect(query).toContain(
      'r1: repository(owner: "other", name: "app.js") { p1: pullRequest(number: 12)',
    );
    expect(query).toMatch(/p2: pullRequest\(number: 13\).*r1: repository/su);
    expect(query.match(/commits\(last: 100\)/gu)).toHaveLength(3);
  });

  it("groups interleaved repositories before splitting queries and keeps every answer", async () => {
    const keys = keysOf(80).flatMap(({ number }) => [
      { repo: "acme/gone", number },
      { repo: "acme/app", number },
    ]);
    const queries: string[] = [];
    const ask = async (query: string) => {
      queries.push(query);
      if (query.includes('name: "gone"'))
        return { data: { r0: null }, errors: [{ type: "NOT_FOUND", path: ["r0"] }] };
      return { data: { r0: replies(query) } };
    };
    await refreshPulls(keys, path, { ask, now: () => NOW });
    expect(queries).toHaveLength(2);
    for (const query of queries) expect(query.match(/repository\(/gu)).toHaveLength(1);
    const checkedAt = NOW.toISOString();
    const found = keptOf(pull(openedAt, []), checkedAt);
    expect((await readCache(path)).pulls).toEqual(
      Object.fromEntries(
        keys.map(({ repo, number }) => [
          `${repo}#${number}`,
          repo === "acme/gone" ? { gone: true, checkedAt } : found,
        ]),
      ),
    );
  });

  it("asks in batches, keeps the answers in a private file, and skips what is up to date", async () => {
    const queries: string[] = [];
    const ask = async (query: string) => {
      queries.push(query);
      return { data: { r0: { ...replies(query), p1: null } } };
    };
    const keys = keysOf(85);
    // Not owner/repo: never asked about.
    const odd = [{ repo: 'acme/app") { x }', number: 1 }];

    const first = await refreshPulls([...keys, ...keys, ...odd], path, { ask, now: () => NOW });
    expect(first).toEqual({ asked: 85, answered: 83 });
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
      return { data: { r0: replies(query) } };
    };
    const keys = keysOf(560);
    const result = await refreshPulls(keys, path, { ask, now: () => NOW });
    expect(result.stopped).toBe("GitHub's rate limit was reached");
    expect(calls).toBe(6);
    expect(result.asked).toBe(80);
    expect(Object.keys((await readCache(path)).pulls)).toHaveLength(80);
  });

  it("pools earlier pages across batches and keeps each pull's dates and counts", async () => {
    const queries: string[] = [];
    const ask = async (query: string) => {
      queries.push(query);
      const r0 = replies(query);
      for (const [, alias, id, cursor] of query.matchAll(
        /(p\d+): pullRequest\(number: (\d+)\).*?commits\(last: 100(?:, before: "c(\d+)")?\)/gu,
      )) {
        const number = Number(id);
        if (number % 80) continue;
        const totalCount = number === 0 ? 205 : 180;
        const end = cursor ? Number(cursor) : totalCount;
        const start = Math.max(end - 100, 0);
        const dates = Array.from({ length: end - start }, (_, i) =>
          i + start < 15 ? openedAt : "2026-11-24T11:00:00Z",
        );
        const commits = {
          ...pull(openedAt, dates).commits,
          totalCount,
          pageInfo: { hasPreviousPage: start > 0, startCursor: `c${start}` },
        };
        r0[alias!] = pull(openedAt, [], { commits });
      }
      return { data: { r0 } };
    };
    const result = await refreshPulls(keysOf(81), path, { ask, now: () => NOW });
    expect(result).toEqual({ asked: 81, answered: 81 });
    expect(queries).toHaveLength(4);
    expect(queries[2]).toContain('before: "c105"');
    expect(queries[2]).toContain('before: "c80"');
    expect(queries[3]).toContain('before: "c5"');
    const { pulls } = await readCache(path);
    expect(pulls["acme/app#0"]).toMatchObject({ commits: 205, after: 190 });
    expect(pulls["acme/app#80"]).toMatchObject({ commits: 180, after: 165 });
  });

  it("asks again about a pull request whose commits it could not all read", async () => {
    const commits = {
      totalCount: 145,
      pageInfo: { hasPreviousPage: true, startCursor: "c45" },
      nodes: [],
    };
    const ask = async (query: string) =>
      query.includes("before:")
        ? { errors: [{ type: "SERVICE_UNAVAILABLE", message: "Something went wrong" }] }
        : { data: { r0: { p0: pull(openedAt, [], { commits }) } } };
    const result = await refreshPulls([{ repo: "acme/app", number: 7 }], path, {
      ask,
      now: () => NOW,
    });
    expect(result).toEqual({ asked: 1, answered: 0, retry: 1, stopped: "GitHub gave no answer" });
    expect((await readCache(path)).pulls).toEqual({});
  });

  it("skips malformed entries without discarding valid cached answers", async () => {
    const kept = { gone: true, checkedAt: NOW.toISOString() };
    const pulls = {
      "acme/app#1": null,
      "acme/app#2": kept,
      "acme/app#3": false,
      "acme/app#4": [],
      ["__proto__"]: kept,
      constructor: 1,
    };
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFSP.writeFile(path, JSON.stringify({ version: 2, pulls }));
    const cached = (await readCache(path)).pulls;
    expect(cached).toStrictEqual({ "acme/app#2": kept, ["__proto__"]: kept });
    expect(Object.getPrototypeOf(cached)).toBe(Object.prototype);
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
      return {
        data: { r0: { ...replies(query), p1: null, p2: null } },
        errors: [
          { type: "NOT_FOUND", path: ["r0", "p2"], message: "Could not resolve" },
          { type: "RATE_LIMITED", message: "API rate limit exceeded" },
        ],
      };
    };
    const keys = keysOf(560);
    const first = await refreshPulls(keys, path, { ask, now: () => NOW });
    // Six queries are already in flight. The seventh batch must wait until the next run.
    expect(queries).toHaveLength(6);
    expect(first).toEqual({
      asked: 480,
      answered: 468,
      retry: 6,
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
        .slice(6)
        .join("\n")
        .match(/p\d+: pullRequest/gu),
    ).toHaveLength(86);
    expect(queries[6]).toContain("pullRequest(number: 1)");
    expect(queries[6]).not.toContain("pullRequest(number: 2)");
  });

  it("isolates missing and failed pulls, repositories and nested commit errors", async () => {
    const ask = async () => ({
      data: {
        r0: { p0: pull(openedAt, []), p1: null, p2: pull(openedAt, []) },
        r1: null,
        r2: null,
      },
      errors: [
        { type: "NOT_FOUND", path: ["r0", "p1"] },
        { type: "SERVICE_UNAVAILABLE", path: ["r0", "p2", "commits"] },
        { type: "SERVICE_UNAVAILABLE", path: ["r1"] },
        { type: "NOT_FOUND", path: ["r2"] },
      ],
    });
    const keys = [
      ...keysOf(3),
      { repo: "acme/gone", number: 1 },
      { repo: "acme/gone", number: 2 },
      { repo: "acme/busy", number: 1 },
    ];
    expect(await refreshPulls(keys, path, { ask, now: () => NOW })).toEqual({
      asked: 6,
      answered: 1,
      retry: 2,
    });
    const { pulls } = await readCache(path);
    expect(Object.keys(pulls)).toEqual(["acme/app#0", "acme/app#1", "acme/gone#1", "acme/gone#2"]);
    expect(pulls["acme/app#1"]).toMatchObject({ gone: true });
  });

  it("recovers from two dropped connections without counting a pull twice", async () => {
    let calls = 0;
    const ask = async (query: string) => {
      if (++calls <= 2) throw new Error("unexpected EOF");
      return { data: { r0: replies(query) } };
    };
    expect(await refreshPulls(keysOf(1000), path, { ask })).toEqual({
      asked: 1000,
      answered: 1000,
    });
    expect(calls).toBe(15);
    expect(Object.keys((await readCache(path)).pulls)).toHaveLength(1000);
  });

  it("cancels a pending retry when another batch reaches the rate limit", async () => {
    let calls = 0;
    const ask = async () => {
      if (++calls === 1) throw new Error("unexpected EOF");
      return { errors: [{ type: "RATE_LIMITED" }] };
    };
    expect((await refreshPulls(keysOf(81), path, { ask })).stopped).toBe(
      "GitHub's rate limit was reached",
    );
    expect(calls).toBe(2);
  });

  it("bounds retries and saves other batches when a connection stays down", async () => {
    let calls = 0;
    const ask = async (query: string) => {
      if (query.includes("number: 80)")) {
        calls++;
        throw new Error("ECONNRESET");
      }
      return { data: { r0: replies(query) } };
    };
    expect(await refreshPulls(keysOf(81), path, { ask })).toEqual({
      asked: 80,
      answered: 80,
      stopped: "ECONNRESET",
    });
    expect(calls).toBe(3);
    expect(Object.keys((await readCache(path)).pulls)).toHaveLength(80);
  });

  const fakeGh = async (script: string) => {
    await NodeFSP.writeFile(NodePath.join(tmp, "gh"), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
    vi.stubEnv("PATH", tmp);
    vi.stubEnv("GH_TOKEN", "");
    vi.stubEnv("GITHUB_TOKEN", "");
  };

  it.each(["exit 1", "exit 0"])(
    "falls back to gh api on failed or empty token lookup (%s)",
    async (exit) => {
      await fakeGh(`
      if [ "$*" = "auth token --hostname github.com" ]; then ${exit}; fi
      [ "$1 $2 $3 $4 $5" = "api graphql --hostname github.com -f" ] || exit 1
      echo '${JSON.stringify({ data: { r0: { p0: pull(openedAt, []) } } })}'
    `);
      expect(await refreshPulls(keysOf(1), path)).toEqual({ asked: 1, answered: 1 });
    },
  );

  it("retries a gh server error even when gh writes a JSON response", async () => {
    await fakeGh(`
      if [ "$1" = auth ]; then exit 1; fi
      if [ ! -f "$0.tried" ]; then
        : > "$0.tried"
        echo '{"message":"Bad gateway"}'
        echo "gh: Bad gateway (HTTP 502)" >&2
        exit 1
      fi
      echo '${JSON.stringify({ data: { r0: { p0: pull(openedAt, []) } } })}'
    `);
    expect(await refreshPulls(keysOf(1), path)).toEqual({ asked: 1, answered: 1 });
  });

  it("uses gh credentials for github.com, retries a 502, and never saves the token", async () => {
    await fakeGh("echo test-credential");
    const request = vi
      .fn()
      .mockResolvedValueOnce(new Response("Bad gateway", { status: 502 }))
      .mockResolvedValueOnce(Response.json({ data: { r0: { p0: pull(openedAt, []) } } }));
    vi.stubGlobal("fetch", request);
    expect(await refreshPulls(keysOf(1), path)).toEqual({ asked: 1, answered: 1 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledWith(
      "https://api.github.com/graphql",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer test-credential",
          "User-Agent": "loadsheet",
        }),
      }),
    );
    expect(await NodeFSP.readFile(path, "utf8")).not.toContain("test-credential");
  });

  it("does not print a fetch failure containing the credential", async () => {
    await fakeGh("echo test-credential");
    const request = vi.fn().mockRejectedValue(new Error("Bearer test-credential"));
    vi.stubGlobal("fetch", request);
    const result = await refreshPulls(keysOf(1), path);
    expect(result.stopped).toBe("GitHub fetch failed");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403, 404, 429])("does not retry or echo an HTTP %i refusal", async (status) => {
    await fakeGh("echo test-credential");
    const request = vi
      .fn()
      .mockResolvedValue(Response.json({ message: "test-credential" }, { status }));
    vi.stubGlobal("fetch", request);
    const result = await refreshPulls(keysOf(1), path);
    expect(result.stopped).toBe(
      status === 429 ? "GitHub's rate limit was reached" : "GitHub gave no answer",
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("shows readerly's progress off a terminal while it asks, then says how it went", async () => {
    let clock = 0;
    const said: string[] = [];
    const ask = async (query: string) => {
      clock += 3000;
      return { data: { r0: replies(query) } };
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

  it("uses GH_TOKEN or GITHUB_TOKEN from env without spawning gh", async () => {
    const marker = NodePath.join(tmp, "gh-was-called");
    await fakeGh(`touch "${marker}"\nexit 1`);
    vi.stubEnv("GH_TOKEN", "  env-gh-token  ");
    vi.stubEnv("GITHUB_TOKEN", "env-github-token");
    const request = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(Response.json({ data: { r0: { p0: pull(openedAt, []) } } })),
      );
    vi.stubGlobal("fetch", request);

    expect(await refreshPulls(keysOf(1), path)).toEqual({ asked: 1, answered: 1 });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "https://api.github.com/graphql",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer env-gh-token" }),
      }),
    );
    await expect(NodeFSP.access(marker)).rejects.toThrow();

    // Whitespace-only GH_TOKEN falls through to GITHUB_TOKEN without spawning gh.
    vi.stubEnv("GH_TOKEN", "   ");
    vi.stubEnv("GITHUB_TOKEN", "fallback-github-token");
    request.mockClear();
    const secondPath = NodePath.join(tmp, "cache", "github-pulls-2.json");
    expect(await refreshPulls(keysOf(1), secondPath)).toEqual({ asked: 1, answered: 1 });
    expect(request).toHaveBeenCalledWith(
      "https://api.github.com/graphql",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer fallback-github-token" }),
      }),
    );
    await expect(NodeFSP.access(marker)).rejects.toThrow();
  });
});
