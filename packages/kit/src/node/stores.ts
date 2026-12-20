// Reads the session stores that are not JSONL transcripts: a SQLite database through node:sqlite,
// or a folder of per-session JSON files. Nothing is cached: one SELECT bound to the window's start,
// or a few small files per session changed in the window, costs less than a cache would. A SQLite
// store's JSON inputs are read once per scan however many stores read one; an input with `open`,
// such as the host's 100 MB usage cache, is held as its bytes rather than parsed whole. A session
// driver's records, small JSON files too, are read the same way, uncached.
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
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
  VersionedFile,
} from "../index.ts";
import { isMissing } from "./missing.ts";

/**
 * What reading a store gave: its Facts, that it exists and could not be read, or undefined when it
 * does not exist. Facts with `unread` are what it gave without a JSON input it could not read.
 */
export type StoreRead =
  | { readonly facts: StoreFact[]; readonly unread?: true }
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
const FOLDER_CONCURRENCY = 16;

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

/** The file with the highest version in the folder; undefined when none matches. */
const newestFile = async ({ dir, pattern }: VersionedFile): Promise<string | undefined> => {
  const names = await readdir(dir).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  let newest: { name: string; version: number } | undefined;
  for (const name of names) {
    const version = Number(pattern.exec(name)?.[1]);
    if (Number.isInteger(version) && (!newest || version > newest.version)) {
      newest = { name, version };
    }
  }
  return newest && join(dir, newest.name);
};

const pathOf = async (where: string | VersionedFile): Promise<string | undefined> =>
  typeof where === "string" ? where : newestFile(where);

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

/**
 * One SELECT on the SQLite database at `path`, bound to `params`: its rows, `missing` when there is
 * no such file, or `unread` when it cannot be opened or queried. The database is opened so that no
 * file appears beside it. One in WAL mode whose `-wal` and `-shm` are there holds rows its main
 * file does not yet: it is opened read-only and reads them through those files. With no WAL, an
 * immutable read avoids creating sidecars. With a WAL but no shared-memory index, neither approach
 * is safe: one omits data and the other can create files. With `selectOnly`, SQLite must parse
 * the whole query as a subquery: a read-only connection alone does not disallow commands such as
 * VACUUM INTO, and `prepare` can ignore SQL after the first statement.
 */
export const querySqlite = async (
  path: string | undefined,
  query: string,
  params: Record<string, string | number>,
  { selectOnly = false }: { selectOnly?: boolean } = {},
): Promise<StoreRow[] | "missing" | "unread"> => {
  if (!path) return "missing";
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
  let rows: StoreRow[];
  let db: InstanceType<Sqlite["DatabaseSync"]> | undefined;
  try {
    db = new module.DatabaseSync(uri, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    const sql = selectOnly ? `SELECT * FROM (${query.trimEnd().replace(/;$/, "")}\n)` : query;
    const statement = db.prepare(sql);
    if (selectOnly && statement.sourceSQL !== sql) return "unread";
    rows = statement.all(params);
  } catch {
    // Locked, corrupt, not a database, or a schema the query does not fit.
    return "unread";
  } finally {
    try {
      db?.close();
    } catch {
      // The rows are already read; a close that fails leaves nothing to undo.
    }
  }
  if (!live && (await isFile(`${path}-wal`))) return "unread";
  return rows;
};

const readSqlite = async (
  store: SqliteStore,
  place: Place,
  sinceMs: number,
  native: readonly string[],
  documents: InputDocuments,
  driven: readonly DrivenId[],
): Promise<StoreRead> => {
  const params: Record<string, string | number> = {};
  if (store.since !== "none") {
    params.$since = store.since === "ms" ? sinceMs : new Date(sinceMs).toISOString();
  }
  if (store.native !== undefined) params.$native = JSON.stringify(native);
  if (store.driven !== undefined) params.$driven = JSON.stringify(driven);
  const inputs = store.inputs ?? [];
  const ids = new Set(native);
  const values = await Promise.all(inputs.map((input) => inputValue(input, place, ids, documents)));
  let unread = false;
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
  const rows = await pathOf(store.path(place)).then(
    (path) => querySqlite(path, store.query, params),
    () => "unread" as const,
  );
  if (typeof rows !== "string") {
    const facts = store.facts(rows, place);
    return unread ? { facts, unread } : { facts };
  }
  unread ||= rows === "unread";
  const drivenById = new Map(
    store.driven === undefined ? [] : driven.map(({ id, via }) => [id, via]),
  );
  const facts = inputs.flatMap(
    (input, index) => input.fallback?.(values[index], place, sinceMs, drivenById) ?? [],
  );
  if (!facts.length) return unread ? { unread } : undefined;
  return unread ? { facts, unread } : { facts };
};

const readSmall = async (path: string): Promise<string | undefined> => {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_FOLDER_FILE_BYTES) return undefined;
  return readFile(path, "utf8").catch(() => undefined);
};

