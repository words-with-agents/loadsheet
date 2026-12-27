// VS Code's chat sessions, as its local agent harness (Copilot Chat) saves them:
// `chatSessions/<id>.jsonl`, an operation log. Its first line, `{kind: 0, v}`, is the whole
// session; each later line changes it: `{kind: 1, k, v}` sets the value at path `k`,
// `{kind: 2, k, v, i}` cuts the array at `k` to `i` items and appends `v`, `{kind: 3, k}` deletes.
// Past 1024 lines VS Code rewrites the file as one `kind: 0` line, and kit reads a rewritten file
// from its start.
//
// Source: microsoft/vscode, `chat/common/model/objectMutationLog.ts` (the log) and
// `chatSessionOperationLog.ts` (what a session and a request hold), `chatModel.ts` (how a
// response's tokens add up) and `chatService.ts` (`ResponseModelState`, a tool call's part); the
// Copilot extension's `prompt/common/conversation.ts` and `intents.ts` (`toolCallRounds`, one per
// model call, and `resolvedModel` in a result's metadata).
//
// A request is a prompt and its response. Its `completionTokens` is the response's output, summed
// over its model calls; `promptTokens` is only the last call's prompt, so no request's input is
// known, unless the provider sent whole-turn `modelTotals`, which give each model's input, cached
// and output tokens. A subagent's model calls report none. Requests are addressed by index, and a
// change in the middle of the list writes every request after it again, so each request is
// counted once by its id, hashed, and only what grew since is added.
import {
  activeGap,
  threadHash,
  toolName,
  type Fact,
  type Place,
  type TranscriptFormat,
  type UsageTokensFact,
  isRecord,
} from "@loadsheet/kit";
import type { Day, Thread } from "@loadsheet/schema";
import { mcpToolName } from "./claude-code-names.ts";
import { jsonRecord } from "./json.ts";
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
import { nextUnicode, projectRecord } from "./json-bytes.ts";
import { BACKSLASH, QUOTE } from "./transcript-usage.ts";

/** What the reader keeps of one request: numbers and hashes. */
interface ChatRequest {
  day: Day;
  hour: number;
  ms: number;
  model: string;
  /** Started by VS Code rather than typed: not a turn. */
  system: boolean;
  /** Seconds of work before it, given with its first tokens. */
  active: number;
  /** Fallback output from `completionTokens`, superseded by per-model totals. */
  out: number;
  usageProject?: string;
  /** Input, cached and output counted per model from `modelTotals`. */
  totals: Record<string, [number, number, number]>;
  /** Model calls counted. */
  calls: number;
  /** Whether its end was counted. */
  ended: boolean;
  /** Its tool calls' and subagents' ids, hashed short. */
  tools: string[];
  subagents: string[];
}

/** What the reader remembers within one session file. */
export interface CopilotChatState {
  /** False once the file's first line is not a chat session's. */
  valid?: boolean;
  /** Whether a request has started the session: VS Code saves one for each chat it opens. */
  started?: boolean;
  project?: string;
  threadId?: string;
  /** The requests' hashed ids, by index. */
  ids: string[];
  requests: Record<string, ChatRequest>;
  /** The last request's start, in epoch milliseconds. */
  at?: number;
}

const VIA = "vscode";
const COMPLETE = 1;
const CANCELLED = 2;
const FAILED = 3;

const short = (id: string) => threadHash(id).slice(0, 8);

