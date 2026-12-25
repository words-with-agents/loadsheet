// The scan cache: the only thing loadsheet writes. Per transcript file it keeps where reading
// stopped and the counters the committed lines gave, so a warm run reads only new bytes. Of the
// transcript's text it holds only thread titles and subagent types; no session id but hashed, no
// file name or path: files are keyed by a salted hash.
//
// On disk every string is an index into one table per cache file, and counters are flat tuples
// grouped by day, harness and entrypoint, because thousands of transcripts repeat the same names.
// The file is append-only text, one record per line and tab-separated (JSON escapes both tab and
// newline, so no field holds one): a save appends the entries that changed, and rewrites the file
// only when dead lines pass half of it.
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Tally, TranscriptFormat, UsageAgentFact } from "../index.ts";
import { isRecord } from "../helpers.ts";
import type { Accumulator } from "../sum.ts";
import { Decoder, Malformed, StringTable } from "./cache-table.ts";
import {
  addTally,
  checkTally,
  decodeTally,
  encodeTally,
  openTally,
  retableTally,
  type EncodedTally,
} from "./cache-tally.ts";
import type { ParentContext, ReadPosition } from "./reader.ts";

/** The layout of a cache file; a change here starts every cache cold. */
const CACHE_LAYOUT = 26;

/** What the cache keeps for one transcript file. */
export interface CachedFile {
  /** The file's size, mtime and ctime when it was read, to skip a file that has not changed. */
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  /** Whether it has an unterminated line or provisional facts to recompute. */
  readonly hasTail: boolean;
  /** Whether the tally has sessions, known without decoding it. */
  readonly hasSessions: boolean;
  /** Where reading stopped, after the last complete line. */
  readonly position: ReadPosition;
  /** The counters of the lines before `position`. */
  readonly tally: Tally;
}

/** A transcript's sidecar file as last read: its stat stamp and the Fact it gave, if any. */
export interface SidecarEntry {
  readonly stamp: string;
  readonly fact?: UsageAgentFact;
}

/** One harness's cache: its files by key, valid for one tool version and transcript format. */
export interface HarnessCache {
  /** Hashes a transcript's absolute path into its key. */
  key(path: string): string;
  get(key: string): CachedFile | undefined;
  getParent(key: string): ParentContext | undefined;
  getSidecar(key: string): SidecarEntry | undefined;
  /**
   * The entry for a file just read, whose counters are encoded as a worker sends them (`openTally`):
   * `save` writes them as they are, and no Tally is built unless its `tally` is read.
   */
  keep(
    file: Omit<CachedFile, "tally" | "hasSessions">,
    tally: EncodedTally,
    strings: readonly string[],
  ): CachedFile;
  /** Adds a cached file to a sum without building its Tally when still encoded. */
  add(sum: Accumulator, entry: CachedFile): void;
  /**
   * Saves `files`, appending the entries that changed and writing nothing when none did. When
   * they are `whole`, every transcript on disk, the entries they leave out are forgotten; when the
   * run looked at only some, those stay as they are.
   */
  save(
    files: ReadonlyMap<string, CachedFile>,
    parents?: ReadonlyMap<string, ParentContext>,
    sidecars?: ReadonlyMap<string, SidecarEntry>,
    whole?: boolean,
  ): Promise<void>;
  /**
   * Saves what a run has read so far, so a run that is interrupted resumes from it; `save` then
   * appends only the rest. Does nothing once a write failed or another process wrote the file.
   * The caller awaits it before the next `checkpoint` or `save`.
   */
  checkpoint(
    files: ReadonlyMap<string, CachedFile>,
    parents: ReadonlyMap<string, ParentContext>,
    sidecars: ReadonlyMap<string, SidecarEntry>,
  ): Promise<void>;
}

/** Where the cache lives by default: `$XDG_CACHE_HOME/loadsheet`, else `~/.cache/loadsheet`. */
export const defaultCacheDir = (place: {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
}): string => join(place.env.XDG_CACHE_HOME || join(place.home, ".cache"), "loadsheet");

const sha256 = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");

