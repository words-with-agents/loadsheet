// What a line's record says: built-in agents and tools, prompts, errors, instructions, skills.
import { isRecord, toolName, type ParentNames, type TranscriptParent } from "@loadsheet/kit";
import { MCP_NAME, mcpToolName } from "../claude-code-names.ts";
import { jsonRecord, stringList } from "../json.ts";
import { instantOf } from "../store-facts.ts";
import type { ClaudeState } from "../claude-code-transcripts.ts";

/**
 * Subagents every Claude Code ships; a subagent's own transcript has no listing to say so. `fork`
 * is the session forking itself, which no listing names.
 */
export const BUILT_IN_AGENTS = [
  "general-purpose",
  "fork",
  "Explore",
  "Plan",
  "statusline-setup",
  "claude-code-guide",
  "output-style-setup",
];
/** Claude Code's placeholder model for messages that never reached the API. */
export const SYNTHETIC_MODEL = "<synthetic>";
export const COMMAND =
  /^\s*<command-message>[^<]*<\/command-message>\s*<command-name>\/?([^<]+)<\/command-name>/u;

export type Json = Record<string, unknown>;
export const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/**
 * A message id's hash, two 32-bit FNV-1a hashes in hex: enough to tell a request from the one
 * before it, and nothing that names it. It hashes UTF-16 code units, which for the ASCII ids
 * Claude Code writes are the line's bytes, so `bytesHash` gives the same without decoding.
 */
export const idHash = (text: string) => {
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x01000193);
  }
  return (a >>> 0).toString(16) + (b >>> 0).toString(16).padStart(8, "0");
};
/** `idHash` of the bytes from `start` to `end`. */
export const bytesHash = (bytes: Uint8Array, start: number, end: number) => {
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  for (let index = start; index < end; index += 1) {
    const code = bytes[index]!;
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x01000193);
  }
  return (a >>> 0).toString(16) + (b >>> 0).toString(16).padStart(8, "0");
};

export const MINUTE_MS = 60_000;
/** A request this many minutes after the one before it found a 5-minute cache gone, and a 1-hour one not. */
export const REWRITE_MINUTES = [5, 60] as const;

/** The server in a tool name `mcp__<server>__<tool>`. */
export const mcpServer = (tool: string) => /^mcp__([A-Za-z0-9_-]{1,128}?)__./u.exec(tool)?.[1];

/** What Claude Code writes, as a user line, where the user stopped a turn. Only this prefix is read. */
export const INTERRUPTED = "[Request interrupted by user";
export const INTERRUPTED_TOKEN = '"interrupted"';
export const AGENT_ID_TOKEN = '"agentId"';
/** What a user line Claude Code writes for something other than a prompt starts with: no turn runs on through it. */
export const NOT_PROMPTS = ["<task-notification>", "<bash-input>"];
const WRAPPERS = [
  ...NOT_PROMPTS,
  "<bash-stdout>",
  "<bash-stderr>",
  "<system-reminder>",
  "<command-name>",
  "<command-message>",
  "<command-args>",
  "<local-command-caveat>",
  "<local-command-stdout>",
  "<local-command-stderr>",
];
export const PEER_MESSAGE = /^<teammate-message(?:\s|>)/u;
export const BUILT_IN_TOOLS = new Set([
  "Agent",
  "AskUserQuestion",
  "Bash",
  "CronCreate",
  "CronDelete",
  "CronList",
  "Edit",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitPlanMode",
  "ExitWorktree",
  "Glob",
  "Grep",
  "LSP",
  "ListMcpResourcesTool",
  "Monitor",
  "NotebookEdit",
  "PushNotification",
  "Read",
  "ReadMcpResourceTool",
  "SendMessage",
  "Skill",
  "Task",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskOutput",
  "TaskStop",
  "TaskUpdate",
  "TeamCreate",
  "TeamDelete",
  "TodoWrite",
  "ToolSearch",
  "WaitForMcpServers",
  "WebFetch",
  "WebSearch",
  "Write",
]);
export const knownServer = (
  name: string,
  known: ClaudeState["knownMcp"],
  parent?: ParentNames,
): string | undefined => {
  if (!name.startsWith("mcp__")) return undefined;
  for (let split = name.lastIndexOf("__"); split > 5; split = name.lastIndexOf("__", split - 1)) {
    const server = name.slice(5, split);
    if (split + 2 < name.length && (known?.[`mcp:${server}`] || parent?.has(server))) {
      return server;
    }
  }
  return undefined;
};

export const instructionServer = (name: string): string | undefined => {
  const server = /[/\\]/u.test(name) ? "" : mcpToolName(name);
  return MCP_NAME.test(server) ? server : undefined;
};

