// How Claude Code's JSONL transcript lines become messages, text included, for the walk in
// `@loadsheet/kit/messages` that hands them to the local program that called it. It classifies a
// user line with the usage reader's own `notPrompt` and `writtenBy`, so both agree on who wrote it.
// Nothing here makes a Fact, and nothing the scan, the CLI or the web imports reaches this file.
import { threadHash, viaHost, writtenBy, isRecord, type LineBytes } from "@loadsheet/kit";
import type { MessageContext, MessageLine, MessageWindow, TurnMark } from "@loadsheet/kit/messages";
import { claudeRoots, NAME } from "./claude-code-names.ts";
import { notPrompt, stopsTurn, userText } from "./claude-code-transcripts.ts";
import { textOf } from "./claude-code-transcripts/messages.ts";
import { projectRecord } from "./json-bytes.ts";
import { jsonRecord, recordOf } from "./json.ts";
import {
  BRACKET,
  COLON,
  COMMA,
  holdsAt,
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
  isAuthored,
  messageLine,
  parseUtcIsoBytes,
  scanTopLevelTimestamp,
  tailMember,
  type Authored,
  type RecordMessageFormat,
  type Written,
} from "./written-messages.ts";
import { projectOfCwd } from "./path.ts";

/**
 * What one transcript remembers between lines: the session's entrypoint and folder, as the usage
 * reader takes them from the file's first dated line, and the `Agent` and `Task` calls no result
 * has answered yet, by their hashed ids. No text of a message: of a command it keeps a hash
 * (`threadHash`) alone, for one line, and of a prompt nothing.
 *
 * @experimental
 */
export interface ClaudeMessagesState {
  via?: string;
  folder?: string;
  calls?: Set<string>;
  /** A hash of the command the line just before was, when that line was its plain wrapper. */
  command?: { hash: string; lineIndex: number };
}

type Json = Record<string, unknown>;

// Keep the last raw ids out of the state a caller can clone or serialize.
const lastSession = new WeakMap<
  ClaudeMessagesState,
  { id?: string; thread?: string; own?: string; agent?: string }
>();

const sessionThread = (state: ClaudeMessagesState, id: string): string => {
  const last = lastSession.get(state);
  if (last?.id === id && last.thread !== undefined) return last.thread;
  const thread = threadHash(id);
  if (last) {
    last.id = id;
    last.thread = thread;
  } else {
    lastSession.set(state, { id, thread });
  }
  return thread;
};

const sessionAgent = (state: ClaudeMessagesState, own: string): string => {
  const last = lastSession.get(state);
  if (last?.own === own && last.agent !== undefined) return last.agent;
  const agent = threadHash(own);
  if (last) {
    last.own = own;
    last.agent = agent;
  } else {
    lastSession.set(state, { own, agent });
  }
  return agent;
};

/** Claude Code's placeholder model for messages that never reached the API. */
const SYNTHETIC_MODEL = "<synthetic>";
/** The line types the usage reader dates a session by. */
const READ = ["user", "assistant", "attachment", "system"];
/**
 * The record Claude Code writes when a message enters or leaves its queue. What each operation
 * says of the message, in Claude Code 2.1.332's source and the transcripts it writes:
 *
 * - `enqueue`: its text (`content`) and nothing that names it;
 * - `dequeue`: nothing at all, neither text nor name. It is written when the message leaves the
 *   queue to start a turn, and its user line follows, and also when the user takes the queue back
 *   to edit it;
 * - `remove`: its text, why it left (`reason`), and its name in the queue: `commandUuid`, and
 *   `deliveryId` once it has one. The `queued_command` attachment that delivers a message carries
 *   the same two as `source_uuid` and `delivery_id`.
 *
 * So an `enqueue` cannot be joined to the line that delivers it but by guessing from its text or
 * its place, and it is not read. A `remove` and an attachment are joined by `commandUuid`.
 */
