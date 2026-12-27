// GitHub Copilot CLI's session logs: `<COPILOT_HOME>/session-state/<id>/events.jsonl`, one event
// per line, each `{type, data, id, parentId, timestamp}`, plus `agentId` on a subagent's events and
// `checkpoint: true` on a replay copy that a rotated journal's new head starts with.
//
// Source: the event schema the CLI ships (1.0.117, `copilot-sdk/generated/session-events.d.ts`),
// its bundle (`cli-main.js`: how a fork copies a session) and the events of a real session.
//
// Tokens come from `session.usage_record`, one per model call, compactions' included: `inputTokens`
// holds what was read from and written to the cache. `assistant.usage` carries the same numbers but
// is never written to disk. `session.shutdown` repeats the session's totals and
// `session.usage_checkpoint` holds none, so neither is read. A fork copies its source's events
// behind a new `session.start`; the copied usage records keep the source's id in
// `accounting.sourceSessionId`, and every copied event is older than that start, so none counts.
import {
  activeGap,
  threadHash,
  toolName,
  type Fact,
  type Place,
  type TranscriptFormat,
  isRecord,
} from "@loadsheet/kit";
import type { Day, Thread } from "@loadsheet/schema";
import { mcpToolName, SKILL_NAME } from "./claude-code-names.ts";
import { jsonRecord, stringOf } from "./json.ts";
import {
  count,
  instantOf,
  modelIdOf,
  projectOfCwd,
  sessionStart,
  tokensOf,
  turnEnd,
  turnFact,
  turnStart,
} from "./store-facts.ts";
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

/** What the reader remembers within one events file: numbers, days and hashes only. */
export interface CopilotState {
  day?: Day;
  via?: string;
  project?: string;
  /** The session's id as `threadHash` gives it. */
  threadId?: string;
  /** When the session (or the fork) started, in epoch milliseconds: older events are copies. */
  since?: number;
  /** The last model call's time per conversation: `main` or a subagent's hashed id. */
  at: Record<string, number>;
  tokens: boolean;
  listed: boolean;
  /** The conversations that have compacted: `main` or a subagent's hashed id. */
  compacted: string[];
  manualCompaction: boolean;
  /** The built-in and MCP tool names the session's tool baselines offered the model. */
  tools: string[];
  /** The open turn: the UTC day it started, its start, its last model turn's end. */
  turn?: { day: Day; start: number; end?: number; subagents: boolean };
}

const VIA = "cli";
const VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u;
const MAX_TOOLS = 512;
const SKILLS_OPEN = "<available_skills>\n";
const SKILLS_CLOSE = "</available_skills>";
const BY_NAME = "Additional skills available (invoke by name): ";

const thread = (event: Record<string, unknown>): Thread =>
  typeof event.agentId === "string" && event.agentId ? "subagent" : "main";

/** Which conversation an event is in: `main`, or its subagent's id hashed. */
const conversation = (event: Record<string, unknown>) =>
  thread(event) === "main" ? "main" : threadHash(String(event.agentId));

const SKILL_OPEN = "<skill>\n  <name>";
const SKILL_NAME_CLOSE = "</name>\n";
const SKILL_CLOSE = "</skill>\n";

/**
 * The skills `<available_skills>` lists, each with the characters it takes: a whole `<skill>`
 * entry and its newline, or, past the listing's budget, the name and the `, ` after it.
 */
const skillListing = (text: string): { name: string; chars: number; bare: boolean }[] => {
  const start = text.indexOf(SKILLS_OPEN);
  if (start === -1) return [];
  const end = text.indexOf(SKILLS_CLOSE, start);
  if (end === -1) return [];
  const body = text.slice(start + SKILLS_OPEN.length, end);
  const found: { name: string; chars: number; bare: boolean }[] = [];
  let pos = 0;
  while (pos < body.length) {
    const open = body.indexOf(SKILL_OPEN, pos);
    if (open === -1) break;
    const nameStart = open + SKILL_OPEN.length;
    let i = nameStart;
    while (i < body.length) {
      const ch = body.charCodeAt(i);
      if (ch === 60 || ch === 10) break;
      i += 1;
    }
    if (!body.startsWith(SKILL_NAME_CLOSE, i)) {
      pos = i;
      continue;
    }
    const close = body.indexOf(SKILL_CLOSE, i + SKILL_NAME_CLOSE.length);
    if (close === -1) break;
    const blockEnd = close + SKILL_CLOSE.length;
    found.push({ name: body.slice(nameStart, i), chars: blockEnd - open, bare: false });
    pos = blockEnd;
  }
  const tail = body.split("\n").find((line) => line.startsWith(BY_NAME));
  if (tail !== undefined) {
    const names = tail.slice(BY_NAME.length).split(", ");
    names.forEach((name, index) =>
      found.push({
        name,
        chars: name.length + (index === 0 ? BY_NAME.length : 2),
        bare: true,
      }),
    );
  }
  return found.filter(({ name }) => SKILL_NAME.test(name));
};

