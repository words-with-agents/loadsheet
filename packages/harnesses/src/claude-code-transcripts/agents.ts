// A request's tokens, and the subagents a session opens.
import { isRecord, threadHash, type Fact, type UsageTokensFact } from "@loadsheet/kit";
import type { Thread } from "@loadsheet/schema";
import { NAME } from "../claude-code-names.ts";
import { instantOf } from "../store-facts.ts";
import { activeSince, timelineAt } from "../transcript-usage.ts";
import type { ClaudeState } from "../claude-code-transcripts.ts";
import { type Json, MINUTE_MS, REWRITE_MINUTES, count, idHash } from "./records.ts";

// A transcript normally repeats one session id. Keep the raw id out of serialized state.
const sessions = new WeakMap<ClaudeState, { id: string; hash: string }>();
export const sessionHash = (state: ClaudeState, id: string): string => {
  const last = sessions.get(state);
  if (last?.id === id) return last.hash;
  const hash = threadHash(id);
  sessions.set(state, { id, hash });
  return hash;
};

// A single pending call is usually answered before the next one. Only count a map
// when a result leaves other calls outstanding, including on a JSON resume.
const pendingSizes = new WeakMap<object, number>();
let hasTrackedPending = false;

export const setPending = <V>(record: Record<string, V>, key: string, value: V): void => {
  const size = hasTrackedPending ? pendingSizes.get(record) : undefined;
  if (size !== undefined && !Object.hasOwn(record, key)) pendingSizes.set(record, size + 1);
  record[key] = value;
};

// Every caller has just looked up the answer's key in this record.
const deletePending = (record: Record<string, unknown>, key: string): boolean => {
  delete record[key];
  const size = hasTrackedPending ? pendingSizes.get(record) : undefined;
  if (size !== undefined) {
    if (size === 1) return true;
    pendingSizes.set(record, size - 1);
    return false;
  }
  for (const id in record) {
    if (Object.hasOwn(record, id)) {
      hasTrackedPending = true;
      pendingSizes.set(record, Object.keys(record).length);
      return false;
    }
  }
  return true;
};

/**
 * One request's tokens, from an assistant message's usage, dated by its line's time, with
 * the seconds of work since the conversation's previous request. Moves the state's last request
 * minute and time to it.
 */