export const mcpToolLabel = (name: string, server: string): string | undefined => {
  const suffix = name.slice(7 + server.length);
  if (toolName(suffix) !== suffix) return undefined;
  return `mcp:${server}/${suffix}`;
};

const parentPath = (child: string): string | undefined => {
  let end: number;
  if (child.endsWith(".jsonl")) end = child.length - 6;
  else if (child.endsWith(".jsonl.zst")) end = child.length - 10;
  else return undefined;
  if (end < 18) return undefined;
  let sep = child.lastIndexOf("/", end - 1);
  if (sep === -1 || child.indexOf("\\", sep + 1) !== -1) {
    sep = Math.max(sep, child.lastIndexOf("\\", end - 1));
  }
  if (sep < 10 || sep + 7 >= end || !child.startsWith("agent-", sep + 1)) return undefined;
  const subStart = sep - 9;
  const before = child.charCodeAt(subStart - 1);
  if ((before !== 47 && before !== 92) || !child.startsWith("subagents", subStart)) {
    return undefined;
  }
  return `${child.slice(0, subStart - 1)}.jsonl`;
};

export const parent: TranscriptParent = {
  path: parentPath,
  markers: ['"mcp_instructions_delta"', '"deferred_tools_delta"'],
  collect(line, names) {
    // A line cut off mid-write lists nothing.
    const record = jsonRecord(line);
    if (record?.type !== "attachment" || !isRecord(record.attachment)) return;
    const { type, addedNames } = record.attachment;
    if (type === "mcp_instructions_delta" || type === "deferred_tools_delta") {
      for (const name of stringList(addedNames)) {
        const server =
          type === "mcp_instructions_delta"
            ? instructionServer(name)
            : (knownServer(name, undefined, names) ?? mcpServer(name));
        if (server !== undefined) names.add(server);
        if (type === "deferred_tools_delta" && server !== undefined) {
          const label = mcpToolLabel(name, server);
          if (label !== undefined) names.add(label);
        }
      }
    }
  },
};
export const TOOL_RESULT_TOKEN = '"tool_use_id"';
/** The system line Claude Code writes for each failed request it retries. */
export const API_ERROR = "api_error";
export const API_ERROR_TOKEN = '"api_error"';
/** The assistant line Claude Code writes for a request that failed for good. */
export const API_ERROR_MESSAGE = '"isApiErrorMessage":true';
export const RATE_LIMITED = 429;

/**
 * Why a user line is not a prompt the user wrote: `compaction` a compaction's summary, `meta` a
 * line Claude Code marked meta, `origin` a line that names where it came from, such as a
 * notification, `tool-result` a tool's result, `empty` a line with no text and no block,
 * `wrapper` text wrapped in a tag such as `<system-reminder>` or `<command-message>`, `peer` a
 * peer's message, `interrupt` the line written where the user stopped a turn.
 */
export type NotPrompt =
  | "compaction"
  | "meta"
  | "origin"
  | "tool-result"
  | "empty"
  | "wrapper"
  | "peer"
  | "interrupt";

/**
 * Why a `type: "user"` record is rejected, or undefined if it passes the record filter. Passing
 * does not establish who wrote it: use `writtenBy` on its text to distinguish user prompts, agent
 * messages, and wakes. Only the rejection reason comes out, never the line's text.
 */
export const notPrompt = (record: Record<string, unknown>): NotPrompt | undefined => {
  if (record.isCompactSummary === true) return "compaction";
  if (record.isMeta === true) return "meta";
  if (record.origin !== undefined) return "origin";
  if (record.toolUseResult !== undefined) return "tool-result";
  const message = isRecord(record.message) ? record.message : undefined;
  const content = message?.content;
  if (
    Array.isArray(content) &&
    content.some((block) => isRecord(block) && block.type === "tool_result")
  )
    return "tool-result";
  const text = userText(message);
  // A line of blocks with no text, such as an image alone, is a prompt.
  if (text === undefined) return Array.isArray(content) && content.length > 0 ? undefined : "empty";
  const start = text.trimStart();
  if (start.length === 0) return "empty";
  if (WRAPPERS.some((tag) => start.startsWith(tag))) return "wrapper";
  if (PEER_MESSAGE.test(start)) return "peer";
  if (start.startsWith(INTERRUPTED)) return "interrupt";
  return undefined;
};

export const isPrompt = (record: Json) => notPrompt(record) === undefined;

/**
 * Whether a `type: "user"` record is where the user stopped a turn: Claude Code's marker line, or
 * a tool's result that says it was interrupted.
 */
