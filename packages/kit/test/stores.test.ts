import { writeFileSync } from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { findCanary, findCanaryInDir } from "@loadsheet/fixtures";
import { parseScan, type Signal, type Grade } from "@loadsheet/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  defineHarness,
  type FolderStore,
  type Harness,
  type SqliteSessionDriver,
  type SqliteStore,
  type StoreFact,
  type StoreRow,
} from "../src/index.ts";
import { StoreBatch } from "../src/node/stores.ts";
import { readDrivers, readStores } from "../src/node/scan-stores.ts";
import { databaseStamp, probeSqlite } from "../src/node/store-cache.ts";
import { readDriver, readStore, scanMachine } from "../src/node/index.ts";

const NOW = new Date("2026-11-24T15:00:00.000Z");
// The 7-day window ending on NOW starts on 2026-11-18.
const SINCE = Date.parse("2026-11-18T00:00:00.000Z");
const IN = Date.parse("2026-11-20T10:00:00.000Z");
const BEFORE = Date.parse("2026-11-10T10:00:00.000Z");

let tmp: string;
let home: string;

beforeEach(async () => {
  tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-stores-"));
  home = NodePath.join(tmp, "home");
  await NodeFSP.mkdir(home, { recursive: true });
});

afterEach(async () => {
  await NodeFSP.rm(tmp, { recursive: true, force: true });
});

const place = () => ({ home, env: {} });

const tokens = (day: string, project: string, input: number, output: number): StoreFact => ({
  type: "usage-tokens",
  day,
  via: "cli",
  project,
  thread: "main",
  model: "m",
  input,
  output,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRewrite: 0,
});

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A store over `<home>/.db/sessions.db`: one row per session, its start, folder and tokens. */
const sqliteStore = (overrides: Partial<SqliteStore> = {}): SqliteStore => ({
  kind: "sqlite",
  name: "sessions.db",
  path: (at) => `${at.home}/.db/sessions.db`,
  query: "SELECT at, cwd, input, output FROM sessions WHERE at >= $since ORDER BY at",
  since: "ms",
  facts: (rows) =>
    rows.flatMap((row) => {
      const day = dayOf(Number(row.at));
      const project = String(row.cwd);
      return [
        { type: "usage-session", day, via: "cli", project, thread: "main" } as const,
        tokens(day, project, Number(row.input), Number(row.output)),
      ];
    }),
  ...overrides,
});

const makeDb = (wal: boolean) => {
  const path = `${home}/.db/sessions.db`;
  const db = new DatabaseSync(path);
  db.exec("PRAGMA synchronous = OFF");
  if (wal) db.exec("PRAGMA journal_mode = WAL");
  db.exec(
    "CREATE TABLE sessions (at INTEGER, cwd TEXT, input INTEGER, output INTEGER, title TEXT)",
  );
  const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)");
  insert.run(IN, "~/code/app", 100, 10, "a private title");
  insert.run(IN + 1000, "~/code/app", 20, 2, "a private title");
  insert.run(BEFORE, "~/old", 999, 999, "a private title");
  return db;
};

const listing = async () => (await NodeFSP.readdir(`${home}/.db`)).sort();

const scanStores = (...stores: SqliteStore[]) =>
  readStores(
    [],
    stores.map((store) => ({ ...store, harness: "test" })),
    place(),
    { window: ["2026-11-18", "2026-11-24"], sinceMs: SINCE },
    new Map(),
    new Map(),
    { sessions: [], ids: new Map(), unread: new Map() },
  );

describe("SQLite handles in one scan", () => {
  it("streams a joined query once in query-only mode with in-memory temporary tables", async () => {
    await NodeFSP.mkdir(`${home}/.db`);
    makeDb(false).close();
    const seen: StoreRow[] = [];
    const store = {
      ...sqliteStore({
        query: `SELECT at, temp_store, query_only FROM sessions, pragma_temp_store, pragma_query_only
          WHERE at >= $since ORDER BY at DESC`,
      }),
      stream: true,
      *join(rows: Iterable<StoreRow>) {
        expect(Array.isArray(rows)).toBe(false);
        yield* rows;
      },
      facts(rows: Iterable<StoreRow>, _place: unknown, expires?: (ms: number) => void) {
        for (const row of rows) seen.push(row);
        expires?.(Number(seen.at(-1)?.at));
        return [];
      },
    };
    expect(await readStore(store, place(), SINCE)).toEqual({ facts: [], validUntilMs: IN });
    expect(seen).toEqual([
      { at: IN + 1000, temp_store: 2, query_only: 1 },
      { at: IN, temp_store: 2, query_only: 1 },
    ]);
  });

  it("discards partial facts if SQLite fails after yielding a row", async () => {
    await NodeFSP.mkdir(`${home}/.db`);
    makeDb(false).close();
    const seen: StoreRow[] = [];
    const store = {
      ...sqliteStore({ query: "SELECT $since AS at UNION ALL SELECT json_extract('bad', '$.at')" }),
      stream: true,
      facts(rows: Iterable<StoreRow>) {
        for (const row of rows) seen.push(row);
        return [tokens(dayOf(IN), "~/app", 1, 2)];
      },
    };
    expect(await readStore(store, place(), SINCE)).toEqual({ unread: true });
    expect(seen).toEqual([{ at: SINCE }]);
  });

  it("binds the cutoff, native ids and cache presence without serializing joined inputs", async () => {
    await NodeFSP.mkdir(`${home}/.db`);
    makeDb(false).close();
    await NodeFSP.writeFile(`${home}/cache.json`, "[]");
    const store = {
      ...sqliteStore({
        native: "test",
        query: `SELECT * FROM sessions WHERE at >= $since AND $hasCache = 1
          AND cwd NOT IN (SELECT value FROM json_each($native))`,
        inputs: [{ param: "$input", path: () => `${home}/cache.json`, read: () => [1n] }],
      }),
      join: (rows: readonly StoreRow[]) => rows,
    };
    const result = await readStore(store, place(), SINCE, ["~/other"]);
    expect(result && "facts" in result && result.facts).toHaveLength(4);
    expect(await readStore(store, place(), SINCE, ["~/code/app"])).toEqual({ facts: [] });
  });

  it.each([true, false])(
    "shares a handle across queries, even if one fails (WAL: %s)",
    async (wal) => {
      await NodeFSP.mkdir(`${home}/.db`);
      const writer = makeDb(wal);
      if (!wal) writer.close();
      const close = vi.spyOn(DatabaseSync.prototype, "close");
      try {
        const first = sqliteStore();
        const second = sqliteStore({ path: () => `${home}/.db/./sessions.db`, name: "second" });
        const bad = sqliteStore({
          name: "broken",
          query: "SELECT missing FROM sessions WHERE $since",
        });
        const scan = await scanStores(first, bad, second);
        expect(scan.unread.get("test")).toEqual(["broken"]);
        expect(scan.usage?.sessions[0]?.sessions).toBe(4);
        expect(close).toHaveBeenCalledTimes(1);
        await scanStores(first, second);
        expect(close).toHaveBeenCalledTimes(2);
      } finally {
        close.mockRestore();
        if (wal) writer.close();
      }
    },
  );

  it("discards every immutable result if a WAL appears before close", async () => {
    await NodeFSP.mkdir(`${home}/.db`);
    makeDb(false).close();
    const writer = sqliteStore({
      name: "later",
      facts: () => {
        writeFileSync(`${home}/.db/sessions.db-wal`, "");
        return [];
      },
    });
    const result = await scanStores(sqliteStore(), writer);
    expect(result.unread.get("test")).toEqual(["sessions.db", "later"]);
    expect(result.usage).toBeUndefined();
  });
});

