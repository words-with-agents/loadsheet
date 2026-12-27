import {
  TURN_LENGTH_SECONDS,
  type Day,
  type Report,
  type UsageHourCell,
  type UsageLimitCell,
  type UsageSessionCell,
  type UsageTokenCell,
  type UsageTurnCell,
} from "@loadsheet/schema";
import type {
  ModelPrice,
  PriceTable,
  WrappedAgentTime,
  WrappedLimits,
  WrappedRhythm,
  WrappedTogether,
  WrappedTokens,
  WrappedTone,
  WrappedToneCount,
  WrappedTurnLengths,
} from "./types.ts";

// The list prices, and what Wrapped reads off the Report's usage cells alone: token sums, dollars,
// the weekly rhythm, agents at once, turn lengths, tone, time at work and plan limits.

const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const OPENAI = "https://developers.openai.com/api/docs/pricing";
const anthropic = (
  input: number,
  cacheWrite5m: number,
  cacheWrite1h: number,
  cacheRead: number,
  output: number,
): ModelPrice => ({ input, output, cacheRead, cacheWrite5m, cacheWrite1h, source: ANTHROPIC });
// OpenAI bills no cache writes, and Codex reports none.
const openai = (input: number, cacheRead: number, output: number): ModelPrice => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: input,
  cacheWrite1h: input,
  source: OPENAI,
  note: "short context (<=272K input tokens)",
});

/** List prices, standard tier, as read on the `fetched` day. Models missing here are left unpriced. */
export const PRICES: PriceTable = {
  fetched: "2026-11-28",
  unit: "USD per MTok",
  sources: [ANTHROPIC, OPENAI],
  models: {
    "claude-fable-5-2": anthropic(8, 10, 16, 0.2, 40),
    "claude-fable-5-1": anthropic(10, 12.5, 20, 0.25, 50),
    "claude-opus-5-5": anthropic(4, 5, 8, 0.2, 20),
    "claude-opus-4-8": anthropic(5, 6.25, 10, 0.5, 25),
    "claude-sonnet-5-5": anthropic(2, 2.5, 4, 0.1, 10),
    "claude-haiku-5-5": {
      ...anthropic(0.1, 0.125, 0.2, 0.01, 0.5),
      note: "prompts <=100K tokens tier; >100K costs 5x",
    },
    "claude-haiku-4-5": anthropic(1, 1.25, 2, 0.1, 5),
    "gpt-6.2-astra": openai(8, 0.4, 40),
    "gpt-6.2-sol": openai(2, 0.1, 10),
    "gpt-6.1-sol": openai(2, 0.1, 10),
    "gpt-6.1-terra": openai(1, 0.05, 5),
    "gpt-6-astra": openai(10, 1, 50),
    "gpt-6-sol": openai(2, 0.2, 10),
    "gpt-6-luna": openai(0.1, 0.01, 0.5),
  },
};

export const CAVEATS = [
  "List prices, standard tier, global routing, no batch/fast-mode; what the same tokens would cost on the API, not what was paid (subscriptions).",
  "Long-context tiers (GPT >272K input, Haiku 5.5 >100K) are not applied: cells are aggregates, so $ for those models is a lower bound.",
  "Models with no Anthropic or OpenAI list price, such as Grok and Gemini, are not priced, and neither are tokens with no input, output or cache split.",
];

export const round = (n: number, digits: number) => {
  const scale = 10 ** digits;
  return Math.round(n * scale) / scale;
};
export const share = (part: number, whole: number) => (whole ? round(part / whole, 4) : 0);
export const pct = (part: number, whole: number) => round((part / whole) * 100, 2);

export const totalOf = (cell: UsageTokenCell) =>
  cell.input + cell.output + cell.cacheRead + cell.cacheWrite + (cell.unsplit ?? 0);

