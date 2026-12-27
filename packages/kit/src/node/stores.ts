// Reads the session stores that are not JSONL transcripts: a SQLite database through node:sqlite,
// or a folder of per-session JSON files. The scan caches the folded results separately.
// A SQLite store's JSON inputs are read once per scan however many stores read one; an input with `open`,
// such as the host's 100 MB usage cache, is held as its bytes rather than parsed whole. A session
// driver's records, small JSON files too, are read the same way, uncached.
import {
  close as closeFile,
  closeSync,
  fstat,
  fstatSync,
  open,
  openSync,
  read,
  readSync,
  type Stats,
} from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  DrivenSession,
  FolderStore,
  Place,
  SessionDriver,
  SessionStore,
  SqliteStore,
  StoreFact,
  StoreInput,
  StoreRow,
} from "../index.ts";
import { pathOf, probeFolders, type Probe, type StoreCache } from "./store-cache.ts";
import { isMissing } from "./missing.ts";

/**
 * What reading a store gave: its Facts, that it exists and could not be read, or undefined when it
 * does not exist. Facts with `unread` are what it gave without a JSON input it could not read.
 */
export type StoreRead =
  | { readonly facts: StoreFact[]; readonly unread?: true; readonly validUntilMs?: number }
  | { readonly unread: true }
  | undefined;

/** A JSON input file as parsed: its document or that it is not there; read and parse errors reject. */
type Parsed = { readonly document: unknown } | { readonly missing: true };

/**
 * The JSON inputs one scan's stores read, by file and then by `open` (undefined for `JSON.parse`),
 * parsed once and shared by every store that reads it, so stores read at once do not each hold one.
 */
export type InputDocuments = Map<string, Map<StoreInput["open"], Promise<Parsed>>>;

/** A session folder's file larger than this is left out, as a source file past its limit is. */
const MAX_FOLDER_FILE_BYTES = 8 * 1024 * 1024;
/** How long a query waits for a writer's lock before the database counts as unread. */
const BUSY_MS = 1000;
/** Session folders read at once. */
const FOLDER_CONCURRENCY = 32;

type Sqlite = typeof import("node:sqlite");
let sqlite: Promise<Sqlite | undefined> | undefined;

/** node:sqlite, or undefined where Node runs with `--no-experimental-sqlite`. */
const loadSqlite = (): Promise<Sqlite | undefined> =>
  (sqlite ??= import("node:sqlite").catch(() => undefined));

const isFile = (path: string) =>
  stat(path).then(
    (info) => info.isFile(),
    () => false,
  );

const parse = async (path: string, open: StoreInput["open"]): Promise<Parsed> => {
  const contents = await (open ? readFile(path) : readFile(path, "utf8")).catch(
    (error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    },
  );
  if (contents === undefined) return { missing: true };
  return { document: typeof contents === "string" ? JSON.parse(contents) : open!(contents) };
};

/**
 * An input's reduced value, or `[]` when the file is not there. Undefined when the file
 * cannot be read or parsed, or `read` throws.
 */
const stringify = (value: unknown): string | undefined => JSON.stringify(value);

const inputValue = async (
  input: Pick<StoreInput, "path" | "open" | "read">,
  place: Place,
  native: ReadonlySet<string>,
  documents: InputDocuments,
): Promise<unknown> => {
  try {
    const path = await pathOf(input.path(place));
    if (!path) return [];
    let opened = documents.get(path);
    if (!opened) {
      opened = new Map();
      documents.set(path, opened);
    }
    let parsed = opened.get(input.open);
    if (!parsed) {
      parsed = parse(path, input.open);
      opened.set(input.open, parsed);
    }
    const result = await parsed;
    if ("missing" in result) return [];
    return input.read(result.document, native) ?? [];
  } catch {
    return undefined;
  }
};

type Database = InstanceType<Sqlite["DatabaseSync"]>;
type Connection = { db: Database; live: boolean; path: string; unsafe: boolean };
type Opened = Connection | "missing" | "unread";