const QUEUE = "queue-operation";
/**
 * The reasons a `remove` gives for a message that was delivered: the ones Claude Code's queue is
 * consumed with, except a background handoff, which can fail before delivery is recorded.
 */
const DELIVERED = [
  "absorbed_mid_turn",
  "delivered_to_agent",
  "delivered_as_tool_result",
  "stored_at_idle",
  "written_at_exit",
];
/**
 * The status of an `Agent` or `Task` tool result whose subagent ran to its end. Claude Code 2.1
 * writes it on every such result; the others say the subagent started and tell the agent how to
 * reach it (`async_launched`, `teammate_spawned`, `remote_launched`).
 */
const FINISHED = "completed";

/** The `stop_reason` of a reply the model ended its turn with, calling no tool. */
const END_TURN = "end_turn";

/**
 * What a message says of the turn, when the line also says who wrote it: the agent is at work
 * once a prompt, a notification, a queued message or a subagent's result reaches it. A command
 * the user typed starts no turn by itself: a built-in one or a shell line has no answer, and a
 * skill's is followed by the agent's own lines. A line Claude Code wrote says nothing.
 */
const starts = (written: Written): TurnMark["state"] | undefined =>
  Array.isArray(written) && !(written[0].by === "user" && written[0].kind === "command")
    ? "open"
    : undefined;

/**
 * What an assistant line says of the turn: `error` for the line Claude Code writes when a request
 * failed for good, `done` for a reply the model ended its turn with, and `open` for any other of
 * the model's lines, a tool call among them, and one whose `stop_reason` is another or missing. A
 * line Claude Code wrote in the model's place says nothing.
 */
const ends = (record: Json, message: Json): TurnMark["state"] | undefined => {
  if (record.isApiErrorMessage === true) return "error";
  if (message.model === SYNTHETIC_MODEL) return undefined;
  return message.stop_reason === END_TURN ? "done" : "open";
};

const COMMAND_NAME = /<command-name>([^<]*)<\/command-name>/u;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/u;
const SHELL_INPUT = /^<bash-input>([\s\S]*?)<\/bash-input>/u;

const commandName = (text: string): string | undefined => {
  const raw = COMMAND_NAME.exec(text)?.[1];
  if (raw === undefined) return undefined;
  const trimmed = raw.trimStart();
  return (trimmed.startsWith("/") ? trimmed.slice(1) : trimmed).trimEnd();
};

/**
 * What the user typed, for a line Claude Code wrapped in tags: `/name args` for a slash command,
 * `!cmd` for a shell line; undefined for any other wrapper, such as a command's output.
 */
const typed = (text: string, slashOnly = false): string | undefined => {
  const start = text.trimStart();
  if (start.startsWith("<command-name>") || start.startsWith("<command-message>")) {
    const name = commandName(start);
    if (!name) return undefined;
    const args = COMMAND_ARGS.exec(start)?.[1]?.trim();
    return args ? `/${name} ${args}` : `/${name}`;
  }
  if (slashOnly) return undefined;
  const shell = SHELL_INPUT.exec(start)?.[1]?.trim();
  return shell ? `!${shell}` : undefined;
};

/**
 * The result of a subagent, when the line's tool result names one, says it finished, and one of
 * its blocks answers an `Agent` or `Task` call this transcript made. Only that block is read: the
 * line's other tool results are other tools'. A line that answers no such call is not a result,
 * and neither is one with any other status or none: a launch's block holds an internal id and
 * instructions for the agent.
 */
