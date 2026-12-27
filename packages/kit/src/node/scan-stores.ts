// What the session stores and the drivers' records add to a scan.
import type { Backfill, Day, Scan } from "@loadsheet/schema";
import type {
  DrivenSession,
  Harness,
  MachineReader,
  Place,
  PullLink,
  ThreadLink,
  SessionDriver,
} from "../index.ts";
import { Accumulator } from "../sum.ts";
import {
  probeDriver,
  probeSqlite,
  type Folded,
  type Probe,
  type StoreCache,
} from "./store-cache.ts";
import type { MachineStore } from "./scan.ts";
import { readDriver, StoreBatch, type DrivenId, type StoreRead } from "./stores.ts";

export interface MachineHarness {
  readonly harness: Harness;
  readonly machine: MachineReader<unknown>;
}

type Usage = NonNullable<Scan["usage"]>;

/**
 * What the drivers' records said: by harness, the via of each session id they name; the Facts of
 * each record, by the harness it ran; and the drivers whose records could not be listed, by the
 * id their Coverage row takes.
 */
export interface DriversRead {
  readonly ids: Map<string, Map<string, string>>;
  readonly sessions: DrivenSession[];
  /** A worker keeps nonempty sessions locally and sends their handle in place of the array contents. */
  readonly driverHandle?: string;
  readonly unread: Map<string, string[]>;
}

/** What `readDrivers` is given, with the drivers by name, so it can be posted to a worker thread. */
export interface DriversRequest {
  readonly names: readonly string[];
  readonly cache?: StoreCache;
  readonly place: Place;
  readonly sinceMs: number;
}

const readOneDriver = async (
  driver: SessionDriver,
  place: Place,
  sinceMs: number,
  options?: { sync?: boolean; cache?: StoreCache },
) => {
  if ("query" in driver && options?.cache?.cacheDir) {
    const path = driver.path(place);
    let probe;
    try {
      probe = probeDriver(driver, path, sinceMs, options.cache);
    } catch {
      // An uncertain stamp always needs a live read.
    }
    if (probe?.hit) return;
    const save = probe?.save;
    if (save) {
      return readDriver(
        {
          ...driver,
          path: () => path,
          readRows(rows, place) {
            const sessions = driver.readRows(rows, place);
            // A driver may filter out rows it cannot interpret.
            if (!rows.length && !sessions.length) save();
            return sessions;
          },
        },
        place,
        sinceMs,
      );
    }
  }
  return readDriver(driver, place, sinceMs, options);
};

export const readDrivers = async (
  drivers: readonly SessionDriver[],
  place: Place,
  sinceMs: number,
  options?: { sync?: boolean; cache?: StoreCache },
): Promise<DriversRead> => {
  const reads = await Promise.all(
    drivers.map(async (driver) => ({
      driver,
      each: await readOneDriver(driver, place, sinceMs, options).catch(
        () => ({ unread: true }) as const,
      ),
    })),
  );
  const read: DriversRead = { ids: new Map(), sessions: [], unread: new Map() };
  for (const { driver, each } of reads) {
    if (!each) continue;
    if (!("sessions" in each)) {
      read.unread.set(driver.harness, [...(read.unread.get(driver.harness) ?? []), driver.name]);
      continue;
    }
    for (const session of each.sessions) {
      let ids = read.ids.get(session.harness);
      if (!ids) {
        ids = new Map();
        read.ids.set(session.harness, ids);
      }
      for (const id of session.ids) ids.set(id, session.via);
      read.sessions.push(session);
    }
  }
  return read;
};

/**
 * What `readStores` is given, with the harnesses and stores by id, so it can be posted to a
 * worker thread that finds them itself.
 */
export interface StoresRequest {
  readonly machines: readonly string[];
  readonly titlesOnly?: boolean;
  readonly extra: readonly { readonly harness: string; readonly id: string }[];
  readonly place: Place;
  readonly usage: { window: readonly [Day, Day]; sinceMs: number };
  readonly listed: ReadonlyMap<string, ReadonlySet<string>>;
  readonly withSessions: ReadonlyMap<string, ReadonlySet<string>>;
  readonly driven: DriversRead;
  readonly cache?: StoreCache;
}

