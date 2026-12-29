// Reading each type of line into Facts.
import {
  isRecord,
  requestHours,
  lengthsPassed,
  promptTone,
  toolName,
  viaHost,
  writtenBy,
  type Fact,
  type ParentNames,
} from "@loadsheet/kit";
import type { Day, Id, Thread } from "@loadsheet/schema";
import { NAME, SKILL_NAME } from "../claude-code-names.ts";
import { stringList } from "../json.ts";
import { pendingRecord, toneCounts } from "../transcript-usage.ts";
import type { ClaudeState, OpenTurn } from "../claude-code-transcripts.ts";
import {
  agentType,
  openedAgents,
  setPending,
  toolResults,
  unlistedCall,
  usageTokens,
} from "./agents.ts";
import {
  API_ERROR,
  BUILT_IN_AGENTS,
  BUILT_IN_TOOLS,
  COMMAND,
  type Json,
  NOT_PROMPTS,
  PEER_MESSAGE,
  PROJECT,
  RATE_LIMITED,
  SYNTHETIC_MODEL,
  count,
  idHash,
  instructionName,
  instructionServer,
  isPrompt,
  knownServer,
  mcpServer,
  mcpToolLabel,
  skillEntries,
  stopsTurn,
  userText,
} from "./records.ts";
import { COMPACT_BOUNDARY } from "./skip.ts";

/**
 * What one dated line's readers share: the transcript's state, the line, where its Facts count, and
 * the Facts so far.
 */
export interface LineRead {
  state: ClaudeState;
  record: Json;
  facts: Fact[];
  /** When the line was written, in ms since the epoch; NaN when it says no time. */
  time: number;
  moment: { day: Day; hour: number } | undefined;
  /** A subagent's line, in its own transcript or (in older versions) its parent's. */
  side: boolean;
  thread: Thread;
  /** The subagent the line names, hashed; undefined on the main chain and in older transcripts. */
  agent: string | undefined;
  threadId: string | undefined;
  day: Day;
  via: string;
  project: string;
  parentNames: ParentNames | undefined;
}

/** The counters of a turn Fact. */
type UsageTurnCounts = Omit<
  Extract<Fact, { type: "usage-turn" }>,
  "day" | "via" | "project" | "thread"
>;

export const listed = (read: LineRead, item: Id, chars: number, bare: boolean) => {
  if (read.side || read.state.listed[item]) return;
  read.state.listed[item] = true;
  read.facts.push({ type: "listed", day: read.day, via: read.via, item, chars, bare });
};
const used = (read: LineRead, item: Id, by: "model" | "user") => {
  const { day, via, project, thread } = read;
  read.facts.push({ type: "used", day, via, item, by });
  if (item.startsWith("skill:")) {
    read.facts.push({ type: "usage-skill", day, via, project, thread, item });
  }
};
/**
 * Whether a name the model or the user wrote names a skill: one with a space counts only when the
 * session listed that skill.
 */
const skillNamed = (state: ClaudeState, name: string) =>
  NAME.test(name) || (SKILL_NAME.test(name) && state.listed[`skill:${name}`] === true);
const turnFact = (read: LineRead, turn: OpenTurn, counts: Omit<UsageTurnCounts, "type">) => {
  const { via, project, thread } = read;
  read.facts.push({ type: "usage-turn", day: turn.day, via, project, thread, ...counts });
};
/** A line of the turn in progress: the turn now runs until it. */
const extend = (read: LineRead, turn: OpenTurn) => {
  const { time } = read;
  if (Number.isNaN(time) || turn.end === undefined || time <= turn.end) return;
  const ms = (turn.ms ?? 0) + time - turn.end;
  const longer = lengthsPassed(turn.timed ? turn.ms : undefined, ms);
  turnFact(read, turn, {
    durationMs: time - turn.end,
    ...(turn.timed ? {} : { timed: 1 }),
    ...(longer.length ? { longer } : {}),
  });
  turn.timed = true;
  turn.ms = ms;
  turn.end = time;
};
const reached = (read: LineRead) =>
  read.facts.push({
    type: "usage-limit",
    day: read.moment?.day ?? read.day,
    windowMinutes: 0,
    reached: 1,
  });

