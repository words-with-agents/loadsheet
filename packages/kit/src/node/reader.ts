// Ported from vite-hub/t3code apps/server/src/usage/usageTranscriptReader.ts
//
// MIT License
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { createHash } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import type {
  LineBytes,
  ParentNames,
  Place,
  TranscriptFormat,
  TranscriptParent,
} from "../index.ts";
import { classifyZstdBuffer, decodeZstdFrames } from "./zstd.ts";

export interface SidecarInfo {
  readonly source: string;
  readonly size: number;
  readonly stamp: string;
}

export interface TranscriptFile {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** When the file or its metadata last changed, which a restored mtime does not hide. */
  readonly ctimeMs: number;
  /** Set when a `sidecar` was asked for and the listing saw that file beside the transcript. */
  readonly hasSidecar?: boolean;
}

/** How to turn a transcript's lines into records. */
export interface LineFormat<State, Entry> {
  /** A line that contains none of these byte strings is skipped before it is decoded. */
  readonly markers: readonly [string, ...string[]];
  /** Plain JSON data. The reader copies it by default. */
  initial(): State;
  /** Skip the copy only when each initial() call owns all mutable state, including nested objects. */
  readonly freshInitialState?: boolean;
  forkState?(state: State): State;
  canResume?(state: State): boolean;
  /**
   * True only when `parse` would return no records, leave `state` unchanged, and `parent.collect`
   * would collect nothing. Called before the marker test and before the line is decoded; the line
   * counts as read either way.
   */
  skip?(line: LineBytes, state: State): boolean;
  /**
   * Records for a line `skip` and the gate kept, read from its bytes (never one `parent.collect`
   * reads); undefined to parse it.
   */
  quick?(
    line: LineBytes,
    state: State,
    parentNames?: ParentNames,
    place?: Place,
  ): readonly Entry[] | undefined;
  /**
   * May mutate `state`. A throw fails the whole read (null), so catch malformed lines inside.
   * `place` is the one the read was given. The splitter supplies the zero-based line index
   * from the start of this read, including skipped lines.
   */
  parse(
    line: string,
    state: State,
    place?: Place,
    parentNames?: ParentNames,
    lineIndex?: number,
  ): readonly Entry[];
  provisional?(state: State): readonly Entry[];
  readonly parent?: TranscriptParent;
}

/** Resume only if the bytes before `offset` still hash to `guardHash`; a rewritten file is read in full. */
export interface ReadPosition {
  readonly offset: number;
  readonly guardLength: number;
  readonly guardHash: number;
  readonly state: unknown;
  /**
   * For a file with a parent: each name `parse` looked up among the parent's, as a hash and `+` or
   * `-` for whether the parent gave it. The lines before `offset` read the same under any parent
   * that answers the same.
   */
  readonly parentAnswers?: readonly string[];
  /** For a file read `asParent`: the names its lines before `offset` give its subagents. */
  readonly names?: readonly string[];
}

export interface ReadResult<Entry> {
  /** Records from complete lines. */
  readonly records: Entry[];
  /** Records from an unterminated last line or derived provisionally from the end state. */
  readonly tail: Entry[];
  readonly position: ReadPosition;
  readonly resumed: boolean;
  /** Complete lines longer than `maxLineBytes`, skipped without being decoded. */
  readonly skippedLines: number;
  /**
   * The file ends in a line longer than `maxLineBytes` with no newline, which was not decoded and
   * is not in `skippedLines`: a read resumed from `position` meets it again.
   */
  readonly skippedTail: boolean;
  /**
   * For a read `asParent`: the names the file gives its subagents, its unterminated last line's
   * included, which `position.names` leaves out.
   */
  readonly names?: string[];
}

export interface ReadOptions {
  /** Plain file size already known from the directory walk. */
  readonly size?: number;
  /** Longest line decoded, in bytes without its newline. Default 8 MB. */
  readonly maxLineBytes?: number;
  /** Bytes read from disk at a time. Default 256 KB. */
  readonly chunkBytes?: number;
  /**
   * Read a `.jsonl` file with blocking reads, for a worker thread where nothing else waits on the
   * event loop. A `.jsonl.zst` file is read through its stream either way. Default false.
   */
  readonly sync?: boolean;
  /** The machine the transcript is on, passed to every `parse`. */
  readonly place?: Place;
  readonly parentContext?: ParentContext;
  /**
   * Also collect, with `format.parent`, the names this file gives its subagents, from
   * `position.names` when the read resumes. A position without them is not resumed from.
   */
  readonly asParent?: boolean;
  /**
   * Zero the read's buffer before it goes back to this thread's spare ones, so no byte of the file
   * stays in memory the read owned. For a read whose lines hold text the caller must not keep.
   * Default false.
   */
  readonly wipe?: boolean;
}

export interface ParentContext {
  readonly names: ReadonlySet<string>;
  readonly stamp?: string;
}

