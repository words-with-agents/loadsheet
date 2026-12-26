// Strict RFC 8259 byte-level JSON scanner shared by transcript `quick` paths.
// Every skipped value is validated as JSON, so a malformed line falls back to `parse`.
import type { LineBytes } from "@loadsheet/kit";
import { BACKSLASH, BRACKET, CLOSE, COLON, COMMA, OPEN, QUOTE } from "./transcript-usage.ts";

export const CLOSE_BRACKET = 0x5d;

/** Thrown where the bytes prove nothing; made once, as an error's stack costs more than the walk. */
const UNPROVEN = new Error("unproven");
export const unproven = (): never => {
  throw UNPROVEN;
};

/**
 * Where the string at `at` closes when it holds no escape and only printable ASCII, so its bytes
 * are the UTF-16 code units `parse` would read; -1 when it does not.
 */
export const asciiEnd = (bytes: Uint8Array, at: number): number => {
  if (bytes[at] !== QUOTE) return -1;
  for (let close = at + 1; close < bytes.length; close += 1) {
    const code = bytes[close]!;
    if (code === QUOTE) return close;
    if (code === BACKSLASH || code < 0x20 || code > 0x7e) return -1;
  }
  return -1;
};

const SPACE = new Uint8Array(256);
for (const char of " \t\n\r") SPACE[char.charCodeAt(0)] = 1;

export const skipSpace = (bytes: Uint8Array, at: number): number => {
  while (at < bytes.length && SPACE[bytes[at]!] === 1) at += 1;
  return at;
};

const digit = (byte: number | undefined): boolean =>
  byte !== undefined && byte >= 0x30 && byte <= 0x39;

/** Where the number that starts at `at` ends. */
const numberEnd = (bytes: Uint8Array, at: number): number => {
  if (bytes[at] === 0x2d) at += 1;
  if (!digit(bytes[at])) return unproven();
  if (bytes[at++] !== 0x30) while (digit(bytes[at])) at += 1;
  if (bytes[at] === 0x2e) {
    if (!digit(bytes[++at])) return unproven();
    while (digit(bytes[at])) at += 1;
  }
  if (bytes[at] === 0x65 || bytes[at] === 0x45) {
    at += 1;
    if (bytes[at] === 0x2b || bytes[at] === 0x2d) at += 1;
    if (!digit(bytes[at])) return unproven();
    while (digit(bytes[at])) at += 1;
  }
  return at;
};

/** Where the number, `true`, `false` or `null` that starts at `at` ends. */
const scalarEnd = (bytes: Uint8Array, at: number): number => {
  const code = bytes[at]!;
  if (digit(code) || code === 0x2d) return numberEnd(bytes, at);
  const literal =
    code === 0x6e ? "null" : code === 0x74 ? "true" : code === 0x66 ? "false" : undefined;
  if (!literal) return unproven();
  for (let offset = 1; offset < literal.length; offset += 1) {
    if (bytes[at + offset] !== literal.charCodeAt(offset)) return unproven();
  }
  return at + literal.length;
};

/** What a byte means inside a string: 1 a quote, 2 a backslash, 3 a control byte JSON forbids. */
const IN_STRING = new Uint8Array(256);
IN_STRING[QUOTE] = 1;
IN_STRING[BACKSLASH] = 2;
IN_STRING.fill(3, 0, 0x20);
/** How long each escape JSON allows is, from its backslash; 0 for any other. */
const ESCAPE = new Uint8Array(256);
for (const letter of '"\\/bfnrt') ESCAPE[letter.charCodeAt(0)] = 2;
ESCAPE[0x75] = 6;
const HEX = new Uint8Array(256);
for (const hex of "0123456789abcdefABCDEF") HEX[hex.charCodeAt(0)] = 1;

/** The buffer's bytes four at a time, for the long runs between a string's escapes. */
let words: Uint32Array = new Uint32Array(0);

/**
 * Where the string that opens at `at` closes; throws at a raw control byte or an escape JSON
 * does not have. A word with no quote, backslash or control byte is passed whole.
 */
