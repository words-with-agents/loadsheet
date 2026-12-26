// What the message readers share: who wrote a line, the message it becomes, and fast byte-level
// scanners for skipping lines before UTF-8 decoding and JSON parsing. It handles a message's text,
// so only the readers `messages.ts` gathers import it.
import type {
  Message,
  MessageBy,
  MessageContext,
  MessageFormat,
  MessageLine,
} from "@loadsheet/kit/messages";
import {
  BACKSLASH,
  BRACKET,
  CLOSE,
  COLON,
  COMMA,
  holdsAt,
  isSpace,
  isToken,
  OPEN,
  plainEnd,
  QUOTE,
  scalarEnd,
  skipSpace,
} from "./transcript-usage.ts";

/** A message reader that also accepts an already-parsed JSON value so callers do not parse twice. */
export interface RecordMessageFormat<State = unknown> extends MessageFormat<State> {
  parseRecord(record: unknown, state: State, context: MessageContext): readonly MessageLine[];
}

/** A message a person or an agent wrote, and its text. */
export type Authored = readonly [by: Exclude<MessageBy, { by: "harness" }>, text: string];
/** Who wrote a line, and the text that goes with it; a harness's line has none. */
export type Written = Authored | Extract<MessageBy, { by: "harness" }>;

/** Whether a person or an agent wrote the line, so it has text. */
export const isAuthored = (written: Written): written is Authored => Array.isArray(written);

/**
 * The line a reader hands the walk for `written`, said at `at` under the id `id`; `undelivered`
 * marks a queued message that never reached the agent.
 */
export const messageLine = (
  where: Omit<MessageLine, "message" | "reply">,
  id: string,
  at: number,
  written: Written,
  undelivered?: true,
): MessageLine => {
  const message: Message = isAuthored(written)
    ? { ...written[0], id, at, text: written[1], ...(undelivered && { undelivered }) }
    : { ...written, id, at };
  return { ...where, message };
};

const CLOSE_BRACKET = 0x5d;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MAX_EPOCH_MS = 8.64e15;

const asciiDigit = (code: number | undefined): number =>
  code !== undefined && code >= 0x30 && code <= 0x39 ? code - 0x30 : -1;

const twoDigits = (bytes: Uint8Array, at: number): number => {
  const a = asciiDigit(bytes[at]);
  const b = asciiDigit(bytes[at + 1]);
  return a < 0 || b < 0 ? -1 : a * 10 + b;
};

const fourDigits = (bytes: Uint8Array, at: number): number => {
  const hi = twoDigits(bytes, at);
  const lo = twoDigits(bytes, at + 2);
  return hi < 0 || lo < 0 ? -1 : hi * 100 + lo;
};

const isLeapYear = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/**
 * Parses an exact ASCII UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS(.f+)?Z`) from
 * `bytes[start..end)` into epoch milliseconds. Returns undefined for timezone offsets, non-UTC
 * formats, invalid calendar dates, or any unexpected byte so callers fall back to `parse`.
 */
export const parseUtcIsoBytes = (
  bytes: Uint8Array,
  start: number,
  end: number,
): number | undefined => {
  const len = end - start;
  if (len < 20 || bytes[end - 1] !== 0x5a) return undefined;
  if (
    bytes[start + 4] !== 0x2d ||
    bytes[start + 7] !== 0x2d ||
    bytes[start + 10] !== 0x54 ||
    bytes[start + 13] !== 0x3a ||
    bytes[start + 16] !== 0x3a
  ) {
    return undefined;
  }
  const year = fourDigits(bytes, start);
  const month = twoDigits(bytes, start + 5);
  const day = twoDigits(bytes, start + 8);
  const hour = twoDigits(bytes, start + 11);
  const minute = twoDigits(bytes, start + 14);
  const second = twoDigits(bytes, start + 17);
  if (year < 1970 || month < 1 || month > 12 || day < 1) return undefined;
  const maxDay = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month]!;
  if (
    day > maxDay ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return undefined;
  }
  let ms = 0;
  if (len > 20) {
    // Require '.' followed by 1..9 digits before 'Z'; truncate past milliseconds as Date.parse does.
    if (bytes[start + 19] !== 0x2e || len < 22 || len > 30) return undefined;
    const fracEnd = end - 1;
    let factor = 100;
    for (let index = start + 20; index < fracEnd; index += 1) {
      const value = asciiDigit(bytes[index]);
      if (value < 0) return undefined;
      if (index < start + 23) {
        ms += value * factor;
        factor = (factor / 10) | 0;
      }
    }
  }
  const yr = month <= 2 ? year - 1 : year;
  const era = Math.floor(yr / 400);
  const yoe = yr - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const days = era * 146097 + doe - 719468;
  return days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1000 + ms;
};

