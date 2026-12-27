// How Pi's session entries become messages, text included, for the walk in
// `@loadsheet/kit/messages` that hands them to the local program that called it. It reads a
// session's header and a fork's copied entries with the usage reader's own functions, so both
// agree on where a session starts and which lines are its own. Nothing here makes a Fact, and
// nothing the scan, the CLI or the web imports reaches this file.
//
// Source: https://github.com/earendil-works/pi, `packages/coding-agent/docs/session-format.md`,
// and `src/core/messages.ts` (`BashExecutionMessage`, `CustomMessage`) and
// `src/core/agent-session.ts` (`_expandSkillCommand`, `parseSkillBlock`).
import { threadHash, viaHost, writtenBy, isRecord, type LineBytes } from "@loadsheet/kit";
import type { MessageContext, MessageLine, MessageWindow } from "@loadsheet/kit/messages";
import { projectRecord } from "./json-bytes.ts";
import { jsonRecord, recordOf } from "./json.ts";
import { PI_VIA, piCopied, piRoots, piSession, piSessionId } from "./pi-transcripts.ts";
import { instantOf } from "./store-facts.ts";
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
} from "./transcript-usage.ts";
import {
  messageLine,
  parsePlainIntBytes,
  parseUtcIsoBytes,
  type RecordMessageFormat,
  type Written,
} from "./written-messages.ts";

/**
 * What one session file remembers between lines: what its header said of the session, as the
 * usage reader takes it. No text of a message.
 *
 * @experimental
 */
export interface PiMessagesState {
  /** The header was read; a later one is not the file's. */
  started: boolean;
  project?: string;
  /** The session's id as `threadHash` gives it. */
  thread?: string;
  /** When the header was written, in epoch milliseconds: older entries are a fork's copies. */
  since?: number;
}

/**
 * How Pi writes `/skill:<name> <args>` into the session: the skill's file in a `<skill>` block,
 * then what the user typed after the name (`_expandSkillCommand`, read back by `parseSkillBlock`).
 */
const SKILL = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/u;

/** The text of every text block in `content`, or `content` itself when it is a string. */
const texts = (content: unknown): string[] => {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
  );
};

/**
 * Who wrote a user message, by the rule usage counts with (`writtenBy`): a notification, an
 * agent's or a tool's message in the user's place, else the user's. A session file names no
 * entrypoint (`PI_VIA`), so nothing says the host drove the session and `driven` is false: the host
 * wrappers and notifications are told apart in any session, and a brief only a driven
 * session can hold (`Act as the … for this task`) reads as the user's.
 *
 * Two shapes are Pi's own. A message with no text is a prompt when it holds an image, else the
 * harness's. A `/skill:` command is written as the skill's file followed by what the user typed:
 * it comes out as the command, `/skill:<name> <args>`, without the file.
 */
const userMessage = (content: unknown): Written => {
  const parts = texts(content);
  const first = parts.find((part) => part.trim());
  if (first === undefined) {
    const image =
      Array.isArray(content) && content.some((block) => isRecord(block) && block.type === "image");
    return image ? [{ by: "user", kind: "prompt" }, ""] : { by: "harness", reason: "empty" };
  }
  const skill = SKILL.exec(first);
  if (skill) {
    const args = skill[2]?.trim();
    return [{ by: "user", kind: "command" }, `/skill:${skill[1]}${args ? ` ${args}` : ""}`];
  }
  const text = parts.filter(Boolean).join("\n");
  const wrote = writtenBy(first, { driven: viaHost(PI_VIA) });
  if (wrote.by === "wake") return [wrote, text];
  return [
    wrote.by === "agent" ? { by: "agent", kind: "prompt" } : { by: "user", kind: "prompt" },
    text,
  ];
};

const MESSAGE_FIELDS = {
  type: true,
  id: true,
  timestamp: true,
  message: { role: true, content: [{ type: true, text: true }] },
} as const;

