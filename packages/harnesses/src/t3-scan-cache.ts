// Decoding and merging adapted from T3 Code (vite-hub/t3code, apps/server/src/usage/
// usageScanCache.ts and usageAggregation.ts), MIT License, Copyright (c) 2026 T3 Tools Inc.
//
// T3 Code's usage cache, `~/.t3/userdata/usage-scan-cache-v<N>.json`: T3's own reading of each
// transcript file it scanned, one entry per file, kept after the file is deleted. Its root is
// `{ files: { <absolute path>: { p, r, t, ... } }, version, models, sessions }`; `p` is the
// provider, and `r` and `t` (the unterminated tail, which T3 counts too) are records:
//
//   [timestampMs, modelIndex, sessionIndex, uncachedInput, cachedInput, cacheCreation, output,
//    reasoning, dedupeKey, reportedCostUsd, speed, rateModelIndex?, unresolvedServiceTierTurnId?,
//    cacheCreation1h?, modelCalls?]
//
// T3 keeps the same record layout in v17 and v18 (v18 re-reads Grok's files only); any other
// version throws, so that the store reading it is listed as unread rather than guessed at.
//
// `reduceScanCache` keeps the files of one provider that no listed transcript file holds, and sums
// their records per session, file kind, UTC day and model, with the seconds of work before each
// record (`activeGap` between the file's records in time order). A file counts from its own transcript
// when this scan listed it, else from the cache: a session whose main transcript is gone and whose
// subagents' remain takes its main conversation from here and its subagents from theirs. T3 counts a dedupe key once
// across every file, since Claude copies a session's requests into the transcript that resumes
// it: copies keep each counter's maximum, in the first copy's file. A key a listed transcript
// also holds counts there, so its copies here are dropped. The rows hold session ids and the
// project folder's name, so they are bound into a store's query and never reach a Fact.
import { activeGap, type StoreRow } from "@loadsheet/kit";
import type { Day } from "@loadsheet/schema";
import { claudeSessionId } from "./claude-code-names.ts";
import { codexSessionId } from "./codex-transcripts.ts";
import { count } from "./store-facts.ts";
import {
  eachKey,
  indexScanCache,
  keyHash,
  parseRecords,
  type CacheIndex,
  type Records,
} from "./t3-scan-cache-bytes.ts";

/** Daily token totals, hourly request counts, or a conversation start. */
export interface ScanCacheRow {
  /** The session id: the main transcript's name, which `$native` holds when it is listed. */
  readonly s: string;
  /** 1 for a subagent's file. */
  readonly sub: 0 | 1;
  /** The project folder the harness filed the transcript under, such as Claude's `-home-me-app`. */
  readonly dir: string;
  readonly day: Day;
  /** Only on a row holding requests by UTC hour, separate from the daily token totals. */
  readonly hour?: number;
  /** Only on the row that says a file is a conversation: its first request's day is `day`. */
  readonly start?: 1;
  readonly model?: string;
  /** Uncached input. */
  readonly u?: number;
  /** Read from the cache. */
  readonly c?: number;
  /** Written to the cache, of which `w1h` for an hour and `rw` again within the hour. */
  readonly w?: number;
  readonly w1h?: number;
  readonly rw?: number;
  /** Output, reasoning included. */
  readonly o?: number;
  readonly r?: number;
  /** Requests. */
  readonly n?: number;
  /** Seconds of work before the requests. */
  readonly a?: number;
}

/** SQL that selects `fields` of a JSON cache row `value` as columns of the same names. */
export const cachedColumns = (fields: readonly (keyof ScanCacheRow)[]) =>
  fields.map((field) => `json_extract(value, '$.${field}') AS ${field}`).join(", ");

/** The cache rows without any enrichment from a companion database. */
export const standaloneCacheRows = (value: unknown, sinceMs: number): StoreRow[] => {
  if (!Array.isArray(value)) return [];
  const since = new Date(sinceMs).toISOString().slice(0, 10);
  return (value as ScanCacheRow[]) // `value` is what reduceScanCache returned, as `read` gave it.
    .filter(({ day }) => day >= since)
    .map((row) => ({
      kind: row.start ? "thread" : row.hour === undefined ? "cached" : "hour",
      at: row.day,
      hour: row.hour ?? null,
      subagent: row.sub,
      model: row.model ?? null,
      input: row.u ?? null,
      cacheRead: row.c ?? null,
      cacheWrite: row.w ?? null,
      cacheWrite1h: row.w1h ?? null,
      cacheRewrite: row.rw ?? null,
      output: row.o ?? null,
      reasoning: row.r ?? null,
      requests: row.n ?? null,
      active: row.a ?? null,
      threadId: row.s,
    }));
};

