// Pi's session files: `<session dir>/--<cwd>--/<timestamp>_<session id>.jsonl`, where the session
// dir is `PI_CODING_AGENT_SESSION_DIR`, else `<agent dir>/sessions`. One entry per line: a
// `session` header (`id`, `timestamp`, `cwd`, `parentSession` on a fork), then entries that each
// carry `type`, `id`, `parentId` and an ISO `timestamp`.
//
// Source: https://github.com/earendil-works/pi, `packages/coding-agent/docs/session-format.md`,
// `docs/sessions.md` and `docs/message-types.md`, and `src/core/session-manager.ts` (`forkFrom`,
// `createBranchedSession`, `newSession`).
//
// This reader stands in until @agntn/sessions reads Pi's sessions; switch to it then:
// https://github.com/agntn/sessions/issues/248.
//
// Tokens come from each assistant message's `usage`, and from `usage` entries (such as cache
// warming), compactions' and branch summaries' `usage`: Pi counts all of them in a session's
// totals. Pi normalizes every provider's `input` to the tokens neither read from nor written to the
// cache, and `output` holds `reasoning`. A tool result's `usage`, a tool's nested model work, names
// no model and is left out. `/fork` and `/clone` copy the entries of the session they start from,
// timestamps and all, behind a new header, so an entry older than its file's header is a copy and
// counts nothing. Pi has no subagents of its own and records neither its version nor the model's
// context window, nor whether a compaction was asked for (each counts as automatic).
import {
  activeGap,
  threadHash,
  threadTitle,
  toolName,
  type Fact,
  type LineBytes,
  type Place,
  type TranscriptFormat,
  isRecord,
} from "@loadsheet/kit";
import type { Day } from "@loadsheet/schema";
import { envDir } from "whohosts/paths";
import { jsonRecord, stringOf } from "./json.ts";
import {
  CLOSE_BRACKET,
  asciiEnd,
  members,
  optionalAscii,
  readNonNegInt,
  skipSpace,
  unproven,
  valueEnd,
} from "./json-bytes.ts";
import { agentLocations } from "whohosts/paths";
import {
  count,
  instantOf,
  modelIdOf,
  projectOfCwd,
  sessionStart,
  turnEnd,
  turnFact,
  turnStart,
} from "./store-facts.ts";
import { BRACKET, COMMA, OPEN, QUOTE, isToken, tokenIn, OTHER } from "./transcript-usage.ts";

/** What the reader remembers within one session file: numbers, days, names and hashes only. */
export interface PiState {
  day?: Day;
  project?: string;
  /** The session's id as `threadHash` gives it. */
  threadId?: string;
  /** When the header was written, in epoch milliseconds: older entries are a fork's copies. */
  since?: number;
  /** The last model request's time, in epoch milliseconds. */
  at?: number;
  /** The model the last assistant message or model change named, for usage that names none. */
  model?: string;
  /** The current prompt's time in whole epoch seconds; 0 before the first. */
  prompt: number;
  tokens: boolean;
  spoke: boolean;
  compacted: boolean;
  /** The open turn: the UTC day it started, its start, its last answer's end, and whether it was stopped. */
  turn?: { day: Day; start: number; end?: number; aborted: boolean };
}

/** Pi's only entrypoint: a session file names none, so every session is the command line's. */
export const PI_VIA = "cli";
const VIA = PI_VIA;
/** Pi's built-in tools (`src/core/tools`); any other name is an extension's, counted as `other`. */
const TOOLS: ReadonlySet<string> = new Set([
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "powershell",
]);

/**
 * A session file's id: the part of its name after the `<timestamp>_` Pi gives it, which the header's
 * `id` repeats. Paseo records it as the session it drove.
 */
const SESSION_FILE = /(?:^|[/\\])(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3}Z)_([^/\\]+)\.jsonl$/u;
export const piSessionId = (path: string): string | undefined => SESSION_FILE.exec(path)?.[5];

/** Pi's filename embeds the session creation time, even when the file is off-root. */
export const piSessionStarted = (path: string): string | undefined => {
  const match = SESSION_FILE.exec(path);
  return match ? `${match[1]}:${match[2]}:${match[3]}.${match[4]}` : undefined;
};

/**
 * Where Pi keeps its sessions: `PI_CODING_AGENT_SESSION_DIR`, else `<agent dir>/sessions`. The
 * `sessionDir` setting and `--session-dir` move them too, but a root is fixed before any setting
 * is read.
 */
