// A session's start, its moments and rate limits, token steps, task ends and prompts.
import {
  lengthsPassed,
  byAgent,
  promptTone,
  recordedProject,
  repoOfRemote,
  viaHost,
  threadHash,
  toolName,
  wakeKind,
  type Fact,
  type Place,
} from "@loadsheet/kit";
import { projectOfCwd } from "../path.ts";
import { instantOf } from "../store-facts.ts";
import { toneCounts } from "../transcript-usage.ts";
import type { CodexState } from "../codex-transcripts.ts";
import {
  BUILT_IN_NAMESPACED_TOOLS,
  BUILT_IN_TOOLS,
  CALLS,
  codexVia,
  isoDay,
  serverOf,
} from "./listing.ts";
import { recordOf } from "../json.ts";

/**
 * The project a session ran in: its working directory keyed as the Files keys paths (`~/...` under
 * the home, absolute elsewhere), with the `owner/repo` of the git remote Codex recorded then as a
 * `recordedProject`, which the scan names by the folder's current remote while it has one.
 */
const projectOf = (payload: Record<string, unknown>, place: Place | undefined): string => {
  const url = recordOf(payload.git)?.repository_url;
  const repo = typeof url === "string" ? repoOfRemote(url) : undefined;
  const folder = projectOfCwd(payload.cwd, place);
  return repo === undefined ? folder : recordedProject(repo, folder);
};

/** A timestamp's UTC day and hour: an ISO string, or whole seconds since the epoch. */
export const momentOf = (
  value: unknown,
): { day: string; hour: number; at: number; ms: number } | undefined => {
  const instant =
    typeof value === "number"
      ? instantOf(value * 1000)
      : typeof value === "string"
        ? instantOf(value)
        : undefined;
  if (instant === undefined || instant.ms < 0) return undefined;
  return { day: instant.day, hour: instant.hour, at: instant.ms / 1000, ms: instant.ms };
};

/** A rate-limit window's reading: `used_percent`, `window_minutes`, `resets_at`. */
const windowOf = (value: unknown) => {
  const window = recordOf(value);
  const used = window?.used_percent;
  const minutes = window?.window_minutes;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return undefined;
  if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes < 0)
    return undefined;
  const resets = window?.resets_at;
  return {
    usedPercent: used,
    windowMinutes: minutes,
    ...(typeof resets === "number" && Number.isSafeInteger(resets) && resets >= 0
      ? { resetsAt: resets }
      : {}),
  };
};

/**
 * The rate-limit readings of a `token_count`, one Fact per window it names, and the limit reached
 * once when the event starts saying so: Codex repeats `rate_limit_reached_type` on every event
 * while the limit holds. The reach goes to the fuller window. Plan type and credits are not read.
 */
export const limitFacts = (
  limits: Record<string, unknown>,
  moment: { day: string; at: number },
  state: CodexState,
): Fact[] => {
  // The usage key has no quota bucket dimension. Non-default quotas must not change this gauge
  // or reset its reached state. Older snapshots omit the default bucket's ID.
  if (limits.limit_id != null && limits.limit_id !== "codex") return [];
  const primary = windowOf(limits.primary);
  const secondary = windowOf(limits.secondary);
  const reached = limits.rate_limit_reached_type != null;
  const reach = reached && !state.limited;
  state.limited = reached;
  if (primary === undefined && secondary === undefined) {
    return reach ? [{ type: "usage-limit", day: moment.day, windowMinutes: 0, reached: 1 }] : [];
  }
  const { day, at } = moment;
  if (primary !== undefined && secondary !== undefined) {
    const secondaryFullest = secondary.usedPercent > primary.usedPercent;
    return [
      {
        type: "usage-limit",
        day,
        at,
        ...primary,
        ...(reach && !secondaryFullest ? { reached: 1 } : {}),
      },
      {
        type: "usage-limit",
        day,
        at,
        ...secondary,
        ...(reach && secondaryFullest ? { reached: 1 } : {}),
      },
    ];
  }
  const only = primary ?? secondary!;
  return [{ type: "usage-limit", day, at, ...only, ...(reach ? { reached: 1 } : {}) }];
};