/** Where a file's records go: its session, whether it is a subagent's, and its project folder. */
export interface CacheFile {
  /** The file's id as the harness's `sessionId` names its transcript, which `native` holds when listed. */
  readonly id: string;
  readonly session: string;
  readonly subagent: boolean;
  readonly dir: string;
}

export interface ScanCacheOptions {
  /** T3's provider id, such as `claude`. */
  readonly provider: string;
  /** A file's session, or undefined to leave it out. */
  readonly file: (path: string) => CacheFile | undefined;
  /** The ids of the transcript files this scan listed, which count from their transcripts. */
  readonly native: ReadonlySet<string>;
  /**
   * Whether a request's 5-minute cache write is counted again as `rw` when it comes 5 to 60
   * minutes after the file's previous request on the same model, as Claude Code's reader does.
   */
  readonly rewrites?: boolean;
  readonly hours?: boolean;
}

interface Usage {
  at: number;
  model: string;
  key: string | undefined;
  u: number;
  c: number;
  w: number;
  w1h: number;
  o: number;
  r: number;
  n: number;
  rw: number;
  /** Seconds of work since the file's previous record. */
  a: number;
  file: CacheFile;
}

const COUNTERS = ["u", "c", "w", "w1h", "rw", "o", "r", "n"] as const;
type Counter = (typeof COUNTERS)[number];
const usageSignature = (record: Usage) =>
  JSON.stringify([record.at, record.model, ...COUNTERS.map((counter) => record[counter])]);
const zero = () => ({ u: 0, c: 0, w: 0, w1h: 0, rw: 0, o: 0, r: 0, n: 0, a: 0 });
type Sum = Pick<ScanCacheRow, "s" | "sub" | "dir" | "day" | "model"> &
  Record<Counter | "a", number>;

const REWRITE_MINUTES = [5, 60] as const;
const MINUTE_MS = 60_000;
/** Claude Code's model for local placeholders that never reached the API; T3 drops them. */
const SYNTHETIC = "<synthetic>";

/** A record as T3 decodes it, or undefined for one it would reject. */
const decode = (
  row: unknown,
  models: readonly unknown[],
  file: CacheFile,
  provider: string,
): Usage | undefined => {
  if (!Array.isArray(row) || row.length < 11) return undefined;
  const fields: readonly unknown[] = row;
  const [at, modelIndex, , u, c, w, o, r, key, , , , , w1h, calls] = fields;
  const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
  if (typeof at !== "number" || !Number.isFinite(at) || typeof model !== "string") return undefined;
  if (provider === "claude" && model === SYNTHETIC) return undefined;
  return {
    at,
    model,
    key: typeof key === "string" ? key : undefined,
    u: count(u),
    c: count(c),
    w: count(w),
    w1h: count(w1h),
    o: count(o),
    r: count(r),
    n: calls === undefined ? 1 : count(calls),
    rw: 0,
    a: 0,
    file,
  };
};

/** T3's `mergeUsageCopies`: each counter's maximum, in the held copy's place. */
const merge = (held: Usage, copy: Usage) => {
  held.u = Math.max(held.u, copy.u);
  held.c = Math.max(held.c, copy.c);
  held.w = Math.max(held.w, copy.w);
  held.w1h = Math.max(held.w1h, copy.w1h);
  held.o = Math.max(held.o, copy.o);
  held.r = Math.max(held.r, copy.r);
  held.n = Math.max(held.n, copy.n);
};

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** T3 Code's usage cache as `openScanCache` opened it: its bytes and where its parts sit. */
export interface OpenedScanCache {
  readonly bytes: Uint8Array;
  readonly index: CacheIndex;
}

/**
 * Opens the cache from its bytes, for kit to run once per scan however many stores read it; throws
 * where the bytes are not one JSON object.
 */
export const openScanCache = (bytes: Uint8Array): OpenedScanCache => ({
  bytes,
  index: indexScanCache(bytes),
});

/** The cache versions whose records this reads. */
const VERSIONS: readonly unknown[] = [17, 18];

