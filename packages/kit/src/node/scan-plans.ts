// Each harness's transcript files sorted into those the cache holds and those to read, and the reads.
import { readFile } from "node:fs/promises";
import type { Day, Usage, UsageTurnCell } from "@loadsheet/schema";
import { TURN_LENGTH_SECONDS } from "@loadsheet/schema/helpers";
import { LATER, sortedSections, Tuple, type Section } from "./cache-tally-sections.ts";
import {
  foldFacts,
  threadHash,
  type MachineReader,
  type Place,
  type Tally,
  type TranscriptFormat,
  type UsageAgentFact,
} from "../index.ts";
import { withVia } from "../fold.ts";
import { Accumulator, type QueryMode } from "../sum.ts";
import {
  openCache,
  KeptEntries,
  type CachedFile,
  type HarnessCache,
  type PreserveEntries,
  type SidecarEntry,
} from "./cache.ts";
import { Malformed, StringTable } from "./cache-table.ts";
import {
  addTally,
  mergeRollupTallies,
  decodeTally,
  encodeTally,
  openTally,
  type EncodedTally,
  type MetadataOrders,
} from "./cache-tally.ts";
import { limiter } from "./limit.ts";
import {
  listTranscriptFiles,
  statSidecars,
  parentFile,
  sameAnswers,
  type ParentContext,
  type ParentFile,
  type SidecarInfo,
  type TranscriptFile,
} from "./reader.ts";
import {
  bitAt,
  encodeTier,
  drivenByThreadDigest,
  externalParentsDigest,
  manifestDigest,
  readRollup,
  rollupKey,
  rollupSalt,
  writeRollup,
  type RollupBody,
  type RollupData,
  type RollupHeader,
  type RollupTierNumber,
} from "./rollup.ts";
import type { ScanProgress } from "./scan.ts";
import {
  readParentNames,
  readTranscriptTally,
  type TranscriptJob,
  type TranscriptPool,
} from "./workers.ts";

/** Bytes read between checkpoints of the cache: about what an interrupted run reads again. */
const CHECKPOINT_BYTES = 32 * 1024 * 1024;
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_TALLY: Tally = { sessions: [], cells: [], versions: [] };

/** Whether any activity run in `tally` straddles `[startSec, endSec)` boundaries. */
const hasStraddlingActivity = (tally: EncodedTally, startSec: number, endSec: number): boolean => {
  for (let i = 0; i < LATER.length; i++) {
    const section = LATER[i]!;
    if (section.fields.length !== 9) continue;
    const flat = tally[i + 2] as readonly number[];
    for (let i = 0; i + 8 < flat.length; i += 9) {
      const first = flat[i + 6]!;
      const last = flat[i + 7]!;
      if ((first < startSec && last >= startSec) || (first < endSec && last >= endSec)) {
        return true;
      }
    }
  }
  return false;
};

/** Runs `task` on every item, at most `limit` at a time. */
const eachLimited = async <T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> => {
  const limited = limiter(limit);
  await Promise.all(items.map((item) => limited(() => task(item))));
};

/** Every transcript file under `roots` changed since `sinceMs`, each once, with overlapped sidecar stats. */
const transcriptFiles = async (
  roots: readonly string[],
  sinceMs: number,
  { sidecar, shouldDescend }: TranscriptFormat<unknown>,
  deferSidecars = false,
): Promise<{ files: TranscriptFile[]; sidecars: Map<string, SidecarInfo> }> => {
  const listed = await Promise.all(
    roots.map((root) =>
      listTranscriptFiles(
        root,
        sinceMs,
        !deferSidecars && sidecar ? (file) => sidecar.path(file) : undefined,
        shouldDescend,
      ),
    ),
  );
  if (listed.length === 1) return { files: listed[0]!.files, sidecars: listed[0]!.sidecars };
  const files = new Map<string, TranscriptFile>();
  const sidecars = new Map<string, SidecarInfo>();
  for (const { files: found, sidecars: foundSidecars } of listed) {
    for (const file of found) {
      files.set(file.path, file);
      const info = foundSidecars.get(file.path);
      if (info) sidecars.set(file.path, info);
      else sidecars.delete(file.path);
    }
  }
  return { files: [...files.values()], sidecars };
};

/**
 * The files changed since `sinceMs` and the older ones of their sessions, such as a subagent's
 * parent. A file whose path names no session may continue any, so it is always one of them.
 */
const sessionsSince = (
  files: readonly TranscriptFile[],
  sinceMs: number,
  machine: MachineReader<unknown>,
): TranscriptFile[] => {
  const sessionOf = ({ path }: TranscriptFile) =>
    machine.sessionId?.(path.replace(/\.zst$/u, ""))?.split("/", 1)[0];
  const changed = new Set(files.filter((file) => file.mtimeMs >= sinceMs).map(sessionOf));
  return files.filter((file) => {
    const session = sessionOf(file);
    return session === undefined || changed.has(session);
  });
};

interface MergeTier {
  readonly tally: EncodedTally;
  readonly strings: readonly string[];
  readonly orders: MetadataOrders;
  readonly sidecar?: EncodedTally | undefined;
  readonly old: boolean;
}

const sortedSet = new Set(Object.values(sortedSections));
const sortedWithSidecarsSet = new Set(
  [...sortedSet].filter((s) => s !== sortedSections.agents && s !== sortedSections.openers),
);

/**
 * N-way merge of 2 or 3 already-sorted rollup tiers without rebuilding hash maps or re-sorting.
 * Delegates the 2-tier (old + recent) case directly to `mergeRollupTallies`.
 * @internal
 */