/**
 * The name a tool call counts under: `mcp:<server>` for a tool in an `mcp__<server>` namespace or
 * named `mcp__<server>__<tool>` only if the server was listed, else a known built-in or `other`.
 */
export const callTool = (
  kind: string,
  payload: Record<string, unknown>,
  state: CodexState,
): string => {
  const native = CALLS[kind];
  if (native !== undefined) return native;
  const name = typeof payload.name === "string" ? payload.name : undefined;
  const namespace = payload.namespace;
  if (typeof namespace === "string" && namespace.startsWith("mcp__")) {
    const server = namespace.slice(5);
    return toolName(state.servers.includes(server) ? `mcp:${server}` : undefined);
  }
  if (name?.startsWith("mcp__")) {
    const token = name.slice(5);
    const server = serverOf(token, state);
    return toolName(
      server !== undefined && token.length > server.length + 2 ? `mcp:${server}` : undefined,
    );
  }
  if (typeof namespace === "string" && namespace !== "") {
    return toolName(
      name !== undefined && BUILT_IN_NAMESPACED_TOOLS.get(namespace)?.has(name)
        ? `${namespace}.${name}`
        : undefined,
    );
  }
  return toolName(name !== undefined && BUILT_IN_TOOLS.has(name) ? name : undefined);
};

/**
 * The candidate name for a listed server's tool, `mcp:<server>/<tool>`, as the call names it.
 * A model can emit a call before Codex checks that the tool is available.
 */
export const callThreadTool = (
  payload: Record<string, unknown>,
  state: CodexState,
): string | undefined => {
  const name = typeof payload.name === "string" ? payload.name : undefined;
  if (name === undefined) return undefined;
  const namespace = payload.namespace;
  let server: string | undefined;
  let tool = name;
  if (typeof namespace === "string" && namespace.startsWith("mcp__")) {
    server = state.servers.includes(namespace.slice(5)) ? namespace.slice(5) : undefined;
  } else if (name.startsWith("mcp__")) {
    server = serverOf(name.slice(5), state);
    tool = name.slice(7 + (server?.length ?? 0));
  }
  if (server === undefined || tool === "" || toolName(tool) !== tool) return undefined;
  const label = `mcp:${server}`;
  return toolName(label) === label ? `${label}/${tool}` : undefined;
};

/** A successful MCP execution event, not a model's unverified function call or generic output. */
export const executedMcpTool = (payload: Record<string, unknown>, state: CodexState): Fact[] => {
  if (state.copying || !state.threadId || !state.mcpCalls) return [];
  const paginated = payload.type === "item_completed";
  const invocation = recordOf(paginated ? payload.item : payload.invocation);
  if (paginated && invocation?.type !== "McpToolCall") return [];
  const callId = paginated ? invocation?.id : payload.call_id;
  if (typeof callId !== "string") return [];
  const id = threadHash(callId);
  const call = state.mcpCalls[id];
  if (!call) return [];
  delete state.mcpCalls[id];
  const succeeded = paginated
    ? invocation?.status === "completed"
    : recordOf(recordOf(payload.result)?.Ok) !== undefined;
  if (!succeeded || typeof invocation?.server !== "string" || typeof invocation.tool !== "string")
    return [];
  const named = `mcp:${invocation.server}/${invocation.tool}`;
  if (toolName(invocation.tool) !== invocation.tool || threadHash(named) !== call.labelHash)
    return [];
  return [
    {
      type: "usage-tool",
      day: call.day,
      tool: call.tool,
      thread: state.thread ?? "main",
      threadId: state.threadId,
      ...(state.agent ? { agent: state.agent } : {}),
      calls: 0,
      named,
    },
  ];
};

/** A count Codex wrote: a whole number of 0 or more. */
const counted = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;

/** A usage object as `totals` keeps it: input, cached input, cache write, output, reasoning. */
const usageOf = (value: unknown): number[] | undefined => {
  const usage = recordOf(value);
  if (usage === undefined) return undefined;
  return [
    counted(usage.input_tokens),
    counted(usage.cached_input_tokens),
    counted(usage.cache_write_input_tokens),
    counted(usage.output_tokens),
    counted(usage.reasoning_output_tokens),
  ];
};