/** A file's records in time order, each with its seconds of work and, when asked, its rewrite. */
const fileRecords = (
  bytes: Uint8Array,
  spans: readonly (Records | undefined)[],
  file: CacheFile,
  models: readonly unknown[],
  options: ScanCacheOptions,
): Usage[] => {
  const records: Usage[] = [];
  for (const span of spans) {
    if (!span) continue;
    for (const row of parseRecords(bytes, span)) {
      const record = decode(row, models, file, options.provider);
      if (record) records.push(record);
    }
  }
  records.sort((a, b) => a.at - b.at);
  let previous: number | undefined;
  for (const record of records) {
    record.a = activeGap(previous, record.at);
    previous = record.at;
  }
  if (options.rewrites) {
    let minute: number | undefined;
    let model: string | undefined;
    for (const record of records) {
      const now = Math.floor(record.at / MINUTE_MS);
      const gap = minute === undefined ? -1 : now - minute;
      if (record.model === model && gap >= REWRITE_MINUTES[0] && gap < REWRITE_MINUTES[1]) {
        record.rw = Math.max(0, record.w - record.w1h);
      }
      minute = now;
      model = record.model;
    }
  }
  return records;
};

/**
 * The records of the files gone from this scan, each copy counted once: a keyed record merged into
 * its first copy, and an unkeyed one of a copied Codex thread only past the times an earlier file
 * of it holds it. With each file's first record, or each Codex thread's, which marks its start.
 */
const countOnce = (gone: Usage[][], options: ScanCacheOptions) => {
  // The first copy of a key holds it, so the earliest file is where a copied request counts.
  gone.sort((a, b) => a[0]!.at - b[0]!.at);
  const held = new Map<string, Usage>();
  const kept: Usage[] = [];
  const starts = new Map<CacheFile | string, Usage>();
  const copiedThreads = new Map<string, Map<string, number>>();
  for (const records of gone) {
    const first = records[0]!;
    const id = options.provider === "codex" ? first.file.session : first.file;
    if (!starts.has(id)) starts.set(id, first);
    else if (typeof id === "string" && !copiedThreads.has(id)) copiedThreads.set(id, new Map());
  }
  for (const records of gone) {
    const maxOccurrences = copiedThreads.get(records[0]!.file.session);
    const occurrences = maxOccurrences && new Map<string, number>();
    for (const record of records) {
      if (record.key === undefined) {
        if (maxOccurrences && occurrences) {
          const signature = usageSignature(record);
          const times = (occurrences.get(signature) ?? 0) + 1;
          occurrences.set(signature, times);
          if (times <= (maxOccurrences.get(signature) ?? 0)) continue;
          maxOccurrences.set(signature, times);
        }
        kept.push(record);
        continue;
      }
      const first = held.get(record.key);
      if (first) merge(first, record);
      else held.set(record.key, record);
    }
  }
  return { held, kept, starts: starts.values() };
};

interface FilePlace {
  readonly sums: Map<number, Map<string, Sum>>;
  readonly hours: Map<number, Omit<ScanCacheRow, "n"> & { n: number }>;
}