const agentResult = (
  record: Json,
  state: ClaudeMessagesState,
  tail: MessageContext["tail"],
): Authored | undefined => {
  const result = isRecord(record.toolUseResult) ? record.toolUseResult : undefined;
  if (typeof result?.agentId !== "string" || !result.agentId) return undefined;
  const content = isRecord(record.message) ? record.message.content : undefined;
  for (const block of Array.isArray(content) ? content : []) {
    if (!isRecord(block) || block.type !== "tool_result") continue;
    if (typeof block.tool_use_id !== "string") continue;
    const call = threadHash(block.tool_use_id);
    const { calls } = state;
    if (!calls?.delete(call)) {
      if (tail && result.status === FINISHED) tail.retry = true;
      continue;
    }
    if (calls.size === 0) delete state.calls;
    if (result.status !== FINISHED) return undefined;
    return [
      { by: "agent", kind: "result", call, agent: threadHash(result.agentId) },
      textOf(block.content),
    ];
  }
  return undefined;
};

/**
 * Who wrote a user line. In order: the result of a subagent (`agentResult`); a notification in
 * the main conversation, as the usage reader counts a wake; a slash command or a shell line the
 * user typed; the reason `notPrompt` gives; an agent's brief, for a subagent's line, since a
 * subagent's file holds no prompt of the user's; else whoever `writtenBy` says. A line no rule
 * recognises is the user's.
 *
 * A slash command is the user's on a line Claude Code marked meta too, when the line itself is
 * the command's wrapper: some commands are written so, with no plain line. A skill's body is
 * meta and no wrapper, and stays the harness's. A meta line is dropped as a copy only when the
 * line directly before it in the file (`last`) is the same command's plain wrapper, which was
 * handed out there. Any other line between them, or a meta line before it, and it is a command of
 * its own: the same command typed twice is two.
 */
const author = (
  record: Json,
  state: ClaudeMessagesState,
  last: string | undefined,
  child: boolean,
  driven: boolean,
  lineIndex: number,
  tail: MessageContext["tail"],
): Written => {
  const result = agentResult(record, state, tail);
  if (result !== undefined) return result;
  const message = isRecord(record.message) ? record.message : undefined;
  const mayWake = !child && record.toolUseResult === undefined;
  let first: string | undefined;
  let wrote: ReturnType<typeof writtenBy> | undefined;
  if (mayWake) {
    first = userText(record.message);
    wrote = first === undefined ? undefined : writtenBy(first, { driven });
    if (wrote?.by === "wake") return [wrote, textOf(message?.content)];
  }
  const reason = notPrompt(record);
  if (reason !== undefined) {
    if (child || (reason !== "wrapper" && reason !== "meta")) return { by: "harness", reason };
    if (!mayWake) first = userText(record.message);
    const command = typed(first ?? "", reason === "meta");
    if (command === undefined) return { by: "harness", reason };
    if (reason === "wrapper") state.command = { hash: threadHash(command), lineIndex };
    return reason === "meta" && threadHash(command) === last
      ? { by: "harness", reason }
      : [{ by: "user", kind: "command" }, command];
  }
  const text = textOf(message?.content);
  // A subagent's prompt came from the agent that started it, however it reads.
  if (child) return [{ by: "agent", kind: "brief" }, text];
  if (!mayWake) {
    first = userText(record.message);
    wrote = first === undefined ? undefined : writtenBy(first, { driven });
  }
  return [
    wrote?.by === "agent" ? { by: "agent", kind: "prompt" } : { by: "user", kind: "prompt" },
    text,
  ];
};

/**
 * Who wrote a message Claude Code held in its queue, read from the `queued_command` attachment
 * that delivers it (`prompt`, with what the attachment says of it) or from the `remove` record of
 * one that was dropped (`prompt` alone). It is told as a user line is: a notification in the main
 * conversation is a wake, text Claude Code wrapped or a peer sent is the harness's, with
 * `notPrompt`'s reason, a slash command or shell line is the command the user typed, and what is
 * left is the user's, `kind: "queued"`. As on user lines, notification text takes precedence.
 * `commandMode: "task-notification"` also identifies a wake without its text tag. Otherwise an
 * attachment that names an `origin` or is marked meta is the harness's.
 */
