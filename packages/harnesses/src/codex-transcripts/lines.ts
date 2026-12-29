// Reading each type of dated line into Facts.
import { requestHours, threadHash, type Fact, type Place } from "@loadsheet/kit";
import { pendingRecord, activeSince, timelineAt } from "../transcript-usage.ts";
import type { CodexState } from "../codex-transcripts.ts";
import {
  AGENT_ROLE,
  CODEX_INSTRUCTIONS,
  CODE_TOOL,
  type Instructions,
  type ListedInput,
  MCP_REF,
  PROJECT_INSTRUCTIONS,
  SKILL_NAME,
  SKILL_REF,
  SPAWN_AGENT,
  USER_SKILL,
  VERSION,
  expandBraces,
  instructionsFromFragment,
  readSkillListing,
  section,
  serverOf,
  skillAt,
  skillReadPaths,
  splitInstructions,
  texts,
  toolText,
} from "./listing.ts";
import { awaitsPrompt, requestOf } from "./skip.ts";
import {
  callThreadTool,
  callTool,
  codexSession,
  executedMcpTool,
  endsCopy,
  limitFacts,
  momentOf,
  promptFacts,
  stepOf,
  taskEnd,
} from "./usage.ts";
import { recordOf } from "../json.ts";

/** What one dated line's readers share: the rollout's state, its session's day and via, and the Facts so far. */
export interface LineRead {
  state: CodexState;
  facts: Fact[];
  day: string;
  via: string;
}

const listed = (read: LineRead, fact: ListedInput) =>
  read.facts.push({ type: "listed", day: read.day, via: read.via, ...fact });
const usedSkill = (read: LineRead, name: string, by: "model" | "user") => {
  const item = `skill:${name}`;
  read.facts.push(
    { type: "used", day: read.day, via: read.via, item, by },
    {
      type: "usage-skill",
      day: read.day,
      via: read.via,
      project: read.state.project ?? "unknown",
      thread: read.state.thread ?? "main",
      item,
    },
  );
};

const readSkills = (read: LineRead, body: string) => {
  if (read.state.skills) return;
  read.state.skills = true;
  readSkillListing(body, read.state, (fact) => listed(read, fact));
};
const readInstructions = (read: LineRead, parts: Instructions | undefined) => {
  if (read.state.instructions || parts === undefined) return;
  read.state.instructions = true;
  if (parts.user.length > 0) {
    listed(read, {
      item: `instructions:${CODEX_INSTRUCTIONS}`,
      chars: parts.user.length,
      bare: false,
    });
  }
  if (parts.project.length > 0) {
    listed(read, {
      item: `instructions:${PROJECT_INSTRUCTIONS}`,
      chars: parts.project.length,
      bare: false,
    });
  }
};
const turnSets = new WeakMap<string[], Set<string>>();

const turnSetOf = (turn: string[]): Set<string> => {
  let set = turnSets.get(turn);
  if (set === undefined || set.size !== turn.length) {
    set = new Set(turn);
    turnSets.set(turn, set);
  }
  return set;
};

const readServers = (read: LineRead, servers: [name: string, chars: number][]) => {
  if (read.state.mcp) return;
  read.state.mcp = true;
  const seen = new Set(read.state.servers);
  for (const [name, chars] of servers) {
    if (seen.has(name)) continue;
    seen.add(name);
    read.state.servers.push(name);
    listed(read, { item: `mcp:${name}`, chars, bare: false });
  }
};

