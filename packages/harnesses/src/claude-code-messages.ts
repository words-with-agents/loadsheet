// How Claude Code's JSONL transcript lines become messages, text included, for the walk in
// `@loadsheet/kit/messages` that hands them to the local program that called it. It classifies a
// user line with the usage reader's own `notPrompt` and `writtenBy`, so both agree on who wrote it.
// Nothing here makes a Fact, and nothing the scan, the CLI or the web imports reaches this file.
import { threadHash, viaT3, writtenBy, isRecord, type LineBytes } from "@loadsheet/kit";
import type { MessageContext, MessageLine, TurnMark } from "@loadsheet/kit/messages";
import { claudeRoots, NAME } from "./claude-code-names.ts";
import { notPrompt, stopsTurn, userText } from "./claude-code-transcripts.ts";
import {
  asciiEnd,
  CLOSE_BRACKET,
  isTrue,
  members,
  unproven,
  valueEnd,
} from "./claude-code-transcripts/results.ts";
import {
  AI_TITLE,
  CUSTOM_TITLE,
  HEAD_BYTES,
  isToken,
  OTHER,
  readHead,
  TAIL_BYTES,
  tailType,
} from "./claude-code-transcripts/skip.ts";
import { jsonRecord, recordOf } from "./json.ts";
import { skipSpace } from "./t3-scan-cache-bytes.ts";
import { BRACKET, COMMA, OPEN, QUOTE } from "./transcript-usage.ts";
import {
  isAuthored,
  messageLine,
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
  calls?: string[];
  /** A hash of the command the line just before was, when that line was its plain wrapper. */
  command?: { hash: string; lineIndex: number };
}

type Json = Record<string, unknown>;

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

/** The text of every text block in `content`, or `content` itself when it is a string. */
const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
};

const COMMAND_NAME = /<command-name>\s*\/?([^<]*?)\s*<\/command-name>/u;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/u;
const SHELL_INPUT = /^<bash-input>([\s\S]*?)<\/bash-input>/u;

/**
 * What the user typed, for a line Claude Code wrapped in tags: `/name args` for a slash command,
 * `!cmd` for a shell line; undefined for any other wrapper, such as a command's output.
 */