/** An `attachment` line: an item the session lists. */
export const readAttachment = (read: LineRead) => {
  const { record, state, side, parentNames } = read;
  // A subagent's listing is its parent's to count, and the parent counts it.
  const attachment = isRecord(record.attachment) ? record.attachment : {};
  if (
    side &&
    attachment.type !== "mcp_instructions_delta" &&
    attachment.type !== "deferred_tools_delta"
  )
    return;
  switch (attachment.type) {
    case "skill_listing": {
      const content = typeof attachment.content === "string" ? attachment.content : "";
      for (const { name, chars, bare } of skillEntries(stringList(attachment.names), content)) {
        if (SKILL_NAME.test(name)) listed(read, `skill:${name}`, chars, bare);
      }
      break;
    }
    case "agent_listing_delta": {
      for (const name of [
        ...stringList(attachment.builtInTypes),
        ...stringList(attachment.builtInPluginTypes),
      ]) {
        if (NAME.test(name)) state.builtIn[name] = true;
      }
      const linesByName = new Map<string, string>();
      for (const text of stringList(attachment.addedLines)) {
        if (!text.startsWith("- ")) continue;
        const space = text.indexOf(" ", 2);
        if (space === -1) {
          const key = text.slice(2);
          if (key && !linesByName.has(key)) linesByName.set(key, text);
          continue;
        }
        if (space > 3 && text.charCodeAt(space - 1) === 0x3a) {
          const key = text.slice(2, space - 1);
          if (!linesByName.has(key)) linesByName.set(key, text);
        }
        if (space > 2 && text.charCodeAt(space + 1) === 0x28) {
          const key = text.slice(2, space);
          if (!linesByName.has(key)) linesByName.set(key, text);
        }
      }
      for (const name of stringList(attachment.addedTypes)) {
        if (!NAME.test(name) || state.builtIn[name]) continue;
        const entry = linesByName.get(name);
        listed(read, `subagent:${name}`, (entry ?? `- ${name}`).length + 1, entry === undefined);
      }
      break;
    }
    case "mcp_instructions_delta": {
      const blocks = Array.isArray(attachment.addedBlocks) ? attachment.addedBlocks : [];
      stringList(attachment.addedNames).forEach((name, index) => {
        const server = instructionServer(name);
        if (server === undefined) return;
        (state.knownMcp ??= {})[`mcp:${server}`] = true;
        if (side) return;
        const block = blocks[index];
        state.mcp[server] =
          (state.mcp[server] ?? 0) + (typeof block === "string" ? block.length : 0);
      });
      break;
    }
    case "deferred_tools_delta": {
      const lines = Array.isArray(attachment.addedLines) ? attachment.addedLines : [];
      stringList(attachment.addedNames).forEach((tool, index) => {
        const server = knownServer(tool, state.knownMcp, parentNames) ?? mcpServer(tool);
        if (server === undefined) return;
        (state.knownMcp ??= {})[`mcp:${server}`] = true;
        const label = mcpToolLabel(tool, server);
        if (label !== undefined) (state.listedMcpTools ??= {})[label] = true;
        if (side) return;
        const text = lines[index];
        state.mcp[server] =
          (state.mcp[server] ?? 0) + (typeof text === "string" ? text.length + 1 : 0);
      });
      break;
    }
    case "instructions": {
      // Project files share ids, so one id's files add up until the turn starts, as MCP
      // servers do. A file that loads later for an id the session listed, such as one
      // reloaded after /compact, is not counted again.
      for (const file of Array.isArray(attachment.files) ? attachment.files : []) {
        if (!isRecord(file) || typeof file.path !== "string") continue;
        const name = instructionName(file.path, typeof file.type === "string" ? file.type : "");
        if (name === undefined) continue;
        const item = `instructions:${name}`;
        const chars = typeof file.content === "string" ? file.content.length : 0;
        if (!name.startsWith(PROJECT)) listed(read, item, chars, false);
        else if (!state.listed[item]) state.project[item] = (state.project[item] ?? 0) + chars;
      }
      break;
    }
  }
};

