// `@loadsheet/kit/messages`: the walk that hands a session's messages to the local program that
// called it, and the types its readers are written against. An entry of its own: the kit's root and
// `@loadsheet/kit/node` export none of it, so the scan, its worker and the CLI cannot reach it, and
// `vp lint` refuses the import there. It reads on this thread, through no cache, and writes no file.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { threadHash, type LineBytes, type Place, type StoreRow } from "../index.ts";
import type {
  Message,
  MessageContext,
  MessageFormat,
  MessageWindow,
  MessageLine,
  MessageSource,
  MessagesSummary,
  SessionMessages,
  SkippedLines,
} from "../messages.ts";
import { lineGate, readTranscript, type LineFormat } from "./reader.ts";
import { querySqlite } from "./stores.ts";

export type * from "../messages.ts";

/** @experimental */
export interface ReadMessagesOptions {
  /** The machine to read: its home and environment, as a scan takes them. */
  readonly place: Place;
  /** The readers to walk with, such as `claudeMessages` from `@loadsheet/harnesses/messages`. */
  readonly formats: readonly MessageFormat[];
  /** The window's start: a message written at this instant is in. */
  readonly since: Date | number;
  /** The window's end: a message written at this instant is out. Default: when the walk starts. */
  readonly until?: Date | number;
  /**
   * The longest line decoded, in bytes. Default 64 MB, eight times what a scan decodes, since a
   * prompt with pasted screenshots is one line that can pass a scan's 8 MB.
   */
  readonly maxLineBytes?: number;
  /** Minimum plain file size for a seek. Default 1 MiB. Infinity forces a full scan. */
  readonly minSeekBytes?: number;
  /**
   * When given, only files for which it returns true are stat'd, opened and read. Receives what
   * `format.fromPath` said of the file and its absolute path. Excluded files do not count toward
   * `MessagesSummary.files`.
   */
  readonly filter?: (source: MessageSource | undefined, path: string) => boolean;
}

const UNKNOWN = "unknown";
/** How long before `since` a file may have last been written and still be read. */
const MTIME_MARGIN_MS = 60 * 60_000;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
const FS_CONCURRENCY = 64;

const isGone = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

interface DirSlot {
  items?: (string | DirSlot)[];
  error?: Error;
}

/**
 * The `.jsonl` and `.jsonl.zst` files under `root` last written at or after `since`, less the
 * margin. A folder or a file that is gone holds nothing; one that
 * cannot be listed or stat'd throws, naming its path.
 */
