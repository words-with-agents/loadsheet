// Reading Claude Code's `user` tool-result lines and large `assistant` lines straight from their
// bytes. Every skipped JSON value is validated strictly against RFC 8259, so a line `parse` would
// reject or handle specially falls back to `parse` without changing `state`.
import {
  lengthsPassed,
  requestHours,
  threadHash,
  toolName,
  type Fact,
  type LineBytes,
  type ParentNames,
} from "@loadsheet/kit";
import type { Thread } from "@loadsheet/schema";
import { NAME, SKILL_NAME } from "../claude-code-names.ts";
import type { ClaudeState } from "../claude-code-transcripts.ts";
import {
  CLOSE_BRACKET,
  asciiEnd,
  isTrue,
  members,
  optionalAscii,
  readNonNegInt,
  skipSpace,
  unproven,
  valueEnd,
} from "../json-bytes.ts";
import { pendingRecord, BRACKET, COMMA, OPEN, QUOTE, holdsAt } from "../transcript-usage.ts";
import { instantOf } from "../store-facts.ts";
import {
  sessionHash,
  agentType,
  answered,
  setPending,
  unlistedCall,
  usageTokens,
} from "./agents.ts";
import {
  BUILT_IN_AGENTS,
  BUILT_IN_TOOLS,
  type Json,
  SYNTHETIC_MODEL,
  bytesHash,
  count,
  knownServer,
  mcpToolLabel,
} from "./records.ts";
import { isEmpty, isToken, knownAssistant } from "./skip.ts";

/** One result: where its call's id sits, quotes left out, and whether it says the call failed. */
type Result = [start: number, end: number, error: boolean];

const SYSTEM_REMINDER = "<system-reminder>";
const ASSISTANT_HEAD_BYTES = 2048;
const ASSISTANT_TAIL_BYTES = 1024;
const ASSISTANT_TOKEN = '"assistant"';

const hasAsciiIn = (slice: Uint8Array, ascii: string): boolean => {
  const first = ascii.charCodeAt(0);
  const limit = slice.length - ascii.length;
  for (
    let at = slice.indexOf(first, 0);
    at !== -1 && at <= limit;
    at = slice.indexOf(first, at + 1)
  ) {
    if (holdsAt(slice, at, ascii)) return true;
  }
  return false;
};

/**
 * The results a message's `content` holds, when every block is a `tool_result`, an `image`, or a
 * `<system-reminder>` text block. Returns where the array ends.
 */
const readContent = (bytes: Uint8Array, at: number, results: Result[]) => {
  if (bytes[at] !== BRACKET) unproven();
  at = skipSpace(bytes, at + 1);
  if (bytes[at] === CLOSE_BRACKET) return at + 1;
  for (;;) {
    // JSON.parse keeps a key's last value; so does each assignment here.
    let blockType: "tool_result" | "image" | "text" | undefined;
    let id: readonly [number, number] | undefined;
    let hasToolUseId: true | undefined;
    let error = false;
    let textReminder: boolean | undefined;
    at = skipSpace(
      bytes,
      members(bytes, at, (key, keyEnd, value) => {
        const end = valueEnd(bytes, value);
        if (isToken(bytes, key, keyEnd, "type")) {
          if (bytes[value] !== QUOTE) unproven();
          if (isToken(bytes, value, end - 1, "tool_result")) blockType = "tool_result";
          else if (isToken(bytes, value, end - 1, "image")) blockType = "image";
          else if (isToken(bytes, value, end - 1, "text")) blockType = "text";
          else unproven();
        } else if (isToken(bytes, key, keyEnd, "tool_use_id")) {
          hasToolUseId = true;
          if (bytes[value] !== QUOTE) id = undefined;
          else if (asciiEnd(bytes, value) === end - 1) id = [value + 1, end - 1];
          else unproven();
        } else if (isToken(bytes, key, keyEnd, "is_error")) error = isTrue(bytes, value);
        else if (isToken(bytes, key, keyEnd, "text")) {
          textReminder =
            bytes[value] === QUOTE &&
            end - value - 2 >= SYSTEM_REMINDER.length &&
            holdsAt(bytes, value + 1, SYSTEM_REMINDER);
        }
        return end;
      }),
    );
    if (blockType === undefined) unproven();
    if (blockType === "tool_result") {
      if (id !== undefined) results.push([id[0], id[1], error]);
    } else {
      if (hasToolUseId) unproven();
      if (blockType === "text" && textReminder !== true) unproven();
    }
    if (bytes[at] === CLOSE_BRACKET) return at + 1;
    if (bytes[at] !== COMMA) unproven();
    at = skipSpace(bytes, at + 1);
  }
};

