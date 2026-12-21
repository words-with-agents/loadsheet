// Claude Code's transcript as a `Session`. A request is written as one line per content block,
// each with the message's usage, so the last line of a message id carries the request's tokens.
import { isRecord, wakeKind } from "@loadsheet/kit";
import type { Thread } from "@loadsheet/schema";
import { textOf } from "../claude-code-transcripts/messages.ts";
import {
  SYNTHETIC_MODEL,
  count,
  notPrompt,
  stopsTurn,
  userText,
} from "../claude-code-transcripts/records.ts";
import { stringOf } from "../json.ts";
import {
  addUsage,
  jsonLines,
  type Session,
  type SessionError,
  type SessionModelUsage,
  type SessionStep,
  type SessionToolCall,
  type SessionUsage,
} from "./session.ts";

const tokensOf = (usage: Record<string, unknown>): SessionUsage => {
  const details = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {};
  return {
    input: count(usage.input_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    output: count(usage.output_tokens),
    reasoning: count(details.thinking_tokens),
  };
};

const queuedPrompt = (attachment: unknown): { text: string } | undefined => {
  if (
    !isRecord(attachment) ||
    attachment.type !== "queued_command" ||
    attachment.commandMode === "task-notification"
  )
    return undefined;
  const message = { content: attachment.prompt };
  if (notPrompt({ message, isMeta: attachment.isMeta, origin: attachment.origin }) !== undefined) {
    return undefined;
  }
  const first = userText(message);
  if (first !== undefined && wakeKind(first) !== undefined) return undefined;
  return { text: textOf(message.content) };
};

/** One Claude Code transcript file's text, read into a session. Unmarked fork copies cannot be distinguished. */
export const readClaudeCodeSession = (text: string): Session => {
  const { records, unread } = jsonLines(text);
  const session: Session = {
    harness: "claude-code",
    thread: "main",
    models: [],
    steps: [],
    usage: [],
    unreadLines: unread,
  };
  const calls = new Map<string, SessionToolCall>();
  const requests = new Map<
    string,
    { place: Pick<SessionModelUsage, "model" | "thread" | "agent">; tokens: SessionUsage }
  >();
  let main = false;
  let subagent = false;
  for (const record of records) {
    if (isRecord(record.forkedFrom)) continue;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
    if (!Number.isNaN(at)) {
      session.startedAt ??= at;
      session.endedAt = at;
    }
    session.id ??= stringOf(record.sessionId);
    session.cwd ??= stringOf(record.cwd);
    session.version ??= stringOf(record.version);
    const queued = record.type === "attachment" ? queuedPrompt(record.attachment) : undefined;
    if (record.type !== "user" && record.type !== "assistant" && queued === undefined) continue;
    const thread: Thread = record.isSidechain === true ? "subagent" : "main";
    if (thread === "main") main = true;
    else subagent = true;
    const agent = thread === "subagent" ? stringOf(record.agentId) : undefined;
    const place = {
      ...(Number.isNaN(at) ? {} : { at }),
      thread,
      ...(agent === undefined ? {} : { agent }),
    };
    if (queued !== undefined) {
      if (queued.text.trim()) session.steps.push({ ...place, type: "user", text: queued.text });
      if (thread === "main") delete session.error;
      continue;
    }
    const message = isRecord(record.message) ? record.message : {};
    const content = Array.isArray(message.content) ? message.content : [];
    if (record.type === "user") {
      const results = content.filter((block) => isRecord(block) && block.type === "tool_result");
      for (const block of results) {
        const call = calls.get(stringOf(block.tool_use_id) ?? "");
        if (call === undefined) continue;
        call.output = block.content;
        if (results.length === 1 && record.toolUseResult !== undefined) {
          call.details = record.toolUseResult;
        }
        if (block.is_error === true) call.failed = true;
        if (!Number.isNaN(at)) call.endedAt = at;
      }
      if (notPrompt(record) === undefined) {
        const prompt = textOf(message.content);
        if (prompt.trim()) session.steps.push({ ...place, type: "user", text: prompt });
        if (thread === "main") delete session.error;
      } else if (thread === "main" && stopsTurn(record)) {
        session.error = { kind: "aborted" };
      }
      continue;
    }
    const model = stringOf(message.model);
    const failed = record.isApiErrorMessage === true;
    const id = stringOf(message.id);
    if (model !== undefined && model !== SYNTHETIC_MODEL && !session.models.includes(model)) {
      session.models.push(model);
    }
    if (id !== undefined && isRecord(message.usage) && model !== SYNTHETIC_MODEL) {
      requests.set(id, {
        place: { model: model ?? "unknown", thread, ...(agent === undefined ? {} : { agent }) },
        tokens: tokensOf(message.usage),
      });
    }
    if (thread === "main") {
      let error: SessionError | undefined;
      if (failed) error = { kind: "error", message: userText(message) };
      else if (message.stop_reason === "refusal") error = { kind: "refused" };
      if (error !== undefined) session.error = error;
      else if (model !== SYNTHETIC_MODEL) delete session.error;
    }
    if (model === SYNTHETIC_MODEL) continue;
    for (const block of content) {
      if (!isRecord(block)) continue;
      const step = stepOf(block, id, place, failed);
      if (step === undefined) continue;
      session.steps.push(step);
      if (step.type === "tool" && step.id !== undefined) calls.set(step.id, step);
    }
  }
  if (subagent && !main) session.thread = "subagent";
  for (const { place, tokens } of requests.values()) addUsage(session.usage, place, tokens);
  return session;
};

const stepOf = (
  block: Record<string, unknown>,
  id: string | undefined,
  place: Pick<SessionToolCall, "at" | "thread" | "agent">,
  failed: boolean,
): SessionStep | undefined => {
  const text = stringOf(block.type === "thinking" ? block.thinking : block.text);
  if (block.type === "tool_use") {
    const callId = stringOf(block.id);
    return {
      ...place,
      type: "tool",
      ...(callId === undefined ? {} : { id: callId }),
      name: stringOf(block.name) ?? "tool",
      input: block.input,
    };
  }
  if (!text?.trim() || failed || (block.type !== "text" && block.type !== "thinking"))
    return undefined;
  return {
    ...place,
    type: block.type === "thinking" ? "reasoning" : "assistant",
    ...(id === undefined ? {} : { id }),
    text,
  };
};