export const mergeSortedTiers = (sum: Accumulator, tiers: readonly MergeTier[]): Tally => {
  if (tiers.length === 2 && tiers[0]!.old && !tiers[1]!.old) {
    return mergeRollupTallies(sum, tiers[0]!, tiers[1]!);
  }
  const hasSidecar = tiers.some((t) => t.sidecar !== undefined);
  const sections = hasSidecar ? sortedWithSidecarsSet : sortedSet;
  for (const tier of tiers)
    addTally(sum, tier.tally, tier.strings, tier.old, tier.orders, sections);
  if (hasSidecar) {
    sum.order = Number.MAX_SAFE_INTEGER;
    for (const tier of tiers) if (tier.sidecar) addTally(sum, tier.sidecar, tier.strings, true);
  }
  const rest = sum.result();
  const usage: Usage = rest.usage ?? { sessions: [], tokens: [] };
  let hasUsage = !!rest.usage;
  const merge = <T>(section: Section, make: (row: Tuple) => T): T[] => {
    const index = LATER.indexOf(section) + 2;
    const { metadataKind: kind, refCount } = section;
    const keys = kind ? refCount - 1 : refCount;
    const hour = section === sortedSections.usageHours;
    const stride = section.fields.length;
    const prefix = refCount + Number(hour);
    const cursors: Tuple[] = [];
    const orders: (readonly number[] | undefined)[] = [];
    for (const tier of tiers) {
      const flat = tier.tally[index] as readonly number[];
      if (flat.length > 0) {
        cursors.push(new Tuple(flat, tier.strings));
        orders.push(kind ? tier.orders[kind] : undefined);
      }
    }
    if (cursors.length === 0) return [];
    const out: T[] = [];
    if (cursors.length === 1) {
      const only = cursors[0]!;
      for (; only.start < only.flat.length; only.start += stride) {
        if (kind || sum.keepUsage(only.text(0))) out.push(make(only));
      }
      if (out.length && section !== sortedSections.listedSkills) hasUsage = true;
      return out;
    }
    const compare = (a: Tuple, b: Tuple): number => {
      for (let i = 0; i < keys; i += 1) {
        const left = a.text(i);
        const right = b.text(i);
        if (left !== right) return left < right ? -1 : 1;
      }
      return hour ? a.at(refCount) - b.at(refCount) : 0;
    };
    const totals: number[] = [];
    const joined = cursors.map((cursor) => new Tuple(totals, cursor.strings));
    const matched: number[] = [];
    for (;;) {
      let bestIdx = -1;
      matched.length = 0;
      for (let i = 0; i < cursors.length; i += 1) {
        const cur = cursors[i]!;
        if (cur.start >= cur.flat.length) continue;
        if (bestIdx === -1) {
          bestIdx = i;
          matched.push(i);
        } else {
          const cmp = compare(cur, cursors[bestIdx]!);
          if (cmp < 0) {
            bestIdx = i;
            matched.length = 0;
            matched.push(i);
          } else if (cmp === 0) {
            matched.push(i);
          }
        }
      }
      if (bestIdx === -1) break;
      let row: Tuple;
      if (matched.length === 1) {
        row = cursors[bestIdx]!;
      } else if (kind) {
        let winIdx = matched[0]!;
        let winOrder = orders[winIdx]![cursors[winIdx]!.start / stride]!;
        for (let m = 1; m < matched.length; m += 1) {
          const idx = matched[m]!;
          const ord = orders[idx]![cursors[idx]!.start / stride]!;
          if (ord >= winOrder) {
            winOrder = ord;
            winIdx = idx;
          }
        }
        row = cursors[winIdx]!;
      } else {
        const firstIdx = matched[0]!;
        const first = cursors[firstIdx]!;
        for (let k = 0; k < prefix; k += 1) totals[k] = first.at(k);
        for (let k = prefix; k < stride; k += 1) {
          let acc = first.at(k);
          for (let m = 1; m < matched.length; m += 1) acc += cursors[matched[m]!]!.at(k);
          totals[k] = acc;
        }
        row = joined[firstIdx]!;
      }
      if (kind || sum.keepUsage(row.text(0))) out.push(make(row));
      for (let m = 0; m < matched.length; m += 1) cursors[matched[m]!]!.start += stride;
    }
    if (out.length && section !== sortedSections.listedSkills) hasUsage = true;
    return out;
  };
  const s = sortedSections;
  usage.sessions = merge(s.usageSessions, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    via: r.text(2),
    project: r.text(3),
    thread: r.thread(4),
    sessions: r.at(5),
    compacted: r.at(6),
    compactions: r.at(7),
    manualCompactions: r.at(8),
    ...(r.at(9) ? { spoke: r.at(9) } : {}),
    ...(r.at(10) ? { yelled: r.at(10) } : {}),
  }));
  usage.tokens = merge(s.usageTokens, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    via: r.text(2),
    project: r.text(3),
    thread: r.thread(4),
    model: r.text(5),
    requests: r.at(6),
    input: r.at(7),
    output: r.at(8),
    reasoning: r.at(9),
    cacheRead: r.at(10),
    cacheWrite: r.at(11),
    cacheWrite5m: r.at(12),
    cacheWrite1h: r.at(13),
    cacheRewrite: r.at(14),
    ...(r.at(15) ? { activeSeconds: r.at(15) } : {}),
    ...(r.at(16) ? { unsplit: r.at(16) } : {}),
  }));
  const turns = merge(s.usageTurns, (r) => {
    const cell: UsageTurnCell = {
      day: r.text(0),
      harness: r.text(1),
      via: r.text(2),
      project: r.text(3),
      thread: r.thread(4),
      turns: r.at(5),
      interrupted: r.at(6),
      timed: r.at(7),
      durationMs: r.at(8),
      toolCalls: r.at(9),
      withSubagents: r.at(10),
    };
    if (r.at(11)) cell.spoke = r.at(11);
    if (r.at(12)) cell.yelled = r.at(12);
    if (r.at(13)) cell.shouted = r.at(13);
    if (r.at(14)) cell.swore = r.at(14);
    if (r.at(15)) cell.thanked = r.at(15);
    for (let i = 0; i < TURN_LENGTH_SECONDS.length; i += 1) {
      if (r.at(16 + i)) {
        cell.longer = TURN_LENGTH_SECONDS.map((_, k) => r.at(16 + k));
        break;
      }
    }
    return cell;
  });
  if (turns.length) usage.turns = turns;
  const hours = merge(s.usageHours, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    thread: r.thread(2),
    hour: r.at(3),
    requests: r.at(4),
    turns: r.at(5),
    ...(r.at(6) ? { activeSeconds: r.at(6) } : {}),
  }));
  if (hours.length) usage.hours = hours;
  const tools = merge(s.usageTools, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    thread: r.thread(2),
    tool: r.text(3),
    calls: r.at(4),
    ...(r.at(5) ? { unattributedMcp: r.at(5) } : {}),
  }));
  if (tools.length) usage.tools = tools;
  const skills = merge(s.usageSkills, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    via: r.text(2),
    project: r.text(3),
    thread: r.thread(4),
    item: r.text(5),
    calls: r.at(6),
  }));
  if (skills.length) usage.skills = skills;
  const threads = merge(s.usageThreads, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    via: r.text(2),
    project: r.text(3),
    id: r.text(4),
    requests: r.at(5),
    tokens: r.at(6),
  }));
  if (threads.length) usage.threads = threads;
  const titles = merge(s.titles, (r) => ({ harness: r.text(0), id: r.text(1), title: r.text(2) }));
  if (titles.length) usage.titles = titles;
  if (sections.has(s.agents)) {
    const agents = merge(s.agents, (r) => ({
      harness: r.text(0),
      id: r.text(1),
      agent: r.text(2),
      type: r.text(3),
    }));
    if (agents.length) usage.agents = agents;
    const nodes = merge(s.openers, (r) => ({
      harness: r.text(0),
      id: r.text(1),
      agent: r.text(2),
      parent: r.text(3),
    }));
    if (nodes.length) usage.agentTree = nodes;
  }
  const listedSkills = merge(s.listedSkills, (r) => ({ day: r.text(0), item: r.text(1) }));
  return {
    ...rest,
    ...(hasUsage ? { usage } : {}),
    ...(listedSkills.length ? { listedSkills } : {}),
  };
};

/** One rollup tier being accumulated during a cold or missed-tier scan. */
interface TierBuilder {
  readonly tier: RollupTierNumber;
  readonly baseFiles: readonly TranscriptFile[];
  readonly baseIndex: ReadonlyMap<string, number>;
  readonly primary: Accumulator;
  readonly drivenSums: Map<string, Accumulator>;
  readonly hasSessions: boolean[];
  readonly skipped: Set<number>;
  readonly fallbackDeps: Map<string, boolean>;
  readonly externalParentStamps: readonly (readonly [string, string])[];
  readonly sidecarFacts: Map<string, UsageAgentFact>;
  readonly activityFloor: number | null;
  built?: {
    tally: Tally;
    sidecar: Tally | undefined;
    skippedSidecars: UsageAgentFact[];
    metaOrders: MetadataOrders;
    input: RollupData | undefined;
  };
}

/** One rollup tier that hit on disk and is replayed without opening `.cache`. */
interface TierHit {
  readonly header: RollupHeader;
  readonly body: RollupBody;
  readonly globalOrders: Int32Array | undefined;
  readonly candidates: readonly TranscriptFile[];
  readonly skipped: readonly TranscriptFile[];
  readonly externalParentPaths: readonly string[];
}

/** A transcript file the cache does not hold as it is, and the bytes of it to read. */
interface ToRead {
  readonly file: TranscriptFile;
  readonly parentContext?: ParentContext;
  readonly id?: string;
  readonly key?: string;
  readonly resume?: CachedFile;
  readonly bytes: number;
  /** The file's place in the listing, which settles which of two readings of a title wins. */
  readonly order: number;
  /** Last changed before the window: it counts towards usage only. */
  readonly old: boolean;
  /** The via of the driver that drove its session, which its tallies count under. */
  readonly via?: string;
  /** Set for a parent transcript: called with the names its read gives its subagents. */
  readonly asParent?: (context: ParentContext) => void;
  /** Which rollup tier builder owns this file, when building a rollup. */
  readonly builder?: TierBuilder;
  readonly baseIdx?: number;
}

/** A subagent's transcript, sorted once the parent it waits on has been read. */
interface Waiting {
  readonly file: TranscriptFile;
  readonly context: Promise<ParentContext>;
  /** The bytes it reads if its cache entry still holds, to size the pool by. */
  readonly bytes: number;
  /** The parent transcript path this subagent waits on. */
  readonly parent: string;
}

/** A parent transcript not among the files to sort, read for its names alone. */
interface ParentRead {
  readonly source: string;
  readonly found: ParentFile;
  readonly done: (context: ParentContext) => void;
}

/** One harness's transcript files: the cache, what it holds unchanged, and what to read. */
export interface TranscriptPlan {
  readonly harness: string;
  readonly format: TranscriptFormat<unknown>;
  readonly queries: QueryMode;
  readonly listed: ReadonlySet<string>;
  readonly drivenByThread: ReadonlyMap<string, string>;
  readonly cache: HarnessCache | undefined;
  /** Whether every transcript was listed, so the cache forgets the files that are not `kept`. */
  readonly whole: boolean;
  readonly kept: Map<string, CachedFile>;
  readonly keptParents: Map<string, ParentContext>;
  readonly keptSidecars: Map<string, SidecarEntry>;
  readonly cachedCount: number;
  readonly toRead: ToRead[];
  /** Subagents' transcripts whose parent is read in this scan, sorted once it has been. */
  readonly waiting: Waiting[];
  readonly parentReads: ParentRead[];
  /** Sorts `file` once its parent's context is known: kept from the cache, or returned to read. */
  readonly sort: (
    file: TranscriptFile,
    parentContext: ParentContext | undefined,
  ) => ToRead | undefined;
  /**
   * The native session ids of successfully read files, for the stores that skip them. They stay in
   * memory: never in a Scan or the cache.
   */
  readonly ids: Set<string>;
  readonly idsWithSessions: Set<string>;
  /** Bytes of the files the cache holds unchanged, and of the parts of others it holds. */
  readonly cachedBytes: number;
  /** Primary accumulator (undriven files + shared metadata) when not using tier builders, else extra files. */
  readonly primary: Accumulator;
  readonly drivenSums: Map<string, Accumulator>;
  readonly sidecar: Tally | undefined;
  /** Returns the Accumulator to fold a freshly read file into, setting its `order`. */
  readonly targetFor: (read: ToRead, unterminated: boolean) => { sum: Accumulator; order: number };
  /** Marks a freshly read file as skipped from its tier builder (unterminated tail or unreadable). */
  readonly markSkipped: (read: ToRead) => void;
  /** Records `hasSessions` and `threadFallback` dependencies for a freshly read file in its tier builder. */
  readonly noteRead: (read: ToRead, hasSessions: boolean, state: unknown) => void;
  /** Finalizes the plan into one folded Tally. */
  readonly finalize: () => Tally;
  /** Persists `.cache` and `.rollup` after all reads finish. */
  readonly save: () => Promise<void>;
}

