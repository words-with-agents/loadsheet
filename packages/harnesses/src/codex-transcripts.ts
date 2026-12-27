import type { LineBytes, Place, TranscriptFormat } from "@loadsheet/kit";
import { agentLocations } from "whohosts/paths";
import {
  type LineRead,
  eventMsg,
  responseMessage,
  sessionMeta,
  toolCall,
  worldState,
} from "./codex-transcripts/lines.ts";
import { CODE_TOOL, MODEL, isCall } from "./codex-transcripts/listing.ts";
import { HEAD_BYTES, readHead, skip } from "./codex-transcripts/skip.ts";
import { compaction } from "./codex-transcripts/usage.ts";
import { jsonRecord, recordOf } from "./json.ts";
import {
  nextUnicode,
  projectRecord,
  members,
  optionalAscii,
  skipSpace,
  unproven,
  valueEnd,
} from "./json-bytes.ts";
import { OPEN, QUOTE, isToken } from "./transcript-usage.ts";
export {
  CODEX_INSTRUCTIONS,
  SPAWN_AGENT,
  codexVia,
  isSpawnAgent,
  texts,
} from "./codex-transcripts/listing.ts";
export { requestOf } from "./codex-transcripts/skip.ts";
export { codexSession, endsCopy, recordsTurnErrors, taskEnded } from "./codex-transcripts/usage.ts";

const USER_IMAGE = {
  type: true,
  timestamp: true,
  ordinal: true,
  metadata: { inherited_user_message: true },
  payload: {
    type: true,
    role: true,
    id: true,
    call_id: true,
    content: [{ type: true, text: true }],
  },
} as const;

export const readUserImage = (line: LineBytes) => {
  if (!line.includes("input_image")) return undefined;
  const entry = projectRecord(line, USER_IMAGE);
  const payload = recordOf(entry?.payload);
  if (entry?.type === "response_item" && payload?.type === "message" && payload.role === "user")
    return { ...entry, timestamp: entry.timestamp, payload };
};

const mayContainSkillMd = (line: LineBytes): boolean => {
  if (line.includes("SKILL.md")) return true;
  const { bytes } = line;
  for (let at = nextUnicode(bytes, 0); at !== -1; at = nextUnicode(bytes, at + 2)) {
    if (/^00(?:53|4[Bb9Cc]|2[Ee]|6[Dd4])$/u.test(line.slice(at + 2, at + 6))) return true;
  }
  return false;
};

const encoder = new TextEncoder();

/** The folders Codex keeps its rollouts under: its sessions, and the ones it archived. */
export const codexRoots = (place: Place): string[] => {
  const { home } = agentLocations("codex", place);
  return [`${home}/sessions`, `${home}/archived_sessions`];
};

/** The thread id in a rollout's name, `rollout-<YYYY-MM-DDTHH-MM-SS>-<thread id>.jsonl`. */
export const codexSessionId = (path: string): string | undefined =>
  /(?:^|\/)rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([^/]+?)\.jsonl(?:\.zst)?$/u.exec(path)?.[1];

