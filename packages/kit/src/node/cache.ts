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
import { hash, randomBytes } from "node:crypto";
import { open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import type { Tally, UsageAgentFact } from "../index.ts";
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
import { LATER, sessions } from "./cache-tally-sections.ts";
import type { ParentContext, ReadPosition } from "./reader.ts";
import { ensureDir700 } from "./rollup.ts";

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

/** Paths belonging to a hit rollup tier whose cache entries stay untouched during a whole save. */
export interface PreserveEntries {
  /** A verified whole save containing every preserved file, including its cache stamp. */
  readonly stamp?: string;
  readonly files?: readonly string[];
  readonly parents?: readonly string[];
  readonly sidecars?: readonly string[];
}

/** One harness's cache: its files by key, valid for the code its `key` stands for. */
export interface HarnessCache {
  /** Stamp of the cache this instance last read or wrote successfully. */
  readonly stamp: string | undefined;
  /** Hashes a transcript's absolute path into its key. */
  key(path: string): string;
  /** A lookup for folding checks the payload on use. A resume checks it before handing it to a worker. */
  get(key: string, mode?: "lazy"): CachedFile | undefined;
  getParent(key: string): ParentContext | undefined;
  getSidecar(key: string): SidecarEntry | undefined;
  /**
   * The entry for a file just read, whose counters are encoded as a worker sends them (`openTally`):
   * With encodedState, ownership of both encoded values transfers to the cache.
   * `save` writes them as they are, and no Tally is built unless its `tally` is read.
   */
  keep(
    file: Omit<CachedFile, "tally" | "hasSessions">,
    tally: EncodedTally,
    strings: readonly string[],
    encodedState?: unknown,
  ): CachedFile;
  /** Adds a cached file to a sum without building its Tally when still encoded. */
  add(sum: Accumulator, entry: CachedFile, old?: boolean): void;
  /**
   * Saves `files`, appending the entries that changed and writing nothing when none did. When
   * they are `whole`, every transcript on disk, the entries they leave out (except `preserve`)
   * are forgotten; when the run looked at only some, those stay as they are.
   */
  save(
    files: ReadonlyMap<string, CachedFile>,
    parents?: ReadonlyMap<string, ParentContext>,
    sidecars?: ReadonlyMap<string, SidecarEntry>,
    whole?: boolean,
    preserve?: PreserveEntries,
  ): Promise<boolean>;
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

/** Checkpoints visit only newly kept entries. Compaction and the final save still
 * see the complete map, including entries written by earlier checkpoints. */
export class KeptEntries<T> extends Map<string, T> {
  #pendingKeys = new Set<string>();

  override set(key: string, value: T): this {
    this.#pendingKeys.add(key);
    return super.set(key, value);
  }

  override clear(): void {
    this.#pendingKeys.clear();
    super.clear();
  }

  takeKeys(): Set<string> {
    const keys = this.#pendingKeys;
    this.#pendingKeys = new Set();
    return keys;
  }
}

const changedKeys = <T>(next: ReadonlyMap<string, T>, final: boolean): Iterable<string> =>
  !final && next instanceof KeptEntries ? next.takeKeys() : next.keys();

/** Where the cache lives by default: `$XDG_CACHE_HOME/loadsheet`, else `~/.cache/loadsheet`. */
export { defaultCacheDir } from "./files.ts";

const sha256 = (text: string | Uint8Array) => hash("sha256", text, "hex");

// A cache file is lines of tab-separated fields, the last one a checksum: the header's
// (`loadsheet-cache`, {code, salt, generation, stale}) hashes its own text with SHA-256, every other
// line (`S` strings from an index, `F` file entry, `P` parent, `C` sidecar, `D` delete of a kind
// and key) uses CRC32 seeded with the generation. A file cut short, changed by anything else, or appended to
// by a process that compacted it meanwhile therefore stops reading at the first line that fails.
const MAGIC = "loadsheet-cache";
/** A line's tab and sum. */
const SUM_BYTES = 9;
const HEADER_SUM_BYTES = 65;
const CHUNK_BYTES = 1 << 20;
const CHUNK_LINES = 500;
const HEX32 = /^[\da-f]{32}$/u;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const checksum = (seed: number, body: string | Buffer) =>
  crc32(body, seed).toString(16).padStart(8, "0");

/** Parses 8 lowercase hex bytes into an unsigned 32-bit integer, or -1 if any byte is invalid. */
const parseHex8 = (bytes: Buffer, offset: number): number => {
  let value = 0;
  for (let i = 0; i < 8; i += 1) {
    const code = bytes[offset + i]!;
    let digit: number;
    if (code >= 0x30 && code <= 0x39) digit = code - 0x30;
    else if (code >= 0x61 && code <= 0x66) digit = code - 0x57;
    else return -1;
    value = (value << 4) | digit;
  }
  return value >>> 0;
};

const lineOf = (seed: number, body: string) => `${body}\t${checksum(seed, body)}\n`;

type Kind = "F" | "P" | "C";
/** Where a line's text starts and ends in the file, its newline excluded. */
type Range = readonly [start: number, end: number];

// The adapter's state is any JSON value, opaque to kit. Encoded, each JSON type stands for
// another so no tags are needed: a string is its table index, a number its decimal string, an
// object a flat [key, value, ...] array with keys as indices, and an array `{ a: items }`. true,
// false and null stay as they are.

const isJsonMember = (value: unknown) =>
  value !== undefined && typeof value !== "function" && typeof value !== "symbol";

export const encodeValue = (value: unknown, table: StringTable): unknown => {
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
export const decodeValue = (raw: unknown, strings: readonly string[]): unknown => {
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
const retable = (
  raw: unknown,
  from: readonly string[],
  to: StringTable,
  remap?: Int32Array,
): unknown => {
  // checkValue accepted every string as an index into `from`.
  if (typeof raw === "number") {
    if (remap) {
      let mapped = remap[raw]!;
      if (mapped === -1) {
        mapped = to.ref(from[raw]!);
        remap[raw] = mapped;
      }
      return mapped;
    }
    return to.ref(from[raw]!);
  }
  if (Array.isArray(raw)) return raw.map((item) => retable(item, from, to, remap));
  if (isRecord(raw) && Array.isArray(raw.a))
    return { a: raw.a.map((item: unknown) => retable(item, from, to, remap)) };
  return raw;
};

const moveRefs =
  (from: readonly string[], target: StringTable, remap: Int32Array) =>
  (index: number): number => {
    let mapped = remap[index]!;
    if (mapped === -1) {
      mapped = target.ref(from[index]!);
      remap[index] = mapped;
    }
    return mapped;
  };

/** Moves a freshly parsed encoded value's string refs in-place without allocating copies. */
const retableInPlace = (raw: unknown, moveRef: (index: number) => number): unknown => {
  if (typeof raw === "number") return moveRef(raw);
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 1) {
      const item = raw[i];
      if (typeof item === "number") raw[i] = moveRef(item);
      else if (item !== null && typeof item === "object") retableInPlace(item, moveRef);
    }
    return raw;
  }
  if (isRecord(raw) && Array.isArray(raw.a)) {
    const items = raw.a;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (typeof item === "number") items[i] = moveRef(item);
      else if (item !== null && typeof item === "object") retableInPlace(item, moveRef);
    }
  }
  return raw;
};

const CELL_GROUP_STRIDE = 4;
const CELL_ITEM_STRIDE = 6;

const retablePartInPlace = (
  stride: number,
  refCount: number,
  flat: number[],
  moveRef: (index: number) => number,
): void => {
  for (let base = 0; base < flat.length; base += stride) {
    for (let i = 0; i < refCount; i += 1) flat[base + i] = moveRef(flat[base + i]!);
  }
};

/** Moves a freshly parsed, validated EncodedTally's string refs in-place without copying arrays. */
const retableTallyInPlace = (
  raw: EncodedTally,
  moveRef: (index: number) => number,
): EncodedTally => {
  retablePartInPlace(sessions.fields.length, sessions.refCount, raw[0] as number[], moveRef);
  const cells = raw[1] as (number | number[])[];
  for (let i = 0; i < cells.length; i += CELL_GROUP_STRIDE) {
    cells[i] = moveRef(cells[i] as number);
    cells[i + 1] = moveRef(cells[i + 1] as number);
    cells[i + 2] = moveRef(cells[i + 2] as number);
    const items = cells[i + 3] as number[];
    for (let base = 0; base < items.length; base += CELL_ITEM_STRIDE) {
      items[base] = moveRef(items[base]!);
    }
  }
  for (let i = 0; i < LATER.length; i += 1) {
    const section = LATER[i]!;
    retablePartInPlace(section.fields.length, section.refCount, raw[i + 2] as number[], moveRef);
  }
  return raw;
};

/**
 * Validates and remaps a raw on-disk `F` line directly into `target` in-place, without allocating
 * a `CachedFile`/`Held` wrapper or cloning state/tally arrays. Matches `decodeFile` + `fileBody`.
 */
const retableRawFileLine = (
  key: string,
  bytes: Buffer,
  [start, end]: Range,
  decoder: Decoder,
  target: StringTable,
  remap: Int32Array,
): string => {
  const sumAt = end - SUM_BYTES;
  const second = bytes.indexOf(9, start + 2);
  const third = bytes.indexOf(9, second + 1);
  const fourth = bytes.indexOf(9, third + 1);
  if (second < 0 || third < 0 || fourth < 0 || fourth >= sumAt) throw new Malformed();
  if (bytes.indexOf(9, fourth + 1) !== sumAt) throw new Malformed();
  const meta = parseJson(bytes.toString("utf8", second + 1, third));
  if (!Array.isArray(meta) || meta.length < 7 || meta.length > 9) throw new Malformed();
  const [
    size,
    mtimeMs,
    ctimeMs,
    flags,
    offset,
    guardLength,
    guardHash,
    rawAnswers = null,
    rawNames,
  ] = meta;
  if (
    (rawAnswers === null && meta.length === 8) ||
    (rawAnswers !== null && !Array.isArray(rawAnswers))
  ) {
    throw new Malformed();
  }
  if (rawNames !== undefined && !Array.isArray(rawNames)) throw new Malformed();
  if (rawAnswers !== null) {
    for (let i = 0; i < rawAnswers.length; i += 1) decoder.text(rawAnswers[i]);
  }
  if (rawNames !== undefined) {
    for (let i = 0; i < rawNames.length; i += 1) decoder.text(rawNames[i]);
  }
  if (typeof mtimeMs !== "number" || typeof ctimeMs !== "number") throw new Malformed();
  if (decoder.count(flags) > 3) throw new Malformed();
  decoder.count(size);
  decoder.count(offset);
  decoder.count(guardLength);
  decoder.count(guardHash);

  const state = parseJson(bytes.toString("utf8", third + 1, fourth));
  try {
    checkValue(state, decoder);
  } catch {
    throw new Malformed();
  }
  const hasSessions = (flags & 2) !== 0;
  const tally = checkTally(parseJson(bytes.toString("utf8", fourth + 1, sumAt)), decoder);
  if (hasSessions !== tally[0].length > 0) throw new Malformed();

  const moveRef = moveRefs(decoder.strings, target, remap);
  // Remap in the same order as `fileBody` (state, tally, meta) so the rebuilt string table matches.
  const nextState = retableInPlace(state, moveRef);
  retableTallyInPlace(tally, moveRef);
  if (rawAnswers !== null) {
    for (let i = 0; i < rawAnswers.length; i += 1) rawAnswers[i] = moveRef(rawAnswers[i] as number);
  }
  if (rawNames !== undefined) {
    for (let i = 0; i < rawNames.length; i += 1) rawNames[i] = moveRef(rawNames[i] as number);
  }
  return `F\t${key}\t${JSON.stringify(meta)}\t${JSON.stringify(nextState)}\t${JSON.stringify(tally)}`;
};

// A CachedFile's line is `F`, its key, then JSON: [size, mtimeMs, ctimeMs, flags (tail: 1, sessions: 2),
// offset, guardLength, guardHash, parent answers?], the state and the tally. A parent's meta has its
// answers or null and then its names.

const encodeMeta = (file: CachedFile, table: StringTable): string => {
  const { size, mtimeMs, ctimeMs, position } = file;
  const { parentAnswers, names, offset, guardLength, guardHash } = position;
  const flags = Number(file.hasTail) | (Number(file.hasSessions) << 1);
  if (parentAnswers === undefined && names === undefined)
    return `[${size},${mtimeMs},${ctimeMs},${flags},${offset},${guardLength},${guardHash}]`;
  const refs = (texts: readonly string[]) => texts.map((text) => table.ref(text));
  return JSON.stringify([
    size,
    mtimeMs,
    ctimeMs,
    flags,
    offset,
    guardLength,
    guardHash,
    parentAnswers ? refs(parentAnswers) : null,
    ...(names === undefined ? [] : [refs(names)]),
  ]);
};

/** What the cache file holds for an entry `get` returned: its state, and where its tally is. */
interface Held {
  readonly hasSessions: boolean;
  readonly stateStart: number;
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
  if (!Array.isArray(meta) || meta.length < 7 || meta.length > 9) throw new Malformed();
  const [
    size,
    mtimeMs,
    ctimeMs,
    flags,
    offset,
    guardLength,
    guardHash,
    rawAnswers = null,
    rawNames,
  ] = meta;
  if (
    (rawAnswers === null && meta.length === 8) ||
    (rawAnswers !== null && !Array.isArray(rawAnswers))
  ) {
    throw new Malformed();
  }
  if (rawNames !== undefined && !Array.isArray(rawNames)) throw new Malformed();
  const parentAnswers: string[] | undefined = rawAnswers?.map((answer: unknown) =>
    decoder.text(answer),
  );
  const names: string[] | undefined = rawNames?.map((name: unknown) => decoder.text(name));
  if (typeof mtimeMs !== "number" || typeof ctimeMs !== "number") throw new Malformed();
  if (decoder.count(flags) > 3) throw new Malformed();
  const held: Held = {
    hasSessions: (flags & 2) !== 0,
    stateStart: third + 1,
    tallyStart: fourth + 1,
    tallyEnd: sumAt,
  };
  let decoded: { value: unknown } | undefined;
  let decodedTally: Tally | undefined;
  const { strings } = decoder;
  const file: CachedFile = {
    size: decoder.count(size),
    mtimeMs,
    ctimeMs,
    hasTail: (flags & 1) !== 0,
    hasSessions: held.hasSessions,
    position: {
      offset: decoder.count(offset),
      guardLength: decoder.count(guardLength),
      guardHash: decoder.count(guardHash),
      ...(parentAnswers === undefined ? {} : { parentAnswers }),
      ...(names === undefined ? {} : { names }),
      get state() {
        decoded ??= { value: decodeValue(stateOf(bytes, held, decoder), strings) };
        return decoded.value;
      },
    },
    get tally() {
      decodedTally ??= decodeTally(tallyOf(bytes, held, decoder), strings);
      return decodedTally;
    },
  };
  return { file, held };
};

const stateOf = (bytes: Buffer, { stateStart, tallyStart }: Held, decoder: Decoder) => {
  const state = parseJson(bytes.toString("utf8", stateStart, tallyStart - 1));
  try {
    checkValue(state, decoder);
  } catch {
    // Includes a stack overflow from a state nested too deeply.
    throw new Malformed();
  }
  return state;
};

const tallyOf = (bytes: Buffer, { tallyStart, tallyEnd, hasSessions }: Held, decoder: Decoder) => {
  const tally = checkTally(parseJson(bytes.toString("utf8", tallyStart, tallyEnd)), decoder);
  if (hasSessions !== tally[0].length > 0) throw new Malformed();
  return tally;
};

const parseParent = (raw: unknown): ParentContext | undefined => {
  if (!Array.isArray(raw) || raw.length !== 2) return undefined;
  const [stamp, names]: unknown[] = raw;
  if (
    typeof stamp === "string" &&
    Array.isArray(names) &&
    names.every((name): name is string => typeof name === "string")
  )
    return { stamp, names: new Set(names) };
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

const decodeParentLine = (bytes: Buffer, [start, end]: Range): ParentContext | undefined => {
  const sumAt = end - SUM_BYTES;
  const second = bytes.indexOf(9, start + 2);
  if (second < 0 || second >= sumAt) return undefined;
  return parseParent(parseJson(bytes.toString("utf8", second + 1, sumAt)));
};

const decodeSidecarLine = (bytes: Buffer, [start, end]: Range): SidecarEntry | undefined => {
  const sumAt = end - SUM_BYTES;
  const second = bytes.indexOf(9, start + 2);
  if (second < 0 || second >= sumAt) return undefined;
  return parseSidecar(parseJson(bytes.toString("utf8", second + 1, sumAt)));
};

/** Keep just one number per file in the index. Only lookups materialize a range. */
class FileRanges {
  readonly index = new Map<string, number>();
  #bounds = new Int32Array(512);
  #next = 0;

  set(key: string, start: number, end: number): number {
    let at = this.index.get(key);
    let replaced = 0;
    if (at === undefined) {
      at = this.#next;
      this.#next += 2;
      if (at === this.#bounds.length) {
        const grown = new Int32Array(at * 2);
        grown.set(this.#bounds);
        this.#bounds = grown;
      }
      this.index.set(key, at);
    } else replaced = (this.#bounds[at + 1]! >>> 0) - (this.#bounds[at]! >>> 0) + 1;
    this.#bounds[at] = start;
    this.#bounds[at + 1] = end;
    return replaced;
  }

  get(key: string): Range | undefined {
    const at = this.index.get(key);
    return at === undefined ? undefined : [this.#bounds[at]! >>> 0, this.#bounds[at + 1]! >>> 0];
  }

  delete(key: string) {
    this.index.delete(key);
  }
}

/** What a cache file holds, read as far as its lines hold up. */
interface Stored {
  /** The file's bytes, which entries' tallies are read from for as long as the cache is open. */
  bytes: Buffer;
  /** The file's inode and size when read, to tell whether another process changed it since. */
  ino: number | undefined;
  size: number | undefined;
  salt: string | undefined;
  seed: number;
  mtimeMs?: number;
  strings: string[];
  readonly ranges: { F: FileRanges; P: Map<string, Range>; C: Map<string, Range> };
  /** Bytes of the header, the `S` lines and the lines that are not superseded or deleted. */
  live: number;
  /** Bytes of file entries since the string table was built, including replaced ones. */
  fileBytes: number;
  /** Whether reading stopped before the end, or the file is not this tool's: save rewrites it. */
  mustCompact: boolean;
}

const readStored = async (file: string, code: string): Promise<Stored> => {
  const stored: Stored = {
    bytes: Buffer.alloc(0),
    ino: undefined,
    size: undefined,
    salt: undefined,
    seed: 0,
    strings: [],
    ranges: { F: new FileRanges(), P: new Map(), C: new Map() },
    live: 0,
    fileBytes: 0,
    mustCompact: true,
  };
  let bytes: Buffer;
  try {
    const handle = await open(file, "r");
    try {
      const { ino, size, mtimeMs } = await handle.stat();
      Object.assign(stored, { ino, size, mtimeMs });
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch {
    return stored;
  }
  const headerEnd = bytes.indexOf(10);
  const fields = headerEnd < 0 ? [] : bytes.toString("utf8", 0, headerEnd).split("\t");
  const [magic, json, sum] = fields;
  if (
    fields.length !== 3 ||
    magic !== MAGIC ||
    sum !== sha256(bytes.subarray(0, headerEnd - HEADER_SUM_BYTES))
  ) {
    return stored;
  }
  const header = parseJson(json!);
  if (
    !isRecord(header) ||
    header.code !== code ||
    typeof header.salt !== "string" ||
    typeof header.generation !== "string" ||
    !HEX32.test(header.generation) ||
    typeof header.stale !== "number" ||
    !Number.isSafeInteger(header.stale) ||
    header.stale < 0
  ) {
    return stored;
  }
  const { generation, salt } = header;
  const seed = crc32(generation);
  Object.assign(stored, { bytes, salt, seed, mustCompact: false });
  stored.live = headerEnd + 1;
  stored.fileBytes = header.stale;
  let at = headerEnd + 1;
  const replace = (kind: Kind, key: string) => {
    const prior = stored.ranges[kind].get(key);
    if (prior) stored.live -= prior[1] - prior[0] + 1;
  };
  walk: while (at < bytes.length) {
    const end = bytes.indexOf(10, at);
    const sumAt = end - SUM_BYTES;
    if (
      sumAt < at + 2 ||
      bytes[sumAt] !== 9 ||
      bytes[at + 1] !== 9 ||
      parseHex8(bytes, sumAt + 1) !== crc32(bytes.subarray(at, sumAt), seed) >>> 0
    ) {
      break;
    }
    const kind = bytes[at];
    if (kind === 70) {
      // F
      // Nothing but the key is read: `get` parses the rest.
      const keyEnd = bytes.indexOf(9, at + 2);
      if (keyEnd < 0 || keyEnd > sumAt) break;
      stored.fileBytes += end - at + 1;
      stored.live +=
        end - at + 1 - stored.ranges.F.set(bytes.toString("utf8", at + 2, keyEnd), at, end);
      at = end + 1;
      continue;
    }
    if (kind === 80 || kind === 67) {
      // P or C: store byte range only; decode lazily on getParent/getSidecar.
      const keyEnd = bytes.indexOf(9, at + 2);
      if (keyEnd < 0 || keyEnd >= sumAt) {
        at = end + 1;
        continue;
      }
      const tag: "P" | "C" = kind === 80 ? "P" : "C";
      const key = bytes.toString("utf8", at + 2, keyEnd);
      replace(tag, key);
      stored.ranges[tag].set(key, [at, end]);
      stored.live += end - at + 1;
      at = end + 1;
      continue;
    }
    const text = bytes.toString("utf8", at + 2, sumAt);
    const split = text.indexOf("\t");
    const first = text.slice(0, split);
    const rest = text.slice(split + 1);
    switch (kind) {
      case 83: {
        // S
        const items = first === String(stored.strings.length) ? parseJson(rest) : undefined;
        if (!Array.isArray(items) || !items.every((item) => typeof item === "string")) break walk;
        if (!stored.strings.length) stored.strings = items;
        else for (const item of items) stored.strings.push(item);
        stored.live += end - at + 1;
        break;
      }
      case 68: {
        // D
        if (first !== "F" && first !== "P" && first !== "C") break walk;
        replace(first, rest);
        stored.ranges[first].delete(rest);
        break;
      }
      default:
        break walk;
    }
    at = end + 1;
  }
  // Reading stopped before the end of the file.
  stored.mustCompact = at < bytes.length;
  return stored;
};

/**
 * Opens one harness's cache in `dir`. A missing or stale cache (written by other code than
 * `code` stands for, see `codeKey`), and one whose contents are not what loadsheet wrote, opens
 * empty, so the run starts cold; a malformed entry opens as a miss.
 */
export const openCache = async (
  dir: string,
  harness: string,
  code: string,
): Promise<HarnessCache> => {
  const name = harness.replace(/[^\w.-]/gu, "_");
  const file = join(dir, `${name}.cache`);
  const stored = await readStored(file, code);
  const { bytes, ranges } = stored;
  const decoder = new Decoder(stored.strings);
  // A fresh salt per cold cache, so keys cannot be matched against a guessed path's hash.
  const keySalt = stored.salt ?? randomBytes(16).toString("hex");

  /** Entries decoded by `get`, `getParent` and `getSidecar`, null when malformed. */
  const opened = new Map<string, CachedFile | null>();
  const parents = new Map<string, ParentContext | null>();
  const sidecars = new Map<string, SidecarEntry | null>();
  /** What the cache file holds for each CachedFile `get` returned, to sum and save it as it is. */
  const held = new WeakMap<CachedFile, Held>();
  /** The document's table, which the files read in this run are encoded into as they arrive. */
  const table = StringTable.from(stored.strings);
  let remapBuffer = new Int32Array(0);
  /** Pre-serialized `meta\tstate\ttally` lines in `table` for each CachedFile `keep` returned. */
  const kept = new WeakMap<
    CachedFile,
    { readonly rest: string; readonly stateStart: number; readonly tallyStart: number }
  >();

  /** The cache file as this run last read or wrote it. */
  let disk = {
    ino: stored.ino,
    mtimeMs: stored.mtimeMs,
    size: stored.size ?? 0,
    seed: stored.seed,
    mustCompact: stored.mustCompact,
    /** The table its lines are encoded with, and how many of its strings the file holds. */
    table,
    strings: stored.strings.length,
    /** Bytes of lines superseded or deleted. */
    dead: bytes.length - stored.live,
  };
  const stamp = () =>
    disk.ino === undefined ? undefined : `${disk.ino}:${disk.size}:${disk.mtimeMs}`;
  const originalStamp = stamp();

  /** The entries, parents and sidecars this run has written. */
  const written = new WeakSet<object>();
  let checkpoints = true;

  const keyOf = (path: string) => sha256(`${keySalt}\u0000${path}`);

  /** An entry's state and tally encoded into `target`. */
  const encodeEntry = (entry: CachedFile, target: StringTable, remap?: Int32Array) => {
    const from = held.get(entry);
    if (from) {
      const state = stateOf(bytes, from, decoder);
      const tally = tallyOf(bytes, from, decoder);
      return {
        state: retable(state, decoder.strings, target, remap),
        tally: retableTally(tally, decoder.strings, target, remap),
      };
    }
    const pre = kept.get(entry);
    if (pre) {
      const raw = openTally(JSON.parse(pre.rest.slice(pre.tallyStart)) as unknown[]);
      return {
        state: retable(
          JSON.parse(pre.rest.slice(pre.stateStart, pre.tallyStart - 1)),
          table.strings,
          target,
          remap,
        ),
        tally: target === table ? raw : retableTally(raw, table.strings, target, remap),
      };
    }
    return {
      state: encodeValue(entry.position.state, target),
      tally: encodeTally(entry.tally, target),
    };
  };

  const fileBody = (key: string, entry: CachedFile, target: StringTable, remap?: Int32Array) => {
    const pre = kept.get(entry);
    if (pre && target === table) return `F\t${key}\t${pre.rest}`;
    const { state, tally } = encodeEntry(entry, target, remap);
    return `F\t${key}\t${encodeMeta(entry, target)}\t${JSON.stringify(state)}\t${JSON.stringify(tally)}`;
  };
  const parentBody = (key: string, { stamp, names }: ParentContext) =>
    `P\t${key}\t${JSON.stringify([stamp, [...names]])}`;
  const sidecarBody = (key: string, { stamp, fact }: SidecarEntry) =>
    `C\t${key}\t${JSON.stringify(fact ? [stamp, fact.threadId, fact.agent, fact.parent] : [stamp])}`;

  /** Whether the live line at `range` has this text, its sum aside. */
  const sameBody = ([start, end]: Range, body: string) => {
    const text = Buffer.from(body);
    return (
      end - SUM_BYTES - start === text.length && bytes.subarray(start, end - SUM_BYTES).equals(text)
    );
  };

  const header = (generation: string, stale: number) => {
    const text = `${MAGIC}\t${JSON.stringify({ code, salt: keySalt, generation, stale })}`;
    return `${text}\t${sha256(text)}\n`;
  };

  const get = (key: string, mode?: "lazy"): CachedFile | undefined => {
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
    if (entry && !mode) {
      const raw = held.get(entry)!;
      try {
        stateOf(bytes, raw, decoder);
        tallyOf(bytes, raw, decoder);
      } catch {
        opened.set(key, null);
        return undefined;
      }
    }
    return entry ?? undefined;
  };

  const getParent = (key: string): ParentContext | undefined => {
    let entry = parents.get(key);
    if (entry === undefined) {
      const range = ranges.P.get(key);
      if (!range) return undefined;
      entry = decodeParentLine(bytes, range) ?? null;
      parents.set(key, entry);
    }
    return entry ?? undefined;
  };

  const getSidecar = (key: string): SidecarEntry | undefined => {
    let entry = sidecars.get(key);
    if (entry === undefined) {
      const range = ranges.C.get(key);
      if (!range) return undefined;
      entry = decodeSidecarLine(bytes, range) ?? null;
      sidecars.set(key, entry);
    }
    return entry ?? undefined;
  };

  interface PreservedKeys {
    readonly files: ReadonlySet<string> | undefined;
    readonly parents: ReadonlySet<string> | undefined;
    readonly sidecars: ReadonlySet<string> | undefined;
  }

  const hashKeys = (paths?: readonly string[]): Set<string> | undefined => {
    if (!paths?.length) return undefined;
    const result = new Set<string>();
    for (const path of paths) result.add(keyOf(path));
    return result;
  };

  const preserveKeys = (
    preserve: PreserveEntries | undefined,
    skipFiles = false,
    skipParents = false,
    skipSidecars = false,
  ): PreservedKeys => {
    if (!preserve) return { files: undefined, parents: undefined, sidecars: undefined };
    return {
      files: skipFiles ? undefined : hashKeys(preserve.files),
      parents: skipParents ? undefined : hashKeys(preserve.parents),
      sidecars: skipSidecars ? undefined : hashKeys(preserve.sidecars),
    };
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
    preserve?: PreserveEntries,
    preserved?: PreservedKeys,
  ): Promise<boolean> => {
    const generation = randomBytes(16).toString("hex");
    const seed = crc32(generation);
    const keepF = whole ? (preserved?.files ?? hashKeys(preserve?.files)) : undefined;
    const keepP = whole ? (preserved?.parents ?? hashKeys(preserve?.parents)) : undefined;
    const keepC = whole ? (preserved?.sidecars ?? hashKeys(preserve?.sidecars)) : undefined;
    // Estimate unused strings by the share of replaced file bytes. Carry the estimate
    // across rewrites so repeated small changes eventually rebuild the table too.
    let stale = stored.fileBytes;
    for (const key of ranges.F.index.keys()) {
      const [start, end] = ranges.F.get(key)!;
      if (next.has(key) ? opened.get(key) === next.get(key) : !whole || keepF?.has(key))
        stale -= end - start + 1;
    }
    // On a cold cache (`ranges.F.index.size === 0` and no prior strings on disk), reuse `table` so
    // checkpoint #1 keeps the same string table that `keep` already encoded into.
    const reuse =
      disk.table === table &&
      (ranges.F.index.size === 0 ? stored.strings.length === 0 : stale * 10 <= stored.fileBytes);
    const target = reuse ? table : new StringTable();
    const remap = reuse ? undefined : new Int32Array(table.strings.length).fill(-1);
    const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await ensureDir700(dir);
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        handle = await open(temporary, "w", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await ensureDir700(dir);
        handle = await open(temporary, "w", 0o600);
      }
      const added: object[] = [];
      let ino: number;
      let bytesWritten: number;
      let mtimeMs: number;
      let strings = 0;
      try {
        let pending = header(generation, reuse ? stale : 0);
        const chunk: Buffer[] = [];
        const tails = Buffer.allocUnsafe(CHUNK_LINES * (SUM_BYTES + 1));
        let offset = 0;
        let size = 0;
        const flush = async () => {
          const fresh = target.strings.slice(strings);
          if (fresh.length > 0) pending += lineOf(seed, `S\t${strings}\t${JSON.stringify(fresh)}`);
          strings = target.strings.length;
          if (pending) {
            const prefix = Buffer.from(pending);
            chunk.unshift(prefix);
            size += prefix.length;
            pending = "";
          }
          if (size && (await handle.writev(chunk)).bytesWritten !== size)
            throw new Error("Incomplete cache write");
          chunk.length = 0;
          size = offset = 0;
        };
        // Keep the original buffers alive until writev completes. Only the generation sums change.
        const add = (body: string | Buffer, entry?: object) => {
          if (entry) added.push(entry);
          const data = typeof body === "string" ? Buffer.from(body) : body;
          const tail = tails.subarray(offset, offset + SUM_BYTES + 1);
          tail.write(`\t${checksum(seed, data)}\n`, "ascii");
          chunk.push(data, tail);
          offset += tail.length;
          size += data.length + tail.length;
          return size >= CHUNK_BYTES || offset === tails.length;
        };
        const original = ([start, end]: Range) => bytes.subarray(start, end - SUM_BYTES);
        for (const [key, entry] of next) {
          const body =
            opened.get(key) === entry
              ? reuse
                ? original(ranges.F.get(key)!)
                : retableRawFileLine(key, bytes, ranges.F.get(key)!, decoder, target, remap!)
              : fileBody(key, entry, target, remap);
          if (add(body, entry)) await flush();
        }
        for (const [key, context] of nextParents)
          if (add(parentBody(key, context), context)) await flush();
        for (const [key, entry] of nextSidecars)
          if (add(sidecarBody(key, entry), entry)) await flush();
        if (!whole || keepF) {
          for (const key of ranges.F.index.keys()) {
            if (next.has(key) || (whole && !keepF?.has(key))) continue;
            const range = ranges.F.get(key)!;
            const existing = opened.get(key);
            if (existing === null) continue;
            if (reuse) {
              if (add(original(range), existing)) await flush();
              continue;
            }
            // Validate and remap straight from raw bytes without retaining a CachedFile/Held.
            let body: string;
            try {
              body = retableRawFileLine(key, bytes, range, decoder, target, remap!);
            } catch (error) {
              if (!(error instanceof Malformed)) throw error;
              opened.set(key, null);
              continue;
            }
            if (add(body, existing)) await flush();
          }
        }
        if (!whole || keepP) {
          for (const [key, range] of ranges.P) {
            if (nextParents.has(key) || (whole && !keepP?.has(key))) continue;
            const existing = parents.get(key);
            if (existing === null) continue;
            if (add(original(range), existing)) await flush();
          }
        }
        if (!whole || keepC) {
          for (const [key, range] of ranges.C) {
            if (nextSidecars.has(key) || (whole && !keepC?.has(key))) continue;
            const existing = sidecars.get(key);
            if (existing === null) continue;
            if (add(original(range), existing)) await flush();
          }
        }
        await flush();
        ({ ino, size: bytesWritten, mtimeMs } = await handle.stat());
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
      disk = {
        ino,
        size: bytesWritten,
        mtimeMs,
        seed,
        mustCompact: false,
        table: target,
        // keep() can extend the shared table while the last flush or rename awaits I/O.
        strings,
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
    preserve?: PreserveEntries,
  ): Promise<boolean> => {
    try {
      const files = changedKeys(next, final);
      const parentKeys = changedKeys(nextParents, final);
      const sidecarKeys = changedKeys(nextSidecars, final);
      let preserved: PreservedKeys | undefined;
      if (!disk.mustCompact) {
        const bodies: string[] = [];
        const added: object[] = [];
        let { dead } = disk;
        let deleted = 0;
        let batchBytes = 0;
        const put = (kind: Kind, key: string, entry: object, body: string) => {
          added.push(entry);
          const range = ranges[kind].get(key);
          // Once compacted, the file's indices are no longer those of the lines first read.
          if (range && disk.table === table && sameBody(range, body)) return;
          if (range) dead += range[1] - range[0] + 1;
          bodies.push(body);
          batchBytes += Buffer.byteLength(body) + SUM_BYTES + 1;
        };
        const drop = (kind: Kind, key: string) => {
          const [start, end] = ranges[kind].get(key)!;
          dead += end - start + 1;
          const body = `D\t${kind}\t${key}`;
          const size = Buffer.byteLength(body) + SUM_BYTES + 1;
          deleted += size;
          bodies.push(body);
          batchBytes += size;
        };
        for (const key of files) {
          const entry = next.get(key)!;
          if (opened.get(key) !== entry && !written.has(entry))
            put("F", key, entry, fileBody(key, entry, disk.table));
        }
        for (const key of parentKeys) {
          const context = nextParents.get(key)!;
          if (parents.get(key) !== context && !written.has(context))
            put("P", key, context, parentBody(key, context));
        }
        for (const key of sidecarKeys) {
          const entry = nextSidecars.get(key)!;
          if (sidecars.get(key) !== entry && !written.has(entry))
            put("C", key, entry, sidecarBody(key, entry));
        }
        if (whole) {
          // A whole rollup proves P is a subset of the stored keys R and disjoint
          // from this scan's uncovered keys N. If N is also in R and the counts
          // exhaust R, there is nothing to delete. An add paired with a deletion
          // has the same counts, so verify membership as well.
          const stampMatches = preserve?.stamp !== undefined && preserve.stamp === originalStamp;
          const isCovered = (
            storedSize: number,
            hasStored: (key: string) => boolean,
            nextMap: ReadonlyMap<string, unknown>,
            preservePaths: readonly string[] | undefined,
          ): boolean => {
            if (storedSize === 0) return true;
            if (!stampMatches || storedSize - nextMap.size !== (preservePaths?.length ?? 0))
              return false;
            for (const key of nextMap.keys()) if (!hasStored(key)) return false;
            return true;
          };
          const coveredF = isCovered(
            ranges.F.index.size,
            (k) => ranges.F.index.has(k),
            next,
            preserve?.files,
          );
          const coveredP = isCovered(
            ranges.P.size,
            (k) => ranges.P.has(k),
            nextParents,
            preserve?.parents,
          );
          const coveredC = isCovered(
            ranges.C.size,
            (k) => ranges.C.has(k),
            nextSidecars,
            preserve?.sidecars,
          );
          preserved = preserveKeys(preserve, coveredF, coveredP, coveredC);
          const { files: keepF, parents: keepP, sidecars: keepC } = preserved;
          if (!coveredF)
            for (const key of ranges.F.index.keys())
              if (!next.has(key) && !keepF?.has(key)) drop("F", key);
          if (!coveredP)
            for (const key of ranges.P.keys())
              if (!nextParents.has(key) && !keepP?.has(key)) drop("P", key);
          if (!coveredC)
            for (const key of ranges.C.keys())
              if (!nextSidecars.has(key) && !keepC?.has(key)) drop("C", key);
        }
        const strings = disk.table.strings.length;
        if (strings > disk.strings) {
          const fresh = disk.table.strings.slice(disk.strings);
          const body = `S\t${disk.strings}\t${JSON.stringify(fresh)}`;
          bodies.unshift(body);
          batchBytes += Buffer.byteLength(body) + SUM_BYTES + 1;
        }
        if (bodies.length === 0) return true;
        if ((dead + deleted) * 2 <= disk.size + batchBytes) {
          const handle = await open(file, "a", 0o600);
          try {
            const { ino, size } = await handle.stat();
            if (ino === disk.ino && size === disk.size) {
              // Each writev appends whole lines. A short write or another appender
              // invalidates this generation for subsequent checkpoints.
              const chunk: Buffer[] = [];
              let length = 0;
              for (let i = 0; i < bodies.length; i++) {
                const line = Buffer.from(lineOf(disk.seed, bodies[i]!));
                chunk.push(line);
                length += line.length;
                if (
                  length >= CHUNK_BYTES ||
                  chunk.length >= CHUNK_LINES ||
                  i + 1 === bodies.length
                ) {
                  if ((await handle.writev(chunk)).bytesWritten !== length) return false;
                  chunk.length = length = 0;
                }
              }
              const after = await handle.stat();
              if (after.size !== size + batchBytes) return false;
              disk = { ...disk, size: after.size, mtimeMs: after.mtimeMs, strings, dead };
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
      return await compact(next, nextParents, nextSidecars, whole, preserve, preserved);
    } catch {
      // The cache only saves time: a run that cannot write it still returns its Scan.
      return false;
    }
  };

  return {
    get stamp() {
      return stamp();
    },
    key: keyOf,
    getParent,
    getSidecar,
    keep(file, tally, strings, encodedState) {
      if (strings.length > remapBuffer.length)
        remapBuffer = new Int32Array(Math.max(strings.length, remapBuffer.length * 2));
      const remap = remapBuffer.fill(-1, 0, strings.length);
      const moveRef = moveRefs(strings, table, remap);
      const raw =
        encodedState === undefined
          ? retableTally(tally, strings, table, remap)
          : retableTallyInPlace(tally, moveRef);
      const hasSessions = tally[0].length > 0;
      const { offset, guardLength, guardHash, parentAnswers, names } = file.position;
      let decoded: Tally | undefined;
      let state: unknown;
      const entry: CachedFile = {
        ...file,
        position: {
          offset,
          guardLength,
          guardHash,
          ...(parentAnswers && { parentAnswers }),
          ...(names && { names }),
          get state() {
            return (state ??= decodeValue(
              JSON.parse(rest.slice(stateStart, tallyStart - 1)),
              table.strings,
            ));
          },
        },
        hasSessions,
        get tally() {
          decoded ??= decodeTally(
            openTally(JSON.parse(rest.slice(tallyStart)) as unknown[]),
            table.strings,
          );
          return decoded;
        },
      };
      const meta = encodeMeta(entry, table);
      const stateStart = meta.length + 1;
      const encoded =
        encodedState === undefined
          ? encodeValue(file.position.state, table)
          : retableInPlace(encodedState, moveRef);
      const metaAndState = `${meta}\t${JSON.stringify(encoded)}\t`;
      const tallyStart = metaAndState.length;
      const rest = metaAndState + JSON.stringify(raw);
      kept.set(entry, { rest, stateStart, tallyStart });
      return entry;
    },
    get,
    add(sum, entry, old = false) {
      const cached = held.get(entry);
      if (cached) addTally(sum, tallyOf(bytes, cached, decoder), decoder.strings, old);
      else sum.tally(entry.tally, old);
    },
    async save(next, nextParents = new Map(), nextSidecars = new Map(), whole = true, preserve) {
      return write(next, nextParents, nextSidecars, whole, true, preserve);
    },
    async checkpoint(next, nextParents, nextSidecars) {
      checkpoints &&= await write(next, nextParents, nextSidecars, false, false);
    },
  };
};