const stringEnd = (bytes: Uint8Array, at: number): number => {
  if (words.buffer !== bytes.buffer)
    words = new Uint32Array(bytes.buffer, 0, bytes.buffer.byteLength >>> 2);
  const base = bytes.byteOffset;
  const last = (base + bytes.length) >>> 2;
  let index = at + 1;
  while (index < bytes.length) {
    if (((base + index) & 3) === 0) {
      let word = (base + index) >>> 2;
      for (; word < last; word += 1) {
        const bits = words[word]!;
        const quote = bits ^ 0x22222222;
        const backslash = bits ^ 0x5c5c5c5c;
        // Each term has a byte's top bit set where that byte is below 0x20, a quote, a backslash.
        if (
          (((bits - 0x20202020) & ~bits) |
            ((quote - 0x01010101) & ~quote) |
            ((backslash - 0x01010101) & ~backslash)) &
          0x80808080
        )
          break;
      }
      index = word * 4 - base;
      if (index >= bytes.length) break;
    }
    const kind = IN_STRING[bytes[index]!]!;
    if (kind === 0) index += 1;
    else if (kind === 1) return index;
    else if (kind === 3) unproven();
    else {
      const length = ESCAPE[bytes[index + 1] ?? 0]!;
      if (length === 0) unproven();
      if (length === 6) {
        for (let hex = index + 2; hex < index + 6; hex += 1) if (!HEX[bytes[hex] ?? 0]) unproven();
      }
      index += length;
    }
  }
  return unproven();
};

/** The deepest nesting followed; JSON.parse goes deeper, so a deeper line is left to it. */
const MAX_DEPTH = 256;

/** Where the value that starts at `at` ends; throws where it is not JSON. */
export const valueEnd = (bytes: Uint8Array, at: number, depth = 0): number => {
  const open = bytes[at];
  if (open === QUOTE) return stringEnd(bytes, at) + 1;
  if (open !== OPEN && open !== BRACKET) return scalarEnd(bytes, at);
  if (depth === MAX_DEPTH) unproven();
  const close = open === OPEN ? CLOSE : CLOSE_BRACKET;
  at = skipSpace(bytes, at + 1);
  if (bytes[at] === close) return at + 1;
  for (;;) {
    if (open === OPEN) {
      if (bytes[at] !== QUOTE) unproven();
      at = skipSpace(bytes, stringEnd(bytes, at) + 1);
      if (bytes[at] !== COLON) unproven();
      at = skipSpace(bytes, at + 1);
    }
    at = skipSpace(bytes, valueEnd(bytes, at, depth + 1));
    if (bytes[at] === close) return at + 1;
    if (bytes[at] !== COMMA) unproven();
    at = skipSpace(bytes, at + 1);
  }
};

/**
 * Walks the object at `at`, calling `member` with each key's quotes and where its value starts;
 * `member` returns where the value ends, or -1 to stop there. A key with an escape may spell any
 * name, so it is not read. Returns where the object ends, or -1.
 */
export const members = (
  bytes: Uint8Array,
  at: number,
  member: (key: number, keyEnd: number, value: number) => number,
): number => {
  if (bytes[at] !== OPEN) unproven();
  at = skipSpace(bytes, at + 1);
  if (bytes[at] === CLOSE) return at + 1;
  for (;;) {
    const key = at;
    const keyEnd = asciiEnd(bytes, key);
    if (keyEnd === -1) unproven();
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) unproven();
    const end = member(key, keyEnd, skipSpace(bytes, at + 1));
    if (end === -1) return -1;
    at = skipSpace(bytes, end);
    if (bytes[at] === CLOSE) return at + 1;
    if (bytes[at] !== COMMA) unproven();
    at = skipSpace(bytes, at + 1);
  }
};

/** Whether the value `valueEnd` read at `at` is `true`: no other value starts with `t`. */
export const isTrue = (bytes: Uint8Array, at: number): boolean => bytes[at] === 0x74;

/**
 * Decodes the JSON value at `[at, end)` as an unescaped printable-ASCII string, or returns
 * `undefined` when it is not a string; throws `UNPROVEN` for strings with escapes or non-ASCII.
 */
export const optionalAscii = (line: LineBytes, at: number, end: number): string | undefined => {
  const { bytes } = line;
  if (bytes[at] !== QUOTE) return undefined;
  if (asciiEnd(bytes, at) !== end - 1) unproven();
  return line.slice(at + 1, end - 1);
};

/**
 * Reads a validated JSON value at `[at, end)` as a non-negative integer count, matching
 * `typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0`.
 */
export const readNonNegInt = (line: LineBytes, at: number, end: number): number => {
  const { bytes } = line;
  const first = bytes[at];
  if (first === undefined || first < 0x30 || first > 0x39) return 0;
  if (end - at <= 15) {
    let value = 0;
    let integer = true;
    for (let index = at; index < end; index += 1) {
      const code = bytes[index]!;
      if (code < 0x30 || code > 0x39) {
        integer = false;
        break;
      }
      value = value * 10 + (code - 0x30);
    }
    if (integer) return value;
  }
  const parsed = Number(line.slice(at, end));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
};