/**
 * The tokens of the requests since the last `token_count`: the step of the running totals. Totals
 * that went back (a thread that started counting again) count as they are, by the event's own
 * `last_token_usage` when it has one, as ccusage counts them. An event without totals counts its
 * `last_token_usage`; one whose totals did not move counts nothing.
 */
export const stepOf = (info: Record<string, unknown>, state: CodexState): number[] | undefined => {
  const total = usageOf(info.total_token_usage);
  if (total === undefined) return usageOf(info.last_token_usage);
  const previous = state.totals;
  state.totals = total;
  const p0 = previous === undefined ? 0 : previous[0]!;
  const p1 = previous === undefined ? 0 : previous[1]!;
  const p2 = previous === undefined ? 0 : previous[2]!;
  const p3 = previous === undefined ? 0 : previous[3]!;
  const p4 = previous === undefined ? 0 : previous[4]!;
  const t0 = total[0]!;
  const t1 = total[1]!;
  const t2 = total[2]!;
  const t3 = total[3]!;
  const t4 = total[4]!;
  if (t0 === p0 && t1 === p1 && t2 === p2 && t3 === p3 && t4 === p4) return undefined;
  if (t0 < p0 || t1 < p1 || t2 < p2 || t3 < p3 || t4 < p4) {
    return usageOf(info.last_token_usage) ?? total;
  }
  return [t0 - p0, t1 - p1, t2 - p2, t3 - p3, t4 - p4];
};

/**
 * A `compacted` line: the session's own compaction, not one a fork copied from its parent. Codex
 * writes no trigger, and a `/compact` leaves the same line as an automatic compaction, so none
 * counts as the user's.
 */
export const compaction = (state: CodexState): Fact[] => {
  const { day, via } = state;
  if (day === undefined || via === undefined || state.copying) return [];
  const first = !state.compacted;
  state.compacted = true;
  return [
    {
      type: "compaction",
      day,
      via,
      project: state.project ?? "unknown",
      thread: state.thread ?? "main",
      ...(state.threadId ? { threadId: state.threadId } : {}),
      ...(state.agent ? { agent: state.agent } : {}),
      manual: false,
      first,
    },
  ];
};

/**
 * How a task ended: `error` for an explicit terminal error, `done` for a completion from a
 * producer known to record terminal errors, `unknown` for an ambiguous completion, and
 * `interrupted` or `aborted` for a user stop or another abort. Undefined for other events.
 */
export const taskEnded = (
  payload: Record<string, unknown>,
  recordsTurnErrors = false,
): "done" | "error" | "unknown" | "interrupted" | "aborted" | undefined => {
  if (payload.type === "turn_aborted") {
    return payload.reason === "interrupted" ? "interrupted" : "aborted";
  }
  if (payload.type !== "task_complete") return undefined;
  if (recordOf(payload.error) !== undefined) return "error";
  return payload.error === null || (recordsTurnErrors && payload.error === undefined)
    ? "done"
    : "unknown";
};

/** Stable Codex has recorded terminal errors on `task_complete` since 0.145.0. */
export const recordsTurnErrors = (version: unknown): boolean => {
  if (typeof version !== "string") return false;
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version);
  return parts !== null && (Number(parts[1]) > 0 || Number(parts[2]) >= 145);
};

/**
 * A task's end: `task_complete`, or `turn_aborted` when the user stopped it. Its duration is
 * `duration_ms`, or the span from `started_at` to `completed_at`; a task without either is
 * counted untimed.
 */
export const taskEnd = (payload: Record<string, unknown>, state: CodexState): Fact[] => {
  const task = state.task;
  if (task === undefined || state.day === undefined || state.via === undefined) return [];
  state.task = undefined;
  const { duration_ms: duration, started_at: started, completed_at: completed } = payload;
  const ms =
    typeof duration === "number" && Number.isSafeInteger(duration) && duration >= 0
      ? duration
      : typeof started === "number" && typeof completed === "number" && completed >= started
        ? Math.round((completed - started) * 1000)
        : undefined;
  const interrupted = taskEnded(payload) === "interrupted";
  if (ms === undefined && !interrupted) return [];
  return [
    {
      type: "usage-turn",
      day: task.day,
      via: state.via,
      project: state.project ?? "unknown",
      thread: state.thread ?? "main",
      ...(interrupted ? { interrupted: 1 } : {}),
      ...(ms === undefined
        ? {}
        : { timed: 1, durationMs: ms, longer: lengthsPassed(undefined, ms) }),
    },
  ];
};

