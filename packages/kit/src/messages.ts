// What a message reader is written against. A message's text is handed, in memory, to the local
// program that called `readMessages` in `@loadsheet/kit/messages`, and to nothing else: no Fact,
// State, Tally, Scan, Report or cache has a field for it. These types are exported from that entry
// alone, never from the kit's root or `@loadsheet/kit/node`.
import type { LineBytes, Place } from "./index.ts";
import type { WakeKind } from "./tone.ts";

/**
 * Why a line a harness wrote is not a message of anyone's: `compaction` a compaction's summary,
 * `meta` a line the harness marked as its own, such as a skill's body, `origin` a line that names
 * where it came from, `tool-result` a tool's result, `empty` a line with no text, `wrapper` text
 * the harness wrapped in a tag, such as a command's output, `peer` a peer's message, `interrupt`
 * the line written where the user stopped a turn, `other` a reason this version has no name for.
 *
 * @experimental
 */
export type MessageReason =
  | "compaction"
  | "meta"
  | "origin"
  | "tool-result"
  | "empty"
  | "wrapper"
  | "peer"
  | "interrupt"
  | "other";

/**
 * Who wrote a message.
 *
 * - `user`: the user. `prompt` is a prompt they sent, `command` a slash command or a shell line
 *   they typed (`/name args`, `!cmd`), `queued` a message they typed while the agent worked, read
 *   where the harness delivered it, or where it dropped it from its queue undelivered.
 * - `agent`: an agent, or a tool in the user's place. `prompt` sits where the user's prompt would;
 *   `brief` is what a subagent was asked, and `result` what it returned. `call` is the tool call's
 *   id, hashed with `threadHash`, the same on a brief and its result in the parent's conversation;
 *   a subagent's own copy of its brief has none. `agent` is the subagent that answered, as
 *   `SessionMessages.agent` names it, so the parent's copy joins the child's session.
 * - `wake`: a notification a harness wrote, with its kind: one of `WakeKind`, the kinds usage
 *   counts, or `other` for a notification of a harness that has none of them.
 * - `harness`: the harness itself, with the reason the line is no one's message. It has no text.
 *
 * @experimental
 */
export type MessageBy =
  | { readonly by: "user"; readonly kind: "prompt" | "command" | "queued" }
  | { readonly by: "agent"; readonly kind: "prompt" }
  | { readonly by: "agent"; readonly kind: "brief"; readonly call?: string }
  | {
      readonly by: "agent";
      readonly kind: "result";
      readonly call: string;
      readonly agent: string;
    }
  | { readonly by: "wake"; readonly kind: WakeKind | "other" }
  | { readonly by: "harness"; readonly reason: MessageReason };

/** What every message and reply has: an id and a time. */
interface Said {
  /**
   * The same for the same transcript line in every walk, and no other line's in its file: a hash
   * (`threadHash`) of the line's own id, and of the block's index where one line yields several.
   * It names nothing and holds no text. A caller whose windows overlap drops the messages whose
   * `id` it has seen. Two records of one file share an `id` only where the harness's own identity
   * says they are the same message, written twice; a walk hands out the first one in its window,
   * preferring a confirmed delivery over a fallback.
   */
  readonly id: string;
  /** When the line says it was written, in epoch milliseconds. */
  readonly at: number;
}

/**
 * One message of a session: its `id`, when its line says it was written, who wrote it, and its
 * text. The text is the line's own text; a tool's input and output are not read, but for a
 * subagent's brief and result. A `by: "harness"` message has no `text`: its `reason` is all that
 * comes out.
 *
 * @experimental
 */
export type Message = Said &
  (
    | (Exclude<MessageBy, { readonly by: "harness" }> & {
        readonly text: string;
        /** The text was dropped from a queue or its delivery was not confirmed. */
        readonly undelivered?: true;
      })
    | Extract<MessageBy, { readonly by: "harness" }>
  );

/**
 * Text the agent wrote: one assistant message's text, its `id` and when it was written.
 *
 * @experimental
 */
export interface Reply extends Said {
  readonly text: string;
}

/**
 * How a turn of the agent's ended, where its transcript says so: `done` the agent finished it,
 * `interrupted` the user stopped it, `error` a request that failed for good ended it. `at` is when
 * the line that says so was written, in epoch milliseconds.
 *
 * @experimental
 */
