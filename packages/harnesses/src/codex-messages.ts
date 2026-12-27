// How Codex's rollout lines become messages, text included, for the walk in
// `@loadsheet/kit/messages` that hands them to the local program that called it. It reads a
// session's start, its copied history and a prompt's context with the usage reader's own functions,
// so both agree on whose a line is. Nothing here makes a Fact, and nothing the scan, the CLI or the
// web imports reaches this file.
import { byAgent, threadHash, viaHost, wakeKind, type LineBytes } from "@loadsheet/kit";
import type { MessageContext, MessageLine, MessageWindow, TurnMark } from "@loadsheet/kit/messages";
import {
  readUserImage,
  codexRoots,
  codexSession,
  codexSessionId,
  endsCopy,
  isSpawnAgent,
  recordsTurnErrors,
  requestOf,
  SPAWN_AGENT,
  taskEnded,
  texts,
} from "./codex-transcripts.ts";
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
  parseUtcIsoBytes,
  type RecordMessageFormat,
  type Written,
} from "./written-messages.ts";
import { jsonRecord, recordOf } from "./json.ts";

/**
 * What one rollout remembers between lines: what its first `session_meta` said of the session, as
 * the usage reader takes it, whether its copied history still runs, and the subagents it started,
 * by hashes of their paths, their thread ids and the calls that started them. No text of a message.
 *
 * @experimental
 */
export interface CodexMessagesState {
  /** The first `session_meta` was read; later ones belong to the session a fork was copied from. */
  started: boolean;
  via?: string;
  project?: string;
  child?: boolean;
  thread?: string;
  agent?: string;
  /** A hash of the session's own id: a subagent's `agent`, else its `thread`. */
  own?: string;
  /** A fork or subagent whose copied history runs until its own first `task_started`. */
  copying: boolean;
  /** When the session began, in whole seconds since the epoch. */
  since?: number;
  /** How many lines with no id, call id or ordinal came before the next one. */
  bare?: number;
  /** Each subagent started here, by a hash of its path: the hashed call that started it, and its hashed thread id. */
  agents?: Record<string, [call: string, agent: string]>;
  /** A hash of the path of each subagent that finished and whose answer has not come yet. */
  done?: Set<string>;
  /** A task of the session's own started and has not ended: the usage reader's turn in progress. */
  task?: true;
  recordsTurnErrors?: boolean;
  /** After a seek, which task and agent states have been established by the tail. */
  taskKnown?: boolean;
  doneKnown?: Record<string, true>;
}