// A cache file is lines of tab-separated fields, the last one a sha256: the header's
// (`loadsheet-cache`, layout, {tool, format, salt, generation}) hashes its own text, every other
// line (`S` strings from an index, `F` file entry, `P` parent, `C` sidecar, `D` delete of a kind
// and key) the generation and its text. A file cut short, changed by anything else, or appended to
// by a process that compacted it meanwhile therefore stops reading at the first line that fails.
const MAGIC = "loadsheet-cache";
/** A line's tab and sum. */
const SUM_BYTES = 65;
const CHUNK_BYTES = 1 << 20;
const HEX64 = /^[\da-f]{64}$/u;
const HEX32 = /^[\da-f]{32}$/u;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const lineOf = (generation: string, body: string) =>
  `${body}\t${sha256(`${generation}\t${body}`)}\n`;

type Kind = "F" | "P" | "C";
/** Where a line's text starts and ends in the file, its newline excluded. */
type Range = readonly [start: number, end: number];

/** Changes with the transcript format, so a new format starts cold. */
const formatFingerprint = (format: TranscriptFormat<unknown>) => {
  return sha256(
    JSON.stringify([
      format.markers,
      format.initial(),
      format.parse.toString(),
      format.skip ? format.skip.toString() : null,
      format.parent?.markers,
      format.parent?.path.toString(),
      format.parent?.collect.toString(),
      ...(format.provisional ? [format.provisional.toString()] : []),
      ...(format.quick ? [format.quick.toString()] : []),
    ]),
  );
};

// The adapter's state is any JSON value, opaque to kit. Encoded, each JSON type stands for
// another so no tags are needed: a string is its table index, a number its decimal string, an
// object a flat [key, value, ...] array with keys as indices, and an array `{ a: items }`. true,
// false and null stay as they are.

const isJsonMember = (value: unknown) =>
  value !== undefined && typeof value !== "function" && typeof value !== "symbol";

const encodeValue = (value: unknown, table: StringTable): unknown => {
  if (typeof value === "string") return table.ref(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return { a: value.map((item) => (isJsonMember(item) ? encodeValue(item, table) : null)) };
  }
  if (typeof value === "object") {
    const flat: unknown[] = [];
    for (const [key, item] of Object.entries(value)) {
      if (isJsonMember(item)) flat.push(table.ref(key), encodeValue(item, table));
    }
    return flat;
  }
  return null;
};

const checkValue = (raw: unknown, decoder: Decoder): void => {
  if (typeof raw === "number") {
    decoder.text(raw);
  } else if (typeof raw === "string") {
    const number = Number(raw);
    if (!Number.isFinite(number) || String(number) !== raw) throw new Malformed();
  } else if (Array.isArray(raw)) {
    decoder.tuples(raw, 2);
    for (let index = 0; index < raw.length; index += 2) {
      decoder.text(raw[index]);
      checkValue(raw[index + 1], decoder);
    }
  } else if (isRecord(raw)) {
    if (!Array.isArray(raw.a) || Object.keys(raw).length !== 1) throw new Malformed();
    for (const item of raw.a) checkValue(item, decoder);
  } else if (typeof raw !== "boolean" && raw !== null) {
    throw new Malformed();
  }
};

/** Decodes a value `checkValue` accepted. */
const decodeValue = (raw: unknown, strings: readonly string[]): unknown => {
  if (typeof raw === "number") return strings[raw];
  if (typeof raw === "string") return Number(raw);
  if (Array.isArray(raw)) {
    const entries: [string, unknown][] = [];
    for (let index = 0; index < raw.length; index += 2) {
      // checkValue accepted every key as an index into the table.
      entries.push([strings[raw[index]]!, decodeValue(raw[index + 1], strings)]);
    }
    // fromEntries defines own properties, so a "__proto__" key stays data.
    return Object.fromEntries(entries);
  }
  if (isRecord(raw) && Array.isArray(raw.a))
    return raw.a.map((item: unknown) => decodeValue(item, strings));
  return raw;
};

/** An encoded value moved from one table to another, without decoding it. */
const retable = (raw: unknown, from: readonly string[], to: StringTable): unknown => {
  // checkValue accepted every string as an index into `from`.
  if (typeof raw === "number") return to.ref(from[raw]!);
  if (Array.isArray(raw)) return raw.map((item) => retable(item, from, to));
  if (isRecord(raw) && Array.isArray(raw.a))
    return { a: raw.a.map((item: unknown) => retable(item, from, to)) };
  return raw;
};