/**
 * Bytes before a read's offset that must hash the same for the next read to resume there. One
 * page: read in the same call as a shorter guard would be, and a short transcript is covered whole.
 * A rewrite further back that keeps these bytes and the offset is not seen.
 */
export const GUARD_LENGTH = 4096;
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const STAT_CONCURRENCY = 64;
const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;

function fnv1a(buffer: Buffer): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < buffer.length; index += 1) {
    hash ^= buffer[index]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

type MetadataTask = (done: (error?: unknown) => void) => void;

/** Directory callbacks can queue more work. Only the pool itself needs a promise. */
const metadataPool = (pending: MetadataTask[]) =>
  new Promise<void>((resolve, reject) => {
    let active = 0;
    let failed = false;
    const done = (error?: unknown) => {
      active--;
      if (failed) return;
      if (error) {
        failed = true;
        reject(error);
      } else pump();
    };
    const pump = () => {
      while (active < STAT_CONCURRENCY && pending.length) {
        active++;
        pending.pop()!(done);
      }
      if (!active) resolve();
    };
    pump();
  });

/** Walk in parallel, reserving each subtree's place in readdir order before starting its I/O. */
export async function listTranscriptFiles(
  root: string,
  sinceMs: number,
  sidecar?: (transcript: string) => string | undefined,
  shouldDescend?: (name: string, depth: number) => boolean,
): Promise<{
  files: TranscriptFile[];
  failedPaths: number;
  sidecars: Map<string, SidecarInfo>;
}> {
  type Listing = (Listing | TranscriptFile | undefined)[];
  const pending: MetadataTask[] = [];
  const sidecars = new Map<string, SidecarInfo>();
  let failedPaths = 0;
  const queueFile = (listing: Listing, path: string, beside: string | undefined) => {
    const index = listing.push(undefined) - 1;
    pending.push((done) => {
      NodeFS.stat(path, (error, info) => {
        if (error) {
          // A file deleted between readdir and stat is gone, not failed.
          if (error.code !== "ENOENT") failedPaths++;
        } else if (info.mtimeMs >= sinceMs) {
          const { size, mtimeMs, ctimeMs } = info;
          listing[index] = {
            path,
            size,
            mtimeMs,
            ctimeMs,
            ...(beside !== undefined ? { hasSidecar: true } : {}),
          };
          if (beside !== undefined) {
            pending.push((doneSidecar) => {
              NodeFS.lstat(beside, (lstatError, lstatInfo) => {
                if (!lstatError && lstatInfo.isFile()) {
                  sidecars.set(path, {
                    source: beside,
                    size: lstatInfo.size,
                    stamp: JSON.stringify([lstatInfo.size, lstatInfo.mtimeMs, lstatInfo.ctimeMs]),
                  });
                }
                doneSidecar();
              });
            });
          }
        }
        done();
      });
    });
  };
  const walk = (dir: string, depth: number): Listing => {
    const listing: Listing = [];
    const visit = (entries: NodeFS.Dirent[]) => {
      // Child directories already have normalized paths. Only the root comes from a caller.
      const prefix = dir.endsWith(NodePath.sep) ? dir : dir + NodePath.sep;
      const child = (name: string) => (depth ? prefix + name : NodePath.join(dir, name));
      let names: Set<string> | undefined;
      for (const entry of entries) {
        const { name } = entry;
        if (entry.isDirectory()) {
          if (!shouldDescend || shouldDescend(name, depth))
            listing.push(walk(child(name), depth + 1));
        } else if (name.endsWith(".jsonl") || name.endsWith(".jsonl.zst")) {
          const path = child(name);
          const beside = sidecar?.(path);
          let matchedSidecar: string | undefined;
          if (beside !== undefined) {
            if (!names) {
              names = new Set();
              for (const entry of entries) names.add(entry.name);
            }
            if (names.has(NodePath.basename(beside))) matchedSidecar = beside;
          }
          queueFile(listing, path, matchedSidecar);
        }
      }
    };
    pending.push((done) => {
      NodeFS.readdir(dir, { withFileTypes: true }, (error, entries) => {
        if (error) failedPaths++;
        else {
          try {
            visit(entries);
          } catch (error) {
            done(error);
            return;
          }
        }
        done();
      });
    });
    return listing;
  };
  const tree = walk(root, 0);
  await metadataPool(pending);
  const files: TranscriptFile[] = [];
  const collect = (listing: Listing) => {
    for (const item of listing) {
      if (Array.isArray(item)) collect(item);
      else if (item) files.push(item);
    }
  };
  collect(tree);
  return { files, failedPaths, sidecars };
}

/** Stat only sidecars seen beside a listed file. A link is never read as metadata. */
export async function statSidecars(
  files: readonly TranscriptFile[],
  sidecar: TranscriptFormat<unknown>["sidecar"],
) {
  const infos = new Map<string, { source: string; size: number; stamp: string }>();
  if (!sidecar) return infos;
  const pending: MetadataTask[] = [];
  for (const { path, hasSidecar } of files) {
    if (!hasSidecar) continue;
    const source = sidecar.path(path)!;
    pending.push((done) => {
      NodeFS.lstat(source, (error, info) => {
        if (!error && info.isFile()) {
          infos.set(path, {
            source,
            size: info.size,
            stamp: JSON.stringify([info.size, info.mtimeMs, info.ctimeMs]),
          });
        }
        done();
      });
    });
  }
  await metadataPool(pending);
  return infos;
}

/**
 * Tests raw line bytes for any marker without allocating JS strings. The first is searched from the
 * line's end, where Claude Code writes `"entrypoint"`, so most of its lines pass without scanning
 * the body. Any remaining markers check the first `HEAD_GATE_BYTES` before scanning the rest.
 */
const HEAD_GATE_BYTES = 512;

export function lineGate(markers: readonly [string, ...string[]]): (line: Buffer) => boolean {
  const [first, ...rest] = markers;
  const tail = Buffer.from(first);
  if (!rest.length) return (line) => line.lastIndexOf(tail) !== -1;
  const needles = rest.map((marker) => Buffer.from(marker));
  return (line) => {
    if (line.lastIndexOf(tail) !== -1) return true;
    if (line.length > HEAD_GATE_BYTES) {
      const head = line.subarray(0, HEAD_GATE_BYTES);
      for (let index = 0; index < needles.length; index += 1) {
        if (head.indexOf(needles[index]!) !== -1) return true;
      }
      for (let index = 0; index < needles.length; index += 1) {
        const needle = needles[index]!;
        if (line.indexOf(needle, Math.max(0, HEAD_GATE_BYTES - needle.length + 1)) !== -1)
          return true;
      }
      return false;
    }
    for (let index = 0; index < needles.length; index += 1) {
      if (line.indexOf(needles[index]!) !== -1) return true;
    }
    return false;
  };
}

// Key on `format.markers` rather than `format`, which `placed()` wraps into a fresh object per file.
const gates = new WeakMap<readonly [string, ...string[]], (line: Buffer) => boolean>();
const gateOf = (format: LineFormat<unknown, unknown>): ((line: Buffer) => boolean) => {
  let gate = gates.get(format.markers);
  if (gate === undefined) gates.set(format.markers, (gate = lineGate(format.markers)));
  return gate;
};

/** A test for any of a parent's markers in a line's bytes, which copies nothing. */
const parentGates = new WeakMap<TranscriptParent, (line: Buffer) => boolean>();
const parentGateOf = (parent: TranscriptParent): ((line: Buffer) => boolean) => {
  let gate = parentGates.get(parent);
  if (gate === undefined) {
    const markers = parent.markers.map((marker) => Buffer.from(marker));
    parentGates.set(parent, (gate = (line) => markers.some((marker) => line.includes(marker))));
  }
  return gate;
};

/** What a read `asParent` collects with: the format's parent reader and the names so far. */
interface Collecting {
  readonly parent: TranscriptParent;
  readonly gate: (line: Buffer) => boolean;
  readonly names: Set<string>;
}

const collecting = (
  parent: TranscriptParent | undefined,
  names: readonly string[] | undefined,
): Collecting | undefined =>
  parent && { parent, gate: parentGateOf(parent), names: new Set(names) };

const withoutReturn = (line: Buffer): Buffer =>
  line.length > 0 && line[line.length - 1] === CARRIAGE_RETURN ? line.subarray(0, -1) : line;

/** `includes` needles as bytes, so a search does not encode its string each time. */
const needles = new Map<string, Buffer>();
const MAX_NEEDLES = 256;

/** The line `skip` sees: one object per read, pointed at each line in turn. */
class LineView implements LineBytes {
  bytes: Buffer = Buffer.alloc(0);
  get length(): number {
    return this.bytes.length;
  }
  includes(ascii: string): boolean {
    let needle = needles.get(ascii);
    if (needle === undefined) {
      needle = Buffer.from(ascii);
      if (needles.size < MAX_NEEDLES) needles.set(ascii, needle);
    }
    return this.bytes.includes(needle);
  }
  slice(start: number, end?: number): string {
    return this.bytes.toString("latin1", start, end);
  }
}

/** This thread's read windows, reused from read to read. */
const spareWindows: Buffer[] = [];
/**
 * A window holds this many reads, so the unfinished line at its end moves to the front once every
 * few reads rather than after each one.
 */
const WINDOW_CHUNKS = 4;
/**
 * What a window grows to for a long line; one past this is let go rather than kept for the next
 * read. Every line up to the default limit fits in it, so a thread outgrows one window at most:
 * the memory of each one it drops stays with the process.
 */
const KEPT_WINDOW_BYTES = MAX_LINE_BYTES + CHUNK_BYTES;

const takeWindow = (bytes: number): Buffer => {
  const window = spareWindows.pop();
  return window !== undefined && window.length >= bytes ? window : Buffer.allocUnsafe(bytes);
};
const giveBack = (window: Buffer): void => {
  if (window.length <= KEPT_WINDOW_BYTES) spareWindows.push(window);
};

/** Starts a read's records over, and returns what takes them one by one. */
type RecordSink<Entry> = () => (record: Entry) => void;

/** How every read of a transcript splits, parses and collects its lines. */
interface Splitting<State, Entry> {
  readonly format: LineFormat<State, Entry>;
  readonly maxLineBytes: number;
  readonly chunkBytes: number;
  readonly wipe: boolean;
  readonly asParent: TranscriptParent | undefined;
  readonly into: RecordSink<Entry> | undefined;
}

/**
 * Splits a file's bytes into lines and parses them. Bytes are read into its window after the
 * unfinished line, which moves only when the window runs out of room.
 */
class LineSplitter<State, Entry> {
  readonly records: Entry[] = [];
  readonly #record: (record: Entry) => void;
  skippedLines = 0;
  /** Where the line after the last complete one starts, in the file. */
  offset: number;
  readonly #format: LineFormat<State, Entry>;
  readonly #state: State;
  readonly #gate: (line: Buffer) => boolean;
  readonly #maxLineBytes: number;
  readonly #view = new LineView();
  #window: Buffer;
  /** Where the window's first byte is in the file. */
  #base: number;
  /** The unfinished line's bytes in the window. */
  #start = 0;
  #end = 0;
  /** Compaction moves bytes toward zero but leaves the old bytes behind. */
  #highWater = 0;
  /** The unfinished line is past `maxLineBytes`: its bytes are dropped and it counts at its newline. */
  #oversized = false;
  #lineIndex = 0;
  readonly #wipe: boolean;
  readonly #collecting: Collecting | undefined;

  /** Starts at `from`, with a copy of its state and its names, or at the file's start. */
  constructor(
    { format, maxLineBytes, chunkBytes, wipe, asParent, into }: Splitting<State, Entry>,
    from?: ReadPosition,
  ) {
    this.#format = format;
    // The cache holds the state this format wrote at the position.
    if (from === undefined) {
      const initial = format.initial();
      this.#state = format.freshInitialState ? initial : structuredClone(initial);
    } else {
      this.#state = structuredClone(from.state as State);
    }
    this.#gate = gateOf(format);
    this.#maxLineBytes = maxLineBytes;
    this.#wipe = wipe;
    this.#record = into?.() ?? ((record) => this.records.push(record));
    this.#collecting = collecting(asParent, from?.names);
    this.#window = takeWindow(WINDOW_CHUNKS * chunkBytes);
    this.offset = this.#base = from?.offset ?? 0;
  }

  /** The names the complete lines gave, for a read `asParent`. */
  get names(): string[] | undefined {
    return this.#collecting && [...this.#collecting.names];
  }

  /** Gives the window back for the next read on this thread. */
  close(): void {
    this.#wipeWindow();
    giveBack(this.#window);
  }

  #wipeWindow(): void {
    if (this.#wipe) this.#window.fill(0, 0, this.#highWater);
  }

  /**
   * Where to read up to `bytes` more bytes, as [buffer, offset, length] with length at least 1.
   * Moves the unfinished line to the window's front, or into a larger window, to make room.
   */
  room(bytes: number): [Buffer, number, number] {
    let window = this.#window;
    if (window.length - this.#end < bytes) {
      const held = this.#end - this.#start;
      if (held + bytes > window.length) {
        const grown = Buffer.allocUnsafe(
          Math.max(held + bytes, 2 * window.length, KEPT_WINDOW_BYTES),
        );
        window.copy(grown, 0, this.#start, this.#end);
        this.#wipeWindow();
        this.#window = window = grown;
        this.#highWater = held;
      } else if (held > 0) {
        window.copyWithin(0, this.#start, this.#end);
      }
      this.#base += this.#start;
      this.#start = 0;
      this.#end = held;
    }
    return [window, this.#end, Math.min(bytes, window.length - this.#end)];
  }

  /** Splits the `bytes` bytes just read where `room` said. */
  added(bytes: number): void {
    const from = this.#end;
    const end = (this.#end += bytes);
    this.#highWater = Math.max(this.#highWater, end);
    const window = this.#window.subarray(0, end);
    let start = this.#start;
    // The unfinished line's bytes before `from` were searched when they were read.
    let newline = window.indexOf(NEWLINE, from);
    if (newline !== -1) {
      do {
        if (this.#oversized || newline - start > this.#maxLineBytes) this.skippedLines += 1;
        else this.#parse(window.subarray(start, newline));
        this.#lineIndex += 1;
        this.#oversized = false;
        start = newline + 1;
        newline = window.indexOf(NEWLINE, start);
      } while (newline !== -1);
      this.offset = this.#base + start;
    }
    if (end - start > this.#maxLineBytes) this.#oversized = true;
    this.#start = this.#oversized ? end : start;
  }

  /** Splits `chunk`, which may be reused once this returns. */
  push(chunk: Buffer): void {
    for (let at = 0; at < chunk.length;) {
      const [window, offset, length] = this.room(chunk.length - at);
      chunk.copy(window, offset, at, at + length);
      at += length;
      this.added(length);
    }
  }

  /**
   * Parses an unterminated last line into `tail`, against a copy of the state so the state
   * returned covers complete lines only. Adds provisional records from the resulting end state.
   */
  finish(): { tail: Entry[]; state: State; skippedTail: boolean; names?: string[] } {
    const tail: Entry[] = [];
    const line =
      this.#oversized || this.#end === this.#start
        ? undefined
        : withoutReturn(this.#window.subarray(this.#start, this.#end));
    // The unterminated line's names count for the subagents now, but are not committed.
    let names = this.#collecting?.names;
    if (line && this.#collecting?.gate(line)) {
      names = new Set(names);
      this.#collecting.parent.collect(line.toString("utf8"), names);
    }
    const kept = line && this.#kept(line);
    const text = kept?.toString("utf8");
    const state =
      text === undefined
        ? this.#state
        : this.#format.forkState
          ? this.#format.forkState(this.#state)
          : structuredClone(this.#state);
    if (text !== undefined) {
      for (const record of this.#format.parse(text, state, undefined, undefined, this.#lineIndex)) {
        tail.push(record);
      }
    }
    for (const record of this.#format.provisional?.(state) ?? []) tail.push(record);
    return {
      tail,
      state: this.#state,
      skippedTail: this.#oversized,
      ...(names ? { names: [...names] } : {}),
    };
  }

  /** The line, unless `skip` or the gate drops it. */
  #kept(content: Buffer): Buffer | undefined {
    this.#view.bytes = content;
    if (this.#format.skip?.(this.#view, this.#state)) return undefined;
    return this.#gate(content) ? content : undefined;
  }

  #parse(line: Buffer): void {
    const collecting = this.#collecting;
    const bytes = withoutReturn(line);
    this.#view.bytes = bytes;
    if (this.#format.skip?.(this.#view, this.#state)) return;
    const gated = this.#gate(bytes);
    if (gated) {
      const quick = this.#format.quick?.(this.#view, this.#state);
      if (quick !== undefined) {
        for (const record of quick) this.#record(record);
        return;
      }
    }
    if (collecting?.gate(bytes))
      collecting.parent.collect(bytes.toString("utf8"), collecting.names);
    if (!gated) return;
    for (const record of this.#format.parse(
      bytes.toString("utf8"),
      this.#state,
      undefined,
      undefined,
      this.#lineIndex,
    )) {
      this.#record(record);
    }
  }
}

/**
 * Reads a JSONL transcript from `resumeFrom` when its guard still matches, else from the start.
 * `.jsonl.zst` files are read in full each time. Returns null when the file cannot be read.
 * With `into`, the records of complete lines go there as they are parsed and `records` stays
 * empty, so a long file's records are not all in memory at once.
 */
export async function readTranscript<State, Entry>(
  path: string,
  format: LineFormat<State, Entry>,
  resumeFrom?: ReadPosition,
  options?: ReadOptions,
  into?: RecordSink<Entry>,
): Promise<ReadResult<Entry> | null> {
  const parent = format.parent;
  const source = parent?.path(path);
  const context =
    options?.parentContext ??
    (source && parent ? await readParentContext(source, parent, options) : undefined);
  const names = context?.names;
  const asked = new Map<string, boolean>();
  const asParent = options?.asParent ? parent : undefined;
  const resume =
    sameAnswers(resumeFrom?.parentAnswers, names) &&
    (!resumeFrom || format.canResume?.(resumeFrom.state as State) !== false) &&
    (!asParent || resumeFrom?.names !== undefined)
      ? resumeFrom
      : undefined;
  const splitting: Splitting<State, Entry> = {
    format:
      options?.place || names
        ? placed(format, options?.place, names && recorded(names, asked))
        : format,
    maxLineBytes: options?.maxLineBytes ?? MAX_LINE_BYTES,
    chunkBytes: options?.chunkBytes ?? CHUNK_BYTES,
    wipe: options?.wipe === true,
    asParent,
    into,
  };
  const resetAsked = () => asked.clear();
  let result: ReadResult<Entry> | null;
  if (path.endsWith(".jsonl.zst")) {
    const size = options?.size;
    const fast =
      options?.sync && !splitting.wipe && size !== undefined && size >= 0 && size <= CHUNK_BYTES
        ? readCompressedSync(path, splitting, size)
        : undefined;
    result = fast !== undefined ? fast : await readCompressed(path, splitting);
  } else {
    let size = options?.size;
    if (!resumeFrom && !options?.chunkBytes && size === undefined) {
      try {
        size = (options?.sync ? NodeFS.statSync(path) : await NodeFSP.stat(path)).size;
      } catch {
        return null;
      }
    }
    result =
      !resumeFrom && !options?.chunkBytes && size !== undefined && size >= 0 && size <= CHUNK_BYTES
        ? options?.sync
          ? readSmallSync(path, splitting, size, resetAsked)
          : await readSmall(path, splitting, options?.sync)
        : options?.sync
          ? readPlainSync(path, splitting, resume, resetAsked)
          : await readPlain(path, splitting, resume, resetAsked);
  }
  if (!result || !names) return result;
  const parentAnswers = new Set(result.resumed ? resume?.parentAnswers : undefined);
  for (const [name, given] of asked) parentAnswers.add(nameHash(name) + (given ? "+" : "-"));
  return { ...result, position: { ...result.position, parentAnswers: [...parentAnswers] } };
}

/** The parent's ordinary or compressed transcript, including when it is outside the scan window. */
const parentTranscript = async (
  source: string,
  listed?: ReadonlyMap<string, TranscriptFile>,
): Promise<TranscriptFile | undefined> => {
  for (const path of [source, `${source}.zst`]) {
    const known = listed?.get(path);
    if (known) return known;
    const info = await NodeFSP.lstat(path).catch(() => undefined);
    if (info?.isFile())
      return { path, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
  }
  return undefined;
};

/** The names, noting in `asked` each one looked up and whether it is there. */
const recorded = (names: ReadonlySet<string>, asked: Map<string, boolean>): ParentNames => ({
  has(name) {
    const given = names.has(name);
    asked.set(name, given);
    return given;
  },
});

const nameHashes = new Map<string, string>();
/** A name a call used may be one nothing listed, so the cache keeps its hash. */
const nameHash = (name: string): string => {
  let hash = nameHashes.get(name);
  if (hash === undefined) {
    hash = createHash("sha256").update(name).digest("hex").slice(0, 16);
    nameHashes.set(name, hash);
  }
  return hash;
};

const hashesOf = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
/** Whether a parent with these names gives every answer in `answers`; both absent for a file with no parent. */
export const sameAnswers = (
  answers: readonly string[] | undefined,
  names: ReadonlySet<string> | undefined,
): boolean => {
  if (!answers || !names) return !answers && !names;
  if (answers.length === 0) return true;
  let hashes = hashesOf.get(names);
  if (!hashes) {
    hashes = new Set([...names].map(nameHash));
    hashesOf.set(names, hashes);
  }
  return answers.every((answer) => hashes.has(answer.slice(0, -1)) === answer.endsWith("+"));
};

/** A parent transcript found on disk, and the stat stamp that says whether it changed. */
export interface ParentFile {
  readonly file: TranscriptFile;
  readonly stamp: string;
}

export const parentFile = async (
  source: string,
  listed?: ReadonlyMap<string, TranscriptFile>,
): Promise<ParentFile | undefined> => {
  const file = await parentTranscript(source, listed);
  return (
    file && {
      file,
      stamp: JSON.stringify([file.path !== source, file.size, file.mtimeMs, file.ctimeMs]),
    }
  );
};

/** Reads the names a parent transcript gives its subagents; none when it is missing or unreadable. */
export const collectParent = async (
  found: ParentFile | undefined,
  parent: TranscriptParent,
  options?: ReadOptions,
): Promise<ParentContext> => {
  const names = new Set<string>();
  const collector: LineFormat<null, never> = {
    markers: parent.markers,
    initial: () => null,
    parse(line) {
      parent.collect(line, names);
      return [];
    },
  };
  if (!found) return { names };
  const read = await readTranscript(found.file.path, collector, undefined, {
    ...options,
    size: found.file.size,
  });
  return read ? { names, stamp: found.stamp } : { names: new Set() };
};

export const readParentContext = async (
  source: string,
  parent: TranscriptParent,
  options?: ReadOptions,
): Promise<ParentContext> => collectParent(await parentFile(source), parent, options);

const placed = <State, Entry>(
  format: LineFormat<State, Entry>,
  place: Place | undefined,
  parentNames: ParentNames | undefined,
): LineFormat<State, Entry> => ({
  markers: format.markers,
  initial: () => format.initial(),
  freshInitialState: format.freshInitialState === true,
  ...(format.forkState ? { forkState: (state: State) => format.forkState!(state) } : {}),
  ...(format.skip ? { skip: (line: LineBytes, state: State) => format.skip!(line, state) } : {}),
  ...(format.quick
    ? {
        quick: (line: LineBytes, state: State) => format.quick!(line, state, parentNames, place),
      }
    : {}),
  parse: (line, state, _place, _parentNames, lineIndex) =>
    format.parse(line, state, place, parentNames, lineIndex),
  ...(format.provisional ? { provisional: (state: State) => format.provisional!(state) } : {}),
});

const resultOf = <State, Entry>(
  lines: LineSplitter<State, Entry>,
  resumed: boolean,
  guard: Pick<ReadPosition, "offset" | "guardLength" | "guardHash">,
): ReadResult<Entry> => {
  const { tail, state, skippedTail, names } = lines.finish();
  const committed = lines.names;
  return {
    records: lines.records,
    tail,
    position: { ...guard, state, ...(committed ? { names: committed } : {}) },
    resumed,
    skippedLines: lines.skippedLines,
    skippedTail,
    ...(names ? { names } : {}),
  };
};

const SMALL_BUFFER_BYTES = CHUNK_BYTES + 1;
let smallReadBuffer: Buffer | undefined;

/**
 * Blocking read of a fresh small transcript into a thread-reused buffer, avoiding `fstat` and a
 * per-file Buffer allocation. Falls back to `readPlainSync` on growth or a short read.
 */
function readSmallSync<State, Entry>(
  path: string,
  splitting: Splitting<State, Entry>,
  knownSize: number,
  onRetry?: () => void,
): ReadResult<Entry> | null {
  let fd: number;
  try {
    fd = NodeFS.openSync(path, "r");
  } catch {
    return null;
  }
  const buf = (smallReadBuffer ??= Buffer.allocUnsafe(SMALL_BUFFER_BYTES));
  let bytesRead = 0;
  try {
    try {
      bytesRead = NodeFS.readSync(fd, buf, 0, knownSize + 1, 0);
    } catch {
      if (splitting.wipe) buf.fill(0, 0, knownSize + 1);
      return null;
    } finally {
      NodeFS.closeSync(fd);
    }
    if (bytesRead !== knownSize) {
      if (splitting.wipe && bytesRead > 0) buf.fill(0, 0, bytesRead);
      bytesRead = 0;
      return readPlainSync(path, splitting, undefined, onRetry);
    }
    let lines: LineSplitter<State, Entry> | undefined;
    try {
      const bytes = buf.subarray(0, bytesRead);
      lines = new LineSplitter(splitting);
      lines.push(bytes);
      const { offset } = lines;
      const guardLength = Math.min(offset, GUARD_LENGTH);
      const guardHash = offset ? fnv1a(bytes.subarray(offset - guardLength, offset)) : 0;
      return resultOf(lines, false, { offset, guardLength, guardHash });
    } catch {
      return null;
    } finally {
      lines?.close();
    }
  } finally {
    if (splitting.wipe && bytesRead > 0) buf.fill(0, 0, bytesRead);
  }
}

/**
 * Blocking single-frame fast path for small `.jsonl.zst` files. Returns `undefined` to fall back
 * to streaming `readCompressed` for multi-frame/skippable streams, size changes or zstd errors.
 */
function readCompressedSync<State, Entry>(
  path: string,
  splitting: Splitting<State, Entry>,
  knownSize: number,
): ReadResult<Entry> | null | undefined {
  let fd: number;
  try {
    fd = NodeFS.openSync(path, "r");
  } catch {
    return null;
  }
  const buf = (smallReadBuffer ??= Buffer.allocUnsafe(SMALL_BUFFER_BYTES));
  let bytesRead: number;
  try {
    bytesRead = NodeFS.readSync(fd, buf, 0, knownSize + 1, 0);
  } catch {
    return undefined;
  } finally {
    NodeFS.closeSync(fd);
  }
  if (bytesRead !== knownSize) return undefined;
  const raw = buf.subarray(0, bytesRead);
  if (classifyZstdBuffer(raw) !== "single") return undefined;
  let decompressed: Buffer;
  try {
    // Bound expansion to one read chunk. Larger outputs fall back to streaming.
    decompressed = NodeZlib.zstdDecompressSync(raw, { maxOutputLength: CHUNK_BYTES });
  } catch {
    return undefined;
  }
  let lines: LineSplitter<State, Entry> | undefined;
  try {
    lines = new LineSplitter(splitting);
    lines.push(decompressed);
    return resultOf(lines, false, { offset: 0, guardLength: 0, guardHash: 0 });
  } catch {
    return null;
  } finally {
    lines?.close();
  }
}

/** A fresh transcript that fits in one chunk needs no EOF or guard read. */
async function readSmall<State, Entry>(
  path: string,
  splitting: Splitting<State, Entry>,
  sync = false,
): Promise<ReadResult<Entry> | null> {
  let bytes: Buffer | undefined;
  let lines: LineSplitter<State, Entry> | undefined;
  try {
    bytes = sync ? NodeFS.readFileSync(path) : await NodeFSP.readFile(path);
    lines = new LineSplitter(splitting);
    lines.push(bytes);
    const { offset } = lines;
    const guardLength = Math.min(offset, GUARD_LENGTH);
    const guardHash = offset ? fnv1a(bytes.subarray(offset - guardLength, offset)) : 0;
    return resultOf(lines, false, { offset, guardLength, guardHash });
  } catch {
    return null;
  } finally {
    lines?.close();
    if (splitting.wipe) bytes?.fill(0);
  }
}

/** `length` bytes into `buffer` at `offset`, from `at` in the file; answered with the bytes read. */
type FileRead = [buffer: Buffer, offset: number, length: number, at: number];

/**
 * A `.jsonl` read, which yields each file read it needs, so blocking and awaited reads share it.
 * It resumes from `resumeFrom` only when the bytes before its offset still hash to its guard.
 */
function* plainRead<State, Entry>(
  splitting: Splitting<State, Entry>,
  resumeFrom: ReadPosition | undefined,
): Generator<FileRead, ReadResult<Entry> | null, number> {
  const guard = Buffer.alloc(GUARD_LENGTH);
  let lines: LineSplitter<State, Entry> | undefined;
  try {
    let from: ReadPosition | undefined;
    if (resumeFrom) {
      const { offset, guardLength, guardHash } = resumeFrom;
      if (
        Number.isSafeInteger(offset) &&
        offset > 0 &&
        guardLength === Math.min(GUARD_LENGTH, offset)
      ) {
        const bytesRead = yield [
          guard,
          GUARD_LENGTH - guardLength,
          guardLength,
          offset - guardLength,
        ];
        if (
          bytesRead === guardLength &&
          fnv1a(guard.subarray(GUARD_LENGTH - guardLength)) === guardHash
        )
          from = resumeFrom;
      }
    }
    // Keep the last `GUARD_LENGTH` bytes right-aligned, including any unfinished line. Only
    // commit a hash at a newline, even when the tail spans several chunks.
    const remember = (bytes: Buffer, start: number, end: number) => {
      const count = Math.min(end - start, GUARD_LENGTH);
      if (count < GUARD_LENGTH) guard.copyWithin(0, count);
      bytes.copy(guard, GUARD_LENGTH - count, end - count, end);
    };
    lines = new LineSplitter(splitting, from);
    let guardHash = from?.guardHash ?? 0;
    for (let at = lines.offset; ;) {
      const [buffer, offset, length] = lines.room(splitting.chunkBytes);
      const bytesRead = yield [buffer, offset, length, at];
      if (bytesRead === 0) break;
      lines.added(bytesRead);
      const committed = Math.max(0, lines.offset - at);
      if (committed) {
        remember(buffer, offset, offset + committed);
        guardHash = fnv1a(guard.subarray(Math.max(0, GUARD_LENGTH - lines.offset)));
      }
      if (committed < bytesRead) remember(buffer, offset + committed, offset + bytesRead);
      at += bytesRead;
    }
    const { offset } = lines;
    return resultOf(lines, from !== undefined, {
      offset,
      guardLength: Math.min(GUARD_LENGTH, offset),
      guardHash,
    });
  } finally {
    lines?.close();
    if (splitting.wipe) guard.fill(0);
  }
}

/** Reads with blocking calls into this thread's reused windows, so nothing yields until it returns. */
function readPlainSync<State, Entry>(
  path: string,
  splitting: Splitting<State, Entry>,
  resumeFrom: ReadPosition | undefined,
  onRetry?: () => void,
): ReadResult<Entry> | null {
  let fd: number;
  try {
    fd = NodeFS.openSync(path, "r");
  } catch {
    return null;
  }
  const run = (from: ReadPosition | undefined): ReadResult<Entry> | null => {
    const read = plainRead(splitting, from);
    try {
      let step = read.next();
      while (!step.done) step = read.next(NodeFS.readSync(fd, ...step.value));
      return step.value;
    } catch {
      return null;
    } finally {
      // A read that threw stops at its yield; returning runs its `finally`, which gives the window back.
      read.return(null);
    }
  };
  try {
    const result = run(resumeFrom);
    if (result !== null || resumeFrom === undefined) return result;
    onRetry?.();
    return run(undefined);
  } finally {
    NodeFS.closeSync(fd);
  }
}

async function readPlain<State, Entry>(
  path: string,
  splitting: Splitting<State, Entry>,
  resumeFrom: ReadPosition | undefined,
  onRetry?: () => void,
): Promise<ReadResult<Entry> | null> {
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(path, "r");
  } catch {
    return null;
  }
  const run = async (from: ReadPosition | undefined): Promise<ReadResult<Entry> | null> => {
    const read = plainRead(splitting, from);
    try {
      let step = read.next();
      while (!step.done) step = read.next((await handle.read(...step.value)).bytesRead);
      return step.value;
    } catch {
      return null;
    } finally {
      read.return(null);
    }
  };
  try {
    const result = await run(resumeFrom);
    if (result !== null || resumeFrom === undefined) return result;
    onRetry?.();
    return await run(undefined);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Reads a `.jsonl.zst` file in full through its decoder; its position is never resumed from. */
async function readCompressed<State, Entry>(
  path: string,
  splitting: Splitting<State, Entry>,
): Promise<ReadResult<Entry> | null> {
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(path, "r");
  } catch {
    return null;
  }
  let lines: LineSplitter<State, Entry> | undefined;
  try {
    const splitter = new LineSplitter(splitting);
    lines = splitter;
    const input = handle.createReadStream({
      autoClose: false,
      highWaterMark: splitting.chunkBytes,
    });
    await decodeZstdFrames(input, (chunk) => splitter.push(chunk));
    return resultOf(splitter, false, { offset: 0, guardLength: 0, guardHash: 0 });
  } catch {
    return null;
  } finally {
    lines?.close();
    await handle.close().catch(() => undefined);
  }
}