describe("empty SQLite driver cache", () => {
  const driver: SqliteSessionDriver = {
    kind: "sqlite",
    name: "sessions",
    harness: "host",
    path: ({ home }) => `${home}/sessions.db`,
    query: "SELECT id FROM sessions WHERE at >= $since",
    readRows: (rows) =>
      rows.map(({ id }) => ({
        harness: "pi",
        ids: [String(id)],
        via: "host",
        facts: [],
      })),
  };
  const read = (sinceMs = SINCE, code = "test") =>
    readDrivers([driver], place(), sinceMs, { cache: { cacheDir: `${tmp}/cache`, code } });

  it.each([false, true])(
    "skips SQLite until a commit or a new window or code (WAL: %s)",
    async (wal) => {
      const db = new DatabaseSync(driver.path(place()));
      if (wal) db.exec("PRAGMA journal_mode = WAL");
      db.exec("CREATE TABLE sessions (id TEXT, at TEXT)");
      const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
      try {
        const first = await read();
        expect(first).toStrictEqual({ ids: new Map(), sessions: [], unread: new Map() });
        expect(await read()).toStrictEqual(first);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(await read(0)).toStrictEqual(first);
        expect(await read(0, "next")).toStrictEqual(first);
        expect(prepare).toHaveBeenCalledTimes(3);
        db.exec("INSERT INTO sessions VALUES ('private-id', '2026-11-20')");
        const changed = await read(0, "next");
        expect(changed.ids.get("pi")?.get("private-id")).toBe("host");
        expect(prepare).toHaveBeenCalledTimes(4);
        expect(await findCanaryInDir(`${tmp}/cache`, [home, "private-id", "sessions.db"])).toEqual(
          [],
        );
      } finally {
        prepare.mockRestore();
        db.close();
      }
    },
  );

  it("writes nothing for a nonempty result, even if the driver drops every row", async () => {
    const db = new DatabaseSync(driver.path(place()));
    db.exec(
      "CREATE TABLE sessions (id TEXT, at TEXT); INSERT INTO sessions VALUES ('private-id', '2026-11-20')",
    );
    db.close();
    const cacheDir = `${tmp}/cache`;
    await NodeFSP.mkdir(cacheDir);
    expect((await read()).sessions).toHaveLength(1);
    await readDrivers([{ ...driver, readRows: () => [] }], place(), SINCE, {
      cache: { cacheDir, code: "test" },
    });
    expect(await NodeFSP.readdir(cacheDir)).toEqual([]);
  });

  it("does not remember an empty read across a concurrent write", async () => {
    const db = new DatabaseSync(driver.path(place()));
    db.exec("CREATE TABLE sessions (id TEXT, at TEXT)");
    try {
      await readDrivers(
        [
          {
            ...driver,
            readRows: () => {
              db.exec("INSERT INTO sessions VALUES ('private-id', '2026-11-20')");
              return [];
            },
          },
        ],
        place(),
        SINCE,
        { cache: { cacheDir: `${tmp}/cache`, code: "test" } },
      );
      expect((await read()).sessions).toHaveLength(1);
      expect(await NodeFSP.readdir(tmp)).toEqual(["home"]);
    } finally {
      db.close();
    }
  });
});