// A CachedFile's line is `F`, its key, then JSON: [size, mtimeMs, ctimeMs, hasTail (0 or 1),
// offset, guardLength, guardHash, parent hash?], the state and the tally. A parent's meta has its
// parent hash or null and then its names, as indices.

const encodeMeta = (file: CachedFile, table: StringTable): unknown[] => {
  const { position } = file;
  const { parentNamesHash, names } = position;
  return [
    file.size,
    file.mtimeMs,
    file.ctimeMs,
    file.hasTail ? 1 : 0,
    position.offset,
    position.guardLength,
    position.guardHash,
    ...(names !== undefined
      ? [parentNamesHash ?? null, names.map((name) => table.ref(name))]
      : parentNamesHash === undefined
        ? []
        : [parentNamesHash]),
  ];
};

/** What the cache file holds for an entry `get` returned: its state, and where its tally is. */
interface Held {
  readonly state: unknown;
  readonly tallyStart: number;
  readonly tallyEnd: number;
}

const decodeFile = (
  bytes: Buffer,
  [start, end]: Range,
  decoder: Decoder,
): { file: CachedFile; held: Held } => {
  const sumAt = end - SUM_BYTES;
  const second = bytes.indexOf(9, start + 2);
  const third = bytes.indexOf(9, second + 1);
  const fourth = bytes.indexOf(9, third + 1);
  if (second < 0 || third < 0 || fourth < 0 || fourth >= sumAt) throw new Malformed();
  if (bytes.indexOf(9, fourth + 1) !== sumAt) throw new Malformed();
  const text = (from: number, to: number): unknown => JSON.parse(bytes.toString("utf8", from, to));
  const meta = text(second + 1, third);
  const state = text(third + 1, fourth);
  if (!Array.isArray(meta) || meta.length < 7 || meta.length > 9) throw new Malformed();
  const [size, mtimeMs, ctimeMs, hasTail, offset, guardLength, guardHash, hash = null, rawNames] =
    meta;
  if (
    (hash === null && meta.length === 8) ||
    (hash !== null && (typeof hash !== "string" || !HEX64.test(hash)))
  ) {
    throw new Malformed();
  }
  if (rawNames !== undefined && !Array.isArray(rawNames)) throw new Malformed();
  const parentNamesHash: string | undefined = hash ?? undefined;
  const names: string[] | undefined = rawNames?.map((name: unknown) => decoder.text(name));
  if (typeof mtimeMs !== "number" || typeof ctimeMs !== "number") throw new Malformed();
  if (hasTail !== 0 && hasTail !== 1) throw new Malformed();
  checkValue(state, decoder);
  const held: Held = { state, tallyStart: fourth + 1, tallyEnd: sumAt };
  const hasSessions = checkTally(tallyOf(bytes, held), decoder).sessions.flat.length > 0;
  let decoded: { value: unknown } | undefined;
  let decodedTally: Tally | undefined;
  const { strings } = decoder;
  const file: CachedFile = {
    size: decoder.count(size),
    mtimeMs,
    ctimeMs,
    hasTail: hasTail === 1,
    hasSessions,
    position: {
      offset: decoder.count(offset),
      guardLength: decoder.count(guardLength),
      guardHash: decoder.count(guardHash),
      ...(parentNamesHash === undefined ? {} : { parentNamesHash }),
      ...(names === undefined ? {} : { names }),
      get state() {
        decoded ??= { value: decodeValue(state, strings) };
        return decoded.value;
      },
    },
    get tally() {
      decodedTally ??= decodeTally(checkTally(tallyOf(bytes, held), decoder), strings);
      return decodedTally;
    },
  };
  return { file, held };
};

/** The raw tally an entry's line holds, which `get` already checked. */
const tallyOf = (bytes: Buffer, { tallyStart, tallyEnd }: Held): unknown =>
  JSON.parse(bytes.toString("utf8", tallyStart, tallyEnd));

const parseParent = (raw: unknown): ParentContext | undefined => {
  if (!Array.isArray(raw) || raw.length !== 3) return undefined;
  const [stamp, hash, names]: unknown[] = raw;
  if (
    typeof stamp === "string" &&
    typeof hash === "string" &&
    HEX64.test(hash) &&
    Array.isArray(names) &&
    names.every((name): name is string => typeof name === "string")
  )
    return { stamp, hash, names: new Set(names) };
  return undefined;
};

