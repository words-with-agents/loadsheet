// Store keys describe the inputs to one fold. Only its counters and redacted links go to disk.
import { hash as digest, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import type { Backfill, Scan } from "@loadsheet/schema";
import { Accumulator } from "../sum.ts";
import { addTally, checkTally, encodeTally, retableTally } from "./cache-tally.ts";
import { Decoder, StringTable } from "./cache-table.ts";
import { isMissing } from "./missing.ts";
import type {
  FolderStore,
  Place,
  PullLink,
  SqliteSessionDriver,
  SqliteStore,
  VersionedFile,
} from "../index.ts";
import type { StoresRequest } from "./scan-stores.ts";
import type { DrivenId } from "./stores.ts";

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

export const pathOf = async (where: string | VersionedFile): Promise<string | undefined> =>
  typeof where === "string" ? where : newestFile(where);

export interface StoreCache {
  readonly cacheDir: string | false;
  readonly code: string;
}

export interface Folded {
  readonly usage?: NonNullable<Scan["usage"]>;
  readonly pulls?: PullLink[];
  readonly backfill?: [string, Backfill][];
}

export interface Probe {
  readonly hit?: Folded;
  readonly save?: (value: Folded, validUntilMs?: number) => Promise<void>;
}

const hash = (text: string) => digest("sha256", text);
const salt = () => randomBytes(16).toString("hex");
const stamp = (info: Stats) => [info.ino, info.size, info.mtimeMs, info.ctimeMs];

const header = (path: string, size: number) => {
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.allocUnsafe(size);
    return readSync(fd, bytes, 0, size, 0) === size ? bytes : undefined;
  } finally {
    closeSync(fd);
  }
};

/** SQLite can reuse WAL space without changing its size or salt. The WAL-index records
 * the last committed frame. While SQLite is publishing it the two copies may disagree.
 * @internal
 */
export const databaseStamp = (path: string, info: Stats) => {
  const db = header(path, 100);
  if (!db || db.toString("latin1", 0, 16) !== "SQLite format 3\0") return null;
  const main = [stamp(info), db.readUInt32BE(24), db.readUInt32BE(92)];
  const wal = statSync(path + "-wal", { throwIfNoEntry: false });
  if (!wal) return main;
  if (!wal.isFile()) return null;
  const log = header(path + "-wal", 32);
  if (!log || log.readUInt32BE(0) >>> 1 !== 0x377f0682 >>> 1) return null;
  if (!statSync(path + "-shm", { throwIfNoEntry: false })?.isFile()) return null;
  const shm = header(path + "-shm", 96);
  if (
    !shm ||
    shm[12] !== 1 ||
    !shm.subarray(32, 40).equals(log.subarray(16, 24)) ||
    !shm.subarray(0, 48).equals(shm.subarray(48))
  )
    return null;
  return [...main, stamp(wal), log.toString("hex"), shm.toString("hex", 0, 48)];
};

export const replaceCacheFile = (dir: string, file: string, text: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const temporary = file + "." + salt();
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
};

const checked = (body: string) => `[${crc32(body)},${body}]\n`;
const parse = <T>(line: string): T => {
  const comma = line.indexOf(",");
  const body = line.slice(comma + 1, line.lastIndexOf("]"));
  if (
    !line.startsWith("[") ||
    !line.trimEnd().endsWith("]") ||
    crc32(body) !== Number(line.slice(1, comma))
  )
    throw new Error("damaged store cache");
  return JSON.parse(body) as T;
};

/** One marker per driver, even as the database changes. No row or path goes into the file. */
export const probeDriver = (
  driver: SqliteSessionDriver,
  path: string,
  sinceMs: number,
  { cacheDir, code }: StoreCache,
): { hit?: true; save?: () => void } => {
  if (!cacheDir || !isBuiltin("node:sqlite")) return {};
  const identity = hash(JSON.stringify([driver.harness, driver.name]));
  const file = join(cacheDir, identity + ".driver");
  const keyOf = () => {
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info?.isFile()) return;
    const db = databaseStamp(path, info);
    if (db) return hash(JSON.stringify([identity, code, driver.query, sinceMs, info.dev, db]));
  };
  const key = keyOf();
  if (!key) return {};
  const marker = checked(JSON.stringify({ key, empty: true }));
  try {
    if (readFileSync(file, "utf8") === marker) return { hit: true };
  } catch {
    // A missing marker needs a live query.
  }
  return {
    save: () => {
      try {
        if (keyOf() === key) replaceCacheFile(cacheDir, file, marker);
      } catch {
        // The query succeeded even if the cache cannot be written.
      }
    },
  };
};