/** What `parse` does with the line once it is JSON, for a caller that already parsed it. */
const parsePiRecord = (
  raw: unknown,
  state: PiMessagesState,
  { place, source, file, lineIndex, tail }: MessageContext,
): readonly MessageLine[] => {
  const entry = recordOf(raw);
  if (!entry || typeof entry.type !== "string") return [];

  if (entry.type === "session") {
    const session = state.started ? undefined : piSession(entry, place);
    if (session === undefined) return [];
    state.started = true;
    state.project = session.project;
    state.thread = session.threadId;
    state.since = session.since;
    return [];
  }

  const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
  const role = message?.role;
  // A line with no time is in no window.
  const at = instantOf(entry.timestamp)?.ms;
  if (at === undefined) return [];

  if (tail?.inWindow(at) && (typeof entry.id !== "string" || !entry.id)) tail.retry = true;
  const thread = state.thread ?? source?.thread;
  const where = {
    via: PI_VIA,
    project: state.project ?? "unknown",
    child: false,
    ...(thread === undefined ? {} : { thread }),
  };
  const id = threadHash(
    typeof entry.id === "string" && entry.id
      ? `${thread ?? file ?? ""}|${entry.id}`
      : `${file ?? ""}|${thread ?? ""}|${String(entry.timestamp)}|${entry.type}|${lineIndex}`,
  );
  const said = (written: Written): MessageLine => messageLine(where, id, at, written);

  if (piCopied(at, state.since)) {
    return role === "user" ? [said({ by: "harness", reason: "other" })] : [];
  }
  if (entry.type === "compaction") return [said({ by: "harness", reason: "compaction" })];
  if (entry.type === "branch_summary") return [said({ by: "harness", reason: "other" })];
  if (entry.type === "custom_message") return [said({ by: "harness", reason: "meta" })];
  if (message === undefined) return [];

  if (role === "user") return [said(userMessage(message.content))];
  if (role === "custom") return [said({ by: "harness", reason: "meta" })];
  if (role === "bashExecution") {
    const command = typeof message.command === "string" ? message.command.trim() : "";
    if (!command) return [said({ by: "harness", reason: "empty" })];
    const mark = message.excludeFromContext === true ? "!!" : "!";
    return [said([{ by: "user", kind: "command" }, `${mark}${command}`])];
  }
  if (role !== "assistant") return [];
  const text = texts(message.content).filter(Boolean).join("\n");
  return text ? [{ ...where, reply: { id, at, text } }] : [];
};

const PI_TYPES = ["session", "message", "compaction", "branch_summary", "custom_message"] as const;
const PI_ROLES = ["user", "assistant", "bashExecution", "custom"] as const;
const decoder = new TextDecoder();
const PI_HEAD_BYTES = 512;

interface PiHead {
  type?: string;
  at?: number;
  hasId?: boolean;
  role?: string;
  contentArray?: boolean;
}

const readPiMessage = (bytes: Uint8Array, open: number, head: PiHead): void => {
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
    if (first === BRACKET) {
      if (isToken(bytes, key, keyEnd, "content")) head.contentArray = true;
      return;
    }
    if (first === OPEN || at >= bytes.length) return;
    if (first === QUOTE) {
      const close = plainEnd(bytes, at);
      if (isToken(bytes, key, keyEnd, "role")) {
        head.role = close === -1 ? undefined : tokenIn(bytes, at, close, PI_ROLES);
        if (head.role !== "assistant" || head.contentArray) return;
        at = close + 1;
      } else {
        const end = close === -1 ? stringEnd(bytes, at) : close;
        if (end === -1) return;
        at = end + 1;
      }
    } else {
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return;
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return;
  }
};

const readPiHead = (bytes: Uint8Array): PiHead => {
  const head: PiHead = {};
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
      if (isToken(bytes, key, keyEnd, "message")) readPiMessage(bytes, at, head);
      return head;
    }
    if (first === BRACKET || at >= bytes.length) return head;
    if (first === QUOTE) {
      const close = plainEnd(bytes, at);
      if (isToken(bytes, key, keyEnd, "type")) {
        if (close !== -1) {
          head.type = tokenIn(bytes, at, close, PI_TYPES);
          at = close + 1;
        } else {
          const end = stringEnd(bytes, at);
          if (end === -1) return head;
          at = end + 1;
        }
      } else if (isToken(bytes, key, keyEnd, "id")) {
        if (close !== -1) {
          head.hasId = close > at + 1;
          at = close + 1;
        } else {
          head.hasId = false;
          const end = stringEnd(bytes, at);
          if (end === -1) return head;
          at = end + 1;
        }
      } else if (isToken(bytes, key, keyEnd, "timestamp")) {
        if (close !== -1) {
          const parsed = parseUtcIsoBytes(bytes, at + 1, close);
          if (parsed !== undefined) head.at = parsed;
          at = close + 1;
        } else {
          const end = stringEnd(bytes, at);
          if (end === -1) return head;
          at = end + 1;
        }
      } else {
        const end = close === -1 ? stringEnd(bytes, at) : close;
        if (end === -1) return head;
        at = end + 1;
      }
    } else {
      const start = at;
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return head;
      if (isToken(bytes, key, keyEnd, "id")) {
        head.hasId = false;
      } else if (isToken(bytes, key, keyEnd, "timestamp")) {
        const parsed = parsePlainIntBytes(bytes, start, at);
        if (parsed !== undefined) head.at = parsed;
      }
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return head;
  }
};

