// Reading a line's head and tail without parsing it, to skip the lines that count nothing.
import type { LineBytes } from "@loadsheet/kit";
import {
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
  stringEnd,
  tokenIn,
} from "../transcript-usage.ts";
export { isToken };
import type { ClaudeState } from "../claude-code-transcripts.ts";
import { ASYNC_LAUNCH_TOKEN, RESUME_HINT_TOKEN } from "./agents.ts";
import {
  AGENT_ID_TOKEN,
  API_ERROR_MESSAGE,
  API_ERROR_TOKEN,
  INTERRUPTED,
  INTERRUPTED_TOKEN,
  TOOL_RESULT_TOKEN,
  bytesHash,
} from "./records.ts";

/** The line types `parse` reads; it returns nothing for any other. */
const READ = ["user", "assistant", "attachment", "system"];
/** The title the user gave a conversation, and the one Claude Code wrote, which it overrides. */
export const CUSTOM_TITLE = "custom-title";
export const AI_TITLE = "ai-title";
/** The line types `skip` tells apart by their head or tail: READ and the titles. */
const HEAD_TYPES = [...READ, CUSTOM_TITLE, AI_TITLE];
/** The attachment types `parse` reads; any other attachment is a no-op. */
const LISTINGS = [
  "skill_listing",
  "agent_listing_delta",
  "mcp_instructions_delta",
  "deferred_tools_delta",
  "instructions",
];
const quoted = (name: string) => `"${name}"`;
const READ_TOKENS = new Map(READ.map((type) => [type, quoted(type)]));
const LISTING_TOKENS = LISTINGS.map(quoted);
/**
 * A string a line is searched for, and a part of it that starts with a byte JSON lines hold less
 * often. A search skips ahead to its needle's first byte, so the part's search runs several times
 * faster, and the whole string is searched for only in lines that hold the part.
 */
type Needle = readonly [whole: string, part: string];
const holds = (line: LineBytes, [whole, part]: Needle) =>
  line.includes(part) && line.includes(whole);
/** A tool_use block's type. */
const TOOL_USE: Needle = ['"tool_use"', '_use"'];
/** What a slash command's text starts with. It starts with `<`, a byte JSON lines seldom hold. */
const COMMAND_MESSAGE = "<command-message>";
/** The subtype of the system line Claude Code writes where it compacted the conversation. */
export const COMPACT_BOUNDARY = "compact_boundary";
const COMPACT_TOKEN = quoted(COMPACT_BOUNDARY);
const COMPACT_CONTENT_PREFIX = "This session is being continued";
const TOOL_USE_RESULT: Needle = ['"toolUseResult"', 'UseResult"'];
const ORIGIN: Needle = ['"origin"', 'gin"'];
const USAGE = '"usage"';
const HEAD_BYTES = 2048;
const TAIL_BYTES = 1024;

interface Head {
  /** The top-level `type`, when a string: one of HEAD_TYPES, or OTHER. */
  type?: string;
  /** Whether `isSidechain` is `true`. */
  side?: boolean;
  /** Whether `isCompactSummary` is `true`. */
  compactSummary?: boolean;
  /** The attachment's `type`, when the attachment starts with it: one of LISTINGS, or OTHER. */
  attachment?: string;
  message?: number;
  /** Where the message's `id` string sits, its quotes left out, when the message starts with it. */
  id?: readonly [start: number, end: number];
  /** Whether the message's string `content` opens with Claude Code's compaction summary text. */
  compactContent?: boolean;
}

/** How many of a message's first members are read for its id or compact summary content. */
const MESSAGE_MEMBERS = 4;

/**
 * Reads a message's `id` span or compaction-summary `content` prefix when among its first members.
 */
const readMessageHead = (bytes: Uint8Array, at: number, head: Head): void => {
  for (let member = 0; member < MESSAGE_MEMBERS; member += 1) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainEnd(bytes, at);
    if (keyEnd === -1) return;
    const key = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return;
    at = skipSpace(bytes, at + 1);
    if (
      isToken(bytes, key, keyEnd, "content") &&
      bytes[at] === QUOTE &&
      holdsAt(bytes, at + 1, COMPACT_CONTENT_PREFIX)
    ) {
      head.compactContent = true;
      return;
    }
    const close = plainEnd(bytes, at);
    if (close === -1) return;
    if (isToken(bytes, key, keyEnd, "id")) {
      head.id = [at + 1, close];
      return;
    }
    at = skipSpace(bytes, close + 1);
    if (bytes[at] !== COMMA) return;
  }
};