// A sidecar encodes as [stamp] or [stamp, threadId, agent, parent].
const parseSidecar = (raw: unknown): SidecarEntry | undefined => {
  if (!Array.isArray(raw) || (raw.length !== 1 && raw.length !== 4)) return undefined;
  const [stamp, threadId, agent, parent]: unknown[] = raw;
  if (typeof stamp !== "string") return undefined;
  if (raw.length === 1) return { stamp };
  if ([threadId, agent, parent].every((id) => typeof id === "string"))
    return {
      stamp,
      fact: {
        type: "usage-agent",
        threadId: threadId as string,
        agent: agent as string,
        parent: parent as string,
      },
    };
  return undefined;
};

/** What a cache file holds, read as far as its lines hold up. */
interface Stored {
  /** The file's bytes, which entries' tallies are read from for as long as the cache is open. */
  bytes: Buffer;
  /** The file's inode and size when read, to tell whether another process changed it since. */
  ino: number | undefined;
  size: number | undefined;
  salt: string | undefined;
  generation: string;
  readonly strings: string[];
  readonly ranges: Record<Kind, Map<string, Range>>;
  readonly parents: Map<string, ParentContext>;
  readonly sidecars: Map<string, SidecarEntry>;
  /** Bytes of the header, the `S` lines and the lines that are not superseded or deleted. */
  live: number;
  /** Whether reading stopped before the end, or the file is not this tool's: save rewrites it. */
  mustCompact: boolean;
}

