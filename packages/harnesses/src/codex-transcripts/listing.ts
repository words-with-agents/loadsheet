// What a rollout names: its client, skills, instructions, MCP servers and tools.
import { parseJson, recordOf } from "../json.ts";
import type { CodexState } from "../codex-transcripts.ts";

/** The user instruction file's item name: Codex loads `AGENTS.md` (or `AGENTS.override.md`) from its home. */
export const CODEX_INSTRUCTIONS = "~/.codex/AGENTS.md";

const LOCATOR_PREFIXES = [
  "(file: ",
  "(executor package: ",
  "(cloud package: ",
  "(custom resource: ",
] as const;
const SPACED_LOCATOR_PREFIXES = LOCATOR_PREFIXES.map((prefix) => ` ${prefix}`);
const LINE_BREAK = /[\r\n\u2028\u2029]/u;

/** Parses `- <name>: [description ] (<kind>: <locator>)` in linear time without backtracking. */
const parseSkillLine = (
  line: string,
): { name: string; bare: boolean; locator: string } | undefined => {
  if (!line.startsWith("- ") || !line.endsWith(")") || LINE_BREAK.test(line)) return undefined;
  const colon = line.indexOf(": ", 3);
  if (colon === -1) return undefined;
  const afterColon = colon + 2;
  const end = line.length - 1;
  if (afterColon >= end) return undefined;

  let bestPos = -1;
  let bestLen = 0;
  for (let i = 0; i < SPACED_LOCATOR_PREFIXES.length; i += 1) {
    const prefix = SPACED_LOCATOR_PREFIXES[i]!;
    const maxPos = end - 1 - prefix.length;
    if (maxPos < afterColon) continue;
    const pos = line.lastIndexOf(prefix, maxPos);
    if (pos >= afterColon && pos > bestPos) {
      bestPos = pos;
      bestLen = prefix.length;
    }
  }
  if (bestPos !== -1) {
    return {
      name: line.slice(2, colon),
      bare: bestPos === afterColon,
      locator: line.slice(bestPos + bestLen, end),
    };
  }

  for (let i = 0; i < LOCATOR_PREFIXES.length; i += 1) {
    const prefix = LOCATOR_PREFIXES[i]!;
    if (afterColon + prefix.length < end && line.startsWith(prefix, afterColon)) {
      return {
        name: line.slice(2, colon),
        bare: true,
        locator: line.slice(afterColon + prefix.length, end),
      };
    }
  }
  return undefined;
};
const ROOT_LINE = /^- `(r\d+)` = `(.+)`$/u;
// A match starts only where a path can: tried from inside a long word, the scan would run to the
// word's end from each of its characters.
export const SKILL_REF = /(?<![^\s"'`()<>;|&=\\])[^\s"'`()<>;|&=\\]*SKILL\.md/gu;
export const MCP_REF = /\bmcp__([A-Za-z0-9_-]+)/gu;
/** The whole fragment Codex injects for a `$skill` mention, tags and all. */
export const USER_SKILL =
  /^<skill>\n<name>([^<\n]+)<\/name>\n<path>[^<\n]+<\/path>(?:\n<resource_access>[^\n]*<\/resource_access>)?\n[\s\S]*\n<\/skill>$/u;
/** A subagent role Codex names, kept as a plain name. */
export const AGENT_ROLE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u;
/** A name Codex takes for a skill: words with single spaces between them, and no markup, path or invisible characters. */
export const SKILL_NAME = /^(?=.{1,128}$)[^\s<>/\\\p{C}]+(?: [^\s<>/\\\p{C}]+)*$/u;
/** The tool whose input is code that can call MCP tools; shell tools are never scanned for `mcp__`. */
export const CODE_TOOL = "exec";
/** An originator or source such as `codex_cli_rs` or a host's name; anything else is not kept. */
const CLIENT = /^(?=.{1,64}$)[A-Za-z0-9_.-]+(?: [A-Za-z0-9_.-]+)*$/u;

const client = (text: unknown) =>
  typeof text === "string" && CLIENT.test(text) ? text : undefined;

/**
 * A Codex session's `via`: the client that started it (`originator`), else its source when that
 * is a plain name, else `subagent` for a spawned subagent, else `unknown`. The rollouts and the
 * state database read it the same way.
 */
export const codexVia = (originator: unknown, source: unknown, spawned: boolean): string =>
  client(originator) ?? client(source) ?? (spawned ? "subagent" : "unknown");
export const VERSION = /^[A-Za-z0-9_.+-]{1,32}$/u;
/** A model name such as `gpt-6.1-sol`; anything else counts as `unknown`. */
export const MODEL = /^[A-Za-z0-9_.:@+/-]{1,64}$/u;
const PROJECT_DOC = "\n\n--- project-doc ---\n\n";
const INSTRUCTIONS_OPEN = "<INSTRUCTIONS>\n";
const INSTRUCTIONS_CLOSE = "\n</INSTRUCTIONS>";

/** A short, non-reversible tag for a skill root, so State can match paths without holding one. */
const rootHash = (root: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < root.length; index += 1) {
    hash ^= root.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
};

const trimSlash = (path: string) => path.replace(/\/+$/u, "");
const baseOf = (name: string) => name.slice(name.lastIndexOf(":") + 1);

const SHELLS = "bash|sh|zsh|dash";
const SHELL = new RegExp(`^(?:${SHELLS})$`, "u");
const WRAPPER = /^(?:-\w+|\w+=\S*|sudo|env|command|exec|nice|time|timeout|\d+[smh]?)$/u;
// Commands that print a file for the model to read. A search, listing, count, diff or copy names a
// SKILL.md without opening the skill.
const READERS = "cat|bat|batcat|head|tail|sed|nl|less|more|awk|Get-Content";
const READER = new RegExp(`^(?:${READERS})$`, "u");
const SHELL_TOKEN =
  /(?<redirect>\d*(?:&>>?|>>?&?|<>|<<<|<<-?|<&?))|(?<boundary>[\n;&|()])|(?<comment>#[^\n]*)|(?<word>(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\;&|()<>])+)/gu;
const SHELL_QUOTE = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/gu;
const CODE_SHELL = /\btools\.(?:exec_command|shell_command|shell)\s*\(/u;
// Outside a call only literals and comments can hide the next call site. The full
// tokenizer also consumes '$' as part of an identifier, as in '$tools.shell'.
const CODE_SITE =
  /(?<call>(?<!\$)\btools\.(?:exec_command|shell_command|shell)\s*\(\s*\{)|(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<literal>"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`)/gu;
const CODE_TOKEN = new RegExp(CODE_SITE.source + String.raw`|[$\w]+|\S`, "gu");
const COMMAND_KEY = /^(?:cmd|command|"cmd"|"command"|'cmd'|'command')$/u;

const addScript = (scripts: string[], literal: string) => {
  const body = literal.slice(1, -1);
  if (literal.startsWith("`") && body.match(/\\[\s\S]|\$\{/gu)?.includes("${")) return;
  const script = literal.startsWith('"') ? parseJson(literal) : body.replace(/\\(['`$\\])/gu, "$1");
  if (typeof script === "string") scripts.push(script);
};

const codeScripts = (text: string): string[] => {
  const scripts: string[] = [];
  const calls = new Set<number>();
  // At a comma or closing brace, the previous four tokens must be { or , then key : literal.
  const recent: RegExpExecArray[] = [];
  let depth = 0;
  let at = 0;
  while (at < text.length) {
    const pattern = depth ? CODE_TOKEN : CODE_SITE;
    pattern.lastIndex = at;
    const token = pattern.exec(text);
    if (!token) break;
    at = pattern.lastIndex;
    if (token.groups!.comment) continue;
    const word = token[0];
    if (token.groups!.call) {
      depth += 2;
      calls.add(depth);
    } else if (!depth) continue;
    else if (word === "{" || word === "[" || word === "(") depth += 1;
    else {
      if (calls.has(depth) && (word === "," || word === "}")) {
        const [previous, key, colon, value] = recent;
        const literal = value?.groups!.literal;
        if (
          literal &&
          (previous?.groups!.call || previous?.[0] === ",") &&
          COMMAND_KEY.test(key![0]) &&
          colon![0] === ":"
        )
          addScript(scripts, literal);
      }
      if (word === "}" || word === "]" || word === ")") calls.delete(depth--);
    }
    if (recent.length === 4) recent.shift();
    recent.push(token);
  }
  return scripts;
};
const fileArguments = (words: string[]) =>
  words.filter((word) => word.endsWith("SKILL.md") && word.match(SKILL_REF)?.[0] === word);

const append = (dst: string[], src: readonly string[]) => {
  for (const x of src) dst.push(x);
};

const argvReads = (words: string[], inputs: string[], scripts: string[]): string[] => {
  const index = words.findIndex((word) => word !== "" && !WRAPPER.test(word));
  if (index === -1) return [];
  const program = words[index]!.split("/").at(-1)!;
  if (SHELL.test(program)) {
    for (let option = index + 1; words[option]?.startsWith("-"); option += 1) {
      if (!/^-[a-bd-z]*c[a-z]*$/iu.test(words[option]!)) continue;
      const script = words[option + 1];
      if (script?.includes("SKILL.md")) scripts.push(script);
      break;
    }
  }
  return READER.test(program) ? fileArguments([...words.slice(index + 1), ...inputs]) : [];
};

// Quotes and escapes can assemble a command name, and a here-document can span commands.
const READER_OR_SHELL = new RegExp(String.raw`\b(?:${READERS}|${SHELLS})\b|['"\\]`, "u");
const shellReads = (script: string, scripts: string[]): string[] => {
  const comment = script.indexOf(" #");
  if (comment >= 0 && !script.includes("\n", comment) && !/['"\\]/u.test(script.slice(0, comment)))
    script = script.slice(0, comment);
  if (!READER_OR_SHELL.test(script)) return [];
  if (!/['"\\#]|<<|[<>]&|&>/u.test(script)) {
    return script
      .split(/[\n;&|()]/u)
      .flatMap((part) =>
        part.includes("SKILL.md") && READER_OR_SHELL.test(part) ? commandReads(part, scripts) : [],
      );
  }
  return commandReads(script, scripts);
};

const commandReads = (script: string, scripts: string[]): string[] => {
  const paths: string[] = [];
  let words: string[] = [];
  let inputs: string[] = [];
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  let redirect: string | undefined;
  const tokens = new RegExp(SHELL_TOKEN);
  for (let token = tokens.exec(script); token; token = tokens.exec(script)) {
    const { boundary, redirect: operator, word } = token.groups!;
    if (boundary !== undefined) {
      append(paths, argvReads(words, inputs, scripts));
      words = [];
      inputs = [];
      redirect = undefined;
      if (boundary === "\n") {
        for (const { delimiter, stripTabs } of heredocs.splice(0)) {
          while (tokens.lastIndex < script.length) {
            const newline = script.indexOf("\n", tokens.lastIndex);
            const line = script.slice(tokens.lastIndex, newline === -1 ? undefined : newline);
            tokens.lastIndex = newline === -1 ? script.length : newline + 1;
            if ((stripTabs ? line.replace(/^\t+/u, "") : line) === delimiter) break;
          }
        }
      }
    } else if (operator !== undefined) {
      redirect = operator;
    } else if (word !== undefined) {
      const value = word.replace(
        SHELL_QUOTE,
        (_quote, single, double, escaped) =>
          single ?? double?.replace(/\\(["\\$`])/gu, "$1") ?? escaped,
      );
      if (redirect === undefined) words.push(value);
      else if (/^\d*<$/u.test(redirect)) inputs.push(value);
      else if (/^\d*<<-?$/u.test(redirect)) {
        heredocs.push({ delimiter: value, stripTabs: redirect.endsWith("-") });
      }
      redirect = undefined;
    }
  }
  append(paths, argvReads(words, inputs, scripts));
  return paths;
};

/** The SKILL.md inputs of recognized readers, not search arguments or redirect destinations. */
export const skillReadPaths = (text: string): string[] => {
  if (!text.includes("SKILL.md")) return [];
  const scripts: string[] = [];
  const parsed = parseJson(text);
  const args = recordOf(parsed);
  const command = args ? (args.cmd ?? args.command) : parsed;
  let paths: string[] = [];
  if (Array.isArray(command) && command.every((arg) => typeof arg === "string")) {
    paths = argvReads(command, [], scripts);
  } else if (typeof command === "string") {
    scripts.push(command);
  } else if (parsed === undefined) {
    if (CODE_SHELL.test(text)) append(scripts, codeScripts(text));
    else scripts.push(text);
  }
  for (const script of scripts) append(paths, shellReads(script, scripts));
  return paths;
};

/** Keep the path literal if its brace product would produce more than 256 paths. */
export const expandBraces = (path: string): string[] => {
  const pending = [path];
  const paths: string[] = [];
  while (pending.length) {
    const next = pending.pop()!;
    const match = /\{([^{}]*)\}/u.exec(next);
    if (!match) {
      paths.push(next);
      continue;
    }
    const parts = match[1]!.split(",", 257);
    if (paths.length + pending.length + parts.length > 256) return [path];
    const head = next.slice(0, match.index);
    const tail = next.slice(match.index + match[0].length);
    for (const part of parts.reverse()) pending.push(head + part + tail);
  }
  return paths;
};

export const isoDay = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString().slice(0, 10);
};

/** The texts of a `response_item` message's content parts. */
export const texts = (payload: Record<string, unknown>): string[] =>
  Array.isArray(payload.content)
    ? payload.content.flatMap((part) => {
        const text = recordOf(part)?.text;
        return typeof text === "string" ? [text] : [];
      })
    : [];

/**
 * The item name of every project `AGENTS.md` a session loads, root and nested together. No folder
 * or project name goes in it.
 */
export const PROJECT_INSTRUCTIONS = "project/AGENTS.md";

export interface Instructions {
  user: string;
  project: string;
}

/**
 * An AGENTS.md fragment's two parts. A bare header holds only the user's file. Under a
 * `for <dir>` header the user's file comes before the project-doc separator and the project's
 * files after it; with no separator, only project docs loaded.
 */
export const splitInstructions = (text: string, forDirectory: boolean): Instructions => {
  if (!forDirectory) return { user: text, project: "" };
  const separator = text.indexOf(PROJECT_DOC);
  return separator === -1
    ? { user: "", project: text }
    : { user: text.slice(0, separator), project: text.slice(separator + PROJECT_DOC.length) };
};

export const instructionsFromFragment = (fragment: string): Instructions | undefined => {
  const header = /^# AGENTS\.md instructions( for [^\n]*)?\n\n/u.exec(fragment);
  if (!header) return undefined;
  const open = fragment.indexOf(INSTRUCTIONS_OPEN, header[0].length);
  const close = fragment.lastIndexOf(INSTRUCTIONS_CLOSE);
  if (open === -1 || close < open) return undefined;
  return splitInstructions(fragment.slice(open + INSTRUCTIONS_OPEN.length, close), !!header[1]);
};

/** A section's text up to its first closing tag, or undefined when it has none. */
export const section = (text: string, close: string): string | undefined => {
  const end = text.indexOf(close);
  return end === -1 ? undefined : text.slice(0, end);
};

/** Reads the skills section's lines into State and returns one `listed` per skill. */
export const readSkillListing = (
  body: string,
  state: CodexState,
  emit: (fact: ListedInput) => void,
) => {
  const lines = body.split("\n");
  const roots = new Map<string, string>();
  const hashes = new Map<string, string>();
  for (const line of lines) {
    const root = ROOT_LINE.exec(line);
    if (root) roots.set(root[1]!, trimSlash(root[2]!));
  }
  // A name in two roots (a repo's and the user's) is listed twice: one Fact carries both lines.
  const chars = new Map<string, { chars: number; bare: boolean }>();
  for (const line of lines) {
    const parsed = parseSkillLine(line);
    // Codex writes a skill's name and description on one line, so a line whose name is not a
    // skill's name is other text, such as a description's second line holding a path.
    if (
      !parsed ||
      (!/^[a-zA-Z0-9._:-]{1,128}$/u.test(parsed.name) && !SKILL_NAME.test(parsed.name))
    )
      continue;
    const { name, bare, locator } = parsed;
    const known = chars.get(name);
    chars.set(name, {
      chars: (known?.chars ?? 0) + line.length + 1,
      bare: (known?.bare ?? true) && bare,
    });
    const slash = locator.indexOf("/");
    const alias = slash === -1 ? undefined : roots.get(locator.slice(0, slash));
    let root: string;
    let rel: string;
    if (alias !== undefined) {
      root = alias;
      rel = locator.slice(slash + 1);
    } else {
      // An unaliased locator is the whole path: its root is above the skill's folder.
      const last = locator.lastIndexOf("/");
      const boundary = last > 0 ? locator.lastIndexOf("/", last - 1) : -1;
      root = boundary === -1 ? "" : locator.slice(0, boundary);
      rel = locator.slice(boundary + 1);
    }
    let hash = hashes.get(root);
    if (hash === undefined) hashes.set(root, (hash = rootHash(root)));
    const entry: CodexState["listed"][number] = [name, hash];
    if (rel !== `${baseOf(name)}/SKILL.md`) entry.push(rootHash(rel));
    state.listed.push(entry);
  }
  for (const [name, listed] of chars) emit({ item: `skill:${name}`, ...listed });
};

export interface ListedInput {
  item: string;
  chars: number;
  bare: boolean;
}

interface SkillIndex {
  length: number;
  byRoot: Map<string, Map<string, string>>;
  /** Unique skill name for a `<rel>` hash, or `null` when more than one skill shares it. */
  byRel: Map<string, string | null>;
}

const skillIndexes = new WeakMap<CodexState["listed"], SkillIndex>();

const skillIndexOf = (listed: CodexState["listed"]): SkillIndex => {
  let index = skillIndexes.get(listed);
  if (index === undefined || index.length > listed.length) {
    index = { length: 0, byRoot: new Map(), byRel: new Map() };
    skillIndexes.set(listed, index);
  }
  for (; index.length < listed.length; index.length += 1) {
    const entry = listed[index.length]!;
    const [name, root] = entry;
    const rel = entry[2] ?? rootHash(`${baseOf(name)}/SKILL.md`);
    let byRel = index.byRoot.get(root);
    if (byRel === undefined) index.byRoot.set(root, (byRel = new Map()));
    if (!byRel.has(rel)) byRel.set(rel, name);
    const existing = index.byRel.get(rel);
    if (existing === undefined) index.byRel.set(rel, name);
    else if (existing !== null && existing !== name) index.byRel.set(rel, null);
  }
  return index;
};

/**
 * The listed skill a `SKILL.md` path names, by its root's hash. A path that is not absolute (relative,
 * `~` or `$VAR`) may also name one by a unique `<rel>` suffix.
 */
export const skillAt = (path: string, state: CodexState): string | undefined => {
  if (state.listed.length === 0) return undefined;
  const index = skillIndexOf(state.listed);
  for (let at = path.indexOf("/", 1); at !== -1; at = path.indexOf("/", at + 1)) {
    const byRel = index.byRoot.get(rootHash(path.slice(0, at)));
    if (byRel === undefined) continue;
    const found = byRel.get(rootHash(path.slice(at + 1)));
    if (found !== undefined) return found;
  }
  if (path.startsWith("/")) return undefined;
  let match: string | undefined;
  const checkRel = (rel: string): boolean => {
    const name = index.byRel.get(rel);
    if (name === undefined) return true;
    if (name === null) return false;
    if (match !== undefined && match !== name) return false;
    match = name;
    return true;
  };
  if (!checkRel(rootHash(path))) return undefined;
  for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
    if (!checkRel(rootHash(path.slice(at + 1)))) return undefined;
  }
  return match;
};

/** The listed MCP server a `mcp__…` token names: the longest listed name it starts with. */
export const serverOf = (token: string, state: CodexState): string | undefined => {
  let best: string | undefined;
  for (const server of state.servers) {
    if (
      (token === server || token.startsWith(`${server}__`)) &&
      server.length > (best?.length ?? -1)
    ) {
      best = server;
    }
  }
  return best;
};

export const toolText = (payload: Record<string, unknown>): string | undefined => {
  const value = payload.type === "custom_tool_call" ? payload.input : payload.arguments;
  return typeof value === "string" ? value : undefined;
};

/** The response items that are tool calls, by the tool name a call without a `name` counts under. */
export const CALLS: Readonly<Record<string, string | undefined>> = {
  function_call: undefined,
  custom_tool_call: undefined,
  local_shell_call: "local_shell",
  web_search_call: "web_search",
  tool_search_call: "tool_search",
};
export const isCall = (kind: string) => Object.hasOwn(CALLS, kind);
export const BUILT_IN_TOOLS = new Set([
  "apply_patch",
  "close_agent",
  "code_mode",
  CODE_TOOL,
  "exec_command",
  "grep_files",
  "js_repl",
  "js_repl_reset",
  "list_dir",
  "list_mcp_resource_templates",
  "list_mcp_resources",
  "open_image",
  "read_file",
  "read_mcp_resource",
  "request_user_input",
  "resume_agent",
  "send_input",
  "shell",
  "shell_command",
  "spawn_agent",
  "tool_search",
  "update_plan",
  "view_image",
  "wait",
  "wait_agent",
  "web",
  "web_search",
  "write_stdin",
]);
export const BUILT_IN_NAMESPACED_TOOLS = new Map([
  ["clock", new Set(["sleep"])],
  ["multi_agent_v1", new Set(["spawn_agent"])],
  ["collaboration", new Set(["spawn_agent"])],
]);
/** The tool that starts a subagent. */
export const SPAWN_AGENT = "spawn_agent";

export const isSpawnAgent = (payload: Record<string, unknown>): boolean => {
  const { name, namespace } = payload;
  return (
    name === SPAWN_AGENT &&
    (namespace === undefined ||
      namespace === null ||
      namespace === "" ||
      (typeof namespace === "string" &&
        BUILT_IN_NAMESPACED_TOOLS.get(namespace)?.has(name) === true))
  );
};