/**
 * What the top-level members at the start of a line say, read up to the first object or array
 * member, or the end of `bytes`. Anything it cannot read for sure stays undefined.
 */
const readHead = (bytes: Uint8Array): Head => {
  const head: Head = {};
  let at = skipSpace(bytes, 0);
  if (bytes[at] !== OPEN) return head;
  for (;;) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainEnd(bytes, at);
    if (keyEnd === -1) return head;
    const key = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return head;
    at = skipSpace(bytes, at + 1);
    const first = bytes[at];
    if (first === OPEN) {
      if (isToken(bytes, key, keyEnd, "message")) {
        head.message = at;
        return head;
      }
      if (!isToken(bytes, key, keyEnd, "attachment")) return head;
      at = skipSpace(bytes, at + 1);
      const typeEnd = plainEnd(bytes, at);
      if (typeEnd === -1 || !isToken(bytes, at, typeEnd, "type")) return head;
      at = skipSpace(bytes, typeEnd + 1);
      if (bytes[at] !== COLON) return head;
      at = skipSpace(bytes, at + 1);
      const close = plainEnd(bytes, at);
      if (close !== -1) head.attachment = tokenIn(bytes, at, close, LISTINGS);
      return head;
    }
    if (first === QUOTE) {
      if (isToken(bytes, key, keyEnd, "type")) {
        const close = plainEnd(bytes, at);
        if (close === -1) return head;
        head.type = tokenIn(bytes, at, close, HEAD_TYPES);
        at = close + 1;
      } else {
        const close = stringEnd(bytes, at);
        if (close === -1) return head;
        at = close + 1;
      }
    } else {
      // An array, or the end of `bytes`.
      if (first === BRACKET || at >= bytes.length) return head;
      const start = at;
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return head;
      if (isToken(bytes, key, keyEnd, "isSidechain")) {
        head.side = at - start === 4 && holdsAt(bytes, start, "true");
      } else if (isToken(bytes, key, keyEnd, "isCompactSummary")) {
        head.compactSummary = at - start === 4 && holdsAt(bytes, start, "true");
      }
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return head;
  }
};

const TYPE_KEY = '"type"';

/**
 * The type a `"type"` key at `key` gives when no object or array follows it before the brace that
 * ends `bytes`. A quote after `{` or `,` cannot be an escaped one, so the key is a member of an
 * object; with no brace or bracket after it but the last, that object is the line's own.
 */
const lastMembersType = (bytes: Uint8Array, key: number) => {
  let before = key - 1;
  while (before >= 0 && isSpace(bytes[before])) before -= 1;
  const opener = bytes[before];
  if (opener !== COMMA && opener !== OPEN) return undefined;
  const colon = skipSpace(bytes, key + TYPE_KEY.length);
  if (bytes[colon] !== COLON) return undefined;
  const value = skipSpace(bytes, colon + 1);
  const valueEnd = plainEnd(bytes, value);
  if (valueEnd === -1) return undefined;
  const after = valueEnd + 1;
  let close = bytes.length - 1;
  while (close >= after && isSpace(bytes[close])) close -= 1;
  if (close < after || bytes[close] !== CLOSE) return undefined;
  for (let at = after; at < close; at += 1) {
    const code = bytes[at];
    if (code === OPEN || code === CLOSE || code === BRACKET) return undefined;
  }
  return tokenIn(bytes, value, valueEnd, HEAD_TYPES);
};

/** The last `"type"` that starts at or before `from`; -1 when none does. */
const lastTypeKey = (bytes: Uint8Array, from: number) => {
  for (let at = Math.min(from, bytes.length - TYPE_KEY.length); at >= 0; at -= 1) {
    if (bytes[at] === QUOTE && holdsAt(bytes, at, TYPE_KEY)) return at;
  }
  return -1;
};

/** The top-level `type` read from a line's last bytes, when only scalar members follow it. */
const tailType = (bytes: Uint8Array) => {
  for (let key = lastTypeKey(bytes, bytes.length); key !== -1; key = lastTypeKey(bytes, key - 1)) {
    const type = lastMembersType(bytes, key);
    if (type !== undefined) return type;
    if (key === 0) break;
  }
  return undefined;
};