export const piRoots = (place: Place): string[] => [
  envDir(place, "PI_CODING_AGENT_SESSION_DIR", place.cwd ?? place.home) ??
    `${agentLocations("pi", place).home}/sessions`,
];

/**
 * What a `session` header says of its file: the UTC day and the instant it was written, the
 * session's id as `threadHash` gives it, and its working directory's project. Undefined for any
 * other entry, and for a header with no id or no time.
 */
export const piSession = (
  entry: Record<string, unknown>,
  place?: Place,
): { day: Day; since: number; threadId: string; project: string } | undefined => {
  const moment = instantOf(entry.timestamp);
  const id = stringOf(entry.id);
  if (entry.type !== "session" || moment === undefined || !id) return undefined;
  return {
    day: moment.day,
    since: moment.ms,
    threadId: threadHash(id),
    project: projectOfCwd(entry.cwd, place),
  };
};

/**
 * Whether an entry is a fork's or a clone's copy of the session it started from: `/fork` and
 * `/clone` copy entries with their timestamps, so a copy is older than its file's header (`since`).
 */
export const piCopied = (ms: number, since: number | undefined): boolean =>
  since !== undefined && ms < since;

const modelOf = (value: unknown): string | undefined => modelIdOf(stringOf(value)?.trim());

/** The open turn, closed: timed when an answer ended in it, interrupted when it was stopped. */
const closed = (state: PiState, project: string): Fact[] => {
  const turn = state.turn;
  if (turn === undefined || (turn.end === undefined && !turn.aborted)) return [];
  return [turnFact(turn.day, VIA, project, turnEnd(turn.start, turn.end, turn.aborted))];
};

/** The Facts of one usage record: a request's tokens on the day it was made. */
const usageFacts = (
  usage: Record<string, unknown>,
  model: string | undefined,
  moment: { ms: number; day: Day; hour: number },
  state: PiState,
): Fact[] => {
  const input = count(usage.input);
  const output = count(usage.output);
  const cacheRead = count(usage.cacheRead);
  const cacheWrite = count(usage.cacheWrite);
  if (input + output + cacheRead + cacheWrite === 0) return [];
  const active = activeGap(state.at, moment.ms);
  if (state.at === undefined || moment.ms > state.at) state.at = moment.ms;
  const facts: Fact[] = [
    {
      type: "usage-tokens",
      day: moment.day,
      via: VIA,
      project: state.project ?? "unknown",
      thread: "main",
      model: model ?? "unknown",
      input,
      output,
      reasoning: Math.min(count(usage.reasoning), output),
      cacheRead,
      cacheWrite,
      cacheWrite5m: 0,
      cacheWrite1h: Math.min(count(usage.cacheWrite1h), cacheWrite),
      cacheRewrite: 0,
      activeSeconds: active,
      ...(state.threadId
        ? { threadId: state.threadId, since: state.prompt, at: Math.floor(moment.ms / 1000) }
        : {}),
    },
    { type: "usage-hour", day: moment.day, hour: moment.hour, thread: "main", requests: 1 },
  ];
  if (!state.tokens && state.day !== undefined) {
    state.tokens = true;
    facts.push({
      type: "tokens",
      day: state.day,
      via: VIA,
      tokens: input + cacheRead + cacheWrite,
    });
  }
  return facts;
};

const assistant = (
  state: PiState,
  message: Record<string, unknown>,
  moment: NonNullable<ReturnType<typeof instantOf>>,
) => {
  const model = modelOf(message.model);
  if (model !== undefined) state.model = model;
  const requested = instantOf(message.timestamp) ?? moment;
  const facts = isRecord(message.usage)
    ? usageFacts(message.usage, model ?? state.model, requested, state)
    : [];
  const content = Array.isArray(message.content) ? message.content : [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "toolCall") continue;
    const name = stringOf(block.name);
    facts.push({
      type: "usage-tool",
      day: moment.day,
      thread: "main",
      ...(state.threadId ? { threadId: state.threadId } : {}),
      tool: name !== undefined && TOOLS.has(name) ? toolName(name) : "other",
    });
    if (state.turn !== undefined) {
      facts.push(turnFact(state.turn.day, VIA, state.project ?? "unknown", { toolCalls: 1 }));
    }
  }
  if (state.turn !== undefined) {
    state.turn.end = moment.ms;
    if (message.stopReason === "aborted") state.turn.aborted = true;
  }
  return facts;
};