/** What the stores said: their usage, the stores not read, and what each backfilled, by harness. */
export interface StoresRead {
  readonly usage?: Usage;
  readonly pulls?: PullLink[];
  readonly threadLinks?: ThreadLink[];
  readonly unread: Map<string, string[]>;
  readonly backfill: Map<string, Backfill[]>;
}

/** Materialize each set of bindings once, even when several stores use it. */
const bindings = <K extends object, T>(read: (input: K) => T[]) => {
  const values = new WeakMap<K, T[]>();
  const empty: T[] = [];
  return (input: K | undefined): readonly T[] => {
    if (!input) return empty;
    let ids = values.get(input);
    if (!ids) {
      ids = read(input);
      values.set(input, ids);
    }
    return ids;
  };
};

/**
 * Reads every harness's stores and the unowned ones. A store's Facts count as usage only: its
 * sessions never become SessionCells, which the rules read as sessions that loaded a listing.
 * `listed` holds the native session ids of each harness whose transcripts this scan listed: a
 * store is given its `native` harness's, and its Facts about a harness it `supplies` count only
 * when that harness is there, so no session is counted from both its transcript and a store.
 * What a store adds to a harness it supplies is that harness's backfill; a supplying store that
 * cannot be read leaves that harness's usage incomplete, so it is unread there too. A store with a
 * `driven` harness is given the sessions the drivers recorded for it. A driver's Facts count only
 * for a harness none of `machines` reads the transcripts or stores of, which count it themselves;
 * a driver that cannot be read is unread on its own row.
 */