/** A tool call's name: `mcp:<server>` for an MCP tool, a built-in's own name, else `other`. */
const callTool = (data: Record<string, unknown>, state: CopilotState) => {
  const server = stringOf(data.mcpConfigServerName) ?? stringOf(data.mcpServerName);
  if (server !== undefined) return toolName(server ? `mcp:${mcpToolName(server)}` : undefined);
  const name = stringOf(data.toolName);
  return name !== undefined && state.tools.includes(name) ? toolName(name) : "other";
};

/** The open turn, closed: timed when a model turn ended in it, interrupted when the user stopped it. */
const closeTurn = (state: CopilotState, interrupted: boolean): Fact[] => {
  const turn = state.turn;
  if (turn === undefined || state.via === undefined) return [];
  state.turn = undefined;
  if (turn.end === undefined && !interrupted) return [];
  const ended = turnEnd(turn.start, turn.end, interrupted);
  return [turnFact(turn.day, state.via, state.project ?? "unknown", ended)];
};

/** An event in an open session, as the handlers below read it. */
interface InSession {
  event: Record<string, unknown>;
  data: Record<string, unknown>;
  moment: NonNullable<ReturnType<typeof instantOf>>;
  day: Day;
  via: string;
  project: string;
  on: Thread;
}

/** `session.start`: the session's day, folder and thread, counted unless a journal replays it. */
const sessionStarted = (
  event: Record<string, unknown>,
  data: Record<string, unknown>,
  moment: ReturnType<typeof instantOf>,
  state: CopilotState,
  place: Place | undefined,
): Fact[] => {
  if (state.day !== undefined) return [];
  const started = instantOf(data.startTime) ?? moment;
  const id = stringOf(data.sessionId);
  if (started === undefined || !id) return [];
  const context = isRecord(data.context) ? data.context : {};
  state.day = started.day;
  state.via = VIA;
  state.since = started.ms;
  state.threadId = threadHash(id);
  state.project = projectOfCwd(context.cwd, place);
  // A rotated journal's head replays the start it continues; the archive counts the session.
  if (event.checkpoint === true) return [];
  const version = stringOf(data.copilotVersion);
  const known = version && VERSION.test(version) ? version : undefined;
  return sessionStart(started.day, VIA, state.project, known);
};

/** `session.usage_record`: one model call's tokens, and the session's first prompt and window. */
const usageRecorded = (
  state: CopilotState,
  { event, data, moment, day, via, project, on }: InSession,
): Fact[] => {
  const usage = isRecord(data.usage) ? data.usage : undefined;
  if (usage === undefined) return [];
  const accounting = isRecord(usage.accounting) ? usage.accounting : {};
  const source = stringOf(accounting.sourceSessionId);
  if (source !== undefined && threadHash(source) !== state.threadId) return [];
  const tokens = tokensOf({
    input: count(usage.inputTokens),
    cacheRead: count(usage.cacheReadTokens),
    cacheWrite: count(usage.cacheWriteTokens),
    output: count(usage.outputTokens),
    reasoning: count(usage.reasoningTokens),
  });
  const key = conversation(event);
  const active = activeGap(state.at[key], moment.ms);
  if (state.at[key] === undefined || moment.ms > state.at[key]) state.at[key] = moment.ms;
  const facts: Fact[] = [
    {
      type: "usage-tokens",
      day: moment.day,
      via,
      project,
      thread: on,
      model: modelIdOf(usage.model) ?? "unknown",
      ...tokens,
      activeSeconds: active,
      ...(state.threadId ? { threadId: state.threadId } : {}),
    },
    { type: "usage-hour", day: moment.day, hour: moment.hour, thread: on, requests: 1 },
  ];
  if (!state.tokens && on === "main" && count(usage.inputTokens) > 0) {
    state.tokens = true;
    facts.push({ type: "tokens", day, via, tokens: count(usage.inputTokens) });
    const window = count(usage.maxPromptTokens);
    if (window > 0) facts.push({ type: "window", day, via, tokens: window });
  }
  return facts;
};