describe("readStore on SQLite", () => {
  it("reads a closed database and creates no file beside it", async () => {
    await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
    makeDb(false).close();
    const before = await listing();
    expect(before).toEqual(["sessions.db"]);

    const read = await readStore(sqliteStore(), place(), SINCE);

    expect(read && "facts" in read && read.facts.filter((f) => f.type === "usage-tokens")).toEqual([
      tokens("2026-11-20", "~/code/app", 100, 10),
      tokens("2026-11-20", "~/code/app", 20, 2),
    ]);
    expect(await listing()).toEqual(before);
  });

  it("reads the rows a writer holds in its WAL and leaves its files as they were", async () => {
    await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
    // The writer stays open, so its rows are in sessions.db-wal, not yet in sessions.db.
    const writer = makeDb(true);
    try {
      const before = await listing();
      expect(before).toEqual(["sessions.db", "sessions.db-shm", "sessions.db-wal"]);
      const sizes = await Promise.all(
        before.map(async (name) => (await NodeFSP.stat(`${home}/.db/${name}`)).size),
      );

      const read = await readStore(sqliteStore(), place(), SINCE);

      expect(read && "facts" in read && read.facts.length).toBe(4);
      expect(await listing()).toEqual(before);
      expect(
        await Promise.all(
          before.map(async (name) => (await NodeFSP.stat(`${home}/.db/${name}`)).size),
        ),
      ).toEqual(sizes);
    } finally {
      writer.close();
    }
  });

  it("reports a WAL without its shared-memory index as unread without changing files", async () => {
    const dir = `${home}/.db`;
    await NodeFSP.mkdir(dir, { recursive: true });
    const writer = makeDb(true);
    try {
      await NodeFSP.copyFile(`${dir}/sessions.db`, `${dir}/copy.db`);
      await NodeFSP.copyFile(`${dir}/sessions.db-wal`, `${dir}/copy.db-wal`);
      const before = await listing();
      const copy = sqliteStore({ path: () => `${dir}/copy.db` });
      expect(await readStore(copy, place(), SINCE)).toEqual({ unread: true });
      const result = await scanStores(copy, { ...copy, name: "another" });
      expect(result.unread.get("test")).toEqual(["sessions.db", "another"]);
      expect(await listing()).toEqual(before);
    } finally {
      writer.close();
    }
  });

  it("binds the window's start as an ISO timestamp", async () => {
    await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
    const db = new DatabaseSync(`${home}/.db/sessions.db`);
    db.exec("PRAGMA synchronous = OFF");
    db.exec("CREATE TABLE sessions (at TEXT)");
    db.prepare("INSERT INTO sessions VALUES (?)").run(new Date(IN).toISOString());
    db.prepare("INSERT INTO sessions VALUES (?)").run(new Date(BEFORE).toISOString());
    db.close();
    const seen: unknown[] = [];
    const store = sqliteStore({
      query: "SELECT at FROM sessions WHERE at >= $since",
      since: "iso",
      facts: (rows) => {
        seen.push(...rows.map((row) => row.at));
        return [];
      },
    });
    expect(await readStore(store, place(), SINCE)).toEqual({ facts: [] });
    expect(seen).toEqual([new Date(IN).toISOString()]);
  });

  it("is unread when the file is not a database or the query does not fit it", async () => {
    await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
    await NodeFSP.writeFile(`${home}/.db/sessions.db`, "not a database at all, just text\n");
    expect(await readStore(sqliteStore(), place(), SINCE)).toEqual({ unread: true });

    await NodeFSP.rm(`${home}/.db/sessions.db`);
    makeDb(false).close();
    const wrong = sqliteStore({ query: "SELECT nothing FROM elsewhere WHERE $since" });
    expect(await readStore(wrong, place(), SINCE)).toEqual({ unread: true });
    expect(await listing()).toEqual(["sessions.db"]);
  });

  it("gives nothing for a database that is not there", async () => {
    expect(await readStore(sqliteStore(), place(), SINCE)).toBeUndefined();
  });

  it("a store binds a parameter read from a JSON file", async () => {
    await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
    makeDb(false).close();
    const natives: string[][] = [];
    // Extra tokens per folder, from the newest of the versioned JSON files beside the database.
    const store = sqliteStore({
      native: "cli",
      query: `SELECT s.at, s.cwd, s.input + coalesce(json_extract(x.value, '$.add'), 0) AS input, s.output
        FROM sessions s LEFT JOIN json_each($extra) x ON json_extract(x.value, '$.cwd') = s.cwd
        WHERE s.at >= $since AND s.cwd NOT IN (SELECT value FROM json_each($native)) ORDER BY s.at`,
      inputs: [
        {
          param: "$extra",
          path: (at) => ({ dir: `${at.home}/.db`, pattern: /^extra-v(\d+)\.json$/ }),
          read: (document, native) => {
            natives.push([...native]);
            return (document as { rows: object[] }).rows;
          },
        },
      ],
    });
    const inputs = async (native: string[] = []) => {
      const read = await readStore(store, place(), SINCE, native);
      return read && "facts" in read
        ? read.facts.flatMap((fact) => (fact.type === "usage-tokens" ? [fact.input] : []))
        : read;
    };

    // No file binds `[]`: the database alone still counts.
    expect(await inputs()).toEqual([100, 20]);
    await NodeFSP.writeFile(`${home}/.db/extra-v1.json`, '{"rows":[{"cwd":"~/code/app","add":1}]}');
    await NodeFSP.writeFile(`${home}/.db/extra-v2.json`, '{"rows":[{"cwd":"~/code/app","add":5}]}');
    expect(await inputs(["~/elsewhere"])).toEqual([105, 25]);
    expect(natives).toEqual([["~/elsewhere"]]);
    expect(await listing()).toEqual(["extra-v1.json", "extra-v2.json", "sessions.db"]);
  });

  it("an input it cannot read binds `[]` and leaves the store unread", async () => {
    await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
    makeDb(false).close();
    const store = (read: (document: unknown) => unknown) =>
      sqliteStore({
        query: `SELECT at, cwd, input + (SELECT count(*) FROM json_each($extra)) AS input, output
          FROM sessions WHERE at >= $since ORDER BY at`,
        inputs: [{ param: "$extra", path: (at) => `${at.home}/.db/extra.json`, read }],
      });
    const rows = (document: unknown) => (document as { rows: unknown[] }).rows;
    const read = async (from = store(rows)) => {
      const result = await readStore(from, place(), SINCE);
      return {
        unread: result?.unread ?? false,
        input:
          result && "facts" in result
            ? result.facts.flatMap((fact) => (fact.type === "usage-tokens" ? [fact.input] : []))
            : undefined,
      };
    };

    // A file that is not there is no failure.
    expect(await read()).toEqual({ unread: false, input: [100, 20] });
    // Nor is a folder on its path that is a file, as when the cache folder can't be made.
    const underFile = sqliteStore({
      query: `SELECT at, cwd, input + (SELECT count(*) FROM json_each($extra)) AS input, output
        FROM sessions WHERE at >= $since ORDER BY at`,
      inputs: [
        { param: "$extra", path: (at) => `${at.home}/.db/sessions.db/extra.json`, read: rows },
      ],
    });
    expect(await read(underFile)).toEqual({ unread: false, input: [100, 20] });
    await NodeFSP.writeFile(`${home}/.db/extra.json`, '{"rows":[1,2]}');
    expect(await read()).toEqual({ unread: false, input: [102, 22] });
    // One `read` refuses, as for a version it does not know.
    const refuse = store(() => {
      throw new Error("version 99");
    });
    expect(await read(refuse)).toEqual({ unread: true, input: [100, 20] });
    // One that is not JSON, and one that cannot be read.
    await NodeFSP.writeFile(`${home}/.db/extra.json`, '{"rows":[');
    expect(await read()).toEqual({ unread: true, input: [100, 20] });
    await NodeFSP.rm(`${home}/.db/extra.json`);
    await NodeFSP.mkdir(`${home}/.db/extra.json`);
    expect(await read()).toEqual({ unread: true, input: [100, 20] });
  });
});

/** A store over `<home>/.fold/<project>/<id>/`: `meta.json` holds the day and tokens. */
const folderStore: FolderStore = {
  kind: "folder",
  name: "fold-sessions",
  root: (at) => `${at.home}/.fold`,
  depth: 2,
  files: ["meta.json", "extra.json"],
  facts: ({ folder, files }) => {
    const meta = JSON.parse(files["meta.json"] ?? "{}") as { day: string; input: number };
    const project = `~/${decodeURIComponent(folder.split("/")[0]!)}`;
    return [
      { type: "usage-session", day: meta.day, via: "cli", project, thread: "main" },
      {
        type: "compaction",
        day: meta.day,
        via: "cli",
        project,
        thread: "main",
        manual: false,
        first: true,
      },
      tokens(meta.day, project, meta.input, files["extra.json"] === undefined ? 0 : 1),
    ];
  },
};

const session = async (cwd: string, id: string, meta: object, mtime: number, extra = true) => {
  const dir = `${home}/.fold/${encodeURIComponent(cwd)}/${id}`;
  await NodeFSP.mkdir(dir, { recursive: true });
  await NodeFSP.writeFile(`${dir}/meta.json`, JSON.stringify(meta));
  if (extra) await NodeFSP.writeFile(`${dir}/extra.json`, "{}");
  await NodeFSP.utimes(`${dir}/meta.json`, mtime / 1000, mtime / 1000);
};