/** A `user` line: a prompt that starts a turn, a stop that ends one, or a tool's result. */
export const readUser = (read: LineRead) => {
  const { record, state, facts, time, moment, side, thread, agent, threadId, day, via, project } =
    read;
  const command = state.command;
  delete state.command;
  // A skill or custom command run as `/name` expands into the next line, marked meta; a
  // built-in command such as /compact does not.
  const expansion = command !== undefined && record.isMeta === true;
  if (expansion) used(read, `skill:${command}`, "user");
  const text = userText(record.message);
  const match = COMMAND.exec(text ?? "");
  const name = match?.[1]?.trim();
  if (name !== undefined && skillNamed(state, name)) state.command = name;
  const open = state.open?.[thread];
  const result = isRecord(record.toolUseResult) ? record.toolUseResult : undefined;
  // Who wrote the line's text; of a turn a harness's notification started, only the kind is
  // kept, never its text.
  const author = text === undefined ? undefined : writtenBy(text, { driven: viaHost(via) });
  const wake =
    thread === "main" && !expansion && result === undefined && author?.by === "wake"
      ? author.kind
      : undefined;
  if (wake && threadId)
    facts.push({
      type: "usage-wake",
      day: moment?.day ?? day,
      via,
      project,
      thread,
      kind: wake,
      threadId,
    });
  const agentId = result?.agentId;
  if (!side && threadId && typeof agentId === "string" && agentId) {
    facts.push(...agentType(record.message, result, agentId, threadId, state));
  }
  if (side && threadId && agent !== undefined && state.agents) {
    facts.push(...openedAgents(record.message, threadId, agent, state));
  }
  if (state.calls) facts.push(...toolResults(record, state));
  if (open && stopsTurn(record)) {
    extend(read, open);
    turnFact(read, open, { interrupted: 1 });
    delete state.open?.[thread];
  } else if (expansion || (match === null && isPrompt(record))) {
    const turn: OpenTurn = {
      day: moment?.day ?? day,
      ...(Number.isNaN(time) ? {} : { end: time }),
      timed: false,
      subagents: false,
    };
    state.open = { ...state.open, [thread]: turn };
    // Only a prompt the user wrote has a tone; a subagent's comes from its parent, a skill's
    // from its file, and a delegated task's brief from the agent that sent it.
    const spoke =
      !expansion && thread === "main" && text !== undefined && text !== "" && author?.by === "user";
    const tone = spoke ? promptTone(text) : undefined;
    // A turn the user started, with or without text, as an image alone: its time bounds the
    // spend after a pull request. A notification's or another agent's does not.
    const human = thread === "main" && (author === undefined || author.by === "user");
    if ((human || expansion) && thread === "main" && !Number.isNaN(time))
      state.since = Math.floor(time / 1000);
    turnFact(read, turn, {
      turns: 1,
      ...(spoke ? { spoke: 1 } : {}),
      ...toneCounts(tone),
    });
    // A session's tone counts only for the thread the file was counted as a session of.
    const counted = state.session === thread;
    if (spoke && counted && !state.spoke?.[thread]) {
      state.spoke = { ...state.spoke, [thread]: true };
      facts.push({ type: "usage-spoke", day, via, project, thread });
    }
    if (tone?.yelled && counted && !state.yelled?.[thread]) {
      state.yelled = { ...state.yelled, [thread]: true };
      facts.push({ type: "usage-yelled", day, via, project, thread });
    }
    if (moment) facts.push({ type: "usage-hour", ...moment, thread, turns: 1 });
  } else if (
    open &&
    (record.origin !== undefined ||
      match !== null ||
      NOT_PROMPTS.some((tag) => text?.trimStart().startsWith(tag)) ||
      PEER_MESSAGE.test(text?.trimStart() ?? ""))
  ) {
    // A notification, a peer's message or a built-in command came in after the turn's last
    // reply: what answers it is no part of that turn.
    delete state.open?.[thread];
  }
};

/** A `system` line: a retried request's rate limit, or a compaction. */
export const readSystem = (read: LineRead) => {
  const { record, state, facts, day, via, project, thread, threadId, agent } = read;
  const error = isRecord(record.error) ? record.error : undefined;
  if (record.subtype === API_ERROR && error?.status === RATE_LIMITED) {
    // Each retry writes a line; a run of them is one limit hit.
    if (record.retryAttempt === 1 || !state.limited) reached(read);
    state.limited = true;
  }
  if (record.subtype === COMPACT_BOUNDARY) {
    const metadata = isRecord(record.compactMetadata) ? record.compactMetadata : {};
    facts.push({
      type: "compaction",
      day,
      via,
      project,
      thread,
      ...(threadId === undefined ? {} : { threadId }),
      ...(agent === undefined ? {} : { agent }),
      manual: metadata.trigger === "manual",
      first: state.compacted !== true,
    });
    state.compacted = true;
  }
};

