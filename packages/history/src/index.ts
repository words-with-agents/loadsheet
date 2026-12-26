// What you wrote to your agents and what they last answered, from the transcripts on this machine.
// It is the program `readMessages` hands a message's text to: the rows go back to the caller in
// memory, and only the CLI writes them, where the user says.
import type { Place } from "@loadsheet/kit";
import { readMessages, type MessageFormat } from "@loadsheet/kit/messages";
import {
  claudeMessages,
  codexMessages,
  piMessages,
  hostThreads,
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

const FORMATS: readonly MessageFormat[] = [claudeMessages, codexMessages, piMessages];

/**
 * Your prompts, typed commands and queued messages in `[since, until)`, and each session's last
 * reply, oldest first. Subagents' conversations, other agents' messages, notifications and lines
 * a harness wrote itself (compactions, tool output) are left out.
 */
export const readHistory = async (options: HistoryOptions): Promise<HistoryRow[]> => {
  const hosted = await hostThreads(options.place);
  const rows: HistoryRow[] = [];
  const replies = new Map<string, HistoryRow>();
  const seen = new Set<string>();
  const add = (row: HistoryRow) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    rows.push(row);
  };
  for await (const session of readMessages({
    place: options.place,
    formats: options.formats ?? FORMATS,
    since: options.since,
    ...(options.until === undefined ? {} : { until: options.until }),
    filter: (source) =>
      source?.child !== true &&
      (source?.thread === undefined || hosted.get(source.thread)?.relation !== "subagent"),
  })) {
    const metadata = hosted.get(session.thread);
    if (session.child || metadata?.relation === "subagent") continue;
    const title = metadata?.title;
    const where = {
      harness: session.harness,
      project: session.project,
      thread: session.thread,
      ...(title && { title }),
    };
    for (const message of session.messages) {
      if (message.by !== "user" || message.undelivered) continue;
      add({
        at: new Date(message.at).toISOString(),
        ...where,
        kind: message.kind,
        text: message.text,
        id: message.id,
      });
    }
    const reply = session.lastReply;
    if (reply) {
      const row: HistoryRow = {
        at: new Date(reply.at).toISOString(),
        ...where,
        kind: "reply",
        text: reply.text,
        id: reply.id,
      };
      if (session.thread === "unknown") {
        add(row);
      } else {
        const key = JSON.stringify([session.harness, session.thread]);
        const previous = replies.get(key);
        if (!previous || Date.parse(previous.at) < reply.at) replies.set(key, row);
      }
    }
  }
  for (const reply of replies.values()) add(reply);
  return rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
};