export interface TurnEnd {
  readonly at: number;
  readonly how: "done" | "interrupted" | "error";
}

/**
 * What one transcript line says of the agent's turn, and when, in epoch milliseconds: that it
 * ended, as `TurnEnd` names it, or `open`: the agent is at work on a turn, or the line does not
 * say how the turn stands, so no earlier end is the last word. A reader writes one only for a line
 * that says so itself, by the rules its harness's usage reader counts turns with, and never from
 * how long ago a line was written.
 *
 * @experimental
 */
export interface TurnMark {
  readonly at: number;
  readonly state: "open" | TurnEnd["how"];
}

/**
 * What a message reader says of one transcript line: the conversation the line belongs to, and
 * a message, a reply of the agent's, or a mark of its turn.
 *
 * @experimental
 */
export interface MessageLine {
  /** The entrypoint that started the session, such as `cli`. */
  readonly via: string;
  /** The folder the session ran in, as the Files keys paths (`~/...` under the home), or `unknown`. */
  readonly project: string;
  /** Whether a subagent's conversation holds the line, from harness metadata or the file's path. */
  readonly child: boolean;
  /** The thread, as `threadHash` gives it; a child's is its parent's. */
  readonly thread?: string;
  /** A child's own conversation, as `threadHash` gives it. */
  readonly agent?: string;
  readonly message?: Message;
  /** Use this message only if no non-fallback message with its ID is in the file and window. */
  readonly fallback?: true;
  readonly reply?: Reply;
  /** On a line of its own, with no message and no reply. */
  readonly turn?: TurnMark;
}

/**
 * What a transcript's path says of its session: whether the file is a child's, and the thread and
 * child ids, hashed with `threadHash`.
 *
 * @experimental
 */
export interface MessageSource {
  readonly child: boolean;
  readonly thread?: string;
  readonly agent?: string;
}

/**
 * What `parse` is given beside the line: the machine being read, what `fromPath` said of the
 * file the line is in, and a name for that file.
 *
 * @experimental
 */
export interface MessageContext {
  readonly place: Place;
  readonly source?: MessageSource;
  /**
   * The file among its format's files: a hash (`threadHash`) of its absolute path. A reader
   * puts it in the `id` of a line that has no id of its own, so two files of one thread cannot
   * give two such lines the same `id`.
   */
  readonly file?: string;
  /** Present only after a seek. Set retry if a record needs state from the omitted lines. */
  readonly tail?: { inWindow(at: number): boolean; retry: boolean };
  /** Zero-based physical line index, including skipped lines, relative to the seek when tail is set. */
  readonly lineIndex: number;
}

/**
 * The time window and file metadata handed to `MessageFormat.skip`. A reader may inspect it to
 * skip lines outside `[since, until)` that cannot change state needed by later in-window lines.
 * Valid only during the `skip` call it is passed to.
 *
 * @experimental
 */
export interface MessageWindow {
  /** The window's start, in epoch milliseconds (inclusive). */
  readonly since: number;
  /** The window's end, in epoch milliseconds (exclusive). */
  readonly until: number;
  /** What `fromPath` said of the current file. */
  readonly source?: MessageSource;
}

/**
 * How a harness's transcript lines become messages. It has the shape of the `LineFormat` that
 * `readTranscript` in `@loadsheet/kit/node` reads, with a state of its own that holds no text, and
 * no cache ever stores that state: each walk reads the header afresh.
 *
 * The format alone says whose a line is. The walk rewrites nothing: a harness whose subagent files
 * hold no prompt of the user's says so in `parse`, with `context.source` in hand.
 *
 * @experimental
 */
