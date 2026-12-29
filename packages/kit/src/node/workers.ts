import { isMainThread, parentPort, threadId, Worker } from "node:worker_threads";
import {
  foldFacts,
  type Fact,
  type Harness,
  type Place,
  type SessionDriver,
  type TranscriptFormat,
} from "../index.ts";
import { takeAccumulator, releaseAccumulator, type QueryMode } from "../sum.ts";
import { decodeValue, encodeValue } from "./cache.ts";
import { StringTable } from "./cache-table.ts";
import { encodeTally } from "./cache-tally.ts";
import {
  collectParent,
  readTranscript,
  type ParentContext,
  type ParentFile,
  type ReadOptions,
  type ReadPosition,
} from "./reader.ts";
import type { MachineStore } from "./scan.ts";
import {
  readDrivers,
  readStores,
  type DriversRead,
  type DriversRequest,
  type StoresRead,
  type StoresRequest,
} from "./scan-stores.ts";

/** One transcript file to read, from `position` when its guard still matches. */
export interface TranscriptJob {
  readonly harness: string;
  readonly path: string;
  /** Plain file size already known from the directory walk. */
  readonly size?: number;
  readonly position?: ReadPosition;
  /** The machine the file is on, passed to every `parse`. */
  readonly place?: Place;
  readonly parentContext?: ParentContext;
  /** The file is a parent: collect the names it gives its subagents (`ReadOptions.asParent`). */
  readonly asParent?: boolean;
  /**
   * Which query-only tally parts to fold (default `"all"`, required for cached entries).
   * `--no-cache` scans forward their actual mode to skip building and cloning unused query tables.
   */
  readonly queries?: QueryMode;
  /** Skip encoding the resume state for a scan without a cache. */
  readonly cache?: boolean;
}

/** A parent transcript that is not read for its own counters, read for its names alone. */
export interface ParentJob {
  readonly harness: string;
  readonly found: ParentFile;
}

/**
 * The counters of one transcript file read from disk, in the cache's encoding (`encodeTally`):
 * flat arrays whose strings are indices into `strings`, which a worker sends in place of the
 * object graphs a Tally is.
 */
export interface TranscriptRead {
  /** The counters of the complete lines read, from `position` when `resumed`, else from the start. */
  readonly fresh: unknown[];
  /** A null hint rules out a fallback without decoding the resume state. */
  readonly fallbackHint: { from: string; to: string } | null;
  /** Resume state in the same string table as the tally. */
  readonly encodedState?: unknown;
  /** Uncommitted counters, recomputed on the next read; absent when the reader returned no uncommitted Facts. */
  readonly tail?: unknown[];
  readonly strings: string[];
  readonly position: ReadPosition;
  readonly resumed: boolean;
  /** For a job `asParent`: the names it gives its subagents, its unterminated last line's included. */
  readonly names?: string[];
}

const EMPTY_SET: ReadonlySet<string> = new Set();

/**
 * Reads one transcript file and folds its Facts, from the job's position when its guard matches
 * and else in full. Returns null when the file cannot be read.
 */
export const readTranscriptTally = async (
  format: TranscriptFormat<unknown>,
  job: TranscriptJob,
  options?: ReadOptions,
): Promise<TranscriptRead | null> => {
  const placed = {
    ...options,
    ...(job.size !== undefined && options?.size === undefined ? { size: job.size } : {}),
    ...(job.place && !options?.place ? { place: job.place } : {}),
    ...(job.parentContext ? { parentContext: job.parentContext } : {}),
    ...(job.asParent ? { asParent: true } : {}),
  };
  const queries = job.queries ?? "all";
  const folded = takeAccumulator(queries);
  try {
    let started = false;
    const read = await readTranscript<unknown, Fact>(job.path, format, job.position, placed, () => {
      if (started) folded.reset();
      started = true;
      return (fact) => folded.fact(job.harness, fact);
    });
    if (read === null) return null;
    const table = new StringTable();
    return {
      fallbackHint: format.threadFallback?.(read.position.state, EMPTY_SET) ?? null,
      fresh: encodeTally(folded.result(), table),
      ...(read.tail.length > 0
        ? { tail: encodeTally(foldFacts(job.harness, read.tail, queries), table) }
        : {}),
      ...(job.cache === false ? {} : { encodedState: encodeValue(read.position.state, table) }),
      strings: table.strings,
      position: read.position,
      resumed: read.resumed,
      ...(read.names ? { names: read.names } : {}),
    };
  } finally {
    releaseAccumulator(folded);
  }
};