/**
 * True only when `parse` would return no records inside `[window.since, window.until)` and leave
 * `state` unchanged. Pi mutates state only on its first valid `session` header.
 */
const skipPiLine = (line: LineBytes, state: PiMessagesState, window: MessageWindow): boolean => {
  const head = readPiHead(line.bytes.subarray(0, PI_HEAD_BYTES));
  const { type } = head;
  if (type === undefined) return false;
  if (type === OTHER) return true;
  if (type === "session") return state.started;
  if (type === "message" && head.role === OTHER) return true;
  if (head.at === undefined) return false;
  if (head.at < window.since || head.at >= window.until) return true;
  if (piCopied(head.at, state.since)) {
    return type !== "message" || (head.role !== undefined && head.role !== "user");
  }
  if (
    type === "message" &&
    head.role === "assistant" &&
    head.hasId === true &&
    head.contentArray === true &&
    !line.includes('"text"') &&
    !line.includes("\\u")
  ) {
    return true;
  }
  return false;
};

/**
 * Pi's messages, from its session files. Each `message` entry of the user's role is one message: a
 * prompt the user wrote (an image alone has no text), an agent's, a notification, or a `/skill:`
 * command (see `userMessage`). A `bashExecution` message is a shell line the user typed, `!cmd`,
 * or `!!cmd` when they kept it from the model; its output is not read. An assistant message's text
 * blocks are a reply, of which the walk keeps the last; its thinking and its tool calls are not
 * read.
 *
 * A line Pi or one of its extensions wrote comes out with a reason and no text: a `compaction`
 * entry (`compaction`), a `branch_summary` entry (`other`), an extension's `custom_message` entry
 * or `custom` message (`meta`), and a user message with neither text nor image (`empty`). System
 * messages, tool results, model and label entries, and an extension's `custom` state are no one's
 * message and are not handed out.
 *
 * Pi writes a prompt once, when it is sent, a steering or follow-up message included: there is no
 * queue record to read, and no message is `kind: "queued"`.
 *
 * `/fork` and `/clone` open a new file with the entries of the session they started from, ids and
 * timestamps unchanged, behind a new header. None of it is a new message: an entry older than its
 * file's header is a copy, as the usage reader tells it (`piCopied`), so a copied user message
 * comes out as the harness's (`other`) with no text, and a copied reply is no reply. A fork is a
 * session of its own, on its own thread and never `child`; its header's `parentSession` is a path
 * and is not read.
 *
 * Pi has no subagents, so no session is `child` and no message is a `brief` or a `result`. An
 * extension can add a tool that runs another agent, but the file ties what that agent was asked
 * and answered to nothing but an ordinary tool call and its result, which are not read.
 *
 * An `id` hashes the session's own id with the entry's `id`, so an entry a fork copied has another
 * id than the entry it was copied from. An entry with no `id`, as a version 1 session's, hashes
 * its file (`MessageContext.file`), thread, time, type and physical line index.
 *
 * @experimental
 */
export const piMessages: RecordMessageFormat<PiMessagesState> = {
  harness: "pi",
  roots: piRoots,
  fromPath(path) {
    const id = piSessionId(path);
    return { child: false, ...(id === undefined ? {} : { thread: threadHash(id) }) };
  },
  // The usage reader's own markers for the lines read here, and an extension's message beside.
  markers: [
    '"type":"message"',
    '"type":"session"',
    '"type":"compaction"',
    '"type":"branch_summary"',
    '"type":"custom_message"',
  ],
  freshInitialState: true,
  initial: () => ({ started: false }),
  seek: {
    prepare: (state) => (state.started ? "ready" : "more"),
    timestamp(bytes) {
      const head = readPiHead(bytes.subarray(0, PI_HEAD_BYTES));
      const at = head.at ?? instantOf(jsonRecord(decoder.decode(bytes))?.timestamp)?.ms;
      return at === undefined ? undefined : { at, unordered: head.type === "session" };
    },
  },
  skip: skipPiLine,
  quick(line, state, context) {
    if (line.length < 4096) return undefined;
    const entry = projectRecord(line, MESSAGE_FIELDS);
    if (!entry || typeof entry.id !== "string" || !entry.id) return undefined;
    if (entry.type === "message") {
      const role = recordOf(entry.message)?.role;
      if (role !== "assistant" && role !== "user") return undefined;
    } else if (
      entry.type !== "compaction" &&
      entry.type !== "branch_summary" &&
      entry.type !== "custom_message"
    )
      return undefined;
    return parsePiRecord(entry, state, { ...context, lineIndex: 0 });
  },
  parseRecord: parsePiRecord,
  parse(line, state, context) {
    return parsePiRecord(jsonRecord(line), state, context);
  },
};