/** A model id as a request names it, without the `copilot/` vendor prefix. */
const modelOf = (value: unknown) => modelIdOf(value)?.replace(/^copilot\//u, "");

/** A `file://` working directory as a project. */
const projectOfUri = (value: unknown, place?: Place) => {
  if (typeof value !== "string" || !value.startsWith("file://")) return "unknown";
  try {
    const url = new URL(value);
    if (url.hostname) return "unknown";
    const path = decodeURIComponent(url.pathname);
    return projectOfCwd(
      /^[A-Za-z]:[\\/]/u.test(place?.home ?? "") ? path.replace(/^\/(?=[A-Za-z]:\/)/u, "") : path,
      place,
    );
  } catch {
    // A URI that is not a URL, or a path with a broken `%` escape, names no folder.
    return "unknown";
  }
};

/** A tool call's name: `mcp:<server>` for an MCP tool, else its tool id. */
const callTool = (part: Record<string, unknown>) => {
  const source = isRecord(part.source) ? part.source : {};
  if (source.type === "mcp") {
    return toolName(
      typeof source.label === "string" && source.label
        ? `mcp:${mcpToolName(source.label)}`
        : undefined,
    );
  }
  if (source.type === "user") return "other";
  return toolName(typeof part.toolId === "string" ? part.toolId : undefined);
};

/** The session's project, or `unknown` before its first line names one. */
const projectOf = (state: CopilotChatState) => state.project ?? "unknown";

const tokens = (
  state: CopilotChatState,
  request: ChatRequest,
  model: string,
  counts: { input: number; cacheRead: number; output: number },
  requests: number,
): UsageTokensFact => {
  const active = request.active;
  request.active = 0;
  return {
    type: "usage-tokens",
    day: request.day,
    via: VIA,
    project: request.usageProject ?? projectOf(state),
    thread: "main",
    model,
    requests,
    ...tokensOf({ ...counts, cacheWrite: 0, reasoning: 0 }),
    ...(active > 0 ? { activeSeconds: active } : {}),
    ...(state.threadId ? { threadId: state.threadId } : {}),
  };
};

/** Model calls up to `calls`, each in the hour it started when `starts` gives it. */
const callsUpTo = (
  state: CopilotChatState,
  request: ChatRequest,
  calls: number,
  starts: unknown[] = [],
): Fact[] => {
  if (calls <= request.calls) return [];
  request.usageProject ??= projectOf(state);
  const facts: Fact[] = [
    tokens(
      state,
      request,
      request.model,
      { input: 0, cacheRead: 0, output: 0 },
      calls - request.calls,
    ),
  ];
  for (let call = request.calls; call < calls; call += 1) {
    const at = instantOf(starts[call]) ?? request;
    facts.push({ type: "usage-hour", day: at.day, hour: at.hour, thread: "main", requests: 1 });
  }
  request.calls = calls;
  return facts;
};

const field = (
  state: CopilotChatState,
  request: ChatRequest,
  name: string,
  value: unknown,
): Fact[] => {
  if (name === "modelId") {
    request.model = modelOf(value) ?? request.model;
    return [];
  }
  if (name === "result") {
    const metadata = isRecord(value) && isRecord(value.metadata) ? value.metadata : {};
    request.model = modelOf(metadata.resolvedModel) ?? request.model;
    const rounds = Array.isArray(metadata.toolCallRounds) ? metadata.toolCallRounds : undefined;
    if (rounds === undefined) return [];
    return callsUpTo(
      state,
      request,
      rounds.length,
      rounds.map((round) => (isRecord(round) ? round.timestamp : undefined)),
    );
  }
  if (name === "completionTokens") {
    const output = count(value);
    if (Object.keys(request.totals).length > 0 || output <= request.out) return [];
    request.out = output;
    request.usageProject ??= projectOf(state);
    return [];
  }
  if (name === "modelTotals") {
    if (!Array.isArray(value)) return [];
    const facts: Fact[] = [];
    for (const entry of value) {
      if (!isRecord(entry)) continue;
      const model = modelOf(entry.model) ?? "unknown";
      if (Object.hasOwn(Object.prototype, model)) continue;
      request.usageProject ??= projectOf(state);
      const [input, cached, output] = request.totals[model] ?? [0, 0, 0];
      const next: [number, number, number] = [
        Math.max(input, count(entry.inputTokens)),
        Math.max(cached, count(entry.cachedTokens)),
        Math.max(output, count(entry.outputTokens)),
      ];
      request.totals[model] = next;
      const grown = {
        input: next[0] - input,
        cacheRead: next[1] - cached,
        output: next[2] - output,
      };
      if (grown.input + grown.cacheRead + grown.output > 0)
        facts.push(tokens(state, { ...request, active: 0 }, model, grown, 0));
    }
    if (Object.keys(request.totals).length === 0) return [];
    request.out = 0;
    return facts;
  }
  if (name === "modelState") {
    const settled = isRecord(value) ? value.value : undefined;
    if (request.ended || (settled !== COMPLETE && settled !== CANCELLED && settled !== FAILED)) {
      return [];
    }
    request.ended = true;
    if (request.system) return [];
    const end = instantOf(isRecord(value) ? value.completedAt : undefined);
    const ended = turnEnd(request.ms, end?.ms, settled === CANCELLED);
    return [turnFact(request.day, VIA, projectOf(state), ended)];
  }
  if (name === "isSystemInitiated") {
    request.system ||= value === true;
    return [];
  }
  return [];
};

// A response rewrite repeats earlier calls. Keep the lookup sets out of the saved request.
const seenByRequest = new WeakMap<
  ChatRequest,
  {
    seenRawToolIds: Set<string>;
    seenTools: Set<string>;
    seenSubagents: Set<string>;
  }
>();

const parts = (state: CopilotChatState, request: ChatRequest, value: unknown): Fact[] => {
  if (!Array.isArray(value)) return [];
  const facts: Fact[] = [];
  let seen = seenByRequest.get(request);
  for (const part of value) {
    if (!isRecord(part) || part.kind !== "toolInvocationSerialized") continue;
    if (typeof part.toolCallId !== "string" || !part.toolCallId) continue;
    if (!seen) {
      seen = {
        seenRawToolIds: new Set(),
        seenTools: new Set(request.tools),
        seenSubagents: new Set(request.subagents),
      };
      seenByRequest.set(request, seen);
    }
    if (seen.seenRawToolIds.has(part.toolCallId)) continue;
    seen.seenRawToolIds.add(part.toolCallId);
    const id = short(part.toolCallId);
    if (seen.seenTools.has(id)) continue;
    seen.seenTools.add(id);
    request.tools.push(id);
    const subagent = typeof part.subAgentInvocationId === "string" ? part.subAgentInvocationId : "";
    const thread: Thread = subagent ? "subagent" : "main";
    const at = instantOf(part.startedAt) ?? request;
    facts.push({ type: "usage-tool", day: at.day, thread, tool: callTool(part) });
    if (subagent) {
      const key = short(subagent);
      if (seen.seenSubagents.has(key)) continue;
      seen.seenSubagents.add(key);
      request.subagents.push(key);
      facts.push({
        type: "usage-session",
        day: request.day,
        via: VIA,
        project: projectOf(state),
        thread: "subagent",
      });
      if (request.subagents.length === 1 && !request.system) {
        facts.push(turnFact(request.day, VIA, projectOf(state), { withSubagents: 1 }));
      }
    } else if (!request.system) {
      facts.push(turnFact(request.day, VIA, projectOf(state), { toolCalls: 1 }));
    }
  }
  return facts;
};

// A request-list rewrite repeats earlier request ids. Keep the hash cache out of saved state.
const requestIdsByState = new WeakMap<CopilotChatState, Map<string, string>>();

const requestIdOf = (state: CopilotChatState, raw: string): string => {
  let cache = requestIdsByState.get(state);
  if (cache === undefined) {
    cache = new Map();
    requestIdsByState.set(state, cache);
  }
  let hashed = cache.get(raw);
  if (hashed === undefined) {
    hashed = threadHash(raw);
    cache.set(raw, hashed);
  }
  return hashed;
};

const append = (dst: Fact[], src: readonly Fact[]) => {
  for (const fact of src) dst.push(fact);
};

/** A whole request at `index`: new ones start a turn, known ones add only what grew. */
const whole = (state: CopilotChatState, index: number, value: unknown): Fact[] => {
  if (!isRecord(value) || typeof value.requestId !== "string" || !value.requestId) return [];
  const id = requestIdOf(state, value.requestId);
  state.ids[index] = id;
  const facts: Fact[] = [];
  let request = state.requests[id];
  if (request === undefined) {
    const start = instantOf(value.timestamp);
    if (start === undefined) return [];
    request = {
      day: start.day,
      hour: start.hour,
      ms: start.ms,
      model: "unknown",
      system: value.isSystemInitiated === true,
      active: activeGap(state.at, start.ms),
      out: 0,
      totals: {},
      calls: 0,
      ended: false,
      tools: [],
      subagents: [],
    };
    state.requests[id] = request;
    if (state.at === undefined || start.ms > state.at) state.at = start.ms;
    if (!state.started) {
      state.started = true;
      append(facts, sessionStart(start.day, VIA, projectOf(state)));
    }
    if (!request.system) append(facts, turnStart(start, VIA, projectOf(state)));
  }
  // The result names the model the tokens after it are counted under.
  for (const name of ["modelId", "result", "completionTokens", "modelTotals"]) {
    append(facts, field(state, request, name, value[name]));
  }
  append(facts, parts(state, request, value.response));
  append(facts, field(state, request, "modelState", value.modelState));
  return facts;
};

/** Requests `values` from `from` on, the list cut there first. */
const requests = (state: CopilotChatState, from: number, values: unknown): Fact[] => {
  state.ids.length = Math.min(state.ids.length, from);
  if (!Array.isArray(values)) return [];
  return values.flatMap((value, offset) => whole(state, from + offset, value));
};

const provisionalUsage = (state: CopilotChatState): Fact[] =>
  Object.values(state.requests).flatMap((request): Fact[] => {
    const inferred =
      request.calls === 0 && (request.out > 0 || Object.keys(request.totals).length > 0);
    if (!inferred && request.out === 0) return [];
    const facts: Fact[] = [
      tokens(
        state,
        { ...request, active: inferred ? request.active : 0 },
        request.model,
        { input: 0, cacheRead: 0, output: request.out },
        inferred ? 1 : 0,
      ),
    ];
    if (inferred) {
      facts.push({
        type: "usage-hour",
        day: request.day,
        hour: request.hour,
        thread: "main",
        requests: 1,
      });
    }
    return facts;
  });

// Only the compact keys VS Code writes. An escaped key, another order or a short head
// needs the JSON reader. A comma after the third key means a nested update.
const OPERATION = /^\{"kind":(\d+),"k":\["([^"\\]+)"([,\]])/u;
const REQUEST_FIELD = /^\{"kind":\d+,"k":\["requests",\d+,"([^"\\]+)"([,\]])/u;
const QUICK_OP = /^\{"kind":([12]),"k":\["requests"(?:,(\d+)(?:,"(response|result)")?)?\]/u;
const requestAt = (state: CopilotChatState, index: number) => {
  const id = state.ids[index];
  return id === undefined ? undefined : state.requests[id];
};

const RESPONSE_PART = {
  kind: true,
  toolCallId: true,
  toolId: true,
  subAgentInvocationId: true,
  startedAt: true,
  source: { type: true, label: true },
} as const;
const RESULT_VALUE = {
  metadata: { resolvedModel: true, toolCallRounds: [{ timestamp: true }] },
} as const;
const MODEL_TOTAL = {
  model: true,
  inputTokens: true,
  cachedTokens: true,
  outputTokens: true,
} as const;
const REQUEST_SHAPE = {
  requestId: true,
  timestamp: true,
  isSystemInitiated: true,
  modelId: true,
  result: RESULT_VALUE,
  completionTokens: true,
  modelTotals: [MODEL_TOTAL],
  response: [RESPONSE_PART],
  modelState: { value: true, completedAt: true },
} as const;
const SNAPSHOT = {
  kind: true,
  v: {
    version: true,
    creationDate: true,
    sessionId: true,
    workingDirectory: true,
    requests: [REQUEST_SHAPE],
  },
} as const;
const REQUESTS_UPDATE = {
  kind: true,
  k: true,
  i: true,
  v: [REQUEST_SHAPE],
} as const;
const REQUEST_UPDATE = {
  kind: true,
  k: true,
  v: REQUEST_SHAPE,
} as const;
const RESPONSE = {
  kind: true,
  k: true,
  v: [RESPONSE_PART],
} as const;
const RESULT = {
  kind: true,
  k: true,
  v: RESULT_VALUE,
} as const;

const parseEntry = (
  entry: Record<string, unknown> | undefined,
  state: CopilotChatState,
  place?: Place,
): Fact[] => {
  if (state.valid === false || !entry) return [];

  if (entry.kind === 0) {
    const session = isRecord(entry.v) ? entry.v : undefined;
    const start = instantOf(session?.creationDate);
    if (
      state.valid !== undefined ||
      session?.version !== 3 ||
      typeof session.sessionId !== "string" ||
      !session.sessionId ||
      start === undefined
    ) {
      state.valid = state.valid ?? false;
      return [];
    }
    state.valid = true;
    state.threadId = threadHash(session.sessionId);
    state.project = projectOfUri(session.workingDirectory, place);
    return requests(state, 0, session.requests);
  }
  if (state.valid === undefined) state.valid = false;
  if (!state.valid || !Array.isArray(entry.k)) return [];
  const [top, index, name]: unknown[] = entry.k;

  if (top === "workingDirectory") {
    if (entry.kind === 1) state.project = projectOfUri(entry.v, place);
    return [];
  }
  if (top !== "requests") return [];
  if (entry.k.length === 1) {
    if (entry.kind === 1) return requests(state, 0, entry.v);
    if (entry.kind === 2) {
      const from = typeof entry.i === "number" ? entry.i : state.ids.length;
      return requests(state, from, entry.v);
    }
    return [];
  }
  if (typeof index !== "number") return [];
  if (entry.k.length === 2) return entry.kind === 1 ? whole(state, index, entry.v) : [];
  const request = requestAt(state, index);
  if (request === undefined || typeof name !== "string") return [];
  if (name === "response") {
    if (entry.k.length !== 3 || (entry.kind !== 1 && entry.kind !== 2)) return [];
    return parts(state, request, entry.v);
  }
  return entry.k.length === 3 && entry.kind === 1 ? field(state, request, name, entry.v) : [];
};

const MAX_ESCAPED_TOKEN = 150;
const escaped = (bytes: Uint8Array, at: number): boolean => {
  let start = at;
  while (bytes[start - 1] === BACKSLASH) start--;
  return (at - start) % 2 !== 0;
};

/**
 * True when any `\u` escape sits inside a JSON string of at most `MAX_ESCAPED_TOKEN` bytes.
 * `"toolInvocationSerialized"` is 24 chars (at most 144 bytes if every char is `\uXXXX`), so a
 * `\u` inside a longer markdown or code string body cannot spell it.
 */
const hasShortUnicodeToken = (bytes: Uint8Array): boolean => {
  for (let at = nextUnicode(bytes, 0); at !== -1; at = nextUnicode(bytes, at + 2)) {
    if (escaped(bytes, at)) continue;
    const min = Math.max(0, at - MAX_ESCAPED_TOKEN - 1);
    let open = at - 1;
    while (open >= min && (bytes[open] !== QUOTE || escaped(bytes, open))) open--;
    if (open < min) continue;
    const max = Math.min(bytes.length - 1, open + MAX_ESCAPED_TOKEN + 1);
    for (let i = at + 2; i <= max; i++) if (bytes[i] === QUOTE && !escaped(bytes, i)) return true;
  }
  return false;
};

const FIELDS = new Set([
  "modelId",
  "result",
  "completionTokens",
  "modelTotals",
  "modelState",
  "isSystemInitiated",
]);

/**
 * VS Code's chat session log, one file per session. The session counts once, from its first request;
 * a request is a turn unless VS Code started it, timed to when its response settled and
 * interrupted when cancelled; its tool calls count under their tool ids, an MCP server's as
 * `mcp:<server>`, and a subagent's on the subagent thread.
 */
export const copilotChatTranscripts: TranscriptFormat<CopilotChatState> = {
  // After skip, keep every object, including ones with escaped or spaced keys.
  markers: ["}"],
  freshInitialState: true,
  initial: () => ({ ids: [], requests: {} }),
  skip(line, state) {
    // Even an unrelated first object can invalidate the session.
    if (state.valid !== true) return state.valid === false;
    const head = line.slice(0, 128);
    const op = OPERATION.exec(head);
    if (!op || op[1] === "0") return false;
    if (op[1] !== "1" && op[1] !== "2") return true;
    if (op[2] !== "requests") return op[2] !== "workingDirectory";
    const field = REQUEST_FIELD.exec(head);
    if (!field) return false;
    if (field[2] === ",") return true;
    if (field[1] === "response")
      return !line.includes('"toolInvocationSerialized"') && !hasShortUnicodeToken(line.bytes);
    return op[1] !== "1" || !FIELDS.has(field[1]!);
  },
  quick(line, state, _parentNames, place) {
    if (line.length < 4096 || state.valid === false) return undefined;
    const head = line.slice(0, 128);
    if (head.startsWith('{"kind":0,')) {
      const entry = projectRecord(line, SNAPSHOT);
      return entry?.kind === 0 ? parseEntry(entry, state, place) : undefined;
    }
    if (!state.valid) return undefined;
    const match = QUICK_OP.exec(head);
    if (!match) return undefined;
    const [, kindStr, indexStr, fieldName] = match;
    let entry: Record<string, unknown> | undefined;
    let expectedLen: number;
    let allowKind2: boolean;
    if (indexStr === undefined) {
      entry = projectRecord(line, REQUESTS_UPDATE);
      expectedLen = 1;
      allowKind2 = true;
    } else if (fieldName === undefined) {
      if (kindStr !== "1") return undefined;
      entry = projectRecord(line, REQUEST_UPDATE);
      expectedLen = 2;
      allowKind2 = false;
    } else if (fieldName === "response") {
      entry = projectRecord(line, RESPONSE);
      expectedLen = 3;
      allowKind2 = true;
    } else {
      if (kindStr !== "1") return undefined;
      entry = projectRecord(line, RESULT);
      expectedLen = 3;
      allowKind2 = false;
    }
    if (
      !entry ||
      (entry.kind !== 1 && (!allowKind2 || entry.kind !== 2)) ||
      !Array.isArray(entry.k) ||
      entry.k.length !== expectedLen ||
      entry.k[0] !== "requests" ||
      (expectedLen >= 2 && typeof entry.k[1] !== "number") ||
      (expectedLen === 3 && entry.k[2] !== fieldName)
    )
      return undefined;
    return parseEntry(entry, state, place);
  },
  provisional: provisionalUsage,
  parse(line, state, place) {
    return parseEntry(jsonRecord(line), state, place);
  },
};
