// What you wrote to your agents and what they last answered, from the transcripts on this machine.
// It is the program `readMessages` hands a message's text to: the rows go back to the caller in
// memory, and only the CLI writes them, where the user says.
import type { LineBytes, Place } from "@loadsheet/kit";
import { readMessages, type MessageFormat } from "@loadsheet/kit/messages";
import {
  claudeMessages,
  codexMessages,
  piMessages,
  hostThreads,
  type ClaudeMessagesState,
  type CodexMessagesState,
  type PiMessagesState,
} from "@loadsheet/harnesses/messages";

/** One thing a person wrote to an agent, or the last thing an agent wrote in a session. */
export interface HistoryRow {
  /** When its line says it was written, as an ISO date. */
  readonly at: string;
  /** The harness, such as `claude-code` or `codex`. */
  readonly harness: string;
  /** The folder the session ran in, `~/...` under the home. */
  readonly project: string;
  /** The session's hashed thread ID, or `unknown` when the transcript has no ID. */
  readonly thread: string;
  /** The host thread's title, when a host drove the session. */
  readonly title?: string;
  /** `prompt`, `command` (`/name` or `!cmd`) and `queued` are yours; `reply` is the agent's last text. */
  readonly kind: "prompt" | "command" | "queued" | "reply";
  readonly text: string;
  /** Stable across runs, so two exports can be joined or deduplicated. */
  readonly id: string;
}

export interface HistoryOptions {
  readonly place: Place;
  readonly since: Date | number;
  readonly until?: Date | number;
  /** Default: Claude Code, Codex and Pi. */
  readonly formats?: readonly MessageFormat[];
}

const OPEN = 0x7b; // {
const BRACKET = 0x5b; // [
const QUOTE = 0x22; // "
const BACKSLASH = 0x5c; // \
const COLON = 0x3a; // :
const COMMA = 0x2c; // ,
const SPACE = 0x20;
const TAB = 0x09;
const CR = 0x0d;
const LF = 0x0a;
const HEAD_SCAN_BYTES = 1024;

const skipSpace = (bytes: Uint8Array, at: number): number => {
  while (at < bytes.length) {
    const c = bytes[at];
    if (c !== SPACE && c !== TAB && c !== CR && c !== LF) break;
    at += 1;
  }
  return at;
};

/** End quote index of an unescaped ASCII JSON string, or -1 if it contains escapes or runs past `bytes`. */
const plainStringEnd = (bytes: Uint8Array, at: number): number => {
  if (bytes[at] !== QUOTE) return -1;
  for (let i = at + 1; i < bytes.length; i += 1) {
    const c = bytes[i]!;
    if (c === QUOTE) return i;
    if (c === BACKSLASH) return -1;
  }
  return -1;
};

/** End quote index of any JSON string (handling `\"` escapes), or -1 if cut off. */
const jsonStringEnd = (bytes: Uint8Array, at: number): number => {
  if (bytes[at] !== QUOTE) return -1;
  for (let i = at + 1; i < bytes.length; i += 1) {
    const c = bytes[i]!;
    if (c === QUOTE) return i;
    if (c === BACKSLASH) i += 1;
  }
  return -1;
};

/** End index of a JSON scalar (number, true, false, null). */
const scalarEnd = (bytes: Uint8Array, at: number): number => {
  while (at < bytes.length) {
    const c = bytes[at]!;
    if (
      c === COMMA ||
      c === 0x7d ||
      c === 0x5d ||
      c === SPACE ||
      c === TAB ||
      c === CR ||
      c === LF
    ) {
      break;
    }
    at += 1;
  }
  return at;
};

const tokenEquals = (
  bytes: Uint8Array,
  quoteAt: number,
  closeAt: number,
  literal: string,
): boolean => {
  if (closeAt - quoteAt - 1 !== literal.length) return false;
  for (let i = 0; i < literal.length; i += 1) {
    if (bytes[quoteAt + 1 + i] !== literal.charCodeAt(i)) return false;
  }
  return true;
};

