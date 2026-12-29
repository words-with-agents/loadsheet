import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { Worker, type ResourceLimits } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { defineHarness, foldFacts, type Harness, type SessionDriver } from "../src/index.ts";
import {
  MIN_POOLED_BYTES,
  openStoreReader,
  openTranscriptPool,
  readTranscriptTally,
  scanMachine,
  workersFor,
  type ScanProgress,
} from "../src/node/index.ts";
import { decodeTally, openTally } from "../src/node/cache-tally.ts";
import { countingFormat, usageFacts } from "./workers/format.ts";
import { driverStore, jsonDriver, sqliteDriver, storedHarness } from "./workers/stored.ts";

const worker = new URL("./workers/worker.ts", import.meta.url);
const transcriptOnly = new URL("./workers/transcript-only.ts", import.meta.url);
const NOW = new Date("2026-11-24T15:00:00.000Z");

const harness = (id: string): Harness =>
  defineHarness({
    id,
    signals: {
      listing: "none",
      modelUse: "exact",
      userUse: "none",
      instructions: "none",
      mcp: "none",
      tokens: "none",
      usage: "none",
      cacheTtl: "none",
      turns: "none",
      hours: "none",
      tools: "none",
      limits: "none",
    },
    inventory: async () => [],
    machine: {
      home: (place) => `${place.home}/.counting`,
      sources: () => [],
      roots: (place) => [`${place.home}/.counting/sessions`],
      inventory: async () => [],
      transcripts: countingFormat,
    },
  }) as Harness;

let home: string;

beforeEach(async () => {
  home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-workers-"));
  const dir = `${home}/.counting/sessions`;
  await NodeFSP.mkdir(dir, { recursive: true });
  // More files than the pool's minimum, and one cut off mid-line, which is read again next run.
  for (let index = 0; index < 20; index += 1) {
    const day = `2026-11-${String(18 + (index % 7)).padStart(2, "0")}`;
    const uses = Array.from({ length: index + 1 }, (_, n) => ({
      t: "use",
      item: `skill:s${n % 3}`,
    }));
    const lines = [{ t: "start", day }, ...uses].map((line) => JSON.stringify(line));
    const cut = index === 0 ? '{"t":"use","item":"skill:s9"' : "";
    await NodeFSP.writeFile(`${dir}/${index}.jsonl`, `${lines.join("\n")}\n${cut}`);
  }
});

afterEach(async () => {
  await NodeFSP.rm(home, { recursive: true, force: true });
});