describe("readStore on a folder", () => {
  it("hands 65 misses to a worker, folds 64 edits inline and immediately reuses the footer", async () => {
    const cache = { cacheDir: NodePath.join(tmp, "cache"), code: "test" };
    const batch = new StoreBatch();
    let reads = 0;
    const store: FolderStore = {
      ...folderStore,
      facts(record, at) {
        reads++;
        return folderStore.facts(record, at);
      },
    };
    const probe = (only: boolean) => batch.folders(store, "fold", place(), 0, cache, only);
    const write = (count: number, input: number) =>
      Promise.all(
        Array.from({ length: count }, (_, i) =>
          session("app", String(i), { day: "2026-11-20", input }, IN),
        ),
      );
    await write(65, 1);
    expect(await probe(true)).toEqual({});
    expect(reads).toBe(0);
    expect((await probe(false)).hit?.usage?.tokens[0]?.input).toBe(65);
    await write(64, 10);
    const edited = await probe(true);
    expect(edited.hit?.usage?.tokens[0]?.input).toBe(641);
    expect(reads).toBe(129);
    const file = NodePath.join(cache.cacheDir, (await NodeFSP.readdir(cache.cacheDir))[0]!);
    const text = await NodeFSP.readFile(file, "utf8");
    expect(text.trimEnd().split("\n").at(-1)).toContain('"summary"');
    expect(await probe(true)).toStrictEqual(edited);
    expect(await NodeFSP.readFile(file, "utf8")).toBe(text);
    expect(reads).toBe(129);
  });

  it("bounds the journal when alternating windows over unchanged folders", async () => {
    await session("app", "old", { day: "2026-11-10", input: 5 }, BEFORE);
    await session("app", "new", { day: "2026-11-20", input: 7 }, IN);
    const cacheDir = NodePath.join(tmp, "cache");
    const batch = new StoreBatch();
    const read = async (since: number) =>
      (await batch.folders(folderStore, "fold", place(), since, { cacheDir, code: "test" }, false))
        .hit;
    const wide = await read(0);
    const file = NodePath.join(cacheDir, (await NodeFSP.readdir(cacheDir))[0]!);
    const size = (await NodeFSP.stat(file)).size;
    const narrow = await read(SINCE);
    expect(narrow).not.toEqual(wide);
    for (let i = 0; i < 10; i++) {
      expect(await read(0)).toEqual(wide);
      expect(await read(SINCE)).toEqual(narrow);
    }
    expect((await NodeFSP.stat(file)).size).toBeLessThan(size * 3);
  });

  it("reads the session folders changed in the window, in folder order", async () => {
    await session("code/b", "s2", { day: "2026-11-21", input: 7 }, IN);
    await session("code/a", "s1", { day: "2026-11-20", input: 5 }, IN, false);
    await session("code/a", "s0", { day: "2026-11-09", input: 9 }, BEFORE);
    await NodeFSP.writeFile(`${home}/.fold/stray.json`, "{}");

    const read = await readStore(folderStore, place(), SINCE);

    expect(read && "facts" in read && read.facts.filter((f) => f.type === "usage-tokens")).toEqual([
      tokens("2026-11-20", "~/code/a", 5, 0),
      tokens("2026-11-21", "~/code/b", 7, 1),
    ]);
  });

  it("reads UTF-8 through the exact folder size limit and skips larger files", async () => {
    await session("code/a", "s1", { day: "2026-11-20", input: 5 }, IN);
    const dir = `${home}/.fold/code%2Fa/s1`;
    const limit = 8 * 1024 * 1024;
    await NodeFSP.writeFile(`${dir}/extra.json`, "é".repeat(limit / 2));
    const sizes: number[] = [];
    const store: FolderStore = {
      ...folderStore,
      facts: ({ files }) => {
        sizes.push(files["extra.json"]?.length ?? -1);
        return [];
      },
    };
    await readStore(store, place(), SINCE);
    await NodeFSP.appendFile(`${dir}/extra.json`, "x");
    await readStore(store, place(), SINCE);
    expect(sizes).toEqual([limit / 2, -1]);
  });

  it.each([true, false])(
    "keeps nested driver records in order, then unique root records, within the file limit (sync: %s)",
    async (sync) => {
      for (const dir of ["b", "a", ""]) {
        await NodeFSP.mkdir(`${home}/${dir}`, { recursive: true });
        await NodeFSP.writeFile(`${home}/${dir}/shared.json`, dir);
        await NodeFSP.writeFile(`${home}/${dir}/${dir || "root"}.json`, dir || "root");
      }
      await NodeFSP.writeFile(`${home}/broken.json`, "broken");
      await NodeFSP.writeFile(`${home}/large.json`, "");
      await NodeFSP.truncate(`${home}/large.json`, 8 * 1024 * 1024 + 1);
      const result = await readDriver(
        {
          harness: "driver",
          name: "records",
          root: () => home,
          depth: 1,
          includeRoot: true,
          read: (text) => {
            if (text === "broken") throw new Error("malformed record");
            return { harness: "cli", via: "driver", ids: [text], facts: [] };
          },
        },
        place(),
        SINCE,
        { sync },
      );
      expect(
        result && "sessions" in result && result.sessions.flatMap((session) => session.ids),
      ).toEqual(["a", "a", "b", "root"]);
    },
  );

  it("gives nothing when the folder is not there", async () => {
    expect(await readStore(folderStore, place(), SINCE)).toBeUndefined();
  });
});

const NONE = {
  listing: "none",
  modelUse: "none",
  userUse: "none",
  instructions: "none",
  mcp: "none",
  tokens: "none",
  usage: "exact",
  cacheTtl: "none",
  turns: "none",
  hours: "none",
  tools: "none",
  limits: "none",
} satisfies Record<Signal, Grade>;

/** A harness known only by its stores: a folder that reads, and a database that does not. */
const stored: Harness = defineHarness({
  id: "stored",
  signals: NONE,
  inventory: async () => [],
  machine: {
    home: (at) => `${at.home}/.fold`,
    sources: () => [],
    inventory: async () => [],
    stores: () => [folderStore, sqliteStore({ name: "broken.db" })],
  },
});