const userTurn = (
  state: PiState,
  day: Day,
  project: string,
  moment: NonNullable<ReturnType<typeof instantOf>>,
): Fact[] => {
  const facts = closed(state, project);
  state.turn = { day: moment.day, start: moment.ms, aborted: false };
  state.prompt = Math.floor(moment.ms / 1000);
  facts.push(...turnStart(moment, VIA, project));
  if (!state.spoke) {
    state.spoke = true;
    facts.push({ type: "usage-spoke", day, via: VIA, project, thread: "main" });
  }
  return facts;
};

const summaryFacts = (
  type: "compaction" | "branch_summary",
  usage: unknown,
  model: unknown,
  state: PiState,
  day: Day,
  project: string,
  moment: NonNullable<ReturnType<typeof instantOf>>,
): Fact[] => {
  const facts = isRecord(usage) ? usageFacts(usage, modelOf(model), moment, state) : [];
  if (type === "compaction") {
    facts.push({
      type: "compaction",
      day,
      via: VIA,
      project,
      thread: "main",
      ...(state.threadId ? { threadId: state.threadId } : {}),
      manual: false,
      first: !state.compacted,
    });
    state.compacted = true;
  }
  return facts;
};

const readTimestamp = (line: LineBytes, at: number, end: number): string | number | undefined => {
  const first = line.bytes[at];
  if (first === QUOTE) return optionalAscii(line, at, end);
  if (first !== undefined && ((first >= 0x30 && first <= 0x39) || first === 0x2d)) {
    return Number(line.slice(at, end));
  }
  return undefined;
};

const readUsage = (line: LineBytes, at: number, out: Record<string, number>): number =>
  members(line.bytes, at, (key, keyEnd, value) => {
    const end = valueEnd(line.bytes, value);
    if (isToken(line.bytes, key, keyEnd, "input")) out.input = readNonNegInt(line, value, end);
    else if (isToken(line.bytes, key, keyEnd, "output"))
      out.output = readNonNegInt(line, value, end);
    else if (isToken(line.bytes, key, keyEnd, "reasoning"))
      out.reasoning = readNonNegInt(line, value, end);
    else if (isToken(line.bytes, key, keyEnd, "cacheRead"))
      out.cacheRead = readNonNegInt(line, value, end);
    else if (isToken(line.bytes, key, keyEnd, "cacheWrite"))
      out.cacheWrite = readNonNegInt(line, value, end);
    else if (isToken(line.bytes, key, keyEnd, "cacheWrite1h"))
      out.cacheWrite1h = readNonNegInt(line, value, end);
    return end;
  });

const readContent = (
  line: LineBytes,
  at: number,
  toolCalls: { type: "toolCall"; name?: string }[],
): number => {
  const { bytes } = line;
  at = skipSpace(bytes, at + 1);
  if (bytes[at] === CLOSE_BRACKET) return at + 1;
  for (;;) {
    if (bytes[at] === OPEN) {
      let isToolCall: boolean | undefined;
      let nameAt = -1;
      let nameEnd = -1;
      at = skipSpace(
        bytes,
        members(bytes, at, (key, keyEnd, value) => {
          const end = valueEnd(bytes, value);
          if (isToken(bytes, key, keyEnd, "type")) {
            if (bytes[value] === QUOTE) {
              if (asciiEnd(bytes, value) !== end - 1) unproven();
              isToolCall = isToken(bytes, value, end - 1, "toolCall");
            } else {
              isToolCall = false;
            }
          } else if (isToken(bytes, key, keyEnd, "name")) {
            nameAt = value;
            nameEnd = end;
          }
          return end;
        }),
      );
      if (isToolCall === true) {
        const name = nameAt === -1 ? undefined : optionalAscii(line, nameAt, nameEnd);
        toolCalls.push(name === undefined ? { type: "toolCall" } : { type: "toolCall", name });
      }
    } else {
      at = skipSpace(bytes, valueEnd(bytes, at));
    }
    if (bytes[at] === CLOSE_BRACKET) return at + 1;
    if (bytes[at] !== COMMA) unproven();
    at = skipSpace(bytes, at + 1);
  }
};