const listFiles = async (
  root: string,
  since: number,
  found: Map<string, { source: MessageSource | undefined; size: number }>,
  format: MessageFormat,
  filter: ReadMessagesOptions["filter"],
): Promise<void> => {
  const rootSlot: DirSlot = {};
  const queue: { dir: string; slot: DirSlot }[] = [{ dir: root, slot: rootSlot }];
  const sep = NodePath.sep;
  let inFlight = 0;

  await new Promise<void>((resolve) => {
    const pump = () => {
      while (inFlight < FS_CONCURRENCY && queue.length > 0) {
        const { dir, slot } = queue.pop()!;
        inFlight += 1;
        NodeFS.readdir(dir, { withFileTypes: true }, (cause, entries) => {
          inFlight -= 1;
          if (cause) {
            if (cause.code !== "ENOENT") {
              slot.error = new Error(`readMessages: cannot list ${dir}`, { cause });
            }
          } else if (entries.length > 0) {
            const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
            const items: (string | DirSlot)[] = [];
            for (let i = 0; i < entries.length; i += 1) {
              const entry = entries[i]!;
              const { name } = entry;
              if (entry.isDirectory()) {
                const child: DirSlot = {};
                items.push(child);
                queue.push({ dir: prefix + name, slot: child });
              } else if (name.endsWith(".jsonl") || name.endsWith(".jsonl.zst")) {
                items.push(prefix + name);
              }
            }
            if (items.length > 0) slot.items = items;
          }
          pump();
          if (inFlight === 0 && queue.length === 0) resolve();
        });
      }
    };
    pump();
  });

  // Visit in exact DFS listing order, stopping at the first listing or filter error.
  const candidates: { path: string; source: MessageSource | undefined }[] = [];
  const collect = (slot: DirSlot): { error: unknown } | undefined => {
    if (slot.error) return { error: slot.error };
    const { items } = slot;
    if (!items) return undefined;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (typeof item === "string") {
        if (found.has(item)) continue;
        let source: MessageSource | undefined;
        try {
          source = format.fromPath?.(item);
          if (filter && !filter(source, item)) continue;
        } catch (error) {
          return { error };
        }
        candidates.push({ path: item, source });
      } else {
        const failed = collect(item);
        if (failed !== undefined) return failed;
      }
    }
    return undefined;
  };
  const walkFailed = collect(rootSlot);

  if (candidates.length > 0) {
    const cutoff = since - MTIME_MARGIN_MS;
    let next = 0;
    let failedIndex = candidates.length;
    let failedError: Error | undefined;
    const worker = () =>
      new Promise<void>((resolve) => {
        let index = next++;
        const done = (cause: NodeJS.ErrnoException | null, stats: NodeFS.Stats) => {
          if (cause) {
            if (cause.code !== "ENOENT" && index < failedIndex) {
              failedIndex = index;
              failedError = new Error(`readMessages: cannot read ${candidates[index]!.path}`, {
                cause,
              });
            }
          } else if (stats.mtimeMs >= cutoff) {
            const { path, source } = candidates[index]!;
            found.set(path, { source, size: stats.size });
          }
          index = next++;
          if (index < candidates.length) NodeFS.stat(candidates[index]!.path, done);
          else resolve();
        };
        NodeFS.stat(candidates[index]!.path, done);
      });
    await Promise.all(Array.from({ length: Math.min(FS_CONCURRENCY, candidates.length) }, worker));
    // A stat failure on an earlier candidate precedes any later listing or filter error.
    if (failedError) throw failedError;
  }
  if (walkFailed !== undefined) throw walkFailed.error;
};

const PROBE_BYTES = 32 * 1024;
const MAX_PROBE = 8 * 1024 * 1024;
const HEADER_BYTES = 256 * 1024;
const LOOKBACK_MS = MTIME_MARGIN_MS;

type Seek = NonNullable<MessageFormat["seek"]>;

interface Probe {
  start: number;
  next: number;
  maxAt: number;
  minOrdered: number;
  maxOrdered: number;
}

/** Only compare disjoint samples. Overlapping samples can cover hours of valid history. */
const reversed = (a: Probe, b: Probe) =>
  a.next <= b.start && a.maxOrdered - b.minOrdered > LOOKBACK_MS;

/** The shared window is wiped by the walk. Wipe each larger one as it is replaced. */
const grow = (buffer: Buffer, shared: Buffer, cap: number): Buffer => {
  const next = Buffer.allocUnsafe(Math.min(buffer.length * 2, cap));
  buffer.copy(next);
  if (buffer !== shared) buffer.fill(0);
  return next;
};