describe("scanMachine's stores", () => {
  it("skips owned usage stores even when a query needs titles", async () => {
    await NodeFSP.mkdir(`${home}/.db`);
    makeDb(false).close();
    const path = vi.fn(() => `${home}/.db/sessions.db`);
    const titles = sqliteStore({
      name: "titles",
      titles: true,
      facts: () => [{ type: "usage-title", threadId: "one", title: "Test" }],
    });
    const stores = vi.fn(() => [sqliteStore({ path }), titles]);
    const options = {
      harnesses: [{ ...stored, machine: { ...stored.machine!, stores } }],
      days: 7,
      tool: "test",
      now: NOW,
      place: place(),
      cacheDir: false,
    } as const;
    const only = { items: false, transcripts: false, titles: false };
    const empty = await scanMachine({ ...options, talliesOnly: only });
    expect(stores).not.toHaveBeenCalled();
    expect(empty.stores.titles).toEqual([]);
    const query = await scanMachine({ ...options, talliesOnly: { ...only, titles: true } });
    expect(path).not.toHaveBeenCalled();
    expect(query.stores.titles).toMatchObject([{ title: "Test" }]);
    await scanMachine({
      ...options,
      onTallies: (_, all) => expect(query.stores).toStrictEqual(all),
    });
    expect(path).toHaveBeenCalled();
  });

  it("adds their usage, never their sessions, and lists the stores it could not read", async () => {
    await session("code/a", "s1", { day: "2026-11-20", input: 5 }, IN);
    await session("code/a", "s2", { day: "2026-11-21", input: 6 }, IN);
    await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
    await NodeFSP.writeFile(`${home}/.db/sessions.db`, "not a database\n");
    // A store no harness owns, whose Facts name their harness, and one that cannot be read.
    const other: FolderStore & { harness: string } = {
      ...folderStore,
      harness: "driver",
      name: "driver-sessions",
      facts: (session, at) =>
        folderStore.facts(session, at).map((fact) => ({ ...fact, harness: "driven" })),
    };
    const broken = { ...sqliteStore({ name: "driver.db" }), harness: "driver" };

    const scan = await scanMachine({
      harnesses: [stored],
      stores: [other, broken],
      days: 7,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: place(),
      cacheDir: false,
    });

    expect(parseScan(scan)).toEqual(scan);
    expect(scan.sessions).toEqual([]);
    expect(scan.coverage.map((row) => [row.harness, row.installed, row.unread])).toEqual([
      ["driver", false, ["driver.db"]],
      ["stored", true, ["broken.db"]],
    ]);
    const sessions = Object.fromEntries(
      scan.usage!.sessions.map((cell) => [
        `${cell.harness} ${cell.day}`,
        [cell.sessions, cell.compactions],
      ]),
    );
    expect(sessions).toEqual({
      "driven 2026-11-20": [1, 1],
      "driven 2026-11-21": [1, 1],
      "stored 2026-11-20": [1, 1],
      "stored 2026-11-21": [1, 1],
    });
    expect(
      scan.usage!.tokens.map((cell) => [cell.harness, cell.project, cell.input, cell.output]),
    ).toEqual([
      ["driven", "~/code/a", 5, 1],
      ["stored", "~/code/a", 5, 1],
      ["driven", "~/code/a", 6, 1],
      ["stored", "~/code/a", 6, 1],
    ]);
    expect(findCanary(scan, [tmp, home, "private title"])).toEqual([]);
  });
});

describe("scanMachine's store inputs", () => {
  it("stores reading one input share one parse, and one that cannot read it is unread", async () => {
    await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
    makeDb(false).close();
    await NodeFSP.writeFile(`${home}/.db/extra.json`, '{"version":2,"rows":[1]}');
    const documents: unknown[] = [];
    const store = (name: string, versions: number[]) => ({
      ...sqliteStore({
        name,
        query: `SELECT at, cwd, input + (SELECT count(*) FROM json_each($extra)) AS input, output
          FROM sessions WHERE at >= $since ORDER BY at`,
        inputs: [
          {
            param: "$extra",
            path: (at: { home: string }) => `${at.home}/.db/extra.json`,
            read: (document: unknown) => {
              documents.push(document);
              const { version, rows } = document as { version: number; rows: unknown[] };
              if (!versions.includes(version)) throw new Error(`version ${version}`);
              return rows;
            },
          },
        ],
      }),
      harness: "driver",
    });

    const scan = await scanMachine({
      harnesses: [],
      stores: [store("a.db", [2]), store("b.db", [2]), store("c.db", [1])],
      days: 7,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: place(),
      cacheDir: false,
    });

    expect(parseScan(scan)).toEqual(scan);
    expect(documents).toHaveLength(3);
    expect(documents[1]).toBe(documents[0]);
    expect(documents[2]).toBe(documents[0]);
    expect(scan.coverage.map((row) => [row.harness, row.unread])).toEqual([["driver", ["c.db"]]]);
    // a and b with the input's one row in each session; c's query still counts, without it.
    const input = scan.usage!.tokens.reduce((sum, cell) => sum + cell.input, 0);
    expect(input).toBe(2 * (101 + 21 + 1000) + (100 + 20 + 999));
  });

  it.each(["ENOENT", "EIO"])(
    "shares input bytes per opener and marks a store unread when its opener throws %s",
    async (code) => {
      await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
      makeDb(false).close();
      await NodeFSP.writeFile(`${home}/.db/extra.json`, "[7]");
      const opened: Uint8Array[] = [];
      const open = (bytes: Uint8Array) => {
        opened.push(bytes);
        return { length: bytes.length };
      };
      const refuse = () => {
        throw Object.assign(new Error("not this file"), { code });
      };
      const store = (name: string, opener: (bytes: Uint8Array) => unknown) => ({
        ...sqliteStore({
          name,
          query: `SELECT at, cwd, input + json_array_length($extra) AS input, output
          FROM sessions WHERE at >= $since ORDER BY at`,
          inputs: [
            {
              param: "$extra",
              path: (at: { home: string }) => `${at.home}/.db/extra.json`,
              open: opener,
              read: (document: unknown) => [(document as { length: number }).length],
            },
          ],
        }),
        harness: "driver",
      });

      const scan = await scanMachine({
        harnesses: [],
        stores: [store("a.db", open), store("b.db", open), store("c.db", refuse)],
        days: 7,
        tool: "loadsheet@0.0.0-test",
        machine: "test-machine",
        now: NOW,
        place: place(),
        cacheDir: false,
      });

      expect(opened).toHaveLength(1);
      expect(new TextDecoder().decode(opened[0])).toBe("[7]");
      expect(scan.coverage.map((row) => [row.harness, row.unread])).toEqual([["driver", ["c.db"]]]);
      // a and b bind the one-element array [3], the file's length; c binds `[]`.
      const input = scan.usage!.tokens.reduce((sum, cell) => sum + cell.input, 0);
      expect(input).toBe(2 * (101 + 21 + 1000) + (100 + 20 + 999));
    },
  );
});

// A harness whose transcripts are `<home>/.tx/sessions/<session id>.jsonl`, one usage session each,
// and a database that also holds copies of its sessions, by id, as T3 Code's does.
const LISTED_ID = "c0ffee00-listed-session-id";
const GONE_ID = "dead0000-gone-session-id";
const OTHER_ID = "beef0000-other-session-id";

const transcribed: Harness = defineHarness({
  id: "transcribed",
  signals: { ...NONE, listing: "exact" },
  inventory: async () => [],
  machine: {
    home: (at) => `${at.home}/.tx`,
    sources: () => [],
    inventory: async () => [],
    roots: (at) => [`${at.home}/.tx/sessions`],
    sessionId: (path) => /([^/]+)\.jsonl$/u.exec(path)?.[1],
    transcripts: {
      markers: ['"day"'],
      initial: () => ({}),
      parse: (line) => {
        const { day } = JSON.parse(line) as { day: string };
        return [{ type: "usage-session", day, via: "cli", project: "~/code/tx", thread: "main" }];
      },
    },
  },
});

