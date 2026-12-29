// Reading a line's head without parsing it, to skip the lines that count nothing.
import type { LineBytes } from "@loadsheet/kit";
import {
  BRACKET,
  COLON,
  COMMA,
  isToken,
  OPEN,
  OTHER,
  plainEnd,
  QUOTE,
  scalarEnd,
  skipSpace,
  stringEnd,
  tokenIn,
} from "../transcript-usage.ts";
import type { CodexState } from "../codex-transcripts.ts";
import { isCall, SPAWN_AGENT } from "./listing.ts";

/** The line types `parse` reads; it returns nothing for any other. */
const READ = [
  "session_meta",
  "world_state",
  "turn_context",
  "event_msg",
  "response_item",
  "compacted",
] as const;
const PAYLOAD_TYPES = [
  "token_count",
  "task_started",
  "mcp_tool_call_end",
  "task_complete",
  "turn_aborted",
  "item_completed",
  "agent_message",
  "message",
  "custom_tool_call",
  "function_call",
  "local_shell_call",
  "web_search_call",
  "tool_search_call",
] as const;
const ROLES = ["user", "assistant", "developer"] as const;
const NAMES = [SPAWN_AGENT] as const;

export const HEAD_BYTES = 256;

export interface CodexHead {
  /** The line's `type`, when a plain string member before its first object: one of READ, or OTHER. */
  type?: string;
  /** The payload's `type`, when a plain string member before its first object: one of PAYLOAD_TYPES, or OTHER. */
  payloadType?: string;
  /** The payload's `role`, when a plain string member before its first object: one of ROLES, or OTHER. */
  role?: string;
  /** The payload's `name`, when a plain string member before its first object: one of NAMES, or OTHER. */
  name?: string;
}

const payloadKnown = (head: CodexHead) => {
  const kind = head.payloadType;
  if (kind === "message") return head.role !== undefined;
  if (kind === "custom_tool_call" || kind === "function_call") return head.name !== undefined;
  return kind !== undefined;
};

const readPayload = (bytes: Uint8Array, open: number, head: CodexHead) => {
  let at = open;
  for (;;) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainEnd(bytes, at);
    if (keyEnd === -1) return;
    const key = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return;
    at = skipSpace(bytes, at + 1);
    const first = bytes[at];
    if (first === OPEN || first === BRACKET || at >= bytes.length) return;
    if (first === QUOTE) {
      if (isToken(bytes, key, keyEnd, "type")) {
        const close = plainEnd(bytes, at);
        if (close !== -1) head.payloadType = tokenIn(bytes, at, close, PAYLOAD_TYPES);
        else {
          const end = stringEnd(bytes, at);
          if (end === -1) return;
          at = end + 1;
          at = skipSpace(bytes, at);
          if (bytes[at] !== COMMA) return;
          continue;
        }
        if (payloadKnown(head)) return;
        at = close + 1;
      } else if (isToken(bytes, key, keyEnd, "role")) {
        const close = plainEnd(bytes, at);
        if (close !== -1) head.role = tokenIn(bytes, at, close, ROLES);
        else {
          const end = stringEnd(bytes, at);
          if (end === -1) return;
          at = end + 1;
          at = skipSpace(bytes, at);
          if (bytes[at] !== COMMA) return;
          continue;
        }
        if (payloadKnown(head)) return;
        at = close + 1;
      } else if (isToken(bytes, key, keyEnd, "name")) {
        const close = plainEnd(bytes, at);
        if (close !== -1) head.name = tokenIn(bytes, at, close, NAMES);
        else {
          const end = stringEnd(bytes, at);
          if (end === -1) return;
          at = end + 1;
          at = skipSpace(bytes, at);
          if (bytes[at] !== COMMA) return;
          continue;
        }
        if (payloadKnown(head)) return;
        at = close + 1;
      } else {
        const close = stringEnd(bytes, at);
        if (close === -1) return;
        at = close + 1;
      }
    } else {
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return;
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return;
  }
};

/** What a line's first members say: Codex writes `type` before `payload`, and a payload's `type` first. */
export const readHead = (bytes: Uint8Array): CodexHead => {
  const head: CodexHead = {};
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
      if (isToken(bytes, key, keyEnd, "payload")) readPayload(bytes, at, head);
      return head;
    }
    if (first === BRACKET || at >= bytes.length) return head;
    if (first === QUOTE) {
      if (isToken(bytes, key, keyEnd, "type")) {
        const close = plainEnd(bytes, at);
        if (close !== -1) {
          head.type = tokenIn(bytes, at, close, READ);
          at = close + 1;
        } else {
          const end = stringEnd(bytes, at);
          if (end === -1) return head;
          at = end + 1;
        }
      } else {
        const close = stringEnd(bytes, at);
        if (close === -1) return head;
        at = close + 1;
      }
    } else {
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return head;
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return head;
  }
};

/** Whether the running task's prompt is still to come: the first user message that is not context. */
export const awaitsPrompt = (state: CodexState): boolean =>
  !state.copying && state.thread === "main" && state.task !== undefined && !state.task.prompted;