/** Find a line boundary before the lookback. No probe may advance past a newer neighbor. */
const seekOffset = (
  fd: number,
  size: number,
  buffer: Buffer,
  seek: Seek,
  header: Probe,
  target: number,
  limit: number,
): number | undefined => {
  const samples = [header];
  let budget = 16 * 1024 * 1024;
  const probe = (offset: number): Probe | undefined => {
    const sample = {
      start: offset,
      next: offset,
      maxAt: -Infinity,
      minOrdered: Infinity,
      maxOrdered: -Infinity,
    };
    let bytes = buffer;
    let used = 0;
    let partial = true;
    const cap = Math.min(limit, MAX_PROBE);
    try {
      while (offset < size && budget > 0) {
        if (used === bytes.length) {
          if (used >= cap) return;
          bytes = grow(bytes, buffer, cap);
        }
        const length = Math.min(PROBE_BYTES, bytes.length - used, size - offset, budget);
        if (NodeFS.readSync(fd, bytes, used, length, offset) !== length) return;
        offset += length;
        budget -= length;
        const chunk = bytes.subarray(0, used + length);
        let start = 0;
        for (let nl = chunk.indexOf(10, used); nl >= 0; nl = chunk.indexOf(10, start)) {
          if (partial) {
            partial = false;
            sample.start = offset - chunk.length + nl + 1;
          } else {
            const stamp = seek.timestamp(bytes.subarray(start, nl));
            if (stamp) {
              sample.maxAt = Math.max(sample.maxAt, stamp.at);
              if (!stamp.unordered) {
                if (sample.maxOrdered - stamp.at > LOOKBACK_MS) return;
                sample.minOrdered = Math.min(sample.minOrdered, stamp.at);
                sample.maxOrdered = Math.max(sample.maxOrdered, stamp.at);
              }
            }
          }
          start = nl + 1;
        }
        // A delayed queue attachment by itself says nothing about write order.
        if (sample.maxOrdered !== -Infinity) {
          sample.next = offset - chunk.length + start;
          if (samples.some((other) => reversed(other, sample) || reversed(sample, other))) return;
          samples.push(sample);
          return sample;
        }
        // Only retain an unfinished line that began inside this sample.
        used = partial ? 0 : chunk.length - start;
        if (used && start) bytes.copyWithin(0, start, chunk.length);
      }
    } finally {
      if (bytes !== buffer) bytes.fill(0);
    }
  };

  let lo = header.next;
  // Find two newlines even when the last chunk lies inside a single image.
  let tailStart = size;
  let found = 0;
  while (found < 2) {
    if (tailStart < PROBE_BYTES || size - tailStart >= Math.min(limit, MAX_PROBE)) return;
    tailStart -= PROBE_BYTES;
    if (NodeFS.readSync(fd, buffer, 0, PROBE_BYTES, tailStart) !== PROBE_BYTES) return;
    const bytes = buffer.subarray(0, PROBE_BYTES);
    const first = bytes.indexOf(10);
    if (first < 0) continue;
    if (found === 1) {
      tailStart += bytes.lastIndexOf(10);
      break;
    }
    found = bytes.indexOf(10, first + 1) !== -1 ? 2 : 1;
  }
  const tail = probe(tailStart);
  if (!tail) return;
  if (tail.maxAt < target) {
    for (const fraction of [0.33, 0.66]) {
      const middle = probe(lo + Math.floor((size - lo) * fraction));
      if (!middle || middle.maxAt >= target) return;
    }
    lo = tail.start;
  } else {
    let hi = tail.start;
    while (hi - lo > 2 * PROBE_BYTES) {
      const mid = Math.floor((hi + lo) / 2);
      const sample = probe(mid);
      if (!sample) return;
      if (sample.maxAt < target) {
        if (sample.next >= hi) break;
        lo = sample.next;
      } else hi = mid;
    }
  }
  if (lo - header.next < Math.max(128 * 1024, size / 4)) return;
  return lo;
};

/** Every oversized line crosses a multiple of the limit. Prove the enclosing
 * newlines are close enough, or let the full reader count skipped lines. */
const prefixFits = (fd: number, buffer: Buffer, offset: number, limit: number): boolean => {
  if (offset > 17 * limit) return false;
  const bound = Math.min(Math.floor(limit / 2), MAX_PROBE);
  const distance = (at: number, left: boolean): number => {
    const max = left ? bound : Math.min(bound, offset - at);
    for (let n = 0; n < max; n += 64 * 1024) {
      const length = Math.min(64 * 1024, max - n);
      const start = left ? at - n - length : at + n;
      if (NodeFS.readSync(fd, buffer, 0, length, start) !== length) break;
      const bytes = buffer.subarray(0, length);
      const nl = left ? bytes.lastIndexOf(10) : bytes.indexOf(10);
      if (nl !== -1) return n + (left ? length - nl - 1 : nl);
    }
    return Infinity;
  };
  for (let at = limit; at < offset; at += limit) {
    if (distance(at, true) + distance(at, false) > limit) return false;
  }
  return true;
};