/** `records` as rows per file place, UTC day and model, by hour when asked; and a row per start. */
const sumRows = (
  records: Iterable<Usage>,
  starts: Iterable<Usage>,
  options: ScanCacheOptions,
): ScanCacheRow[] => {
  // Records are summed per file place (session, kind and folder), then UTC day and model; each
  // part is looked up as a number or a string already hashed, and each day string made once.
  const days = new Map<number, Day>();
  const utcDay = (dayNumber: number, ms: number): Day => {
    let day = days.get(dayNumber);
    if (day === undefined) {
      day = new Date(ms).toISOString().slice(0, 10);
      days.set(dayNumber, day);
    }
    return day;
  };
  const byFile = new Map<CacheFile, FilePlace>();
  const byPlace = new Map<string, FilePlace>();
  const sums: Sum[] = [];
  const hours: (Omit<ScanCacheRow, "n"> & { n: number })[] = [];
  for (const record of records) {
    const { file } = record;
    const { session, subagent, dir } = file;
    let place = byFile.get(file);
    if (!place) {
      const id = JSON.stringify([session, subagent, dir]);
      place = byPlace.get(id);
      if (!place) {
        place = { sums: new Map(), hours: new Map() };
        byPlace.set(id, place);
      }
      byFile.set(file, place);
    }
    // Date truncates a fractional time toward zero.
    const time = Math.trunc(record.at);
    const dayNumber = Math.floor(time / DAY_MS);
    const day = utcDay(dayNumber, time);
    let models = place.sums.get(dayNumber);
    if (!models) {
      models = new Map();
      place.sums.set(dayNumber, models);
    }
    let sum = models.get(record.model);
    if (!sum) {
      sum = { s: session, sub: subagent ? 1 : 0, dir, day, model: record.model, ...zero() };
      models.set(record.model, sum);
      sums.push(sum);
    }
    for (const counter of COUNTERS) sum[counter] += record[counter];
    if (options.hours && record.n > 0) {
      const hour = Math.floor((time - dayNumber * DAY_MS) / HOUR_MS);
      const existing = place.hours.get(dayNumber * 24 + hour);
      if (existing) existing.n += record.n;
      else {
        const row = { s: session, sub: subagent ? 1 : 0, dir, day, hour, n: record.n } as const;
        place.hours.set(dayNumber * 24 + hour, row);
        hours.push(row);
      }
    }
    sum.a += record.a;
  }
  const rows: ScanCacheRow[] = [...sums, ...hours];
  for (const { file, at } of starts) {
    const time = Math.trunc(at);
    rows.push({
      s: file.session,
      sub: file.subagent ? 1 : 0,
      dir: file.dir,
      day: utcDay(Math.floor(time / DAY_MS), time),
      start: 1,
    });
  }
  return rows;
};

/**
 * The provider's files in T3 Code's usage cache that this scan did not list, as rows per session,
 * file kind, day and model, plus one `start` row per Codex thread or Claude file. It parses only the
 * records of the files it counts, one file at a time; of a listed file it reads only the keys the
 * index holds. A record it cannot read gives no rows; a document of another version or shape throws.
 */
export const reduceScanCache = (
  { bytes, index }: OpenedScanCache,
  options: ScanCacheOptions,
): ScanCacheRow[] => {
  const { version, models, entries } = index;
  if (!VERSIONS.includes(version)) throw new Error("not a T3 Code usage cache of a known version");
  if (!entries || !Array.isArray(models)) throw new Error("not a T3 Code usage cache");
  const gone: Usage[][] = [];
  const listed: Records[] = [];
  for (const entry of entries) {
    if (entry.provider !== options.provider) continue;
    const file = options.file(entry.path);
    if (!file) continue;
    if (options.native.has(file.id)) {
      if (entry.r) listed.push(entry.r);
      if (entry.t) listed.push(entry.t);
      continue;
    }
    const records = fileRecords(bytes, [entry.r, entry.t], file, models, options);
    if (records.length > 0) gone.push(records);
  }

  const { held, kept, starts } = countOnce(gone, options);
  if (held.size > 0) {
    const wanted = new Set<number>();
    for (const key of held.keys()) wanted.add(keyHash(key));
    const drop = (key: string) => held.delete(key);
    for (const records of listed) eachKey(bytes, index, records, wanted, drop);
  }
  return sumRows([...kept, ...held.values()], starts, options);
};

const CLAUDE_FILE = /\/projects\/([^/]+)\/([^/]+?)(?:\.jsonl|(\/subagents\/.+\.jsonl))$/u;

/**
 * A Claude Code transcript's session: `projects/<folder>/<session>.jsonl` is its main
 * conversation, and every file under `projects/<folder>/<session>/subagents/` one of its subagents'.
 */
export const claudeCacheFile = (path: string): CacheFile | undefined => {
  const match = CLAUDE_FILE.exec(path);
  const id = claudeSessionId(path);
  if (!match || !id) return undefined;
  return { id, session: match[2]!, subagent: match[3] !== undefined, dir: match[1]! };
};

/** A Codex rollout's thread, by the id in its name; the cache keeps no project folder for it. */
export const codexCacheFile = (path: string): CacheFile | undefined => {
  const id = codexSessionId(path);
  return id ? { id, session: id, subagent: false, dir: "" } : undefined;
};

/** T3 Code's usage cache, the newest version in its data folder. */
export const t3ScanCachePath = (home: string) => ({
  dir: `${home}/.t3/userdata`,
  pattern: /^usage-scan-cache-v(\d+)\.json$/u,
});