export const readStores = async (
  machines: readonly MachineHarness[],
  extra: readonly MachineStore[],
  place: Place,
  usageWindow: { window: readonly [Day, Day]; sinceMs: number },
  listed: ReadonlyMap<string, ReadonlySet<string>>,
  withSessions: ReadonlyMap<string, ReadonlySet<string>>,
  driven: DriversRead,
  cache?: StoreCache,
  { onMiss, titlesOnly }: { onMiss?: () => Promise<StoresRead>; titlesOnly?: boolean } = {},
): Promise<StoresRead> => {
  const [firstDay, lastDay] = usageWindow.window;
  const stores = [
    ...machines.flatMap(({ harness, machine }) =>
      (machine.stores?.(place) ?? [])
        .filter((store) => !titlesOnly || (store.kind === "sqlite" && store.titles))
        .map((store) => ({ harness: harness.id, store })),
    ),
    ...extra.map((store) => ({ harness: store.harness, store })),
  ];
  const batch = new StoreBatch();
  const nativeBindings = bindings((ids: ReadonlySet<string>) => [...ids]);
  const drivenBindings = bindings((ids: ReadonlyMap<string, string>) =>
    Array.from(ids, ([id, via]): DrivenId => ({ id, via })),
  );
  const digests = new WeakMap<readonly string[] | readonly DrivenId[], string>();
  const prepared = await Promise.all(
    stores.map(async ({ store, harness }) => {
      const native = nativeBindings(
        store.kind === "sqlite" && store.native ? listed.get(store.native) : undefined,
      );
      const drivenIds = drivenBindings(
        store.kind === "sqlite" && store.driven ? driven.ids.get(store.driven) : undefined,
      );
      let probe: Probe = {};
      if (cache && (cache.cacheDir || onMiss)) {
        try {
          probe =
            store.kind === "sqlite"
              ? await probeSqlite(
                  store,
                  harness,
                  place,
                  usageWindow,
                  listed,
                  native,
                  drivenIds,
                  cache,
                  digests,
                )
              : await batch.folders(store, harness, place, usageWindow.sinceMs, cache, !!onMiss);
        } catch {
          // An unavailable cache or uncertain file stamp always falls through to a live read.
        }
      }
      return { harness, store, native, drivenIds, probe };
    }),
  );
  if (onMiss && prepared.some(({ probe }) => !probe.hit)) return onMiss();
  let reads;
  try {
    reads = await Promise.all(
      prepared.map(async ({ harness, store, native, drivenIds, probe }) => {
        const result = probe.hit
          ? undefined
          : await batch
              .read(store, place, usageWindow.sinceMs, native, drivenIds)
              .catch(() => () => ({ unread: true }) as const);
        return { harness, store, result, probe };
      }),
    );
  } finally {
    await batch.close();
  }
  const counters = new Accumulator();
  const unread = new Map(driven.unread);
  const backfill = new Map<string, Backfill[]>();
  const readHere = new Set(
    machines
      .filter(
        ({ machine }) =>
          (machine.transcripts !== undefined && machine.roots !== undefined) ||
          machine.stores !== undefined,
      )
      .map(({ harness }) => harness.id),
  );
  const accounted = new Map<string, Set<string>>();
  for (const { harness, ids, facts, fallback } of driven.sessions) {
    if (fallback === "missing-transcript") {
      if (!facts.length) continue;
      let seen = accounted.get(harness);
      if (!seen) {
        seen = new Set(withSessions.get(harness));
        accounted.set(harness, seen);
      }
      const already = ids.some((id) => seen.has(id));
      for (const id of ids) seen.add(id);
      if (already) continue;
    } else if (readHere.has(harness)) continue;
    for (const fact of facts) counters.fact(harness, fact);
  }
  const merge = (fold: Folded) => {
    if (fold.usage) counters.usage(fold.usage);
    for (const pull of fold.pulls ?? []) counters.link(pull);
    for (const [about, each] of fold.backfill ?? [])
      backfill.set(about, [...(backfill.get(about) ?? []), each]);
  };
  for (const { harness, store, result, probe } of reads) {
    if (probe.hit) {
      merge(probe.hit);
      continue;
    }
    let read: StoreRead;
    try {
      read = result?.();
    } catch {
      read = { unread: true };
    }
    if (!read) continue;
    const supplies = new Set(store.kind === "sqlite" ? (store.supplies ?? []) : []);
    if (read.unread && !(store.kind === "sqlite" && store.titles)) {
      for (const about of new Set([harness, ...[...supplies].filter((id) => listed.has(id))]))
        unread.set(about, [...new Set([...(unread.get(about) ?? []), store.name])]);
    }
    if (!("facts" in read)) continue;
    const part =
      !read.unread && probe.save
        ? new Accumulator(undefined, undefined, undefined, "none")
        : counters;
    const added = new Map<string, Backfill>();
    for (const fact of read.facts) {
      const about = fact.harness ?? harness;
      if (supplies.has(about)) {
        if (!listed.has(about)) continue;
        if (
          fact.type !== "usage-title" &&
          fact.type !== "usage-lineage" &&
          fact.day >= firstDay &&
          fact.day <= lastDay
        ) {
          const known = added.get(about);
          const sessions = fact.type === "usage-session" ? 1 : 0;
          if (known) {
            if (fact.day < known.firstDay) known.firstDay = fact.day;
            if (fact.day > known.lastDay) known.lastDay = fact.day;
            known.sessions += sessions;
          } else {
            added.set(about, {
              store: store.name,
              firstDay: fact.day,
              lastDay: fact.day,
              sessions,
            });
          }
        }
      }
      part.fact(about, fact);
    }
    if (part === counters) {
      merge({ backfill: [...added] });
      continue;
    }
    const usage = part.usageResult();
    const fold = { ...(usage ? { usage } : {}), pulls: part.pullLinks(), backfill: [...added] };
    merge(fold);
    const links = part.threadLinks();
    for (const link of links) counters.threadLink(link);
    if (!links.length) {
      await probe.save?.(fold, read.validUntilMs).catch(() => {});
    }
  }
  const usage = counters.usageResult();
  const pulls = counters.pullLinks();
  const threadLinks = counters.threadLinks();
  return {
    ...(usage ? { usage } : {}),
    ...(pulls.length ? { pulls } : {}),
    ...(threadLinks.length ? { threadLinks } : {}),
    unread,
    backfill,
  };
};

/** The two Usages summed, keeping the days inside `usageWindow`. */
export const sumUsage = (
  first: Usage | undefined,
  second: Usage,
  usageWindow: readonly [Day, Day],
) => {
  const counters = new Accumulator(undefined, usageWindow);
  if (first) counters.usage(first);
  counters.usage(second);
  return counters.usageResult();
};