/**
 * `parse`'s Facts for a `user` line holding tools' results (optionally alongside `image` or
 * `<system-reminder>` text blocks, and optional `toolUseResult.agentId`), with `state` changed as
 * `parse` changes it; undefined, with `state` as it was, for any line where `parse` may do more
 * or that cannot be validated strictly from its bytes.
 */
const results = (line: LineBytes, state: ClaudeState): Fact[] | undefined => {
  if (
    state.day === undefined ||
    state.command !== undefined ||
    !isEmpty(state.mcp) ||
    !isEmpty(state.project) ||
    !line.includes('"tool_result"')
  )
    return undefined;
  const { bytes } = line;
  const found: Result[] = [];
  let user = false;
  let message = false;
  let content = false;
  let side: boolean | undefined;
  let sessionIdStart = -1;
  let sessionIdEnd = -1;
  let agentIdStart = -1;
  let agentIdEnd = -1;
  let agentTypeStart = -1;
  let agentTypeEnd = -1;
  try {
    const end = members(bytes, skipSpace(bytes, 0), (key, keyEnd, value) => {
      // Claude Code writes a user line's type before its message, and other lines' after their
      // message or attachment: this stops before reading those, without a throw's cost.
      if (!user && (bytes[value] === OPEN || bytes[value] === BRACKET)) return -1;
      if (isToken(bytes, key, keyEnd, "message")) {
        if (message) unproven();
        message = true;
        return members(bytes, value, (inner, innerEnd, blocks) => {
          if (!isToken(bytes, inner, innerEnd, "content")) return valueEnd(bytes, blocks);
          if (content) unproven();
          content = true;
          return readContent(bytes, blocks, found);
        });
      }
      if (isToken(bytes, key, keyEnd, "toolUseResult")) {
        agentIdStart = -1;
        agentTypeStart = -1;
        if (bytes[value] !== OPEN) return valueEnd(bytes, value);
        return members(bytes, value, (inner, innerEnd, result) => {
          const resultEnd = valueEnd(bytes, result);
          if (isToken(bytes, inner, innerEnd, "agentId")) {
            if (bytes[result] === QUOTE) {
              if (asciiEnd(bytes, result) !== resultEnd - 1) unproven();
              agentIdStart = result + 1;
              agentIdEnd = resultEnd - 1;
            } else {
              agentIdStart = -1;
            }
          } else if (isToken(bytes, inner, innerEnd, "agentType")) {
            if (bytes[result] === QUOTE) {
              if (asciiEnd(bytes, result) !== resultEnd - 1) unproven();
              agentTypeStart = result + 1;
              agentTypeEnd = resultEnd - 1;
            } else {
              agentTypeStart = -1;
            }
          } else if (isToken(bytes, inner, innerEnd, "interrupted") && isTrue(bytes, result)) {
            unproven();
          }
          return resultEnd;
        });
      }
      const end = valueEnd(bytes, value);
      if (isToken(bytes, key, keyEnd, "type")) {
        if (bytes[value] !== QUOTE || !isToken(bytes, value, end - 1, "user")) return -1;
        user = true;
      } else if (isToken(bytes, key, keyEnd, "isSidechain")) side = isTrue(bytes, value);
      else if (isToken(bytes, key, keyEnd, "sessionId")) {
        if (bytes[value] !== QUOTE) sessionIdStart = -1;
        else if (asciiEnd(bytes, value) === end - 1) {
          sessionIdStart = value + 1;
          sessionIdEnd = end - 1;
        } else sessionIdStart = -2;
      } else if (isToken(bytes, key, keyEnd, "origin")) unproven();
      return end;
    });
    if (end === -1 || skipSpace(bytes, end) !== bytes.length || found.length === 0)
      return undefined;
  } catch {
    return undefined;
  }
  // The main chain's first line starts the session; a subagent's pending Agent call is parsed from text.
  if (side ? state.agents !== undefined : !state.started) return undefined;
  const hasAgentId = !side && agentIdStart !== -1 && agentIdEnd > agentIdStart;
  if (hasAgentId && sessionIdStart === -2) return undefined;
  const facts: Fact[] = [];
  if (hasAgentId && sessionIdStart !== -1 && sessionIdEnd > sessionIdStart) {
    facts.push(
      ...agentType(
        { content: [{ tool_use_id: line.slice(found[0]![0], found[0]![1]) }] },
        agentTypeStart !== -1 ? { agentType: line.slice(agentTypeStart, agentTypeEnd) } : {},
        line.slice(agentIdStart, agentIdEnd),
        sessionHash(state, line.slice(sessionIdStart, sessionIdEnd)),
        state,
      ),
    );
  }
  for (const [start, end, error] of found)
    answered(state, bytesHash(bytes, start, end), error, facts);
  return facts;
};