/** A `session_meta` line: the session's start, read from the first one only. */
export const sessionMeta = (
  payload: Record<string, unknown>,
  timestamp: unknown,
  state: CodexState,
  place: Place | undefined,
): Fact[] => {
  if (state.started) return [];
  const session = codexSession(payload, timestamp, place);
  if (session === undefined) return [];
  const { day, via, thread, project, role, threadId, rootThreadId } = session;
  state.started = true;
  state.day = day;
  state.via = via;
  state.copying = session.copying;
  state.since = session.since;
  state.thread = thread;
  state.project = project;
  const usageThreadId = rootThreadId ?? threadId;
  if (usageThreadId) state.threadId = usageThreadId;
  const parent = rootThreadId === undefined ? undefined : threadId;
  const agent = session.agent ?? parent;
  if (agent) state.agent = agent;
  if (parent) state.nestedOpener = parent;
  const version = payload.cli_version;
  return [
    ...(state.agent && state.threadId && (AGENT_ROLE.test(role) || parent !== undefined)
      ? [
          {
            type: "usage-agent" as const,
            threadId: state.threadId,
            agent: state.agent,
            ...(AGENT_ROLE.test(role) ? { agentType: role } : {}),
            ...(parent === undefined ? {} : { parent }),
          },
        ]
      : []),
    {
      type: "session",
      day,
      via,
      ...(typeof version === "string" && VERSION.test(version) ? { version } : {}),
    },
    { type: "usage-session", day, via, project, thread },
  ];
};

/** A `world_state` line: what newer versions list, skills, instructions and MCP tools in one. */
export const worldState = (read: LineRead, payload: Record<string, unknown>): Fact[] => {
  const { facts } = read;
  const world = recordOf(payload.state);
  const body = recordOf(world?.host_skills)?.body;
  if (typeof body === "string") readSkills(read, body);
  const agents = recordOf(world?.agents_md);
  if (typeof agents?.text === "string") {
    readInstructions(read, splitInstructions(agents.text, !!agents.directory));
  }
  const tools = recordOf(world?.tools);
  if (tools) {
    readServers(
      read,
      Object.entries(tools).flatMap(([namespace, description]): [string, number][] =>
        namespace.startsWith("mcp__")
          ? [
              [
                namespace.slice(5),
                `- ${namespace}${typeof description === "string" && description ? `: ${description}` : ""}\n`
                  .length,
              ],
            ]
          : [],
      ),
    );
  }
  return facts;
};

/** An `event_msg` line: a task, token reading, or confirmed MCP invocation. */
export const eventMsg = (
  read: LineRead,
  payload: Record<string, unknown>,
  timestamp: unknown,
): Fact[] => {
  const { state, via } = read;
  // A fork's copy holds the parent's `task_started` events too, all started before the fork.
  if (endsCopy(payload, state.since)) state.copying = false;
  if (payload.type === "task_started") {
    if (state.copying) return [];
    delete state.mcpCalls;
    const moment = momentOf(payload.started_at) ?? momentOf(timestamp);
    if (moment === undefined) return [];
    const thread = state.thread ?? "main";
    state.task = { day: moment.day, subagents: false };
    return [
      {
        type: "usage-turn",
        day: moment.day,
        via,
        project: state.project ?? "unknown",
        thread,
        turns: 1,
      },
      { type: "usage-hour", day: moment.day, hour: moment.hour, thread, turns: 1 },
    ];
  }
  if (payload.type === "task_complete" || payload.type === "turn_aborted") {
    delete state.mcpCalls;
    return state.copying ? [] : taskEnd(payload, state);
  }
  if (payload.type === "mcp_tool_call_end" || payload.type === "item_completed")
    return executedMcpTool(payload, state);
  if (payload.type !== "token_count") return [];
  return tokenCount(read, payload, timestamp);
};