export const sumTokens = (cells: UsageTokenCell[]): WrappedTokens => {
  const out: WrappedTokens = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    unsplit: 0,
    requests: 0,
    tokens: 0,
  };
  for (const cell of cells) {
    out.input += cell.input;
    out.output += cell.output;
    out.reasoning += cell.reasoning;
    out.cacheRead += cell.cacheRead;
    out.cacheWrite += cell.cacheWrite;
    out.cacheWrite5m += cell.cacheWrite5m;
    out.cacheWrite1h += cell.cacheWrite1h;
    out.unsplit += cell.unsplit ?? 0;
    out.requests += cell.requests;
    out.tokens += totalOf(cell);
  }
  return out;
};

/** A model id without the release date Claude Code adds: claude-haiku-4-5-20251001 is claude-haiku-4-5. */
export const modelKey = (id: string) =>
  id.replace(/^(claude-[a-z]+-\d+(?:-\d{1,2})?)-\d{8}$/, "$1");

export const priceOf = (model: string, prices: PriceTable): ModelPrice | undefined =>
  prices.models[model] ?? prices.models[modelKey(model)];

type PricedCell = Pick<
  UsageTokenCell,
  "model" | "input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite5m" | "cacheWrite1h"
>;

/** A cell's tokens at list prices, unsplit cache writes at the 5-minute rate; undefined with no price. */
export const cellUsd = (cell: PricedCell, prices: PriceTable = PRICES): number | undefined => {
  const price = priceOf(cell.model, prices);
  return price ? priceCost(cell, price) : undefined;
};

export const priceCost = (cell: PricedCell, price: ModelPrice): number => {
  const rest = cell.cacheWrite - cell.cacheWrite5m - cell.cacheWrite1h;
  return (
    (cell.input * price.input +
      cell.output * price.output +
      cell.cacheRead * price.cacheRead +
      (cell.cacheWrite5m + rest) * price.cacheWrite5m +
      cell.cacheWrite1h * price.cacheWrite1h) /
    1e6
  );
};