/** Minimum byte length for the `assistant` byte-scanner; short lines stay on `JSON.parse`. */
const ASSISTANT_MIN_BYTES = 2048;

interface ToolUseSpan {
  nameStart: number;
  nameEnd: number;
  idStart: number;
  idEnd: number;
  inputStart: number;
  name: string;
  skill?: string;
  subagentType?: string;
}

const readUsageBytes = (line: LineBytes, at: number): { usage: Json; end: number } => {
  const { bytes } = line;
  const usage: Json = {};
  const end = members(bytes, at, (key, keyEnd, value) => {
    if (isToken(bytes, key, keyEnd, "cache_creation")) {
      if (bytes[value] !== OPEN) {
        usage.cache_creation = undefined;
        return valueEnd(bytes, value);
      }
      const split: Json = {};
      usage.cache_creation = split;
      return members(bytes, value, (inner, innerEnd, innerValue) => {
        const innerEndPos = valueEnd(bytes, innerValue);
        if (isToken(bytes, inner, innerEnd, "ephemeral_5m_input_tokens")) {
          split.ephemeral_5m_input_tokens = readNonNegInt(line, innerValue, innerEndPos);
        } else if (isToken(bytes, inner, innerEnd, "ephemeral_1h_input_tokens")) {
          split.ephemeral_1h_input_tokens = readNonNegInt(line, innerValue, innerEndPos);
        }
        return innerEndPos;
      });
    }
    if (isToken(bytes, key, keyEnd, "output_tokens_details")) {
      if (bytes[value] !== OPEN) {
        usage.output_tokens_details = undefined;
        return valueEnd(bytes, value);
      }
      const details: Json = {};
      usage.output_tokens_details = details;
      return members(bytes, value, (inner, innerEnd, innerValue) => {
        const innerEndPos = valueEnd(bytes, innerValue);
        if (isToken(bytes, inner, innerEnd, "thinking_tokens")) {
          details.thinking_tokens = readNonNegInt(line, innerValue, innerEndPos);
        }
        return innerEndPos;
      });
    }
    const end = valueEnd(bytes, value);
    if (isToken(bytes, key, keyEnd, "input_tokens")) {
      usage.input_tokens = readNonNegInt(line, value, end);
    } else if (isToken(bytes, key, keyEnd, "output_tokens")) {
      usage.output_tokens = readNonNegInt(line, value, end);
    } else if (isToken(bytes, key, keyEnd, "cache_creation_input_tokens")) {
      usage.cache_creation_input_tokens = readNonNegInt(line, value, end);
    } else if (isToken(bytes, key, keyEnd, "cache_read_input_tokens")) {
      usage.cache_read_input_tokens = readNonNegInt(line, value, end);
    }
    return end;
  });
  return { usage, end };
};