/** What the Codex reader remembers within one transcript: names, flags, counters and hashes only. */
export interface CodexState {
  day?: string;
  via?: string;
  /** The first `session_meta` was read; later ones belong to the session a fork was copied from. */
  started: boolean;
  /** A fork or subagent whose copied history runs until its own first `task_started`. */
  copying: boolean;
  /**
   * When the session began, in whole seconds since the epoch. A copied `task_started` started
   * before it; the session's own first one starts at or after it. One that does not say when it
   * started counts as copied, which leaves a fork unmeasured sooner than measured as its parent.
   */
  since?: number;
  tokens: boolean;
  skills: boolean;
  instructions: boolean;
  mcp: boolean;
  /** Each listed skill: its name, a hash of its root, and a hash of its path in that root when not `<folder>/SKILL.md`. */
  listed: [name: string, root: string, rel?: string][];
  /** Listed MCP server names, as their namespace after `mcp__`. */
  servers: string[];
  /** MCP attempts in the current turn, by hashed call id. An execution event supplies the name. */
  mcpCalls?: Record<string, { tool: string; day: string; labelHash: string }>;
  /** Skills used in the current turn, by either side. */
  turn: string[];
  /** Whether the session is a subagent's conversation. */
  thread?: "main" | "subagent";
  /**
   * The thread its requests count in, as `threadHash` gives it: a subagent's is the thread at the
   * root of its tree, the one that opened it when the rollout names no root.
   */
  threadId?: string;
  nestedOpener?: string;
  /** A subagent's own conversation, as `threadHash` gives it; absent for a main one. */
  agent?: string;
  /** The project, as a usage Fact names it: `owner/repo`, `~/...`, an absolute path outside the home, or `unknown`. */
  project?: string;
  /** The model the latest `turn_context` named. */
  model?: string;
  /**
   * The thread's running token totals the latest `token_count` gave, as input, cached input, cache
   * write, output and reasoning: each request's tokens are the step from one to the next.
   */
  totals?: number[];
  /** The session compacted its context at least once. */
  compacted?: boolean;
  /**
   * The task running now, from its `task_started` to its `task_complete` or `turn_aborted`: the
   * UTC day it started on, whether it started a subagent yet, and whether its prompt was read.
   */
  task?: { day: string; subagents: boolean; prompted?: boolean };
  /** A prompt of the session's was one the user wrote. */
  spoke?: boolean;
  /** When the user's latest prompt was written, in whole seconds since the epoch. */
  prompt?: number;
  /** A prompt of the session's was one where the user yelled. */
  yelled?: boolean;
  /** The latest `token_count` said a rate limit was reached. */
  limited?: boolean;
  /** The epoch milliseconds of the session's latest request, for its active time. */
  at?: number;
}

const turnContext = (state: CodexState, model: unknown) => {
  state.turn = [];
  if (typeof model === "string" && MODEL.test(model)) state.model = model;
  return [];
};

/**
 * Codex's rollout JSONL (`~/.codex/sessions/**`). Each session opens with `session_meta`; its
 * listing is a developer message, or a `world_state` line in newer versions; a skill the user
 * mentions with `$name` comes in as a `<skill>` message; the model opens a skill by reading its
 * `SKILL.md` through a tool, since Codex has no Skill tool.
 *
 * Usage: each rollout is one conversation, a subagent's when its source says so. Its tokens are the
 * steps of `token_count`'s running totals, one Fact per step, by the model of the latest
 * `turn_context`. `token_usage_record` lines are not read: they repeat those steps, and are missing
 * from older rollouts. A fork or subagent first copies its parent's history, totals and
 * compactions included; none of the copy counts, only the steps after its own first task, as
 * ccusage skips a fork's replay.
 *
 * A turn is a task: `task_started` opens it, `task_complete` times it, `turn_aborted` marks it
 * interrupted, and the tool calls between them are its. Each tool call counts under its tool's
 * name, an MCP server's as `mcp:<server>`; `spawn_agent` starts a subagent. `token_count` also
 * carries the rate-limit windows' readings.
 */