/** Reads the `"type"` string inside the first object element of a `content` array, if plain ASCII. */
const firstBlockType = (bytes: Uint8Array, bracketAt: number): "tool_result" | undefined => {
  let at = skipSpace(bytes, bracketAt + 1);
  if (bytes[at] !== OPEN) return undefined;
  for (;;) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainStringEnd(bytes, at);
    if (keyEnd === -1) return undefined;
    const keyAt = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return undefined;
    at = skipSpace(bytes, at + 1);
    const first = bytes[at];
    if (first === QUOTE) {
      const close = plainStringEnd(bytes, at);
      if (tokenEquals(bytes, keyAt, keyEnd, "type")) {
        return close !== -1 && tokenEquals(bytes, at, close, "tool_result")
          ? "tool_result"
          : undefined;
      }
      const end = close === -1 ? jsonStringEnd(bytes, at) : close;
      if (end === -1) return undefined;
      at = end + 1;
    } else if (first === OPEN || first === BRACKET || at >= bytes.length) {
      return undefined;
    } else {
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return undefined;
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return undefined;
  }
};

/** Checks whether a Claude `message` object has an array `content` (and if its first block is `tool_result`). */
const scanClaudeMessage = (
  bytes: Uint8Array,
  openAt: number,
): { contentArray: boolean; firstToolResult: boolean } => {
  let at = openAt;
  for (;;) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainStringEnd(bytes, at);
    if (keyEnd === -1) return { contentArray: false, firstToolResult: false };
    const keyAt = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return { contentArray: false, firstToolResult: false };
    at = skipSpace(bytes, at + 1);
    const first = bytes[at];
    if (tokenEquals(bytes, keyAt, keyEnd, "content")) {
      if (first !== BRACKET) return { contentArray: false, firstToolResult: false };
      return { contentArray: true, firstToolResult: firstBlockType(bytes, at) === "tool_result" };
    }
    if (first === QUOTE) {
      const end = jsonStringEnd(bytes, at);
      if (end === -1) return { contentArray: false, firstToolResult: false };
      at = end + 1;
    } else if (first === OPEN || first === BRACKET || at >= bytes.length) {
      return { contentArray: false, firstToolResult: false };
    } else {
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return { contentArray: false, firstToolResult: false };
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return { contentArray: false, firstToolResult: false };
  }
};

interface TopLevelScan {
  typeStart: number;
  typeEnd: number;
  messageAt: number;
}

/** Walks top-level scalar fields of a JSON object up to the first nested `{` or `[`. */
const scanTopLevel = (bytes: Uint8Array, trackMessage: boolean): TopLevelScan => {
  const out: TopLevelScan = { typeStart: -1, typeEnd: -1, messageAt: -1 };
  let at = skipSpace(bytes, 0);
  if (bytes[at] !== OPEN) return out;
  for (;;) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainStringEnd(bytes, at);
    if (keyEnd === -1) return out;
    const keyAt = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return out;
    at = skipSpace(bytes, at + 1);
    const first = bytes[at];
    if (first === OPEN || first === BRACKET) {
      if (trackMessage && first === OPEN && tokenEquals(bytes, keyAt, keyEnd, "message")) {
        out.messageAt = at;
      }
      return out;
    }
    if (at >= bytes.length) return out;
    if (first === QUOTE) {
      const close = plainStringEnd(bytes, at);
      if (tokenEquals(bytes, keyAt, keyEnd, "type")) {
        if (close === -1) return out;
        out.typeStart = at;
        out.typeEnd = close;
        at = close + 1;
      } else {
        const end = close === -1 ? jsonStringEnd(bytes, at) : close;
        if (end === -1) return out;
        at = end + 1;
      }
    } else {
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return out;
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return out;
  }
};

