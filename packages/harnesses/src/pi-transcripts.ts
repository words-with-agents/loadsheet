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
  type Place,
  type TranscriptFormat,
  isRecord,
} from "@loadsheet/kit";
import type { Day } from "@loadsheet/schema";
import { envDir } from "whohosts/paths";
import { jsonRecord, stringOf } from "./json.ts";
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

const ENTRIES = new Set([
  "session",
  "message",
  "usage",
  "compaction",
  "branch_summary",
  "model_change",
  "session_info",
]);
// Anchor at the entry itself so a nested message in a different field cannot supply the role.
const ROLE =
  /^\{"type":"message",(?:"id":"[^"\\]*",)?(?:"parentId":(?:"[^"\\]*"|null),)?(?:"timestamp":"[^"\\]*",)?"message":\{"role":"([^"\\]+)"/u;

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
    const head = line.slice(0, 256);
    const type = /^\{"type":"([^"\\]+)"/u.exec(head)?.[1];
    if (type !== "message") return type !== undefined && !ENTRIES.has(type);
    const role = ROLE.exec(head)?.[1];
    return role !== undefined && role !== "user" && role !== "assistant";
  },
  quick(line, state) {
    if (line.length < 4096 || ROLE.exec(line.slice(0, 256))?.[1] !== "assistant") return undefined;
    // JSON.parse checks the entire line. Only timestamps and the trimmed model can
    // use characters outside ASCII. Tool and block names match fixed ASCII strings.
    const entry = jsonRecord(line.slice(0));
    if (!entry || !isRecord(entry.message)) return [];
    const message = entry.message;
    if (entry.type !== "message" || message.role !== "assistant") return undefined;
    for (const field of [entry.timestamp, message.timestamp, message.model]) {
      if (typeof field === "string" && /[^\x20-\x7e]/u.test(field)) return undefined;
    }
    const moment = instantOf(entry.timestamp);
    if (!state.day || !moment || piCopied(moment.ms, state.since)) return [];
    return assistant(state, message, moment);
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

      if (message.role === "user") {
        const facts = closed(state, project);
        state.turn = { day: moment.day, start: moment.ms, aborted: false };
        state.prompt = Math.floor(moment.ms / 1000);
        facts.push(...turnStart(moment, VIA, project));
        if (!state.spoke) {
          state.spoke = true;
          facts.push({ type: "usage-spoke", day, via: VIA, project, thread: "main" });
        }
        return facts;
      }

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
      const facts = isRecord(entry.usage)
        ? usageFacts(entry.usage, modelOf(entry.model), moment, state)
        : [];
      if (entry.type === "compaction") {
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