const close = (db: Database) => {
  try {
    db.close();
  } catch {
    // The rows are already read; a close that fails leaves nothing to undo.
  }
};

/** Without a WAL, immutable mode avoids creating sidecars. A WAL needs its existing shared
 * memory index too: otherwise SQLite could create it, or an immutable read could miss rows. */
const openDatabase = async (path: string): Promise<Opened> => {
  try {
    if (!(await stat(path)).isFile()) return "unread";
  } catch (error) {
    return isMissing(error) ? "missing" : "unread";
  }
  const module = await loadSqlite();
  if (!module) return "unread";
  const live = await isFile(`${path}-wal`);
  if (live && !(await isFile(`${path}-shm`))) return "unread";
  const uri = `${pathToFileURL(path).href}?${live ? "mode=ro" : "immutable=1"}`;
  let db: Database | undefined;
  try {
    db = new module.DatabaseSync(uri, { readOnly: true });
    db.exec(
      `PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA temp_store = MEMORY; PRAGMA query_only = ON;`,
    );
    return { db, live, path, unsafe: false };
  } catch {
    if (db) close(db);
    return "unread";
  }
};

const database = (path: string, databases: Map<string, Promise<Opened>>) => {
  const key = resolve(path);
  let opening = databases.get(key);
  if (!opening) {
    opening = openDatabase(key);
    databases.set(key, opening);
  }
  return opening;
};

const closeDatabase = async (connection: Connection) => {
  close(connection.db);
  if (!connection.live && (await isFile(`${connection.path}-wal`))) connection.unsafe = true;
};

const select = (
  db: Database,
  query: string,
  params: Record<string, string | number>,
  selectOnly = false,
): StoreRow[] | "unread" => {
  try {
    // Read-only alone permits commands such as VACUUM INTO. Require SQLite to parse the whole subquery.
    const sql = selectOnly ? `SELECT * FROM (${query.trimEnd().replace(/;$/, "")}\n)` : query;
    const statement = db.prepare(sql);
    if (selectOnly && statement.sourceSQL !== sql) return "unread";
    return statement.all(params);
  } catch {
    // Locked, corrupt, not a database, or a schema the query does not fit.
    return "unread";
  }
};

/** Read a single query with its own handle. An immutable read also checks for a WAL after close. */
export const querySqlite = async (
  path: string | undefined,
  query: string,
  params: Record<string, string | number>,
  { selectOnly = false }: { selectOnly?: boolean } = {},
): Promise<StoreRow[] | "missing" | "unread"> => {
  if (!path) return "missing";
  const connection = await openDatabase(path);
  if (typeof connection === "string") return connection;
  let rows;
  try {
    rows = select(connection.db, query, params, selectOnly);
  } finally {
    await closeDatabase(connection);
  }
  return connection.unsafe ? "unread" : rows;
};

// A store can join its reduced inputs in memory instead of binding them as JSON to SQLite.
interface JoinedStore extends SqliteStore {
  // Only stores that consume rows once can take the live cursor.
  readonly stream?: true;
  facts(rows: Iterable<StoreRow>, place: Place, expires?: (ms: number) => void): StoreFact[];
  join?(
    rows: Iterable<StoreRow>,
    sinceMs: number,
    native: ReadonlySet<string>,
    driven: ReadonlyMap<string, string>,
    values: readonly unknown[],
  ): Iterable<StoreRow>;
}

