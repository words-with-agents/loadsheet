// What the Claude Code and Codex transcript readers count alike: a prompt's tone, a request's
// active time and its place on the timeline, and the bytes their JSON scanners look for.
import { activeGap, type PromptTone } from "@loadsheet/kit";
import type { Thread } from "@loadsheet/schema";

/** A turn's tone counters: one for each flag the prompt's tone raised. */
export const toneCounts = (tone: PromptTone | undefined) => ({
  ...(tone?.yelled ? { yelled: 1 } : {}),
  ...(tone?.shouted ? { shouted: 1 } : {}),
  ...(tone?.swore ? { swore: 1 } : {}),
  ...(tone?.thanked ? { thanked: 1 } : {}),
});

/**
 * The seconds of work between the conversation's latest request and one at `time`, in epoch ms,
 * and the latest request moved to it. A line written out of order adds no time and leaves the
 * latest request where it was.
 */
export const activeSince = (state: { at?: number }, time: number): number => {
  const seconds = activeGap(state.at, time);
  if (state.at === undefined || time > state.at) state.at = time;
  return seconds;
};

/**
 * A request's place on the timeline, in whole seconds since the epoch. None for a request with no
 * time, or for a subagent's that does not say which it is, which would draw as its parent.
 */
export const timelineAt = (time: number, thread: Thread, agent: string | undefined) =>
  Number.isNaN(time) || (thread === "subagent" && agent === undefined)
    ? {}
    : { at: Math.floor(time / 1000) };

export const QUOTE = 0x22;
export const COMMA = 0x2c;
export const COLON = 0x3a;
export const BACKSLASH = 0x5c;
export const OPEN = 0x7b;
export const CLOSE = 0x7d;
export const BRACKET = 0x5b;
export const isSpace = (code: number | undefined) =>
  code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;

/** The first index from `at` on that is not JSON whitespace. */
export const skipSpace = (bytes: Uint8Array, at: number) => {
  while (at < bytes.length && isSpace(bytes[at])) at += 1;
  return at;
};

/** Whether the bytes from `at` on are `ascii`'s. */
export const holdsAt = (bytes: Uint8Array, at: number, ascii: string) => {
  if (at < 0 || at + ascii.length > bytes.length) return false;
  for (let index = 0; index < ascii.length; index += 1) {
    if (bytes[at + index] !== ascii.charCodeAt(index)) return false;
  }
  return true;
};

/** Where the string token at `at` closes when it has no escapes; -1 when it has or does not close. */
export const plainEnd = (bytes: Uint8Array, at: number) => {
  if (bytes[at] !== QUOTE) return -1;
  // Short keys are common. Avoid allocating a view for each of them.
  let pos = at + 1;
  const limit = Math.min(pos + 32, bytes.length);
  for (; pos < limit; pos++) {
    if (bytes[pos] === QUOTE) return pos;
    if (bytes[pos] === BACKSLASH) return -1;
  }
  const close = bytes.indexOf(QUOTE, pos);
  if (close === -1) return -1;
  return bytes.subarray(pos, close).includes(BACKSLASH) ? -1 : close;
};

/** Whether the plain string token from `at` to `close` is `name`. */
export const isToken = (bytes: Uint8Array, at: number, close: number, name: string) =>
  close - at - 1 === name.length && holdsAt(bytes, at + 1, name);

/** A string token that is none of the names it was compared with. */
export const OTHER = "";

/** Which of `names` the plain string token from `at` to `close` is, else OTHER. */
export const tokenIn = (bytes: Uint8Array, at: number, close: number, names: readonly string[]) => {
  for (const name of names) if (isToken(bytes, at, close, name)) return name;
  return OTHER;
};

/** Where the string token at `at` closes, escapes and all; -1 when it does not in `bytes`. */
export const stringEnd = (bytes: Uint8Array, at: number) => {
  let pos = at + 1;
  const limit = Math.min(pos + 32, bytes.length);
  for (; pos < limit; pos++) {
    if (bytes[pos] === QUOTE) return pos;
    if (bytes[pos] === BACKSLASH) pos++;
  }
  let close = bytes.indexOf(QUOTE, pos);
  while (close !== -1 && bytes[close - 1] === BACKSLASH) {
    let start = close - 1;
    while (start > at + 1 && bytes[start - 1] === BACKSLASH) start--;
    if ((close - start) % 2 === 0) break;
    close = bytes.indexOf(QUOTE, close + 1);
  }
  return close;
};

/** Where the number or literal at `at` ends: at whitespace, `,` or `}`. */
export const scalarEnd = (bytes: Uint8Array, at: number) => {
  for (; at < bytes.length; at += 1) {
    const code = bytes[at];
    if (code === COMMA || code === CLOSE || isSpace(code)) break;
  }
  return at;
};

// Start in dictionary mode so V8 needn't create a shape for every unique call hash.
// Keep plain-object state even for direct parse callers and unterminated transcripts.
export const pendingRecord = <T>(): Record<string, T> =>
  Object.setPrototypeOf(Object.create(null), Object.prototype);