// Only the next quick read of these exact bytes can use the classification.
let lastBytes: Uint8Array | undefined;
export const knownAssistant = (line: LineBytes): boolean => {
  const match = lastBytes === line.bytes;
  lastBytes = undefined;
  return match;
};

export const isEmpty = (record: Record<string, unknown>) => {
  for (const _ in record) return false;
  return true;
};

/**
 * True only when `parse` would return no Facts and leave `state` as it is. Reads the line's head and
 * tail, and searches the whole line only for strings whose absence settles it. It assumes, as
 * Claude Code's writer (`JSON.stringify`) guarantees, no duplicate keys and no escaped printable
 * ASCII; a line that is not JSON is a no-op either way.
 */
export const skip = (line: LineBytes, state: ClaudeState): boolean => {
  const { bytes } = line;
  const prefix = bytes.length <= HEAD_BYTES ? bytes : bytes.subarray(0, HEAD_BYTES);
  const head = readHead(prefix);
  const type =
    head.type ?? tailType(bytes.length <= TAIL_BYTES ? bytes : bytes.subarray(-TAIL_BYTES));
  lastBytes = type === "assistant" ? bytes : undefined;
  if (type === CUSTOM_TITLE) return false;
  if (type === AI_TITLE) return state.named === true;
  if (type !== undefined && !READ.includes(type)) return true;
  if (state.day === undefined) return false;
  // Unknown counts as the main chain: every line that is a no-op there is one in a subagent's too.
  const side = head.side === true;
  if (!side && !state.started) return false;
  const quiet = state.command === undefined && isEmpty(state.mcp) && isEmpty(state.project);
  const noop = (as: string) => {
    if (as === "attachment") {
      if (side && head.attachment !== undefined) {
        return (
          head.attachment !== "mcp_instructions_delta" && head.attachment !== "deferred_tools_delta"
        );
      }
      return head.attachment === undefined
        ? !LISTING_TOKENS.some((listing) => line.includes(listing))
        : !LISTINGS.includes(head.attachment);
    }
    if (!quiet) return false;
    if (as === "user") {
      if (state.calls !== undefined) return false;
      if (head.compactSummary && head.message !== undefined)
        readMessageHead(prefix, head.message, head);
      if (
        head.compactSummary === true &&
        head.compactContent === true &&
        !holds(line, TOOL_USE_RESULT) &&
        (state.open === undefined || isEmpty(state.open) || !holds(line, ORIGIN))
      ) {
        return true;
      }
      // A tool's result does nothing, unless the user stopped the turn there; any other user
      // line may be a prompt.
      // An Agent call's result names the subagent it started: in its `toolUseResult` on the main
      // chain, in its text in a subagent's transcript, where a call is waiting for one.
      return (
        line.includes(TOOL_RESULT_TOKEN) &&
        (side
          ? state.agents === undefined ||
            (!line.includes(RESUME_HINT_TOKEN) && !line.includes(ASYNC_LAUNCH_TOKEN))
          : !line.includes(AGENT_ID_TOKEN)) &&
        !line.includes(INTERRUPTED_TOKEN) &&
        !line.includes(INTERRUPTED) &&
        !line.includes(COMMAND_MESSAGE)
      );
    }
    if (as === "assistant") {
      if (!state.tokens && !side) return false;
      // Every line of a turn in progress moves its end; every tool call counts.
      if (state.open !== undefined && !isEmpty(state.open)) return false;
      // A request is counted once, at its first line; a line with its id repeats it.
      if (line.includes(USAGE)) {
        if (state.last === undefined || head.message === undefined) return false;
        readMessageHead(prefix, head.message, head);
        if (!head.id || bytesHash(bytes, head.id[0], head.id[1]) !== state.last) return false;
      }
      if (line.includes(API_ERROR_MESSAGE)) return false;
      return !holds(line, TOOL_USE);
    }
    return !line.includes(COMPACT_TOKEN) && !line.includes(API_ERROR_TOKEN);
  };
  // A type the line's ends do not show must be a no-op as each one its bytes could hold.
  const skipped =
    type === undefined
      ? READ.every((as) => noop(as) || !line.includes(READ_TOKENS.get(as)!))
      : noop(type);
  if (skipped) lastBytes = undefined;
  return skipped;
};