export interface PlanOptions {
  code: string;
  cacheDir: string | false;
  concurrency: number;
  window: readonly [Day, Day];
  usageWindow: readonly [Day, Day];
  queries: QueryMode;
  /** Activity runs ending before this epoch second may be dropped for reports and rules. */
  activityFloor?: number;
}

// Match the reader's plain-first selection before testing tier membership.
const parentPathInListing = (source: string, listed: ReadonlyMap<string, TranscriptFile>) =>
  listed.has(source) ? source : `${source}.zst`;

/**
 * Resolves external parents of `candidates` (parents not in `candidatePaths`), returning their
 * sorted `[path, stamp]` pairs and paths outside `allPaths`.
 */
const resolveExternalParents = async (
  candidates: readonly TranscriptFile[],
  parentPathOf: (path: string) => string | undefined,
  byPath: () => ReadonlyMap<string, TranscriptFile>,
  concurrency: number,
): Promise<{
  stamps: [string, string][];
  outsideAllPaths: string[];
}> => {
  const candidatePaths = new Set(candidates.map((f) => f.path));
  const external = new Set<string>();
  for (const file of candidates) {
    const source = parentPathOf(file.path);
    if (source !== undefined && !candidatePaths.has(parentPathInListing(source, byPath()))) {
      external.add(source);
    }
  }
  if (external.size === 0) return { stamps: [], outsideAllPaths: [] };
  const stamps: [string, string][] = [];
  const outsideAllPaths: string[] = [];
  const toStat: string[] = [];
  const listedByPath = byPath();
  for (const source of external) {
    const listed = listedByPath.get(source) ?? listedByPath.get(`${source}.zst`);
    if (listed) {
      stamps.push([
        source,
        JSON.stringify([listed.path !== source, listed.size, listed.mtimeMs, listed.ctimeMs]),
      ]);
    } else {
      toStat.push(source);
    }
  }
  await eachLimited(toStat, concurrency, async (source) => {
    const found = await parentFile(source, listedByPath);
    if (found) outsideAllPaths.push(source);
    stamps.push([source, found?.stamp ?? ""]);
  });
  return { stamps, outsideAllPaths };
};

/** Combines a primary accumulator with its driven-via accumulators and applies `inheritActivityVia`. */
const combineGroup = (
  primary: Accumulator,
  drivenSums: ReadonlyMap<string, Accumulator>,
  drivenByThread: ReadonlyMap<string, string>,
  window: readonly [Day, Day],
  usageWindow: readonly [Day, Day],
  queries: QueryMode,
  activityFloor: number | undefined,
): Tally => {
  if (drivenSums.size === 0 && drivenByThread.size === 0) return primary.result();
  if (drivenByThread.size === 0) {
    const ordered = [...drivenSums].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [via, sum] of ordered) {
      primary.tally(withVia(sum.result(), via));
    }
    return primary.result();
  }
  const base = inheritActivityVia(primary.result(), drivenByThread);
  if (drivenSums.size === 0 && !base.changed) return base.tally;
  const merged = new Accumulator(window, usageWindow, undefined, queries, activityFloor);
  merged.tally(base.tally);
  const ordered = [...drivenSums].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [via, sum] of ordered) merged.tally(withVia(sum.result(), via));
  return merged.result();
};

/**
 * Lists one harness's transcript files changed since `since.listMs` and sorts them into those the
 * cache holds and those to read. Those that last changed before the window, `since.windowMs`,
 * count towards usage only. With `since.wholeSessions`, a listed file brings its session's others.
 */