const queued = (prompt: unknown, said: Json, child: boolean, driven: boolean): Written => {
  const text = textOf(prompt);
  const first = userText({ content: prompt });
  const wrote = first === undefined ? undefined : writtenBy(first, { driven });
  if (!child && wrote?.by === "wake") return [wrote, text];
  if (said.commandMode === "task-notification") {
    return child ? { by: "harness", reason: "origin" } : [{ by: "wake", kind: "task" }, text];
  }
  const reason = notPrompt({
    ...(said.isMeta === true ? { isMeta: true } : {}),
    ...(said.origin === undefined ? {} : { origin: said.origin }),
    message: { content: prompt },
  });
  if (reason !== undefined) {
    const command = child || reason !== "wrapper" ? undefined : typed(first ?? "");
    return command === undefined
      ? { by: "harness", reason }
      : [{ by: "user", kind: "command" }, command];
  }
  // In a subagent's file it came from another agent.
  if (child || wrote?.by === "agent") return [{ by: "agent", kind: "prompt" }, text];
  return [{ by: "user", kind: "queued" }, text];
};

/**
 * A person or agent's text from a dropped message or an unconfirmed background handoff;
 * undefined for any other queue record. A notification that was dropped woke no one.
 */
const dropped = (record: Json, driven: boolean): Authored | undefined => {
  if (record.operation !== "remove" || typeof record.content !== "string") return undefined;
  if (typeof record.reason === "string" && DELIVERED.includes(record.reason)) return undefined;
  const written = queued(record.content, {}, false, driven);
  return isAuthored(written) && written[0].by !== "wake" ? written : undefined;
};

const marked = (
  where: Omit<MessageLine, "message" | "fallback" | "reply" | "turn">,
  at: number,
  line: MessageLine,
  turn: TurnMark["state"] | undefined,
): MessageLine[] => (turn === undefined ? [line] : [line, { ...where, turn: { at, state: turn } }]);

const MESSAGE_FIELDS = {
  type: true,
  uuid: true,
  timestamp: true,
  sessionId: true,
  agentId: true,
  entrypoint: true,
  cwd: true,
  isSidechain: true,
  isCompactSummary: true,
  isApiErrorMessage: true,
  origin: true,
  isMeta: true,
  toolUseResult: { agentId: true, interrupted: true },
  message: { model: true, stop_reason: true, content: [{ type: true, name: true, text: true }] },
} as const;