/** An `assistant` line: a request's tokens, its tool calls, and the items they use. */
export const readAssistant = (read: LineRead, message: Json) => {
  const {
    record,
    state,
    facts,
    time,
    moment,
    side,
    thread,
    agent,
    threadId,
    day,
    via,
    project,
    parentNames,
  } = read;
  const open = state.open?.[thread];
  if (open) extend(read, open);
  if (
    record.isApiErrorMessage === true &&
    (record.error === "rate_limit" || record.apiErrorStatus === RATE_LIMITED)
  ) {
    if (!state.limited) reached(read);
    state.limited = true;
  }
  if (!side && !state.tokens && isRecord(message.usage) && message.model !== SYNTHETIC_MODEL) {
    state.tokens = true;
    const usage = message.usage;
    const tokens =
      count(usage.input_tokens) +
      count(usage.cache_creation_input_tokens) +
      count(usage.cache_read_input_tokens);
    facts.push({
      type: "tokens",
      day,
      via,
      tokens,
      ...(threadId === undefined || Number.isNaN(time)
        ? {}
        : { threadId, project, at: Math.floor(time / 1000) }),
    });
  }
  if (isRecord(message.usage) && message.model !== SYNTHETIC_MODEL) {
    const id = typeof message.id === "string" ? idHash(message.id) : undefined;
    // Claude Code writes a message once per content block, each line with the same usage.
    if (id === undefined || id !== state.last) {
      if (id === undefined) delete state.last;
      else state.last = id;
      delete state.limited;
      const tokens = usageTokens(
        message.usage,
        message.model,
        time,
        state,
        thread,
        threadId,
        agent,
      );
      facts.push(thread === "main" ? { ...tokens, since: state.since ?? 0 } : tokens);
      if (moment) facts.push(...requestHours(time, thread, tokens.activeSeconds));
    }
  }
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (!isRecord(block) || block.type !== "tool_use" || typeof block.name !== "string") continue;
    const input = isRecord(block.input) ? block.input : {};
    const server = knownServer(block.name, state.knownMcp, side ? parentNames : undefined);
    const tool = toolName(
      server !== undefined
        ? `mcp:${server}`
        : BUILT_IN_TOOLS.has(block.name)
          ? block.name
          : undefined,
    );
    const label = server === undefined ? undefined : mcpToolLabel(block.name, server);
    const threadTool =
      label !== undefined && (state.listedMcpTools?.[label] || (side && parentNames?.has(label)))
        ? label
        : undefined;
    const call = {
      day: moment?.day ?? day,
      thread,
      ...(threadTool === undefined ? {} : { threadTool }),
      ...(agent === undefined ? {} : { agent }),
      tool,
    };
    facts.push({
      type: "usage-tool",
      ...call,
      ...(threadId === undefined ? {} : { threadId }),
      ...(server === undefined && block.name.startsWith("mcp__") ? { unattributedMcp: 1 } : {}),
    });
    if (typeof block.id === "string" && threadId !== undefined) {
      const id = idHash(block.id);
      const needsReplay = label !== undefined && threadTool === undefined;
      setPending((state.calls ??= pendingRecord()), id, {
        ...call,
        threadId,
        ...(needsReplay ? { needsReplay: true } : {}),
      });
      if (needsReplay) unlistedCall(state, id, label);
    }
    if (open) {
      const spawns = (block.name === "Agent" || block.name === "Task") && !open.subagents;
      if (spawns) open.subagents = true;
      turnFact(read, open, { toolCalls: 1, ...(spawns ? { withSubagents: 1 } : {}) });
    }
    if (block.name === "Skill") {
      const name = typeof input.skill === "string" ? input.skill.trim().replace(/^\//u, "") : "";
      if (skillNamed(state, name)) used(read, `skill:${name}`, "model");
    } else if (block.name === "Agent" || block.name === "Task") {
      const name =
        typeof input.subagent_type === "string" ? input.subagent_type.trim() : "general-purpose";
      if (NAME.test(name) && !state.builtIn[name] && !BUILT_IN_AGENTS.includes(name)) {
        used(read, `subagent:${name}`, "model");
      }
      // A subagent's own call is kept with or without a plain type: its result is the only
      // line that says which subagent it opened.
      if ((side ? agent !== undefined : NAME.test(name)) && typeof block.id === "string") {
        setPending(
          (state.agents ??= pendingRecord()),
          idHash(block.id),
          NAME.test(name) ? name : "",
        );
      }
    } else if (server !== undefined) {
      used(read, `mcp:${server}`, "model");
    }
  }
};