/** The folders `depth` levels below `root`, as paths below it; undefined when the root cannot be listed. */
const foldersBelow = async (root: string, depth: number): Promise<string[] | undefined> => {
  const top = await readdir(root, { withFileTypes: true }).catch(() => undefined);
  if (!top) return undefined;
  let folders = top.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  for (let level = 1; level < depth; level += 1) {
    const next: string[] = [];
    for (const folder of folders) {
      const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) if (entry.isDirectory()) next.push(`${folder}/${entry.name}`);
    }
    folders = next;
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
  const read = new Map<string, StoreFact[]>();
  const queue = folders.values();
  const worker = async () => {
    for (const folder of queue) {
      const dir = join(root, folder);
      const first = await stat(join(dir, store.files[0])).catch(() => undefined);
      if (!first?.isFile() || first.mtimeMs < sinceMs) continue;
      const files: Record<string, string | undefined> = {};
      for (const name of store.files) files[name] = await readSmall(join(dir, name));
      read.set(folder, store.facts({ folder, files }, place));
    }
  };
  await Promise.all(Array.from({ length: Math.min(FOLDER_CONCURRENCY, folders.length) }, worker));
  // In folder order, so a scan's Facts do not depend on which read finished first.
  return { facts: folders.flatMap((folder) => read.get(folder) ?? []) };
};

/** A session a driver drove, by one of its ids, as a SQLite store's `$driven` binds it. */
export interface DrivenId {
  readonly id: string;
  readonly via: string;
}

/**
 * Reads one store: its usage Facts since `sinceMs`, or that it could not be read. A store that is
 * not on the disk gives undefined. `native` is the ids a SQLite store with a `native` harness gets
 * as `$native`, and `driven` the sessions one with a `driven` harness gets as `$driven`;
 * `documents` holds the JSON inputs parsed so far, for the stores of one scan to share.
 */
export const readStore = (
  store: SessionStore,
  place: Place,
  sinceMs: number,
  native: readonly string[] = [],
  documents: InputDocuments = new Map(),
  driven: readonly DrivenId[] = [],
): Promise<StoreRead> =>
  store.kind === "sqlite"
    ? readSqlite(store, place, sinceMs, native, documents, driven)
    : readFolder(store, place, sinceMs);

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
  const records: string[] = [];
  for (const folder of driver.includeRoot && driver.depth > 0 ? [...folders, ""] : folders) {
    const dir = folder ? join(root, folder) : root;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const names = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
    for (const name of names) records.push(join(dir, name));
  }
  const input = driver.input && (await inputValue(driver.input, place, new Set(), new Map()));
  const read = new Map<string, DrivenSession>();
  const queue = records.values();
  const worker = async () => {
    for (const path of queue) {
      const text = await readSmall(path);
      if (text === undefined) continue;
      try {
        const session = driver.read(text, place, input);
        if (session) read.set(path, session);
      } catch {
        // A record the driver cannot read names no session; the others still count.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FOLDER_CONCURRENCY, records.length) }, worker));
  const seen = new Set<string>();
  const sessions = records.flatMap((path) => {
    const session = read.get(path);
    if (!session) return [];
    if (driver.includeRoot) {
      const name = basename(path);
      if (seen.has(name)) return [];
      seen.add(name);
    }
    return [session];
  });
  return { sessions };
};
