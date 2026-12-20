// What the message readers share: who wrote a line, and the message it becomes. It handles a
// message's text, so only the readers `messages.ts` gathers import it.
import type {
  Message,
  MessageBy,
  MessageContext,
  MessageFormat,
  MessageLine,
} from "@loadsheet/kit/messages";

/** A message reader that also accepts an already-parsed JSON value so callers do not parse twice. */
export interface RecordMessageFormat<State = unknown> extends MessageFormat<State> {
  parseRecord(record: unknown, state: State, context: MessageContext): readonly MessageLine[];
}

/** A message a person or an agent wrote, and its text. */
export type Authored = readonly [by: Exclude<MessageBy, { by: "harness" }>, text: string];
/** Who wrote a line, and the text that goes with it; a harness's line has none. */
export type Written = Authored | Extract<MessageBy, { by: "harness" }>;

/** Whether a person or an agent wrote the line, so it has text. */
export const isAuthored = (written: Written): written is Authored => Array.isArray(written);

/**
 * The line a reader hands the walk for `written`, said at `at` under the id `id`; `undelivered`
 * marks a queued message that never reached the agent.
 */
export const messageLine = (
  where: Omit<MessageLine, "message" | "reply">,
  id: string,
  at: number,
  written: Written,
  undelivered?: true,
): MessageLine => {
  const message: Message = isAuthored(written)
    ? { ...written[0], id, at, text: written[1], ...(undelivered && { undelivered }) }
    : { ...written, id, at };
  return { ...where, message };
};
