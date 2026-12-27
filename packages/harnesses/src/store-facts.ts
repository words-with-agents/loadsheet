// What the session stores and transcript readers share: reading a row's counters and days, naming
// a project, a model or a harness, and a turn's Facts.
import {
  threadHash,
  type Fact,
  type Place,
  type SqliteStore,
  type StoreFact,
  type StoreRow,
  type UsageTokensFact,
  type UsageTurnFact,
} from "@loadsheet/kit";
import type { Day } from "@loadsheet/schema";
export { projectOfCwd } from "./path.ts";

/** A store that consumes its query once, while the statement is open. */
export interface StreamingStore extends SqliteStore {
  readonly stream: true;
  facts(rows: Iterable<StoreRow>, place: Place, expires?: (ms: number) => void): StoreFact[];
}

/** Consecutive rows often share a model, folder or provider. Keep just the last lookup. */
export const lastLookup = <K, V>(lookup: (key: K) => V) => {
  let previous: K;
  let result: V;
  let ready = false;
  return (key: K) => {
    if (!ready || key !== previous) {
      result = lookup(key);
      previous = key;
      ready = true;
    }
    return result;
  };
};

/** Keep raw thread ids only for the lifetime of one store read. */
export const threadHashes = () => {
  const hashes = new Map<string, string>();
  return (id: string) => {
    let hash = hashes.get(id);
    if (hash === undefined) {
      hash = threadHash(id);
      hashes.set(id, hash);
    }
    return hash;
  };
};

/** A column as a count: a whole number of 0 or more, else 0. */
export const count = (value: unknown): number => {
  const number = typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : 0;
  return number > 0 && Number.isFinite(number) ? Math.floor(number) : 0;
};

/**
 * The UTC day of an instant: epoch milliseconds, or an ISO 8601 timestamp with any number of
 * fraction digits and a `Z` or an offset. Undefined when it is neither.
 */
export const utcDay = (value: unknown): Day | undefined => instantOf(value)?.day;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The furthest instant a Date holds, either side of the epoch. */
const MAX_MS = 8.64e15;
/** The days named so far, by their number since the epoch: a store's rows share a few hundred. */
const dayNames = new Map<number, Day>();

const dayName = (number: number): Day => {
  let day = dayNames.get(number);
  if (day === undefined) {
    day = new Date(number * DAY_MS).toISOString().slice(0, 10);
    if (dayNames.size >= 4096) dayNames.clear();
    dayNames.set(number, day);
  }
  return day;
};

let lastDay: { day: string; start: number } | undefined;
const dayEpoch = new Map<string, number>();

/** Only remember calendar days that round-trip. Date.parse rolls some dates into the next month. */
const midnight = (day: string) => {
  const known = dayEpoch.get(day);
  if (known !== undefined) return known;
  if (!/^\d{4}-\d\d-\d\d$/u.test(day)) return undefined;
  const ms = Date.parse(day);
  if (!Number.isFinite(ms) || dayName(ms / DAY_MS) !== day) return undefined;
  if (dayEpoch.size >= 4096) dayEpoch.clear();
  dayEpoch.set(day, ms);
  return ms;
};

/** Fast path for `YYYY-MM-DDTHH:MM:SS(.f{1,9})?Z` (lengths 20..30), truncating sub-ms digits. */
const parseUtcIso = (value: string): { ms: number; day: Day; hour: number } | undefined => {
  const len = value.length;
  if (
    len === 21 ||
    value.charCodeAt(10) !== 84 ||
    value.charCodeAt(13) !== 58 ||
    value.charCodeAt(16) !== 58 ||
    value.charCodeAt(len - 1) !== 90
  ) {
    return undefined;
  }
  const h1 = value.charCodeAt(11) - 48;
  const h2 = value.charCodeAt(12) - 48;
  const m1 = value.charCodeAt(14) - 48;
  const m2 = value.charCodeAt(15) - 48;
  const s1 = value.charCodeAt(17) - 48;
  const s2 = value.charCodeAt(18) - 48;
  if (
    h1 >>> 0 > 2 ||
    h2 >>> 0 > 9 ||
    m1 >>> 0 > 5 ||
    m2 >>> 0 > 9 ||
    s1 >>> 0 > 5 ||
    s2 >>> 0 > 9
  ) {
    return undefined;
  }
  const hour = h1 * 10 + h2;
  if (hour > 23) return undefined;
  let fraction = 0;
  if (len > 20) {
    if (value.charCodeAt(19) !== 46) return undefined;
    const end = len - 1;
    const d0 = value.charCodeAt(20) - 48;
    if (d0 >>> 0 > 9) return undefined;
    fraction = d0 * 100;
    if (end > 21) {
      const d1 = value.charCodeAt(21) - 48;
      if (d1 >>> 0 > 9) return undefined;
      fraction += d1 * 10;
      if (end > 22) {
        const d2 = value.charCodeAt(22) - 48;
        if (d2 >>> 0 > 9) return undefined;
        fraction += d2;
        for (let i = 23; i < end; i++) {
          if ((value.charCodeAt(i) - 48) >>> 0 > 9) return undefined;
        }
      }
    }
  }
  if (!lastDay || !value.startsWith(lastDay.day)) {
    const day = value.slice(0, 10);
    const start = midnight(day);
    if (start === undefined) return undefined;
    lastDay = { day, start };
  }
  const { day, start } = lastDay;
  const seconds = hour * 3600 + (m1 * 10 + m2) * 60 + (s1 * 10 + s2);
  return { ms: start + seconds * 1000 + fraction, day, hour };
};