export const codexTranscripts: TranscriptFormat<CodexState> = {
  threadFallback(state, listed) {
    const { threadId, nestedOpener } = state;
    if (threadId && nestedOpener && !listed.has(threadId))
      return { from: threadId, to: nestedOpener };
    return undefined;
  },
  markers: ["}", '"compacted"'],
  freshInitialState: true,
  initial: () => ({
    started: false,
    copying: false,
    tokens: false,
    skills: false,
    instructions: false,
    mcp: false,
    listed: [],
    servers: [],
    turn: [],
  }),
  skip,
  quick(line, state) {
    if (state.day === undefined || state.via === undefined) return undefined;
    if (line.length < 2048 && !line.includes('"compacted"')) return undefined;
    const { bytes } = line;
    const head = readHead(bytes.subarray(0, HEAD_BYTES));
    // A compaction's line holds the whole history it replaced, megabytes of it: avoid decoding it.
    if (head.type === "compacted") return compaction(state);
    if (line.length < 2048) return undefined;
    const isTurnCtx = head.type === "turn_context";
    const isCallItem =
      head.type === "response_item" &&
      !state.copying &&
      (head.payloadType === "function_call" || head.payloadType === "custom_tool_call");
    if (!isTurnCtx && !isCallItem) {
      if (head.type !== "response_item" || head.role !== "user") return undefined;
      const image = readUserImage(line);
      if (!image) return undefined;
      return responseMessage(
        { state, facts: [], day: state.day, via: state.via },
        image.payload,
        image.timestamp,
      );
    }

    let lineType: string | undefined;
    let timestamp: string | undefined;
    let hasPayload: true | undefined;
    let model: string | undefined;
    let payloadType: string | undefined;
    let payloadName: string | undefined;
    let callId: string | undefined;
    let payloadNamespace: string | undefined;

    try {
      const end = members(bytes, skipSpace(bytes, 0), (key, keyEnd, value) => {
        if (isToken(bytes, key, keyEnd, "payload")) {
          if (hasPayload) unproven();
          hasPayload = true;
          if (bytes[value] !== OPEN) return -1;
          return members(bytes, value, (inner, innerEnd, innerValue) => {
            const innerEndPos = valueEnd(bytes, innerValue);
            if (isTurnCtx) {
              if (isToken(bytes, inner, innerEnd, "model")) {
                model = optionalAscii(line, innerValue, innerEndPos);
              }
            } else if (isToken(bytes, inner, innerEnd, "type")) {
              payloadType = optionalAscii(line, innerValue, innerEndPos);
            } else if (isToken(bytes, inner, innerEnd, "name")) {
              payloadName = optionalAscii(line, innerValue, innerEndPos);
            } else if (isToken(bytes, inner, innerEnd, "call_id")) {
              callId = optionalAscii(line, innerValue, innerEndPos);
            } else if (isToken(bytes, inner, innerEnd, "namespace")) {
              payloadNamespace = optionalAscii(line, innerValue, innerEndPos);
            }
            return innerEndPos;
          });
        }
        const valueEndPos = valueEnd(bytes, value);
        if (isToken(bytes, key, keyEnd, "type")) {
          lineType = optionalAscii(line, value, valueEndPos);
          if (isTurnCtx ? lineType !== "turn_context" : lineType !== "response_item") return -1;
        } else if (isToken(bytes, key, keyEnd, "timestamp")) {
          if (bytes[value] === QUOTE) timestamp = optionalAscii(line, value, valueEndPos);
          else if (bytes[value] === 0x6e) timestamp = undefined;
          else unproven();
        }
        return valueEndPos;
      });
      if (end === -1 || skipSpace(bytes, end) !== bytes.length || !hasPayload) return undefined;
    } catch {
      return undefined;
    }

    if (isTurnCtx) {
      if (lineType !== "turn_context") return undefined;
      return turnContext(state, model);
    }
    if (lineType !== "response_item") return undefined;
    if (payloadType !== "function_call" && payloadType !== "custom_tool_call") return undefined;
    if (payloadName === CODE_TOOL) return undefined;
    if (payloadName !== "apply_patch" && state.listed.length > 0 && mayContainSkillMd(line))
      return undefined;
    const payload: Record<string, unknown> = { type: payloadType, call_id: callId };
    if (payloadName !== undefined) payload.name = payloadName;
    if (payloadNamespace !== undefined) payload.namespace = payloadNamespace;
    return toolCall(
      { state, facts: [], day: state.day, via: state.via },
      payloadType,
      payload,
      timestamp,
    );
  },
  parse(line, state, place) {
    const head = line.slice(0, HEAD_BYTES);
    if (head.includes('"compacted"') && readHead(encoder.encode(head)).type === "compacted")
      return compaction(state);
    // A line cut off mid-write counts nothing.
    const value = jsonRecord(line);
    if (value?.type === "compacted") return compaction(state);
    const payload = recordOf(value?.payload);
    if (!value || !payload) return [];
    if (value.type === "session_meta") return sessionMeta(payload, value.timestamp, state, place);
    if (state.day === undefined || state.via === undefined) return [];
    const read: LineRead = { state, facts: [], day: state.day, via: state.via };
    if (value.type === "world_state") return worldState(read, payload);
    if (value.type === "turn_context") return turnContext(state, payload.model);
    if (value.type === "event_msg") return eventMsg(read, payload, value.timestamp);
    if (value.type !== "response_item") return [];
    if (payload.type === "message") return responseMessage(read, payload, value.timestamp);
    if (typeof payload.type !== "string" || !isCall(payload.type) || state.copying) return [];
    return toolCall(read, payload.type, payload, value.timestamp);
  },
};