const readSqlite = async (
  store: JoinedStore,
  place: Place,
  sinceMs: number,
  native: readonly string[],
  documents: InputDocuments,
  driven: readonly DrivenId[],
  databases: Map<string, Promise<Opened>>,
): Promise<() => StoreRead> => {
  const inputs = store.inputs ?? [];
  const ids = new Set(native);
  const values = await Promise.all(inputs.map((input) => inputValue(input, place, ids, documents)));
  let unread = values.includes(undefined);
  const params: Record<string, string | number> = {};
  if (store.since !== "none" && (!store.join || store.query.includes("$since"))) {
    params.$since = store.since === "ms" ? sinceMs : new Date(sinceMs).toISOString();
  }
  if (store.native !== undefined && (!store.join || store.query.includes("$native")))
    params.$native = JSON.stringify(native);
  if (store.join) {
    // Only a nonempty usage cache needs parent links from before the window.
    if (store.query.includes("$hasCache"))
      params.$hasCache = Number(values.some((value) => Array.isArray(value) && value.length > 0));
  } else {
    if (store.driven !== undefined) params.$driven = JSON.stringify(driven);
    for (const [index, input] of inputs.entries()) {
      try {
        // JSON.stringify gives undefined for a value with no JSON form, which its signature leaves out.
        const value = stringify(values[index]);
        if (value === undefined) unread = true;
        params[input.param] = value ?? "[]";
      } catch {
        unread = true;
        params[input.param] = "[]";
      }
    }
  }
  const connection = await pathOf(store.path(place)).then(
    (path) => (path ? database(path, databases) : ("missing" as const)),
    () => "unread" as const,
  );
  const fallback = (failed: boolean): StoreRead => {
    const drivenById = new Map(
      store.driven === undefined ? [] : driven.map(({ id, via }) => [id, via]),
    );
    const facts = inputs.flatMap(
      (input, index) => input.fallback?.(values[index], place, sinceMs, drivenById) ?? [],
    );
    if (!facts.length) return failed ? { unread: true } : undefined;
    return failed ? { facts, unread: true } : { facts };
  };
  if (typeof connection === "string") return () => fallback(unread || connection === "unread");
  const { db } = connection;
  let failed = false;
  function* streamRows() {
    try {
      yield* db.prepare(store.query).iterate(params);
    } catch {
      // A late SQLite error invalidates all rows, even those already reduced.
      failed = true;
    }
  }
  const rows = store.stream ? streamRows() : select(db, store.query, params);
  if (rows === "unread") return () => fallback(true);
  let joined: Iterable<StoreRow> = rows;
  if (store.join) {
    const viaById = new Map<string, string>();
    for (const { id, via } of driven) {
      const known = viaById.get(id);
      if (known === undefined || via < known) viaById.set(id, via);
    }
    joined = store.join(rows, sinceMs, ids, viaById, values);
  }
  let validUntilMs: number | undefined;
  const facts = store.facts(joined, place, (ms) => {
    validUntilMs = ms;
  });
  return () => {
    if (failed || connection.unsafe) return fallback(true);
    return unread
      ? { facts, unread }
      : validUntilMs === undefined
        ? { facts }
        : { facts, validUntilMs };
  };
};

const SMALL_READ_BYTES = 64 * 1024;
const smallBufferPool: Buffer[] = [];

const acquireSmallBuffer = (): Buffer =>
  smallBufferPool.pop() ?? Buffer.allocUnsafe(SMALL_READ_BYTES);

const releaseSmallBuffer = (buffer: Buffer): void => {
  if (smallBufferPool.length < FOLDER_CONCURRENCY) smallBufferPool.push(buffer);
};

const readFd = (fd: number, size: number, finish: (value: string | undefined) => void): void => {
  if (size === 0) {
    closeFile(fd, () => finish(""));
    return;
  }
  const pooled = size <= SMALL_READ_BYTES;
  const data = pooled ? acquireSmallBuffer() : Buffer.allocUnsafe(size);
  const next = (offset: number): void => {
    read(fd, data, offset, size - offset, null, (error, count) => {
      const end = offset + count;
      if (!error && count && end < size) return next(end);
      const text = error ? undefined : data.toString("utf8", 0, end);
      if (pooled) releaseSmallBuffer(data);
      closeFile(fd, () => finish(text));
    });
  };
  next(0);
};