/** `system.message`: the main thread's first skill listing. */
const skillsListed = (state: CopilotState, { data, day, via, on }: InSession): Fact[] => {
  if (state.listed || on !== "main" || data.role !== "system") return [];
  const content = stringOf(data.content);
  if (content === undefined || !content.includes(SKILLS_OPEN)) return [];
  state.listed = true;
  const seen = new Set<string>();
  return skillListing(content).flatMap(({ name, chars, bare }): Fact[] => {
    if (seen.has(name)) return [];
    seen.add(name);
    return [{ type: "listed", day, via, item: `skill:${name}`, chars, bare }];
  });
};

/** `skill.invoked`: a skill the user or the model invoked. */
const skillInvoked = ({ data, day, via, project, on }: InSession): Fact[] => {
  const by =
    data.trigger === "user-invoked"
      ? "user"
      : data.trigger === "agent-invoked"
        ? "model"
        : undefined;
  const name = stringOf(data.name);
  const plugin = stringOf(data.pluginName);
  if (by === undefined || !name) return [];
  const qualified = plugin ? `${plugin}:${name}` : name;
  if (!SKILL_NAME.test(qualified)) return [];
  const item = `skill:${qualified}`;
  return [
    { type: "used", day, via, item, by },
    { type: "usage-skill", day, via, project, thread: on, item },
  ];
};

const compactedSets = new WeakMap<string[], Set<string>>();

const compactedSetOf = (compacted: string[]): Set<string> => {
  let set = compactedSets.get(compacted);
  if (set === undefined || set.size !== compacted.length) {
    set = new Set(compacted);
    compactedSets.set(compacted, set);
  }
  return set;
};

/** `session.compaction_complete`: a compaction, and whether it was its conversation's first. */
const compactionCompleted = (
  state: CopilotState,
  { event, data, day, via, project, on }: InSession,
): Fact[] => {
  if (data.success !== true) return [];
  const key = conversation(event);
  const seen = compactedSetOf(state.compacted);
  const first = !seen.has(key);
  if (first) {
    seen.add(key);
    state.compacted.push(key);
  }
  return [
    {
      type: "compaction",
      day,
      via,
      project,
      thread: on,
      manual: state.manualCompaction,
      first,
    },
  ];
};

const EVENTS = [
  "session.start",
  "session.usage_record",
  "system.message",
  "session.tool_baseline",
  "user.message",
  "assistant.turn_end",
  "abort",
  "tool.execution_start",
  "skill.invoked",
  "subagent.started",
  "session.compaction_start",
  "session.compaction_complete",
  "session.shutdown",
] as const;

const HEAD_BYTES = 512;

/** Top-level `type` when it is a plain string before the first nested object or array. */
const readEventType = (bytes: Uint8Array): string | undefined => {
  let at = skipSpace(bytes, 0);
  if (bytes[at] !== OPEN) return undefined;
  for (;;) {
    at = skipSpace(bytes, at + 1);
    const keyEnd = plainEnd(bytes, at);
    if (keyEnd === -1) return undefined;
    const key = at;
    at = skipSpace(bytes, keyEnd + 1);
    if (bytes[at] !== COLON) return undefined;
    at = skipSpace(bytes, at + 1);
    const first = bytes[at];
    if (first === OPEN || first === BRACKET || at >= bytes.length) return undefined;
    if (first === QUOTE) {
      if (isToken(bytes, key, keyEnd, "type")) {
        const close = plainEnd(bytes, at);
        return close === -1 ? undefined : tokenIn(bytes, at, close, EVENTS);
      }
      const close = stringEnd(bytes, at);
      if (close === -1) return undefined;
      at = close + 1;
    } else {
      if (isToken(bytes, key, keyEnd, "type")) return undefined;
      at = scalarEnd(bytes, at);
      if (at === bytes.length) return undefined;
    }
    at = skipSpace(bytes, at);
    if (bytes[at] !== COMMA) return undefined;
  }
};

/**
 * Copilot CLI's `events.jsonl`. `session.start` opens a session; `system.message` holds its
 * skill listing; `skill.invoked` says who invoked a skill; `session.usage_record` holds each model
 * call's tokens. A turn is a prompt the user typed (`user.message` with no `source`): it is timed
 * from the prompt to its last `assistant.turn_end`, when the next prompt or the session's end
 * closes it, and interrupted by an `abort`. Tool calls count under the names the session's
 * `session.tool_baseline` offered, an MCP server's as `mcp:<server>`.
 */