interface Entry {
  salt: string;
  key: string;
  cachedAtMs: number;
  validUntilMs?: number;
  value: Folded;
}

type Bindings = readonly string[] | readonly DrivenId[];

const bindingDigest = (values: Bindings, digests: WeakMap<Bindings, string>) => {
  const known = digests.get(values);
  if (known !== undefined) return known;
  // Either field can contain NUL. Prefix the origin length and let JSON separate rows.
  // Joining gives the sort flat strings instead of chains of concatenations.
  const rows = values.map((value) =>
    typeof value === "string" ? value : [value.via.length, ":", value.via, value.id].join(""),
  );
  const key = hash(JSON.stringify(rows.sort()));
  digests.set(values, key);
  return key;
};

export const probeSqlite = async (
  store: SqliteStore,
  harness: string,
  place: Place,
  usage: StoresRequest["usage"],
  listed: StoresRequest["listed"],
  native: readonly string[],
  driven: readonly DrivenId[],
  { cacheDir, code }: StoreCache,
  digests = new WeakMap<Bindings, string>(),
): Promise<Probe> => {
  const files = async () => {
    const path = await pathOf(store.path(place));
    const info = path && statSync(path, { throwIfNoEntry: false });
    const inputs = await Promise.all(
      (store.inputs ?? []).map(async (input) => {
        const file = await pathOf(input.path(place));
        const stat = file && statSync(file, { throwIfNoEntry: false });
        return { file, stat };
      }),
    );
    return { path, info, inputs };
  };
  const initial = await files();
  if (!initial.info && !initial.inputs.some(({ stat }) => stat)) return { hit: {} };
  if (!cacheDir || store.name.endsWith("-lineage") || !isBuiltin("node:sqlite")) return {};
  const identity = hash(JSON.stringify([harness, store.id ?? store.name]));
  const file = join(cacheDir, identity + ".store");
  let prior: Entry | undefined;
  try {
    prior = parse<Entry>(readFileSync(file, "utf8"));
  } catch {
    // Missing or damaged entries are replaced after a successful read.
  }
  const prefix = prior?.salt ?? salt();
  const context = [
    identity,
    code,
    hash(prefix + place.home),
    ...(store.titles && store.since === "none" ? [] : [usage.sinceMs, usage.window]),
    bindingDigest(native, digests),
    bindingDigest(driven, digests),
    store.supplies?.filter((id) => listed.has(id)),
  ];
  const keyOf = ({ path, info, inputs }: typeof initial) => {
    if (info && !info.isFile()) return null;
    const db = path && info ? databaseStamp(path, info) : undefined;
    if (db === null) return null;
    return hash(
      JSON.stringify([
        context,
        path && hash(prefix + path),
        db,
        inputs.map(({ file, stat }) => [file && hash(prefix + file), stat && stamp(stat)]),
      ]),
    );
  };
  const key = keyOf(initial);
  if (!key) return {};
  const now = Date.now();
  if (prior?.key === key && prior.cachedAtMs <= now && now < (prior.validUntilMs ?? Infinity))
    return { hit: prior.value };
  return {
    save: async (value, validUntilMs) => {
      const cachedAtMs = Date.now();
      if (validUntilMs !== undefined && !(cachedAtMs < validUntilMs)) return;
      // A writer could have committed while the store was being folded.
      if (keyOf(await files()) !== key) return;
      const entry = { salt: prefix, key, cachedAtMs, validUntilMs, value };
      replaceCacheFile(cacheDir, file, checked(JSON.stringify(entry)));
    },
  };
};

// Each line is a self-contained batch. Two scans appending at once cannot disagree about
// string indices. Keys include the folder and every input stamp, so deleted folders need
// no tombstone. Compact once obsolete entries outnumber the live ones.
interface FolderBatch {
  salt: string;
  strings: string[];
  rows: [string, unknown[]][];
  summary?: [string, unknown[]];
}