const readAssistantContent = (bytes: Uint8Array, at: number, toolUses: ToolUseSpan[]): number => {
  if (bytes[at] !== BRACKET) return valueEnd(bytes, at);
  at = skipSpace(bytes, at + 1);
  if (bytes[at] === CLOSE_BRACKET) return at + 1;
  for (;;) {
    if (bytes[at] === OPEN) {
      let isToolUse: boolean | undefined;
      let nameStart = -1;
      let nameEnd = -1;
      let idStart = -1;
      let idEnd = -1;
      let inputStart = -1;
      at = skipSpace(
        bytes,
        members(bytes, at, (key, keyEnd, value) => {
          const end = valueEnd(bytes, value);
          if (isToken(bytes, key, keyEnd, "type")) {
            if (bytes[value] === QUOTE) {
              if (asciiEnd(bytes, value) !== end - 1) unproven();
              isToolUse = isToken(bytes, value, end - 1, "tool_use");
            } else {
              isToolUse = false;
            }
          } else if (isToken(bytes, key, keyEnd, "name")) {
            if (bytes[value] === QUOTE) {
              if (asciiEnd(bytes, value) !== end - 1) unproven();
              nameStart = value + 1;
              nameEnd = end - 1;
            } else {
              nameStart = -1;
            }
          } else if (isToken(bytes, key, keyEnd, "id")) {
            if (bytes[value] === QUOTE) {
              if (asciiEnd(bytes, value) !== end - 1) unproven();
              idStart = value + 1;
              idEnd = end - 1;
            } else {
              idStart = -1;
            }
          } else if (isToken(bytes, key, keyEnd, "input")) {
            inputStart = value;
          }
          return end;
        }),
      );
      if (isToolUse && nameStart !== -1) {
        toolUses.push({ nameStart, nameEnd, idStart, idEnd, inputStart, name: "" });
      }
    } else {
      at = skipSpace(bytes, valueEnd(bytes, at));
    }
    if (bytes[at] === CLOSE_BRACKET) return at + 1;
    if (bytes[at] !== COMMA) unproven();
    at = skipSpace(bytes, at + 1);
  }
};

const readInputField = (line: LineBytes, start: number, fieldName: string): string | undefined => {
  const { bytes } = line;
  if (start === -1 || bytes[start] !== OPEN) return undefined;
  let found: string | undefined;
  members(bytes, start, (key, keyEnd, value) => {
    const end = valueEnd(bytes, value);
    if (isToken(bytes, key, keyEnd, fieldName)) found = optionalAscii(line, value, end);
    return end;
  });
  return found;
};

/**
 * `parse`'s Facts for a large `assistant` line read straight from its bytes, skipping UTF-8
 * decoding and allocation of `thinking`, `text`, `signature`, and tool `input` payloads while
 * strictly validating them as RFC 8259 JSON.
 */
