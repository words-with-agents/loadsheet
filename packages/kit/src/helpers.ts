// The helpers a harness adapter calls as it makes Facts, re-exported by kit's main entry.
import type { Thread } from "@loadsheet/schema";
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

export const sha256 = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** The longest title a Scan keeps, in characters. */
export const TITLE_CHARS = 120;

/**
 * A title as a Scan keeps it: whitespace collapsed to single spaces and cut to `TITLE_CHARS`
 * characters; undefined when nothing is left.
 */
export const threadTitle = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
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

/**
 * A request's hour Facts: the request in the UTC hour it was made, and its `activeGap` seconds
 * in the hours the gap before it spans, so a gap across an hour or midnight gives each hour its part.
 */
export const requestHours = (time: number, thread: Thread, activeSeconds = 0): UsageHourFact[] => {
  const hourOf = (ms: number) => {
    const date = new Date(ms);
    return { day: date.toISOString().slice(0, 10), hour: date.getUTCHours() };
  };
  let own: UsageHourFact = { type: "usage-hour", ...hourOf(time), thread, requests: 1 };
  const before: UsageHourFact[] = [];
  let end = time;
  let left = activeSeconds;
  while (left > 0) {
    const start = Math.floor((end - 1) / HOUR_MS) * HOUR_MS;
    const seconds = Math.min(left, Math.max(1, Math.round((end - start) / 1000)));
    const at = hourOf(start);
    if (own.day === at.day && own.hour === at.hour) own = { ...own, activeSeconds: seconds };
    else before.push({ type: "usage-hour", ...at, thread, activeSeconds: seconds });
    left -= seconds;
    end = start;
  }
  return [own, ...before];
};

/** A tool's name as usage keeps it: letters, digits, `_`, `.`, `:` and `-`, at most 64. */
const TOOL = /^[A-Za-z0-9_.:-]{1,64}$/u;

/**
 * Validate the spelling of a verified built-in or MCP label. Adapters must establish the label
 * from their built-in tools or harness metadata before passing it here.
 */
export const toolName = (label: string | undefined): string =>
  label !== undefined && TOOL.test(label) ? label : "other";