export const planTranscripts = async (
  machine: MachineReader<unknown>,
  harness: string,
  place: Place,
  since: { listMs: number; windowMs: number; wholeSessions?: boolean },
  options: PlanOptions,
  drivenIds: Promise<ReadonlyMap<string, string> | undefined>,
): Promise<TranscriptPlan | undefined> => {
  const format = machine.transcripts;
  // An inventory-only harness: no transcripts to read, and no cache to open for it.
  if (!format || !machine.roots) return undefined;

  const whole = since.listMs === 0 && !since.wholeSessions;
  const report = options.queries === "none" || options.queries === "rules";
  const tryRollup = options.cacheDir !== false && report;
  const useRollup = tryRollup && whole;
  // Bounded queries may reuse Tiers 2 and 3 read-only if they cover exactly the selected files.
  const readRecentOnly = tryRollup && !whole;
  const activityFloor = report ? options.activityFloor : undefined;
  const hotMs = Math.max(since.windowMs, Date.parse(options.window[1]));

  const [rollup, initialCache, listedTranscripts, driven] = await Promise.all([
    tryRollup ? readRollup(options.cacheDir as string, harness, options.code, whole) : undefined,
    !tryRollup && options.cacheDir !== false
      ? openCache(options.cacheDir, harness, options.code)
      : undefined,
    transcriptFiles(
      machine.roots(place),
      format.threadFallback || since.wholeSessions ? 0 : since.listMs,
      format,
      since.wholeSessions,
    ),
    drivenIds,
  ]);
  const { files: allFiles } = listedTranscripts;

  const files = since.wholeSessions
    ? sessionsSince(allFiles, since.listMs, machine)
    : allFiles.filter((file) => file.mtimeMs >= since.listMs);

  const sessionIds = machine.sessionId ? new Map<string, string | undefined>() : undefined;
  const sessionIdOf = (path: string): string | undefined => {
    if (!sessionIds) return undefined;
    let id = sessionIds.get(path);
    if (id === undefined && !sessionIds.has(path)) {
      id = machine.sessionId!(path);
      sessionIds.set(path, id);
    }
    return id;
  };

  const listed = new Set<string>();
  if (format.threadFallback) {
    for (const file of allFiles) {
      const id = sessionIdOf(file.path);
      if (id !== undefined) listed.add(threadHash(id));
    }
  }
  const drivenByThread = new Map([...(driven ?? [])].map(([id, via]) => [threadHash(id), via]));
  const drivenHash = drivenByThreadDigest(drivenByThread);
  let indexed: Map<string, TranscriptFile> | undefined;
  const byPath = () => (indexed ??= new Map(allFiles.map((file) => [file.path, file])));
  const sidecar = format.sidecar;
  // Session selection can discard entire projects. Only stat candidates in the surviving sessions.
  let sidecarInfos = listedTranscripts.sidecars;
  if (since.wholeSessions && sidecar) {
    const candidates: TranscriptFile[] = [];
    for (const file of files) {
      if (sidecar.path(file.path) !== undefined) candidates.push({ ...file, hasSidecar: true });
    }
    sidecarInfos = await statSidecars(candidates, sidecar);
  }
  const parent = format.parent;
  const parentPaths = parent ? new Map<string, string | undefined>() : undefined;
  const parentPathOf = (path: string): string | undefined => {
    if (!parentPaths) return undefined;
    let source = parentPaths.get(path);
    if (source === undefined && !parentPaths.has(path)) {
      source = parent!.path(path);
      parentPaths.set(path, source);
    }
    return source;
  };
  const viaOf = (path: string): string | undefined => {
    if (!driven?.size) return undefined;
    const id = sessionIdOf(path);
    return id === undefined ? undefined : drivenVia(driven, id);
  };

  const salt = rollup?.salt ?? rollupSalt();
  const manifests = new Map<readonly TranscriptFile[], string>();
  const manifestOf = (entries: readonly TranscriptFile[]) => {
    let digest = manifests.get(entries);
    if (!digest) {
      digest = manifestDigest(salt, entries, viaOf, sidecarInfos);
      manifests.set(entries, digest);
    }
    return digest;
  };

  // Partition into Tier 1 (< windowMs), Tier 2 ([windowMs, hotMs)) and Tier 3 (>= hotMs),
  // promoting subagents whose parent sits in a hotter tier so parent edits don't bust colder tiers.
  const baseTier1: TranscriptFile[] = [];
  const baseTier2: TranscriptFile[] = [];
  const baseTier3: TranscriptFile[] = [];
  const frozenOrders = new Int32Array(useRollup ? files.length : 0);
  const recentOrders = new Int32Array(useRollup || readRecentOnly ? files.length : 0);
  const hotOrders = new Int32Array(useRollup || readRecentOnly ? files.length : 0);
  if (useRollup || readRecentOnly) {
    const recentPaths = new Set<string>();
    const hotPaths = new Set<string>();
    if (parent) {
      for (const file of files) {
        if (file.mtimeMs >= hotMs) hotPaths.add(file.path);
        else if (useRollup && file.mtimeMs >= since.windowMs) recentPaths.add(file.path);
      }
    }
    let order = 0;
    for (const file of files) {
      order++;
      const source = parent ? parentPathOf(file.path) : undefined;
      const p = source === undefined ? undefined : parentPathInListing(source, byPath());
      if (file.mtimeMs >= hotMs || (p !== undefined && hotPaths.has(p))) {
        hotOrders[baseTier3.length] = order;
        baseTier3.push(file);
      } else if (
        readRecentOnly ||
        file.mtimeMs >= since.windowMs ||
        (p !== undefined && recentPaths.has(p))
      ) {
        recentOrders[baseTier2.length] = order;
        baseTier2.push(file);
      } else {
        frozenOrders[baseTier1.length] = order;
        baseTier1.push(file);
      }
    }
  }

  const checkTierHit = async (
    snapshot: RollupHeader | undefined,
    tierNumber: RollupTierNumber,
    baseFiles: readonly TranscriptFile[],
    readOnly = false,
  ): Promise<TierHit | undefined> => {
    if (!snapshot) return undefined;
    const { meta } = snapshot;
    const globalOrders =
      tierNumber === 1 ? frozenOrders : tierNumber === 2 ? recentOrders : hotOrders;
    if (options.queries === "rules" && meta.queries !== "rules") return undefined;
    if (readOnly) {
      if (meta.skippedKeys.length > 0) return undefined;
      if (
        options.usageWindow[0] < meta.usageWindow[0] ||
        options.usageWindow[1] > meta.usageWindow[1]
      )
        return undefined;
    } else if (
      meta.usageWindow[0] !== options.usageWindow[0] ||
      meta.usageWindow[1] !== options.usageWindow[1]
    ) {
      return undefined;
    }
    if (
      (tierNumber !== 1 || options.queries === "rules") &&
      (meta.window[0] !== options.window[0] || meta.window[1] !== options.window[1])
    )
      return undefined;
    if (meta.activityFloor !== null) {
      if (activityFloor === undefined || activityFloor < meta.activityFloor) return undefined;
    }
    if (meta.drivenByThreadHash !== null && meta.drivenByThreadHash !== drivenHash)
      return undefined;
    for (const [hash, wasPresent] of meta.fallbackDeps) {
      if (listed.has(hash) !== wasPresent) return undefined;
    }
    let candidates: TranscriptFile[];
    let skipped: TranscriptFile[];
    if (meta.skippedKeys.length === 0) {
      candidates = baseFiles as TranscriptFile[];
      skipped = [];
    } else {
      const skipSet = new Set(meta.skippedKeys);
      candidates = [];
      skipped = [];
      for (const file of baseFiles) {
        if (skipSet.has(rollupKey(salt, file.path))) skipped.push(file);
        else {
          globalOrders[candidates.length] = globalOrders[candidates.length + skipped.length]!;
          candidates.push(file);
        }
      }
    }
    if (candidates.length !== meta.fileCount) return undefined;
    if (manifestOf(baseFiles) !== meta.manifestHash) return undefined;
    let externalParentPaths: string[] = [];
    if (parent) {
      const { stamps, outsideAllPaths } = await resolveExternalParents(
        candidates,
        parentPathOf,
        byPath,
        options.concurrency,
      );
      if (externalParentsDigest(salt, stamps) !== meta.externalParentsHash) return undefined;
      externalParentPaths = outsideAllPaths;
    }
    // Header checks all passed: only now hash, parse and validate the body.
    const body = snapshot.loadBody();
    if (!body) return undefined;
    if (readOnly) {
      const tierStartSec = Math.max(
        Date.parse(meta.usageWindow[0]) / 1000,
        meta.activityFloor ?? -Infinity,
      );
      const optStartSec = Math.max(
        Date.parse(options.usageWindow[0]) / 1000,
        activityFloor ?? -Infinity,
      );
      const tierEndSec = Date.parse(meta.usageWindow[1]) / 1000 + 86_400;
      const optEndSec = Date.parse(options.usageWindow[1]) / 1000 + 86_400;
      if (
        (optStartSec > tierStartSec || optEndSec < tierEndSec) &&
        hasStraddlingActivity(body.tally, optStartSec, optEndSec)
      ) {
        return undefined;
      }
    }
    return { header: snapshot, body, globalOrders, candidates, skipped, externalParentPaths };
  };

  let tier1Hit: TierHit | undefined;
  let tier2Hit: TierHit | undefined;
  let tier3Hit: TierHit | undefined;
  if (useRollup && rollup) {
    [tier1Hit, tier2Hit, tier3Hit] = await Promise.all([
      baseTier1.length > 0 || rollup.tier1 ? checkTierHit(rollup.tier1, 1, baseTier1) : undefined,
      baseTier2.length > 0 || rollup.tier2 ? checkTierHit(rollup.tier2, 2, baseTier2) : undefined,
      baseTier3.length > 0 || rollup.tier3 ? checkTierHit(rollup.tier3, 3, baseTier3) : undefined,
    ]);
  } else if (readRecentOnly && rollup) {
    [tier2Hit, tier3Hit] = await Promise.all([
      baseTier2.length > 0 ? checkTierHit(rollup.tier2, 2, baseTier2, true) : undefined,
      baseTier3.length > 0 ? checkTierHit(rollup.tier3, 3, baseTier3, true) : undefined,
    ]);
  }

  const readRecentHit =
    readRecentOnly &&
    (baseTier2.length === 0 || tier2Hit !== undefined) &&
    (baseTier3.length === 0 || tier3Hit !== undefined) &&
    (tier2Hit !== undefined || tier3Hit !== undefined);

  // Bounded scans fall back to ordinary sorting for every file on a partial hit.
  if (readRecentOnly && !readRecentHit) {
    tier2Hit = undefined;
    tier3Hit = undefined;
  }

  const ids = new Set<string>();
  const idsWithSessions = new Set<string>();
  let cachedCount = 0;
  let cachedBytes = 0;

  const creditHit = (hit: TierHit | undefined) => {
    if (!hit) return;
    const { candidates, body } = hit;
    cachedCount += candidates.length;
    for (let i = 0; i < candidates.length; i += 1) {
      const file = candidates[i]!;
      cachedBytes += file.size;
      const id =
        driven?.size || format.threadFallback
          ? sessionIdOf(file.path)
          : machine.sessionId?.(file.path);
      if (id !== undefined) {
        ids.add(id);
        if (bitAt(body.hasSessions, i)) idsWithSessions.add(id);
      }
    }
  };
  creditHit(tier1Hit);
  creditHit(tier2Hit);
  creditHit(tier3Hit);

  const mapHitMetaOrders = (hit: TierHit): MetadataOrders => {
    const { globalOrders, body } = hit;
    const map = (orders: readonly number[]) =>
      globalOrders ? orders.map((idx) => globalOrders[idx - 1]!) : orders;
    return {
      titles: map(body.titleOrders),
      agents: map(body.agentOrders),
      openers: map(body.openerOrders),
    };
  };

  const toMergeTier = (body: RollupBody, orders: MetadataOrders, old: boolean): MergeTier => ({
    tally: body.tally,
    sidecar: body.sidecar,
    strings: body.strings,
    orders,
    old,
  });

  // FAST PATH: All three tiers hit (or are absent both on disk and in the rollup) and 0 uncovered
  // files, OR read-only Tier 2/3 hit on a bounded `!whole` scan — `.cache` is NEVER opened at all!
  const tier1Covered = !useRollup
    ? false
    : tier1Hit !== undefined || (baseTier1.length === 0 && !rollup?.tier1);
  const tier2Covered = !useRollup
    ? false
    : tier2Hit !== undefined || (baseTier2.length === 0 && !rollup?.tier2);
  const tier3Covered = !useRollup
    ? false
    : tier3Hit !== undefined || (baseTier3.length === 0 && !rollup?.tier3);
  const skippedCount =
    (tier1Hit?.skipped.length ?? 0) +
    (tier2Hit?.skipped.length ?? 0) +
    (tier3Hit?.skipped.length ?? 0);
  if (
    (useRollup && tier1Covered && tier2Covered && tier3Covered && skippedCount === 0) ||
    readRecentHit
  ) {
    const primary = new Accumulator(
      options.window,
      options.usageWindow,
      undefined,
      options.queries,
      activityFloor,
    );
    const drivenSums = new Map<string, Accumulator>();
    const finalize = (): Tally => {
      const present: MergeTier[] = [];
      if (tier1Hit) present.push(toMergeTier(tier1Hit.body, mapHitMetaOrders(tier1Hit), true));
      if (tier2Hit) present.push(toMergeTier(tier2Hit.body, mapHitMetaOrders(tier2Hit), false));
      if (tier3Hit) present.push(toMergeTier(tier3Hit.body, mapHitMetaOrders(tier3Hit), false));
      if (present.length === 0) return EMPTY_TALLY;
      const sum = new Accumulator(
        options.window,
        options.usageWindow,
        undefined,
        options.queries,
        activityFloor,
      );
      if (present.length >= 2) return mergeSortedTiers(sum, present);
      const only = present[0]!;
      addTally(sum, only.tally, only.strings, only.old, only.orders);
      if (only.sidecar) {
        sum.order = Number.MAX_SAFE_INTEGER;
        addTally(sum, only.sidecar, only.strings, true);
      }
      return sum.result();
    };
    const save = async () => {
      // Remove stale rollups if all files were deleted on a whole scan; never write on !whole runs.
      if (useRollup && files.length === 0 && rollup) {
        await writeRollup(
          options.cacheDir as string,
          harness,
          options.code,
          salt,
          rollup.stamp,
          undefined,
          undefined,
          undefined,
        );
      }
    };
    return {
      harness,
      format,
      queries: options.queries,
      listed,
      drivenByThread,
      cache: undefined,
      whole,
      kept: new Map(),
      keptParents: new Map(),
      keptSidecars: new Map(),
      cachedCount,
      toRead: [],
      waiting: [],
      parentReads: [],
      sort: () => undefined,
      ids,
      idsWithSessions,
      cachedBytes,
      primary,
      drivenSums,
      sidecar: undefined,
      targetFor: () => ({ sum: primary, order: 0 }),
      markSkipped: () => undefined,
      noteRead: () => undefined,
      finalize,
      save,
    };
  }

  // Open `.cache` for uncovered files (cold run, partial hit, or non-rollup mode).
  const cache =
    initialCache ??
    (options.cacheDir === false
      ? undefined
      : await openCache(options.cacheDir, harness, options.code));

  // A concurrent replacement between reading the rollups and opening the cache
  // invalidates the proof that the preserved files belong to this cache.
  const anyHit = Boolean(tier1Hit || tier2Hit || tier3Hit);
  const canPublish = !anyHit || cache?.stamp === rollup?.stamp;
  const orders = new Map<string, number>();
  for (let i = 0; i < files.length; i++) orders.set(files[i]!.path, i + 1);
  const uncoveredFiles: TranscriptFile[] = !useRollup
    ? files
    : [
        ...(tier1Hit ? tier1Hit.skipped : baseTier1),
        ...(tier2Hit ? tier2Hit.skipped : baseTier2),
        ...(tier3Hit ? tier3Hit.skipped : baseTier3),
      ];

  const makeBuilder = async (
    tier: RollupTierNumber,
    baseFiles: readonly TranscriptFile[],
  ): Promise<TierBuilder | undefined> => {
    if (!useRollup || baseFiles.length === 0) return undefined;
    const ext = parent
      ? (await resolveExternalParents(baseFiles, parentPathOf, byPath, options.concurrency)).stamps
      : [];
    return {
      tier,
      baseFiles,
      baseIndex: new Map(baseFiles.map((f, i) => [f.path, i])),
      primary: new Accumulator(
        options.window,
        options.usageWindow,
        undefined,
        options.queries,
        activityFloor,
      ),
      drivenSums: new Map(),
      hasSessions: Array.from({ length: baseFiles.length }, () => false),
      skipped: new Set(),
      fallbackDeps: new Map(),
      externalParentStamps: ext,
      sidecarFacts: new Map(),
      activityFloor: activityFloor ?? null,
    };
  };

  const [tier1Builder, tier2Builder, tier3Builder] = useRollup
    ? await Promise.all([
        tier1Hit ? undefined : makeBuilder(1, baseTier1),
        tier2Hit ? undefined : makeBuilder(2, baseTier2),
        tier3Hit ? undefined : makeBuilder(3, baseTier3),
      ])
    : [undefined, undefined, undefined];

  const builderOf = (path: string): { builder: TierBuilder; baseIdx: number } | undefined => {
    const idx1 = tier1Builder?.baseIndex.get(path);
    if (idx1 !== undefined) return { builder: tier1Builder!, baseIdx: idx1 };
    const idx2 = tier2Builder?.baseIndex.get(path);
    if (idx2 !== undefined) return { builder: tier2Builder!, baseIdx: idx2 };
    const idx3 = tier3Builder?.baseIndex.get(path);
    if (idx3 !== undefined) return { builder: tier3Builder!, baseIdx: idx3 };
    return undefined;
  };

  const kept = new KeptEntries<CachedFile>();
  const keptParents = new KeptEntries<ParentContext>();
  const keptParentPaths = new Set<string>();
  const keptSidecars = new KeptEntries<SidecarEntry>();
  const sidecarFacts: UsageAgentFact[] = [];
  const incompleteTiers = new Set<TierBuilder>();

  if (sidecar) {
    const found = new Map<string, UsageAgentFact | undefined>();
    await eachLimited(
      uncoveredFiles.filter((file) => sidecarInfos.has(file.path)),
      options.concurrency,
      async ({ path }) => {
        const info = sidecarInfos.get(path)!;
        const key = cache?.key(path);
        const prior = key === undefined ? undefined : cache?.getSidecar(key);
        let entry: SidecarEntry;
        if (prior?.stamp === info.stamp) entry = prior;
        else if (info.size > 64 * 1024) entry = { stamp: info.stamp };
        else {
          const text = await readFile(info.source, "utf8").catch(() => undefined);
          // A failed read is not kept, so the next run tries the sidecar again.
          if (text === undefined) {
            const owned = builderOf(path);
            if (owned) incompleteTiers.add(owned.builder);
            return;
          }
          const fact = sidecar.fact(path, text);
          entry = { stamp: info.stamp, ...(fact ? { fact } : {}) };
        }
        if (key !== undefined) keptSidecars.set(key, entry);
        found.set(path, entry.fact);
      },
    );
    for (const { path } of uncoveredFiles) {
      const fact = found.get(path);
      if (!fact) continue;
      const owned = builderOf(path);
      if (owned) owned.builder.sidecarFacts.set(path, fact);
      else sidecarFacts.push(fact);
    }
  }

  // Resolve parent contexts for uncovered subagents.
  const contexts = new Map<string, ParentContext | Promise<ParentContext>>();
  const parentDone = new Map<string, (context: ParentContext) => void>();
  const parentReads: ParentRead[] = [];
  if (parent) {
    const uncoveredPaths = new Set(uncoveredFiles.map((file) => file.path));
    const listedByPath = byPath();
    const alone = new Set<string>();
    for (const file of uncoveredFiles) {
      const source = parentPathOf(file.path);
      if (source === undefined || contexts.has(source) || alone.has(source)) continue;
      const actual = parentPathInListing(source, listedByPath);
      if (!uncoveredPaths.has(actual)) {
        alone.add(source);
        continue;
      }
      const { promise, resolve } = Promise.withResolvers<ParentContext>();
      contexts.set(source, promise);
      parentDone.set(actual, (context) => {
        contexts.set(source, context);
        resolve(context);
      });
    }
    await eachLimited([...alone], options.concurrency, async (source) => {
      const key = cache?.key(source);
      // A parent that belongs to a hit tier is already in `.cache` as an `F` entry with `names`.
      const listedParent = listedByPath.get(source) ?? listedByPath.get(`${source}.zst`);
      if (listedParent && cache) {
        const cachedParent = cache.get(cache.key(listedParent.path), "lazy");
        if (
          cachedParent &&
          cachedParent.size === listedParent.size &&
          cachedParent.mtimeMs === listedParent.mtimeMs &&
          cachedParent.ctimeMs === listedParent.ctimeMs &&
          cachedParent.position.names !== undefined
        ) {
          contexts.set(source, { names: new Set(cachedParent.position.names) });
          return;
        }
      }
      const prior = key === undefined ? undefined : cache?.getParent(key);
      const found = await parentFile(source, listedByPath);
      if (!found) contexts.set(source, { names: new Set() });
      else if (prior && found.stamp === prior.stamp) {
        contexts.set(source, prior);
        if (!listedParent) {
          keptParents.set(key!, prior);
          keptParentPaths.add(source);
        }
      } else {
        const { promise, resolve } = Promise.withResolvers<ParentContext>();
        contexts.set(source, promise);
        parentReads.push({
          source,
          found,
          done: (context) => {
            if (key !== undefined && context.stamp !== undefined && !listedParent) {
              keptParents.set(key, context);
              keptParentPaths.add(source);
            }
            resolve(context);
          },
        });
      }
    });
  }

  // Primary accumulator (for non-rollup scans, or for extra/skipped files in rollup scans).
  const primary = new Accumulator(
    options.window,
    options.usageWindow,
    undefined,
    options.queries,
    activityFloor,
  );
  const drivenSums = new Map<string, Accumulator>();

  const sumInGroup = (
    groupPrimary: Accumulator,
    groupDriven: Map<string, Accumulator>,
    via: string | undefined,
  ): Accumulator => {
    if (via === undefined) return groupPrimary;
    let sum = groupDriven.get(via);
    if (!sum) {
      sum = new Accumulator(
        options.window,
        options.usageWindow,
        groupPrimary,
        options.queries,
        activityFloor,
      );
      groupDriven.set(via, sum);
    }
    return sum;
  };

  const recordFallbackDep = (builder: TierBuilder | undefined, state: unknown) => {
    if (!builder || state === undefined || !format.threadFallback) return;
    const emptyFb = format.threadFallback(state, EMPTY_SET);
    if (emptyFb) builder.fallbackDeps.set(emptyFb.from, listed.has(emptyFb.from));
    const listedFb = format.threadFallback(state, listed);
    if (listedFb) builder.fallbackDeps.set(listedFb.from, listed.has(listedFb.from));
  };

  const toRead: ToRead[] = [];
  const waiting: Waiting[] = [];

  const sort = (file: TranscriptFile, parentContext: ParentContext | undefined) => {
    const id = sessionIdOf(file.path);
    const via = id === undefined ? undefined : drivenVia(driven, id);
    const old = file.mtimeMs < since.windowMs;
    const order = orders.get(file.path)!;
    const key = cache?.key(file.path);
    const asParent = parentDone.get(file.path);
    const owned = builderOf(file.path);
    const previous = key === undefined ? undefined : cache?.get(key, "lazy");
    const cached =
      sameAnswers(previous?.position.parentAnswers, parentContext?.names) &&
      (!asParent || previous?.position.names !== undefined)
        ? previous
        : undefined;
    const unchanged =
      cached?.size === file.size &&
      cached.mtimeMs === file.mtimeMs &&
      cached.ctimeMs === file.ctimeMs;
    if (
      cache &&
      cached &&
      key !== undefined &&
      unchanged &&
      (!cached.hasTail || (!file.path.endsWith(".zst") && cached.position.offset === file.size))
    ) {
      try {
        const fallback = format.threadFallback?.(cached.position.state, listed);
        const facts = cached.hasTail ? format.provisional?.(cached.position.state) : undefined;
        const tail = facts?.length ? foldFacts(harness, facts) : undefined;
        const sum = owned
          ? sumInGroup(owned.builder.primary, owned.builder.drivenSums, via)
          : sumInGroup(primary, drivenSums, via);
        sum.order = owned ? owned.baseIdx + 1 : order;
        // The entire payload is checked before any counters change.
        if (fallback) sum.tally(fallbackThread(cached.tally, fallback), old);
        else cache.add(sum, cached, old);
        if (tail) sum.tally(fallback ? fallbackThread(tail, fallback) : tail, old);
        const hasSessions = cached.hasSessions || (tail?.sessions.length ?? 0) > 0;
        if (id !== undefined) {
          ids.add(id);
          if (hasSessions) idsWithSessions.add(id);
        }
        if (owned) {
          owned.builder.hasSessions[owned.baseIdx] = hasSessions;
          if (format.threadFallback) recordFallbackDep(owned.builder, cached.position.state);
        }
        kept.set(key, cached);
        cachedCount += 1;
        asParent?.({ names: new Set(cached.position.names) });
        return undefined;
      } catch (error) {
        if (!(error instanceof Malformed)) throw error;
      }
    }
    const checked =
      cached && key !== undefined && (unchanged || file.size > cached.size)
        ? cache?.get(key)
        : undefined;
    const resume =
      checked && format.canResume?.(checked.position.state) !== false ? checked : undefined;
    const from = resume ? Math.min(resume.position.offset, file.size) : 0;
    return {
      file,
      ...(parentContext ? { parentContext } : {}),
      ...(id === undefined ? {} : { id }),
      bytes: file.size - from,
      order,
      old,
      ...(via === undefined ? {} : { via }),
      ...(key === undefined ? {} : { key }),
      ...(resume ? { resume } : {}),
      ...(asParent ? { asParent } : {}),
      ...(owned ? { builder: owned.builder, baseIdx: owned.baseIdx } : {}),
    };
  };

  const sortNow = (file: TranscriptFile, parentContext?: ParentContext) => {
    const read = sort(file, parentContext);
    if (read) toRead.push(read);
    cachedBytes += file.size - (read?.bytes ?? 0);
  };

  const subagents: [TranscriptFile, string][] = [];
  for (const file of uncoveredFiles) {
    const source = parentPathOf(file.path);
    if (source === undefined) sortNow(file);
    else subagents.push([file, source]);
  }
  for (const [file, source] of subagents) {
    const context = contexts.get(source)!;
    if (!(context instanceof Promise)) sortNow(file, context);
    else {
      const previous = cache?.get(cache.key(file.path), "lazy");
      const bytes = previous ? Math.max(0, file.size - previous.position.offset) : file.size;
      waiting.push({ file, context, bytes, parent: source });
    }
  }

  const extraSidecar = sidecarFacts.length ? foldFacts(harness, sidecarFacts) : undefined;

  const targetFor = (read: ToRead, unterminated: boolean): { sum: Accumulator; order: number } => {
    if (read.builder && !unterminated) {
      return {
        sum: sumInGroup(read.builder.primary, read.builder.drivenSums, read.via),
        order: read.baseIdx! + 1,
      };
    }
    if (read.builder && unterminated) read.builder.skipped.add(read.baseIdx!);
    return {
      sum: sumInGroup(primary, drivenSums, read.via),
      order: read.order,
    };
  };

  const markSkipped = (read: ToRead) => {
    if (read.builder && read.baseIdx !== undefined) read.builder.skipped.add(read.baseIdx);
  };

  const noteRead = (read: ToRead, hasSessions: boolean, state: unknown) => {
    if (!read.builder || read.baseIdx === undefined || read.builder.skipped.has(read.baseIdx))
      return;
    read.builder.hasSessions[read.baseIdx] = hasSessions;
    recordFallbackDep(read.builder, state);
  };

  const buildTier = (builder: TierBuilder): NonNullable<TierBuilder["built"]> => {
    if (builder.built) return builder.built;
    const tally = combineGroup(
      builder.primary,
      builder.drivenSums,
      drivenByThread,
      options.window,
      options.usageWindow,
      options.queries,
      activityFloor,
    );
    const localOrders = builder.primary.metadataOrders();
    const candidates: TranscriptFile[] = [];
    const skippedKeys: string[] = [];
    const sessionsBits: boolean[] = [];
    const baseToLocal = new Int32Array(builder.baseFiles.length);
    const sidecarList: UsageAgentFact[] = [];
    const skippedSidecars: UsageAgentFact[] = [];
    for (let i = 0; i < builder.baseFiles.length; i += 1) {
      const file = builder.baseFiles[i]!;
      if (builder.skipped.has(i)) {
        skippedKeys.push(rollupKey(salt, file.path));
        const sc = builder.sidecarFacts.get(file.path);
        if (sc) skippedSidecars.push(sc);
        continue;
      }
      candidates.push(file);
      sessionsBits.push(builder.hasSessions[i]!);
      baseToLocal[i] = candidates.length;
      const sc = builder.sidecarFacts.get(file.path);
      if (sc) sidecarList.push(sc);
    }
    let extStamps = builder.externalParentStamps;
    if (parent && builder.skipped.size > 0) {
      const candidatePaths = new Set(candidates.map((f) => f.path));
      const known = new Map(extStamps);
      const next: [string, string][] = [];
      const seen = new Set<string>();
      const listedByPath = byPath();
      for (const file of candidates) {
        const source = parentPathOf(file.path);
        if (
          source === undefined ||
          candidatePaths.has(parentPathInListing(source, listedByPath)) ||
          seen.has(source)
        ) {
          continue;
        }
        seen.add(source);
        const stamp = known.get(source);
        if (stamp !== undefined) next.push([source, stamp]);
        else {
          const listedFile = listedByPath.get(source) ?? listedByPath.get(`${source}.zst`);
          if (listedFile) {
            next.push([
              source,
              JSON.stringify([
                listedFile.path !== source,
                listedFile.size,
                listedFile.mtimeMs,
                listedFile.ctimeMs,
              ]),
            ]);
          }
        }
      }
      extStamps = next;
    }
    const tierSidecar = sidecarList.length ? foldFacts(harness, sidecarList) : undefined;
    const mapToLocal = (ords: readonly number[]) => ords.map((ord) => baseToLocal[ord - 1]!);
    const mapToGlobal = (ords: readonly number[]) =>
      ords.map((ord) => orders.get(builder.baseFiles[ord - 1]!.path)!);
    const hasActivity = (tally.usage?.activity?.length ?? 0) > 0;
    const input: RollupData | undefined =
      incompleteTiers.has(builder) || (candidates.length === 0 && skippedKeys.length === 0)
        ? undefined
        : encodeTier({
            queries: options.queries as "none" | "rules",
            window: options.window,
            usageWindow: options.usageWindow,
            activityFloor: builder.activityFloor,
            drivenByThreadHash: hasActivity ? drivenHash : null,
            fileCount: candidates.length,
            // A changed tail needs another chance to join the tier.
            manifestHash: manifestOf(builder.baseFiles),
            skippedKeys,
            externalParentsHash: externalParentsDigest(salt, extStamps),
            fallbackDeps: [...builder.fallbackDeps.entries()].sort(([a], [b]) =>
              a < b ? -1 : a > b ? 1 : 0,
            ),
            hasSessions: sessionsBits,
            tally,
            ...(tierSidecar ? { sidecar: tierSidecar } : {}),
            titleOrders: mapToLocal(localOrders.titles),
            agentOrders: mapToLocal(localOrders.agents),
            openerOrders: mapToLocal(localOrders.openers),
          });
    builder.built = {
      tally,
      sidecar: tierSidecar,
      skippedSidecars,
      metaOrders: {
        titles: mapToGlobal(localOrders.titles),
        agents: mapToGlobal(localOrders.agents),
        openers: mapToGlobal(localOrders.openers),
      },
      input,
    };
    return builder.built;
  };

  let cachedFinal: Tally | undefined;
  const finalize = (): Tally => {
    if (cachedFinal) return cachedFinal;
    if (!useRollup) {
      if (extraSidecar) {
        primary.order = Number.MAX_SAFE_INTEGER;
        primary.tally(extraSidecar);
      }
      cachedFinal = combineGroup(
        primary,
        drivenSums,
        drivenByThread,
        options.window,
        options.usageWindow,
        options.queries,
        activityFloor,
      );
      return cachedFinal;
    }

    const built1 = tier1Builder ? buildTier(tier1Builder) : undefined;
    const built2 = tier2Builder ? buildTier(tier2Builder) : undefined;
    const built3 = tier3Builder ? buildTier(tier3Builder) : undefined;
    const allExtraSidecars = [
      ...sidecarFacts,
      ...(built1?.skippedSidecars ?? []),
      ...(built2?.skippedSidecars ?? []),
      ...(built3?.skippedSidecars ?? []),
    ];
    const hasExtra =
      (tier1Hit?.skipped.length ?? 0) > 0 ||
      (tier2Hit?.skipped.length ?? 0) > 0 ||
      (tier3Hit?.skipped.length ?? 0) > 0 ||
      (tier1Builder?.skipped.size ?? 0) > 0 ||
      (tier2Builder?.skipped.size ?? 0) > 0 ||
      (tier3Builder?.skipped.size ?? 0) > 0 ||
      allExtraSidecars.length > 0;

    // Fast path when only one tier has data and there are no sidecars or extra files.
    const activeBuilt = [built1, built2, built3].filter(
      (b): b is NonNullable<TierBuilder["built"]> => b !== undefined,
    );
    if (!anyHit && activeBuilt.length === 1 && !hasExtra && !activeBuilt[0]!.sidecar) {
      cachedFinal = activeBuilt[0]!.tally;
      return cachedFinal;
    }

    const combined = new Accumulator(
      options.window,
      options.usageWindow,
      undefined,
      options.queries,
      activityFloor,
    );

    // Fast N-way sorted merge when there are no extra/skipped files and every active tier is encoded.
    if (!hasExtra) {
      const tierSlots: [TierHit | undefined, TierBuilder["built"] | undefined, boolean][] = [
        [tier1Hit, built1, true],
        [tier2Hit, built2, false],
        [tier3Hit, built3, false],
      ];
      const encoded: MergeTier[] = [];
      let allEncoded = true;
      for (const [hit, built, old] of tierSlots) {
        if (hit) encoded.push(toMergeTier(hit.body, mapHitMetaOrders(hit), old));
        else if (built?.input) encoded.push(toMergeTier(built.input.body, built.metaOrders, old));
        else if (built) {
          allEncoded = false;
          break;
        }
      }
      if (allEncoded && encoded.length >= 2) {
        cachedFinal = mergeSortedTiers(combined, encoded);
        return cachedFinal;
      }
    }
    const addBuilt = (built: NonNullable<TierBuilder["built"]>, old: boolean) => {
      // Replay metadata with exact global listing orders so all tiers merge cleanly.
      const { usage } = built.tally;
      if (usage?.titles?.length || usage?.agents?.length || usage?.agentTree?.length) {
        const { titles, agents, agentTree, ...restUsage } = usage;
        combined.tally({ ...built.tally, usage: restUsage }, old);
        if (titles) {
          for (let i = 0; i < titles.length; i += 1) {
            combined.title(titles[i]!, built.metaOrders.titles[i]);
          }
        }
        if (agents) {
          for (let i = 0; i < agents.length; i += 1) {
            combined.agent(agents[i]!, built.metaOrders.agents[i]);
          }
        }
        if (agentTree) {
          for (let i = 0; i < agentTree.length; i += 1) {
            combined.agent(agentTree[i]!, built.metaOrders.openers[i]);
          }
        }
      } else {
        combined.tally(built.tally, old);
      }
    };

    if (tier1Hit)
      addTally(
        combined,
        tier1Hit.body.tally,
        tier1Hit.body.strings,
        true,
        mapHitMetaOrders(tier1Hit),
      );
    else if (built1) addBuilt(built1, true);

    if (tier2Hit)
      addTally(
        combined,
        tier2Hit.body.tally,
        tier2Hit.body.strings,
        false,
        mapHitMetaOrders(tier2Hit),
      );
    else if (built2) addBuilt(built2, false);

    if (tier3Hit)
      addTally(
        combined,
        tier3Hit.body.tally,
        tier3Hit.body.strings,
        false,
        mapHitMetaOrders(tier3Hit),
      );
    else if (built3) addBuilt(built3, false);

    if (hasExtra) {
      const extraMeta = primary.metadataOrders();
      const extraTally = combineGroup(
        primary,
        drivenSums,
        drivenByThread,
        options.window,
        options.usageWindow,
        options.queries,
        activityFloor,
      );
      const { usage } = extraTally;
      if (usage?.titles?.length || usage?.agents?.length || usage?.agentTree?.length) {
        const { titles, agents, agentTree, ...restUsage } = usage;
        combined.tally({ ...extraTally, usage: restUsage });
        if (titles) {
          for (let i = 0; i < titles.length; i += 1)
            combined.title(titles[i]!, extraMeta.titles[i]);
        }
        if (agents) {
          for (let i = 0; i < agents.length; i += 1)
            combined.agent(agents[i]!, extraMeta.agents[i]);
        }
        if (agentTree) {
          for (let i = 0; i < agentTree.length; i += 1)
            combined.agent(agentTree[i]!, extraMeta.openers[i]);
        }
      } else {
        combined.tally(extraTally);
      }
    }

    // Apply all sidecars last so they take precedence over transcript agent metadata.
    combined.order = Number.MAX_SAFE_INTEGER;
    if (tier1Hit?.body.sidecar)
      addTally(combined, tier1Hit.body.sidecar, tier1Hit.body.strings, true);
    else if (built1?.sidecar) combined.tally(built1.sidecar, true);
    if (tier2Hit?.body.sidecar)
      addTally(combined, tier2Hit.body.sidecar, tier2Hit.body.strings, true);
    else if (built2?.sidecar) combined.tally(built2.sidecar, true);
    if (tier3Hit?.body.sidecar)
      addTally(combined, tier3Hit.body.sidecar, tier3Hit.body.strings, true);
    else if (built3?.sidecar) combined.tally(built3.sidecar, true);
    if (allExtraSidecars.length) combined.tally(foldFacts(harness, allExtraSidecars), true);

    cachedFinal = combined.result();
    return cachedFinal;
  };

  const save = async (): Promise<void> => {
    if (!cache) return;
    let preserve: PreserveEntries | undefined;
    if (whole && anyHit) {
      const hitFiles = [
        ...(tier1Hit?.candidates ?? []),
        ...(tier2Hit?.candidates ?? []),
        ...(tier3Hit?.candidates ?? []),
      ];
      const hitParents = new Set<string>();
      for (const hit of [tier1Hit, tier2Hit, tier3Hit]) {
        if (!hit) continue;
        for (const p of hit.externalParentPaths) {
          if (!keptParentPaths.has(p)) hitParents.add(p);
        }
      }
      preserve = {
        ...(rollup ? { stamp: rollup.stamp } : {}),
        files: hitFiles.map((f) => f.path),
        parents: [...hitParents],
        sidecars: hitFiles.filter((f) => sidecarInfos.has(f.path)).map((f) => f.path),
      };
    }
    const saved = await cache.save(kept, keptParents, keptSidecars, whole, preserve);
    kept.clear();
    keptParents.clear();
    keptSidecars.clear();
    if (useRollup && canPublish && saved && cache.stamp) {
      const nextTier1 = tier1Hit?.header ?? (tier1Builder && buildTier(tier1Builder).input);
      const nextTier2 = tier2Hit?.header ?? (tier2Builder && buildTier(tier2Builder).input);
      const nextTier3 = tier3Hit?.header ?? (tier3Builder && buildTier(tier3Builder).input);
      if (nextTier1 || nextTier2 || nextTier3 || rollup) {
        await writeRollup(
          options.cacheDir as string,
          harness,
          options.code,
          salt,
          cache.stamp,
          nextTier1,
          nextTier2,
          nextTier3,
          rollup?.stamp,
        );
      }
    }
  };

  return {
    harness,
    format,
    queries: options.queries,
    listed,
    drivenByThread,
    cache,
    whole,
    kept,
    keptParents,
    keptSidecars,
    cachedCount,
    toRead,
    waiting,
    parentReads,
    sort,
    ids,
    idsWithSessions,
    cachedBytes,
    primary,
    drivenSums,
    sidecar: extraSidecar,
    targetFor,
    markSkipped,
    noteRead,
    finalize,
    save,
  };
};

