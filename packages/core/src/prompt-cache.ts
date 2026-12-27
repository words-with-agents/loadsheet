// How long Claude Code's prompt cache lived, day by day, from the 5-minute and 1-hour cache writes
// of its main conversations. The cache-ttl rule judges the last days; a view prints the trend.
import type { Day, Usage } from "@loadsheet/schema";

/** Cache writes a day needs, over its main conversations, before its lifetime is judged. */
export const CACHE_DAY_WRITES = 1_000_000;
/** Days judged: the last ones that hold CACHE_DAY_WRITES. */
export const CACHE_DAYS = 3;
/** The share of a day's cache writes that makes it a 5-minute day, at least. */
export const CACHE_5M_SHARE = 0.5;

/** One day of an entrypoint's main conversations that wrote CACHE_DAY_WRITES or more. */
export interface PromptCacheDay {
  day: Day;
  /** Tokens written to the cache for 5 minutes. */
  cacheWrite5m: number;
  /** Tokens written to the cache for 1 hour. */
  cacheWrite1h: number;
  /** Cache-write tokens of requests 5 to 60 minutes after the one before in their conversation. */
  cacheRewrite: number;
  /** Whether at least CACHE_5M_SHARE of its writes were for 5 minutes. */
  fiveMinute: boolean;
}

/** One entrypoint's cache lifetime over the window. */
export interface PromptCache {
  /** The entrypoint, or `all` when entrypoints are summed. */
  via: string;
  /** Its days that wrote CACHE_DAY_WRITES or more, oldest first. */
  days: PromptCacheDay[];
  /** The lifetime of the last CACHE_DAYS days, when all of them agree; undefined with fewer days or a mix. */
  recent?: "5m" | "1h";
  /** The first of the recent 1-hour days, when an earlier day was a 5-minute one. */
  stopped?: Day;
}

/**
 * Each entrypoint's prompt cache lifetime, day by day, over the main conversations of `harness`
 * in `usage`; with `byVia` false, one entry for all of them. Sorted by entrypoint.
 */
export const promptCacheDays = (
  usage: Usage | undefined,
  { harness = "claude-code", byVia = true }: { harness?: string; byVia?: boolean } = {},
): PromptCache[] => {
  const tokenCells = usage?.tokens;
  if (!tokenCells?.length) return [];
  const vias = new Map<string, Map<Day, PromptCacheDay>>();
  let lastVia: string | undefined;
  let lastDays: Map<Day, PromptCacheDay> | undefined;
  let lastDay: Day | undefined;
  let lastKnown: PromptCacheDay | undefined;
  for (let i = 0; i < tokenCells.length; i++) {
    const cell = tokenCells[i]!;
    if (cell.harness !== harness || cell.thread !== "main") continue;
    const via = byVia ? cell.via : "all";
    if (via !== lastVia) {
      lastVia = via;
      lastDay = undefined;
      lastKnown = undefined;
      lastDays = vias.get(via);
      if (lastDays === undefined) {
        lastDays = new Map();
        vias.set(via, lastDays);
      }
    }
    const day = cell.day;
    let known: PromptCacheDay | undefined;
    if (day === lastDay) {
      known = lastKnown!;
    } else {
      lastDay = day;
      known = lastDays!.get(day);
      if (known === undefined) {
        known = {
          day,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          cacheRewrite: 0,
          fiveMinute: false,
        };
        lastDays!.set(day, known);
      }
      lastKnown = known;
    }
    known.cacheWrite5m += cell.cacheWrite5m;
    known.cacheWrite1h += cell.cacheWrite1h;
    known.cacheRewrite += cell.cacheRewrite;
  }
  if (vias.size === 0) return [];
  const sortedVias = [...vias.entries()];
  if (sortedVias.length > 1) {
    sortedVias.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
  const result: PromptCache[] = [];
  for (let v = 0; v < sortedVias.length; v++) {
    const [via, byDay] = sortedVias[v]!;
    const days: PromptCacheDay[] = [];
    let prevDay = "";
    let sorted = true;
    for (const day of byDay.values()) {
      const total = day.cacheWrite5m + day.cacheWrite1h;
      if (total < CACHE_DAY_WRITES) continue;
      day.fiveMinute = day.cacheWrite5m >= CACHE_5M_SHARE * total;
      if (day.day < prevDay) sorted = false;
      prevDay = day.day;
      days.push(day);
    }
    if (!sorted) {
      days.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    }
    const out: PromptCache = { via, days };
    const len = days.length;
    if (len >= CACHE_DAYS) {
      let all5m = true;
      let all1h = true;
      for (let i = len - CACHE_DAYS; i < len; i++) {
        if (days[i]!.fiveMinute) all1h = false;
        else all5m = false;
      }
      if (all5m) out.recent = "5m";
      else if (all1h) out.recent = "1h";
    }
    if (out.recent === "1h") {
      for (let i = len - CACHE_DAYS - 1; i >= 0; i--) {
        if (days[i]!.fiveMinute) {
          out.stopped = days[i + 1]!.day;
          break;
        }
      }
    }
    result.push(out);
  }
  return result;
};
