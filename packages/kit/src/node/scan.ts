import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { availableParallelism, homedir, hostname } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import {
  ACTIVITY_SECONDS,
  SIGNALS,
  retainUsageAgents,
  titleKey,
  type Day,
  type Grade,
  type Item,
  type Scan,
  type Signal,
  type Usage,
  type UsageActivityCell,
  type UsageSkillCell,
  type UsageThreadCell,
  type UsageTitle,
  type UsageTokenCell,
} from "@loadsheet/schema";
import {
  buildScan,
  type Harness,
  type HarnessScan,
  type Place,
  type ProjectHint,
  type PullLink,
  type ThreadLink,
  type SessionDriver,
  type SessionStore,
  type Tally,
} from "../index.ts";
import { Accumulator, type QueryMode } from "../sum.ts";
import { codeKey } from "./cache-key.ts";
import { defaultCacheDir } from "./cache.ts";
import { createProjectResolver } from "./projects.ts";
import { reachesOf, withReach } from "./reach.ts";
import {
  planTally,
  planTranscripts,
  readPlans,
  type PlanOptions,
  type TranscriptPlan,
} from "./scan-plans.ts";
import { harnessFiles, scanReads, type ScanReads } from "./scan-sources.ts";
import {
  readDrivers,
  readStores,
  sumUsage,
  type DriversRead,
  type MachineHarness,
  type StoresRead,
} from "./scan-stores.ts";
import { probeDriver } from "./store-cache.ts";
import {
  openStoreReader,
  openTranscriptPool,
  type StoreReader,
  type TranscriptPool,
} from "./workers.ts";

export type { QueryMode } from "../sum.ts";

export interface ScanMachineOptions {
  /** The harnesses to read; those without a `machine` reader are skipped. */
  readonly harnesses: readonly Harness[];
  /** Days of history for sessions, items and their counters, today included. */
  readonly days: number;
  /**
   * Days of usage history, today included; default every day the machine still has a record of.
   * Usage is not cut by `days`: transcripts older than it, and stores, are read for usage only.
   */
  readonly usageDays?: number;
  /**
   * Days of transcripts to read, today included; default as far back as usage goes. A session with
   * a file changed in them is read whole, so its days in them count as they do in a full read.
   * Unlike `usageDays`, it cuts neither older days of what is read nor stores and drivers.
   */
  readonly transcriptDays?: number;
  /** The tool and version writing the Scan, such as `loadsheet@0.0.1`. */
  readonly tool: string;
  /**
   * A module of each package the harnesses' adapters come from, as `import.meta.resolve` gives it.
   * The cache then lasts until the code that fills it changes (`codeKey`: kit, those packages,
   * everything they depend on, and the `worker` modules), whatever the `tool`.
   * Without it nothing tells when the adapters changed, so a new `tool` starts the cache cold.
   */
  readonly adapterModules?: readonly string[];
  /** The machine's name; default the hostname. */
  readonly machine?: string;
  /** The scan time, which sets the window's last day; default now. */
  readonly now?: Date;
  /** Where things are; default this user's home and environment. */
  readonly place?: Place;
  /**
   * The cache directory, or false to read every transcript in full and write nothing; default
   * `defaultCacheDir(place)`. It is loadsheet's own: loadsheet makes it readable by this user
   * only, and writes no cache in a directory it cannot make so.
   */
  readonly cacheDir?: string | false;
  /** Transcript files read at once on this thread, when no worker reads them; default 16. */
  readonly concurrency?: number;
  /**
   * A module that calls `serveTranscripts` with the harnesses' formats. When given, and there is
   * enough to read, transcripts the cache does not hold are read on worker threads running it,
   * so a first run uses more than one core; else they are read on this thread.
   */
  readonly worker?: URL | string;
  /** Opts into reading stores and driver records in a module that supplies their `StoreLookup`. */
  readonly storeWorker?: URL | string;
  /** The most worker threads to start; default one fewer than the cores. */
  readonly workers?: number;
  /** Bytes to read below which no worker thread starts; default MIN_POOLED_BYTES. */
  readonly minPooledBytes?: number;
  /**
   * Session stores no harness here owns, each with the id its Coverage row takes when it cannot be
   * read, such as the host's database of the agents it drives. Their Facts name their own harness.
   */
  readonly stores?: readonly MachineStore[];
  /**
   * Tools that drive other agents and keep a record of each session, such as Paseo. A session one
   * recorded counts under its via: its transcripts' tallies are relabeled when they are summed, so
   * the cache keeps the via the transcript gives, and a store with a `driven` harness gets its ids.
   * What a record alone says counts only for a harness this scan reads no usage of.
   */
  readonly drivers?: readonly SessionDriver[];
  /** Called as transcript files are read: how many files and bytes of how many are done. */
  readonly onProgress?: (progress: ScanProgress) => void;
  /**
   * Which query-only tally parts to fold during the scan: `"none"` skips all of them, `"rules"`
   * keeps only `spend` and `wakes` inside the report window (for `withRuleUsage`), and `"all"`
   * keeps every query table (bypassing the two-tier scan rollup). Defaults to `"all"` when
   * `onTallies` or `talliesOnly` is given, else `"none"`.
   */
  readonly queries?: QueryMode;
  /**
   * Called once with each harness's Items and its transcripts' Tally, the cached ones decoded and
   * the fresh ones summed, cut to the windows: before the stores add to it, projects resolve or
   * activity is cut to its last days.
   */
  readonly onTallies?: (parts: readonly HarnessScan[], stores: StoresQueried) => void;
}