const readStored = async (file: string, tool: string, fingerprint: string): Promise<Stored> => {
  const stored: Stored = {
    bytes: Buffer.alloc(0),
    ino: undefined,
    size: undefined,
    salt: undefined,
    generation: "",
    strings: [],
    ranges: { F: new Map(), P: new Map(), C: new Map() },
    parents: new Map(),
    sidecars: new Map(),
    live: 0,
    mustCompact: true,
  };
  let bytes: Buffer;
  try {
    const handle = await open(file, "r");
    try {
      const { ino, size } = await handle.stat();
      Object.assign(stored, { ino, size });
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch {
    return stored;
  }
  const headerEnd = bytes.indexOf(10);
  const fields = headerEnd < 0 ? [] : bytes.toString("utf8", 0, headerEnd).split("\t");
  const [magic, layout, json, sum] = fields;
  if (
    fields.length !== 4 ||
    magic !== MAGIC ||
    layout !== String(CACHE_LAYOUT) ||
    sum !== sha256(bytes.subarray(0, headerEnd - SUM_BYTES))
  ) {
    return stored;
  }
  const header = parseJson(json!);
  if (
    !isRecord(header) ||
    header.tool !== tool ||
    header.format !== fingerprint ||
    typeof header.salt !== "string" ||
    typeof header.generation !== "string" ||
    !HEX32.test(header.generation)
  ) {
    return stored;
  }
  const { generation, salt } = header;
  Object.assign(stored, { bytes, salt, generation, mustCompact: false });
  stored.live = headerEnd + 1;
  let at = headerEnd + 1;
  walk: while (at < bytes.length) {
    const end = bytes.indexOf(10, at);
    const sumAt = end < 0 ? -1 : bytes.lastIndexOf(9, end - 1);
    if (
      sumAt < at + 2 ||
      end - sumAt !== SUM_BYTES ||
      bytes[at + 1] !== 9 ||
      createHash("sha256")
        .update(`${generation}\t`)
        .update(bytes.subarray(at, sumAt))
        .digest("hex") !== bytes.toString("latin1", sumAt + 1, end)
    ) {
      break;
    }
    const kind = String.fromCharCode(bytes[at]!);
    const range: Range = [at, end];
    if (kind === "F") {
      // Nothing but the key is read: `get` parses the rest.
      const keyEnd = bytes.indexOf(9, at + 2);
      if (keyEnd < 0 || keyEnd > sumAt) break;
      stored.ranges.F.set(bytes.toString("utf8", at + 2, keyEnd), range);
      at = end + 1;
      continue;
    }
    const text = bytes.toString("utf8", at + 2, sumAt);
    const split = text.indexOf("\t");
    const first = text.slice(0, split);
    const rest = text.slice(split + 1);
    switch (kind) {
      case "S": {
        const items = first === String(stored.strings.length) ? parseJson(rest) : undefined;
        if (!Array.isArray(items) || !items.every((item) => typeof item === "string")) break walk;
        for (const item of items) stored.strings.push(item);
        stored.live += end - range[0] + 1;
        break;
      }
      case "P": {
        const value = parseParent(parseJson(rest));
        if (value === undefined) break;
        stored.ranges.P.set(first, range);
        stored.parents.set(first, value);
        break;
      }
      case "C": {
        const value = parseSidecar(parseJson(rest));
        if (value === undefined) break;
        stored.ranges.C.set(first, range);
        stored.sidecars.set(first, value);
        break;
      }
      case "D": {
        if (first !== "F" && first !== "P" && first !== "C") break walk;
        stored.ranges[first].delete(rest);
        if (first === "P") stored.parents.delete(rest);
        if (first === "C") stored.sidecars.delete(rest);
        break;
      }
      default:
        break walk;
    }
    at = end + 1;
  }
  // Reading stopped before the end of the file.
  stored.mustCompact = at < bytes.length;
  for (const ranges of Object.values(stored.ranges))
    for (const [from, to] of ranges.values()) stored.live += to - from + 1;
  return stored;
};

/**
 * Opens one harness's cache in `dir`. A missing or stale cache (another tool version or
 * transcript format), and one whose contents are not what loadsheet wrote, opens empty, so the
 * run starts cold; a malformed entry opens as a miss.
 */
export const openCache = async (
  dir: string,
  harness: string,
  tool: string,
  format: TranscriptFormat<unknown>,
): Promise<HarnessCache> => {
  const name = harness.replace(/[^\w.-]/gu, "_");
  const file = join(dir, `${name}.cache`);
  const fingerprint = formatFingerprint(format);
  const stored = await readStored(file, tool, fingerprint);
  const { bytes, ranges, parents, sidecars } = stored;
  const decoder = new Decoder(stored.strings);
  // A fresh salt per cold cache, so keys cannot be matched against a guessed path's hash.
  const keySalt = stored.salt ?? randomBytes(16).toString("hex");

  /** Entries decoded by `get`, null when malformed. */
  const opened = new Map<string, CachedFile | null>();
  /** What the cache file holds for each CachedFile `get` returned, to sum and save it as it is. */
  const held = new WeakMap<CachedFile, Held>();
  /** The document's table, which the files read in this run are encoded into as they arrive. */
  const table = StringTable.from(stored.strings);
  /** The tally `keep` encoded into `table` for each CachedFile it returned. */
  const kept = new WeakMap<CachedFile, unknown[]>();

  /** The cache file as this run last read or wrote it. */
  let disk = {
    ino: stored.ino,
    size: stored.size ?? 0,
    generation: stored.generation,
    mustCompact: stored.mustCompact,
    /** The table its lines are encoded with, and how many of its strings the file holds. */
    table,
    strings: stored.strings.length,
    /** Bytes of lines superseded or deleted. */
    dead: bytes.length - stored.live,
  };
  /** The entries, parents and sidecars this run has written. */
  const written = new Set<object>();
  let checkpoints = true;

  /** An entry's state and tally encoded into `target`. */
  const encodeEntry = (entry: CachedFile, target: StringTable) => {
    const from = held.get(entry);
    if (from) {
      return {
        state: retable(from.state, decoder.strings, target),
        tally: retableTally(checkTally(tallyOf(bytes, from), decoder), decoder.strings, target),
      };
    }
    const raw = kept.get(entry);
    return {
      state: encodeValue(entry.position.state, target),
      tally: raw
        ? target === table
          ? raw
          : retableTally(openTally(raw, table.strings), table.strings, target)
        : encodeTally(entry.tally, target),
    };
  };

  const fileBody = (key: string, entry: CachedFile, target: StringTable) => {
    const { state, tally } = encodeEntry(entry, target);
    return `F\t${key}\t${JSON.stringify(encodeMeta(entry, target))}\t${JSON.stringify(state)}\t${JSON.stringify(tally)}`;
  };
  const parentBody = (key: string, { stamp, hash, names }: ParentContext) =>
    `P\t${key}\t${JSON.stringify([stamp, hash, [...names]])}`;
  const sidecarBody = (key: string, { stamp, fact }: SidecarEntry) =>
    `C\t${key}\t${JSON.stringify(fact ? [stamp, fact.threadId, fact.agent, fact.parent] : [stamp])}`;

  /** Whether the live line at `range` has this text, its sum aside. */
  const sameBody = ([start, end]: Range, body: string) => {
    const text = Buffer.from(body);
    return (
      end - SUM_BYTES - start === text.length && bytes.subarray(start, end - SUM_BYTES).equals(text)
    );
  };

  const header = (generation: string) => {
    const text = `${MAGIC}\t${CACHE_LAYOUT}\t${JSON.stringify({ tool, format: fingerprint, salt: keySalt, generation })}`;
    return `${text}\t${sha256(text)}\n`;
  };

  const get = (key: string): CachedFile | undefined => {
    let entry = opened.get(key);
    const range = ranges.F.get(key);
    if (entry === undefined && range) {
      try {
        const decoded = decodeFile(bytes, range, decoder);
        held.set(decoded.file, decoded.held);
        entry = decoded.file;
      } catch {
        // Malformed: read the transcript again, as if it were not cached.
        entry = null;
      }
      opened.set(key, entry);
    }
    return entry ?? undefined;
  };

  /**
   * Writes the cache anew, with what `next` and the parents and sidecars hold, and, unless they
   * are `whole`, the entries of the file they leave out. Returns whether it did.
   */
  const compact = async (
    next: ReadonlyMap<string, CachedFile>,
    nextParents: ReadonlyMap<string, ParentContext>,
    nextSidecars: ReadonlyMap<string, SidecarEntry>,
    whole: boolean,
  ): Promise<boolean> => {
    const generation = randomBytes(16).toString("hex");
    const target = new StringTable();
    const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // A directory that was already there keeps its mode, so the names in it could be listed.
      await chmod(dir, 0o700);
      const handle = await open(temporary, "w", 0o600);
      const added: object[] = [];
      let ino: number;
      let bytesWritten: number;
      try {
        let pending = header(generation);
        let chunk: string[] = [];
        let size = 0;
        let strings = 0;
        const flush = async () => {
          const fresh = target.strings.slice(strings);
          if (fresh.length > 0)
            pending += lineOf(generation, `S\t${strings}\t${JSON.stringify(fresh)}`);
          strings = target.strings.length;
          await handle.writeFile(Buffer.from(pending + chunk.join("")));
          pending = "";
          chunk = [];
          size = 0;
        };
        const add = async (body: string, entry: object) => {
          added.push(entry);
          const line = lineOf(generation, body);
          chunk.push(line);
          size += line.length;
          if (size >= CHUNK_BYTES) await flush();
        };
        for (const [key, entry] of next) await add(fileBody(key, entry, target), entry);
        for (const [key, context] of nextParents) await add(parentBody(key, context), context);
        for (const [key, entry] of nextSidecars) await add(sidecarBody(key, entry), entry);
        if (!whole) {
          for (const key of ranges.F.keys()) {
            const entry = next.has(key) ? undefined : get(key);
            if (entry) await add(fileBody(key, entry, target), entry);
          }
          for (const [key, context] of parents) {
            if (!nextParents.has(key)) await add(parentBody(key, context), context);
          }
          for (const [key, entry] of sidecars) {
            if (!nextSidecars.has(key)) await add(sidecarBody(key, entry), entry);
          }
        }
        await flush();
        ({ ino, size: bytesWritten } = await handle.stat());
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
      disk = {
        ino,
        size: bytesWritten,
        generation,
        mustCompact: false,
        table: target,
        strings: target.strings.length,
        dead: 0,
      };
      for (const entry of added) written.add(entry);
      return true;
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
      return false;
    }
  };

  /**
   * Appends to the file what it lacks, or compacts it. Returns whether the file now holds `next`.
   * A write that is not `final` leaves alone a file another process changed: two runs that both
   * checkpoint would else each rewrite the whole file every time. Two that write the first file at
   * once can still replace each other's, which costs an interrupted run reads and nothing else.
   */
  const write = async (
    next: ReadonlyMap<string, CachedFile>,
    nextParents: ReadonlyMap<string, ParentContext>,
    nextSidecars: ReadonlyMap<string, SidecarEntry>,
    whole: boolean,
    final: boolean,
  ): Promise<boolean> => {
    try {
      if (!disk.mustCompact) {
        const bodies: string[] = [];
        const added: object[] = [];
        let { dead } = disk;
        let deleted = 0;
        const put = (kind: Kind, key: string, entry: object, body: string) => {
          added.push(entry);
          const range = ranges[kind].get(key);
          // Once compacted, the file's indices are no longer those of the lines first read.
          if (range && disk.table === table && sameBody(range, body)) return;
          if (range) dead += range[1] - range[0] + 1;
          bodies.push(body);
        };
        const drop = (kind: Kind, key: string) => {
          const [start, end] = ranges[kind].get(key)!;
          dead += end - start + 1;
          const body = `D\t${kind}\t${key}`;
          deleted += body.length + SUM_BYTES + 1;
          bodies.push(body);
        };
        for (const [key, entry] of next) {
          if (opened.get(key) !== entry && !written.has(entry))
            put("F", key, entry, fileBody(key, entry, disk.table));
        }
        for (const [key, context] of nextParents) {
          if (parents.get(key) !== context && !written.has(context))
            put("P", key, context, parentBody(key, context));
        }
        for (const [key, entry] of nextSidecars) {
          if (sidecars.get(key) !== entry && !written.has(entry))
            put("C", key, entry, sidecarBody(key, entry));
        }
        if (whole) {
          for (const key of ranges.F.keys()) if (!next.has(key)) drop("F", key);
          for (const key of ranges.P.keys()) if (!nextParents.has(key)) drop("P", key);
          for (const key of ranges.C.keys()) if (!nextSidecars.has(key)) drop("C", key);
        }
        const strings = disk.table.strings.length;
        if (strings > disk.strings) {
          const fresh = disk.table.strings.slice(disk.strings);
          bodies.unshift(`S\t${disk.strings}\t${JSON.stringify(fresh)}`);
        }
        if (bodies.length === 0) return true;
        const batch = Buffer.from(bodies.map((body) => lineOf(disk.generation, body)).join(""));
        if ((dead + deleted) * 2 <= disk.size + batch.length) {
          const handle = await open(file, "a", 0o600);
          try {
            const { ino, size } = await handle.stat();
            if (ino === disk.ino && size === disk.size) {
              // One write on an O_APPEND descriptor, so another process's lines stay whole. A
              // short write leaves a torn last line, which the next open compacts.
              await handle.write(batch);
              disk = { ...disk, size: size + batch.length, strings, dead };
              for (const entry of added) written.add(entry);
              return true;
            }
          } finally {
            await handle.close();
          }
        }
      }
      if (!final) {
        const now = await stat(file).catch(() => undefined);
        if (now?.ino !== disk.ino || (now?.size ?? 0) !== disk.size) return false;
      }
      return await compact(next, nextParents, nextSidecars, whole);
    } catch {
      // The cache only saves time: a run that cannot write it still returns its Scan.
      return false;
    }
  };

  return {
    key: (path) => sha256(`${keySalt}\u0000${path}`),
    getParent: (key) => parents.get(key),
    getSidecar: (key) => sidecars.get(key),
    keep(file, tally, strings) {
      const raw = retableTally(tally, strings, table);
      let decoded: Tally | undefined;
      const entry: CachedFile = {
        ...file,
        hasSessions: tally.sessions.flat.length > 0,
        get tally() {
          decoded ??= decodeTally(openTally(raw, table.strings), table.strings);
          return decoded;
        },
      };
      kept.set(entry, raw);
      return entry;
    },
    get,
    add(sum, entry) {
      const cached = held.get(entry);
      // `get` checked these bytes, so the sum builds the tally without checking them again.
      if (cached) {
        const raw = tallyOf(bytes, cached) as unknown[];
        addTally(sum, openTally(raw, decoder.strings), decoder.strings);
      } else sum.tally(entry.tally);
    },
    async save(next, nextParents = new Map(), nextSidecars = new Map(), whole = true) {
      await write(next, nextParents, nextSidecars, whole, true);
    },
    async checkpoint(next, nextParents, nextSidecars) {
      checkpoints &&= await write(next, nextParents, nextSidecars, false, false);
    },
  };
};
