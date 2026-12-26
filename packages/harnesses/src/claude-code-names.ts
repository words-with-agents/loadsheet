// Lightweight Claude Code path and name helpers shared by transcript, message and workflow readers
// so their entry chunks do not pull in the machine inventory's Markdown and YAML parsers.
import type { Place } from "@loadsheet/kit";
import { agentLocations } from "whohosts/paths";

const HARNESS = "claude-code";

/** Claude Code's config directory: `CLAUDE_CONFIG_DIR` when set, else `~/.claude`. */
export const claudeConfigDir = (place: Place): string => agentLocations(HARNESS, place).home;

export const claudeRoots = (place: Place): string[] => [`${claudeConfigDir(place)}/projects`];

const JSONL = ".jsonl";
const SUBAGENTS = "/subagents/";

/**
 * A transcript's id under the roots, for the stores that keep copies of it: a main session's file
 * is `projects/<folder>/<session id>.jsonl`, named by its session id, and a subagent's is any file
 * under `<session id>/subagents/`, named `<session id>/subagents/<rest of its path>`, as the host's
 * usage cache keeps each file apart.
 */
export const claudeSessionId = (path: string): string | undefined => {
  if (!path.endsWith(JSONL)) return undefined;
  const bodyEnd = path.length - JSONL.length;
  for (let sub = path.indexOf(SUBAGENTS); sub !== -1; sub = path.indexOf(SUBAGENTS, sub + 1)) {
    if (sub > 0 && path.charCodeAt(sub - 1) !== 47 && sub + SUBAGENTS.length < bodyEnd) {
      return path.slice(path.lastIndexOf("/", sub - 1) + 1);
    }
  }
  const start = path.lastIndexOf("/") + 1;
  return start < bodyEnd ? path.slice(start, bodyEnd) : undefined;
};

/** A name loadsheet will put in an id: no spaces, markup, quotes, path separators or invisible characters. */
export const NAME = /^[^\s<>"'`/\\\p{C}]{1,128}$/u;

/** The name Claude Code gives an MCP server in its tool names: anything but `[A-Za-z0-9_-]` becomes `_`. */
export const mcpToolName = (name: string) => name.replace(/[^A-Za-z0-9_-]/gu, "_");
/** A server's name as a tool name carries it. */
export const MCP_NAME = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * A frontmatter name loadsheet will put in an id, as Claude Code allows it: words with one plain
 * space between them, and no markup, quotes, path separators or invisible characters. Claude Code
 * names an entry whose frontmatter name it refuses by its folder or file.
 */
export const SKILL_NAME = /^(?=.{1,128}$)[^\s<>"'`/\\\p{C}]+(?: [^\s<>"'`/\\\p{C}]+)*$/u;

const CLAUDE_FILE = /\/projects\/([^/]+)\/([^/]+?)(?:\.jsonl|(\/subagents\/.+\.jsonl))$/u;

/**
 * A Claude Code transcript's session: `projects/<folder>/<session>.jsonl` is its main
 * conversation, and every file under `projects/<folder>/<session>/subagents/` one of its subagents'.
 */
export const claudeCacheFile = (path: string) => {
  const match = CLAUDE_FILE.exec(path);
  const id = claudeSessionId(path);
  if (!match || !id) return undefined;
  return { id, session: match[2]!, subagent: match[3] !== undefined, dir: match[1]! };
};
