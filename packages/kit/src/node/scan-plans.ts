// Each harness's transcript files sorted into those the cache holds and those to read, and the reads.
import { lstat, readFile } from "node:fs/promises";
import type { Day } from "@loadsheet/schema";
import {
  foldFacts,
  relabelTally,
  threadHash,
  type MachineReader,
  type Place,
  type Tally,
  type TranscriptFormat,
  type UsageAgentFact,
} from "../index.ts";
import { Accumulator } from "../sum.ts";
import { openCache, type CachedFile, type HarnessCache, type SidecarEntry } from "./cache.ts";
import { Malformed, StringTable } from "./cache-table.ts";
import { addTally, decodeTally, encodeTally, openTally } from "./cache-tally.ts";
import { limiter } from "./limit.ts";
import {
  listTranscriptFiles,
  sameAnswers,
  parentFile,
  type ParentContext,
  type ParentFile,
  type TranscriptFile,
} from "./reader.ts";
import type { ScanProgress } from "./scan.ts";
import {
  readParentNames,
  readTranscriptTally,
  type TranscriptJob,
  type TranscriptPool,
} from "./workers.ts";

/** Bytes read between checkpoints of the cache: about what an interrupted run reads again. */
const CHECKPOINT_BYTES = 32 * 1024 * 1024;

/** Runs `task` on every item, at most `limit` at a time. */
const eachLimited = async <T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> => {
  const limited = limiter(limit);
  await Promise.all(items.map((item) => limited(() => task(item))));
};

/** Every transcript file under `roots` changed since `sinceMs`, each once. */
const transcriptFiles = async (
  roots: readonly string[],
  sinceMs: number,
  sidecar: TranscriptFormat<unknown>["sidecar"],
) => {
  const listed = await Promise.all(
    roots.map((root) =>
      listTranscriptFiles(root, sinceMs, sidecar && ((file) => sidecar.path(file))),
    ),
  );
  const files = new Map<string, TranscriptFile>();
  for (const { files: found } of listed) for (const file of found) files.set(file.path, file);
  return [...files.values()];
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
}

/** A subagent's transcript, sorted once the parent it waits on has been read. */
interface Waiting {
  readonly file: TranscriptFile;
  readonly context: Promise<ParentContext>;
  /** The bytes it reads if its cache entry still holds, to size the pool by. */
  readonly bytes: number;
}

/** A parent transcript not among the files to sort, read for its names alone. */
interface ParentRead {
  readonly found: ParentFile;
  readonly done: (context: ParentContext) => void;
}

/** The counters of the files read in this run, summed as each arrived: those of one age and via. */
interface ReadSum {
  /** The via of the driver that drove their sessions, which their tallies count under. */
  readonly via: string | undefined;
  readonly sum: Accumulator;
}

/** One harness's transcript files: the cache, what it holds unchanged, and what to read. */
export interface TranscriptPlan {
  readonly harness: string;
  readonly format: TranscriptFormat<unknown>;
  readonly listed: ReadonlySet<string>;
  readonly sidecar: Tally | undefined;
  readonly drivenByThread: ReadonlyMap<string, string>;
  readonly cache: HarnessCache | undefined;
  /** Whether every transcript was listed, so the cache forgets the files that are not `kept`. */
  readonly whole: boolean;
  readonly kept: Map<string, CachedFile>;
  readonly keptParents: Map<string, ParentContext>;
  readonly keptSidecars: Map<string, SidecarEntry>;
  readonly cachedCount: number;
  readonly sumFor: (old: boolean, via: string | undefined) => Accumulator;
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
  /** The reads' counters by age and via, so none is held once it is summed. */
  readonly sums: Map<string, ReadSum>;
  readonly cachedSums: Map<string, ReadSum>;
  /** Titles, subagent types and openers follow listing order across all groups. */
  readonly metadata: Accumulator;
}