/** Local store data for queries, separate from the transcript tallies. */
export interface StoresQueried {
  readonly pulls: readonly PullLink[];
  readonly titles: readonly UsageTitle[];
  /** Each session's the host thread and the thread that opened it, for the stores that say. */
  readonly threadLinks: readonly ThreadLink[];
}

/** A session store and the id its Coverage row takes when it cannot be read. */
export type MachineStore = SessionStore & { readonly harness: string };

/** How far a scan has got through every harness's transcript files. */
export interface ScanProgress {
  /** Files read, from the cache or in full. */
  readonly done: number;
  /** Files to read. */
  readonly total: number;
  /** Bytes read, counting those the cache holds as read at once. */
  readonly doneBytes: number;
  /** Bytes of every file to read. */
  readonly totalBytes: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (ms: number): Day => new Date(ms).toISOString().slice(0, 10);

/** The window of `days` days ending on `now`'s UTC day, and the instant it starts. */
export const scanWindow = (now: Date, days: number): { window: [Day, Day]; sinceMs: number } => {
  if (!Number.isSafeInteger(days) || days < 1)
    throw new Error("days must be a whole number of 1 or more");
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const sinceMs = today - (days - 1) * DAY_MS;
  return { window: [dayOf(sinceMs), dayOf(today)], sinceMs };
};

/** Less than this to read is read on this thread: starting a worker would cost more than it saves. */
export const MIN_POOLED_BYTES = 32 * 1024 * 1024;
/** Minimum work equivalent credited per file for open, stat, read and parse overhead. */
const PER_FILE_POOLED_BYTES = 16 * 1024;

/**
 * The worker threads worth starting for `files` files holding `bytes` bytes, at most `max`. Each
 * thread costs a start and a share of the cores and memory it runs beside, so the best count grows
 * far slower than the work: measured on 100 MB, 300 MB, 1.35 GB, 2.6 GB and 8 GB of transcripts it
 * was about 4, 6, 7, 6 to 11 and 11 to 15 threads, the fourth root of the MB, times 1.25. One
 * thread per 32 MB ran 10 to 20% slower from 300 MB up, using up to 30% more CPU. Many tiny files
 * pay per-file open/read/parse overhead even when total bytes are small, so each file counts as at
 * least `PER_FILE_POOLED_BYTES`.
 */
export const workersFor = (
  files: number,
  bytes: number,
  max: number,
  minPooledBytes = MIN_POOLED_BYTES,
): number => {
  if (files < 1 || max < 1) return 0;
  const effectiveBytes = Math.max(bytes, files * PER_FILE_POOLED_BYTES);
  if (effectiveBytes < minPooledBytes) return 0;
  const best = Math.floor(1.25 * (effectiveBytes / (1024 * 1024)) ** 0.25);
  return Math.max(1, Math.min(max, files, best));
};

const herePlace = (): Place => ({
  home: homedir(),
  env: process.env,
  cwd: process.cwd(),
  pathStyle: process.platform === "win32" ? "win32" : "posix",
});

const git = promisify(execFile);

const GIT_OVERRIDES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES"] as const;

/** Synchronously resolve git worktree roots when no git env overrides are set. */
const gitRootsSync = (place: Place): Place | undefined => {
  if (!place.cwd || place.gitWorktree) return place;
  if (GIT_OVERRIDES.some((key) => place.env[key] !== undefined || process.env[key] !== undefined)) {
    return undefined;
  }
  try {
    let dir = realpathSync.native(place.cwd);
    for (;;) {
      const dot = join(dir, ".git");
      const info = statSync(dot, { throwIfNoEntry: false });
      if (info?.isDirectory() && existsSync(join(dot, "HEAD"))) {
        return { ...place, gitWorktree: dir, gitMainWorktree: dir };
      }
      if (info?.isFile()) {
        if (info.size > 4096) return place;
        const target = /^gitdir: (.+?)\s*$/u.exec(readFileSync(dot, "utf8"))?.[1];
        if (!target) return place;
        const gitDir = resolve(dir, target);
        if (!existsSync(join(gitDir, "HEAD"))) return place;
        const pointer = join(gitDir, "commondir");
        const file = statSync(pointer, { throwIfNoEntry: false });
        if (file && (!file.isFile() || file.size > 4096)) return place;
        const common = realpathSync.native(
          file ? resolve(gitDir, readFileSync(pointer, "utf8").trimEnd()) : gitDir,
        );
        const gitMainWorktree = basename(common) === ".git" ? dirname(common) : dir;
        return { ...place, gitWorktree: dir, gitMainWorktree };
      }
      const parent = dirname(dir);
      if (parent === dir) return place;
      dir = parent;
    }
  } catch {
    return place;
  }
};

/** Resolve the launch folder once, including a linked checkout’s main worktree. */
const withGitRoots = async (place: Place): Promise<Place> => {
  const direct = gitRootsSync(place);
  if (direct) return direct;
  try {
    const env = { ...process.env };
    for (const key of GIT_OVERRIDES) if (place.env[key] !== undefined) env[key] = place.env[key];
    const { stdout } = await git(
      "git",
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
      { cwd: place.cwd, env, timeout: 2000, windowsHide: true },
    );
    const [gitWorktree, common] = stdout.trimEnd().split(/\r?\n/u);
    if (!gitWorktree || !common) return place;
    const gitMainWorktree = common.endsWith("/.git") ? posix.dirname(common) : gitWorktree;
    return { ...place, gitWorktree, gitMainWorktree };
  } catch {
    return place;
  }
};

/**
 * What is installed on this machine for each harness with a `machine` reader, read as scanMachine
 * reads it, without any session: the Items of this machine's own disk, and no other machine's.
 */
export const machineItems = async (
  harnesses: readonly Harness[],
  place: Place = herePlace(),
): Promise<Item[]> => {
  return (await itemsByHarness(harnesses, place)).flat();
};

const itemsByHarness = async (harnesses: readonly Harness[], place: Place) => {
  const projectPlace = gitRootsSync(place) ?? (await withGitRoots(place));
  const reads = scanReads();
  return Promise.all(
    harnesses.map(async ({ machine }) => {
      if (!machine) return [];
      const { files } = await harnessFiles(machine, projectPlace, reads);
      return files ? machine.inventory(files, projectPlace) : [];
    }),
  );
};

/** The worker pool a scan starts once its listings show enough to read, and what they showed. */
interface PoolState {
  pool: TranscriptPool | undefined;
  plannedFiles: number;
  plannedBytes: number;
}

/**
 * Grows the pool by a plan's reads. It starts once a listing shows enough to read, and grows by
 * each next one, so threads start while other harnesses are listed. Starting them before any
 * listing costs a small first run more than it saves a large one.
 */
const growPool = (
  state: PoolState,
  plan: TranscriptPlan,
  options: ScanMachineOptions,
  maxWorkers: number,
): void => {
  state.plannedFiles += plan.toRead.length + plan.waiting.length + plan.parentReads.length;
  state.plannedBytes += [...plan.toRead, ...plan.waiting].reduce(
    (sum, read) => sum + read.bytes,
    0,
  );
  state.plannedBytes += plan.parentReads.reduce((sum, { found }) => sum + found.file.size, 0);
  const size = workersFor(
    state.plannedFiles,
    state.plannedBytes,
    maxWorkers,
    options.minPooledBytes,
  );
  if (!options.worker || size < 1) return;
  state.pool ??= openTranscriptPool(options.worker);
  state.pool.grow(size);
};

/** What is installed for one harness, and what its files say of its settings and projects. */
const inventoryOf = async (
  { harness, machine }: MachineHarness,
  place: Place,
  reads: ScanReads,
) => {
  const { installed, files } = await harnessFiles(machine, place, reads);
  const rejectedSkills: NonNullable<HarnessScan["rejectedSkills"]>[number][] = [];
  const [items, contextWindow, settings, projects] = files
    ? await Promise.all([
        machine.inventory(files, place, (item, path) => rejectedSkills.push({ item, path })),
        machine.contextWindow?.(files, place),
        machine.settings?.(files, place),
        machine.projects?.(files, place),
      ])
    : [[], undefined, undefined, undefined];
  return { harness, installed, items, rejectedSkills, contextWindow, settings, projects };
};

type Inventory = Awaited<ReturnType<typeof inventoryOf>>;

const cacheCode = ({ adapterModules, tool, worker, storeWorker }: ScanMachineOptions) =>
  adapterModules
    ? codeKey(
        adapterModules,
        [worker, storeWorker].filter((module) => module !== undefined).map(String),
      )
    : `${codeKey([])} ${tool}`;

/**
 * Lists every harness's transcripts at once and calls `planned` with each plan. All settle before
 * any failure is thrown, so no listing opens the pool after the scan has closed it.
 */
const planAll = async (
  machines: readonly MachineHarness[],
  place: Place,
  since: { listMs: number; windowMs: number; wholeSessions?: boolean },
  options: PlanOptions,
  driven: Promise<DriversRead>,
  planned: (plan: TranscriptPlan) => void,
): Promise<Map<string, TranscriptPlan>> => {
  const settled = await Promise.allSettled(
    machines.map(async ({ harness, machine }) => {
      const ids = driven.then(({ ids }) => ids.get(harness.id));
      ids.catch(() => {});
      const plan = await planTranscripts(machine, harness.id, place, since, options, ids);
      if (plan) planned(plan);
      return plan;
    }),
  );
  const plans = new Map<string, TranscriptPlan>();
  for (const result of settled) {
    if (result.status === "rejected") throw result.reason;
    if (result.value) plans.set(result.value.harness, result.value);
  }
  return plans;
};

/** One harness's part of the Scan before the stores are read: its Items and its transcripts' tally. */
const transcriptPart = (
  { harness, installed, items, rejectedSkills, contextWindow, settings }: Inventory,
  plan: TranscriptPlan | undefined,
): HarnessScan => ({
  harness: harness.id,
  installed,
  signals: harness.signals,
  items,
  ...(rejectedSkills.length ? { rejectedSkills } : {}),
  tally: plan ? planTally(plan) : EMPTY,
  ...(contextWindow === undefined ? {} : { contextWindow }),
  ...(settings === undefined ? {} : { settings }),
});

/** `part` with what the stores said of its harness: whether it is unread, and what they backfilled. */
const withStores = (part: HarnessScan, stored: StoresRead): HarnessScan => ({
  ...part,
  ...(stored.unread.has(part.harness) ? { unread: stored.unread.get(part.harness) } : {}),
  ...(stored.backfill.has(part.harness) ? { backfill: stored.backfill.get(part.harness) } : {}),
});

/**
 * A row for each store no harness owns, only to say it could not be read. It is not installed, so
 * no sheet is made for it.
 */
const unownedParts = (parts: readonly HarnessScan[], stored: StoresRead): HarnessScan[] =>
  [...stored.unread]
    .filter(([harness]) => !parts.some((part) => part.harness === harness))
    .map(([harness, unread]) => ({
      harness,
      installed: false,
      signals: NO_SIGNALS,
      items: [],
      tally: EMPTY,
      unread,
    }));

interface TallySelection {
  readonly items: boolean;
  readonly transcripts: boolean;
  readonly titles: boolean;
}

interface MachineTallies {
  parts: Pick<HarnessScan, "harness" | "items" | "tally">[];
  stores: StoresQueried;
}

const queried = (stored: StoresRead): StoresQueried => ({
  pulls: stored.pulls ?? [],
  titles: stored.usage?.titles ?? [],
  threadLinks: stored.threadLinks ?? [],
});

/** Read just the requested transcript and inventory data, plus any explicit stores, without building a Scan. */
export function scanMachine(
  options: ScanMachineOptions & { talliesOnly: TallySelection; onTallies?: never },
): Promise<MachineTallies>;
/**
 * Scans this machine: for each harness with a `machine` reader, whether it is installed, what is
 * installed for it, the counters of its sessions that started in the last `days` days, and its
 * usage over the last `usageDays` days, or every day it has a record of. Only the cache directory
 * is written.
 */
export function scanMachine(options: ScanMachineOptions & { talliesOnly?: never }): Promise<Scan>;
export async function scanMachine(
  options: ScanMachineOptions & { talliesOnly?: TallySelection },
): Promise<Scan | MachineTallies> {
  const only = options.talliesOnly;
  const now = options.now ?? new Date();
  const place = options.place ?? herePlace();
  const cacheDir =
    only && !only.transcripts && !only.titles && !options.stores?.length
      ? false
      : (options.cacheDir ?? defaultCacheDir(place));
  const maxWorkers = options.workers ?? availableParallelism() - 1;
  const { window, sinceMs } = scanWindow(now, options.days);
  const usage: { window: [Day, Day]; sinceMs: number } =
    options.usageDays === undefined
      ? { window: [dayOf(0), window[1]], sinceMs: 0 }
      : scanWindow(now, options.usageDays);
  const since =
    options.transcriptDays === undefined
      ? { listMs: Math.min(sinceMs, usage.sinceMs), windowMs: sinceMs }
      : {
          listMs: scanWindow(now, options.transcriptDays).sinceMs,
          windowMs: sinceMs,
          wholeSessions: true,
        };

  const state: PoolState = { pool: undefined, plannedFiles: 0, plannedBytes: 0 };
  const machines = options.harnesses.flatMap((harness) =>
    harness.machine ? [{ harness, machine: harness.machine }] : [],
  );
  const parts: HarnessScan[] = [];
  const hints: ProjectHint[] = [];
  let stored: StoresRead = { unread: new Map(), backfill: new Map() };
  let reaches = new Map<string, string[] | undefined>();
  let resolve: ((key: string) => string) | undefined;
  const drivers = only && !only.transcripts ? [] : (options.drivers ?? []);
  const worker = options.storeWorker;
  const driverTargets = worker
    ? drivers.map((driver) => {
        const path = "query" in driver ? driver.path(place) : driver.root(place);
        return { driver, path, exists: existsSync(path) };
      })
    : [];
  let reader: StoreReader | undefined;
  if (
    worker &&
    driverTargets.some(
      ({ driver, exists }) => exists && (!("query" in driver) || cacheDir === false),
    )
  ) {
    reader = openStoreReader(worker);
  }
  try {
    // What is installed for every harness is read at once, beside the listing and the reads: it
    // waits on the disk, and once the stores are being read this thread is seldom free. Start
    // this async work (and the store worker above) before synchronous `cacheCode` hashing so I/O
    // and worker boot overlap with it.
    const inventoried = only
      ? Promise.resolve([])
      : (() => {
          const direct = gitRootsSync(place);
          if (direct) {
            const reads = scanReads();
            return Promise.all(machines.map((machine) => inventoryOf(machine, direct, reads)));
          }
          return withGitRoots(place).then((project) => {
            const reads = scanReads();
            return Promise.all(machines.map((machine) => inventoryOf(machine, project, reads)));
          });
        })();
    const items = only?.items
      ? itemsByHarness(
          machines.map(({ harness }) => harness),
          place,
        )
      : Promise.resolve([]);
    // Awaited below; this only keeps a rejection before then from going unhandled.
    items.catch(() => {});
    inventoried.catch(() => {});
    const needsCache =
      cacheDir !== false &&
      (drivers.length > 0 ||
        (options.stores?.length ?? 0) > 0 ||
        machines.some(({ machine }) => {
          if (machine.transcripts && machine.roots) return true;
          return !!machine.stores;
        }));
    if (needsCache && (!only || only.items || reader)) await setImmediate();
    const cache = { cacheDir, code: needsCache ? cacheCode(options) : "" } as const;
    let pendingDrivers: readonly SessionDriver[] = drivers;
    if (worker && driverTargets.length > 0) {
      const remaining: SessionDriver[] = [];
      let needsDriverWorker = Boolean(reader);
      for (const { driver, path, exists } of driverTargets) {
        if ("query" in driver && exists && cache.cacheDir) {
          let hit = false;
          try {
            hit = probeDriver(driver, path, usage.sinceMs, cache).hit === true;
          } catch {
            // An uncertain stamp always needs a live read.
          }
          if (hit) continue;
          needsDriverWorker = true;
        }
        remaining.push(driver);
      }
      pendingDrivers = remaining;
      if (needsDriverWorker) reader ??= openStoreReader(worker);
    }
    // The drivers' records are read on the store reader's thread, while the plans list the files;
    // a plan waits for them only when it sorts its files.
    const driven: Promise<DriversRead> = reader
      ? reader.drivers({
          cache,
          names: pendingDrivers.map(({ name }) => name),
          place,
          sinceMs: usage.sinceMs,
        })
      : pendingDrivers.length > 0
        ? readDrivers(pendingDrivers, place, usage.sinceMs, { cache })
        : Promise.resolve({ ids: new Map(), sessions: [], unread: new Map() });
    // Awaited below; this only keeps a rejection before then from going unhandled.
    driven.catch(() => {});
    const concurrency = options.concurrency ?? 16;
    const queries: QueryMode = options.queries ?? (options.onTallies || only ? "all" : "none");
    const activityFloor = Math.floor(now.getTime() / 1000) - ACTIVITY_SECONDS - 86_400;
    const plans = await planAll(
      only && !only.transcripts ? [] : machines,
      place,
      since,
      {
        ...cache,
        concurrency,
        window,
        usageWindow: usage.window,
        queries,
        activityFloor,
      },
      driven,
      (plan) => growPool(state, plan, options, maxWorkers),
    );
    // Every harness's transcripts are read at once, while this thread reads what is installed.
    const reading = readPlans([...plans.values()], {
      concurrency,
      pool: state.pool,
      place,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    const storesRead = reading.then(async () => {
      await state.pool?.close();
      const extra = options.stores ?? [];
      if (only && !only.titles && !extra.length) return stored;
      const owned = only && !only.titles ? [] : machines;
      const titlesOnly = only?.titles;
      const native = new Map([...plans].map(([harness, plan]) => [harness, plan.ids]));
      const withSessions = new Map(
        [...plans].map(([harness, plan]) => [harness, plan.idsWithSessions]),
      );
      const read = await driven;
      const inWorker = worker
        ? () => {
            reader ??= openStoreReader(worker);
            return reader.stores({
              cache,
              machines: owned.map(({ harness }) => harness.id),
              titlesOnly,
              extra: extra.map(({ harness, id, name }) => ({ harness, id: id ?? name })),
              place,
              usage,
              listed: native,
              withSessions,
              driven: read,
            });
          }
        : undefined;
      if (read.driverHandle && inWorker) return inWorker();
      return readStores(owned, extra, place, usage, native, withSessions, read, cache, {
        onMiss: inWorker,
        titlesOnly,
      });
    });
    // Awaited below; this only keeps a rejection before then from going unhandled.
    storesRead.catch(() => {});

    // The cache and rollup snapshots are saved while the stores are read.
    const saved = reading.then(() => Promise.all([...plans.values()].map((plan) => plan.save())));
    // Awaited below; this only keeps a rejection before then from going unhandled.
    saved.catch(() => {});
    if (only) {
      const [lists, data] = await Promise.all([items, storesRead, saved]);
      return {
        parts: machines.map(({ harness }, index) => {
          const plan = plans.get(harness.id);
          return {
            harness: harness.id,
            items: lists[index] ?? [],
            tally: plan ? planTally(plan) : EMPTY,
          };
        }),
        stores: queried(data),
      };
    }
    const inventories = await inventoried;
    for (const { projects } of inventories) hints.push(...(projects ?? []));
    // What removing each Item reaches, across every harness's Items, since one harness's folder
    // can hold or lead through another's. It is read while the stores are.
    reaches = reachesOf(
      inventories.flatMap(({ items }) => items.map((item) => item.path)),
      place.home,
    );

    await reading;
    const transcripted = inventories.map((inventory) =>
      transcriptPart(inventory, plans.get(inventory.harness.id)),
    );
    // Projects resolve while the stores are read; the stores' own are resolved when they arrive.
    resolve = createProjectResolver({ home: place.home, hints });
    for (const { tally } of transcripted) {
      for (const cell of tally.usage?.sessions ?? []) resolve(cell.project);
      for (const cell of tally.usage?.tokens ?? []) resolve(cell.project);
    }

    stored = await storesRead;
    parts.push(...transcripted.map((part) => withStores(part, stored)));
    // Deleted files leave the cache with their counters, once a run lists every transcript.
    await saved;
    parts.push(...unownedParts(parts, stored));
  } finally {
    await Promise.all([reader?.close(), state.pool?.close()]);
  }

  options.onTallies?.(parts, queried(stored));
  const built = buildScan({
    tool: options.tool,
    machine: options.machine ?? hostname(),
    scannedAt: now.toISOString(),
    window,
    harnesses: parts.map((part) => ({
      ...part,
      items: part.items.map((item) => withReach(item, reaches)),
    })),
  });
  const summed = stored.usage && sumUsage(built.usage, stored.usage, usage.window);
  const scan = summed ? { ...built, usage: summed } : built;
  // Worktrees of a thread can resolve to one project and join runs across the cutoff.
  // Drop only whole inactive threads here, then trim the joined runs below.
  const activity = scan.usage?.activity;
  if (!activity) return recentActivity(resolveProjects(scan, hints, place, resolve), now);
  const cutoff = Math.floor(now.getTime() / 1000) - ACTIVITY_SECONDS;
  const active = new Set<string>();
  for (const cell of activity) if (cell.runs.at(-2)! >= cutoff) active.add(cell.id);
  const activeUsage = { ...scan.usage!, activity: activity.filter((cell) => active.has(cell.id)) };
  const resolved = resolveProjects({ ...scan, usage: activeUsage }, hints, place, resolve);
  // A Scan with historical activity alone still has an empty usage after trimming.
  return resolved.usage
    ? recentActivity(resolved, now)
    : { ...resolved, usage: { sessions: [], tokens: [] } };
}

/**
 * `scan` with the activity runs that end in the `ACTIVITY_SECONDS` before `now`, the types and
 * openers of the subagents they keep, and the subagents that opened those: the cache holds every
 * run, the Scan only the last days'.
 */
export const recentActivity = (scan: Scan, now: Date): Scan => {
  if (!scan.usage) return scan;
  const since = Math.floor(now.getTime() / 1000) - ACTIVITY_SECONDS;
  const { activity, agents, agentTree, ...usage } = scan.usage;
  const kept = (activity ?? []).flatMap((cell) => {
    const runs: number[] = [];
    for (let index = 0; index + 2 < cell.runs.length; index += 3) {
      if (cell.runs[index + 1]! >= since)
        runs.push(cell.runs[index]!, cell.runs[index + 1]!, cell.runs[index + 2]!);
    }
    return runs.length ? [{ ...cell, runs }] : [];
  });
  const lanes = new Set(kept.map((cell) => `${cell.harness} ${cell.id} ${cell.agent ?? ""}`));
  const metadata = retainUsageAgents(agents ?? [], agentTree ?? [], (each) =>
    lanes.has(`${each.harness} ${each.id} ${each.agent}`),
  );
  return {
    ...scan,
    usage: {
      ...usage,
      ...(kept.length ? { activity: kept } : {}),
      ...metadata,
    },
  };
};

// fromEntries keys by string; SIGNALS lists every Signal.
const NO_SIGNALS = Object.fromEntries(SIGNALS.map((signal) => [signal, "none"])) as Record<
  Signal,
  Grade
>;
const EMPTY: Tally = { sessions: [], cells: [], versions: [] };

const inspectProjects = (
  cells: readonly { project: string }[] | undefined,
  resolve: (key: string) => string,
  mapped: Map<string, string>,
  targets: Set<string>,
  collision: { hit: boolean },
): boolean => {
  if (!cells?.length) return false;
  let changed = false;
  let last: string | undefined;
  for (let i = 0; i < cells.length; i += 1) {
    const project = cells[i]!.project;
    if (project === last) continue;
    last = project;
    let to = mapped.get(project);
    if (to === undefined) {
      to = resolve(project);
      mapped.set(project, to);
      if (targets.has(to)) collision.hit = true;
      else targets.add(to);
    }
    if (to !== project) changed = true;
  }
  return changed;
};

const cmpString = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

type DayProjectCell = {
  readonly day: string;
  readonly harness: string;
  readonly via: string;
  readonly project: string;
};

type ThreadProjectCell = DayProjectCell & { readonly thread: string };

const cmpDayProject = (a: DayProjectCell, b: DayProjectCell): number =>
  cmpString(a.day, b.day) ||
  cmpString(a.harness, b.harness) ||
  cmpString(a.via, b.via) ||
  cmpString(a.project, b.project);

const cmpSessionOrTurn = (a: ThreadProjectCell, b: ThreadProjectCell): number =>
  cmpDayProject(a, b) || cmpString(a.thread, b.thread);

const cmpToken = (a: UsageTokenCell, b: UsageTokenCell): number =>
  cmpSessionOrTurn(a, b) || cmpString(a.model, b.model);

const cmpSkill = (a: UsageSkillCell, b: UsageSkillCell): number =>
  cmpSessionOrTurn(a, b) || cmpString(a.item, b.item);

const cmpThread = (a: UsageThreadCell, b: UsageThreadCell): number =>
  cmpDayProject(a, b) || cmpString(a.id, b.id);

const cmpActivity = (a: UsageActivityCell, b: UsageActivityCell): number =>
  cmpString(a.harness, b.harness) ||
  cmpString(a.id, b.id) ||
  cmpString(a.via, b.via) ||
  cmpString(a.agent ?? "", b.agent ?? "") ||
  cmpString(a.project, b.project) ||
  cmpString(a.model, b.model);

const remapCells = <T extends { readonly project: string }>(
  cells: readonly T[],
  mapped: ReadonlyMap<string, string>,
): T[] => {
  const out: T[] = [];
  let lastIn: string | undefined;
  let lastOut: string | undefined;
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i]!;
    const from = cell.project;
    const to = from === lastIn ? lastOut! : mapped.get(from)!;
    lastIn = from;
    lastOut = to;
    out.push(to === from ? cell : { ...cell, project: to });
  }
  return out;
};

/**
 * Remaps `project` directly when the project mapping is injective. Returns `undefined` if two
 * cells share an identical key, so the caller falls back to `Accumulator` to merge them.
 */
const remapInjective = <T extends { readonly project: string }>(
  cells: readonly T[],
  mapped: ReadonlyMap<string, string>,
  cmp: (a: T, b: T) => number,
): T[] | undefined => {
  const out = remapCells(cells, mapped);
  let sorted = true;
  for (let i = 1; i < out.length; i += 1) {
    const order = cmp(out[i - 1]!, out[i]!);
    if (order === 0) return undefined;
    if (order > 0) {
      sorted = false;
      break;
    }
  }
  if (!sorted) {
    out.sort(cmp);
    for (let i = 1; i < out.length; i += 1) {
      if (cmp(out[i - 1]!, out[i]!) === 0) return undefined;
    }
  }
  return out;
};

/**
 * The Scan with each usage cell's project named by its repository, where the disk or a harness's
 * hints tell it, and cells that then name the same project summed: worktrees of one repository
 * become one project. It runs on every Scan, after the cached tallies are summed, so a changed
 * remote or a deleted worktree resolves anew on the next run while the cache keeps the cwd keys.
 */
export const resolveProjects = (
  scan: Scan,
  hints: readonly ProjectHint[],
  place: Place,
  resolve = createProjectResolver({ home: place.home, hints }),
): Scan => {
  if (!scan.usage) return scan;
  const { sessions, tokens, turns, skills, threads, activity, titles, ...rest } = scan.usage;
  const mapped = new Map<string, string>();
  const targets = new Set<string>();
  const collision = { hit: false };
  const sessionsChanged = inspectProjects(sessions, resolve, mapped, targets, collision);
  const tokensChanged = inspectProjects(tokens, resolve, mapped, targets, collision);
  const turnsChanged = inspectProjects(turns, resolve, mapped, targets, collision);
  const skillsChanged = inspectProjects(skills, resolve, mapped, targets, collision);
  const threadsChanged = inspectProjects(threads, resolve, mapped, targets, collision);
  const activityChanged = inspectProjects(activity, resolve, mapped, targets, collision);

  // A store names every thread it has, read or not: only the titles of counted threads stay.
  let keptTitles = titles;
  if (titles?.length) {
    if (!threads?.length) {
      keptTitles = undefined;
    } else {
      const counted = new Set<string>();
      for (let i = 0; i < threads.length; i += 1) counted.add(titleKey(threads[i]!));
      if (titles.some((title) => !counted.has(titleKey(title)))) {
        const filtered = titles.filter((title) => counted.has(titleKey(title)));
        keptTitles = filtered.length ? filtered : undefined;
      }
    }
  }

  if (
    !sessionsChanged &&
    !tokensChanged &&
    !turnsChanged &&
    !skillsChanged &&
    !threadsChanged &&
    !activityChanged
  ) {
    const hasAny =
      sessions.length > 0 ||
      tokens.length > 0 ||
      (turns?.length ?? 0) > 0 ||
      (rest.hours?.length ?? 0) > 0 ||
      (rest.tools?.length ?? 0) > 0 ||
      (skills?.length ?? 0) > 0 ||
      (rest.subagents?.length ?? 0) > 0 ||
      (rest.wakes?.length ?? 0) > 0 ||
      (rest.pullSpend?.length ?? 0) > 0 ||
      (rest.limits?.length ?? 0) > 0 ||
      (threads?.length ?? 0) > 0 ||
      (rest.pulls?.length ?? 0) > 0 ||
      (keptTitles?.length ?? 0) > 0 ||
      (activity?.length ?? 0) > 0 ||
      (rest.agents?.length ?? 0) > 0 ||
      (rest.agentTree?.length ?? 0) > 0;
    if (!hasAny) {
      const { usage: _titlesAlone, ...withoutUsage } = scan;
      return withoutUsage;
    }
    if (keptTitles === titles) return scan;
    const usage: Usage = {
      sessions,
      tokens,
      ...(turns ? { turns } : {}),
      ...(skills ? { skills } : {}),
      ...(threads ? { threads } : {}),
      ...(activity ? { activity } : {}),
      ...rest,
      ...(keptTitles ? { titles: keptTitles } : {}),
    };
    return { ...scan, usage };
  }

  // When no two distinct input projects map to the same output project, cells cannot merge: remap
  // and re-sort directly without building an Accumulator.
  if (!collision.hit) {
    const nextSessions = sessionsChanged
      ? remapInjective(sessions, mapped, cmpSessionOrTurn)
      : sessions;
    const nextTokens = tokensChanged ? remapInjective(tokens, mapped, cmpToken) : tokens;
    const nextTurns = turnsChanged ? remapInjective(turns!, mapped, cmpSessionOrTurn) : turns;
    const nextSkills = skillsChanged ? remapInjective(skills!, mapped, cmpSkill) : skills;
    const nextThreads = threadsChanged ? remapInjective(threads!, mapped, cmpThread) : threads;
    const nextActivity = activityChanged
      ? remapInjective(activity!, mapped, cmpActivity)
      : activity;
    if (
      nextSessions &&
      nextTokens &&
      (!turnsChanged || nextTurns) &&
      (!skillsChanged || nextSkills) &&
      (!threadsChanged || nextThreads) &&
      (!activityChanged || nextActivity)
    ) {
      const usage: Usage = {
        sessions: nextSessions,
        tokens: nextTokens,
        ...(nextTurns ? { turns: nextTurns } : {}),
        ...(nextSkills ? { skills: nextSkills } : {}),
        ...(nextThreads ? { threads: nextThreads } : {}),
        ...(nextActivity ? { activity: nextActivity } : {}),
        ...rest,
        ...(keptTitles ? { titles: keptTitles } : {}),
      };
      return { ...scan, usage };
    }
  }

  // Colliding projects (such as worktrees of one repository) merge through Accumulator.
  const counters = new Accumulator(undefined, undefined, undefined, "none");
  counters.usage({
    sessions: sessionsChanged ? remapCells(sessions, mapped) : [],
    tokens: tokensChanged ? remapCells(tokens, mapped) : [],
    ...(turnsChanged ? { turns: remapCells(turns!, mapped) } : {}),
    ...(skillsChanged ? { skills: remapCells(skills!, mapped) } : {}),
    ...(threadsChanged ? { threads: remapCells(threads!, mapped) } : {}),
    ...(activityChanged ? { activity: remapCells(activity!, mapped) } : {}),
  });
  const merged = counters.usageResult();
  const nextSessions = sessionsChanged ? (merged?.sessions ?? []) : sessions;
  const nextTokens = tokensChanged ? (merged?.tokens ?? []) : tokens;
  const nextTurns = turnsChanged ? merged?.turns : turns;
  const nextSkills = skillsChanged ? merged?.skills : skills;
  const nextThreads = threadsChanged ? merged?.threads : threads;
  const nextActivity = activityChanged ? merged?.activity : activity;
  const usage: Usage = {
    sessions: nextSessions,
    tokens: nextTokens,
    ...(nextTurns ? { turns: nextTurns } : {}),
    ...(nextSkills ? { skills: nextSkills } : {}),
    ...(nextThreads ? { threads: nextThreads } : {}),
    ...(nextActivity ? { activity: nextActivity } : {}),
    ...rest,
    ...(keptTitles ? { titles: keptTitles } : {}),
  };
  return { ...scan, usage };
};