export const copilotTranscripts: TranscriptFormat<CopilotState> = {
  markers: ["}"],
  skip(line, state) {
    const type = readEventType(line.bytes.subarray(0, HEAD_BYTES));
    return type !== undefined && (type === OTHER || (state.listed && type === "system.message"));
  },
  quick(line, state) {
    if (line.length < 4096 || !line.slice(0, 64).startsWith('{"type":"tool.execution_start"'))
      return undefined;
    // Validate the entire event without UTF-8 decoding its arguments. Only the
    // timestamp and tool names need their actual characters for this event.
    const event = jsonRecord(line.slice(0));
    if (!event || !isRecord(event.data)) return [];
    if (event.type !== "tool.execution_start") return undefined;
    const { toolName, mcpConfigServerName, mcpServerName } = event.data;
    for (const field of [event.timestamp, toolName, mcpConfigServerName, mcpServerName]) {
      if (typeof field === "string" && /[^\x20-\x7e]/u.test(field)) return undefined;
    }
    return eventFacts(event, state);
  },
  freshInitialState: true,
  initial: () => ({
    at: {},
    tokens: false,
    listed: false,
    compacted: [],
    manualCompaction: false,
    tools: [],
  }),
  parse(line, state, place) {
    return eventFacts(jsonRecord(line), state, place);
  },
};

const eventFacts = (
  event: Record<string, unknown> | undefined,
  state: CopilotState,
  place?: Place,
): Fact[] => {
  if (!event || !isRecord(event.data) || event.ephemeral === true) return [];
  const { type, data } = event;
  const moment = instantOf(event.timestamp);

  if (type === "session.start") return sessionStarted(event, data, moment, state, place);
  const { day, via } = state;
  if (day === undefined || via === undefined || event.checkpoint === true) return [];
  // A fork's copy of its source's history, all of it older than the fork's start.
  if (moment === undefined || (state.since !== undefined && moment.ms < state.since)) return [];
  const project = state.project ?? "unknown";
  const on = thread(event);
  const inSession: InSession = { event, data, moment, day, via, project, on };

  if (type === "session.usage_record") return usageRecorded(state, inSession);
  if (type === "system.message") return skillsListed(state, inSession);
  if (type === "skill.invoked") return skillInvoked(inSession);
  if (type === "session.compaction_complete") return compactionCompleted(state, inSession);

  if (type === "session.tool_baseline") {
    const tools = Array.isArray(data.tools) ? data.tools : [];
    for (const tool of tools) {
      const name = isRecord(tool) ? stringOf(tool.name) : undefined;
      if (name && state.tools.length < MAX_TOOLS && !state.tools.includes(name)) {
        state.tools.push(name);
      }
    }
    return [];
  }

  if (type === "user.message") {
    if (on !== "main" || data.source !== undefined || data.isAutopilotContinuation === true) {
      return [];
    }
    const facts = closeTurn(state, false);
    state.turn = { day: moment.day, start: moment.ms, subagents: false };
    facts.push(...turnStart(moment, via, project));
    return facts;
  }

  if (type === "assistant.turn_end") {
    if (on === "main" && state.turn !== undefined) state.turn.end = moment.ms;
    return [];
  }

  if (type === "abort") return on === "main" ? closeTurn(state, true) : [];
  if (type === "session.shutdown") return closeTurn(state, false);

  if (type === "tool.execution_start") {
    const facts: Fact[] = [
      { type: "usage-tool", day: moment.day, thread: on, tool: callTool(data, state) },
    ];
    if (on === "main" && state.turn !== undefined) {
      facts.push(turnFact(state.turn.day, via, project, { toolCalls: 1 }));
    }
    return facts;
  }

  if (type === "subagent.started") {
    const facts: Fact[] = [{ type: "usage-session", day, via, project, thread: "subagent" }];
    if (on === "main" && state.turn !== undefined && !state.turn.subagents) {
      state.turn.subagents = true;
      facts.push(turnFact(state.turn.day, via, project, { withSubagents: 1 }));
    }
    return facts;
  }

  if (type === "session.compaction_start") {
    state.manualCompaction = data.trigger === "manual";
    return [];
  }

  return [];
};