const ENTRIES = [
  "session",
  "message",
  "usage",
  "compaction",
  "branch_summary",
  "model_change",
  "session_info",
] as const;
const ROLES = ["user", "assistant"] as const;

/** Stop at the entry's own type or message role. Scalar headers include numeric timestamps. */
const readPiSkipHead = (bytes: Uint8Array): boolean => {
  let message = false;
  let skip = false;
  try {
    members(bytes, skipSpace(bytes, 0), (key, end, value) => {
      if (isToken(bytes, key, end, "type")) {
        const close = asciiEnd(bytes, value);
        if (close === -1) return -1;
        const type = tokenIn(bytes, value, close, ENTRIES);
        skip = type === OTHER;
        message = type === "message";
        return message ? close + 1 : -1;
      }
      if (message && isToken(bytes, key, end, "message") && bytes[value] === OPEN) {
        members(bytes, value, (inner, innerEnd, at) => {
          if (!isToken(bytes, inner, innerEnd, "role")) return -1;
          const close = asciiEnd(bytes, at);
          skip = close !== -1 && tokenIn(bytes, at, close, ROLES) === OTHER;
          return -1;
        });
        return -1;
      }
      return bytes[value] === OPEN || bytes[value] === BRACKET ? -1 : valueEnd(bytes, value);
    });
  } catch {
    return false;
  }
  return skip;
};

/**
 * Pi's session JSONL. The header opens a session in its working directory's project. A turn is a
 * `user` message: it is timed from the prompt to its last assistant message, when the next prompt
 * or the end of the file closes it, and interrupted when an answer stopped as `aborted`. Tool calls
 * are the assistant messages' `toolCall` blocks, by name for Pi's built-in tools. A `session_info`
 * entry's name (`/name`) is the thread's title.
 */