export const groupBy = <T>(items: T[], key: (item: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  return groups;
};

export const add = (map: Map<string, number>, key: string, n: number) =>
  map.set(key, (map.get(key) ?? 0) + n);

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

interface LocalParts {
  dayKey: Day;
  weekday: number;
  hour: number;
  second: number;
  offsetMin: number;
}

const localParts = (format: Intl.DateTimeFormat, utcMs: number): LocalParts => {
  let yStr = "";
  let mStr = "";
  let dStr = "";
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = 0;
  for (const part of format.formatToParts(utcMs)) {
    switch (part.type) {
      case "year":
        yStr = part.value;
        year = Number(part.value);
        break;
      case "month":
        mStr = part.value;
        month = Number(part.value);
        break;
      case "day":
        dStr = part.value;
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
      case "weekday":
        weekday = WEEKDAYS.indexOf(part.value);
        break;
    }
  }
  const offsetMin = Math.round((Date.UTC(year, month - 1, day, hour, minute) - utcMs) / 60_000);
  return { dayKey: `${yStr}-${mStr}-${dStr}`, weekday, hour, second, offsetMin };
};

const popcount = (mask: number) => {
  let n = 0;
  for (let m = mask; m; m &= m - 1) n++;
  return n;
};

/** Requests per local weekday and hour, and local hours at work per local day. */
export const rhythmOf = (report: Report, timeZone?: string): WrappedRhythm | undefined => {
  const byUtcDay = new Map<Day, number[]>();
  for (const cell of report.usage?.hours ?? []) {
    if (cell.thread !== "main" || cell.requests <= 0) continue;
    let dayHours = byUtcDay.get(cell.day);
    if (!dayHours) {
      dayHours = Array.from({ length: 24 }, () => 0);
      byUtcDay.set(cell.day, dayHours);
    }
    dayHours[cell.hour]! += cell.requests;
  }
  if (!byUtcDay.size) return undefined;
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const requests = WEEKDAYS.map(() => Array.from({ length: 24 }, () => 0));
  const worked = new Map<Day, number>();
  const record = (dayKey: Day, weekday: number, hour: number, count: number) => {
    requests[weekday]![hour]! += count;
    worked.set(dayKey, (worked.get(dayKey) ?? 0) | (1 << hour));
  };
  let prevEndMs = NaN;
  let prevEnd: LocalParts | undefined;
  for (const day of [...byUtcDay.keys()].sort()) {
    const counts = byUtcDay.get(day)!;
    const dayStartMs = Date.parse(`${day}T00:00:00Z`);
    const dayEndMs = dayStartMs + DAY_MS;
    const start =
      prevEnd !== undefined && dayStartMs === prevEndMs ? prevEnd : localParts(format, dayStartMs);
    const end = localParts(format, dayEndMs);
    prevEndMs = dayEndMs;
    prevEnd = end;
    if (start.second === 0 && end.second === 0 && start.offsetMin === end.offsetMin) {
      for (let h = 0; h < 24; h++) {
        const count = counts[h]!;
        if (!count) continue;
        const sum = start.hour + h;
        if (sum < 24) record(start.dayKey, start.weekday, sum, count);
        else record(end.dayKey, end.weekday, sum - 24, count);
      }
    } else {
      for (let h = 0; h < 24; h++) {
        const count = counts[h]!;
        if (!count) continue;
        const p = h === 0 ? start : localParts(format, dayStartMs + h * HOUR_MS);
        record(p.dayKey, p.weekday, p.hour, count);
      }
    }
  }
  const activeHoursPerDay: Record<Day, number> = {};
  for (const day of [...worked.keys()].sort()) activeHoursPerDay[day] = popcount(worked.get(day)!);
  return { requests, activeHoursPerDay };
};

/** The local day and hour a UTC hour begins at, as `YYYY-MM-DDTHH`. */
const localHourOf = (format: Intl.DateTimeFormat, day: Day, hour: number): string => {
  const parts = Object.fromEntries(
    format
      .formatToParts(Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00Z`))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${String(Number(parts.hour) % 24).padStart(2, "0")}`;
};

/** Days with any work below which the agents-at-once slide has no typical day to show. */
const TOGETHER_DAYS = 3;

export const togetherOf = (report: Report, timeZone?: string): WrappedTogether | undefined => {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  // Seconds of work per UTC hour, every harness and thread together
  const seconds = new Map<string, { day: Day; hour: number; seconds: number }>();
  for (const cell of report.usage?.hours ?? []) {
    if (!cell.activeSeconds) continue;
    const key = `${cell.day}T${cell.hour}`;
    const entry = seconds.get(key) ?? { day: cell.day, hour: cell.hour, seconds: 0 };
    entry.seconds += cell.activeSeconds;
    seconds.set(key, entry);
  }
  const perDay: Record<Day, number> = {};
  let peak: { day: Day; hour: number; seconds: number } | undefined;
  for (const entry of [...seconds.values()].sort((a, b) =>
    a.day === b.day ? a.hour - b.hour : a.day < b.day ? -1 : 1,
  )) {
    perDay[entry.day] = Math.max(perDay[entry.day] ?? 0, round(entry.seconds / 3600, 1));
    if (!peak || entry.seconds > peak.seconds) peak = entry;
  }
  const days = Object.values(perDay);
  if (!peak || days.length < TOGETHER_DAYS) return undefined;
  return {
    avgPeak: round(days.reduce((a, n) => a + n, 0) / days.length, 1),
    peak: round(peak.seconds / 3600, 1),
    peakAt: `${localHourOf(format, peak.day, peak.hour)}:00`,
    peakDay: peak.day,
    perDay,
  };
};

/** Timed turns below which a median says little. */
const TURN_LENGTH_TURNS = 50;

const TURN_LENGTH_LABELS = [
  "<30s",
  "30s–1m",
  "1–2m",
  "2–5m",
  "5–10m",
  "10–20m",
  "20–30m",
  "30–60m",
  "1–2h",
  "2h+",
];

/** Main conversations' turns by length, from the turn cells' `longer` counts. */
export const turnLengthsOf = (cells: UsageTurnCell[]): WrappedTurnLengths | undefined => {
  const longer = TURN_LENGTH_SECONDS.map(() => 0);
  for (const cell of cells) {
    if (cell.thread !== "main" || !cell.longer) continue;
    cell.longer.forEach((n, i) => (longer[i]! += n));
  }
  const count = longer[0]!;
  if (count < TURN_LENGTH_TURNS) return undefined;
  const buckets = TURN_LENGTH_LABELS.map((label, i) => ({
    label,
    n: longer[i]! - (longer[i + 1] ?? 0),
  }));
  // The length below which a share `q` of the turns ended, spread evenly inside its bucket
  const quantile = (q: number) => {
    const target = q * count;
    let below = 0;
    for (const [i, { n }] of buckets.entries()) {
      if (n && below + n >= target) {
        const from = TURN_LENGTH_SECONDS[i]!;
        const to = TURN_LENGTH_SECONDS[i + 1] ?? from;
        return Math.round(from + ((to - from) * (target - below)) / n);
      }
      below += n;
    }
    return TURN_LENGTH_SECONDS.at(-1)!;
  };
  return { count, medianSeconds: quantile(0.5), p90Seconds: quantile(0.9), buckets };
};

/** The harnesses whose readers count tone; any other harness's prompts would only dilute the rate. */
const TONE_HARNESSES = ["claude-code", "codex"];
/** Prompts below which the tone slide has no rate to show. */
const TONE_PROMPTS = 50;
/** Sessions a harness needs for a row of its own; below 30 one yell moves its rate more than 3 points. */
const TONE_HARNESS_SESSIONS = 30;

export const toneOf = (
  turns: UsageTurnCell[],
  sessions: UsageSessionCell[],
): WrappedTone | undefined => {
  const counts = new Map<string, WrappedToneCount>();
  const kinds = new Map<string, { shouted: number; swore: number; thanked: number }>();
  const countOf = (harness: string) => {
    const count = counts.get(harness) ?? { prompts: 0, yelled: 0, sessions: 0, sessionsYelled: 0 };
    counts.set(harness, count);
    return count;
  };
  for (const cell of turns) {
    if (cell.thread !== "main" || !TONE_HARNESSES.includes(cell.harness)) continue;
    const count = countOf(cell.harness);
    count.prompts += cell.spoke ?? 0;
    count.yelled += cell.yelled ?? 0;
    const kind = kinds.get(cell.harness) ?? { shouted: 0, swore: 0, thanked: 0 };
    kind.shouted += cell.shouted ?? 0;
    kind.swore += cell.swore ?? 0;
    kind.thanked += cell.thanked ?? 0;
    kinds.set(cell.harness, kind);
  }
  for (const cell of sessions) {
    if (cell.thread !== "main" || !TONE_HARNESSES.includes(cell.harness)) continue;
    const count = countOf(cell.harness);
    count.sessions += cell.spoke ?? 0;
    count.sessionsYelled += cell.yelled ?? 0;
  }
  // the headline counts every chat; only harnesses with enough chats get a row to compare
  const total: WrappedToneCount = { prompts: 0, yelled: 0, sessions: 0, sessionsYelled: 0 };
  const perHarness: Record<string, WrappedToneCount> = {};
  let shouted = 0;
  let swore = 0;
  let thanked = 0;
  for (const [harness, count] of [...counts].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // Object.keys types its keys as strings; `total` has WrappedToneCount's keys and no other.
    for (const key of Object.keys(total) as (keyof WrappedToneCount)[]) total[key] += count[key];
    const kind = kinds.get(harness);
    shouted += kind?.shouted ?? 0;
    swore += kind?.swore ?? 0;
    thanked += kind?.thanked ?? 0;
    if (count.sessions >= TONE_HARNESS_SESSIONS) perHarness[harness] = count;
  }
  if (total.prompts < TONE_PROMPTS || !total.yelled || !Object.keys(perHarness).length)
    return undefined;
  return { ...total, shouted, swore, thanked, perHarness };
};

export const agentTimeOf = (cells: UsageTokenCell[]): WrappedAgentTime | undefined => {
  let main = 0;
  let sub = 0;
  for (const cell of cells) {
    if (cell.thread === "main") main += cell.activeSeconds ?? 0;
    else sub += cell.activeSeconds ?? 0;
  }
  if (!main && !sub) return undefined;
  const hours = Math.round((main + sub) / 3600);
  return {
    hours,
    mainHours: Math.round(main / 3600),
    subHours: Math.round(sub / 3600),
    days: round((main + sub) / 86_400, 1),
  };
};

const WEEK_MINUTES = 10_080;

/** Weekly windows with a reading below which a price per 1% rests on a single week. */
const LIMIT_WEEKS = 2;

// Codex reads how full its weekly window is; a day keeps its latest reading and that day's peak.
// Days that name the same reset belong to one window, and the window holds those days' Codex spend.
// A day the window started on also holds the end of the window before. Its latest reading is the
// new window's. Its peak could be the old window's, and the new one's when higher than the latest
// reading: a window whose own peak stays below it is unsure and left out, since its real peak, and
// whether it reached 100%, is unknown. The day's spend is one window's only when all its Codex
// requests fall on one side of the reset; otherwise, or without hour counters, neither window's
// spend is exact.
export const limitsOf = (
  limits: UsageLimitCell[],
  cells: UsageTokenCell[],
  hours: UsageHourCell[],
  prices: PriceTable,
): WrappedLimits | undefined => {
  const claudeReached = limits
    .filter((c) => c.harness === "claude-code")
    .reduce((a, c) => a + c.reached, 0);
  const readings = limits.filter(
    (cell) =>
      cell.harness === "codex" &&
      cell.windowMinutes === WEEK_MINUTES &&
      cell.resetsAt !== undefined,
  );
  // `unsure`: the highest reset-day peak that could be this window's.
  const weeks = new Map<number, { peakPct: number; usd: number; exact: boolean; unsure: number }>();
  // Distinct resets are at least an hour apart. If two match, keep the first one seen.
  const buckets = new Map<number, { key: number; order: number }>();
  const near = (at: number) => {
    const bucket = Math.floor(at / 3600);
    let first: { key: number; order: number } | undefined;
    for (let offset = -1; offset <= 1; offset++) {
      const entry = buckets.get(bucket + offset);
      if (entry && Math.abs(entry.key - at) < 3600 && (!first || entry.order < first.order)) {
        first = entry;
      }
    }
    return first?.key;
  };
  const weekNear = (at: number) => {
    const key = near(at);
    return key === undefined ? undefined : weeks.get(key);
  };
  for (const cell of readings) {
    const key = cell.resetsAt!;
    if (near(key) !== undefined) continue;
    buckets.set(Math.floor(key / 3600), { key, order: weeks.size });
    weeks.set(key, { peakPct: 0, usd: 0, exact: true, unsure: 0 });
  }
  if (weeks.size < LIMIT_WEEKS) return undefined;
  const usdOn = new Map<Day, number>();
  const byModel = new Map<string, ModelPrice | null>();
  for (const cell of cells) {
    if (cell.harness !== "codex") continue;
    let price = byModel.get(cell.model);
    if (price === undefined) {
      price = priceOf(cell.model, prices) ?? null;
      byModel.set(cell.model, price);
    }
    if (price) add(usdOn, cell.day, priceCost(cell, price));
  }
  const requestsAt = new Map<Day, Float64Array>();
  for (const cell of hours) {
    if (cell.harness !== "codex") continue;
    let counts = requestsAt.get(cell.day);
    if (!counts) requestsAt.set(cell.day, (counts = new Float64Array(24)));
    counts[cell.hour]! += cell.requests;
  }
  const starts = new Map<Day, number>();
  for (const cell of readings) {
    const resetsAt = near(cell.resetsAt!)!;
    const week = weeks.get(resetsAt)!;
    const usd = usdOn.get(cell.day) ?? 0;
    const latest = cell.usedPercent ?? 0;
    const peak = cell.peakUsedPercent ?? latest;
    const counts = requestsAt.get(cell.day);
    let dayStart = starts.get(cell.day);
    if (dayStart === undefined) {
      dayStart = Date.parse(`${cell.day}T00:00:00Z`) / 1000;
      starts.set(cell.day, dayStart);
    }
    const started = resetsAt - WEEK_MINUTES * 60;
    // Where the old window ended to the second; the hour counters can't split the hour it fell in.
    const ended = cell.resetsAt! - WEEK_MINUTES * 60;
    if (ended <= dayStart || ended >= dayStart + 86_400) {
      week.peakPct = Math.max(week.peakPct, peak);
      // A request can leave no reading, so one past this window's end may be the next window's.
      let past = 0;
      for (let hour = 0; hour < 24; hour += 1) {
        if (dayStart + (hour + 1) * 3600 > cell.resetsAt!) {
          past += counts?.[hour] ?? 0;
        }
      }
      if (!past) week.usd += usd;
      else {
        week.exact = false;
        const next = weekNear(resetsAt + WEEK_MINUTES * 60);
        if (next) next.exact = false;
      }
      continue;
    }
    week.peakPct = Math.max(week.peakPct, latest);
    const before = weekNear(started);
    // The latest reading is the new window's; the peak, even when it equals it, may be the old one's.
    if (peak > latest) week.unsure = Math.max(week.unsure, peak);
    if (before) before.unsure = Math.max(before.unsure, peak);
    let earlier = 0;
    let after = 0;
    for (let hour = 0; hour < 24; hour += 1) {
      const requests = counts?.[hour] ?? 0;
      const from = dayStart + hour * 3600;
      if (from + 3600 > ended) after += requests;
      if (from < ended) earlier += requests;
    }
    if (earlier && !after) {
      if (before) before.usd += usd;
    } else if (after && !earlier) {
      week.usd += usd;
    } else {
      week.exact = false;
      if (before) before.exact = false;
    }
  }
  const sure = [...weeks].filter(([, week]) => week.peakPct >= week.unsure);
  if (sure.filter(([, week]) => week.peakPct > 0).length < LIMIT_WEEKS) return undefined;
  const perWeek = sure
    .sort(([a], [b]) => a - b)
    .map(([resetsAt, week]) => ({
      resetsAt,
      peakPct: Math.min(100, week.peakPct),
      usd: round(week.usd, 2),
      exact: week.exact,
    }));
  // A window used under 10% says little about what 1% holds.
  const counted = perWeek.filter((w) => w.peakPct >= 10 && w.exact);
  const pctSum = counted.reduce((a, w) => a + w.peakPct, 0);
  const usdPer1Pct = pctSum ? counted.reduce((a, w) => a + w.usd, 0) / pctSum : 0;
  // No priced spend in a well-used window: there is no price per 1% to show.
  if (!usdPer1Pct) return undefined;
  return {
    harness: "codex",
    weeks: perWeek.length,
    maxedWeeks: perWeek.filter((w) => w.peakPct >= 100).length,
    usdPer1Pct: round(usdPer1Pct, 2),
    usdFullWeek: Math.round(usdPer1Pct * 100),
    claudeReached,
    perWeek: perWeek.map(({ resetsAt, peakPct, usd }) => ({ resetsAt, peakPct, usd })),
  };
};