export interface PlanOptions {
  code: string;
  cacheDir: string | false;
  concurrency: number;
  window: readonly [Day, Day];
  usageWindow: readonly [Day, Day];
  queries: boolean;
}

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
  const [cache, allFiles] = await Promise.all([
    options.cacheDir === false ? undefined : openCache(options.cacheDir, harness, options.code),
    transcriptFiles(
      machine.roots(place),
      format.threadFallback || since.wholeSessions ? 0 : since.listMs,
      format.sidecar,
    ),
  ]);
  const files = since.wholeSessions
    ? sessionsSince(allFiles, since.listMs, machine)
    : allFiles.filter((file) => file.mtimeMs >= since.listMs);
  const kept = new Map<string, CachedFile>();
  const keptParents = new Map<string, ParentContext>();
  const listed = new Set<string>();
  const keptSidecars = new Map<string, SidecarEntry>();
  const sidecarFacts: UsageAgentFact[] = [];
  const sidecar = format.sidecar;
  if (sidecar) {
    // The listing saw which sidecars exist; one is read only when its stat stamp is not the cache's.
    const found = new Map<string, UsageAgentFact | undefined>();
    await eachLimited(
      files.filter((file) => file.hasSidecar),
      options.concurrency,
      async ({ path }) => {
        const source = sidecar.path(path)!;
        const info = await lstat(source).catch(() => undefined);
        if (!info?.isFile()) return;
        const key = cache?.key(path);
        const stamp = JSON.stringify([info.size, info.mtimeMs, info.ctimeMs]);
        const prior = key === undefined ? undefined : cache?.getSidecar(key);
        let entry: SidecarEntry;
        if (prior?.stamp === stamp) entry = prior;
        else if (info.size > 64 * 1024) entry = { stamp };
        else {
          const text = await readFile(source, "utf8").catch(() => undefined);
          // A failed read is not kept, so the next run tries the sidecar again.
          if (text === undefined) return;
          const fact = sidecar.fact(path, text);
          entry = { stamp, ...(fact ? { fact } : {}) };
        }
        if (key !== undefined) keptSidecars.set(key, entry);
        found.set(path, entry.fact);
      },
    );
    // In the order of the files, so the sum is the same every run.
    for (const { path } of files) {
      const fact = found.get(path);
      if (fact) sidecarFacts.push(fact);
    }
  }
  if (format.threadFallback) {
    for (const file of allFiles) {
      const id = machine.sessionId?.(file.path);
      if (id !== undefined) listed.add(threadHash(id));
    }
  }
  // Each parent's context. A parent among the files gives it from its cache entry or its read;
  // another is read alone when its stat stamp is not the one the cache keeps.
  const parent = format.parent;
  const contexts = new Map<string, ParentContext | Promise<ParentContext>>();
  /** Called with a parent's context, by the path of a parent among the files. */
  const parentDone = new Map<string, (context: ParentContext) => void>();
  const parentReads: ParentRead[] = [];
  if (parent) {
    const paths = new Set(files.map((file) => file.path));
    const alone = new Set<string>();
    for (const file of files) {
      const source = parent.path(file.path);
      if (source === undefined || contexts.has(source) || alone.has(source)) continue;
      if (!paths.has(source)) {
        alone.add(source);
        continue;
      }
      const { promise, resolve } = Promise.withResolvers<ParentContext>();
      contexts.set(source, promise);
      parentDone.set(source, (context) => {
        contexts.set(source, context);
        resolve(context);
      });
    }
    const byPath = new Map(allFiles.map((file) => [file.path, file]));
    await eachLimited([...alone], options.concurrency, async (source) => {
      const key = cache?.key(source);
      const prior = key === undefined ? undefined : cache?.getParent(key);
      const found = await parentFile(source, byPath);
      if (!found) contexts.set(source, { names: new Set() });
      else if (prior && found.stamp === prior.stamp) {
        contexts.set(source, prior);
        keptParents.set(key!, prior);
      } else {
        const { promise, resolve } = Promise.withResolvers<ParentContext>();
        contexts.set(source, promise);
        parentReads.push({
          found,
          done: (context) => {
            if (key !== undefined && context.stamp !== undefined) keptParents.set(key, context);
            resolve(context);
          },
        });
      }
    });
  }
  let cachedCount = 0;
  const metadata = new Accumulator();
  const sums = new Map<string, ReadSum>();
  const cachedSums = new Map<string, ReadSum>();
  const sumFor = (old: boolean, via: string | undefined, groups = sums) => {
    const group = `${old} ${via ?? ""}`;
    let read = groups.get(group);
    if (!read) {
      read = {
        via,
        sum: new Accumulator(
          old ? false : options.window,
          options.usageWindow,
          metadata,
          options.queries,
        ),
      };
      groups.set(group, read);
    }
    return read.sum;
  };
  const toRead: ToRead[] = [];
  const waiting: Waiting[] = [];
  const ids = new Set<string>();
  const idsWithSessions = new Set<string>();
  const orders = new Map(files.map((file, index) => [file.path, index]));
  const driven = await drivenIds;
  const drivenByThread = new Map([...(driven ?? [])].map(([id, via]) => [threadHash(id), via]));
  const sort = (file: TranscriptFile, parentContext: ParentContext | undefined) => {
    const id = machine.sessionId?.(file.path);
    const via = id === undefined ? undefined : drivenVia(driven, id);
    const old = file.mtimeMs < since.windowMs;
    const order = orders.get(file.path)!;
    const key = cache?.key(file.path);
    const asParent = parentDone.get(file.path);
    const previous = key === undefined ? undefined : cache?.get(key, "lazy");
    // A parent's entry holds when it keeps the names its lines gave, and a child's while its parent
    // gives the same answers.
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
      // Complete lines can still have provisional facts. Only the end state is needed for those.
      try {
        const fallback = format.threadFallback?.(cached.position.state, listed);
        const facts = cached.hasTail ? format.provisional?.(cached.position.state) : undefined;
        const tail = facts?.length ? foldFacts(harness, facts) : undefined;
        const sum = sumFor(old, via, cachedSums);
        sum.order = order;
        // The entire payload is checked before any counters change.
        if (fallback) sum.tally(fallbackThread(cached.tally, fallback));
        else cache.add(sum, cached);
        if (tail) sum.tally(fallback ? fallbackThread(tail, fallback) : tail);
        if (id !== undefined) {
          ids.add(id);
          if (cached.hasSessions || tail?.sessions.length) idsWithSessions.add(id);
        }
        kept.set(key, cached);
        cachedCount += 1;
        asParent?.({ names: new Set(cached.position.names) });
        return undefined;
      } catch (error) {
        if (!(error instanceof Malformed)) throw error;
      }
    }
    // A file that changed without growing may have been rewritten before the cached position.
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
    };
  };
  let cachedBytes = 0;
  const sortNow = (file: TranscriptFile, parentContext?: ParentContext) => {
    const read = sort(file, parentContext);
    if (read) toRead.push(read);
    cachedBytes += file.size - (read?.bytes ?? 0);
  };
  // Parents first, so a subagent whose parent the cache holds is sorted now.
  const subagents: [TranscriptFile, string][] = [];
  for (const file of files) {
    const source = parent?.path(file.path);
    if (source === undefined) sortNow(file);
    else subagents.push([file, source]);
  }
  for (const [file, source] of subagents) {
    const context = contexts.get(source)!;
    if (!(context instanceof Promise)) sortNow(file, context);
    else {
      const previous = cache?.get(cache.key(file.path), "lazy");
      const bytes = previous ? Math.max(0, file.size - previous.position.offset) : file.size;
      waiting.push({ file, context, bytes });
    }
  }
  return {
    harness,
    format,
    listed,
    drivenByThread,
    cache,
    whole: since.listMs === 0,
    kept,
    keptParents,
    keptSidecars,
    cachedCount,
    sumFor,
    toRead,
    waiting,
    parentReads,
    sort,
    ids,
    idsWithSessions,
    cachedBytes,
    sums,
    cachedSums,
    metadata,
    sidecar: sidecarFacts.length ? foldFacts(harness, sidecarFacts) : undefined,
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
const inheritActivityVia = (tally: Tally, drivenByThread: ReadonlyMap<string, string>): Tally => {
  const usage = tally.usage;
  if (!drivenByThread.size || !usage?.activity) return tally;
  const activity = usage.activity.map((cell) => {
    const via = cell.agent === undefined ? undefined : drivenByThread.get(cell.id);
    return via === undefined ? cell : { ...cell, via };
  });
  return { ...tally, usage: { ...usage, activity } };
};

/**
 * Reads every plan's files that the cache does not hold, largest first across harnesses, so the
 * last reads of a run are small ones. A subagent waiting on its parent is sorted once that parent
 * has been read, and read then if it must be. Each read is summed into its plan's `sums` as it
 * arrives, from the encoding the worker sent, and its cache entry is kept in that encoding. Every
 * CHECKPOINT_BYTES the entries kept so far are saved, so an interrupted run resumes from them.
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
  const reads = plans
    .flatMap((plan) => plan.toRead.map((read) => ({ plan, read })))
    .sort((a, b) => b.read.bytes - a.read.bytes);
  const toReadBytes = reads.reduce((sum, { read }) => sum + read.bytes, 0);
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
  const limited = limiter(options.concurrency);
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
  const readOne = async (
    plan: TranscriptPlan,
    { file, id, key, resume, bytes, order, old, via, parentContext, asParent }: ToRead,
  ) => {
    try {
      const job: TranscriptJob = {
        harness: plan.harness,
        path: file.path,
        ...(resume ? { position: resume.position } : {}),
        ...(parentContext ? { parentContext } : {}),
        ...(asParent ? { asParent: true } : {}),
        place: options.place,
      };
      const result = await (pool
        ? pool.read(job, bytes)
        : limited(() => readTranscriptTally(plan.format, job)));
      // An unreadable parent names nothing, as `readParentContext` says of one.
      asParent?.({ names: new Set(result?.names) });
      if (result === null) return;
      if (id !== undefined) plan.ids.add(id);
      const { strings } = result;
      let committed = { tally: openTally(result.fresh, strings), strings };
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
        const table = new StringTable();
        committed = {
          tally: openTally(encodeTally(joined.result(), table), table.strings),
          strings: table.strings,
        };
      }
      const tail = result.tail && openTally(result.tail, strings);
      const hasSessions = unchangedTally?.hasSessions ?? committed.tally.sessions.flat.length > 0;
      if (id !== undefined && (hasSessions || tail?.sessions.flat.length)) {
        plan.idsWithSessions.add(id);
      }
      const fallback = plan.format.threadFallback?.(result.position.state, plan.listed);
      // The cache keeps the transcript's own via; a driver's is the Scan's alone.
      const sum = plan.sumFor(old, via);
      sum.order = order;
      const add = (part: typeof committed) => {
        if (fallback) sum.tally(fallbackThread(decodeTally(part.tally, part.strings), fallback));
        else addTally(sum, part.tally, part.strings);
      };
      if (unchangedTally) {
        if (fallback) sum.tally(fallbackThread(unchangedTally.tally, fallback));
        else plan.cache!.add(sum, unchangedTally);
      } else add(committed);
      if (tail) add({ tally: tail, strings });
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
          hasTail:
            tail !== undefined ||
            (!file.path.endsWith(".zst") && result.position.offset < file.size),
          position: result.position,
        };
        plan.kept.set(
          key,
          unchangedTally
            ? {
                ...updated,
                hasSessions,
                get tally() {
                  return unchangedTally.tally;
                },
              }
            : cache.keep(updated, committed.tally, committed.strings),
        );
        checkpointAfter(bytes);
      }
    } finally {
      progress.done += 1;
      progress.doneBytes += bytes;
      options.onProgress?.({ ...progress });
    }
  };
  const readAlone = async (plan: TranscriptPlan, { found, done }: ParentRead) => {
    const job = { harness: plan.harness, found };
    done(
      await (pool
        ? pool.parent(job, found.file.size)
        : limited(() => readParentNames(plan.format, job))),
    );
  };
  const sortWaiting = async (plan: TranscriptPlan, { file, context }: Waiting) => {
    const read = plan.sort(file, await context);
    progress.doneBytes += file.size - (read?.bytes ?? 0);
    if (read) return readOne(plan, read);
    progress.done += 1;
    options.onProgress?.({ ...progress });
  };
  // The pool queues every read and starts each when a thread is free; this thread reads a few at once.
  await Promise.all([
    ...reads.map(({ plan, read }) => readOne(plan, read)),
    ...plans.flatMap((plan) => [
      ...plan.parentReads.map((read) => readAlone(plan, read)),
      ...plan.waiting.map((waiting) => sortWaiting(plan, waiting)),
    ]),
  ]);
  await checkpoint;
};

/** The tallies of the files a plan read and of those its cache holds unchanged, summed within the windows. */
export const summedTallies = (plan: TranscriptPlan): Tally[] => {
  const tallies: Tally[] = [];
  // In a fixed order, whatever order the reads ended in.
  const reads = [...plan.sums].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // Keep the fresh reads first when two first turns have identical times and token counts.
  for (const { via, sum } of [...reads.map(([, read]) => read), ...plan.cachedSums.values()]) {
    tallies.push(
      via === undefined
        ? inheritActivityVia(sum.result(), plan.drivenByThread)
        : relabelTally(sum.result(), via),
    );
  }
  const metadata = plan.metadata.result();
  if (metadata.usage) tallies.push(metadata);
  return tallies;
};