/** A store over `<home>/.db/copies.db` that skips the sessions `$native` names. */
const copies: SqliteStore & { harness: string } = {
  kind: "sqlite",
  harness: "driver",
  name: "copies.db",
  native: "transcribed",
  supplies: ["transcribed"],
  path: (at) => `${at.home}/.db/copies.db`,
  query: `SELECT provider, at FROM copies WHERE at >= $since
    AND id NOT IN (SELECT value FROM json_each($native)) ORDER BY id`,
  since: "ms",
  facts: (rows) =>
    rows.map((row) => ({
      type: "usage-session",
      harness: String(row.provider),
      day: dayOf(Number(row.at)),
      via: "driver",
      project: "~/code/copies",
      thread: "main",
    })),
};

const makeCopies = async (transcripts: readonly string[]) => {
  await NodeFSP.mkdir(`${home}/.tx/sessions`, { recursive: true });
  for (const id of transcripts) {
    await NodeFSP.writeFile(`${home}/.tx/sessions/${id}.jsonl`, `{"day":"2026-11-21"}\n`);
  }
  await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
  const db = new DatabaseSync(`${home}/.db/copies.db`);
  db.exec("CREATE TABLE copies (id TEXT, provider TEXT, at INTEGER, title TEXT)");
  const insert = db.prepare("INSERT INTO copies VALUES (?, ?, ?, ?)");
  insert.run(LISTED_ID, "transcribed", IN, "a private title");
  insert.run(GONE_ID, "transcribed", IN, "a private title");
  // A harness the store does not supply counts whether or not it was listed.
  insert.run(OTHER_ID, "elsewhere", IN, "a private title");
  db.close();
};

const scanCopies = (harnesses: Harness[], cacheDir: string | false = false) =>
  scanMachine({
    harnesses,
    stores: [copies],
    days: 7,
    tool: "loadsheet@0.0.0-test",
    machine: "test-machine",
    now: NOW,
    place: place(),
    cacheDir,
  });

/** Usage sessions by harness and via. */
const sessionsBy = (scan: Awaited<ReturnType<typeof scanMachine>>) =>
  Object.fromEntries(
    (scan.usage?.sessions ?? []).map((cell) => [`${cell.harness} ${cell.via}`, cell.sessions]),
  );

describe("stores beside native transcripts", () => {
  it("a store skips sessions whose transcript was read or is unchanged in the cache", async () => {
    await makeCopies([LISTED_ID]);
    const cacheDir = `${tmp}/cache`;
    const scan = await scanCopies([transcribed], cacheDir);
    expect(parseScan(scan)).toEqual(scan);
    expect(sessionsBy(scan)).toEqual({
      "elsewhere driver": 1,
      "transcribed cli": 1,
      // The gone session alone: the listed one is its transcript's.
      "transcribed driver": 1,
    });
    expect(sessionsBy(await scanCopies([transcribed], cacheDir))).toEqual(sessionsBy(scan));
  });

  it("a store reads every row when no transcript names it", async () => {
    await makeCopies([]);
    expect(sessionsBy(await scanCopies([transcribed]))).toEqual({
      "elsewhere driver": 1,
      "transcribed driver": 2,
    });
  });

  it("no fixture id appears in the Scan or the cache file", async () => {
    await makeCopies([LISTED_ID]);
    const cacheDir = `${tmp}/cache`;
    const scan = await scanCopies([transcribed], cacheDir);
    expect((await NodeFSP.readdir(cacheDir)).length).toBeGreaterThan(0);
    const ids = [LISTED_ID, GONE_ID, OTHER_ID, "private title", home];
    expect(findCanary(scan, ids)).toEqual([]);
    expect(await findCanaryInDir(cacheDir, ids)).toEqual([]);
  });

  it("coverage names the store and day range that backfilled a harness", async () => {
    await makeCopies([LISTED_ID]);
    // A second gone session, before the 7-day window: usage history keeps it.
    const db = new DatabaseSync(`${home}/.db/copies.db`);
    db.prepare("INSERT INTO copies VALUES (?, ?, ?, ?)").run(
      "aaaa0000-older-session-id",
      "transcribed",
      BEFORE,
      "a private title",
    );
    db.close();
    const scan = await scanCopies([transcribed]);
    expect(parseScan(scan)).toEqual(scan);
    const backfill = Object.fromEntries(scan.coverage.map((row) => [row.harness, row.backfill]));
    expect(backfill).toEqual({
      transcribed: [
        { store: "copies.db", firstDay: dayOf(BEFORE), lastDay: dayOf(IN), sessions: 2 },
      ],
    });
    // The store's sessions count as usage, never as the harness's sessions.
    expect(scan.sessions).toEqual([]);
  });

  it("unreadable Codex state is unread on codex", async () => {
    const state: SqliteStore = {
      ...copies,
      name: "codex-state",
      native: "codex",
      supplies: ["codex"],
      path: (at) => `${at.home}/.codex/state_5.sqlite`,
    };
    await NodeFSP.mkdir(`${home}/.tx/sessions`, { recursive: true });
    await NodeFSP.mkdir(`${home}/.codex`, { recursive: true });
    await NodeFSP.writeFile(`${home}/.codex/state_5.sqlite`, "not a database\n");
    const scan = await scanMachine({
      // A harness with Codex's id whose transcripts were listed, and whose state cannot be read.
      harnesses: [
        defineHarness({
          ...transcribed,
          id: "codex",
          machine: { ...transcribed.machine!, stores: () => [state] },
        }),
      ],
      days: 7,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: place(),
      cacheDir: false,
    });
    expect(parseScan(scan)).toEqual(scan);
    expect(scan.coverage.map((row) => [row.harness, row.unread, row.backfill])).toEqual([
      ["codex", ["codex-state"], undefined],
    ]);
  });

  it("an unreadable store no harness owns is unread on the harness it supplies, and on its own row", async () => {
    await NodeFSP.mkdir(`${home}/.tx/sessions`, { recursive: true });
    await NodeFSP.mkdir(`${home}/.db`, { recursive: true });
    await NodeFSP.writeFile(`${home}/.db/copies.db`, "not a database\n");
    const scan = await scanCopies([transcribed]);
    expect(scan.coverage.map((row) => [row.harness, row.installed, row.unread])).toEqual([
      ["driver", false, ["copies.db"]],
      ["transcribed", true, ["copies.db"]],
    ]);
    // Without the harness listed, the store would backfill nothing for it.
    expect((await scanCopies([])).coverage.map((row) => [row.harness, row.unread])).toEqual([
      ["driver", ["copies.db"]],
    ]);
  });

  it("a store does not backfill a harness that was not listed", async () => {
    await makeCopies([LISTED_ID]);
    // Without the harness, nothing says which of its sessions have transcripts.
    expect(sessionsBy(await scanCopies([]))).toEqual({ "elsewhere driver": 1 });
  });
});