/** Reads a parent transcript's names, for a job `readParentNames` or a pool's `parent` was given. */
export const readParentNames = (
  format: TranscriptFormat<unknown>,
  { found }: ParentJob,
  options?: ReadOptions,
): Promise<ParentContext> => {
  if (!format.parent) throw new Error("This transcript format names no parent");
  return collectParent(found, format.parent, options);
};

type Request =
  | { readonly id: number; readonly job: TranscriptJob }
  | { readonly id: number; readonly parent: ParentJob };
type Response =
  | { readonly id: number; readonly read: TranscriptRead | ParentContext | null }
  | { readonly id: number; readonly error: string };

/** What a worker needs to read the stores and drivers a request names: they hold functions, so they are looked up. */
export interface StoreLookup {
  readonly harness: (id: string) => Harness | undefined;
  /** The stores no harness owns, which `scanMachine`'s `stores` option may name. */
  readonly stores: readonly MachineStore[];
  /** The drivers `scanMachine`'s `drivers` option may name. */
  readonly drivers: readonly SessionDriver[];
}

/** A read of the drivers' records, or of the session stores, that a worker thread does. */
export type StoreRequest =
  | { readonly drivers: DriversRequest }
  | { readonly stores: StoresRequest };
type StoreResponse = { readonly id: number; readonly read: DriversRead | StoresRead } | Response;

const serveStores = async (
  request: StoreRequest,
  lookup: StoreLookup,
  sessions: Map<string, DriversRead["sessions"]>,
  id: number,
) => {
  if ("drivers" in request) {
    const { names, place, sinceMs, cache } = request.drivers;
    // In the order the scan names them: the Facts of a harness do not depend on the listing.
    const drivers = names.map((name) => {
      const driver = lookup.drivers.find((each) => each.name === name);
      if (!driver) throw new Error(`the store reader has no driver ${name}`);
      return driver;
    });
    const read = await readDrivers(drivers, place, sinceMs, { sync: true, cache });
    if (!read.sessions.length) return read;
    // Planning needs the ids. Only this worker folds the sessions, once, in the stores read.
    const driverHandle = `${threadId}:${id}`;
    sessions.set(driverHandle, read.sessions);
    return { ...read, sessions: [], driverHandle };
  }
  const { machines, extra, place, usage, listed, withSessions, driven } = request.stores;
  const { driverHandle } = driven;
  const records = driverHandle ? sessions.get(driverHandle) : driven.sessions;
  if (!records) throw new Error("Missing or already consumed driver sessions");
  if (driverHandle) sessions.delete(driverHandle);
  const owned = machines.flatMap((id) => {
    const harness = lookup.harness(id);
    if (!harness) throw new Error(`the store reader has no harness ${id}`);
    return harness.machine ? [{ harness, machine: harness.machine }] : [];
  });
  const stores = new Map<string, MachineStore>();
  for (const store of lookup.stores) {
    const id = store.id ?? store.name;
    const key = JSON.stringify([store.harness, id]);
    if (stores.has(key))
      throw new Error(`the store reader has duplicate store ${store.harness}/${id}`);
    stores.set(key, store);
  }
  const named = extra.map(({ harness, id }) => {
    const store = stores.get(JSON.stringify([harness, id]));
    if (!store) throw new Error(`the store reader has no store ${harness}/${id}`);
    return store;
  });
  return readStores(
    owned,
    named,
    place,
    usage,
    listed,
    withSessions,
    { ...driven, sessions: records },
    request.stores.cache,
    { titlesOnly: request.stores.titlesOnly },
  );
};

/**
 * Serves `scanMachine`'s reads in a worker thread. The module passed as its `worker` option calls
 * it with the formats of the harnesses it may be asked to read, by harness id. The module passed
 * as `storeWorker` also supplies where to find harnesses, stores and drivers:
 *
 *   serveTranscripts((id) => findHarness(id)?.machine?.transcripts, { harness: findHarness, stores, drivers });
 */