/**
 * History-only skip wrappers for the built-in formats. `readHistory` keeps only delivered user
 * messages and each session's last reply, so once session header state is established we can skip
 * lines that can only emit turns, harness metadata, undelivered queue removals, or agent activity.
 */
const historyClaude: MessageFormat<ClaudeMessagesState> = {
  ...claudeMessages,
  skip(line: LineBytes, state: ClaudeMessagesState, window) {
    if (state.via !== undefined) {
      const head = line.bytes.subarray(0, HEAD_SCAN_BYTES);
      const top = scanTopLevel(head, true);
      if (top.typeStart !== -1) {
        const isUser = tokenEquals(head, top.typeStart, top.typeEnd, "user");
        const isAssistant = !isUser && tokenEquals(head, top.typeStart, top.typeEnd, "assistant");
        if (!isUser && !isAssistant && !tokenEquals(head, top.typeStart, top.typeEnd, "attachment"))
          return true;
        if (top.messageAt !== -1) {
          if (isAssistant) {
            const msg = scanClaudeMessage(head, top.messageAt);
            if (
              msg.contentArray &&
              !line.includes('"text"') &&
              !line.includes('"Agent"') &&
              !line.includes('"Task"') &&
              !line.includes("\\u")
            ) {
              return true;
            }
          } else if (
            isUser &&
            !line.includes('"isMeta"') &&
            !line.includes('"agentId"') &&
            !line.includes("\\u")
          ) {
            const msg = scanClaudeMessage(head, top.messageAt);
            if (msg.firstToolResult) return true;
          }
        }
      }
    }
    return claudeMessages.skip!(line, state, window);
  },
};

const CODEX_HEAD_BYTES = 512;

interface CodexTopScan {
  typeStart: number;
  typeEnd: number;
  payloadAt: number;
  hasOrdinal: boolean;
}

/** Walks top-level scalar fields of a Codex rollout line up to `payload: {`. */
const scanCodexTop = (bytes: Uint8Array): CodexTopScan => {
  const out: CodexTopScan = { typeStart: -1, typeEnd: -1, payloadAt: -1, hasOrdinal: false };
  let at = skipSpace(bytes, 0);
  if (bytes[at] !== OPEN) return out;
  for (;;) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainStringEnd(bytes, at);
    if (keyEnd === -1) return out;
    const keyAt = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return out;
    at = skipSpace(bytes, at + 1);
    const first = bytes[at];
    if (first === OPEN || first === BRACKET) {
      if (first === OPEN && tokenEquals(bytes, keyAt, keyEnd, "payload")) out.payloadAt = at;
      return out;
    }
    if (at >= bytes.length) return out;
    if (first === QUOTE) {
      const close = plainStringEnd(bytes, at);
      if (tokenEquals(bytes, keyAt, keyEnd, "type")) {
        if (close === -1) return out;
        out.typeStart = at;
        out.typeEnd = close;
        at = close + 1;
      } else {
        const end = close === -1 ? jsonStringEnd(bytes, at) : close;
        if (end === -1) return out;
        at = end + 1;
      }
    } else {
      const start = at;
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return out;
      if (tokenEquals(bytes, keyAt, keyEnd, "ordinal")) {
        const b = bytes[start];
        if (b !== undefined && ((b >= 0x30 && b <= 0x39) || b === 0x2d)) out.hasOrdinal = true;
      }
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return out;
  }
};

/**
 * Checks whether a Codex `response_item` payload cannot emit any user prompt or assistant reply
 * (and cannot advance `state.bare` for later messages). Fail-closed on escapes or cut-off heads.
 */