describe("folded SQLite cache", () => {
  const cached = (stores: SqliteStore[], native: string[] = [], via = "paseo", code = "one") =>
    readStores(
      [],
      stores.map((store) => ({ ...store, harness: "test" })),
      place(),
      { window: ["2026-11-18", "2026-11-24"], sinceMs: SINCE },
      new Map([["pi", new Set(native)]]),
      new Map(),
      {
        sessions: [],
        ids: new Map([["other", new Map([["session-canary", via]])]]),
        unread: new Map(),
      },
      { cacheDir: `${tmp}/cache`, code },
    );

  beforeEach(async () => {
    await NodeFSP.mkdir(`${home}/.db`);
  });

  it("distinguishes embedded NULs in driven ids and origins regardless of row order", async () => {
    makeDb(false).close();
    const probe = (driven: { id: string; via: string }[]) =>
      probeSqlite(
        sqliteStore({ driven: "other" }),
        "test",
        place(),
        { window: ["2026-11-18", "2026-11-24"], sinceMs: SINCE },
        new Map(),
        [],
        driven,
        { cacheDir: `${tmp}/cache`, code: "one" },
      );
    const first = { id: "a\0b", via: "c" };
    const other = { id: "d", via: "e" };
    const initial = await probe([first, other]);
    await initial.save!({});
    expect((await probe([other, first])).hit).toStrictEqual({});
    expect((await probe([other, { id: "a", via: "b\0c" }])).hit).toBeUndefined();
    expect((await probe([other, { id: "b", via: "c\0a" }])).hit).toBeUndefined();
  });

  it("shares bindings within a scan and refreshes changed inputs without mixing backfill", async () => {
    makeDb(false).close();
    const facts = vi.fn((): StoreFact[] => [
      ...["2026-11-21", "2026-11-19", "2026-11-17"].map((day) => ({
        type: "usage-session" as const,
        harness: "pi",
        day,
        via: "cli",
        project: "org/app",
        thread: "main" as const,
      })),
      {
        type: "usage-hour",
        harness: "pi",
        day: "2026-11-22",
        thread: "main",
        hour: 0,
        requests: 1,
      },
    ]);
    const stores = ["one", "two", "three"].map((name) => ({
      ...sqliteStore({
        name,
        id: name,
        supplies: ["pi"],
        facts,
        native: name === "three" ? "other" : "pi",
        driven: name === "one" ? "other" : "pi",
        query: sqliteStore().query.replace(
          "ORDER BY",
          "AND json_valid($native) AND json_valid($driven) ORDER BY",
        ),
      }),
      harness: "test",
    }));
    const listed = new Map([
      ["pi", new Set(["a"])],
      ["other", new Set(["b"])],
    ]);
    const ids = new Map([
      ["pi", new Map([["a", "cli"]])],
      ["other", new Map([["b", "app"]])],
    ]);
    const read = () =>
      readStores(
        [],
        stores,
        place(),
        { window: ["2026-11-18", "2026-11-24"], sinceMs: SINCE },
        listed,
        new Map(),
        { sessions: [], ids, unread: new Map() },
        { cacheDir: `${tmp}/cache`, code: "one" },
      );
    const cold = await read();
    expect(cold.backfill.get("pi")).toStrictEqual(
      stores.map(({ name }) => ({
        store: name,
        firstDay: "2026-11-19",
        lastDay: "2026-11-22",
        sessions: 2,
      })),
    );
    expect(await read()).toStrictEqual(cold);
    expect(facts).toHaveBeenCalledTimes(3);
    listed.get("pi")!.add("new");
    expect(await read()).toStrictEqual(cold);
    expect(facts).toHaveBeenCalledTimes(5);
    ids.get("pi")!.set("a", "new");
    expect(await read()).toStrictEqual(cold);
    expect(facts).toHaveBeenCalledTimes(7);
  });

  it("reuses only unwindowed titles across days", async () => {
    makeDb(false).close();
    const cache = { cacheDir: `${tmp}/cache`, code: "one" };
    const first = { window: ["2026-11-18", "2026-11-24"], sinceMs: SINCE } as const;
    const later = { window: ["2026-11-20", "2026-11-25"], sinceMs: IN } as const;
    const listed = new Map([["test", new Set<string>()]]);
    for (const store of [
      sqliteStore({ name: "titles", since: "none", titles: true }),
      sqliteStore({ name: "backfill", since: "none", supplies: ["test"] }),
      sqliteStore({ name: "usage", since: "ms" }),
    ]) {
      const probe = (usage: typeof first | typeof later) =>
        probeSqlite(store, "test", place(), usage, listed, [], [], cache);
      const initial = await probe(first);
      await initial.save!({});
      expect((await probe(later)).hit).toEqual(store.titles ? {} : undefined);
    }
  });

  it("isolates a WAL insert, truncate and recycled frames from another store", async () => {
    const path = `${home}/.db/sessions.db`;
    makeDb(false).close();
    await NodeFSP.copyFile(path, path + ".other");
    const writer = new DatabaseSync(path);
    const first = vi.spyOn(sqliteStore(), "facts");
    const second = vi.spyOn(sqliteStore(), "facts");
    const stores = [
      sqliteStore({ facts: first }),
      sqliteStore({ name: "other", path: () => path + ".other", facts: second }),
    ];
    const insert = () =>
      writer.exec(`INSERT INTO sessions VALUES (${IN},'~/code/app',1,1,'private')`);
    try {
      writer.exec("PRAGMA journal_mode=WAL");
      insert();
      const original = await cached(stores);
      expect(await cached(stores)).toEqual(original);
      expect(first).toHaveBeenCalledTimes(1);
      insert();
      expect((await cached(stores)).usage?.sessions[0]?.sessions).toBe(6);
      expect(first).toHaveBeenCalledTimes(2);
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      expect(await cached(stores)).toEqual(await scanStores(...stores));
      for (let i = 0; i < 8; i++) insert();
      writer.exec("PRAGMA wal_checkpoint(RESTART)");
      insert();
      const time = new Date(IN);
      await NodeFSP.utimes(path + "-wal", time, time);
      const before = await NodeFSP.readFile(path + "-wal");
      const index = await NodeFSP.readFile(path + "-shm");
      const shadow = path + ".shadow";
      for (const suffix of ["", "-wal", "-shm"])
        await NodeFSP.copyFile(path + suffix, shadow + suffix);
      const info = await NodeFSP.stat(shadow);
      const stamp = databaseStamp(shadow, info);
      const warm = await cached(stores);
      expect(await cached(stores)).toEqual(warm);
      insert();
      await NodeFSP.utimes(path + "-wal", time, time);
      const after = await NodeFSP.readFile(path + "-wal");
      expect(after.length).toBe(before.length);
      expect(after.subarray(0, 32)).toEqual(before.subarray(0, 32));
      expect((await NodeFSP.readFile(path + "-shm")).subarray(0, 48)).not.toEqual(
        index.subarray(0, 48),
      );
      // Hold every other byte and stat in the key fixed, including the WAL's ctime.
      await NodeFSP.copyFile(path + "-shm", shadow + "-shm");
      expect(databaseStamp(shadow, info)).not.toBeNull();
      expect(databaseStamp(shadow, info)).not.toEqual(stamp);
      expect((await cached(stores)).usage?.sessions[0]?.sessions).toBe(16);
      expect(second).toHaveBeenCalledTimes(2); // One cold read and the uncached comparison.
    } finally {
      writer.close();
    }
  });

  it("bypasses a missing, short or mid-commit WAL index", async () => {
    const writer = makeDb(true);
    const path = `${home}/.db/sessions.db`;
    const copy = path + ".copy";
    try {
      for (const suffix of ["", "-wal", "-shm"])
        await NodeFSP.copyFile(path + suffix, copy + suffix);
    } finally {
      writer.close();
    }
    const info = await NodeFSP.stat(copy);
    const shm = await NodeFSP.readFile(copy + "-shm");
    expect(databaseStamp(copy, info)).not.toBeNull();
    shm[48] = shm[48]! ^ 1;
    await NodeFSP.writeFile(copy + "-shm", shm);
    expect(databaseStamp(copy, info)).toBeNull();
    await NodeFSP.writeFile(copy + "-shm", shm.subarray(0, 95));
    expect(databaseStamp(copy, info)).toBeNull();
    await NodeFSP.unlink(copy + "-shm");
    expect(databaseStamp(copy, info)).toBeNull();
    expect((await cached([sqliteStore({ path: () => copy })])).unread.get("test")).toEqual([
      "sessions.db",
    ]);
  });

  it("keys only the relevant native and driven ids and keeps them out of the cache", async () => {
    makeDb(false).close();
    const native = vi.spyOn(sqliteStore(), "facts");
    const driven = vi.spyOn(sqliteStore(), "facts");
    const query = sqliteStore().query;
    const stores = [
      sqliteStore({
        id: "a",
        native: "pi",
        query: query.replace("ORDER BY", "AND json_valid($native) ORDER BY"),
        facts: native,
      }),
      sqliteStore({
        id: "b",
        driven: "other",
        query: query.replace("ORDER BY", "AND json_valid($driven) ORDER BY"),
        facts: driven,
      }),
    ];
    const ids = ["pi-canary", "another"];
    await cached(stores, ids);
    await cached(stores, [...ids].reverse());
    expect(native).toHaveBeenCalledTimes(1);
    await cached(stores, []);
    expect(native).toHaveBeenCalledTimes(2);
    expect(driven).toHaveBeenCalledTimes(1);
    await cached(stores, [], "different");
    expect(native).toHaveBeenCalledTimes(2);
    expect(driven).toHaveBeenCalledTimes(2);
    await cached(stores, [], "different", "two");
    expect(native).toHaveBeenCalledTimes(3);
    expect(driven).toHaveBeenCalledTimes(3);
    const dir = `${tmp}/cache`;
    expect((await NodeFSP.stat(dir)).mode & 0o777).toBe(0o700);
    for (const name of await NodeFSP.readdir(dir)) {
      expect((await NodeFSP.stat(NodePath.join(dir, name))).mode & 0o777).toBe(0o600);
      const text = await NodeFSP.readFile(NodePath.join(dir, name), "utf8");
      for (const secret of [home, "pi-canary", "session-canary", "a private title"])
        expect(text).not.toContain(secret);
    }
  });

  it("re-reads after clock reversal or cache damage and never saves an unread database", async () => {
    makeDb(false).close();
    const facts = vi.spyOn(sqliteStore(), "facts");
    const stores = [sqliteStore({ facts })];
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const expected = await cached(stores);
      clock.mockReturnValue(now - 1);
      expect(await cached(stores)).toEqual(expected);
      expect(facts).toHaveBeenCalledTimes(2);
      const dir = `${tmp}/cache`;
      const file = NodePath.join(dir, (await NodeFSP.readdir(dir))[0]!);
      const text = await NodeFSP.readFile(file, "utf8");
      await NodeFSP.writeFile(file, text.replace("~/code/app", "~/bad"));
      expect(await cached(stores)).toEqual(expected);
      expect(facts).toHaveBeenCalledTimes(3);
      await NodeFSP.writeFile(`${home}/.db/sessions.db`, "not SQLite");
      await NodeFSP.unlink(file);
      expect((await cached(stores)).unread.get("test")).toEqual(["sessions.db"]);
      expect(await NodeFSP.readdir(dir)).toEqual([]);
      await NodeFSP.unlink(`${home}/.db/sessions.db`);
      makeDb(false).close();
      expect(await cached(stores)).toEqual(expected);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("readDriver async readSmall pooling and edge cases", () => {
  it("reads concurrent small, empty, and >64 KiB JSON records without buffer corruption", async () => {
    const dir = `${home}/.paseo/sessions`;
    await NodeFSP.mkdir(dir, { recursive: true });
    // More than FOLDER_CONCURRENCY (32) small records to exercise pooled 64 KiB buffer reuse,
    // plus an empty file, a >64 KiB file, and a subdirectory named *.json.
    for (let i = 0; i < 64; i += 1) {
      await NodeFSP.writeFile(
        `${dir}/s-${String(i).padStart(3, "0")}.json`,
        JSON.stringify({ id: `small-${i}`, pad: String(i).repeat(50) }),
      );
    }
    await NodeFSP.writeFile(`${dir}/empty.json`, "");
    const bigPad = "z".repeat(80 * 1024);
    await NodeFSP.writeFile(`${dir}/large.json`, JSON.stringify({ id: "large-file", pad: bigPad }));
    await NodeFSP.mkdir(`${dir}/not-a-file.json`);

    const driver = {
      name: "paseo-test",
      harness: "paseo",
      root: (at: { home: string }) => `${at.home}/.paseo/sessions`,
      depth: 0,
      read: (text: string) => {
        if (text === "")
          return { harness: "claude-code", ids: ["was-empty"], via: "paseo", facts: [] };
        const parsed = JSON.parse(text) as { id: string; pad: string };
        return {
          harness: "claude-code",
          ids: [`${parsed.id}:${parsed.pad.length}`],
          via: "paseo",
          facts: [],
        };
      },
    };

    const result = await readDriver(driver, place(), 0);
    if (!result || !("sessions" in result)) throw new Error("expected driver sessions");
    const ids = result.sessions.flatMap((s) => s.ids);
    expect(ids).toHaveLength(66);
    expect(ids).toContain("was-empty");
    expect(ids).toContain(`large-file:${bigPad.length}`);
    for (let i = 0; i < 64; i += 1) {
      expect(ids).toContain(`small-${i}:${String(i).length * 50}`);
    }
  });
});
