import { parse } from "tinyaml";
import { isRecord } from "@loadsheet/kit/primitives";

/** What every harness reads from a SKILL.md, command or subagent file. */
export interface SkillMd {
  /** The frontmatter's `name`. */
  name?: string;
  /** The frontmatter's `description`, trimmed. */
  description?: string;
  /** The first non-empty line after the frontmatter, trimmed: what Claude Code lists for a skill with no description. */
  firstLine?: string;
  /** The frontmatter's `when_to_use`, trimmed. */
  whenToUse?: string;
  /** A subagent's frontmatter `tools`, as a list. */
  tools?: string[];
  /** A subagent's frontmatter `disallowedTools`, as a list. */
  disallowedTools?: string[];
  /** Whether the frontmatter sets `disable-model-invocation` to true, yes, on or 1. */
  disableModelInvocation: boolean;
  /** Characters after the frontmatter: what a session loads when it invokes the file. */
  bodyChars: number;
  /** A frontmatter that is not valid YAML: lenient when quoting its values that hold `: ` makes it parse, invalid when nothing does. */
  frontmatter?: "lenient" | "invalid";
}

export { SKILL_NAME } from "./claude-code-names.ts";

// The opening `---` must be the first line; the block ends at the next line that is exactly `---` (or `...`).
const FRONTMATTER = /^---[ \t]*\n([\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/u;

// A plain scalar such as `name: 2024` parses as a number; the harness reads it as text.
const text = (value: unknown) => {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return undefined;
  }
  return String(value).trim() || undefined;
};

// A tool list is a YAML list or one comma-separated string.
const list = (value: unknown) => {
  const items = (Array.isArray(value) ? value.map(text) : (text(value)?.split(",") ?? []))
    .map((item) => item?.trim())
    .filter((item): item is string => Boolean(item));
  return items.length > 0 ? items : undefined;
};

// A top-level `key: value` line that starts with a plain value rather than a comment or quoted value.
const PLAIN_VALUE_LINE = /^([A-Za-z0-9_-]+:[ \t]+)([^\s#"'|>[{].*)$/gmu;

const findCommentStart = (rest: string): number => {
  let wsStart = -1;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest.charCodeAt(i);
    if (ch === 32 || ch === 9) {
      if (wsStart === -1) wsStart = i;
    } else if (ch === 35 && wsStart !== -1) {
      return wsStart;
    } else {
      wsStart = -1;
    }
  }
  return -1;
};

/**
 * The frontmatter with each top-level plain value that holds `: ` quoted. Claude Code (2.1.340) and
 * Codex (0.174.0) both retry a frontmatter that is not valid YAML this way, so
 * `description: Use for X: Y` reads whole there; a strict parser, such as the skills CLI's, fails on
 * it. When the retry fails too, Claude Code drops the frontmatter and Codex skips the skill.
 */
const quoteColonValues = (yaml: string) =>
  yaml.replace(PLAIN_VALUE_LINE, (line, prefix: string, rest: string) => {
    const commentStart = findCommentStart(rest);
    const value = (commentStart === -1 ? rest : rest.slice(0, commentStart)).trimEnd();
    if (!value.includes(": ")) return line;
    const comment = commentStart === -1 ? "" : rest.slice(commentStart);
    return `${prefix}${JSON.stringify(value)}${comment}`;
  });

const parseRecord = (yaml: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = parse(yaml);
    // A frontmatter of comments alone is an empty document, not a broken one.
    if (parsed === undefined || parsed === null) return {};
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * A Markdown file's frontmatter fields and the text after it. Frontmatter that is missing or not
 * valid YAML, even after quoting the values that hold `: `, counts as empty; `status` says which
 * frontmatter only that quoting or nothing parsed.
 */
export const splitFrontmatter = (
  source: string,
): { data: Record<string, unknown>; body: string; status?: "lenient" | "invalid" } => {
  let normalized = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  if (normalized.includes("\r")) normalized = normalized.replace(/\r\n?/gu, "\n");
  const match = FRONTMATTER.exec(normalized);
  const body = match ? normalized.slice(match[0].length) : normalized;
  const yaml = match?.[1];
  if (!yaml) return { data: {}, body };
  const strict = parseRecord(yaml);
  if (strict) return { data: strict, body };
  const lenient = parseRecord(quoteColonValues(yaml));
  return lenient
    ? { data: lenient, body, status: "lenient" }
    : { data: {}, body, status: "invalid" };
};

/** An Item's `frontmatter` field: set only when the file's frontmatter is not valid YAML. */
export const frontmatterOf = (md: SkillMd): { frontmatter?: "lenient" | "invalid" } =>
  md.frontmatter ? { frontmatter: md.frontmatter } : {};

/** Reads a SKILL.md-style file. Frontmatter that is missing or not valid YAML counts as empty. */
export const readSkillMd = (source: string): SkillMd => {
  const { data, body, status } = splitFrontmatter(source);
  const skill: SkillMd = {
    disableModelInvocation: /^(?:true|yes|on|1)$/iu.test(
      text(data["disable-model-invocation"]) ?? "",
    ),
    bodyChars: body.length,
  };
  const name = text(data.name);
  const description = text(data.description);
  const whenToUse = text(data.when_to_use);
  const firstLine = /\S.*/u.exec(body)?.[0].trim();
  const tools = list(data.tools);
  const disallowedTools = list(data.disallowedTools);
  if (name) skill.name = name;
  if (tools) skill.tools = tools;
  if (disallowedTools) skill.disallowedTools = disallowedTools;
  if (description) skill.description = description;
  if (firstLine) skill.firstLine = firstLine;
  if (whenToUse) skill.whenToUse = whenToUse;
  if (status) skill.frontmatter = status;
  return skill;
};