const skipCodexResponsePayload = (
  bytes: Uint8Array,
  openAt: number,
  hasOrdinal: boolean,
  canSkipAgentItems: boolean,
): boolean => {
  let at = openAt;
  let kind: "function_call" | "agent_message" | "message" | undefined;
  let hasId = hasOrdinal;
  let nonSpawnName = false;
  let nonMessageRole = false;
  for (;;) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainStringEnd(bytes, at);
    if (keyEnd === -1) return false;
    const keyAt = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return false;
    at = skipSpace(bytes, at + 1);
    const first = bytes[at];
    if (first === OPEN || first === BRACKET || at >= bytes.length) return false;
    if (first === QUOTE) {
      const close = plainStringEnd(bytes, at);
      if (tokenEquals(bytes, keyAt, keyEnd, "type")) {
        if (close === -1) return false;
        if (
          tokenEquals(bytes, at, close, "function_call_output") ||
          tokenEquals(bytes, at, close, "custom_tool_call") ||
          tokenEquals(bytes, at, close, "custom_tool_call_output") ||
          tokenEquals(bytes, at, close, "reasoning")
        ) {
          return true;
        }
        if (tokenEquals(bytes, at, close, "function_call")) {
          if (nonSpawnName || (canSkipAgentItems && hasId)) return true;
          kind = "function_call";
        } else if (tokenEquals(bytes, at, close, "agent_message")) {
          if (canSkipAgentItems && hasId) return true;
          kind = "agent_message";
        } else if (tokenEquals(bytes, at, close, "message")) {
          if (nonMessageRole) return true;
          kind = "message";
        } else {
          return false;
        }
        at = close + 1;
      } else if (tokenEquals(bytes, keyAt, keyEnd, "name")) {
        if (close !== -1) {
          if (!tokenEquals(bytes, at, close, "spawn_agent")) {
            if (kind === "function_call") return true;
            nonSpawnName = true;
          }
          at = close + 1;
        } else {
          const end = jsonStringEnd(bytes, at);
          if (end === -1) return false;
          at = end + 1;
        }
      } else if (tokenEquals(bytes, keyAt, keyEnd, "role")) {
        if (close !== -1) {
          if (
            !tokenEquals(bytes, at, close, "user") &&
            !tokenEquals(bytes, at, close, "assistant")
          ) {
            if (kind === "message") return true;
            nonMessageRole = true;
          }
          at = close + 1;
        } else {
          const end = jsonStringEnd(bytes, at);
          if (end === -1) return false;
          at = end + 1;
        }
      } else if (
        tokenEquals(bytes, keyAt, keyEnd, "id") ||
        tokenEquals(bytes, keyAt, keyEnd, "call_id")
      ) {
        const end = close === -1 ? jsonStringEnd(bytes, at) : close;
        if (end === -1) return false;
        if (end > at + 1) {
          hasId = true;
          if (canSkipAgentItems && (kind === "function_call" || kind === "agent_message")) {
            return true;
          }
        }
        at = end + 1;
      } else {
        const end = close === -1 ? jsonStringEnd(bytes, at) : close;
        if (end === -1) return false;
        at = end + 1;
      }
    } else {
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return false;
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return false;
  }
};

const historyCodex: MessageFormat<CodexMessagesState> = {
  ...codexMessages,
  skip(line: LineBytes, state: CodexMessagesState, window) {
    const head = line.bytes.subarray(0, CODEX_HEAD_BYTES);
    const top = scanCodexTop(head);
    if (top.typeStart !== -1) {
      if (
        tokenEquals(head, top.typeStart, top.typeEnd, "turn_context") ||
        tokenEquals(head, top.typeStart, top.typeEnd, "compacted")
      ) {
        return true;
      }
      if (state.started) {
        if (tokenEquals(head, top.typeStart, top.typeEnd, "session_meta")) return true;
        if (!state.copying && tokenEquals(head, top.typeStart, top.typeEnd, "event_msg")) {
          return true;
        }
      }
      if (
        top.payloadAt !== -1 &&
        tokenEquals(head, top.typeStart, top.typeEnd, "response_item") &&
        skipCodexResponsePayload(
          head,
          top.payloadAt,
          top.hasOrdinal,
          state.started && !state.copying,
        )
      ) {
        return true;
      }
    }
    return codexMessages.skip!(line, state, window);
  },
};