export const usageTokens = (
  usage: Json,
  model: unknown,
  time: number,
  state: ClaudeState,
  thread: Thread,
  threadId: string | undefined,
  agent: string | undefined,
  requestDay = instantOf(time)?.day,
): UsageTokensFact => {
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const split = isRecord(usage.cache_creation) ? usage.cache_creation : {};
  const cacheWrite5m = count(split.ephemeral_5m_input_tokens);
  const modelName = typeof model === "string" && NAME.test(model) ? model : undefined;
  const details = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {};
  const day = requestDay ?? state.day!;
  let cacheRewrite = 0;
  let activeSeconds: number | undefined;
  if (!Number.isNaN(time)) {
    activeSeconds = activeSince(state, time);
    const minute = Math.floor(time / MINUTE_MS);
    if (state.minute !== undefined && modelName !== undefined && modelName === state.requestModel) {
      const gap = minute - state.minute;
      if (gap >= REWRITE_MINUTES[0] && gap < REWRITE_MINUTES[1]) cacheRewrite = cacheWrite5m;
    }
    // A line written out of order is not the request the next one follows.
    if (state.minute === undefined || minute >= state.minute) {
      state.minute = minute;
      state.requestModel = modelName;
    }
  } else {
    delete state.minute;
    state.requestModel = modelName;
  }
  return {
    type: "usage-tokens",
    day,
    via: state.via ?? "unknown",
    project: state.folder ?? "unknown",
    thread,
    model: modelName ?? "unknown",
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    reasoning: count(details.thinking_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite,
    cacheWrite5m,
    cacheWrite1h: count(split.ephemeral_1h_input_tokens),
    cacheRewrite,
    ...(activeSeconds === undefined ? {} : { activeSeconds }),
    ...(threadId === undefined ? {} : { threadId }),
    ...(agent === undefined ? {} : { agent }),
    ...timelineAt(time, thread, agent),
  };
};

/**
 * The type of the subagent an Agent or Task call's result names: the result's own `agentType`,
 * else the one its call asked for. Forgets the call either way.
 */
export const agentType = (
  message: unknown,
  result: Json,
  agentId: string,
  threadId: string,
  state: ClaudeState,
): Fact[] => {
  const content = isRecord(message) && Array.isArray(message.content) ? message.content : [];
  const block = content.find((each) => isRecord(each) && typeof each.tool_use_id === "string");
  const call =
    isRecord(block) && typeof block.tool_use_id === "string"
      ? idHash(block.tool_use_id)
      : undefined;
  const asked = call === undefined ? undefined : state.agents?.[call];
  if (call !== undefined && state.agents && asked !== undefined) {
    if (deletePending(state.agents, call)) delete state.agents;
  }
  const named = typeof result.agentType === "string" ? result.agentType.trim() : asked;
  if (named === undefined || !NAME.test(named)) return [];
  return [
    {
      type: "usage-agent",
      threadId,
      agent: threadHash(agentId),
      agentType: named,
    },
  ];
};

/**
 * How the result of an Agent call a subagent made names the subagent it opened: a line Claude Code
 * writes after a finished answer, or the header it writes when launching in the background.
 * Only the id is read.
 */
const OPENED =
  /(?:^|\n)agentId: ([A-Za-z0-9_-]{1,64}) \(for resuming to continue this agent's work if needed\)\r?\n\s*<usage>\s*total_tokens: \d+\s+tool_uses: \d+\s+duration_ms: \d+\s*<\/usage>\s*$/u;
const SEND_MESSAGE_OPENED =
  /^\s*agentId: ([A-Za-z0-9_-]{1,64}) \(use SendMessage with to: '\1'(?:, summary: '<5-10 word recap>')? to continue this agent\)\s*<usage>\s*(?:total_tokens|subagent_tokens): \d+\s+tool_uses: \d+\s+duration_ms: \d+\s*<\/usage>\s*$/u;
export const RESUME_HINT_TOKEN = "<usage>";
export const ASYNC_LAUNCH_TOKEN = "Async agent launched successfully.";
const ASYNC_OPENED =
  /^Async agent launched successfully\.(?: \(This tool result is internal metadata[^\r\n]*\))?\r?\nagentId: ([A-Za-z0-9_-]{1,64}) \(internal ID - do not mention to user\.[^\r\n]*\)(?=\r?\n|$)/u;

export const AGENT_SIDECAR =
  /(?:^|[/\\])([^/\\]+)[/\\]subagents[/\\]agent-([A-Za-z0-9_-]{1,64})\.jsonl(?:\.zst)?$/u;
export const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/u;

/** Completion metadata ends the result; a launch is the entire result, not an answer block. */
const openedAgentId = (content: unknown) => {
  const blocks = Array.isArray(content) ? content : undefined;
  const last = blocks?.at(-1);
  const text =
    typeof content === "string"
      ? content
      : isRecord(last) && last.type === "text" && typeof last.text === "string"
        ? last.text
        : undefined;
  if (text === undefined) return undefined;
  const completed = OPENED.exec(text)?.[1] ?? SEND_MESSAGE_OPENED.exec(text)?.[1];
  if (completed !== undefined) return completed;
  if (blocks === undefined || blocks.length === 1) return ASYNC_OPENED.exec(text)?.[1];
  return undefined;
};

/**
 * The subagents a subagent opened, from the results of its own Agent or Task calls: each with the
 * type its call asked for and `parent`, the subagent whose transcript this is. Such a result has no
 * `toolUseResult`, so its text names the one opened; a result of any other call is not read.
 * Forgets each call whose result names one.
 */
export const openedAgents = (
  message: unknown,
  threadId: string,
  parent: string,
  state: ClaudeState,
): Fact[] => {
  const facts: Fact[] = [];
  const content = isRecord(message) && Array.isArray(message.content) ? message.content : [];
  for (const block of content) {
    if (
      !isRecord(block) ||
      block.type !== "tool_result" ||
      block.is_error === true ||
      typeof block.tool_use_id !== "string" ||
      !state.agents
    )
      continue;
    const call = idHash(block.tool_use_id);
    const asked = state.agents[call];
    if (asked === undefined) continue;
    const opened = openedAgentId(block.content);
    if (opened === undefined) continue;
    if (deletePending(state.agents, call)) delete state.agents;
    const agent = threadHash(opened);
    if (agent === parent) continue;
    facts.push({
      type: "usage-agent",
      threadId,
      agent,
      ...(asked ? { agentType: asked } : {}),
      parent,
    });
  }
  return facts;
};

/**
 * The MCP label of each call to a tool no listing named, by the hash of its id. It stays out of
 * the state the cache keeps until a result shows the tool ran.
 */
const unlisted = new WeakMap<ClaudeState, Map<string, string>>();

export const forkState = (state: ClaudeState): ClaudeState => {
  const fork = structuredClone(state);
  const pending = unlisted.get(state);
  if (pending?.size) unlisted.set(fork, new Map(pending));
  return fork;
};

export const unlistedCall = (state: ClaudeState, id: string, label: string): void => {
  const calls = unlisted.get(state) ?? new Map<string, string>();
  unlisted.set(state, calls.set(id, label));
};

/** Thrown when a resumed read answers an unlisted MCP call whose name is only known from byte 0. */
const REPLAY_NEEDED = new Error("needs replay");

/**
 * Retires the call a result answers, by the hash of its id: counts an error against the call's
 * cell, and names the MCP tool that ran. Drops `state.calls` once it is empty.
 */
export const answered = (state: ClaudeState, id: string, error: boolean, facts: Fact[]): void => {
  const calls = state.calls;
  const call = calls?.[id];
  if (!call) return;
  const { needsReplay, ...pending } = call;
  const named = unlisted.get(state)?.get(id);
  if (!error && needsReplay && named === undefined) throw REPLAY_NEEDED;
  if (deletePending(calls, id)) delete state.calls;
  unlisted.get(state)?.delete(id);
  if (error) facts.push({ type: "usage-tool", ...pending, calls: 0, errors: 1 });
  else if (named !== undefined) {
    // A tool that ran is registered under its name, though no listing named it, as for the
    // tools a session loads up front.
    (state.listedMcpTools ??= {})[named] = true;
    facts.push({ type: "usage-tool", ...pending, calls: 0, named });
  }
};

/** Retire all answered calls; count errors against the original call's cell, and name the MCP tools that ran. */
export const toolResults = (record: Json, state: ClaudeState): Fact[] => {
  const content =
    isRecord(record.message) && Array.isArray(record.message.content) ? record.message.content : [];
  const facts: Fact[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string")
      continue;
    answered(state, idHash(block.tool_use_id), block.is_error === true, facts);
  }
  return facts;
};