/** Context Codex sends as a user message of its own: the environment, instructions, a skill. */
const CONTEXT =
  /^(?:<(?:environment_context|user_instructions|user_shell_command|skill|turn_aborted|subagent_notification)\b|# AGENTS\.md|# Context from my IDE)/u;
/** Where the user's request starts in a message that opens with the IDE's state, as Codex marks it. */
const REQUEST = "## My request for Codex:";

/** Blocks of context Codex adds about the world outside, such as `<external_browser_info>`; an id after `external_` is any text up to `>`, repeated in the closing tag. */
const EXTERNAL = /^(?:\s*<(external_[^>]*)>[\s\S]*?<\/\1>)+/u;

/** The request the user wrote in a user message, or undefined for context Codex sent. */
export const requestOf = (text: string): string | undefined => {
  const own = text.replace(EXTERNAL, "").trimStart();
  const at = own.indexOf(REQUEST);
  const request = at === -1 ? own : own.slice(at + REQUEST.length);
  if (at === -1 && CONTEXT.test(own)) return undefined;
  return request.trim() ? request.trim() : undefined;
};

/** A message does something only through these fragments, each until its part of State is set. */
const quietMessage = (line: LineBytes, state: CodexState, role: string | undefined) => {
  const developer =
    (state.skills || !line.includes("<skills_instructions>")) &&
    (state.mcp || !line.includes("<tools>"));
  if (role === "developer") return developer;
  const user =
    (state.instructions || !line.includes("# AGENTS.md instructions")) &&
    (state.copying || !line.includes("<skill>")) &&
    !awaitsPrompt(state);
  if (role === "user") return user;
  return role !== undefined || (developer && user);
};

/**
 * Under RFC 8259, a JSON string that decodes to `/^<skill>/` must open with `<s` or an escape of
 * `<` (`\u003c` / `\u003C`) or `s` (`<\u`). Searching for these four prefixes skips ANSI `\u001b`
 * and Unicode text without decoding.
 */
const hasUserSkill = (line: LineBytes) =>
  line.includes('"<s') ||
  line.includes('"\\u003c') ||
  line.includes('"\\u003C') ||
  line.includes('"<\\u');

let lastBytes: Uint8Array | undefined;
let lastHead: CodexHead | undefined;
const headOf = (bytes: Uint8Array) =>
  readHead(bytes.length <= HEAD_BYTES ? bytes : bytes.subarray(0, HEAD_BYTES));

export const quickHead = (line: LineBytes): CodexHead | undefined => {
  const known = lastBytes === line.bytes ? lastHead : undefined;
  lastBytes = undefined;
  if (known) return known;
  if (line.length < 2048 && !line.includes('"compacted"')) return undefined;
  return headOf(line.bytes);
};

/**
 * True only when `parse` would return no Facts and leave `state` as it is. Reads the line's first
 * members, and searches the whole line only for strings whose absence settles it. It assumes, as
 * Codex's writer (serde_json) guarantees, no duplicate keys. An escaped marker may need
 * the full JSON reader.
 */
export const skip = (line: LineBytes, state: CodexState): boolean => {
  const head = headOf(line.bytes);
  const skipped = shouldSkip(line, state, head);
  lastBytes = skipped ? undefined : line.bytes;
  lastHead = head;
  return skipped;
};

const shouldSkip = (line: LineBytes, state: CodexState, head: CodexHead): boolean => {
  const { type } = head;
  if (type === undefined) return false;
  if (type === OTHER) return true;
  if (type === "session_meta") return state.started;
  if (state.day === undefined || state.via === undefined) return true;
  // A copied compaction is the parent's; a `turn_context` may name a new model.
  if (type === "compacted") return state.copying;
  if (type === "turn_context") return false;
  if (type === "world_state") {
    if (state.skills && state.instructions && state.mcp) return true;
    if (line.includes("\\u")) return false;
    return (
      (state.skills || !line.includes('"host_skills"')) &&
      (state.instructions || !line.includes('"agents_md"')) &&
      (state.mcp || !line.includes('"tools"'))
    );
  }
  const kind = head.payloadType;
  if (type === "event_msg") {
    if (kind === "item_completed" && (!state.mcpCalls || state.copying)) return true;
    if ((kind === undefined || kind === "item_completed") && line.includes("\\u")) return false;
    const is = (name: string) => (kind === undefined ? line.includes(`"${name}"`) : kind === name);
    // Every `token_count` moves the running totals, a copied one too, and every `task_started`
    // either ends a copy or starts a turn.
    if (is("token_count") || is("task_started")) return false;
    if (state.mcpCalls && (is("mcp_tool_call_end") || is("task_complete") || is("turn_aborted")))
      return false;
    if (state.mcpCalls && is("item_completed") && line.includes('"McpToolCall"')) return false;
    return (
      state.copying || state.task === undefined || (!is("task_complete") && !is("turn_aborted"))
    );
  }
  if (kind === "message") {
    const { role } = head;
    if (role === "assistant" || role === OTHER) return true;
    if (role === "developer") {
      if (state.skills && state.mcp) return true;
      if (line.includes("\\u")) return false;
      return (
        (state.skills || !line.includes("<skills_instructions>")) &&
        (state.mcp || !line.includes("<tools>"))
      );
    }
    if (role === "user") {
      if (awaitsPrompt(state)) return false;
      if (state.instructions && state.copying) return true;
      if (state.instructions) return !hasUserSkill(line);
      if (line.includes("\\u")) return false;
      return (
        !line.includes("# AGENTS.md instructions") && (state.copying || !line.includes("<skill>"))
      );
    }
    if (line.includes("\\u")) return false;
    return quietMessage(line, state, undefined);
  }
  // Every tool call of the session's own counts.
  if (!state.copying && (kind === undefined || isCall(kind))) return false;
  if (kind !== undefined) return true;
  if (line.includes("\\u")) return false;
  return quietMessage(line, state, head.role);
};