export const serveTranscripts = (
  formatOf: (harness: string) => TranscriptFormat<unknown> | undefined,
  lookup?: StoreLookup,
): void => {
  if (isMainThread || !parentPort) throw new Error("serveTranscripts runs in a worker thread");
  const port = parentPort;
  const sessions = new Map<string, DriversRead["sessions"]>();
  port.on("message", async (message: Request | { id: number; store: StoreRequest }) => {
    let response: StoreResponse;
    try {
      if ("store" in message) {
        if (!lookup) throw new Error("This worker reads no stores");
        response = {
          id: message.id,
          read: await serveStores(message.store, lookup, sessions, message.id),
        };
      } else {
        const { harness } = "job" in message ? message.job : message.parent;
        const format = formatOf(harness);
        if (!format) throw new Error(`No transcript format for ${harness}`);
        // A worker does nothing but read, so blocking reads cost it no other work.
        const read =
          "job" in message
            ? await readTranscriptTally(format, message.job, {
                sync: true,
                ...(message.job.size !== undefined ? { size: message.job.size } : {}),
              })
            : await readParentNames(format, message.parent, { sync: true });
        // Send the state once. The receiver decodes it only for formats needing a fallback.
        if (read && "encodedState" in read)
          Object.defineProperty(read.position, "state", { enumerable: false });
        response = { id: message.id, read };
      }
    } catch (error) {
      response = {
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    port.postMessage(response);
  });
};

/**
 * Reads transcripts on worker threads running a module that calls `serveTranscripts`. Reads wait
 * in one queue, largest first, and each goes to a thread with nothing to do, so the last reads of
 * a run are small ones and no thread finishes long before the others.
 */
export interface TranscriptPool {
  /** Threads started so far. */
  readonly size: number;
  /** Starts threads until there are `size`; reads queued before the first one wait for it. */
  grow(size: number): void;
  /** Reads `job`, which reads `bytes` from disk. */
  read(job: TranscriptJob, bytes: number): Promise<TranscriptRead | null>;
  /** Reads a parent transcript's names; `bytes` is its size. */
  parent(job: ParentJob, bytes: number): Promise<ParentContext>;
  close(): Promise<void>;
}

/**
 * Reads each thread holds at once: the next one waits in its message queue, so the thread starts
 * it as soon as the last ends instead of waiting on a message from this one. More would leave
 * reads queued behind a busy thread while another runs out.
 */
const READS_PER_WORKER = 2;

/** Most objects die young. Leave room in old space for decoding a full 8 MiB line. */
const READER_LIMITS = { maxYoungGenerationSizeMb: 4, maxOldGenerationSizeMb: 64 };

/** Transcript parsers read paths, never `env`, so omit `env` from worker IPC. */
const EMPTY_ENV: Readonly<Record<string, string | undefined>> = {};
const transcriptPlace = (place: Place): Place => ({ ...place, env: EMPTY_ENV });

export const openTranscriptPool = (url: URL | string, size = 0): TranscriptPool => {
  type Queued = {
    readonly request: Request;
    readonly bytes: number;
    readonly resolve: (read: never) => void;
    readonly reject: (error: Error) => void;
  };
  type Slot = { readonly worker: Worker; readonly pending: Map<number, Queued> };
  const slots: Slot[] = [];
  const queue: Queued[] = [];
  let next = 0;
  let closed = false;
  let failure: Error | undefined;

  const comesFirst = (left: Queued, right: Queued) =>
    left.bytes > right.bytes || (left.bytes === right.bytes && left.request.id < right.request.id);

  const enqueue = (read: Queued) => {
    let index = queue.length;
    queue.push(read);
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (!comesFirst(read, queue[parent]!)) break;
      queue[index] = queue[parent]!;
      index = parent;
    }
    queue[index] = read;
  };

  const dequeue = (): Queued => {
    const first = queue[0]!;
    const last = queue.pop()!;
    if (queue.length === 0) return first;
    let index = 0;
    for (;;) {
      const left = 2 * index + 1;
      if (left >= queue.length) break;
      const right = left + 1;
      const child = right < queue.length && comesFirst(queue[right]!, queue[left]!) ? right : left;
      if (!comesFirst(queue[child]!, last)) break;
      queue[index] = queue[child]!;
      index = child;
    }
    queue[index] = last;
    return first;
  };

  const dispatch = () => {
    if (closed || failure) return;
    while (queue.length) {
      let slot: Slot | undefined;
      for (const candidate of slots) {
        if (candidate.pending.size >= READS_PER_WORKER) continue;
        if (!slot || candidate.pending.size < slot.pending.size) slot = candidate;
        if (slot.pending.size === 0) break;
      }
      if (!slot) return;
      const largest = dequeue();
      slot.pending.set(largest.request.id, largest);
      slot.worker.postMessage(largest.request);
    }
  };

  const rejectReads = (error: Error) => {
    for (const { reject } of queue) reject(error);
    queue.length = 0;
    for (const { pending } of slots) {
      for (const { reject } of pending.values()) reject(error);
      pending.clear();
    }
  };

  const fail = (error: Error) => {
    if (closed || failure) return;
    failure = error;
    rejectReads(error);
  };

  const start = (): Slot => {
    const slot: Slot = {
      worker: new Worker(url, { resourceLimits: READER_LIMITS }),
      pending: new Map(),
    };
    slot.worker.on("message", (response: Response) => {
      const waiting = slot.pending.get(response.id);
      if (!waiting) return;
      slot.pending.delete(response.id);
      if ("error" in response) waiting.reject(new Error(response.error));
      else {
        const { read } = response;
        if (read && "encodedState" in read) {
          const { encodedState, strings } = read;
          let state: unknown;
          Object.defineProperty(read.position, "state", {
            enumerable: true,
            get: () => (state ??= decodeValue(encodedState, strings)),
          });
        }
        waiting.resolve(read as never);
      }
      dispatch();
    });
    slot.worker.on("error", fail);
    slot.worker.on("exit", (code) =>
      fail(new Error(`A transcript reader exited with code ${code}`)),
    );
    return slot;
  };

  const ask = <Read>(
    request: { job: TranscriptJob } | { parent: ParentJob },
    bytes: number,
  ): Promise<Read> =>
    new Promise((resolve, reject) => {
      if (failure || closed) {
        reject(failure ?? new Error("The transcript readers are closed"));
        return;
      }
      enqueue({ request: { id: next++, ...request }, bytes, resolve, reject });
      dispatch();
    });

  const pool: TranscriptPool = {
    get size() {
      return slots.length;
    },
    grow: (size) => {
      if (closed || failure) return;
      while (slots.length < size) slots.push(start());
      dispatch();
    },
    read: (job, bytes) =>
      ask({ job: job.place ? { ...job, place: transcriptPlace(job.place) } : job }, bytes),
    parent: (job, bytes) => ask({ parent: job }, bytes),
    close: async () => {
      if (closed) return;
      closed = true;
      rejectReads(new Error("The transcript readers are closed"));
      await Promise.all(slots.map(({ worker }) => worker.terminate()));
    },
  };
  pool.grow(size);
  return pool;
};

/** One worker thread that reads the drivers' records and the session stores, as `serveTranscripts` serves them. */
export interface StoreReader {
  /** Pass the result to this reader's stores once. The worker keeps the sessions until then or close. */
  drivers(request: DriversRequest): Promise<DriversRead>;
  stores(request: StoresRequest): Promise<StoresRead>;
  close(): Promise<void>;
}

/** The place as a worker can be given it: `process.env` itself cannot be cloned. */
const cloneable = (place: Place): Place => ({ ...place, env: { ...place.env } });

export const openStoreReader = (url: URL | string): StoreReader => {
  const worker = new Worker(url);
  const pending = new Map<
    number,
    { resolve: (read: never) => void; reject: (error: Error) => void }
  >();
  let next = 0;
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    for (const { reject } of pending.values()) reject(failure);
    pending.clear();
  };
  worker.on("message", (response: StoreResponse) => {
    const waiting = pending.get(response.id);
    if (!waiting) return;
    pending.delete(response.id);
    if ("error" in response) waiting.reject(new Error(response.error));
    else waiting.resolve(response.read as never);
  });
  worker.on("error", fail);
  worker.on("exit", (code) => fail(new Error(`A store reader exited with code ${code}`)));
  const ask = <Read>(store: StoreRequest): Promise<Read> =>
    new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      const id = next++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, store });
    });
  return {
    drivers: (request) => ask({ drivers: { ...request, place: cloneable(request.place) } }),
    stores: (request) => ask({ stores: { ...request, place: cloneable(request.place) } }),
    close: async () => {
      await worker.terminate();
    },
  };
};