const gates = new WeakMap<readonly [string, ...string[]], (line: Buffer) => boolean>();
const gateOf = (markers: readonly [string, ...string[]]): ((line: Buffer) => boolean) => {
  let gate = gates.get(markers);
  if (gate === undefined) gates.set(markers, (gate = lineGate(markers)));
  return gate;
};

const EMPTY_BUFFER = Buffer.alloc(0);
const needles = new Map<string, Buffer>();
const MAX_NEEDLES = 256;

class LineView implements LineBytes {
  bytes: Buffer = EMPTY_BUFFER;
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

const canSeek = (path: string, size: number, limit: number, format: MessageFormat): boolean =>
  format.seek !== undefined &&
  size >= HEADER_BYTES &&
  limit >= HEADER_BYTES &&
  Number.isSafeInteger(limit) &&
  path.endsWith(".jsonl");

/** Reuse the header buffer for probes and the tail until a longer line needs more room. */
const readTail = (
  path: string,
  size: number,
  limit: number,
  format: MessageFormat,
  context: MessageContext,
  window: MessageWindow,
  buffer: Buffer,
): MessageLine[] | undefined => {
  const { seek } = format;
  if (!seek) return;
  const view = new LineView();
  const shared = buffer;
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(path, "r");
    const target = window.since - LOOKBACK_MS;
    const state = format.initial();
    const gate = gateOf(format.markers);
    const tail = {
      inWindow: (at: number) => at >= window.since && at < window.until,
      retry: false,
    };
    const position: MessageContext & { lineIndex: number; tail?: typeof tail } = {
      place: context.place,
      ...(context.source === undefined ? {} : { source: context.source }),
      get file() {
        return context.file;
      },
      lineIndex: 0,
    };
    const records: MessageLine[] = [];
    let latest = -Infinity;
    const consume = (start: number, end: number): boolean => {
      const line = buffer.subarray(start, end > start && buffer[end - 1] === 13 ? end - 1 : end);
      const stamp = seek.timestamp(line);
      if (stamp) {
        if (!position.tail && stamp.at >= target) return false;
        if (!stamp.unordered) {
          if (latest - stamp.at > LOOKBACK_MS) return false;
          latest = Math.max(latest, stamp.at);
        }
      }
      view.bytes = line;
      if (!format.skip?.(view, state, window) && gate(line)) {
        for (const record of format.quick?.(view, state, position) ??
          format.parse(line.toString("utf8"), state, position)) {
          if (position.tail) records.push(record);
          else {
            const said = record.message ?? record.reply ?? record.turn;
            if (said && said.at >= target) return false;
          }
        }
      }
      position.lineIndex++;
      return !tail.retry;
    };

    // Keep an incomplete header line in place until the next chunk arrives.
    let headerEnd = 0;
    let length = 0;
    header: for (;;) {
      if (length === HEADER_BYTES) return;
      if (NodeFS.readSync(fd, buffer, length, PROBE_BYTES, length) !== PROBE_BYTES) return;
      length += PROBE_BYTES;
      const bytes = buffer.subarray(0, length);
      for (let nl = bytes.indexOf(10, headerEnd); nl >= 0; nl = bytes.indexOf(10, headerEnd)) {
        if (!consume(headerEnd, nl)) return;
        headerEnd = nl + 1;
        const action = seek.prepare(state);
        if (action === "scan") return;
        if (action === "ready") break header;
      }
    }
    const header = {
      start: 0,
      next: headerEnd,
      maxAt: latest,
      minOrdered: Infinity,
      maxOrdered: latest,
    };
    const jump = seekOffset(fd, size, buffer, seek, header, target, limit);
    if (jump === undefined || !prefixFits(fd, buffer, jump, limit)) return;

    position.lineIndex = 0;
    position.tail = tail;
    // Keep an unfinished line, but leave counting oversized lines to readTranscript.
    let held = 0;
    for (let offset = jump; offset < size;) {
      if (held === buffer.length) buffer = grow(buffer, shared, limit + 2);
      const count = Math.min(buffer.length - held, size - offset);
      if (NodeFS.readSync(fd, buffer, held, count, offset) !== count) return;
      offset += count;
      const bytes = buffer.subarray(0, held + count);
      let start = 0;
      for (let nl = bytes.indexOf(10, held); nl >= 0; nl = bytes.indexOf(10, start)) {
        if (nl - start > limit || !consume(start, nl)) return;
        start = nl + 1;
      }
      held = bytes.length - start;
      if (held > limit) return;
      if (held && start) bytes.copyWithin(0, start);
    }
    if (held && !consume(0, held)) return;
    if (NodeFS.fstatSync(fd).size === size) return records;
  } catch {
    // Let the ordinary reader handle a read failure, deletion or parse error.
  } finally {
    if (buffer !== shared) buffer.fill(0);
    view.bytes = EMPTY_BUFFER;
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
};

/** Whether `path` is still there, when a read of it failed. */
const exists = (path: string): boolean => {
  try {
    NodeFS.statSync(path);
    return true;
  } catch (error) {
    return !isGone(error);
  }
};

/**
 * Reads the messages written in `[since, until)` from the transcripts of each format, and yields
 * them one session at a time, with the last text the agent wrote in the window and how its last
 * turn in the window ended, where the transcript says so (`SessionMessages.turnEnd`, which also
 * says how to tell a session that waits on the user). A subagent's conversation is a session of
 * its own, marked `child`.
 *
 * What it returns is the text of prompts, notifications, agent replies, and a subagent's brief
 * and result. It is handed to the caller in memory and kept nowhere: the walk reads in this
 * process, with no worker and no cache, writes no file, and zeroes its read buffers before
 * returning. What the caller does with the text is the caller's to answer for. No loadsheet command
 * calls this.
 *
 * **The window is on each line's own timestamp, and two back-to-back windows can miss a line.**
 * loadsheet stores no cursor; the caller keeps its own mark. A harness stamps a line before it
 * writes it, sometimes minutes before, so each of these is in neither `[a, b)` nor `[b, c)`:
 *
 * - a line stamped before `b` that reaches the disk after the first walk read its file;
 * - a file created after the first walk listed its folder, holding lines stamped before `b`;
 * - a last line half-written at the first walk, which skips it, and completed later.
 *
 * So a caller that must not lose a message overlaps its windows: it starts each walk some time
 * before its mark, by as much as it judges a harness may write late, and drops the messages whose
 * `id` it has already seen. Every message and reply has an `id` that is the same in every walk.
 * A line with no timestamp is in no window, however the windows are laid. Whether a message is in
 * the window is decided on its own timestamp alone, after the reader has said what each line is,
 * and nothing a walk returns depends on what an earlier walk read.
 *
 * **Which files are read.** Those last written since an hour before `since`.
 * A file's mtime can sit slightly before the time its last line carries.
 * Large plain files with a known format are sampled to start reading an hour early.
 * This assumes clocks do not move back over an hour between samples. A detected
 * reversal or a record needing earlier state restarts the file from byte zero. Use `minSeekBytes: Infinity` for
 * files with arbitrary timestamp order.
 *
 * **What is not returned.** Text the user types into a tool's dialog sits in that tool's result
 * line, and no tool result is read but a subagent's: the feedback given when denying a
 * permission, an answer to a question the agent asked, the feedback on a rejected plan.
 *
 * **One thread can come back more than once in a walk.** Sessions are grouped per file, so a
 * thread whose messages are in several files is several `SessionMessages`; a caller merges them
 * by `harness`, `thread`, `child` and `agent`. On a `result`, `call` is the call that carried the
 * brief: the `brief` with the same `call`, in the same parent conversation.
 *
 * **A read that fails throws; it never looks like an empty window.** A root that does not exist
 * holds nothing, and so does a file deleted during the walk. A root or folder that cannot be
 * listed, or a listed file that is still there and cannot be read, makes the walk throw an error
 * that names the path and nothing of its content. The caller moves its mark forward only when the
 * walk returns normally. What it returns then is a `MessagesSummary`, which `for await` does not
 * show, so a caller that cares reads the generator's last `value`. Its `skippedLines` counts the
 * lines longer than `maxLineBytes` (64 MB unless told), which are not decoded, a last line with
 * no newline among them; `skipped` says which file's thread each is in, so the caller can hold
 * its mark for that session alone.
 *
 * @experimental The shape may change in any release while it is used by one program.
 */
export async function* readMessages(
  options: ReadMessagesOptions,
): AsyncGenerator<SessionMessages, MessagesSummary, undefined> {
  const since = Number(options.since);
  const until = options.until === undefined ? Date.now() : Number(options.until);
  if (Number.isNaN(since) || Number.isNaN(until)) {
    throw new TypeError("readMessages: since and until must be valid times");
  }
  const maxLineBytes = options.maxLineBytes ?? MAX_LINE_BYTES;
  const minSeekBytes = options.minSeekBytes ?? 1024 * 1024;
  let files = 0;
  let skippedLines = 0;
  const skipped: SkippedLines[] = [];
  let seekBuffer: Buffer | undefined;
  try {
    for (const format of options.formats) {
      const paths = new Map<string, { source: MessageSource | undefined; size: number }>();
      for (const root of format.roots(options.place))
        await listFiles(NodePath.resolve(root), since, paths, format, options.filter);
      let currentPath = "";
      let currentFile: string | undefined;
      const context: {
        readonly place: Place;
        source?: MessageSource;
        readonly file: string;
        lineIndex: number;
      } = {
        place: options.place,
        get file() {
          return (currentFile ??= threadHash(currentPath));
        },
        lineIndex: 0,
      };
      const window: {
        readonly since: number;
        readonly until: number;
        source?: MessageSource;
      } = { since, until };
      const lineFormat: LineFormat<unknown, MessageLine> = {
        markers: format.markers,
        initial: () => format.initial(),
        ...(format.freshInitialState ? { freshInitialState: true } : {}),
        ...(format.quick ? { quick: (line, state) => format.quick!(line, state, context) } : {}),
        ...(format.skip ? { skip: (line, state) => format.skip!(line, state, window) } : {}),
        parse: (line, state, _place, _parentNames, lineIndex = 0) => {
          context.lineIndex = lineIndex;
          return format.parse(line, state, context);
        },
      };
      for (const path of [...paths.keys()].sort()) {
        const { source, size } = paths.get(path)!;
        if (source === undefined) {
          delete context.source;
          delete window.source;
        } else {
          context.source = source;
          window.source = source;
        }
        currentPath = path;
        currentFile = undefined;
        const sought =
          size >= minSeekBytes && canSeek(path, size, maxLineBytes, format)
            ? readTail(
                path,
                size,
                maxLineBytes,
                format,
                context,
                window,
                (seekBuffer ??= Buffer.allocUnsafe(HEADER_BYTES)),
              )
            : undefined;
        const read = sought
          ? { records: sought, tail: [], skippedLines: 0, skippedTail: false }
          : await readTranscript(path, lineFormat, undefined, {
              wipe: true,
              size,
              ...(path.endsWith(".jsonl") && size > HEADER_BYTES
                ? { chunkBytes: HEADER_BYTES }
                : {}),
              maxLineBytes,
              sync: true,
            });
        if (!read) {
          if (exists(path)) throw new Error(`readMessages: cannot read ${path}`);
          continue;
        }
        files += 1;
        const lines = read.skippedLines + (read.skippedTail ? 1 : 0);
        skippedLines += lines;
        if (lines > 0 && source?.thread !== undefined) {
          skipped.push({
            harness: format.harness,
            child: source.child,
            thread: source.thread,
            ...(source.agent === undefined ? {} : { agent: source.agent }),
            lines,
          });
        }
        type MutableSession = { -readonly [K in keyof SessionMessages]: SessionMessages[K] } & {
          messages: Message[];
        };
        const sessions = new Map<string, MutableSession>();
        // The ids of the messages of this file that are in the window. A reader gives two records
        // one id where the harness says they are one message; prefer a non-fallback in the window.
        const handed = new Set<string>();
        // An unterminated last line that parses is whole; one that does not gives no record.
        const records = read.tail.length === 0 ? read.records : [...read.records, ...read.tail];
        let primary: Set<string> | undefined;
        for (let i = 0; i < records.length; i += 1) {
          if (records[i]!.fallback) {
            primary = new Set<string>();
            for (let j = 0; j < records.length; j += 1) {
              const { message, fallback } = records[j]!;
              if (!fallback && message !== undefined && message.at >= since && message.at < until) {
                primary.add(message.id);
              }
            }
            break;
          }
        }
        let lastChild = false;
        let lastThread: string | undefined;
        let lastAgent: string | undefined;
        let lastSession: MutableSession | undefined;
        for (let i = 0; i < records.length; i += 1) {
          const line = records[i]!;
          const said = line.message ?? line.reply ?? line.turn;
          if (said === undefined || !(said.at >= since && said.at < until)) continue;
          if (line.message !== undefined) {
            if (handed.has(line.message.id) || (line.fallback && primary?.has(line.message.id)))
              continue;
            handed.add(line.message.id);
          }
          const { child } = line;
          const thread = line.thread ?? UNKNOWN;
          const agent = child ? line.agent : undefined;
          let session: MutableSession | undefined;
          if (
            lastSession !== undefined &&
            child === lastChild &&
            thread === lastThread &&
            agent === lastAgent
          ) {
            session = lastSession;
          } else {
            const key = `${child ? "1" : "0"}\u0000${thread.length}:${thread}\u0000${agent === undefined ? "0" : `1:${agent}`}`;
            session = sessions.get(key);
            if (session === undefined) {
              session = {
                harness: format.harness,
                via: line.via,
                project: line.project,
                child,
                thread,
                ...(agent === undefined ? {} : { agent }),
                messages: [],
              };
              sessions.set(key, session);
            }
            lastChild = child;
            lastThread = thread;
            lastAgent = agent;
            lastSession = session;
          }
          if (line.message !== undefined) session.messages.push(line.message);
          else if (line.reply !== undefined) session.lastReply = line.reply;
          else if (line.turn !== undefined) {
            session.turnAt = line.turn.at;
            if (line.turn.state === "open") delete session.turnEnd;
            else session.turnEnd = { at: line.turn.at, how: line.turn.state };
          }
        }
        yield* sessions.values();
      }
    }
    return { files, skippedLines, skipped };
  } finally {
    seekBuffer?.fill(0);
  }
}

/**
 * One SELECT on the SQLite database at `path`, for a lookup a caller joins to the walk. It follows
 * the walk's rule: a database that is not there holds no rows, and one that is there and cannot
 * be opened or queried throws an error that names the path. The database is opened read-only, as
 * a scan opens a store (`querySqlite`), so no file appears beside it and nothing is written.
 *
 * @experimental
 */
export const readDatabase = async (
  path: string,
  query: string,
  params: Record<string, string | number> = {},
): Promise<StoreRow[]> => {
  const rows = await querySqlite(path, query, params, { selectOnly: true });
  if (rows === "unread") throw new Error(`readDatabase: cannot read ${path}`);
  return rows === "missing" ? [] : rows;
};