export const probeFolders = (
  store: FolderStore,
  harness: string,
  place: Place,
  sinceMs: number,
  dir: string,
  code: string,
  folders: readonly string[],
  probeOnly: boolean,
  read: (path: string, buffer: Buffer) => string | undefined,
): Probe => {
  const root = store.root(place);
  const file = join(dir, hash(JSON.stringify([harness, store.id ?? store.name])) + ".ndjson");
  let lines: string[] = [];
  let last: FolderBatch | undefined;
  try {
    lines = readFileSync(file, "utf8").trimEnd().split("\n");
    last = parse<FolderBatch>(lines.at(-1)!);
  } catch {
    lines = [];
  }
  const prefix = last?.salt ?? salt();
  const context = hash(JSON.stringify([prefix, code, place.home, root, harness, store.files]));
  const keys = new Map<string, string>();
  for (const folder of folders) {
    const base = root + "/" + folder + "/";
    const first = statSync(base + store.files[0], { throwIfNoEntry: false });
    if (!first?.isFile() || first.mtimeMs < sinceMs) continue;
    const files = store.files.map((name, i) => {
      const info = i === 0 ? first : statSync(base + name, { throwIfNoEntry: false });
      if (info && !info.isFile()) throw new Error("not a session file");
      return info ? stamp(info) : null;
    });
    keys.set(hash(context + JSON.stringify([folder, files])), folder);
  }
  const snapshot = hash([...keys.keys()].join(""));
  const sum = new Accumulator();
  const folded = (): Probe => {
    const usage = sum.usageResult();
    return { hit: usage ? { usage } : {} };
  };
  if (last?.summary?.[0] === snapshot) {
    addTally(sum, checkTally(last.summary[1], new Decoder(last.strings)), last.strings);
    return folded();
  }
  const known = new Map<string, { raw: unknown[]; decoder: Decoder }>();
  let total = 0;
  let summaryBytes = 0;
  let rowBytes = 0;
  if (last) {
    const remember = (batch: FolderBatch, line: string) => {
      if (batch.summary) summaryBytes += Buffer.byteLength(line);
      else rowBytes += Buffer.byteLength(line);
      const decoder = new Decoder(batch.strings);
      total += batch.rows.length;
      for (const [key, raw] of batch.rows) if (keys.has(key)) known.set(key, { raw, decoder });
    };
    try {
      const tail = lines.pop()!;
      for (const line of lines) remember(parse<FolderBatch>(line), line);
      remember(last, tail);
    } catch {
      last = undefined;
      known.clear();
    }
  }
  // A few edits cost less here than starting a worker and repeating the entire walk.
  if (probeOnly && keys.size - known.size > 64) return {};
  // Switching windows can append summaries without adding any session rows.
  const rewrite = !last || total > keys.size * 2 || summaryBytes > rowBytes;
  const table = new StringTable();
  const rows: FolderBatch["rows"] = [];
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const [key, folder] of keys) {
    const prior = known.get(key);
    if (prior) {
      const tally = checkTally(prior.raw, prior.decoder);
      addTally(sum, tally, prior.decoder.strings);
      if (rewrite) rows.push([key, retableTally(tally, prior.decoder.strings, table)]);
      continue;
    }
    const files: Record<string, string | undefined> = {};
    for (const name of store.files) {
      try {
        files[name] = read(join(root, folder, name), buffer);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    const part = new Accumulator(undefined, undefined, undefined, "none");
    for (const fact of store.facts({ folder, files }, place)) {
      if (fact.type === "usage-lineage" || fact.type === "usage-pull") return {};
      part.fact(fact.harness ?? harness, fact);
    }
    const tally = part.result();
    if (tally.usage) sum.usage(tally.usage);
    rows.push([key, encodeTally(tally, table)]);
  }
  // A separate footer lets an unchanged scan skip decoding all per-folder tuples.
  let line = rows.length
    ? checked(JSON.stringify({ salt: prefix, strings: table.strings, rows }))
    : "";
  const footer = new StringTable();
  const summary = [snapshot, encodeTally(sum.result(), footer)];
  line += checked(JSON.stringify({ salt: prefix, strings: footer.strings, rows: [], summary }));
  try {
    if (rewrite) replaceCacheFile(dir, file, line);
    else appendFileSync(file, line, { mode: 0o600 });
  } catch {
    // The fold still counts when the cache is read-only.
  }
  return folded();
};