/** What `parse` does with the line once it is JSON, for a caller that already parsed it. */
const parseClaudeRecord = (
  raw: unknown,
  state: ClaudeMessagesState,
  { place, source, file, lineIndex, tail }: MessageContext,
): readonly MessageLine[] => {
  // Whatever this line is, it is the line after the last one.
  const last = state.command?.lineIndex === lineIndex - 1 ? state.command.hash : undefined;
  delete state.command;
  // A line cut off mid-write holds no message.
  const record = recordOf(raw);
  if (!record || typeof record.type !== "string") return [];
  const queue = record.type === QUEUE;
  if (!queue && !READ.includes(record.type)) return [];
  const stamp = typeof record.timestamp === "string" ? record.timestamp : "";
  const at = Date.parse(stamp);
  // A line with no time is in no window, and the session starts at its first dated line.
  if (Number.isNaN(at)) return [];
  // A queue record says neither how the session started nor where.
  if (queue && state.via === undefined) return [];
  if (state.via === undefined) {
    state.via =
      typeof record.entrypoint === "string" && NAME.test(record.entrypoint)
        ? record.entrypoint
        : "unknown";
    state.folder = projectOfCwd(record.cwd, place);
  }
  if (record.type === "system") return [];
  const session = typeof record.sessionId === "string" ? record.sessionId : "";
  const own = typeof record.agentId === "string" ? record.agentId : "";
  // A subagent's file is a child's, even on a line that does not say so.
  const child = record.isSidechain === true || source?.child === true;
  const thread = session ? sessionThread(state, session) : source?.thread;
  const agent = child ? (own ? sessionAgent(state, own) : source?.agent) : undefined;
  const where = {
    via: state.via,
    project: state.folder ?? "unknown",
    child,
    ...(thread === undefined ? {} : { thread }),
    ...(agent === undefined ? {} : { agent }),
  };
  const driven = viaHost(state.via);
  const attachment =
    record.type === "attachment" && isRecord(record.attachment) ? record.attachment : undefined;
  if (record.type === "attachment" && attachment?.type !== "queued_command") return [];
  const written =
    attachment !== undefined
      ? queued(attachment.prompt, attachment, child, driven)
      : queue && !child
        ? dropped(record, driven)
        : undefined;
  if (queue && written === undefined) return [];
  // The producer's own name for the line, or for the queued message it holds.
  const name = queue ? record.commandUuid : attachment?.source_uuid;
  let key = typeof record.uuid === "string" ? record.uuid : "";
  if (!key && (typeof name !== "string" || !name)) {
    if (tail?.inWindow(at)) tail.retry = true;
    // The file, and the resolved thread and agent, so two files of one thread differ.
    key = `${file ?? ""}|${thread ?? ""}|${agent ?? ""}|${stamp}|${record.type}|${lineIndex}`;
  }
  if (written !== undefined) {
    const id =
      typeof name === "string" && name
        ? threadHash(Array.isArray(written) ? name : `queued-metadata|${name}`)
        : threadHash(key);
    const line = messageLine(where, id, at, written, queue ? true : undefined);
    // A message that left the queue undelivered reached no agent.
    if (queue) return [{ ...line, fallback: true }];
    return marked(where, at, line, starts(written));
  }
  const message = isRecord(record.message) ? record.message : undefined;
  if (record.type === "user") {
    const check = tail?.inWindow(at) ? tail : undefined;
    if (check && lineIndex === 0 && record.isMeta === true) check.retry = true;
    const authored = author(record, state, last, child, driven, lineIndex, check);
    return marked(
      where,
      at,
      messageLine(
        where,
        threadHash(Array.isArray(authored) ? key : `user-metadata|${key}`),
        at,
        authored,
      ),
      stopsTurn(record) ? "interrupted" : starts(authored),
    );
  }
  if (message === undefined) return [];
  const lines: MessageLine[] = [];
  const text = textOf(message.content);
  if (text && message.model !== SYNTHETIC_MODEL && record.isApiErrorMessage !== true) {
    lines.push({ ...where, reply: { id: threadHash(key), at, text } });
  }
  const turn = ends(record, message);
  const blocks = Array.isArray(message.content) ? message.content : [];
  for (const [index, block] of blocks.entries()) {
    if (!isRecord(block) || block.type !== "tool_use") continue;
    if (block.name !== "Agent" && block.name !== "Task") continue;
    const call = typeof block.id === "string" && block.id ? threadHash(block.id) : undefined;
    if (call !== undefined) (state.calls ??= new Set()).add(call);
    const prompt = isRecord(block.input) ? block.input.prompt : undefined;
    if (typeof prompt !== "string") continue;
    lines.push(
      messageLine(where, threadHash(`${key}#${index}`), at, [
        { by: "agent", kind: "brief", ...(call === undefined ? {} : { call }) },
        prompt,
      ]),
    );
  }
  if (turn !== undefined) lines.push({ ...where, turn: { at, state: turn } });
  return lines;
};

const CLAUDE_TYPES = [...READ, QUEUE] as const;
const QUEUED_ATTACHMENT = ["queued_command"] as const;
const QUEUE_REMOVE = ["remove"] as const;
const decoder = new TextDecoder();
const HEAD_BYTES = 512;
const TAIL_BYTES = 1024;
const TYPE_KEY = '"type"';
const TIMESTAMP_KEY = '"timestamp"';

interface ClaudeHead {
  type?: string;
  side?: boolean;
  attachment?: string;
  operation?: string;
  delivered?: boolean;
  at?: number;
  resumeAt?: number;
}