const scan = (options: {
  worker?: URL;
  workers?: number;
  cacheDir: string | false;
  id?: string;
  onProgress?: (progress: ScanProgress) => void;
}) =>
  scanMachine({
    harnesses: [harness(options.id ?? "counting")],
    days: 7,
    tool: "loadsheet@0.0.0-test",
    machine: "test-machine",
    now: NOW,
    place: { home, env: {} },
    cacheDir: options.cacheDir,
    // One file read at a time on this thread, so reads end in the order they start.
    concurrency: 1,
    ...(options.worker
      ? { worker: options.worker, workers: options.workers ?? 3, minPooledBytes: 0 }
      : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
  });

const sizes = async () => {
  const dir = `${home}/.counting/sessions`;
  const names = await NodeFSP.readdir(dir);
  return Promise.all(names.map(async (name) => (await NodeFSP.stat(`${dir}/${name}`)).size));
};

describe("scanMachine on worker threads", () => {
  it("preserves unsplit tokens and pulls from fresh, appended and cached transcripts", async () => {
    const path = `${home}/.counting/sessions/usage.jsonl`;
    const line = '{"t":"usage"}\n';
    const cacheDir = NodePath.join(home, "cache");
    const check = async (runs: number, options: Parameters<typeof scan>[0]) => {
      const { usage } = foldFacts(
        "counting",
        Array.from({ length: runs }, () => usageFacts).flat(),
      );
      expect((await scan(options)).usage).toEqual(usage);
    };
    await NodeFSP.writeFile(path, line);
    await check(1, { cacheDir: false });
    await check(1, { cacheDir: false, worker: transcriptOnly });
    await check(1, { cacheDir });
    await NodeFSP.appendFile(path, line);
    await check(2, { cacheDir, worker: transcriptOnly });
    await check(2, { cacheDir });
  });

  it("gives the Scan this thread gives, and a cache this thread reads", async () => {
    const inline = await scan({ cacheDir: false });
    expect(inline.sessions.length).toBeGreaterThan(0);
    const cacheDir = NodePath.join(home, "cache");
    expect(await scan({ worker, cacheDir })).toEqual(inline);
    expect(await scan({ cacheDir })).toEqual(inline);
  });

  it("sends a cached position once and restores its state on demand", async () => {
    const pool = openTranscriptPool(worker, 1);
    try {
      const job = { harness: "counting", path: home + "/.counting/sessions/1.jsonl" };
      const inline = await readTranscriptTally(countingFormat, job);
      const size = (await NodeFSP.stat(job.path)).size;
      const pooled = await pool.read(job, size);
      expect(pooled?.encodedState).toBeDefined();
      expect(pooled?.position).toStrictEqual(inline?.position);
      const uncached = await pool.read({ ...job, cache: false }, size);
      expect(uncached?.encodedState).toBeUndefined();
      expect(uncached?.position).toStrictEqual(inline?.position);
    } finally {
      await pool.close();
    }
  });

  it("fails the scan when a worker has no format for the harness", async () => {
    await expect(scan({ worker, cacheDir: false, id: "unknown" })).rejects.toThrow(
      "No transcript format for unknown",
    );
  });

  it("strips place.env when posting TranscriptJobs to workers while keeping path fields", async () => {
    const source = `import { parentPort } from "node:worker_threads";
      parentPort.on("message", ({ id, job }) => parentPort.postMessage({ id, read: job.place }));`;
    const pool = openTranscriptPool(
      new URL(`data:text/javascript,${encodeURIComponent(source)}`),
      1,
    );
    try {
      const received = await pool.read(
        {
          harness: "counting",
          path: "unused.jsonl",
          place: {
            home: "/home/test",
            cwd: "/home/test/app",
            pathStyle: "posix",
            env: { SECRET: "should-not-clone", PATH: "/usr/bin" },
          },
        },
        1,
      );
      expect(received).toEqual({
        home: "/home/test",
        cwd: "/home/test/app",
        pathStyle: "posix",
        env: {},
      });
    } finally {
      await pool.close();
    }
  });
});

describe("scanMachine's stores on a worker thread", () => {
  it("keeps each driver's sessions on its worker until the matching stores read", async () => {
    const place = { home, env: {} };
    const reader = openStoreReader(worker);
    const drivers = () => reader.drivers({ names: [jsonDriver.name], place, sinceMs: 0 });
    const stores = (driven: Awaited<ReturnType<typeof drivers>>) =>
      reader.stores({
        machines: [],
        extra: [],
        place,
        driven,
        usage: { window: ["2026-11-18", "2026-11-24"], sinceMs: 0 },
        listed: new Map(),
        withSessions: new Map(),
      });
    try {
      await NodeFSP.mkdir(`${home}/.drive/x`, { recursive: true });
      const path = `${home}/.drive/x/session.json`;
      await NodeFSP.writeFile(path, JSON.stringify({ id: "one", day: "2026-11-21" }));
      const first = await drivers();
      expect(first.ids.get("stored")?.get("one")).toBe("driver");
      expect(first.sessions).toEqual([]);
      await NodeFSP.writeFile(path, JSON.stringify({ id: "two", day: "2026-11-22" }));
      const second = await drivers();
      expect((await stores(second)).usage?.sessions[0]?.day).toBe("2026-11-22");
      expect((await stores(first)).usage?.sessions[0]?.day).toBe("2026-11-21");
      await expect(stores(first)).rejects.toThrow("already consumed");
    } finally {
      await reader.close();
    }
  });

  it("reads small folder edits and folder drivers without starting the store worker", async () => {
    const read = (storeWorker: URL | string, cacheDir: string | false = `${home}/cache`) =>
      scanMachine({
        harnesses: [storedHarness],
        stores: [driverStore],
        drivers: [jsonDriver],
        days: 7,
        now: NOW,
        tool: "test",
        place: { home, env: {} },
        storeWorker,
        cacheDir,
      });
    // The Worker constructor itself rejects a bare filename, even if no request is sent.
    const invalid = "invalid-worker";
    await read(invalid, false);
    await read(invalid);
    const path = `${home}/.fold/a/meta.json`;
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFSP.writeFile(path, JSON.stringify({ day: "2026-11-20" }));
    const cold = await read(invalid);
    expect(cold.usage?.sessions[0]?.sessions).toBe(1);
    expect(await read(invalid)).toEqual(cold);
    await NodeFSP.appendFile(path, " ");
    expect(await read(invalid)).toEqual(cold);
    await NodeFSP.mkdir(`${home}/.drive/x`, { recursive: true });
    const record = `${home}/.drive/x/session.json`;
    const id = "unhashed-driver-session";
    await NodeFSP.writeFile(record, JSON.stringify({ id, day: "2026-11-22" }));
    const folderOnly = await scanMachine({
      harnesses: [],
      drivers: [jsonDriver],
      days: 7,
      now: NOW,
      tool: "test",
      place: { home, env: {} },
      storeWorker: invalid,
      cacheDir: `${home}/folder-only`,
    });
    expect(folderOnly.usage?.sessions[0]?.sessions).toBe(1);
    await expect(NodeFSP.stat(`${home}/folder-only`)).rejects.toMatchObject({ code: "ENOENT" });
    const driven = await read(invalid);
    expect(driven.usage?.sessions).toHaveLength(2);
    expect(driven).toStrictEqual(await read(worker, false));
    for (const file of await NodeFSP.readdir(`${home}/cache`)) {
      expect(await NodeFSP.readFile(`${home}/cache/${file}`, "utf8")).not.toContain(id);
    }
    await NodeFSP.unlink(record);
    expect(await read(invalid)).toStrictEqual(cold);
  });

  it("skips the store worker for a cached empty SQLite driver, and spawns it on miss, non-empty, or cacheDir: false", async () => {
    const dbPath = `${home}/.drive.sqlite`;
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE sessions (id TEXT, day TEXT)");
    db.close();
    const cacheDir = `${home}/cache`;
    const read = (
      storeWorker: URL | string,
      cache: string | false = cacheDir,
      drivers: readonly SessionDriver[] = [sqliteDriver],
    ) =>
      scanMachine({
        harnesses: [storedHarness],
        stores: [driverStore],
        drivers,
        days: 7,
        now: NOW,
        tool: "test",
        place: { home, env: {} },
        storeWorker,
        cacheDir: cache,
      });

    // Uncached SQLite driver misses probeDriver and spawns the store worker.
    await expect(read(transcriptOnly)).rejects.toThrow("This worker reads no stores");
    const warm = await read(worker);
    expect(warm.usage).toBeUndefined();

    // Cached empty SQLite driver hits probeDriver and never spawns the store worker.
    expect(await read("invalid-worker")).toEqual(warm);

    // cacheDir: false bypasses the driver cache and still spawns the store worker.
    await expect(read(transcriptOnly, false)).rejects.toThrow("This worker reads no stores");
    expect(await read(worker, false)).toEqual(warm);

    // A non-empty SQLite driver changes the DB stamp, spawns the worker, and stays uncached.
    const update = new DatabaseSync(dbPath);
    update.exec("INSERT INTO sessions (id, day) VALUES ('s1', '2026-11-21')");
    update.close();
    await expect(read(transcriptOnly)).rejects.toThrow("This worker reads no stores");
    const populated = await read(worker);
    expect(populated.usage?.sessions[0]).toMatchObject({ day: "2026-11-21", sessions: 1 });
    await expect(read(transcriptOnly)).rejects.toThrow("This worker reads no stores");

    // A folder driver can run inline alongside a cached empty SQLite driver.
    const reset = new DatabaseSync(dbPath);
    reset.exec("DELETE FROM sessions");
    reset.close();
    await read(worker);
    expect(await read("invalid-worker")).toEqual(warm);
    await NodeFSP.mkdir(`${home}/.drive`);
    expect(await read("invalid-worker", cacheDir, [sqliteDriver, jsonDriver])).toEqual(warm);
  });

  it("rejects missing and duplicate store ids instead of reading another store", async () => {
    await NodeFSP.mkdir(`${home}/.driver`, { recursive: true });
    const read = (storeWorker: URL) =>
      scanMachine({
        harnesses: [],
        stores: [{ ...driverStore, id: "missing" }],
        storeWorker,
        tool: "test",
        days: 7,
        place: { home, env: {} },
        cacheDir: false,
      });
    await expect(read(worker)).rejects.toThrow("no store driver/missing");
    const duplicate = new URL("./workers/duplicate-stores.ts", import.meta.url);
    await expect(read(duplicate)).rejects.toThrow("duplicate store driver/driver-sessions");
  });

  it("gives the usage this thread gives, from a harness's store, an unowned one and a driver", async () => {
    for (const [root, id, day] of [
      [".fold", "a", "2026-11-20"],
      [".fold", "b", "2026-11-21"],
      [".driver", "c", "2026-11-22"],
    ] as const) {
      await NodeFSP.mkdir(`${home}/${root}/${id}`, { recursive: true });
      await NodeFSP.writeFile(`${home}/${root}/${id}/meta.json`, JSON.stringify({ day }));
    }
    await NodeFSP.mkdir(`${home}/.drive/x`, { recursive: true });
    await NodeFSP.writeFile(
      `${home}/.drive/x/d.json`,
      JSON.stringify({ id: "d", day: "2026-11-23" }),
    );
    const stores = (workers: { worker?: URL; storeWorker?: URL } = {}) =>
      scanMachine({
        harnesses: [storedHarness],
        stores: [driverStore],
        drivers: [jsonDriver],
        days: 7,
        tool: "loadsheet@0.0.0-test",
        machine: "test-machine",
        now: NOW,
        place: { home, env: {} },
        cacheDir: false,
        ...workers,
      });
    const inline = await stores();
    expect(inline.usage?.sessions.reduce((sum, cell) => sum + cell.sessions, 0)).toBe(4);
    expect(await stores({ storeWorker: worker })).toEqual(inline);
    expect(await stores({ worker: transcriptOnly })).toEqual(inline);
    await expect(stores({ storeWorker: transcriptOnly })).rejects.toThrow(
      "This worker reads no stores",
    );
  });
});

describe("worker failures", () => {
  const job = { harness: "counting", path: "unused.jsonl" };

  it.each([
    ['throw new Error("startup failed")', "startup failed"],
    ["process.exit(0)", "A transcript reader exited with code 0"],
  ])("rejects reads submitted after the worker runs %s", async (source, message) => {
    const on = vi.spyOn(Worker.prototype, "on");
    const pool = openTranscriptPool(new URL(`data:text/javascript,${encodeURIComponent(source)}`));
    try {
      pool.grow(1);
      const thread = on.mock.contexts[0] as Worker;
      on.mockRestore();
      await new Promise<void>((resolve) => thread.once("exit", () => resolve()));
      await expect(pool.read(job, 1)).rejects.toThrow(message);
    } finally {
      on.mockRestore();
      await pool.close();
    }
  });

  it("rejects assigned and queued reads when a worker dies", async () => {
    const source = `import { parentPort } from "node:worker_threads";
      parentPort.once("message", () => { throw new Error("worker failed"); });`;
    const pool = openTranscriptPool(
      new URL(`data:text/javascript,${encodeURIComponent(source)}`),
      1,
    );
    try {
      await Promise.all(
        [1, 2, 3].map((bytes) => expect(pool.read(job, bytes)).rejects.toThrow("worker failed")),
      );
    } finally {
      await pool.close();
    }
  });
});

describe("worker memory", () => {
  it("limits both generations of a transcript reader", async () => {
    const source = `import { parentPort, resourceLimits } from "node:worker_threads";
      parentPort.on("message", ({ id }) => parentPort.postMessage({ id, read: resourceLimits }));`;
    const url = new URL(`data:text/javascript,${encodeURIComponent(source)}`);
    const plain = new Worker(url);
    const pool = openTranscriptPool(url, 1);
    try {
      plain.postMessage({ id: 0 });
      const [{ read: unlimited }] = (await once(plain, "message")) as [{ read: ResourceLimits }];
      const limits = (await pool.read(
        { harness: "counting", path: "unused.jsonl" },
        1,
      )) as ResourceLimits;
      expect(limits.maxYoungGenerationSizeMb).toBe(4);
      expect(unlimited.maxYoungGenerationSizeMb).toBeGreaterThan(4);
      expect(limits.maxOldGenerationSizeMb).toBe(64);
    } finally {
      await Promise.all([plain.terminate(), pool.close()]);
    }
  });
});

describe("scheduling reads", () => {
  // One thread holds two reads at once and ends them in the order it got them.
  it.each([
    ["on this thread", {}],
    ["on one worker thread", { worker, workers: 1 }],
  ])("reads the largest files first, %s, and counts progress in bytes", async (_, threads) => {
    const seen: ScanProgress[] = [];
    await scan({ ...threads, cacheDir: false, onProgress: (progress) => seen.push(progress) });
    const all = await sizes();
    const total = all.reduce((sum, size) => sum + size, 0);
    expect(seen[0]).toEqual({ done: 0, total: 20, doneBytes: 0, totalBytes: total });
    expect(seen.at(-1)).toEqual({ done: 20, total: 20, doneBytes: total, totalBytes: total });
    const read = seen
      .slice(1)
      .map((progress, index) => progress.doneBytes - seen[index]!.doneBytes);
    expect(read).toEqual(all.sort((a, b) => b - a));
  });

  it("counts the bytes the cache holds as read at once", async () => {
    const dir = `${home}/.counting/sessions`;
    // Complete lines only, so every file is cached.
    await NodeFSP.writeFile(`${dir}/0.jsonl`, '{"t":"start","day":"2026-11-18"}\n');
    const cacheDir = NodePath.join(home, "cache");
    await scan({ cacheDir });
    const appended = '{"t":"use","item":"skill:s1"}\n';
    await NodeFSP.appendFile(`${dir}/5.jsonl`, appended);
    const total = (await sizes()).reduce((sum, size) => sum + size, 0);
    const seen: ScanProgress[] = [];
    await scan({ cacheDir, onProgress: (progress) => seen.push(progress) });
    expect(seen).toEqual([
      { done: 19, total: 20, doneBytes: total - appended.length, totalBytes: total },
      { done: 20, total: 20, doneBytes: total, totalBytes: total },
    ]);
  });

  it("starts reads queued before a thread largest first, and ties in the order they came", async () => {
    const pool = openTranscriptPool(worker);
    const dir = `${home}/.counting/sessions`;
    const ended: string[] = [];
    const reads = [3, 7, 1, 7, 5].map((bytes, index) =>
      pool
        .read({ harness: "counting", path: `${dir}/${index}.jsonl` }, bytes)
        .then(() => ended.push(`${index}`)),
    );
    expect(pool.size).toBe(0);
    pool.grow(1);
    try {
      await Promise.all(reads);
    } finally {
      await pool.close();
    }
    expect(ended).toEqual(["1", "3", "4", "0", "2"]);
  });

  it("starts no worker thread for little to read, and more as the bytes grow, up to the most allowed", () => {
    const MB = 1024 * 1024;
    expect(workersFor(2_000, MIN_POOLED_BYTES - 1, 15)).toBe(0);
    expect(workersFor(2_000, MIN_POOLED_BYTES, 15)).toBe(2);
    expect(workersFor(30, 100 * MB, 15)).toBe(3);
    expect(workersFor(2_000, 1350 * MB, 15)).toBe(7);
    expect(workersFor(2_000, 8 * 1024 * MB, 15)).toBe(11);
    expect(workersFor(2_000, 1024 * 1024 * MB, 15)).toBe(15);
    expect(workersFor(2, 8 * 1024 * MB, 15)).toBe(2);
    expect(workersFor(2_000, 8 * 1024 * MB, 0)).toBe(0);
    expect(workersFor(3, 100, 15, 0)).toBe(1);
  });
});

describe("readTranscriptTally query filtering", () => {
  it("drops query-only sections for rules and none modes while keeping all counters needed", async () => {
    const file = `${home}/.counting/sessions/query-filter.jsonl`;
    await NodeFSP.writeFile(file, '{"t":"all"}\n');
    const format = {
      markers: ['"t":"'] as const,
      initial: () => ({}),
      parse: (): ReturnType<typeof countingFormat.parse> => [
        { type: "session", day: "2026-11-20", via: "cli" },
        {
          type: "tokens",
          day: "2026-11-20",
          via: "cli",
          tokens: 500,
          threadId: "th1",
          project: "~/p",
          at: 1_795_100_000,
        },
        {
          type: "usage-tokens",
          day: "2026-11-20",
          via: "cli",
          project: "~/p",
          thread: "main",
          model: "m1",
          threadId: "th1",
          at: 1_795_100_000,
          since: 1_795_100_000,
          input: 100,
          output: 20,
          reasoning: 0,
          cacheRead: 200,
          cacheWrite: 10,
          cacheWrite5m: 10,
          cacheWrite1h: 0,
          cacheRewrite: 0,
        },
        { type: "usage-tool", day: "2026-11-20", thread: "main", tool: "Read", threadId: "th1" },
        {
          type: "compaction",
          day: "2026-11-20",
          via: "cli",
          project: "~/p",
          thread: "main",
          threadId: "th1",
          first: true,
          manual: false,
        },
        {
          type: "usage-wake",
          day: "2026-11-20",
          via: "cli",
          project: "~/p",
          thread: "main",
          threadId: "th1",
          kind: "pull",
        },
      ],
    };
    const size = (await NodeFSP.stat(file)).size;
    const decode = async (queries: "all" | "rules" | "none") => {
      const res = await readTranscriptTally(format, {
        harness: "counting",
        path: file,
        size,
        queries,
      });
      return decodeTally(openTally(res!.fresh), res!.strings);
    };
    const all = await decode("all");
    const rules = await decode("rules");
    const none = await decode("none");

    expect(all.threadTokens?.length).toBe(1);
    expect(all.threadTools?.length).toBe(1);
    expect(all.threadCompactions?.length).toBe(1);
    expect(all.firsts?.length).toBe(1);
    expect(all.spend?.length).toBe(1);
    expect(all.wakes?.length).toBe(1);

    expect(rules.threadTokens).toBeUndefined();
    expect(rules.threadTools).toBeUndefined();
    expect(rules.threadCompactions).toBeUndefined();
    expect(rules.firsts).toBeUndefined();
    expect(rules.spend).toEqual(all.spend);
    expect(rules.wakes).toEqual(all.wakes);
    expect(rules.usage).toEqual(all.usage);
    expect(rules.sessions).toEqual(all.sessions);

    expect(none.threadTokens).toBeUndefined();
    expect(none.threadTools).toBeUndefined();
    expect(none.threadCompactions).toBeUndefined();
    expect(none.firsts).toBeUndefined();
    expect(none.spend).toBeUndefined();
    expect(none.wakes).toBeUndefined();
    expect(none.usage).toEqual(all.usage);
    expect(none.sessions).toEqual(all.sessions);
  });
});

it("parses a single 8 MiB JSON line in a capped worker and reuses the reader", async () => {
  const size = 8 * 1024 * 1024;
  const path = NodePath.join(home, "large.jsonl");
  const prefix = '{"t":"start","day":"2026-11-24","pad":"';
  await NodeFSP.writeFile(path, prefix + "x".repeat(size - prefix.length - 2) + '"}\n');
  const pool = openTranscriptPool(worker, 1);
  try {
    const job = { harness: "counting", path, size: size + 1 };
    const read = await pool.read(job, job.size);
    expect(read?.position.offset).toBe(size + 1);
    expect(read?.fallbackHint).toBeNull();
    expect(decodeTally(openTally(read!.fresh), read!.strings).sessions).toMatchObject([
      { sessions: 1 },
    ]);
    const next = { harness: "counting", path: home + "/.counting/sessions/1.jsonl" };
    expect(await pool.read(next, 100)).toStrictEqual(
      await readTranscriptTally(countingFormat, next),
    );
  } finally {
    await pool.close();
  }
});

it("hints only at possible fallbacks, using the committed state", async () => {
  const job = { harness: "counting", path: home + "/.counting/sessions/1.jsonl" };
  const hint = { from: "child", to: "parent" };
  const format = {
    ...countingFormat,
    threadFallback: (state: { day?: string }, listed: ReadonlySet<string>) =>
      state.day && !listed.has(hint.from) ? hint : undefined,
  };
  const read = await readTranscriptTally(format, job);
  expect(read?.fallbackHint).toStrictEqual(hint);
  expect(
    format.threadFallback(read!.position.state as { day?: string }, new Set(["child"])),
  ).toBeUndefined();
  await NodeFSP.writeFile(job.path, '{"t":"start","day":"2026-11-24"}');
  expect((await readTranscriptTally(format, job))?.fallbackHint).toBeNull();
});