export const stopsTurn = (record: Record<string, unknown>): boolean => {
  const result = isRecord(record.toolUseResult) ? record.toolUseResult : undefined;
  return (
    result?.interrupted === true ||
    userText(record.message)?.trimStart().startsWith(INTERRUPTED) === true
  );
};

/** A line's UTC day and hour; undefined when it says no time. */
export const momentOf = (time: number) => {
  const moment = instantOf(time);
  return moment && { day: moment.day, hour: moment.hour };
};

/** Where an instruction id names a project's file. */
export const PROJECT = "project/";

/**
 * An instruction file's name: `CLAUDE.md` and `rules/...` for the user's own, as the machine
 * inventory names them; the same under `managed/` for a managed policy's; `memory/MEMORY.md` for every project's auto memory; and for any project's
 * file, the home directory's included, `project/` and its file name, or `project/rules/` and its
 * file name for a rule under `.claude/rules`. No folder gets in: every worktree would be an id of
 * its own, and its name is the user's.
 */
export const instructionName = (path: string, type: string): string | undefined => {
  const parts = path.replaceAll("\\", "/").split("/").filter(Boolean);
  const file = parts.at(-1);
  if (!file) return undefined;
  if (type === "AutoMem") return `memory/${file}`;
  if (type === "User" || type === "Managed") {
    const rules = parts.lastIndexOf("rules");
    const name = rules !== -1 && rules < parts.length - 1 ? parts.slice(rules).join("/") : file;
    return type === "Managed" ? `managed/${name}` : name;
  }
  const dot = parts.lastIndexOf(".claude");
  if (dot !== -1 && parts[dot + 1] === "rules" && dot + 2 < parts.length) {
    return `${PROJECT}rules/${file}`;
  }
  return PROJECT + file;
};

// A name can contain a colon or prefix another name. Index the first matching
// prefixes too, so checking the delimiter below keeps the listing's order.
const skillPositions = (names: readonly string[], content: string) => {
  interface Prefix {
    children?: Map<string, Prefix>;
    positions?: number[];
  }
  const root: Prefix = {};
  const positions = new Map<string, number[]>();
  for (const name of names) {
    let node = root;
    for (let i = 0; i < name.length; i++) {
      const char = name[i]!;
      const children = (node.children ??= new Map<string, Prefix>());
      if (!children.has(char)) children.set(char, {});
      node = children.get(char)!;
    }
    positions.set(name, (node.positions ??= []));
  }
  // Store offsets last to first so consuming the next one is a pop.
  for (let at = content.lastIndexOf("- "); at >= 0; at = content.lastIndexOf("- ", at - 1)) {
    if (at > 0 && content[at - 1] !== "\n") continue;
    let node: Prefix | undefined = root;
    for (let i = at + 2; node; i++) {
      node.positions?.push(at);
      node = node.children?.get(content[i]!);
    }
    if (at === 0) break;
  }
  return positions;
};

/**
 * Each skill the listing names and the entry it got: `- name: description` or, past the
 * listing's budget, the bare `- name`. Entries follow `names`, one per line.
 */
export const skillEntries = (names: readonly string[], content: string) => {
  const starts: { name: string; at: number }[] = [];
  let positions: Map<string, number[]> | undefined;
  let cursor = 0;
  for (const name of names) {
    if (cursor >= content.length) break;
    const needle = `- ${name}`;
    let at = cursor;
    // Most listings have exactly one line per name. Index only when they diverge.
    if (!content.startsWith(needle, cursor)) {
      positions ??= skillPositions(names, content);
      const offsets = positions.get(name)!;
      while (offsets.length && offsets.at(-1)! < cursor) offsets.pop();
      if (!offsets.length) continue;
      at = offsets.at(-1)!;
    }
    const after = content[at + needle.length];
    if (after !== undefined && after !== ":" && after !== "\n") continue;
    starts.push({ name, at });
    const end = content.indexOf("\n", at + needle.length);
    cursor = end === -1 ? content.length : end + 1;
  }
  return starts.map(({ name, at }, index) => {
    const next = starts[index + 1];
    const entry = content
      .slice(at, next === undefined ? content.length : next.at - 1)
      .replace(/\n+$/u, "");
    return { name, chars: entry.length + 1, bare: entry === `- ${name}` };
  });
};

/** The text a user line starts with: its string content, or its first text block. */
export const userText = (message: unknown) => {
  if (!isRecord(message)) return undefined;
  const { content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const first = content.find((block) => isRecord(block) && block.type === "text");
  return isRecord(first) && typeof first.text === "string" ? first.text : undefined;
};