/** Reads the first plain string `"type"` member of an `attachment` object. */
const readAttachmentType = (bytes: Uint8Array, open: number): string | undefined => {
  let at = open;
  for (let member = 0; member < 4; member += 1) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainEnd(bytes, at);
    if (keyEnd === -1) return undefined;
    const key = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return undefined;
    at = skipSpace(bytes, at + 1);
    const first = bytes[at];
    if (first === QUOTE) {
      const close = plainEnd(bytes, at);
      if (isToken(bytes, key, keyEnd, "type")) {
        return close === -1 ? undefined : tokenIn(bytes, at, close, QUEUED_ATTACHMENT);
      }
      const end = close === -1 ? stringEnd(bytes, at) : close;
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
  return undefined;
};

/** Reads top-level scalar members up to the first `{` or `[`, plus `attachment.type`. */
const readClaudeHead = (bytes: Uint8Array): ClaudeHead => {
  const head: ClaudeHead = {};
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
    if (first === OPEN || first === BRACKET) {
      head.resumeAt = at;
      if (first === OPEN && isToken(bytes, key, keyEnd, "attachment")) {
        const attachment = readAttachmentType(bytes, at);
        if (attachment !== undefined) head.attachment = attachment;
      }
      return head;
    }
    if (at >= bytes.length) return head;
    if (first === QUOTE) {
      const close = plainEnd(bytes, at);
      if (isToken(bytes, key, keyEnd, "type")) {
        if (close === -1) return head;
        head.type = tokenIn(bytes, at, close, CLAUDE_TYPES);
        at = close + 1;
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
      } else if (isToken(bytes, key, keyEnd, "operation")) {
        if (close !== -1) {
          head.operation = tokenIn(bytes, at, close, QUEUE_REMOVE);
          at = close + 1;
        } else {
          const end = stringEnd(bytes, at);
          if (end === -1) return head;
          at = end + 1;
        }
      } else if (isToken(bytes, key, keyEnd, "reason")) {
        if (close !== -1) {
          head.delivered = tokenIn(bytes, at, close, DELIVERED) !== OTHER;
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
      if (isToken(bytes, key, keyEnd, "isSidechain")) {
        head.side = at - start === 4 && holdsAt(bytes, start, "true");
      }
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return head;
  }
};

const claudeTimestamp = (bytes: Uint8Array, head: ClaudeHead) => {
  const tail = bytes.subarray(Math.max(0, bytes.length - TAIL_BYTES));
  const found = tailMember(tail, TIMESTAMP_KEY);
  if (found) return parseUtcIsoBytes(tail, found[0], found[1]);
  if (head.resumeAt !== undefined) return scanTopLevelTimestamp(bytes, head.resumeAt);
};

/**
 * True only when `parse` would return no records inside `[window.since, window.until)` and leave
 * all state needed by later in-window lines unchanged. Assumes, as Claude Code's writer
 * (`JSON.stringify`) guarantees, no duplicate keys and no escaped printable ASCII.
 */
const skipClaudeLine = (
  line: LineBytes,
  state: ClaudeMessagesState,
  window: MessageWindow,
): boolean => {
  const { bytes } = line;
  const head = readClaudeHead(bytes.subarray(0, HEAD_BYTES));
  let type = head.type;
  let at = head.at;
  if (type === undefined) {
    const tail = bytes.subarray(Math.max(0, bytes.length - TAIL_BYTES));
    const found = tailMember(tail, TYPE_KEY);
    if (found !== undefined) type = tokenIn(tail, found[0] - 1, found[1], CLAUDE_TYPES);
  }
  if (type === OTHER) return true;
  if (type === QUEUE) {
    if (state.via === undefined) return true;
    if (window.source?.child === true || head.side === true) return true;
    if (head.operation === OTHER || (head.operation === undefined && !line.includes('"remove"'))) {
      return true;
    }
    if (head.delivered === true) return true;
    if (at === undefined) {
      const tail = bytes.subarray(Math.max(0, bytes.length - TAIL_BYTES));
      const found = tailMember(tail, TIMESTAMP_KEY);
      if (found !== undefined) at = parseUtcIsoBytes(tail, found[0], found[1]);
    }
    return at !== undefined && (at < window.since || at >= window.until);
  }
  // Until the first dated line sets `via` and `folder`, any READ type (or unknown) must parse.
  if (state.via === undefined) return false;
  if (type === "system") return true;
  if (type === undefined) return false;
  if (type === "attachment") {
    if (head.attachment === OTHER) return true;
    if (head.attachment === undefined && !line.includes('"queued_command"')) return true;
  }
  at ??= claudeTimestamp(bytes, head);
  if (at === undefined || (at >= window.since && at < window.until)) return false;
  if (type === "attachment") return true;
  if (type === "assistant") {
    return !(
      line.includes('_use"') &&
      line.includes('"tool_use"') &&
      (line.includes('"Agent"') || line.includes('"Task"'))
    );
  }
  // `user` line outside the window: only keep if it may retire an open subagent call or set
  // `state.command` for an immediately following meta slash-command copy.
  if (state.calls !== undefined && line.includes('"agentId"')) return false;
  if (window.source?.child === true || head.side === true) return true;
  return !line.includes("<command-");
};

/**
 * Claude Code's messages. Each user line is one message: a prompt the user wrote (an image alone
 * has no text), a slash command (`/name args`) or shell line (`!cmd`) they typed, an agent's, a
 * notification, or a line Claude Code wrote, with `notPrompt`'s reason and no text.
 *
 * **A message typed while the agent works comes out when it is delivered, not when it is typed.**
 * Claude Code writes an `enqueue` record with the text as the user sends it, then delivers the
 * message: at once as a user line when the agent is idle, or, when it is working, minutes later,
 * as a user line or as a `queued_command` attachment. The `enqueue` names nothing that its
 * delivery carries (see `QUEUE`), so it is not read, and every delivery in the window is handed
 * out: the user line as `kind: "prompt"`, the attachment as `kind: "queued"`. The attachment
 * carries the time the message was queued, which can be minutes before the line reached the disk:
 * a caller's windows must overlap by that much, as `readMessages` says. The attachment is told as
 * a user line is: a notification is a wake, by its `commandMode` or its text, and text Claude Code
 * wrapped is the harness's.
 *
 * A message dropped from the queue undelivered comes out too, as `kind: "queued"`, from the
 * `remove` record that holds its text, at the time it was dropped. Its `id` hashes its name in
 * the queue (`commandUuid`). A text-bearing attachment hashes the same name (`source_uuid`),
 * and a background worker can reuse it as its user line's `uuid`. A removal is an undelivered
 * fallback: it does not confirm delivery. Within a file, the walk prefers a
 * matching delivery in the window. Across files, callers can deduplicate by `id`. A textless
 * attachment has a separate ID so it cannot hide the fallback or the replay.
 *
 * What is not returned: a message still in the queue when the session ended, and one the user
 * took back from the queue to edit, since only the `enqueue` holds either. A `remove` written
 * before the file's first dated line is not read: nothing yet says how the session started.
 *
 * Only a line's own text is read: never a tool's input or output, but for a subagent's brief and
 * result. Those are read where the transcript holds them: in the subagent's own file its prompt is
 * `by: "agent"` with `kind: "brief"` and its last reply is the session's `lastReply`; in its
 * parent's, the `Agent` or `Task` call's prompt is a `brief` and the one tool result block that
 * answers that call is a `result`, each with the call's hashed id. A result is the tool result
 * of a subagent that finished (`status: "completed"`): the notice that one started, in the
 * background or as a teammate, is not its result, and comes out as a tool result with no text. An
 * assistant line's text is a reply, of which the walk keeps the last.
 *
 * A turn is told by the usage reader's rules, with one fact more, since usage runs a turn to its
 * last line and has no use for whether the agent finished it. A line that reaches the agent (a
 * prompt, a notification, a delivered queued message, a subagent's result) and any line the model
 * wrote are marks that the agent is at work. Three lines are marks of an end: a reply whose
 * `stop_reason` is `end_turn` is `done`; the line where the user stopped a turn (`stopsTurn` in
 * `claude-code-transcripts.ts`) is `interrupted`; the assistant line Claude Code writes for a
 * request that failed for good (`isApiErrorMessage`) is `error`. A Claude Code that writes no
 * `stop_reason` gives no `done`, so its sessions have no `turnEnd` but after a stop or an error.
 * A turn the agent ended while a background task or subagent still runs reads `done` until that
 * task's notification arrives: the transcript holds no line for the wait.
 *
 * An `id` hashes the line's `uuid`, with the block's index for a brief, since one assistant line
 * can start several subagents, or the queue's name for a queued message. Textless attachments
 * and user rows use distinct keys from the prompt they replay. A line that has neither producer
 * id hashes its file (`MessageContext.file`), session, time, type and physical line index, so
 * two written in one millisecond differ and skipping an earlier line does not change the id.
 *
 * @experimental
 */
export const claudeMessages: RecordMessageFormat<ClaudeMessagesState> = {
  harness: "claude-code",
  roots: claudeRoots,
  fromPath(path) {
    const at = path.replaceAll("\\", "/");
    const sub = /(?:^|\/)([^/]+)\/subagents\/(?:.*\/)?agent-([^/]+?)\.jsonl(?:\.zst)?$/u.exec(at);
    if (sub) return { child: true, thread: threadHash(sub[1]!), agent: threadHash(sub[2]!) };
    const main = /(?:^|\/)([^/]+?)\.jsonl(?:\.zst)?$/u.exec(at);
    return { child: false, ...(main ? { thread: threadHash(main[1]!) } : {}) };
  },
  // The usage reader's own gate, so both read the same lines, and the queue's records beside.
  markers: ['"entrypoint"', `"${QUEUE}"`],
  freshInitialState: true,
  initial: () => ({}),
  seek: {
    prepare(state) {
      if (state.via === undefined) return "more";
      delete state.calls;
      delete state.command;
      return "ready";
    },
    timestamp(bytes) {
      const head = readClaudeHead(bytes.subarray(0, HEAD_BYTES));
      let at = head.at ?? claudeTimestamp(bytes, head);
      let queued = head.attachment === "queued_command";
      if (at === undefined || (head.type === "attachment" && head.attachment === undefined)) {
        const record = jsonRecord(decoder.decode(bytes));
        if (typeof record?.timestamp !== "string") return;
        at = Date.parse(record.timestamp);
        if (Number.isNaN(at)) return;
        queued = recordOf(record.attachment)?.type === "queued_command";
      }
      return { at, unordered: queued };
    },
  },
  skip: skipClaudeLine,
  quick(line, state, context) {
    if (line.length < 4096) return undefined;
    const record = projectRecord(line, MESSAGE_FIELDS);
    if (!record || typeof record.uuid !== "string" || !record.uuid) return undefined;
    if (record.type === "user") {
      // Commands depend on adjacent physical lines. Agent results need the result body.
      if (
        record.isMeta === true ||
        notPrompt(record) === "wrapper" ||
        recordOf(record.toolUseResult)?.agentId
      )
        return undefined;
    } else if (record.type === "assistant") {
      const blocks = recordOf(record.message)?.content;
      if (
        Array.isArray(blocks) &&
        blocks.some(
          (block) =>
            isRecord(block) &&
            block.type === "tool_use" &&
            (block.name === "Agent" || block.name === "Task"),
        )
      )
        return undefined;
    } else return undefined;
    return parseClaudeRecord(record, state, { ...context, lineIndex: 0 });
  },
  parseRecord: parseClaudeRecord,
  parse(line, state, context) {
    return parseClaudeRecord(jsonRecord(line), state, context);
  },
};