/** Parses a plain non-negative ASCII integer timestamp in `bytes[start..end)` (epoch ms). */
export const parsePlainIntBytes = (
  bytes: Uint8Array,
  start: number,
  end: number,
): number | undefined => {
  if (end <= start || end - start > 16) return undefined;
  let value = 0;
  for (let index = start; index < end; index += 1) {
    const d = asciiDigit(bytes[index]);
    if (d < 0) return undefined;
    value = value * 10 + d;
  }
  return value <= MAX_EPOCH_MS ? value : undefined;
};

/**
 * The plain string value `[start, end)` (quotes excluded) of top-level member `quotedKey`
 * (such as `'"timestamp"'`) in `bytes` when only scalar members follow it before the final `}`.
 */
export const tailMember = (
  bytes: Uint8Array,
  quotedKey: string,
): readonly [start: number, end: number] | undefined => {
  let close = bytes.length - 1;
  while (close >= 0 && isSpace(bytes[close])) close -= 1;
  if (close < 0 || bytes[close] !== CLOSE) return undefined;
  let barrier = close - 1;
  while (barrier >= 0) {
    const code = bytes[barrier];
    if (code === OPEN || code === CLOSE || code === BRACKET || code === CLOSE_BRACKET) break;
    barrier -= 1;
  }
  const minPos = Math.max(0, barrier);
  for (let key = close - quotedKey.length; key >= minPos; key -= 1) {
    if (bytes[key] !== QUOTE || !holdsAt(bytes, key, quotedKey)) continue;
    let before = key - 1;
    while (before >= 0 && isSpace(bytes[before])) before -= 1;
    const opener = bytes[before];
    if (opener !== COMMA && opener !== OPEN) continue;
    const colon = skipSpace(bytes, key + quotedKey.length);
    if (bytes[colon] !== COLON) continue;
    const value = skipSpace(bytes, colon + 1);
    const valueEnd = plainEnd(bytes, value);
    if (valueEnd === -1 || valueEnd >= close) continue;
    return [value + 1, valueEnd];
  }
  return undefined;
};

/** Where the JSON string starting at `at` closes, using native `indexOf` for fast quote search. */
const fastStringEnd = (bytes: Uint8Array, at: number): number => {
  let pos = at + 1;
  for (;;) {
    const q = bytes.indexOf(QUOTE, pos);
    if (q === -1) return -1;
    let backslashes = 0;
    for (let i = q - 1; i > at && bytes[i] === BACKSLASH; i -= 1) backslashes += 1;
    if ((backslashes & 1) === 0) return q;
    pos = q + 1;
  }
};

/** Skips one JSON value starting at `at`, returning the index immediately after it, or -1. */
const skipJsonValue = (bytes: Uint8Array, at: number): number => {
  const first = bytes[at];
  if (first === QUOTE) {
    const close = fastStringEnd(bytes, at);
    return close === -1 ? -1 : close + 1;
  }
  if (first === OPEN || first === BRACKET) {
    let depth = 1;
    let index = at + 1;
    while (index < bytes.length && depth > 0) {
      const code = bytes[index]!;
      if (code === QUOTE) {
        const close = fastStringEnd(bytes, index);
        if (close === -1) return -1;
        index = close + 1;
      } else if (code === OPEN || code === BRACKET) {
        depth += 1;
        index += 1;
      } else if (code === CLOSE || code === CLOSE_BRACKET) {
        depth -= 1;
        index += 1;
      } else {
        index += 1;
      }
    }
    return depth === 0 ? index : -1;
  }
  if (first === undefined) return -1;
  const end = scalarEnd(bytes, at);
  return end > at ? end : -1;
};

/**
 * Resumes scanning top-level members of a JSON object starting at a value at `valueAt` (such as
 * `"message": { ... }`) until it finds top-level `"timestamp"` and parses it as UTC ISO-8601.
 * Stops as soon as `"timestamp"` is found without scanning later large members like `toolUseResult`.
 */
export const scanTopLevelTimestamp = (bytes: Uint8Array, valueAt: number): number | undefined => {
  let at = skipJsonValue(bytes, valueAt);
  if (at === -1) return undefined;
  for (;;) {
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return undefined;
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainEnd(bytes, at);
    if (keyEnd === -1) {
      const escapedKeyEnd = bytes[at] === QUOTE ? fastStringEnd(bytes, at) : -1;
      if (escapedKeyEnd === -1) return undefined;
      at = skipSpace(bytes, escapedKeyEnd + 1);
      if (bytes[at] !== COLON) return undefined;
      at = skipJsonValue(bytes, skipSpace(bytes, at + 1));
      if (at === -1) return undefined;
      continue;
    }
    const key = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return undefined;
    at = skipSpace(bytes, at + 1);
    if (isToken(bytes, key, keyEnd, "timestamp")) {
      const close = plainEnd(bytes, at);
      return close === -1 ? undefined : parseUtcIsoBytes(bytes, at + 1, close);
    }
    at = skipJsonValue(bytes, at);
    if (at === -1) return undefined;
  }
};