/** A `token_count` event: the step of the running totals, the rate limits, and the first context's size. */
const tokenCount = (
  read: LineRead,
  payload: Record<string, unknown>,
  timestamp: unknown,
): Fact[] => {
  const { state, facts, day, via } = read;
  const info = recordOf(payload.info);
  // A copy's totals are the parent's: the fork's own steps start from them.
  const step = info === undefined ? undefined : stepOf(info, state);
  const moment = momentOf(timestamp);
  const limits = recordOf(payload.rate_limits);
  if (limits && moment && !state.copying) facts.push(...limitFacts(limits, moment, state));
  if (step !== undefined && !state.copying && moment !== undefined) {
    const [input = 0, cached = 0, write = 0, output = 0, reasoning = 0] = step;
    const cacheRead = Math.min(cached, input);
    const cacheWrite = Math.min(write, input - cacheRead);
    if (input + output > 0) {
      const time = typeof timestamp === "string" ? moment.ms : Date.parse(String(timestamp));
      const activeSeconds = Number.isNaN(time) ? undefined : activeSince(state, time);
      const active = activeSeconds === undefined ? {} : { activeSeconds };
      facts.push({
        type: "usage-tokens",
        day: moment.day,
        via,
        project: state.project ?? "unknown",
        thread: state.thread ?? "main",
        model: state.model ?? "unknown",
        input: input - cacheRead - cacheWrite,
        output,
        reasoning: Math.min(reasoning, output),
        cacheRead,
        cacheWrite,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        cacheRewrite: 0,
        ...active,
        ...(state.threadId ? { threadId: state.threadId } : {}),
        ...(state.agent ? { agent: state.agent } : {}),
        ...(state.thread === "subagent" ? {} : { since: state.prompt ?? 0 }),
        ...timelineAt(time, state.thread ?? "main", state.agent),
        // A session the host marks `subagent` and gives no opener is a conversation of its own, but
        // off the activity timeline, which would draw it as its id's main chat.
        ...(state.threadId && !state.agent && state.thread === "subagent" && !Number.isNaN(time)
          ? { at: Math.floor(time / 1000), offTimeline: true as const }
          : {}),
      });
      const thread = state.thread ?? "main";
      facts.push(
        ...(Number.isNaN(time)
          ? [
              {
                type: "usage-hour" as const,
                day: moment.day,
                hour: moment.hour,
                thread,
                requests: 1,
              },
            ]
          : requestHours(time, thread, activeSeconds)),
      );
    }
  }
  if (state.tokens || state.copying) return facts;
  const tokens = recordOf(info?.last_token_usage)?.input_tokens;
  if (typeof tokens === "number" && tokens > 0) {
    state.tokens = true;
    facts.push({ type: "tokens", day, via, tokens });
    // The model's context window rides on the same event.
    const window = info?.model_context_window;
    if (typeof window === "number" && Number.isSafeInteger(window) && window > 0)
      facts.push({ type: "window", day, via, tokens: window });
  }
  return facts;
};

/** A `response_item` message: a listing, instructions, the user's prompt, or a skill the user named. */
export const responseMessage = (
  read: LineRead,
  payload: Record<string, unknown>,
  timestamp: unknown,
): Fact[] => {
  const { state, facts } = read;
  for (const text of texts(payload)) {
    if (payload.role === "developer" && text.startsWith("<skills_instructions>")) {
      const body = section(text, "</skills_instructions>");
      if (body !== undefined) readSkills(read, body);
    } else if (payload.role === "developer" && text.startsWith("<tools>\n")) {
      const body = section(text, "</tools>");
      if (body === undefined) continue;
      readServers(
        read,
        body.split("\n").flatMap((entry): [string, number][] => {
          const match = /^- mcp__([A-Za-z0-9_-]+)(?:: .*)?$/u.exec(entry);
          return match ? [[match[1]!, entry.length + 1]] : [];
        }),
      );
    } else if (payload.role === "user" && text.startsWith("# AGENTS.md instructions")) {
      readInstructions(read, instructionsFromFragment(text));
    } else if (payload.role === "user" && !state.copying) {
      const request = awaitsPrompt(state) ? requestOf(text) : undefined;
      if (request !== undefined)
        facts.push(...promptFacts(request, state, Date.parse(String(timestamp))));
      const name = USER_SKILL.exec(text)?.[1];
      if (name !== undefined && SKILL_NAME.test(name)) {
        const seen = turnSetOf(state.turn);
        if (!seen.has(name)) {
          seen.add(name);
          state.turn.push(name);
          usedSkill(read, name, "user");
        }
      }
    }
  }
  if (
    payload.role === "user" &&
    awaitsPrompt(state) &&
    Array.isArray(payload.content) &&
    payload.content.some((part) => recordOf(part)?.type === "input_image")
  ) {
    facts.push(...promptFacts(undefined, state, Date.parse(String(timestamp))));
  }
  return facts;
};