/** How a `compacted` line starts. It holds the history it replaced, megabytes of it, and is not decoded. */
const COMPACTED = /^\s*\{\s*(?:"timestamp"\s*:\s*"[^"]*"\s*,\s*)?"type"\s*:\s*"compacted"/u;
/** The event Codex writes when a subagent starts, is written to, or finishes. */
const ACTIVITY = "SubAgentActivity";

const briefText = (input: Record<string, unknown> | undefined): string | undefined => {
  if (typeof input?.message === "string") return input.message;
  if (!Array.isArray(input?.items)) return undefined;
  const parts: string[] = [];
  for (const value of input.items) {
    const item = recordOf(value);
    if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (item?.type === "image" || item?.type === "local_image") parts.push("");
  }
  return parts.length === 0 ? undefined : parts.filter(Boolean).join("\n");
};

const hasPart = (payload: Record<string, unknown>, test: (type: unknown) => boolean): boolean =>
  Array.isArray(payload.content) && payload.content.some((part) => test(recordOf(part)?.type));

/**
 * Who wrote a user message. Each text part is read with the usage reader's `requestOf`, which
 * drops the context Codex sends in a user message of its own (the environment, instructions, a
 * skill's body, the IDE's state before `## My request for Codex:`) and returns the request. With
 * no request left the message is the harness's, unless it holds an image, which is a prompt with
 * no text. In a subagent's file a request is the agent's that started it. In the main conversation
 * it is an agent's or a notification's by the rule usage counts with (`byAgent`, and `wakeKind` in
 * a session the host drove), and else the user's.
 */
const userMessage = (
  payload: Record<string, unknown>,
  child: boolean,
  driven: boolean,
): Written => {
  const parts = texts(payload);
  const requests = parts.flatMap((part) => requestOf(part) ?? []);
  const first = requests[0];
  if (first === undefined && !hasPart(payload, (type) => type === "input_image")) {
    const start = parts.find((part) => part.trim())?.trimStart();
    if (start === undefined) return { by: "harness", reason: "empty" };
    if (start.startsWith("<turn_aborted")) return { by: "harness", reason: "interrupt" };
    if (start.startsWith("<user_shell_command")) return { by: "harness", reason: "wrapper" };
    // What a subagent's end looked like before Codex sent it as an `agent_message`.
    if (start.startsWith("<subagent_notification") && !child) {
      return [{ by: "wake", kind: "other" }, parts.join("\n")];
    }
    return { by: "harness", reason: "meta" };
  }
  const text = requests.join("\n");
  // A subagent's prompt came from the agent that started it, however it reads.
  if (child) return [{ by: "agent", kind: "brief" }, text];
  const kind = first !== undefined && driven ? wakeKind(first) : undefined;
  if (kind !== undefined) return [{ by: "wake", kind }, text];
  return [
    first !== undefined && byAgent(first, driven)
      ? { by: "agent", kind: "prompt" }
      : { by: "user", kind: "prompt" },
    text,
  ];
};

/**
 * Who wrote an `agent_message`, the line that carries what one agent sent another. Codex encrypts
 * the body of a message sent while its author still runs, a subagent's brief as the subagent
 * receives it among them: that line is a peer's, with no text. One in plain text whose author a
 * `SubAgentActivity` event said `completed` is that subagent's result, joined to the call that
 * started it through the `started` event; the first after each completion, since a finished
 * subagent returns one answer. Any other in plain text is an agent's.
 */
const agentMessage = (
  payload: Record<string, unknown>,
  state: CodexMessagesState,
  tail: MessageContext["tail"],
  timestamp: number,
): Written => {
  if (hasPart(payload, (type) => type !== "input_text")) return { by: "harness", reason: "peer" };
  const text = texts(payload).join("\n");
  if (!text.trim()) return { by: "harness", reason: "empty" };
  const author = typeof payload.author === "string" ? threadHash(payload.author) : undefined;
  const { done } = state;
  const isDone = author !== undefined && done?.has(author) === true;
  const started = author === undefined ? undefined : state.agents?.[author];
  if (tail && author !== undefined) {
    if (tail.inWindow(timestamp) && (!started || !state.doneKnown?.[author])) tail.retry = true;
    // A start in the prefix could also have consumed this completion before the window.
    if (!started && isDone) tail.retry = true;
  }
  if (!done || !isDone || started === undefined) return [{ by: "agent", kind: "prompt" }, text];
  done.delete(author);
  if (done.size === 0) delete state.done;
  return [{ by: "agent", kind: "result", call: started[0], agent: started[1] }, text];
};

/** Keeps what a `SubAgentActivity` event says of a subagent: its path, thread and call, hashed. */
const activity = (item: Record<string, unknown>, state: CodexMessagesState): void => {
  if (typeof item.agent_path !== "string" || !item.agent_path) return;
  const path = threadHash(item.agent_path);
  if (state.doneKnown && (item.kind === "completed" || item.kind === "interacted"))
    state.doneKnown[path] = true;
  if (item.kind === "started") {
    // The event's id is the `spawn_agent` call's.
    if (typeof item.id !== "string" || typeof item.agent_thread_id !== "string") return;
    (state.agents ??= {})[path] = [threadHash(item.id), threadHash(item.agent_thread_id)];
  } else if (item.kind === "completed") {
    (state.done ??= new Set()).add(path);
  } else if (item.kind === "interacted" && state.done?.delete(path)) {
    // Written to again, it runs again: what it sends now is no result until it next finishes.
    if (state.done.size === 0) delete state.done;
  }
};

/** What `parse` does with the line once it is JSON, for a caller that already parsed it. */
const parseCodexRecord = (
  raw: unknown,
  state: CodexMessagesState,
  { place, source, tail }: Omit<MessageContext, "lineIndex">,
): readonly MessageLine[] => {
  const value = recordOf(raw);
  const payload = recordOf(value?.payload);
  if (!value || !payload) return [];

  if (value.type === "session_meta") {
    if (state.started) return [];
    const session = codexSession(payload, value.timestamp, place);
    if (session === undefined) return [];
    state.started = true;
    state.recordsTurnErrors = recordsTurnErrors(payload.cli_version);
    state.via = session.via;
    state.project = session.project;
    state.child = session.thread === "subagent";
    state.copying = session.copying && recordOf(payload.history_base) === undefined;
    state.since = session.since;
    if (session.threadId !== undefined) state.thread = session.threadId;
    if (session.agent !== undefined) state.agent = session.agent;
    const own = session.agent ?? session.threadId;
    if (own !== undefined) state.own = own;
    return [];
  }

  const stamp = typeof value.timestamp === "string" ? value.timestamp : "";
  const at = Date.parse(stamp);
  const child = state.child ?? false;
  const thread = state.thread ?? source?.thread;
  const where = {
    via: state.via ?? "unknown",
    project: state.project ?? "unknown",
    child,
    ...(thread === undefined ? {} : { thread }),
    ...(state.agent === undefined ? {} : { agent: state.agent }),
  };

  if (value.type === "event_msg") {
    // A line with no time is in no window, but still starts or ends the task.
    const mark = (turn: TurnMark["state"]): MessageLine[] =>
      Number.isNaN(at) ? [] : [{ ...where, turn: { at, state: turn } }];
    if (payload.type === "task_started") {
      if (endsCopy(payload, state.since) || typeof payload.started_at !== "number") {
        state.copying = false;
      }
      if (state.copying) return [];
      if (tail) state.taskKnown = true;
      state.task = true;
      return mark("open");
    }
    const ended = taskEnded(payload, state.recordsTurnErrors);
    if (ended !== undefined) {
      if (tail && !state.taskKnown) {
        if (tail.inWindow(at)) tail.retry = true;
        state.taskKnown = true;
      }
      // A copied end is the parent's, and an end with no task of its own ends no turn.
      if (state.copying || !state.task) return [];
      delete state.task;
      return mark(ended === "aborted" || ended === "unknown" ? "open" : ended);
    }
    const item = payload.type === "item_completed" ? recordOf(payload.item) : undefined;
    if (item?.type === ACTIVITY && !state.copying) activity(item, state);
    return [];
  }

  if (value.type !== "response_item") return [];
  const kind = payload.type;
  const message = kind === "message";
  const user = message && payload.role === "user";
  const reply = message && payload.role === "assistant";
  const spawn = kind === "function_call" && isSpawnAgent(payload);
  if (!user && !reply && !spawn && kind !== "agent_message") return [];
  // A line with no time is in no window.
  if (Number.isNaN(at)) return [];

  const own = state.own ?? source?.thread ?? "";
  let key: string;
  if (typeof payload.id === "string" && payload.id) key = `${own}|${kind}|${payload.id}`;
  else if (typeof payload.call_id === "string" && payload.call_id) {
    key = `${own}|call|${payload.call_id}`;
  } else if (typeof value.ordinal === "number") key = `${own}|#${value.ordinal}`;
  else {
    if (tail?.inWindow(at)) tail.retry = true;
    state.bare = (state.bare ?? 0) + 1;
    key = `${own}|${stamp}|${kind}|${state.bare}`;
  }
  const id = threadHash(key);

  const copied = state.copying || recordOf(value.metadata)?.inherited_user_message === true;
  if (copied) return user ? [messageLine(where, id, at, { by: "harness", reason: "other" })] : [];
  if (user) return [messageLine(where, id, at, userMessage(payload, child, viaHost(state.via)))];
  if (reply) {
    const text = texts(payload).join("\n");
    return text ? [{ ...where, reply: { id, at, text } }] : [];
  }
  if (kind === "agent_message")
    return [messageLine(where, id, at, agentMessage(payload, state, tail, at))];
  // Arguments that are not JSON hold no brief.
  const text = briefText(
    jsonRecord(typeof payload.arguments === "string" ? payload.arguments : ""),
  );
  if (text === undefined) return [];
  const call =
    typeof payload.call_id === "string" && payload.call_id
      ? threadHash(payload.call_id)
      : undefined;
  return [
    messageLine(where, id, at, [
      { by: "agent", kind: "brief", ...(call === undefined ? {} : { call }) },
      text,
    ]),
  ];
};

const CODEX_TYPES = ["session_meta", "event_msg", "response_item"] as const;
const CODEX_PAYLOAD_TYPES = [
  "task_started",
  "task_complete",
  "turn_aborted",
  "item_completed",
  "message",
  "function_call",
  "agent_message",
] as const;
const CODEX_ROLES = ["user", "assistant"] as const;
const CODEX_NAMES = [SPAWN_AGENT] as const;
const decoder = new TextDecoder();
const CODEX_HEAD_BYTES = 512;

interface CodexMessageHead {
  type?: string;
  at?: number;
  hasOrdinal?: boolean;
  payloadType?: string;
  role?: string;
  name?: string;
  escapedName?: boolean;
  hasId?: boolean;
}

const readCodexPayloadHead = (bytes: Uint8Array, open: number, head: CodexMessageHead): void => {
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
      const close = plainEnd(bytes, at);
      if (isToken(bytes, key, keyEnd, "type")) {
        if (close !== -1) {
          head.payloadType = tokenIn(bytes, at, close, CODEX_PAYLOAD_TYPES);
          at = close + 1;
        } else {
          const end = stringEnd(bytes, at);
          if (end === -1) return;
          at = end + 1;
        }
      } else if (isToken(bytes, key, keyEnd, "role")) {
        if (close !== -1) {
          head.role = tokenIn(bytes, at, close, CODEX_ROLES);
          at = close + 1;
        } else {
          const end = stringEnd(bytes, at);
          if (end === -1) return;
          at = end + 1;
        }
      } else if (isToken(bytes, key, keyEnd, "name")) {
        if (close !== -1) {
          head.name = tokenIn(bytes, at, close, CODEX_NAMES);
          at = close + 1;
        } else {
          head.escapedName = true;
          const end = stringEnd(bytes, at);
          if (end === -1) return;
          at = end + 1;
        }
      } else if (isToken(bytes, key, keyEnd, "id") || isToken(bytes, key, keyEnd, "call_id")) {
        if (close !== -1) {
          if (close > at + 1) head.hasId = true;
          at = close + 1;
        } else {
          const end = stringEnd(bytes, at);
          if (end === -1) return;
          if (end > at + 1) head.hasId = true;
          at = end + 1;
        }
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

const readCodexHead = (bytes: Uint8Array): CodexMessageHead => {
  const head: CodexMessageHead = {};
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
      if (isToken(bytes, key, keyEnd, "payload")) readCodexPayloadHead(bytes, at, head);
      return head;
    }
    if (first === BRACKET || at >= bytes.length) return head;
    if (first === QUOTE) {
      const close = plainEnd(bytes, at);
      if (isToken(bytes, key, keyEnd, "type")) {
        if (close !== -1) {
          head.type = tokenIn(bytes, at, close, CODEX_TYPES);
          at = close + 1;
        } else {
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
      if (isToken(bytes, key, keyEnd, "ordinal")) {
        const b = bytes[start];
        if (b !== undefined && ((b >= 0x30 && b <= 0x39) || b === 0x2d)) head.hasOrdinal = true;
      }
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return head;
  }
};

/**
 * True only when `parse` would return no records inside `[window.since, window.until)` and leave
 * all state needed by later in-window lines unchanged. Assumes, as Codex's writer (`serde_json`)
 * guarantees, no duplicate keys and no escaped printable ASCII.
 */
const skipCodexLine = (
  line: LineBytes,
  state: CodexMessagesState,
  window: MessageWindow,
): boolean => {
  const head = readCodexHead(line.bytes.subarray(0, CODEX_HEAD_BYTES));
  const { type } = head;
  if (type === undefined) return false;
  if (type === OTHER) return true;
  if (type === "session_meta") return state.started;
  const kind = head.payloadType;
  if (type === "event_msg") {
    if (kind === undefined) return false;
    if (kind === "task_started") return false;
    if (kind === "task_complete" || kind === "turn_aborted")
      return state.taskKnown !== false && (state.copying || !state.task);
    if (kind === "item_completed") return state.copying || !line.includes(`"${ACTIVITY}"`);
    return true;
  }
  // `response_item`
  if (kind === undefined) return false;
  if (kind === OTHER) return true;
  const hasStableId = head.hasOrdinal === true || head.hasId === true;
  const outside = head.at !== undefined && (head.at < window.since || head.at >= window.until);
  if (kind === "message") {
    if (head.role === undefined) return false;
    if (head.role === OTHER) return true;
    if (!hasStableId) return false;
    return outside || (state.copying && head.role === "assistant");
  }
  if (kind === "function_call") {
    if (head.name === OTHER) return true;
    if (head.name === undefined) return !head.escapedName && !line.includes(`"${SPAWN_AGENT}"`);
    return hasStableId && (state.copying || outside);
  }
  if (kind === "agent_message") {
    if (!hasStableId) return false;
    return state.copying || (outside && state.done === undefined);
  }
  return true;
};

/**
 * Codex's messages, from its rollout files. Each `response_item` message of the user's role is one
 * message: a prompt the user wrote (an image alone has no text), an agent's, a notification, or a
 * line Codex wrote, with a reason and no text. The text of a prompt is the request `requestOf`
 * finds in it, so the IDE's state before `## My request for Codex:` is left out. Every such
 * message of a turn comes out, one sent while the agent worked too; usage counts a turn's first.
 *
 * Codex writes a prompt once, when it reaches the model: a `response_item`, and an `item_completed`
 * event with the same text milliseconds later, which is not read. It keeps no record of a prompt
 * sent earlier and delivered later, so a prompt has one time and comes out once.
 *
 * A fork or a subagent started with its parent's turns opens with a copy of that history, stamped
 * when it was copied. None of it is a new message: a copied user message comes out as the
 * harness's (`other`) with no text, and a copied reply is no reply. The copy is every line Codex
 * marked `inherited_user_message`, and every line before the session's own first `task_started`,
 * as the usage reader tells it (`endsCopy`). One difference: a `task_started` that does not say
 * when it started ends the copy here, where usage keeps skipping. A parent's prompt handed out
 * twice costs less than a prompt of the session's own lost.
 *
 * A subagent's session is `child`, with the thread and agent ids usage gives it: its parent's
 * thread, from its spawn or the thread it was forked from, and its own. Its user messages are its
 * brief (`by: "agent"`, `kind: "brief"`), and its last reply is the session's `lastReply`. Where
 * Codex sends the brief as an `agent_message` its body is encrypted, so the subagent's own file
 * holds a peer's line with no text and the brief is read in its parent's. There the `spawn_agent`
 * call's `message` is a `brief` with the call's hashed id, and the subagent's answer is a `result`
 * (see `agentMessage`). No other tool's input or output is read: what the agent sends a running
 * subagent (`send_message`, `followup_task`) is not handed out, and `wait_agent` returns no text.
 *
 * An `id` hashes the session's own id with the item's `id`, so a line a fork copied has another id
 * than the line it was copied from. An item with no `id` hashes its `call_id`, else the line's
 * `ordinal`, its place in the file; a line with none of them hashes its time and type with its
 * place among the file's lines that have none, so each keeps its id while the lines before it stay.
 *
 * A turn is a task, as usage counts it: a `task_started` of the session's own is a mark that the
 * agent is at work, and the `task_complete` or `turn_aborted` that ends that task is a mark of how
 * (`taskEnded` in `codex-transcripts.ts`): `done` for an explicit null `error` or when stable
 * Codex 0.145.0 or later omits it, `error` when a completion names a terminal error,
 * and `interrupted` when the user stopped it. An ambiguous completion or another abort leaves
 * the session with no `turnEnd`. An end with no task of the session's own before it,
 * a copied one among them, is no mark.
 *
 * A rollout's path names its own thread and nothing of its parent, so `fromPath` cannot tell a
 * subagent's file: the walk's `skipped` lists one under its own id as `thread`, not `child`.
 *
 * @experimental
 */
export const codexMessages: RecordMessageFormat<CodexMessagesState> = {
  harness: "codex",
  roots: codexRoots,
  fromPath(path) {
    const id = codexSessionId(path.replaceAll("\\", "/"));
    return { child: false, ...(id === undefined ? {} : { thread: threadHash(id) }) };
  },
  // A role is matched without its key, so no spacing a writer chooses hides a prompt.
  markers: [
    '"user"',
    '"assistant"',
    '"session_meta"',
    '"task_started"',
    '"task_complete"',
    '"turn_aborted"',
    '"agent_message"',
    `"${SPAWN_AGENT}"`,
    `"${ACTIVITY}"`,
  ],
  freshInitialState: true,
  initial: () => ({ started: false, copying: false }),
  seek: {
    prepare(state) {
      if (!state.started) return "more";
      if (state.copying) return "scan";
      delete state.bare;
      delete state.agents;
      delete state.done;
      delete state.task;
      state.taskKnown = false;
      state.doneKnown = {};
      return "ready";
    },
    timestamp(bytes) {
      const { at } = readCodexHead(bytes.subarray(0, CODEX_HEAD_BYTES));
      if (at !== undefined) return { at };
      const stamp = jsonRecord(decoder.decode(bytes))?.timestamp;
      const parsed = typeof stamp === "string" ? Date.parse(stamp) : NaN;
      return Number.isNaN(parsed) ? undefined : { at: parsed };
    },
  },
  skip: skipCodexLine,
  quick(line, state, context) {
    if (line.length < 4096) return undefined;
    const entry = readUserImage(line);
    return entry && parseCodexRecord(entry, state, context);
  },
  parseRecord: parseCodexRecord,
  parse(line, state, context) {
    if (COMPACTED.test(line.slice(0, 256))) return [];
    // A line cut off mid-write holds no message.
    return parseCodexRecord(jsonRecord(line), state, context);
  },
};
