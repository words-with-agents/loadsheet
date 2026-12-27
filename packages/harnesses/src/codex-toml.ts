/**
 * What loadsheet reads from Codex's `config.toml`: table names and their `enabled` switch, the
 * selectors of `[[skills.config]]` entries, and whole-number top-level keys; nothing else.
 */
export interface CodexConfig {
  /** `project_doc_max_bytes`: the most bytes of AGENTS.md Codex reads; absent when unset. */
  readonly projectDocMaxBytes?: number;
  /** `model_auto_compact_token_limit`: the tokens at which Codex compacts on its own; absent when unset. */
  readonly autoCompactTokenLimit?: number;
  readonly modelContextWindow?: number;
  readonly toolOutputTokenLimit?: number;
  /** MCP server name to whether it is enabled. */
  readonly mcpServers: ReadonlyMap<string, boolean>;
  /** Plugin id (`plugin@marketplace`) to whether it is enabled. */
  readonly plugins: ReadonlyMap<string, boolean>;
  /** `[[skills.config]]` entries in order, each selecting skills by name or by SKILL.md path; a later one wins. */
  readonly skills: readonly SkillRule[];
}

export interface SkillRule {
  readonly name?: string;
  readonly path?: string;
  readonly enabled: boolean;
}

const HEADER = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/u;
const ARRAY_HEADER = /^\s*\[\[([^[\]]+)\]\]\s*(?:#.*)?$/u;
const SELECTOR = /^\s*(name|path)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/u;
const INLINE_ENTRY = /^\s*("(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+)\s*=\s*\{(.*)$/u;
const ENABLED = /^\s*(?:enabled|"enabled"|'enabled')\s*=\s*(true|false)\b/u;

/** Only the inline table's own fields can disable an entry, not its strings or nested values. */
const inlineEnabled = (body: string): boolean => {
  const first = ENABLED.exec(body);
  if (first) return first[1] === "true";
  let depth = 0;
  for (const token of body.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|[{}[\],]/gu)) {
    if (token[0] === "[" || token[0] === "{") depth++;
    else if (token[0] === "]" || token[0] === "}") {
      if (depth === 0) break;
      depth--;
    } else if (token[0] === "," && depth === 0) {
      const enabled = ENABLED.exec(body.slice(token.index + 1));
      if (enabled) return enabled[1] === "true";
    }
  }
  return true;
};

/** Splits a dotted TOML key such as `plugins."a@b".x` into its parts, unquoting each. */
const keyParts = (key: string): string[] => {
  const parts: string[] = [];
  const pattern = /\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^.\s"']+)\s*(?:\.|$)/guy;
  for (const match of key.matchAll(pattern)) {
    const part = match[1]!;
    if (part.startsWith('"')) {
      try {
        parts.push(JSON.parse(part) as string); // a quoted key parses to a string
      } catch {
        // An escape JSON does not know is kept as written, quotes off.
        parts.push(part.slice(1, -1));
      }
    } else if (part.startsWith("'")) parts.push(part.slice(1, -1));
    else parts.push(part);
  }
  return parts;
};

/**
 * Where the multi-line string `triple` opened before `from` closes on `line`, or -1 when it runs on
 * past the line. In a `"""` string a backslash escapes the next character; in a `'''` one nothing does.
 */
const closeOf = (line: string, triple: string, from = 0): number => {
  if (triple === "'''") return line.indexOf(triple, from);
  for (let at = from; at < line.length; at++) {
    if (line[at] === "\\") at++;
    else if (line.startsWith(triple, at)) return at;
  }
  return -1;
};

/**
 * The triple quote a line opens at or after `from` and does not close. Strings on the line are read
 * past and a comment ends it, so a quote inside either opens nothing.
 */
const leftOpen = (line: string, from = 0): string | undefined => {
  if (!line.includes('"""', from) && !line.includes("'''", from)) return undefined;
  for (let at = from; at < line.length; at++) {
    const quote = line[at]!;
    if (quote === "#") return undefined;
    if (quote !== '"' && quote !== "'") continue;
    const triple = quote.repeat(3);
    if (line.startsWith(triple, at)) {
      const end = closeOf(line, triple, at + 3);
      if (end === -1) return triple;
      at = end + 2;
      continue;
    }
    at++;
    while (at < line.length && line[at] !== quote) at += quote === '"' && line[at] === "\\" ? 2 : 1;
  }
  return undefined;
};

/**
 * The multi-line string still open after a line read inside `triple`: the same one when the line
 * does not close it, else whichever the rest of the line opens, as in `end""", """next`.
 */
const stillOpen = (line: string, triple: string): string | undefined => {
  const end = closeOf(line, triple);
  return end === -1 ? triple : leftOpen(line, end + 3);
};

const KEY_VALUE =
  /^\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s=#"'])(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^=#"'])*)=\s*(.*)$/u;
const BOOLEAN = /^(true|false)\s*(?:#.*)?$/u;
/** A top-level key Codex takes a whole number for, and its decimal value, `_` separators and all. */
const TOP_NUMBER =
  /^\s*(project_doc_max_bytes|model_auto_compact_token_limit|model_context_window|tool_output_token_limit)\s*=\s*\+?(\d(?:_?\d){0,15})\s*(?:#.*)?$/u;
/** A string, a comment or an array's closing bracket, in the text of a string array. */
const ARRAY_TOKEN = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(#)[^\n]*|(\])/gu;

const unquote = (match: RegExpMatchArray) => {
  if (match[2] !== undefined) return match[2];
  try {
    return JSON.parse(`"${match[1]}"`) as string; // a quoted string parses to a string
  } catch {
    // An escape JSON does not know is kept as written.
    return match[1]!;
  }
};

/**
 * Adds the strings of a string array's text, from after its `[`, to `into`; true once its `]` is
 * reached. Comments are skipped, and anything else between the strings is ignored.
 */
const arrayStrings = (text: string, into: string[]): boolean => {
  for (const match of text.matchAll(ARRAY_TOKEN)) {
    if (match[4] !== undefined) return true;
    if (match[3] === undefined) into.push(unquote(match));
  }
  return false;
};

/**
 * The booleans and string arrays of a TOML file, by dotted key such as `compat.claude.skills`:
 * what the Grok adapter reads from `~/.grok/config.toml`. An array may span lines. Every other
 * value and the entries of `[[...]]` tables are skipped without being kept.
 */
export const readTomlFlags = (source: string): Map<string, boolean | string[]> => {
  const flags = new Map<string, boolean | string[]>();
  let table: string[] | undefined = [];
  let multiline: string | undefined;
  let array: { key: string; strings: string[] } | undefined;
  const normalized = source.includes("\r") ? source.replace(/\r\n?/gu, "\n") : source;
  for (const line of normalized.split("\n")) {
    if (array) {
      if (arrayStrings(line, array.strings)) {
        flags.set(array.key, array.strings);
        array = undefined;
      }
      continue;
    }
    if (multiline !== undefined) {
      multiline = stillOpen(line, multiline);
      continue;
    }
    if (/^\s*#/u.test(line)) continue;
    if (ARRAY_HEADER.test(line)) {
      table = undefined;
      continue;
    }
    const header = HEADER.exec(line);
    if (header) {
      table = keyParts(header[1]!);
      continue;
    }
    multiline = leftOpen(line);
    if (multiline !== undefined || table === undefined || !line.includes("=")) continue;
    const entry = KEY_VALUE.exec(line);
    if (!entry) continue;
    const key = [...table, ...keyParts(entry[1]!)].join(".");
    const value = entry[2]!.trim();
    const boolean = BOOLEAN.exec(value);
    if (boolean) flags.set(key, boolean[1] === "true");
    else if (value.startsWith("[")) {
      const strings: string[] = [];
      if (arrayStrings(value.slice(1), strings)) flags.set(key, strings);
      else array = { key, strings };
    }
  }
  return flags;
};

/**
 * Reads the tables of a Codex `config.toml` line by line. It keeps the names of `[mcp_servers.*]`
 * and `[plugins.*]` tables and whether each sets `enabled = false`, and each `[[skills.config]]`
 * entry's `name` or `path` and `enabled`; every other value, command, token and environment variable
 * is skipped without being kept.
 */
export const readCodexConfig = (source: string): CodexConfig => {
  const mcpServers = new Map<string, boolean>();
  const plugins = new Map<string, boolean>();
  const rules: { name?: string; path?: string; enabled?: boolean }[] = [];
  let rule: (typeof rules)[number] | undefined;
  let table: string[] = [];
  let target: Map<string, boolean> | undefined;
  let name: string | undefined;
  let multiline: string | undefined;
  /** Before the first header, where a key is the file's own. */
  let top = true;
  const numbers = new Map<string, number>();

  const normalized = source.includes("\r") ? source.replace(/\r\n?/gu, "\n") : source;
  for (const line of normalized.split("\n")) {
    if (multiline !== undefined) {
      multiline = stillOpen(line, multiline);
      continue;
    }
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.charCodeAt(0) === 35) continue;
    const startsBracket = trimmed.charCodeAt(0) === 91;
    if (top && (!startsBracket || (!HEADER.test(line) && !ARRAY_HEADER.test(line)))) {
      const entry = TOP_NUMBER.exec(line);
      if (entry) numbers.set(entry[1]!, Number(entry[2]!.replaceAll("_", "")));
    } else top = false;
    // A string's text is never a header, a selector or a switch, so open strings are tracked first.
    multiline = leftOpen(line);
    if (multiline !== undefined) continue;
    if (startsBracket) {
      const array = ARRAY_HEADER.exec(line);
      if (array) {
        const raw = array[1]!.trim();
        const ch = raw.charCodeAt(0);
        if (ch !== 34 && ch !== 39 && !raw.startsWith("skills")) {
          rule = undefined;
        } else {
          const [root, key, ...rest] = keyParts(raw);
          rule = root === "skills" && key === "config" && rest.length === 0 ? {} : undefined;
          if (rule) rules.push(rule);
        }
        table = [];
        target = undefined;
        continue;
      }
    }
    if (rule) {
      if (startsBracket && HEADER.test(line)) rule = undefined;
      else {
        const selector = SELECTOR.exec(line);
        const enabled = ENABLED.exec(line);
        // SELECTOR captures only `name` or `path`.
        if (selector) rule[selector[1] as "name" | "path"] = keyParts(selector[2]!)[0];
        else if (enabled) rule.enabled = enabled[1] === "true";
        continue;
      }
    }
    if (startsBracket) {
      const header = HEADER.exec(line);
      if (header) {
        const raw = header[1]!.trim();
        const ch = raw.charCodeAt(0);
        if (
          ch !== 34 &&
          ch !== 39 &&
          !raw.startsWith("mcp_servers") &&
          !raw.startsWith("plugins")
        ) {
          table = [];
          target = undefined;
          name = undefined;
          continue;
        }
        table = keyParts(raw);
        const [root, key, ...rest] = table;
        target = root === "mcp_servers" ? mcpServers : root === "plugins" ? plugins : undefined;
        name = target && key !== undefined && rest.length === 0 ? key : undefined;
        if (target && key !== undefined && !target.has(key)) target.set(key, true);
        continue;
      }
    }
    if (!target) continue;
    if (name === undefined && table.length === 1) {
      // `[mcp_servers]` followed by `name = { ... }` lines.
      const entry = INLINE_ENTRY.exec(line);
      if (entry) target.set(keyParts(entry[1]!)[0]!, inlineEnabled(entry[2]!));
      continue;
    }
    if (name === undefined) continue;
    const enabled = ENABLED.exec(line);
    if (enabled) target.set(name, enabled[1] === "true");
  }
  // Codex ignores an entry with both selectors or neither; `enabled` is required.
  const skills = rules.flatMap((entry): SkillRule[] => {
    const name = entry.name?.trim();
    if (entry.enabled === undefined || (name ? entry.path !== undefined : !entry.path)) return [];
    return [
      name ? { name, enabled: entry.enabled } : { path: entry.path!, enabled: entry.enabled },
    ];
  });
  const projectDocMaxBytes = numbers.get("project_doc_max_bytes");
  const modelContextWindow = numbers.get("model_context_window");
  const toolOutputTokenLimit = numbers.get("tool_output_token_limit");
  const autoCompactTokenLimit = numbers.get("model_auto_compact_token_limit");
  return {
    mcpServers,
    plugins,
    skills,
    ...(projectDocMaxBytes === undefined ? {} : { projectDocMaxBytes }),
    ...(modelContextWindow === undefined ? {} : { modelContextWindow }),
    ...(toolOutputTokenLimit === undefined ? {} : { toolOutputTokenLimit }),
    ...(autoCompactTokenLimit === undefined ? {} : { autoCompactTokenLimit }),
  };
};