const fallbackThread = (tally: Tally, { from, to }: { from: string; to: string }): Tally => {
  const rekey = <Cell extends { id: string }>(cell: Cell): Cell =>
    cell.id === from ? { ...cell, id: to } : cell;
  const { usage } = tally;
  return {
    ...tally,
    ...(tally.spend ? { spend: tally.spend.map(rekey) } : {}),
    ...(tally.threadTokens ? { threadTokens: tally.threadTokens.map(rekey) } : {}),
    ...(tally.threadTools ? { threadTools: tally.threadTools.map(rekey) } : {}),
    ...(tally.threadCompactions ? { threadCompactions: tally.threadCompactions.map(rekey) } : {}),
    ...(usage
      ? {
          usage: {
            ...usage,
            ...(usage.threads ? { threads: usage.threads.map(rekey) } : {}),
            ...(usage.activity ? { activity: usage.activity.map(rekey) } : {}),
            ...(usage.agents ? { agents: usage.agents.map(rekey) } : {}),
            ...(usage.agentTree
              ? { agentTree: usage.agentTree.filter((node) => node.id !== from) }
              : {}),
          },
        }
      : {}),
  };
};

/**
 * The via a driver credits the session of a transcript with this id: the session's own, or, for
 * an id below it such as a Claude Code subagent's `<session id>/subagents/...`, its parent's.
 */
