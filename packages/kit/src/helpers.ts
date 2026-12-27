// The helpers a harness adapter calls as it makes Facts, re-exported by kit's main entry.
import type { Day, Thread } from "@loadsheet/schema";
import { TURN_LENGTH_SECONDS } from "@loadsheet/schema";
import type { Files, UsageHourFact } from "./index.ts";

/** Files held in memory, for tests and for files already downloaded. */
export const memoryFiles = (record: Record<string, string>, name?: string): Files => {
  const files = new Map(Object.entries(record));
  const directories = new Set<string>();
  for (const path of files.keys()) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      directories.add(path.slice(0, slash));
    }
  }
  return {
    ...(name === undefined ? {} : { name }),
    paths: [...files.keys()].sort(),
    text: async (path) => files.get(path),
    exists: async (path) => files.has(path) || directories.has(path),
  };
};

/** The sha256 of a text's UTF-8 bytes, as lowercase hex. */
/** A JSON value that is an object, not an array or null. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const encoder = new TextEncoder();
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

export const sha256 = async (text: string): Promise<string> => {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) hex += HEX[bytes[i]!]!;
  return hex;
};

/** The longest title a Scan keeps, in characters. */
export const TITLE_CHARS = 120;

/**
 * A title as a Scan keeps it: whitespace collapsed to single spaces and cut to `TITLE_CHARS`
 * characters; undefined when nothing is left.
 */
export const threadTitle = (value: unknown): string | undefined => {
  if (typeof value !== "string" || !value) return undefined;
  // Most stored titles are already single-spaced ASCII.
  let space = true;
  let i = 0;
  for (; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code > 126 || (code === 32 && space)) break;
    space = code === 32;
  }
  if (i === value.length && !space) {
    return i <= TITLE_CHARS ? value : `${value.slice(0, TITLE_CHARS - 1).trimEnd()}…`;
  }
  const title = value.replace(/\s+/gu, " ").trim();
  if (!title) return undefined;
  if (title.length <= TITLE_CHARS) return title;
  const chars = Array.from(title);
  return chars.length > TITLE_CHARS
    ? `${chars
        .slice(0, TITLE_CHARS - 1)
        .join("")
        .trimEnd()}…`
    : title;
};

/**
 * A harness's thread id as Facts carry it: two 32-bit FNV-1a hashes in hex, so the same id hashes
 * the same in a transcript and in a store, and nothing of the id is kept.
 */
export const threadHash = (id: string): string => {
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  for (let index = 0; index < id.length; index += 1) {
    const code = id.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x01000193);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
};

/** The longest pause between two requests of a conversation that still counts as work, in seconds. */
export const ACTIVE_GAP_SECONDS = 300;

/**
 * The seconds of work between a conversation's previous request and this one, both as epoch
 * milliseconds: the time between them, rounded, when it is at most `ACTIVE_GAP_SECONDS`, else 0.
 * Undefined `previous` is the conversation's first request, which adds nothing.
 */
export const activeGap = (previous: number | undefined, now: number): number => {
  if (previous === undefined) return 0;
  const seconds = (now - previous) / 1000;
  return seconds > 0 && seconds <= ACTIVE_GAP_SECONDS ? Math.round(seconds) : 0;
};

/**
 * The indexes into `TURN_LENGTH_SECONDS` of the lengths a turn passed as it grew from `fromMs` to
 * `toMs` long: those at least `fromMs` and at most `toMs`, past `fromMs` exactly. Undefined
 * `fromMs` is a turn not timed until now, which passes the length 0 too.
 */
export const lengthsPassed = (fromMs: number | undefined, toMs: number): number[] => {
  const passed: number[] = [];
  TURN_LENGTH_SECONDS.forEach((seconds, index) => {
    const ms = seconds * 1000;
    if ((fromMs === undefined || ms > fromMs) && ms <= toMs) passed.push(index);
  });
  return passed;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const dayNames = new Map<number, Day>();

const dayName = (epochDay: number): Day => {
  let day = dayNames.get(epochDay);
  if (day === undefined) {
    day = new Date(epochDay * DAY_MS).toISOString().slice(0, 10);
    if (dayNames.size >= 4096) dayNames.clear();
    dayNames.set(epochDay, day);
  }
  return day;
};

/**
 * A request's hour Facts: the request in the UTC hour it was made, and its `activeGap` seconds
 * in the hours the gap before it spans, so a gap across an hour or midnight gives each hour its part.
 */
export const requestHours = (time: number, thread: Thread, activeSeconds = 0): UsageHourFact[] => {
  const whole = Math.trunc(time);
  const ownEpochDay = Math.floor(whole / DAY_MS);
  const ownHour = Math.floor((whole - ownEpochDay * DAY_MS) / HOUR_MS);
  const ownDay = dayName(ownEpochDay);
  if (activeSeconds <= 0) {
    return [{ type: "usage-hour", day: ownDay, hour: ownHour, thread, requests: 1 }];
  }
  const ownHourStart = ownEpochDay * DAY_MS + ownHour * HOUR_MS;
  if (time >= ownHourStart + 1) {
    const inOwn = Math.max(1, Math.round((time - ownHourStart) / 1000));
    if (activeSeconds <= inOwn) {
      return [
        { type: "usage-hour", day: ownDay, hour: ownHour, thread, requests: 1, activeSeconds },
      ];
    }
  }
  const result: UsageHourFact[] = [
    { type: "usage-hour", day: ownDay, hour: ownHour, thread, requests: 1 },
  ];
  let end = time;
  let left = activeSeconds;
  while (left > 0) {
    const start = Math.floor((end - 1) / HOUR_MS) * HOUR_MS;
    const seconds = Math.min(left, Math.max(1, Math.round((end - start) / 1000)));
    const startDay = Math.floor(start / DAY_MS);
    const startHour = (start - startDay * DAY_MS) / HOUR_MS;
    if (startDay === ownEpochDay && startHour === ownHour) {
      result[0] = {
        type: "usage-hour",
        day: ownDay,
        hour: ownHour,
        thread,
        requests: 1,
        activeSeconds: seconds,
      };
    } else {
      result.push({
        type: "usage-hour",
        day: startDay === ownEpochDay ? ownDay : dayName(startDay),
        hour: startHour,
        thread,
        activeSeconds: seconds,
      });
    }
    left -= seconds;
    end = start;
  }
  return result;
};

/** A tool's name as usage keeps it: letters, digits, `_`, `.`, `:` and `-`, at most 64. */
const TOOL = /^[A-Za-z0-9_.:-]{1,64}$/u;

/**
 * Validate the spelling of a verified built-in or MCP label. Adapters must establish the label
 * from their built-in tools or harness metadata before passing it here.
 */
export const toolName = (label: string | undefined): string =>
  label !== undefined && TOOL.test(label) ? label : "other";