const historyPi: MessageFormat<PiMessagesState> = {
  ...piMessages,
  skip(line: LineBytes, state: PiMessagesState, window) {
    if (state.started) {
      const head = line.bytes.subarray(0, 256);
      const top = scanTopLevel(head, false);
      if (
        top.typeStart !== -1 &&
        (tokenEquals(head, top.typeStart, top.typeEnd, "compaction") ||
          tokenEquals(head, top.typeStart, top.typeEnd, "branch_summary") ||
          tokenEquals(head, top.typeStart, top.typeEnd, "custom_message"))
      ) {
        return true;
      }
    }
    return piMessages.skip!(line, state, window);
  },
};

const FORMATS: readonly MessageFormat[] = [historyClaude, historyCodex, historyPi];

const forHistory = (formats: readonly MessageFormat[] | undefined): readonly MessageFormat[] => {
  if (formats === undefined) return FORMATS;
  return formats.map((format) =>
    format === claudeMessages
      ? historyClaude
      : format === codexMessages
        ? historyCodex
        : format === piMessages
          ? historyPi
          : format,
  );
};

interface PendingRow {
  readonly atMs: number;
  readonly harness: string;
  readonly project: string;
  readonly thread: string;
  readonly title?: string;
  readonly kind: HistoryRow["kind"];
  readonly text: string;
  readonly id: string;
}

/**
 * Your prompts, typed commands and queued messages in `[since, until)`, and each session's last
 * reply, oldest first. Subagents' conversations, other agents' messages, notifications and lines
 * a harness wrote itself (compactions, tool output) are left out.
 */
export const readHistory = async (options: HistoryOptions): Promise<HistoryRow[]> => {
  const hosted = await hostThreads(options.place);
  const rows: PendingRow[] = [];
  const replies = new Map<string, PendingRow>();
  const seen = new Set<string>();
  const add = (row: PendingRow) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    rows.push(row);
  };
  for await (const session of readMessages({
    place: options.place,
    formats: forHistory(options.formats),
    since: options.since,
    ...(options.until === undefined ? {} : { until: options.until }),
    filter: (source) =>
      source?.child !== true &&
      (source?.thread === undefined || hosted.get(source.thread)?.relation !== "subagent"),
  })) {
    const metadata = hosted.get(session.thread);
    if (session.child || metadata?.relation === "subagent") continue;
    const title = metadata?.title;
    const { harness, project, thread } = session;
    for (let i = 0; i < session.messages.length; i += 1) {
      const message = session.messages[i]!;
      if (message.by !== "user" || message.undelivered) continue;
      add({
        atMs: message.at,
        harness,
        project,
        thread,
        ...(title ? { title } : {}),
        kind: message.kind,
        text: message.text,
        id: message.id,
      });
    }
    const reply = session.lastReply;
    if (reply) {
      const row: PendingRow = {
        atMs: reply.at,
        harness,
        project,
        thread,
        ...(title ? { title } : {}),
        kind: "reply",
        text: reply.text,
        id: reply.id,
      };
      if (thread === "unknown") {
        add(row);
      } else {
        const key = `${harness.length}:${harness}\u0000${thread}`;
        const previous = replies.get(key);
        if (!previous || previous.atMs < reply.at) replies.set(key, row);
      }
    }
  }
  for (const reply of replies.values()) add(reply);
  rows.sort((a, b) => a.atMs - b.atMs);
  return rows.map((row) => ({
    at: new Date(row.atMs).toISOString(),
    harness: row.harness,
    project: row.project,
    thread: row.thread,
    ...(row.title ? { title: row.title } : {}),
    kind: row.kind,
    text: row.text,
    id: row.id,
  }));
};
