// How Pi's session entries become messages, text included, for the walk in
// `@loadsheet/kit/messages` that hands them to the local program that called it. It reads a
// session's header and a fork's copied entries with the usage reader's own functions, so both
// agree on where a session starts and which lines are its own. Nothing here makes a Fact, and
// nothing the scan, the CLI or the web imports reaches this file.
//
// Source: https://github.com/earendil-works/pi, `packages/coding-agent/docs/session-format.md`,
// and `src/core/messages.ts` (`BashExecutionMessage`, `CustomMessage`) and
// `src/core/agent-session.ts` (`_expandSkillCommand`, `parseSkillBlock`).
import { threadHash, viaHost, writtenBy, isRecord } from "@loadsheet/kit";
import type { MessageContext, MessageLine } from "@loadsheet/kit/messages";
import { jsonRecord, recordOf } from "./json.ts";
import { PI_VIA, piCopied, piRoots, piSession, piSessionId } from "./pi-transcripts.ts";
import { instantOf } from "./store-facts.ts";
import { messageLine, type RecordMessageFormat, type Written } from "./written-messages.ts";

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

/** What `parse` does with the line once it is JSON, for a caller that already parsed it. */
const parsePiRecord = (
  raw: unknown,
  state: PiMessagesState,
  { place, source, file, lineIndex }: MessageContext,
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
    '"type":"session"',
    '"type":"message"',
    '"type":"compaction"',
    '"type":"branch_summary"',
    '"type":"custom_message"',
  ],
  initial: () => ({ started: false }),
  parseRecord: parsePiRecord,
  parse(line, state, context) {
    return parsePiRecord(jsonRecord(line), state, context);
  },
};
