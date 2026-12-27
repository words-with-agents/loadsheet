// How Claude Code's JSONL transcript lines become Facts. Line shapes were read from Claude Code
// 2.1 transcripts: `attachment` lines carry what a session listed, `assistant` lines the model's
// tool calls and usage, `user` lines slash commands, `system` lines compactions, `custom-title`
// and `ai-title` lines the conversation's title.
import {
  threadHash,
  threadTitle,
  type Fact,
  type TranscriptFormat,
  isRecord,
} from "@loadsheet/kit";
import type { Day, Id, Thread } from "@loadsheet/schema";
import { NAME } from "./claude-code-names.ts";
import { jsonRecord, parseJson } from "./json.ts";
import { projectOfCwd } from "./path.ts";
import {
  sessionHash,
  AGENT_ID,
  AGENT_SIDECAR,
  forkState,
} from "./claude-code-transcripts/agents.ts";
import {
  type LineRead,
  listed,
  readAssistant,
  readAttachment,
  readSystem,
  readUser,
} from "./claude-code-transcripts/lines.ts";
import { momentOf, parent } from "./claude-code-transcripts/records.ts";
import { quickClaude } from "./claude-code-transcripts/results.ts";
import { AI_TITLE, CUSTOM_TITLE, skip } from "./claude-code-transcripts/skip.ts";
export {
  instructionName,
  notPrompt,
  stopsTurn,
  userText,
} from "./claude-code-transcripts/records.ts";

/**
 * What one transcript remembers between lines: the session's day, entrypoint and version, which
 * items it has listed, and names only. Plain JSON, saved in the cache.
 */
export interface ClaudeState {
  day?: Day;
  via?: string;
  version?: string;
  /** The session Fact was emitted. */
  started: boolean;
  /** The tokens Fact was emitted. */
  tokens: boolean;
  /** Ids already listed by this session. */
  listed: Record<Id, true>;
  /** Subagent types the session lists as built in. */
  builtIn: Record<string, true>;
  /** MCP servers seen in this turn's attachments, and their characters, until the turn starts. */
  mcp: Record<string, number>;
  knownMcp?: Partial<Record<Id, true>>;
  /** MCP tool labels a `deferred_tools_delta` listed or a call ran, so later calls count by their name. */
  listedMcpTools?: Record<string, true>;
  /** Project instruction ids seen in this turn's attachments, and their characters, likewise. */
  project: Record<Id, number>;
  /** A slash command whose expansion the next line should carry. */
  command?: string;
  /**
   * The folder the transcript started in, keyed as the Files keys paths (`~/...` under the home),
   * or `unknown`. Set with `day`.
   */
  folder?: string;
  /**
   * A hash of the message id of the last request counted. Claude Code writes one line per content
   * block, each with the message's usage, so a line with the same id repeats a request.
   */
  last?: string;
  /** The UTC minute, since the epoch, of the last request counted. */
  minute?: number;
  /** The epoch milliseconds of the conversation's latest request, for its active time. */
  at?: number;
  requestModel?: string;
  /** The conversation compacted at least once. */
  compacted?: boolean;
  /** Each thread's turn in progress, from its prompt on. */
  open?: Partial<Record<Thread, OpenTurn>>;
  /** A rate limit was hit and no request has gone through since. */
  limited?: boolean;
  /** The user named the conversation, so the title Claude Code wrote for it no longer counts. */
  named?: boolean;
  /** The thread of the file's first readable line, the one its `usage-session` counted. */
  session?: Thread;
  /** The threads with a prompt the user wrote, counted once each. */
  spoke?: Partial<Record<Thread, true>>;
  /** The threads with a prompt where the user yelled, counted once each. */
  yelled?: Partial<Record<Thread, true>>;
  /**
   * The type of each subagent started and not yet answered, by a hash of its tool call's id; an
   * empty one for a subagent's own call that named a type that is no plain name.
   */
  agents?: Record<string, string>;
  /** Unanswered calls keyed by a hash of their id. */
  calls?: Record<
    string,
    Pick<
      Extract<Fact, { type: "usage-tool" }>,
      "day" | "thread" | "agent" | "tool" | "threadTool"
    > & { threadId: string; needsReplay?: true }
  >;
  /** When the user last prompted the main conversation, in whole seconds since the epoch. */
  since?: number;
}

/** A turn in progress: what its later lines add to. */
export interface OpenTurn {
  /** The UTC day the turn started, which its counters are keyed by. */
  day: Day;
  /** When its latest line counted was written, in ms since the epoch; absent when the prompt said no time. */
  end?: number;
  timed: boolean;
  /** How long it has run so far, in ms; absent until it is timed. */
  ms?: number;
  subagents: boolean;
}

const isAgentIdChar = (code: number): boolean =>
  (code >= 48 && code <= 57) ||
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95 ||
  code === 45;

/** Zero-regex equivalent of `AGENT_SIDECAR` matching + `.jsonl(.zst)` -> `.meta.json`. */
const sidecarPath = (path: string): string | undefined => {
  let end: number;
  if (path.endsWith(".jsonl")) end = path.length - 6;
  else if (path.endsWith(".jsonl.zst")) end = path.length - 10;
  else return undefined;
  if (end < 19) return undefined;
  let sep = path.lastIndexOf("/", end - 1);
  if (sep === -1 || path.indexOf("\\", sep + 1) !== -1) {
    sep = Math.max(sep, path.lastIndexOf("\\", end - 1));
  }
  if (sep < 11) return undefined;
  const idStart = sep + 7;
  const idLen = end - idStart;
  if (idLen < 1 || idLen > 64 || !path.startsWith("agent-", sep + 1)) return undefined;
  const subStart = sep - 9;
  const beforeSub = path.charCodeAt(subStart - 1);
  if ((beforeSub !== 47 && beforeSub !== 92) || !path.startsWith("subagents", subStart)) {
    return undefined;
  }
  const sessionLast = path.charCodeAt(subStart - 2);
  if (sessionLast === 47 || sessionLast === 92) return undefined;
  for (let i = idStart; i < end; i += 1) {
    if (!isAgentIdChar(path.charCodeAt(i))) return undefined;
  }
  return `${path.slice(0, end)}.meta.json`;
};