const drivenVia = (
  driven: ReadonlyMap<string, string> | undefined,
  id: string,
): string | undefined => {
  if (!driven?.size) return undefined;
  const slash = id.indexOf("/");
  return driven.get(id) ?? (slash > 0 ? driven.get(id.slice(0, slash)) : undefined);
};

/** Attribute undriven transcripts' subagent lanes to the driver of their Activity parent. */
const inheritActivityVia = (
  tally: Tally,
  drivenByThread: ReadonlyMap<string, string>,
): { tally: Tally; changed: boolean } => {
  const usage = tally.usage;
  if (!drivenByThread.size || !usage?.activity) return { tally, changed: false };
  let changed = false;
  const activity = usage.activity.slice();
  for (let i = 0; i < activity.length; i += 1) {
    const cell = activity[i]!;
    const via = cell.agent === undefined ? undefined : drivenByThread.get(cell.id);
    if (via !== undefined && via !== cell.via) {
      activity[i] = { ...cell, via };
      changed = true;
    }
  }
  return changed
    ? { tally: { ...tally, usage: { ...usage, activity } }, changed: true }
    : { tally, changed: false };
};

/**
 * Reads every plan's files that the cache does not hold, largest first across harnesses, so the
 * last reads of a run are small ones. A subagent waiting on its parent is sorted once that parent
 * has been read, and read then if it must be. Each read is summed into its plan's accumulator as
 * it arrives, from the encoding the worker sent, and its cache entry is kept in that encoding.
 * Every CHECKPOINT_BYTES the entries kept so far are saved, so an interrupted run resumes from them.
 */