const readSmall = (path: string, known?: Stats): Promise<string | undefined> => {
  if (known !== undefined && (!known.isFile() || known.size > MAX_FOLDER_FILE_BYTES))
    return Promise.resolve(undefined);
  // Open once and fstat the descriptor instead of stat'ing the path first; bound the read to size.
  return new Promise((finish) => {
    open(path, "r", (openError, fd) => {
      if (openError) return finish(undefined);
      if (known !== undefined) return readFd(fd, known.size, finish);
      fstat(fd, (statError, info) => {
        if (statError || !info.isFile() || info.size > MAX_FOLDER_FILE_BYTES) {
          closeFile(fd, () => finish(undefined));
          return;
        }
        readFd(fd, info.size, finish);
      });
    });
  });
};

/** A dedicated reader can reuse the same buffer for every small record. */
const readSmallSync = (path: string, buffer: Buffer): string | undefined => {
  const fd = openSync(path, "r");
  try {
    const info = fstatSync(fd);
    const { size } = info;
    if (!info.isFile() || size > MAX_FOLDER_FILE_BYTES) return undefined;
    const data = size <= buffer.length ? buffer : Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(fd, data, offset, size - offset, null);
      if (!count) break;
      offset += count;
    }
    return data.toString("utf8", 0, offset);
  } finally {
    closeSync(fd);
  }
};

/** Limit outstanding filesystem operations while keeping results in input order. */
const parallel = async <T>(paths: string[], read: (path: string) => Promise<T>): Promise<T[]> => {
  const results: T[] = [];
  const queue = paths.entries();
  const worker = async () => {
    for (const [index, path] of queue) results[index] = await read(path);
  };
  await Promise.all(Array.from({ length: Math.min(FOLDER_CONCURRENCY, paths.length) }, worker));
  return results;
};

