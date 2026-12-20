// Reading a line of tools' results from its bytes. Such a line is most of what a transcript holds,
// and while calls wait for their results `skip` cannot drop it, yet all `parse` does with it is
// retire the calls it answers. The whole line is checked as JSON, so a line `parse` would find
// broken is never read here.
import type { Fact, LineBytes } from "@loadsheet/kit";
import type { ClaudeState } from "../claude-code-transcripts.ts";
import { BACKSLASH, BRACKET, CLOSE, COLON, COMMA, OPEN, QUOTE } from "../transcript-usage.ts";
import { answered } from "./agents.ts";
import { bytesHash } from "./records.ts";
import { isEmpty, isToken } from "./skip.ts";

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
export const asciiEnd = (bytes: Uint8Array, at: number) => {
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

export const skipSpace = (bytes: Uint8Array, at: number) => {
  while (SPACE[bytes[at]!]) at += 1;
  return at;
};

const digit = (byte: number | undefined) => byte !== undefined && byte >= 0x30 && byte <= 0x39;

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
for (const digit of "0123456789abcdefABCDEF") HEX[digit.charCodeAt(0)] = 1;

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
        for (let digit = index + 2; digit < index + 6; digit += 1)
          if (!HEX[bytes[digit]!]) unproven();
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
export const isTrue = (bytes: Uint8Array, at: number) => bytes[at] === 0x74;

/** One result: where its call's id sits, quotes left out, and whether it says the call failed. */
type Result = [start: number, end: number, error: boolean];

/**
 * The results a message's `content` holds, when every block of it is a `tool_result`, which
 * makes the line no prompt and gives it no text. Returns where the array ends.
 */
const readContent = (bytes: Uint8Array, at: number, results: Result[]) => {
  if (bytes[at] !== BRACKET) unproven();
  at = skipSpace(bytes, at + 1);
  if (bytes[at] === CLOSE_BRACKET) return at + 1;
  for (;;) {
    // JSON.parse keeps a key's last value; so does each assignment here.
    let result: true | undefined;
    let id: readonly [number, number] | undefined;
    let error = false;
    at = skipSpace(
      bytes,
      members(bytes, at, (key, keyEnd, value) => {
        const end = valueEnd(bytes, value);
        if (isToken(bytes, key, keyEnd, "type")) {
          if (bytes[value] !== QUOTE || !isToken(bytes, value, end - 1, "tool_result")) unproven();
          result = true;
        } else if (isToken(bytes, key, keyEnd, "tool_use_id")) {
          if (bytes[value] !== QUOTE) id = undefined;
          else if (asciiEnd(bytes, value) === end - 1) id = [value + 1, end - 1];
          else unproven();
        } else if (isToken(bytes, key, keyEnd, "is_error")) error = isTrue(bytes, value);
        return end;
      }),
    );
    if (result === undefined) unproven();
    if (id !== undefined) results.push([id[0], id[1], error]);
    if (bytes[at] === CLOSE_BRACKET) return at + 1;
    if (bytes[at] !== COMMA) unproven();
    at = skipSpace(bytes, at + 1);
  }
};

/**
 * `parse`'s Facts for a `user` line that holds only tools' results, with `state` changed as
 * `parse` changes it; undefined, with `state` as it was, for any line where `parse` may do more,
 * such as a prompt, a stop, an Agent call's result, the session's first line or a pending
 * listing, and for any line it cannot read for sure.
 */
export const results = (line: LineBytes, state: ClaudeState): Fact[] | undefined => {
  if (
    state.day === undefined ||
    state.command !== undefined ||
    !isEmpty(state.mcp) ||
    !isEmpty(state.project)
  )
    return undefined;
  const { bytes } = line;
  const found: Result[] = [];
  let user = false;
  let message = false;
  let content = false;
  let side: boolean | undefined;
  let agentId: true | undefined;
  try {
    const end = members(bytes, skipSpace(bytes, 0), (key, keyEnd, value) => {
      // Claude Code writes a user line's type before its message, and other lines' after their
      // message or attachment: this stops before reading those, without a throw's cost.
      if (!user && (bytes[value] === OPEN || bytes[value] === BRACKET)) return -1;
      if (isToken(bytes, key, keyEnd, "message")) {
        if (message) unproven();
        message = true;
        return members(bytes, value, (inner, innerEnd, blocks) => {
          if (!isToken(bytes, inner, innerEnd, "content")) return valueEnd(bytes, blocks);
          if (content) unproven();
          content = true;
          return readContent(bytes, blocks, found);
        });
      }
      if (isToken(bytes, key, keyEnd, "toolUseResult") && bytes[value] === OPEN) {
        return members(bytes, value, (inner, innerEnd, result) => {
          if (isToken(bytes, inner, innerEnd, "agentId")) agentId = true;
          else if (isToken(bytes, inner, innerEnd, "interrupted") && isTrue(bytes, result))
            unproven();
          return valueEnd(bytes, result);
        });
      }
      const end = valueEnd(bytes, value);
      if (isToken(bytes, key, keyEnd, "type")) {
        if (bytes[value] !== QUOTE || !isToken(bytes, value, end - 1, "user")) unproven();
        user = true;
      } else if (isToken(bytes, key, keyEnd, "isSidechain")) side = isTrue(bytes, value);
      else if (isToken(bytes, key, keyEnd, "origin")) unproven();
      return end;
    });
    if (end === -1 || skipSpace(bytes, end) !== bytes.length || found.length === 0)
      return undefined;
  } catch {
    return undefined;
  }
  // The main chain's first line starts the session; an Agent call's result names a subagent.
  if (side ? state.agents !== undefined : !state.started || agentId) return undefined;
  const facts: Fact[] = [];
  for (const [start, end, error] of found)
    answered(state, bytesHash(bytes, start, end), error, facts);
  return facts;
};