/**
 * Claude Code's JSONL transcripts. A turn starts at a prompt the user wrote, or at the expansion
 * of a skill or command run as `/name`, and runs to its thread's last assistant line before the
 * next one, so the time a turn waited on the user after its last reply is not in it. A turn is
 * interrupted where Claude Code marks the user's stop. Each tool_use block is a tool call; an
 * Agent or Task call starts a subagent. A rate limit is reached at a run of 429 retries or a
 * request that failed on one: Claude Code says no window, so it counts under window 0.
 */
export const claudeTranscripts: TranscriptFormat<ClaudeState> = {
  // Every line loadsheet reads carries its entrypoint, but titles; request logs do not.
  markers: ['"entrypoint"', `"${CUSTOM_TITLE}"`, `"${AI_TITLE}"`],
  // Workflows can nest below subagents, so only prune at the project and session levels.
  shouldDescend: (name, depth) =>
    (depth !== 1 || name !== "memory") && (depth !== 2 || name === "subagents"),
  freshInitialState: true,
  initial: () => ({ started: false, tokens: false, listed: {}, builtIn: {}, mcp: {}, project: {} }),
  forkState,
  parent,
  sidecar: {
    path: sidecarPath,
    fact(path, text) {
      const identity = AGENT_SIDECAR.exec(path);
      if (!identity) return undefined;
      // A meta file that is not JSON names no parent.
      const meta = parseJson(text);
      const parent = isRecord(meta) ? meta.parentAgentId : undefined;
      if (typeof parent !== "string" || !AGENT_ID.test(parent) || parent === identity[2])
        return undefined;
      return {
        type: "usage-agent",
        threadId: threadHash(identity[1]!),
        agent: threadHash(identity[2]!),
        parent: threadHash(parent),
      };
    },
  },
  skip,
  quick: quickClaude,
  parse(line, state, place, parentNames) {
    // A line cut off mid-write counts nothing.
    const record = jsonRecord(line);
    if (!record) return [];
    const { type } = record;
    // A subagent's transcript has its session's id, so its requests count in its parent's thread.
    const threadId =
      typeof record.sessionId === "string" && record.sessionId
        ? sessionHash(state, record.sessionId)
        : undefined;
    if (type === CUSTOM_TITLE || (type === AI_TITLE && !state.named)) {
      const title = threadTitle(type === CUSTOM_TITLE ? record.customTitle : record.aiTitle);
      if (!title || !threadId) return [];
      if (type === CUSTOM_TITLE) state.named = true;
      return [{ type: "usage-title", threadId, title }];
    }
    if (type !== "user" && type !== "assistant" && type !== "attachment" && type !== "system") {
      return [];
    }

    const time = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
    const facts: Fact[] = [];
    // A subagent's lines, in its own transcript or (in older versions) its parent's.
    const side = record.isSidechain === true;
    const thread: Thread = side ? "subagent" : "main";
    // A subagent's own transcript names it on every line; older ones in its parent's do not.
    const agent =
      side && typeof record.agentId === "string" && record.agentId
        ? threadHash(record.agentId)
        : undefined;
    if (state.day === undefined) {
      if (Number.isNaN(time)) return [];
      state.day = new Date(time).toISOString().slice(0, 10);
      state.via =
        typeof record.entrypoint === "string" && NAME.test(record.entrypoint)
          ? record.entrypoint
          : "unknown";
      if (typeof record.version === "string" && NAME.test(record.version))
        state.version = record.version;
      state.folder = projectOfCwd(record.cwd, place);
      state.session = thread;
      // Each file is one conversation: a session's main one, or one subagent's in a file of its own.
      facts.push({
        type: "usage-session",
        day: state.day,
        via: state.via,
        project: state.folder,
        thread,
      });
    }
    const day = state.day;
    const via = state.via ?? "unknown";
    const project = state.folder ?? "unknown";
    const read: LineRead = {
      state,
      record,
      facts,
      time,
      moment: momentOf(time),
      side,
      thread,
      agent,
      threadId,
      day,
      via,
      project,
      parentNames,
    };

    if (!side && !state.started) {
      state.started = true;
      facts.push({
        type: "session",
        day,
        via,
        ...(state.version ? { version: state.version } : {}),
      });
    }
    if (type === "attachment") {
      readAttachment(read);
      return facts;
    }

    // A turn's attachments arrive one line each; its MCP servers and project instruction files are
    // counted once they are all in.
    for (const [server, chars] of Object.entries(state.mcp)) {
      listed(read, `mcp:${server}`, chars, false);
    }
    state.mcp = {};
    for (const [item, chars] of Object.entries(state.project)) listed(read, item, chars, false);
    state.project = {};

    if (type === "user") {
      readUser(read);
      return facts;
    }
    delete state.command;
    if (type === "system") readSystem(read);
    else if (isRecord(record.message)) readAssistant(read, record.message);
    return facts;
  },
};