/** An instant as utcDay reads it: its epoch milliseconds, UTC day and UTC hour. */
export const instantOf = (value: unknown): { ms: number; day: Day; hour: number } | undefined => {
  let ms: number | undefined;
  if (typeof value === "number" || typeof value === "bigint") ms = Number(value);
  else if (typeof value === "string") {
    const len = value.length;
    if (len === 10) {
      const ms = midnight(value);
      if (ms !== undefined) return { ms, day: value, hour: 0 };
    } else if (len >= 20 && len <= 30) {
      const parsed = parseUtcIso(value);
      if (parsed !== undefined) return parsed;
    }
    // Date.parse takes three fraction digits at most; Grok writes nine.
    ms = Date.parse(value.replace(/(\.\d{3})\d+/u, "$1"));
  }
  if (ms === undefined || !(Math.abs(ms) <= MAX_MS)) return undefined;
  const whole = Math.trunc(ms);
  const day = Math.floor(whole / DAY_MS);
  return { ms, day: dayName(day), hour: Math.floor((whole - day * DAY_MS) / HOUR_MS) };
};

/** A model id as a transcript writes one: word characters and `.:/@-`, 128 at most. */
const MODEL_ID = /^[\w.:/@-]{1,128}$/u;

/** A value when it is a model id as a transcript writes one, as it is. */
export const modelIdOf = (value: unknown): string | undefined =>
  typeof value === "string" && MODEL_ID.test(value) ? value : undefined;

/** A model's name for a Fact: the harness's spelling, or `unknown`. */
export const modelName = (value: unknown): string =>
  typeof value === "string" && value.trim() ? value.trim() : "unknown";

/**
 * Token counters as a Fact's, from totals whose input includes what was read from and written to
 * the cache. `unsplit` is a total the store keeps with no split, such as a thread's whole count.
 */
export const tokensOf = (totals: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  unsplit?: number;
}): Pick<
  UsageTokensFact,
  | "input"
  | "output"
  | "reasoning"
  | "cacheRead"
  | "cacheWrite"
  | "cacheWrite5m"
  | "cacheWrite1h"
  | "cacheRewrite"
  | "unsplit"
> => ({
  input: Math.max(0, totals.input - totals.cacheRead - totals.cacheWrite),
  output: totals.output,
  reasoning: Math.min(totals.reasoning, totals.output),
  cacheRead: totals.cacheRead,
  cacheWrite: totals.cacheWrite,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRewrite: 0,
  ...(totals.unsplit ? { unsplit: totals.unsplit } : {}),
});

/** Whether a Fact's counters are all zero, so that it says nothing. */
export const noTokens = (tokens: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  unsplit?: number;
}) =>
  tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite + (tokens.unsplit ?? 0) === 0;

/**
 * A provider as a harness id: `aliases`' name for it, else its own, lowercased and hyphenated.
 * Undefined when that is not an id.
 */
export const harnessOf = (
  provider: unknown,
  aliases: Readonly<Record<string, string>>,
): string | undefined => {
  if (typeof provider !== "string" || !provider) return undefined;
  const known = Object.hasOwn(aliases, provider) ? aliases[provider] : undefined;
  if (known) return known;
  const id = provider
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return /^[a-z][a-z0-9-]*$/u.test(id) ? id : undefined;
};

/** The Facts of a session that starts on `day`: the session, and its main thread's usage. */
export const sessionStart = (day: Day, via: string, project: string, version?: string): Fact[] => [
  { type: "session", day, via, ...(version ? { version } : {}) },
  { type: "usage-session", day, via, project, thread: "main" },
];

/** What a main-thread turn's Fact counts. */
type TurnCounts = Pick<
  UsageTurnFact,
  "turns" | "interrupted" | "timed" | "durationMs" | "toolCalls" | "withSubagents"
>;

/** A Fact on the main-thread turn that started on `day`. */
export const turnFact = (
  day: Day,
  via: string,
  project: string,
  counts: TurnCounts,
): UsageTurnFact => ({ type: "usage-turn", day, via, project, thread: "main", ...counts });

/** The Facts of a main-thread turn that starts at `moment`: a turn on its day and in its hour. */
export const turnStart = (
  moment: { day: Day; hour: number },
  via: string,
  project: string,
): Fact[] => [
  turnFact(moment.day, via, project, { turns: 1 }),
  { type: "usage-hour", day: moment.day, hour: moment.hour, thread: "main", turns: 1 },
];

/** How a turn ended: timed from `start` when it has an `end`, interrupted when it was stopped. */
export const turnEnd = (
  start: number,
  end: number | undefined,
  interrupted: boolean,
): TurnCounts => ({
  ...(interrupted ? { interrupted: 1 } : {}),
  ...(end === undefined ? {} : { timed: 1, durationMs: Math.max(0, end - start) }),
});