export const readPlans = async (
  plans: readonly TranscriptPlan[],
  options: {
    concurrency: number;
    pool: TranscriptPool | undefined;
    place: Place;
    onProgress?: (progress: ScanProgress) => void;
  },
): Promise<void> => {
  const toReadBytes = plans.reduce(
    (sum, plan) => plan.toRead.reduce((bytes, read) => bytes + read.bytes, sum),
    0,
  );
  const waitingBytes = plans.reduce(
    (sum, plan) => plan.waiting.reduce((bytes, { file }) => bytes + file.size, sum),
    0,
  );
  const progress = {
    done: plans.reduce((sum, plan) => sum + plan.cachedCount, 0),
    total: plans.reduce(
      (sum, plan) => sum + plan.cachedCount + plan.toRead.length + plan.waiting.length,
      0,
    ),
    doneBytes: plans.reduce((sum, plan) => sum + plan.cachedBytes, 0),
    totalBytes: 0,
  };
  progress.totalBytes = progress.doneBytes + toReadBytes + waitingBytes;
  options.onProgress?.({ ...progress });

  const { pool } = options;
  const pumpLimit = pool ? Math.max(1, pool.size) * 4 : Math.max(1, options.concurrency);
  // Ready subagents share the same slots as pump lanes, after their context resolves.
  const limited = limiter(pumpLimit);
  let unsavedBytes = 0;
  let checkpoint: Promise<unknown> | undefined;
  const checkpointAfter = (bytes: number) => {
    unsavedBytes += bytes;
    if (unsavedBytes < CHECKPOINT_BYTES || checkpoint) return;
    unsavedBytes = 0;
    checkpoint = Promise.all(
      plans.flatMap(({ cache, kept, keptParents, keptSidecars }) =>
        cache && kept.size ? [cache.checkpoint(kept, keptParents, keptSidecars)] : [],
      ),
    ).finally(() => {
      checkpoint = undefined;
    });
  };
  const readOne = async (plan: TranscriptPlan, read: ToRead, priority = read.bytes) => {
    const { file, id, key, resume, bytes, old, parentContext, asParent } = read;
    try {
      const job: TranscriptJob = {
        harness: plan.harness,
        path: file.path,
        size: file.size,
        ...(resume ? { position: resume.position } : {}),
        ...(parentContext ? { parentContext } : {}),
        ...(asParent ? { asParent: true } : {}),
        ...(!plan.cache ? { cache: false, queries: plan.queries } : {}),
        place: options.place,
      };
      const result = await (pool
        ? pool.read(job, priority)
        : readTranscriptTally(plan.format, job, { size: file.size }));
      // An unreadable parent names nothing, as `readParentContext` says of one.
      asParent?.({ names: new Set(result?.names) });
      if (result === null) {
        plan.markSkipped(read);
        return;
      }
      if (id !== undefined) plan.ids.add(id);
      const { strings } = result;
      let committed: { tally: EncodedTally; strings: readonly string[] } = {
        tally: openTally(result.fresh),
        strings,
      };
      const unchangedTally =
        result.resumed &&
        resume &&
        result.fresh.every((part) => Array.isArray(part) && !part.length)
          ? resume
          : undefined;
      if (result.resumed && resume && !unchangedTally) {
        // The entry keeps the counters from before the read too, summed and encoded again.
        const joined = new Accumulator();
        joined.tally(resume.tally);
        addTally(joined, committed.tally, strings);
        // Keep the worker's state references valid when adding the earlier tally's strings.
        const table = StringTable.from(strings);
        committed = {
          tally: openTally(encodeTally(joined.result(), table)),
          strings: table.strings,
        };
      }
      const tail = result.tail && openTally(result.tail);
      const hasSessions =
        (unchangedTally?.hasSessions ?? committed.tally[0].length > 0) ||
        (tail?.[0].length ?? 0) > 0;
      if (id !== undefined && hasSessions) {
        plan.idsWithSessions.add(id);
      }
      const hasTail =
        tail !== undefined || (!file.path.endsWith(".zst") && result.position.offset < file.size);
      const unterminated =
        hasTail && (file.path.endsWith(".zst") || result.position.offset < file.size);
      const state = result.fallbackHint === null ? undefined : result.position.state;
      const fallback =
        state === undefined ? undefined : plan.format.threadFallback?.(state, plan.listed);
      // The cache keeps the transcript's own via; a driver's is the Scan's alone.
      const { sum, order } = plan.targetFor(read, unterminated);
      sum.order = order;
      const add = (part: { tally: EncodedTally; strings: readonly string[] }) => {
        if (fallback)
          sum.tally(fallbackThread(decodeTally(part.tally, part.strings), fallback), old);
        else addTally(sum, part.tally, part.strings, old);
      };
      if (unchangedTally) {
        if (fallback) sum.tally(fallbackThread(unchangedTally.tally, fallback), old);
        else plan.cache!.add(sum, unchangedTally, old);
      } else add(committed);
      if (tail) add({ tally: tail, strings });
      plan.noteRead(read, hasSessions, state);
      const { cache } = plan;
      if (key !== undefined && cache) {
        // An unchanged unterminated line only affects this scan's tail.
        if (unchangedTally && file.size === unchangedTally.size) {
          plan.kept.set(key, unchangedTally);
          return;
        }
        const updated = {
          size: file.size,
          mtimeMs: file.mtimeMs,
          ctimeMs: file.ctimeMs,
          hasTail,
          position: result.position,
        };
        const committedHasSessions = unchangedTally?.hasSessions ?? committed.tally[0].length > 0;
        plan.kept.set(
          key,
          unchangedTally
            ? {
                ...updated,
                hasSessions: committedHasSessions,
                get tally() {
                  return unchangedTally.tally;
                },
              }
            : cache.keep(updated, committed.tally, committed.strings, result.encodedState),
        );
        checkpointAfter(bytes);
      }
    } finally {
      progress.done += 1;
      progress.doneBytes += bytes;
      options.onProgress?.({ ...progress });
    }
  };
  const readAlone = async (
    plan: TranscriptPlan,
    { found, done }: ParentRead,
    priority = found.file.size,
  ) => {
    const job = { harness: plan.harness, found };
    done(await (pool ? pool.parent(job, priority) : readParentNames(plan.format, job)));
  };
  const sortWaiting = async (plan: TranscriptPlan, { file, context }: Waiting) => {
    const read = plan.sort(file, await context);
    progress.doneBytes += file.size - (read?.bytes ?? 0);
    if (read) return limited(() => readOne(plan, read));
    progress.done += 1;
    options.onProgress?.({ ...progress });
  };
  // Prioritize parents by their own bytes plus the waiting subagent bytes they unlock.
  type WorkItem =
    | { readonly priority: number; readonly plan: TranscriptPlan; readonly read: ToRead }
    | { readonly priority: number; readonly plan: TranscriptPlan; readonly parent: ParentRead };
  const work: WorkItem[] = [];
  for (const plan of plans) {
    const waitingByParent = new Map<string, number>();
    for (const { parent, bytes } of plan.waiting) {
      waitingByParent.set(parent, (waitingByParent.get(parent) ?? 0) + bytes);
    }
    for (const read of plan.toRead) {
      const waitingBytes =
        waitingByParent.get(read.file.path) ??
        (read.file.path.endsWith(".zst")
          ? waitingByParent.get(read.file.path.slice(0, -4))
          : undefined) ??
        0;
      const priority = read.bytes + waitingBytes;
      work.push({ priority, plan, read });
    }
    for (const read of plan.parentReads) {
      const priority = read.found.file.size + (waitingByParent.get(read.source) ?? 0);
      work.push({ priority, plan, parent: read });
    }
  }
  work.sort((a, b) => b.priority - a.priority);
  // Bounded concurrency pump keeps workers saturated in largest-first order without allocating
  // thousands of async frames and TranscriptJobs at t=0.
  const pumpWork = async () => {
    if (work.length === 0) return;
    let next = 0;
    let failed = false;
    const lane = async () => {
      while (!failed && next < work.length) {
        const item = work[next++]!;
        try {
          await limited(() =>
            "read" in item
              ? readOne(item.plan, item.read, item.priority)
              : readAlone(item.plan, item.parent, item.priority),
          );
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    const lanes = Math.min(pumpLimit, work.length);
    await Promise.all(Array.from({ length: lanes }, () => lane()));
  };
  await Promise.all([
    pumpWork(),
    ...plans.flatMap((plan) => plan.waiting.map((waiting) => sortWaiting(plan, waiting))),
  ]);
  await checkpoint;
};

/** The single folded Tally of all files a plan read or loaded from cache/rollup, within the windows. */
export const planTally = (plan: TranscriptPlan): Tally => plan.finalize();