/**
 * What a rollout's first `session_meta` says of its session, as usage counts it: how it started,
 * whether it is a subagent's, the thread its requests count in, and whether it opens with a copy of
 * another thread's history. Undefined when the line has no date.
 */
export interface CodexSession {
  day: string;
  via: string;
  /** A fork or subagent, whose copied history runs until its own first `task_started`. */
  copying: boolean;
  /** When the session began, in whole seconds since the epoch. */
  since: number;
  thread: "main" | "subagent";
  project: string;
  /** The thread for the message walk: a subagent's is the thread that opened it. */
  threadId?: string;
  /** A nested subagent's proposed usage root, subject to the scan's rollout listing. */
  rootThreadId?: string;
  /** A subagent's own conversation, as `threadHash` gives it; absent for a main one. */
  agent?: string;
  /** The role its spawn named, trimmed; empty when it named none. */
  role: string;
}

export const codexSession = (
  payload: Record<string, unknown>,
  written: unknown,
  place: Place | undefined,
): CodexSession | undefined => {
  const stamp = isoDay(payload.timestamp) ? payload.timestamp : written;
  const day = isoDay(stamp);
  if (day === undefined) return undefined;
  const source = payload.source;
  const spawned = recordOf(source)?.subagent !== undefined;
  const thread = spawned || payload.thread_source === "subagent" ? "subagent" : "main";
  const spawn = recordOf(recordOf(recordOf(source)?.subagent)?.thread_spawn);
  // A subagent names its parent in its spawn, else in the thread it was forked from.
  const named = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const opener = named(
    spawn?.parent_thread_id ?? (thread === "subagent" ? payload.forked_from_id : undefined),
  );
  const own = named(payload.id);
  const session = named(payload.session_id);
  const nested = typeof spawn?.depth === "number" && spawn.depth > 1;
  const root =
    nested && opener !== undefined && own !== undefined && session !== undefined && session !== own
      ? session
      : opener;
  const id = opener ?? own;
  return {
    day,
    via: codexVia(payload.originator, source, spawned),
    copying: typeof payload.forked_from_id === "string" || spawned,
    since: Math.floor(Date.parse(String(stamp)) / 1000),
    thread,
    project: projectOf(payload, place),
    ...(id ? { threadId: threadHash(id) } : {}),
    ...(root !== undefined && root !== opener ? { rootThreadId: threadHash(root) } : {}),
    ...(id !== own && own ? { agent: threadHash(own) } : {}),
    role: typeof spawn?.agent_role === "string" ? spawn.agent_role.trim() : "",
  };
};

/**
 * Whether a `task_started` is the session's own first one, which ends the copy of its parent's
 * history: a copied one started before the session began (`since`, in whole seconds).
 */
export const endsCopy = (payload: Record<string, unknown>, since: number | undefined): boolean =>
  payload.type === "task_started" &&
  typeof payload.started_at === "number" &&
  since !== undefined &&
  payload.started_at >= since;

/**
 * Date the task's human prompt, with tone and spoken counters only for text. Generated messages
 * start a task but are not human prompts.
 */
export const promptFacts = (text: string | undefined, state: CodexState, time: number): Fact[] => {
  const task = state.task!;
  task.prompted = true;
  const driven = viaHost(state.via);
  if (text !== undefined && (byAgent(text, driven) || (driven && wakeKind(text) !== undefined)))
    return [];
  if (!Number.isNaN(time)) state.prompt = Math.floor(time / 1000);
  if (text === undefined) return [];
  const tone = promptTone(text);
  const where = {
    via: state.via!,
    project: state.project ?? "unknown",
    thread: "main",
  } as const;
  const facts: Fact[] = [
    {
      type: "usage-turn",
      day: task.day,
      ...where,
      spoke: 1,
      ...toneCounts(tone),
    },
  ];
  if (!state.spoke) {
    state.spoke = true;
    facts.push({ type: "usage-spoke", day: state.day!, ...where });
  }
  if (tone.yelled && !state.yelled) {
    state.yelled = true;
    facts.push({ type: "usage-yelled", day: state.day!, ...where });
  }
  return facts;
};