export const piTranscripts: TranscriptFormat<PiState> = {
  markers: ["}"],
  skip(line) {
    return readPiSkipHead(line.bytes.subarray(0, 512));
  },
  quick(line, state) {
    if (line.length < 512 || state.day === undefined) return undefined;
    const { bytes } = line;
    let type: "message" | "compaction" | "branch_summary" | undefined;
    let entryTs: string | number | undefined;
    let topModel: string | undefined;
    let topUsage: Record<string, number> | undefined;
    let hasMessage: true | undefined;
    let role: "assistant" | "user" | undefined;
    let msgModel: string | undefined;
    let msgTs: string | number | undefined;
    let stopReason: string | undefined;
    let msgUsage: Record<string, number> | undefined;
    const toolCalls: { type: "toolCall"; name?: string }[] = [];

    try {
      const end = members(bytes, skipSpace(bytes, 0), (key, keyEnd, value) => {
        if (isToken(bytes, key, keyEnd, "type")) {
          const valueEndPos = valueEnd(bytes, value);
          if (bytes[value] !== QUOTE) return -1;
          if (asciiEnd(bytes, value) !== valueEndPos - 1) unproven();
          if (isToken(bytes, value, valueEndPos - 1, "message")) type = "message";
          else if (isToken(bytes, value, valueEndPos - 1, "compaction")) type = "compaction";
          else if (isToken(bytes, value, valueEndPos - 1, "branch_summary"))
            type = "branch_summary";
          else return -1;
          return valueEndPos;
        }
        if (isToken(bytes, key, keyEnd, "timestamp")) {
          const valueEndPos = valueEnd(bytes, value);
          entryTs = readTimestamp(line, value, valueEndPos);
          return valueEndPos;
        }
        if (isToken(bytes, key, keyEnd, "model")) {
          const valueEndPos = valueEnd(bytes, value);
          topModel = optionalAscii(line, value, valueEndPos);
          return valueEndPos;
        }
        if (isToken(bytes, key, keyEnd, "usage")) {
          if (bytes[value] !== OPEN) {
            topUsage = undefined;
            return valueEnd(bytes, value);
          }
          topUsage = {};
          return readUsage(line, value, topUsage);
        }
        if (isToken(bytes, key, keyEnd, "message")) {
          if (type === "compaction" || type === "branch_summary") return valueEnd(bytes, value);
          if (hasMessage || bytes[value] !== OPEN) unproven();
          hasMessage = true;
          return members(bytes, value, (inner, innerEnd, innerValue) => {
            if (isToken(bytes, inner, innerEnd, "role")) {
              const innerEndPos = valueEnd(bytes, innerValue);
              if (bytes[innerValue] !== QUOTE) return -1;
              if (asciiEnd(bytes, innerValue) !== innerEndPos - 1) unproven();
              if (isToken(bytes, innerValue, innerEndPos - 1, "assistant")) role = "assistant";
              else if (isToken(bytes, innerValue, innerEndPos - 1, "user")) role = "user";
              else return -1;
              return innerEndPos;
            }
            if (isToken(bytes, inner, innerEnd, "model")) {
              const innerEndPos = valueEnd(bytes, innerValue);
              msgModel = optionalAscii(line, innerValue, innerEndPos);
              return innerEndPos;
            }
            if (isToken(bytes, inner, innerEnd, "timestamp")) {
              const innerEndPos = valueEnd(bytes, innerValue);
              msgTs = readTimestamp(line, innerValue, innerEndPos);
              return innerEndPos;
            }
            if (isToken(bytes, inner, innerEnd, "stopReason")) {
              const innerEndPos = valueEnd(bytes, innerValue);
              stopReason = optionalAscii(line, innerValue, innerEndPos);
              return innerEndPos;
            }
            if (isToken(bytes, inner, innerEnd, "usage")) {
              if (bytes[innerValue] !== OPEN) {
                msgUsage = undefined;
                return valueEnd(bytes, innerValue);
              }
              msgUsage = {};
              return readUsage(line, innerValue, msgUsage);
            }
            if (isToken(bytes, inner, innerEnd, "content")) {
              toolCalls.length = 0;
              if (role === "user" || bytes[innerValue] !== BRACKET)
                return valueEnd(bytes, innerValue);
              return readContent(line, innerValue, toolCalls);
            }
            return valueEnd(bytes, innerValue);
          });
        }
        return valueEnd(bytes, value);
      });
      if (end === -1 || skipSpace(bytes, end) !== bytes.length || type === undefined)
        return undefined;
      if (type === "message" && (!hasMessage || role === undefined)) return undefined;
    } catch {
      return undefined;
    }

    const moment = instantOf(entryTs);
    if (moment === undefined || piCopied(moment.ms, state.since)) return [];
    const project = state.project ?? "unknown";
    if (type === "message") {
      if (role === "user") return userTurn(state, state.day, project, moment);
      return assistant(
        state,
        {
          model: msgModel,
          timestamp: msgTs,
          stopReason,
          usage: msgUsage,
          content: toolCalls,
        },
        moment,
      );
    }
    return summaryFacts(type, topUsage, topModel, state, state.day, project, moment);
  },
  freshInitialState: true,
  initial: () => ({ prompt: 0, tokens: false, spoke: false, compacted: false }),
  parse(line, state, place) {
    const entry = jsonRecord(line);
    if (!entry) return [];
    const moment = instantOf(entry.timestamp);

    if (entry.type === "session") {
      const session = state.day === undefined ? piSession(entry, place) : undefined;
      if (session === undefined) return [];
      state.day = session.day;
      state.since = session.since;
      state.threadId = session.threadId;
      state.project = session.project;
      return sessionStart(session.day, VIA, session.project);
    }
    const day = state.day;
    if (day === undefined || moment === undefined) return [];
    if (piCopied(moment.ms, state.since)) return [];
    const project = state.project ?? "unknown";

    if (entry.type === "message") {
      const message = isRecord(entry.message) ? entry.message : undefined;
      if (message === undefined) return [];

      if (message.role === "user") return userTurn(state, day, project, moment);

      if (message.role !== "assistant") return [];
      return assistant(state, message, moment);
    }

    if (entry.type === "model_change") {
      const model = modelOf(entry.modelId);
      if (model !== undefined) state.model = model;
      return [];
    }

    if (entry.type === "usage") {
      if (!isRecord(entry.usage)) return [];
      return usageFacts(entry.usage, modelOf(entry.model) ?? state.model, moment, state);
    }

    if (entry.type === "compaction" || entry.type === "branch_summary") {
      return summaryFacts(entry.type, entry.usage, entry.model, state, day, project, moment);
    }

    if (entry.type === "session_info") {
      const title = threadTitle(entry.name);
      return title && state.threadId
        ? [{ type: "usage-title", threadId: state.threadId, title }]
        : [];
    }
    return [];
  },
  // Pi writes no end to a session, so its last turn closes at the end of the file as it stands.
  provisional: (state) => closed(state, state.project ?? "unknown"),
};