/** The folders `depth` levels below `root`, as paths below it; undefined when the root cannot be listed. */
const foldersBelow = async (root: string, depth: number): Promise<string[] | undefined> => {
  const top = await readdir(root, { withFileTypes: true }).catch(() => undefined);
  if (!top) return undefined;
  let folders = top.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  for (let level = 1; level < depth; level += 1) {
    const next = await parallel(folders, async (folder) => {
      const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
      return entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${folder}/${entry.name}`);
    });
    folders = next.flat();
  }
  return folders.sort();
};

const readFolder = async (
  store: FolderStore,
  place: Place,
  sinceMs: number,
): Promise<StoreRead> => {
  const root = store.root(place);
  const info = await stat(root).catch(() => undefined);
  if (!info?.isDirectory()) return undefined;
  const folders = await foldersBelow(root, store.depth);
  if (!folders) return { unread: true };
  const read = await parallel(folders, async (folder) => {
    const dir = join(root, folder);
    const first = await stat(join(dir, store.files[0])).catch(() => undefined);
    if (!first?.isFile() || first.mtimeMs < sinceMs) return [];
    const contents = await Promise.all(
      store.files.map((name, index) => readSmall(join(dir, name), index === 0 ? first : undefined)),
    );
    const files = Object.fromEntries(store.files.map((name, index) => [name, contents[index]]));
    return store.facts({ folder, files }, place);
  });
  return { facts: read.flat() };
};

/** A session a driver drove, by one of its ids, as a SQLite store's `$driven` binds it. */
export interface DrivenId {
  readonly id: string;
  readonly via: string;
}

/** One scan shares in-flight opens as well as handles. Consume results only after close:
 * a WAL that appeared during an immutable read invalidates all its queries. */
export class StoreBatch {
  private readonly databases = new Map<string, Promise<Opened>>();
  private readonly documents: InputDocuments;

  constructor(documents: InputDocuments = new Map()) {
    this.documents = documents;
  }

  async folders(
    store: FolderStore,
    harness: string,
    place: Place,
    sinceMs: number,
    cache: StoreCache,
    probeOnly: boolean,
  ): Promise<Probe> {
    const root = store.root(place);
    const info = await stat(root).catch(() => undefined);
    if (!info?.isDirectory()) return { hit: {} };
    if (!cache.cacheDir) return {};
    const folders = await foldersBelow(root, store.depth);
    if (!folders) return {};
    return probeFolders(
      store,
      harness,
      place,
      sinceMs,
      cache.cacheDir,
      cache.code,
      folders,
      probeOnly,
      readSmallSync,
    );
  }

  async read(
    store: SessionStore,
    place: Place,
    sinceMs: number,
    native: readonly string[],
    driven: readonly DrivenId[],
  ): Promise<() => StoreRead> {
    if (store.kind === "sqlite")
      return readSqlite(store, place, sinceMs, native, this.documents, driven, this.databases);
    const read = await readFolder(store, place, sinceMs);
    return () => read;
  }

  async close() {
    await Promise.all(
      [...this.databases.values()].map(async (opening) => {
        const connection = await opening;
        if (typeof connection !== "string") await closeDatabase(connection);
      }),
    );
  }
}

/** Read one store outside a scan. */
export const readStore = async (
  store: SessionStore,
  place: Place,
  sinceMs: number,
  native: readonly string[] = [],
  documents: InputDocuments = new Map(),
  driven: readonly DrivenId[] = [],
): Promise<StoreRead> => {
  const batch = new StoreBatch(documents);
  let result;
  try {
    result = await batch.read(store, place, sinceMs, native, driven);
  } finally {
    await batch.close();
  }
  return result();
};

/**
 * What reading a driver gave: the sessions its records describe, that its folder exists and could
 * not be listed, or undefined when it does not exist.
 */
export type DriverRead =
  | { readonly sessions: readonly DrivenSession[] }
  | { readonly unread: true }
  | undefined;

/**
 * Reads every record of a driver, whatever its age: usage history reaches back to the epoch, and
 * a transcript of any age is relabeled by its record. A record that cannot be read or used is
 * left out. The sessions come in record order, so a scan does not depend on which read finished first.
 */
export const readDriver = async (
  driver: SessionDriver,
  place: Place,
  sinceMs: number,
  { sync = false }: { sync?: boolean } = {},
): Promise<DriverRead> => {
  if ("query" in driver) {
    const rows = await querySqlite(driver.path(place), driver.query, {
      $since: new Date(sinceMs).toISOString(),
    });
    if (rows === "missing") return undefined;
    if (rows === "unread") return { unread: true };
    return { sessions: driver.readRows(rows, place) };
  }
  const root = driver.root(place);
  const info = await stat(root).catch(() => undefined);
  if (!info?.isDirectory()) return undefined;
  const folders = driver.depth > 0 ? await foldersBelow(root, driver.depth) : [""];
  if (!folders) return { unread: true };
  if (driver.includeRoot && driver.depth > 0) folders.push("");
  const lists = await parallel(folders, async (folder) => {
    const dir = folder ? join(root, folder) : root;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const names = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
    return names.map((name) => join(dir, name));
  });
  const records = lists.flat();
  const input = driver.input && (await inputValue(driver.input, place, new Set(), new Map()));
  const seen = new Set<string>();
  const sessions: DrivenSession[] = [];
  const keep = (path: string, session: DrivenSession | undefined) => {
    if (!session) return;
    if (driver.includeRoot) {
      const name = basename(path);
      if (seen.has(name)) return;
      seen.add(name);
    }
    sessions.push(session);
  };
  if (sync) {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (const path of records) {
      try {
        const text = readSmallSync(path, buffer);
        if (text !== undefined) keep(path, driver.read(text, place, input));
      } catch {
        // Skip unreadable records without losing the remaining sessions.
      }
    }
  } else {
    const read = await parallel(records, async (path) => {
      try {
        const text = await readSmall(path);
        return text === undefined ? undefined : driver.read(text, place, input);
      } catch {
        return undefined;
      }
    });
    records.forEach((path, index) => keep(path, read[index]));
  }
  return { sessions };
};