const quickAssistant = (
  line: LineBytes,
  state: ClaudeState,
  parentNames?: ParentNames,
  assistant = false,
): Fact[] | undefined => {
  if (
    line.length < ASSISTANT_MIN_BYTES ||
    state.day === undefined ||
    !isEmpty(state.mcp) ||
    !isEmpty(state.project)
  ) {
    return undefined;
  }
  const { bytes } = line;
  if (
    !assistant &&
    !hasAsciiIn(
      bytes.length <= ASSISTANT_TAIL_BYTES ? bytes : bytes.subarray(-ASSISTANT_TAIL_BYTES),
      ASSISTANT_TOKEN,
    ) &&
    !hasAsciiIn(
      bytes.length <= ASSISTANT_HEAD_BYTES ? bytes : bytes.subarray(0, ASSISTANT_HEAD_BYTES),
      ASSISTANT_TOKEN,
    )
  ) {
    return undefined;
  }

  let isAssistant: true | undefined;
  let hasMessage: true | undefined;
  let side: boolean | undefined;
  let sessionId: string | undefined;
  let agentId: string | undefined;
  let timestamp: string | undefined;
  let model: string | undefined;
  let msgIdStart = -1;
  let msgIdEnd = -1;
  let usage: Json | undefined;
  const toolUses: ToolUseSpan[] = [];

  try {
    const end = members(bytes, skipSpace(bytes, 0), (key, keyEnd, value) => {
      if (isToken(bytes, key, keyEnd, "message")) {
        if (hasMessage) unproven();
        hasMessage = true;
        if (bytes[value] !== OPEN) return -1;
        return members(bytes, value, (inner, innerEnd, memberValue) => {
          if (isToken(bytes, inner, innerEnd, "content")) {
            toolUses.length = 0;
            return readAssistantContent(bytes, memberValue, toolUses);
          }
          if (isToken(bytes, inner, innerEnd, "usage")) {
            if (bytes[memberValue] !== OPEN) {
              usage = undefined;
              return valueEnd(bytes, memberValue);
            }
            const parsed = readUsageBytes(line, memberValue);
            usage = parsed.usage;
            return parsed.end;
          }
          const memberEnd = valueEnd(bytes, memberValue);
          if (isToken(bytes, inner, innerEnd, "model")) {
            model = optionalAscii(line, memberValue, memberEnd);
          } else if (isToken(bytes, inner, innerEnd, "id")) {
            if (bytes[memberValue] === QUOTE) {
              if (asciiEnd(bytes, memberValue) !== memberEnd - 1) unproven();
              msgIdStart = memberValue + 1;
              msgIdEnd = memberEnd - 1;
            } else {
              msgIdStart = -1;
            }
          }
          return memberEnd;
        });
      }
      const valueEndPos = valueEnd(bytes, value);
      if (isToken(bytes, key, keyEnd, "type")) {
        if (bytes[value] !== QUOTE || !isToken(bytes, value, valueEndPos - 1, "assistant"))
          return -1;
        isAssistant = true;
      } else if (isToken(bytes, key, keyEnd, "isSidechain")) {
        side = isTrue(bytes, value);
      } else if (isToken(bytes, key, keyEnd, "sessionId")) {
        sessionId = optionalAscii(line, value, valueEndPos);
      } else if (isToken(bytes, key, keyEnd, "agentId")) {
        agentId = optionalAscii(line, value, valueEndPos);
      } else if (isToken(bytes, key, keyEnd, "timestamp")) {
        timestamp = optionalAscii(line, value, valueEndPos);
      } else if (isToken(bytes, key, keyEnd, "isApiErrorMessage") && isTrue(bytes, value)) {
        unproven();
      }
      return valueEndPos;
    });
    if (end === -1 || skipSpace(bytes, end) !== bytes.length || !isAssistant || !hasMessage) {
      return undefined;
    }
    if (!side && !state.started) return undefined;
    for (const tu of toolUses) {
      const name = line.slice(tu.nameStart, tu.nameEnd);
      tu.name = name;
      if (name === "Skill") {
        tu.skill = readInputField(line, tu.inputStart, "skill");
      } else if (name === "Agent" || name === "Task") {
        tu.subagentType = readInputField(line, tu.inputStart, "subagent_type");
      }
    }
  } catch {
    return undefined;
  }

  delete state.command;
  const moment = instantOf(timestamp);
  const time = moment?.ms ?? NaN;
  const thread: Thread = side ? "subagent" : "main";
  const threadId = sessionId ? sessionHash(state, sessionId) : undefined;
  const agent = side && agentId ? threadHash(agentId) : undefined;
  const day = state.day;
  const via = state.via ?? "unknown";
  const project = state.folder ?? "unknown";
  const facts: Fact[] = [];

  const open = state.open?.[thread];
  if (open && !Number.isNaN(time) && open.end !== undefined && time > open.end) {
    const ms = (open.ms ?? 0) + time - open.end;
    const longer = lengthsPassed(open.timed ? open.ms : undefined, ms);
    facts.push({
      type: "usage-turn",
      day: open.day,
      via,
      project,
      thread,
      durationMs: time - open.end,
      ...(open.timed ? {} : { timed: 1 }),
      ...(longer.length ? { longer } : {}),
    });
    open.timed = true;
    open.ms = ms;
    open.end = time;
  }

  if (!side && !state.tokens && usage !== undefined && model !== SYNTHETIC_MODEL) {
    state.tokens = true;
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

  if (usage !== undefined && model !== SYNTHETIC_MODEL) {
    const id = msgIdStart !== -1 ? bytesHash(bytes, msgIdStart, msgIdEnd) : undefined;
    if (id === undefined || id !== state.last) {
      if (id === undefined) delete state.last;
      else state.last = id;
      delete state.limited;
      const tokens = usageTokens(usage, model, time, state, thread, threadId, agent, moment?.day);
      facts.push(thread === "main" ? { ...tokens, since: state.since ?? 0 } : tokens);
      if (moment) facts.push(...requestHours(time, thread, tokens.activeSeconds));
    }
  }

  for (const tu of toolUses) {
    const { name } = tu;
    const server = knownServer(name, state.knownMcp, side ? parentNames : undefined);
    const tool = toolName(
      server !== undefined ? `mcp:${server}` : BUILT_IN_TOOLS.has(name) ? name : undefined,
    );
    const label = server === undefined ? undefined : mcpToolLabel(name, server);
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
      ...(server === undefined && name.startsWith("mcp__") ? { unattributedMcp: 1 } : {}),
    });
    if (tu.idStart !== -1 && threadId !== undefined) {
      const id = bytesHash(bytes, tu.idStart, tu.idEnd);
      const needsReplay = label !== undefined && threadTool === undefined;
      setPending((state.calls ??= pendingRecord()), id, {
        ...call,
        threadId,
        ...(needsReplay ? { needsReplay: true } : {}),
      });
      if (needsReplay) unlistedCall(state, id, label);
    }
    if (open) {
      const spawns = (name === "Agent" || name === "Task") && !open.subagents;
      if (spawns) open.subagents = true;
      facts.push({
        type: "usage-turn",
        day: open.day,
        via,
        project,
        thread,
        toolCalls: 1,
        ...(spawns ? { withSubagents: 1 } : {}),
      });
    }
    if (name === "Skill") {
      const skill = tu.skill !== undefined ? tu.skill.trim().replace(/^\//u, "") : "";
      if (NAME.test(skill) || (SKILL_NAME.test(skill) && state.listed[`skill:${skill}`] === true)) {
        facts.push(
          { type: "used", day, via, item: `skill:${skill}`, by: "model" },
          { type: "usage-skill", day, via, project, thread, item: `skill:${skill}` },
        );
      }
    } else if (name === "Agent" || name === "Task") {
      const subagent = tu.subagentType !== undefined ? tu.subagentType.trim() : "general-purpose";
      if (NAME.test(subagent) && !state.builtIn[subagent] && !BUILT_IN_AGENTS.includes(subagent)) {
        facts.push({ type: "used", day, via, item: `subagent:${subagent}`, by: "model" });
      }
      if ((side ? agent !== undefined : NAME.test(subagent)) && tu.idStart !== -1) {
        setPending(
          (state.agents ??= pendingRecord()),
          bytesHash(bytes, tu.idStart, tu.idEnd),
          NAME.test(subagent) ? subagent : "",
        );
      }
    } else if (server !== undefined) {
      facts.push({ type: "used", day, via, item: `mcp:${server}`, by: "model" });
    }
  }
  return facts;
};

export const quickClaude = (
  line: LineBytes,
  state: ClaudeState,
  parentNames?: ParentNames,
): Fact[] | undefined => {
  if (knownAssistant(line)) return quickAssistant(line, state, parentNames, true);
  return results(line, state) ?? quickAssistant(line, state, parentNames);
};