const typed = (text: string, slashOnly = false): string | undefined => {
  const start = text.trimStart();
  if (start.startsWith("<command-name>") || start.startsWith("<command-message>")) {
    const name = COMMAND_NAME.exec(start)?.[1];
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
const agentResult = (record: Json, state: ClaudeMessagesState): Authored | undefined => {
  const result = isRecord(record.toolUseResult) ? record.toolUseResult : undefined;
  if (typeof result?.agentId !== "string" || !result.agentId) return undefined;
  const content = isRecord(record.message) ? record.message.content : undefined;
  for (const block of Array.isArray(content) ? content : []) {
    if (!isRecord(block) || block.type !== "tool_result") continue;
    if (typeof block.tool_use_id !== "string") continue;
    const call = threadHash(block.tool_use_id);
    const { calls } = state;
    const at = calls?.indexOf(call) ?? -1;
    if (!calls || at === -1) continue;
    calls.splice(at, 1);
    if (!calls.length) delete state.calls;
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
): Written => {
  const result = agentResult(record, state);
  if (result !== undefined) return result;
  const message = isRecord(record.message) ? record.message : undefined;
  const text = textOf(message?.content);
  const first = userText(record.message);
  const wrote = first === undefined ? undefined : writtenBy(first, { driven });
  if (!child && record.toolUseResult === undefined && wrote?.by === "wake") return [wrote, text];
  const reason = notPrompt(record);
  if (reason !== undefined) {
    const command =
      child || (reason !== "wrapper" && reason !== "meta")
        ? undefined
        : typed(first ?? "", reason === "meta");
    if (command === undefined) return { by: "harness", reason };
    if (reason === "wrapper") state.command = { hash: threadHash(command), lineIndex };
    return reason === "meta" && threadHash(command) === last
      ? { by: "harness", reason }
      : [{ by: "user", kind: "command" }, command];
  }
  // A subagent's prompt came from the agent that started it, however it reads.
  if (child) return [{ by: "agent", kind: "brief" }, text];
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

/** What `parse` does with the line once it is JSON, for a caller that already parsed it. */
const parseClaudeRecord = (
  raw: unknown,
  state: ClaudeMessagesState,
  { place, source, file, lineIndex }: MessageContext,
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
  const thread = session ? threadHash(session) : source?.thread;
  const agent = child ? (own ? threadHash(own) : source?.agent) : undefined;
  const where = {
    via: state.via,
    project: state.folder ?? "unknown",
    child,
    ...(thread === undefined ? {} : { thread }),
    ...(agent === undefined ? {} : { agent }),
  };
  const driven = viaT3(state.via);
  const said = (written: Written, id: string, undelivered?: true): MessageLine =>
    messageLine(where, id, at, written, undelivered);
  const marked = (line: MessageLine, turn: TurnMark["state"] | undefined): MessageLine[] =>
    turn === undefined ? [line] : [line, { ...where, turn: { at, state: turn } }];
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
    // The file, and the resolved thread and agent, so two files of one thread differ.
    key = `${file ?? ""}|${thread ?? ""}|${agent ?? ""}|${stamp}|${record.type}|${lineIndex}`;
  }
  const id =
    typeof name === "string" && name
      ? threadHash(Array.isArray(written) ? name : `queued-metadata|${name}`)
      : threadHash(key);
  if (written !== undefined) {
    const line = said(written, id, queue ? true : undefined);
    // A message that left the queue undelivered reached no agent.
    if (queue) return [{ ...line, fallback: true }];
    return marked(line, starts(written));
  }
  const message = isRecord(record.message) ? record.message : undefined;
  if (record.type === "user") {
    const authored = author(record, state, last, child, driven, lineIndex);
    return marked(
      said(authored, Array.isArray(authored) ? id : threadHash(`user-metadata|${key}`)),
      stopsTurn(record) ? "interrupted" : starts(authored),
    );
  }
  if (message === undefined) return [];
  const lines: MessageLine[] = [];
  const text = textOf(message.content);
  if (text && message.model !== SYNTHETIC_MODEL && record.isApiErrorMessage !== true) {
    lines.push({ ...where, reply: { id, at, text } });
  }
  const turn = ends(record, message);
  const blocks = Array.isArray(message.content) ? message.content : [];
  for (const [index, block] of blocks.entries()) {
    if (!isRecord(block) || block.type !== "tool_use") continue;
    if (block.name !== "Agent" && block.name !== "Task") continue;
    const call = typeof block.id === "string" && block.id ? threadHash(block.id) : undefined;
    if (call !== undefined) state.calls = [...(state.calls ?? []), call];
    const prompt = isRecord(block.input) ? block.input.prompt : undefined;
    if (typeof prompt !== "string") continue;
    lines.push(
      said(
        [{ by: "agent", kind: "brief", ...(call === undefined ? {} : { call }) }, prompt],
        threadHash(`${key}#${index}`),
      ),
    );
  }
  if (turn !== undefined) lines.push({ ...where, turn: { at, state: turn } });
  return lines;
};

type Span = readonly [start: number, end: number];

/** Where a `content` array of only `tool_result` blocks ends; throws `unproven` for any other. */
const readToolResultOnly = (bytes: Uint8Array, at: number): number => {
  if (bytes[at] !== BRACKET) unproven();
  at = skipSpace(bytes, at + 1);
  if (bytes[at] === CLOSE_BRACKET) unproven();
  for (;;) {
    let result: true | undefined;
    at = skipSpace(
      bytes,
      members(bytes, at, (key, keyEnd, value) => {
        const end = valueEnd(bytes, value);
        if (isToken(bytes, key, keyEnd, "type")) {
          if (bytes[value] !== QUOTE || !isToken(bytes, value, end - 1, "tool_result")) unproven();
          result = true;
        }
        return end;
      }),
    );
    if (result === undefined) unproven();
    if (bytes[at] === CLOSE_BRACKET) return at + 1;
    if (bytes[at] !== COMMA) unproven();
    at = skipSpace(bytes, at + 1);
  }
};

/**
 * True only when `parse` would return no lines and leave `state` as it is. It assumes, as `skip` in
 * `claude-code-transcripts/skip.ts` does, the JSON its harness writes with `JSON.stringify`: no
 * duplicate keys and no escaped printable ASCII.
 */
const skipClaudeMessage = (line: LineBytes, state: ClaudeMessagesState): boolean => {
  if (state.via === undefined || state.command !== undefined) return false;
  const { bytes } = line;
  const head = readHead(bytes.subarray(0, HEAD_BYTES));
  const type = head.type ?? tailType(bytes.subarray(Math.max(0, bytes.length - TAIL_BYTES)));
  if (type === "system" || type === CUSTOM_TITLE || type === AI_TITLE) return true;
  if (type === OTHER) return !line.includes(`"${QUEUE}"`);
  if (type === "attachment") {
    if (head.attachment !== undefined && head.attachment !== OTHER) return true;
    return !line.includes('"queued_command"');
  }
  return false;
};

/**
 * The lines of a user line that holds only tool results, read from its bytes; undefined where the
 * bytes do not prove what `parse` would return.
 */
const quickClaudeMessage = (
  line: LineBytes,
  state: ClaudeMessagesState,
  { source, file, lineIndex }: MessageContext,
): readonly MessageLine[] | undefined => {
  if (state.via === undefined || state.command !== undefined) return undefined;
  const { bytes } = line;
  let seen = 0;
  let user: true | undefined;
  let hasToolResult: true | undefined;
  let side: boolean | undefined;
  let stampSpan: Span | undefined;
  let sessionSpan: Span | undefined;
  let agentSpan: Span | undefined;
  let uuidSpan: Span | undefined;
  const hasCalls = state.calls !== undefined && state.calls.length > 0;
  try {
    const end = members(bytes, skipSpace(bytes, 0), (key, keyEnd, value) => {
      if (!user && (bytes[value] === OPEN || bytes[value] === BRACKET)) return -1;
      if (isToken(bytes, key, keyEnd, "message")) {
        if (seen & 64) unproven();
        seen |= 64;
        let hasContent = false;
        return members(bytes, value, (inner, innerEnd, blocks) => {
          if (!isToken(bytes, inner, innerEnd, "content")) return valueEnd(bytes, blocks);
          if (hasContent) unproven();
          hasContent = true;
          hasToolResult = true;
          return readToolResultOnly(bytes, blocks);
        });
      }
      if (isToken(bytes, key, keyEnd, "toolUseResult")) {
        if (seen & 128) unproven();
        seen |= 128;
        if (bytes[value] !== OPEN) return valueEnd(bytes, value);
        return members(bytes, value, (inner, innerEnd, result) => {
          if (hasCalls && isToken(bytes, inner, innerEnd, "agentId")) unproven();
          if (isToken(bytes, inner, innerEnd, "interrupted") && isTrue(bytes, result)) unproven();
          return valueEnd(bytes, result);
        });
      }
      const end = valueEnd(bytes, value);
      if (isToken(bytes, key, keyEnd, "type")) {
        if (seen & 1) unproven();
        seen |= 1;
        if (bytes[value] !== QUOTE || !isToken(bytes, value, end - 1, "user")) unproven();
        user = true;
      } else if (isToken(bytes, key, keyEnd, "timestamp")) {
        if (seen & 2) unproven();
        seen |= 2;
        if (bytes[value] !== QUOTE || asciiEnd(bytes, value) !== end - 1) unproven();
        stampSpan = [value + 1, end - 1];
      } else if (isToken(bytes, key, keyEnd, "sessionId")) {
        if (seen & 4) unproven();
        seen |= 4;
        if (bytes[value] === QUOTE) {
          if (asciiEnd(bytes, value) !== end - 1) unproven();
          sessionSpan = [value + 1, end - 1];
        }
      } else if (isToken(bytes, key, keyEnd, "agentId")) {
        if (seen & 8) unproven();
        seen |= 8;
        if (bytes[value] === QUOTE) {
          if (asciiEnd(bytes, value) !== end - 1) unproven();
          agentSpan = [value + 1, end - 1];
        }
      } else if (isToken(bytes, key, keyEnd, "uuid")) {
        if (seen & 16) unproven();
        seen |= 16;
        if (bytes[value] === QUOTE) {
          if (asciiEnd(bytes, value) !== end - 1) unproven();
          uuidSpan = [value + 1, end - 1];
        }
      } else if (isToken(bytes, key, keyEnd, "isSidechain")) {
        if (seen & 32) unproven();
        seen |= 32;
        side = isTrue(bytes, value);
      } else if (
        isToken(bytes, key, keyEnd, "isCompactSummary") ||
        isToken(bytes, key, keyEnd, "isMeta") ||
        isToken(bytes, key, keyEnd, "origin")
      ) {
        unproven();
      }
      return end;
    });
    if (
      end === -1 ||
      skipSpace(bytes, end) !== bytes.length ||
      user === undefined ||
      hasToolResult === undefined ||
      stampSpan === undefined
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const stamp = line.slice(stampSpan[0], stampSpan[1]);
  const at = Date.parse(stamp);
  if (Number.isNaN(at)) return [];
  const session = sessionSpan ? line.slice(sessionSpan[0], sessionSpan[1]) : "";
  const own = agentSpan ? line.slice(agentSpan[0], agentSpan[1]) : "";
  const child = side === true || source?.child === true;
  const thread = session ? threadHash(session) : source?.thread;
  const agent = child ? (own ? threadHash(own) : source?.agent) : undefined;
  const uuid = uuidSpan ? line.slice(uuidSpan[0], uuidSpan[1]) : "";
  const key = uuid || `${file ?? ""}|${thread ?? ""}|${agent ?? ""}|${stamp}|user|${lineIndex}`;
  return [
    messageLine(
      {
        via: state.via,
        project: state.folder ?? "unknown",
        child,
        ...(thread === undefined ? {} : { thread }),
        ...(agent === undefined ? {} : { agent }),
      },
      threadHash(`user-metadata|${key}`),
      at,
      { by: "harness", reason: "tool-result" },
    ),
  ];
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
  initial: () => ({}),
  skip: skipClaudeMessage,
  quick: quickClaudeMessage,
  parseRecord: parseClaudeRecord,
  parse(line, state, context) {
    return parseClaudeRecord(jsonRecord(line), state, context);
  },
};