/** A tool call of the session's own: its tool, its turn's count, and the skills and MCP servers it uses. */
export const toolCall = (
  read: LineRead,
  kind: string,
  payload: Record<string, unknown>,
  timestamp: unknown,
): Fact[] => {
  const { state, facts, day, via } = read;
  const thread = state.thread ?? "main";
  const callDay = momentOf(timestamp)?.day ?? state.task?.day ?? day;
  const tool = callTool(kind, payload, state);
  const candidate = kind === "function_call" ? callThreadTool(payload, state) : undefined;
  if (candidate !== undefined && typeof payload.call_id === "string" && state.threadId) {
    (state.mcpCalls ??= pendingRecord())[threadHash(payload.call_id)] = {
      tool,
      day: callDay,
      labelHash: threadHash(candidate),
    };
  }
  facts.push({
    type: "usage-tool",
    day: callDay,
    thread,
    tool,
    ...(state.threadId ? { threadId: state.threadId } : {}),
    ...(state.agent ? { agent: state.agent } : {}),
  });
  if (state.task !== undefined) {
    const spawns = payload.name === SPAWN_AGENT && !state.task.subagents;
    if (spawns) state.task.subagents = true;
    facts.push({
      type: "usage-turn",
      day: state.task.day,
      via,
      project: state.project ?? "unknown",
      thread,
      toolCalls: 1,
      ...(spawns ? { withSubagents: 1 } : {}),
    });
  }
  if (payload.type !== "custom_tool_call" && payload.type !== "function_call") return facts;
  if (payload.name === "apply_patch") return facts;
  const text = toolText(payload) ?? "";
  // The model opens a skill by reading its SKILL.md; a search or listing that names one does not.
  if (state.listed.length > 0 && text.includes("SKILL.md")) {
    const references =
      payload.name === "read_file"
        ? [...text.matchAll(SKILL_REF)].map((match) => match[0])
        : skillReadPaths(text);
    if (references.length > 0) {
      const seen = turnSetOf(state.turn);
      for (const reference of references) {
        for (const path of expandBraces(reference)) {
          const name = skillAt(path, state);
          if (name === undefined || seen.has(name)) continue;
          seen.add(name);
          state.turn.push(name);
          usedSkill(read, name, "model");
        }
      }
    }
  }
  if (state.servers.length > 0) {
    const namespace = payload.namespace;
    const hasNs = typeof namespace === "string" && namespace.startsWith("mcp__");
    const code = payload.type === "custom_tool_call" && payload.name === CODE_TOOL;
    const hasCode = code && text.includes("mcp__");
    const name = typeof payload.name === "string" ? payload.name : "";
    const hasName = name.includes("mcp__");
    if (hasNs || hasCode || hasName) {
      const servers = new Set<string>();
      if (hasNs) {
        const server = serverOf(namespace.slice(5), state);
        if (server !== undefined) servers.add(server);
      }
      if (hasCode) {
        for (const match of text.matchAll(MCP_REF)) {
          const server = serverOf(match[1]!, state);
          if (server !== undefined) servers.add(server);
        }
      }
      if (hasName) {
        for (const match of name.matchAll(MCP_REF)) {
          const server = serverOf(match[1]!, state);
          if (server !== undefined) servers.add(server);
        }
      }
      for (const server of servers) {
        facts.push({ type: "used", day, via, item: `mcp:${server}`, by: "model" });
      }
    }
  }
  return facts;
};