export interface MessageFormat<State = unknown> {
  /** The harness's id, such as `claude-code`: the `id` of its `Harness`. */
  readonly harness: string;
  /** The directories its session transcripts are under, absolute. */
  roots(place: Place): string[];
  /** What a transcript's path says of its session, passed to `parse` as `context.source`. */
  fromPath?(path: string): MessageSource;
  /** A line that contains none of these byte strings is skipped before it is decoded. */
  readonly markers: readonly [string, ...string[]];
  /** A format may resume after its header when it can detect missing state in parse. */
  readonly seek?: {
    /** Epoch milliseconds. Delayed deliveries and fork headers do not establish write order. */
    timestamp(bytes: Uint8Array): { at: number; unordered?: boolean } | undefined;
    /** After each header line, drop transient state when ready, or require a full scan. */
    prepare(state: State): "more" | "ready" | "scan";
  };
  /** Plain JSON data, with no text of a message in it. */
  initial(): State;
  /** Skip the copy only when each initial() call owns all mutable state, including nested objects. */
  readonly freshInitialState?: boolean;
  /**
   * True only when `parse` would return no records inside `[window.since, window.until)` and leave
   * all state needed for later in-window lines unchanged. Called before the marker test and before
   * the line is decoded.
   */
  skip?(line: LineBytes, state: State, window: MessageWindow): boolean;
  /** Read a complete line without decoding it. Return undefined before mutating state
   * when the record needs a physical line index or the full parser. */
  quick?(
    line: LineBytes,
    state: State,
    context: Omit<MessageContext, "lineIndex">,
  ): readonly MessageLine[] | undefined;
  /** May mutate `state`. A throw fails the whole file, and the walk, so catch malformed lines inside. */
  parse(line: string, state: State, context: MessageContext): readonly MessageLine[];
}

/**
 * One session's messages inside the window a walk was given.
 *
 * @experimental
 */
export interface SessionMessages {
  /** The harness's id, such as `claude-code`. */
  readonly harness: string;
  /** The entrypoint that started the session, such as `cli`. */
  readonly via: string;
  /** The folder the session ran in, as usage keys a project before it resolves it to a repository. */
  readonly project: string;
  /** Whether it is a subagent's conversation, from harness metadata and never from how a message reads. */
  readonly child: boolean;
  /** The thread, as `threadHash` gives it: the same id usage keys the thread by. A child's is its parent's. */
  readonly thread: string;
  /** A child's own conversation, as `threadHash` gives it, when the transcript names it. */
  readonly agent?: string;
  /** In the order the transcript holds them. */
  readonly messages: readonly Message[];
  /**
   * The last text the agent wrote in the window. It is not the answer to any one message: the
   * agent may still be working on the last prompt, or have answered an earlier one. For a child it
   * is what the subagent last wrote, which is its result once it has finished.
   */
  readonly lastReply?: Reply;
  /**
   * When the last turn mark in this window was written, even if it is the only record for the
   * session. For short, successive windows, replace the saved `turnEnd` (or clear it if absent)
   * when `turnAt` is present. A window with no mark does not change the saved end.
   */
  readonly turnAt?: number;
  /**
   * How the agent's last turn in the window ended. Absent when the transcript does not say: the
   * last line of the window that speaks of a turn shows the agent at work, the window holds no
   * such line, or the harness writes none. It is never guessed from how long the agent has been
   * quiet.
   *
   * A session that is no `child` waits on the user when `turnEnd.how` is `done` and `messages`
   * holds no delivered prompt, queued message or notification (`by: "user"` with `kind` `prompt`
   * or `queued`, `by: "agent"` with `kind: "prompt"`, `by: "wake"`, excluding `undelivered`)
   * whose `at` is `turnEnd.at` or later: such a message has answered the turn, or woken the
   * agent, and the agent has written
   * nothing since. A command the user typed starts no turn by itself. For a child it is the
   * subagent's turn, which waits on its parent. A turn that ended before the window is in no walk
   * of it; use `turnAt` to track changes across windows.
   */
  readonly turnEnd?: TurnEnd;
}

/**
 * The lines of one transcript file a walk passed over unread, and the session `fromPath` says the
 * file holds.
 *
 * @experimental
 */
export interface SkippedLines {
  /** The harness's id, such as `claude-code`. */
  readonly harness: string;
  readonly child: boolean;
  readonly thread: string;
  readonly agent?: string;
  readonly lines: number;
}

/**
 * What a walk returns once it has yielded every session.
 *
 * @experimental
 */
export interface MessagesSummary {
  /** Transcript files read. */
  readonly files: number;
  /**
   * Lines longer than the walk decodes (`ReadMessagesOptions.maxLineBytes`), passed over unread,
   * in every file: a complete line, or a last line with no newline yet. More than zero means the
   * window may lack a message.
   */
  readonly skippedLines: number;
  /**
   * The same lines by file, for each file that has any and whose path names its thread: the
   * session to hold a mark for. A thread may be in more than one entry. A file whose path names no
   * thread is in `skippedLines` alone.
   */
  readonly skipped: readonly SkippedLines[];
}
