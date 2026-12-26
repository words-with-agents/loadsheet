import * as v from "valibot";
import {
  ConfigSchema,
  isCalendarDay,
  ReportSchema,
  RULES,
  SIGNALS,
  ScanSchema,
  TURN_LENGTH_SECONDS,
} from "./schemas.ts";
import type {
  Config,
  Id,
  Kind,
  Ref,
  Report,
  ResolvedConfig,
  Scan,
  UsageAgent,
  UsageAgentNode,
  UsageLimitCell,
} from "./types.ts";

export type * from "./types.ts";

/** The longest pause, in seconds, between two requests of one run in an activity cell. */
export const RUN_GAP_SECONDS = 300;

/** How far back a Scan keeps activity, in seconds: three days. */
export const ACTIVITY_SECONDS = 3 * 24 * 60 * 60;

/** Days a memory that looks like dated state goes unchanged before it counts as stale. */
export const STALE_MEMORY_DAYS = 30;

/**
 * Text that marks a memory as dated state: a pull request (`PR #12`, `pull/12`, `#123`), a branch
 * named by its prefix (`feat/...` and the like; the bare word is a standing instruction as often),
 * or a date. Used by both the scan and the stale-memory fix.
 */
export const DATED_STATE =
  "PR ?#?[0-9]+|pull/[0-9]+|#[0-9][0-9]+|(feat|fix|chore|refactor|docs|test|perf|ci|build|release)/[A-Za-z0-9._-]+|20[0-9][0-9]-[01][0-9]-[0-3][0-9]";

export const MEMORY_FRONTMATTER_START = String.raw`^\uFEFF?---[^\S\r\n]*\r?\n`;
export const MEMORY_FRONTMATTER = String.raw`${MEMORY_FRONTMATTER_START}([\s\S]*?)(?<=\n)---[^\S\r\n]*(?:\r?\n|$)`;
const memoryTypeKey = String.raw`(?:type|"type"|'type')[ \t]*:`;
const simpleProjectType = String.raw`${memoryTypeKey}[ \t]+(?:project|"project"|'project')(?:[ \t]+#[^\r\n]*)?[ \t]*\r?\n`;
const otherMemoryField = String.raw`(?!${memoryTypeKey})(?:[a-z][\w-]*|"[a-z][\w-]*"|'[a-z][\w-]*')[ \t]*:[^\r\n]*\r?\n`;
export const MEMORY_ARCHIVABLE_FRONTMATTER = String.raw`^(?:[ \t]*(?:#[^\r\n]*)?\r?\n|${simpleProjectType}|${otherMemoryField})*$`;

/** Maximum bytes read by the standard file inventory and the stale-memory fix. */
export const MAX_FILE_BYTES = 1024 * 1024;

/** The key of a thread in maps of titles and counted threads: its harness and id. */
export const titleKey = (title: { harness: string; id: string }) =>
  [title.harness, title.id].join("\u0000");

const appendRun = (joined: number[], start: number, end: number, requests: number) => {
  const last = joined.length - 1;
  if (last >= 0 && start - joined[last - 1]! <= RUN_GAP_SECONDS) {
    joined[last - 1] = Math.max(joined[last - 1]!, end);
    joined[last] = joined[last]! + requests;
  } else {
    joined.push(start, end, requests);
  }
};

/**
 * Lists of runs, flattened as an activity cell's `runs`, joined into the fewest runs, oldest
 * first: runs that overlap or are at most `RUN_GAP_SECONDS` apart become one, their requests
 * summed. Every run lies inside one run of the whole, so the runs of two halves of a conversation
 * join to the runs of all of it.
 */
export const joinRuns = (...lists: readonly (readonly number[])[]): number[] => {
  const joined: number[] = [];
  let previousStart = -Infinity;
  let previousEnd = -Infinity;
  for (const list of lists) {
    for (let i = 0; i + 2 < list.length; i += 3) {
      const start = list[i]!;
      const end = list[i + 1]!;
      const ordered = start > previousStart || (start === previousStart && end >= previousEnd);
      if (!ordered) return joinUnsortedRuns(lists);
      appendRun(joined, start, end, list[i + 2]!);
      previousStart = start;
      previousEnd = end;
    }
  }
  return joined;
};

const joinUnsortedRuns = (lists: readonly (readonly number[])[]): number[] => {
  const runs: [number, number, number][] = [];
  for (const list of lists) {
    for (let index = 0; index + 2 < list.length; index += 3) {
      runs.push([list[index]!, list[index + 1]!, list[index + 2]!]);
    }
  }
  runs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const joined: number[] = [];
  for (const run of runs) appendRun(joined, run[0], run[1], run[2]);
  return joined;
};

export { ConfigSchema, ReportSchema, RULES, SIGNALS, ScanSchema, TURN_LENGTH_SECONDS };
export { isProjectKey, isRepositoryKey } from "./schemas.ts";

/** Retain metadata for the active lanes and close the tree over their known openers. */
export const retainUsageAgents = (
  agents: readonly UsageAgent[],
  tree: readonly UsageAgentNode[],
  ran: (agent: UsageAgentNode) => boolean,
): { agents?: UsageAgent[]; agentTree?: UsageAgentNode[] } => {
  // Keep the first position and last value of a repeated node, even across interleaved threads.
  const nodes: UsageAgentNode[] = [];
  // Each node can add at most one missing parent.
  const kept = new Uint8Array(tree.length * 2);
  type Slots = Map<string, number>;
  const threads = new Map<string, Map<string, Slots>>();
  let lastHarness: string | undefined;
  let lastId: string | undefined;
  let byId: Map<string, Slots>;
  let slots: Slots;
  const thread = ({ harness, id }: UsageAgentNode) => {
    if (harness !== lastHarness) {
      lastHarness = harness;
      const known = threads.get(harness);
      byId = known ?? new Map();
      if (!known) threads.set(harness, byId);
      lastId = undefined;
    }
    if (id !== lastId) {
      lastId = id;
      const known = byId.get(id);
      slots = known ?? new Map();
      if (!known) byId.set(id, slots);
    }
    return slots;
  };

  for (const node of tree) {
    const known = thread(node);
    const slot = known.get(node.agent);
    if (slot === undefined) {
      known.set(node.agent, nodes.length);
      nodes.push(node);
    } else nodes[slot] = node;
  }
  const unique = nodes.length === tree.length;
  for (let i = 0; i < tree.length; i++) {
    let each = tree[i]!;
    if (!ran(each)) continue;
    let slot = unique ? i : thread(each).get(each.agent)!;
    while (!kept[slot]) {
      kept[slot] = 1;
      if (!each.parent) break;
      const known = thread(each);
      const parent = known.get(each.parent);
      if (parent === undefined) {
        known.set(each.parent, nodes.length);
        kept[nodes.length] = 1;
        nodes.push({ harness: each.harness, id: each.id, agent: each.parent });
        break;
      }
      slot = parent;
      each = nodes[slot]!;
    }
  }
  const types = agents.filter((agent) => {
    if (ran(agent)) return true;
    const slot = threads.get(agent.harness)?.get(agent.id)?.get(agent.agent);
    return slot !== undefined && kept[slot];
  });
  const ancestry = nodes.filter((_, slot) => kept[slot]);
  return {
    ...(types.length ? { agents: types } : {}),
    ...(ancestry.length ? { agentTree: ancestry } : {}),
  };
};

export const mergeUsageLimit = (into: UsageLimitCell, from: UsageLimitCell): void => {
  into.reached += from.reached;
  if (from.usedPercent === undefined || from.at === undefined) return;
  const later =
    into.at === undefined ||
    into.usedPercent === undefined ||
    from.at > into.at ||
    (from.at === into.at &&
      (from.usedPercent > into.usedPercent ||
        (from.usedPercent === into.usedPercent && (from.resetsAt ?? -1) > (into.resetsAt ?? -1))));
  if (later) {
    into.usedPercent = from.usedPercent;
    into.at = from.at;
    if (from.resetsAt === undefined) delete into.resetsAt;
    else into.resetsAt = from.resetsAt;
  }
  into.peakUsedPercent = Math.max(
    into.peakUsedPercent ?? 0,
    from.peakUsedPercent ?? 0,
    from.usedPercent,
  );
};

/** One reason a document did not validate, at a JSON path such as `$.sheet[0].lines[3].path`. */
export interface SchemaIssue {
  path: string;
  message: string;
}

/** Thrown by parseScan, parseReport and parseConfig; its message lists every issue with its path. */
export class SchemaError extends Error {
  readonly issues: SchemaIssue[];

  constructor(what: string, issues: SchemaIssue[]) {
    super(
      `Invalid ${what}:\n${issues.map((issue) => `  ${issue.path}: ${issue.message}`).join("\n")}`,
    );
    this.name = "SchemaError";
    this.issues = issues;
  }
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

type PathItem = NonNullable<v.BaseIssue<unknown>["path"]>[number];

const pathOf = (items: readonly PathItem[]) =>
  items.reduce((path, { key }) => {
    if (typeof key === "number") return `${path}[${key}]`;
    if (typeof key === "string" && IDENTIFIER.test(key)) return `${path}.${key}`;
    return `${path}[${JSON.stringify(key)}]`;
  }, "$");

// A union reports one generic issue. When an option got past its type check (its issues sit
// deeper than the union), those issues say what is wrong; their paths start at the union.
const leaves = (issue: v.BaseIssue<unknown>, prefix: readonly PathItem[] = []): SchemaIssue[] => {
  const path = [...prefix, ...(issue.path ?? [])];
  const deeper =
    issue.type === "union" ? (issue.issues ?? []).filter((sub) => sub.path?.length) : [];
  if (deeper.length) return deeper.flatMap((sub) => leaves(sub, path));
  return [{ path: pathOf(path), message: issue.message }];
};

const parser =
  <S extends v.GenericSchema>(schema: S, what: string) =>
  (input: unknown): v.InferOutput<S> => {
    // A newer writer may have changed anything, so its version is the only issue worth reporting.
    if (typeof input === "object" && input !== null && "schema" in input) {
      const version = input.schema;
      if (typeof version === "number" && version > 1) {
        throw new SchemaError(what, [
          {
            path: "$.schema",
            message: `was written by a newer loadsheet (schema ${version}); update loadsheet to read it`,
          },
        ]);
      }
    }
    const result = v.safeParse(schema, input);
    if (result.success) return result.output;
    throw new SchemaError(
      what,
      result.issues.flatMap((issue) => leaves(issue)),
    );
  };

const INVALID = Symbol("invalid");
const REGEX_CACHE_LIMIT = 2048;
const REGEX_CACHE_MAX_LENGTH = 256;

type FastCheck = (input: unknown) => boolean;
type FastParse = (input: unknown) => unknown;

interface ValibotAction {
  readonly kind?: string;
  readonly type?: string;
  readonly requirement?: unknown;
}

interface ValibotNode {
  readonly kind?: string;
  readonly type?: string;
  readonly pipe?: readonly unknown[];
  readonly entries?: Readonly<Record<string, unknown>>;
  readonly item?: unknown;
  readonly items?: readonly unknown[];
  readonly wrapped?: unknown;
  readonly key?: unknown;
  readonly value?: unknown;
  readonly literal?: unknown;
  readonly options?: readonly unknown[];
  readonly default?: unknown;
}

interface CompiledNode {
  readonly parse: FastParse;
  readonly check?: FastCheck;
}

interface CompiledEntry {
  readonly key: string;
  readonly optional: boolean;
  readonly check?: FastCheck;
  readonly parse: FastParse;
}

const isValibotNode = (value: unknown): value is ValibotNode =>
  typeof value === "object" && value !== null;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (value.constructor === Object) return true;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const isCount = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0;

const isNonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1;

const isDay = (value: unknown): value is string =>
  typeof value === "string" && isCalendarDay(value);

const isThread = (value: unknown): value is "main" | "subagent" =>
  value === "main" || value === "subagent";

const hasKeyCount = (record: Record<string, unknown>, expected: number): boolean => {
  let count = 0;
  for (const _ in record) count++;
  return count === expected;
};

const hasExactKeys = (keys: readonly string[], expected: readonly string[]): boolean => {
  if (keys.length !== expected.length) return false;
  for (let i = 0; i < keys.length; i++) if (keys[i] !== expected[i]) return false;
  return true;
};

const unwrapPipe = (raw: unknown): { base: ValibotNode; actions: ValibotAction[] } | null => {
  if (!isValibotNode(raw)) return null;
  if (!Array.isArray(raw.pipe) || raw.pipe.length === 0) return { base: raw, actions: [] };
  const inner = unwrapPipe(raw.pipe[0]);
  if (!inner) return null;
  for (let i = 1; i < raw.pipe.length; i++) {
    const step = raw.pipe[i];
    if (!isValibotNode(step)) return null;
    if (step.kind === "metadata") continue;
    if (step.kind !== "validation") return null;
    inner.actions.push(step);
  }
  return inner;
};

const compileCheck = (raw: unknown): FastCheck | null => {
  const unwrapped = unwrapPipe(raw);
  if (!unwrapped) return null;
  const { base, actions } = unwrapped;

  if (base.type === "string") {
    let minLen = 0;
    let maxLen: number | undefined;
    let exactLen: number | undefined;
    const regexes: RegExp[] = [];
    const checks: ((value: string) => boolean)[] = [];

    for (let i = 0; i < actions.length; i++) {
      const action = actions[i]!;
      if (action.type === "min_length") {
        if (typeof action.requirement !== "number") return null;
        minLen = Math.max(minLen, action.requirement);
      } else if (action.type === "max_length") {
        if (typeof action.requirement !== "number") return null;
        maxLen = maxLen === undefined ? action.requirement : Math.min(maxLen, action.requirement);
      } else if (action.type === "length") {
        if (typeof action.requirement !== "number") return null;
        exactLen = action.requirement;
      } else if (action.type === "iso_date") {
        const next = actions[i + 1];
        if (next?.type === "check" && next.requirement === isCalendarDay) {
          checks.push(isCalendarDay);
          i++;
        } else if (action.requirement instanceof RegExp) {
          regexes.push(action.requirement);
        } else {
          return null;
        }
      } else if (action.type === "regex" || action.type === "iso_timestamp") {
        if (!(action.requirement instanceof RegExp)) return null;
        regexes.push(action.requirement);
      } else if (action.type === "check") {
        if (typeof action.requirement !== "function") return null;
        checks.push(action.requirement as (value: string) => boolean);
      } else {
        return null;
      }
    }

    if (maxLen === undefined && exactLen === undefined && regexes.length === 0) {
      if (checks.length === 0) {
        return minLen === 0
          ? (value) => typeof value === "string"
          : (value) => typeof value === "string" && value.length >= minLen;
      }
      if (minLen === 0 && checks.length === 1) {
        const only = checks[0]!;
        return (value) => typeof value === "string" && only(value);
      }
    }
    if (
      maxLen === undefined &&
      exactLen === undefined &&
      regexes.length === 1 &&
      checks.length === 0
    ) {
      const re = regexes[0]!;
      if (!re.global && !re.sticky) {
        const src = re.source;
        // `NOT_HOME` and `NOT_HOME_PATH` only reject strings starting with `/` or `<drive>:`.
        // Fast-pathing the 99.9% of home-relative paths (`~/...`) and plain names skips both
        // Set hashing and RegExp execution while falling back to `re.test` on any `/` or `X:`.
        if (src.startsWith("^(?!(?:") && !src.endsWith("$")) {
          return (value) => {
            if (typeof value !== "string" || value.length < minLen) return false;
            const c0 = value.charCodeAt(0);
            if (c0 !== 47 && (value.length < 2 || value.charCodeAt(1) !== 58)) return true;
            return re.test(value);
          };
        }
        // `IdSchema` (`^(skill|instructions|mcp|subagent|memory):(?!\s*HOME).+$`): fast-path
        // valid ASCII ids with no leading whitespace, `/` or drive letter, and no line breaks.
        if (src.startsWith("^(skill|instructions|mcp|subagent|memory):")) {
          return (value) => {
            if (typeof value !== "string" || value.length < 5) return false;
            const colon = value.indexOf(":");
            if (colon < 3 || colon > 12 || colon === value.length - 1) return false;
            const c0 = value.charCodeAt(0);
            const okKind =
              (c0 === 115 && (value.startsWith("skill:") || value.startsWith("subagent:"))) ||
              (c0 === 109 && (value.startsWith("mcp:") || value.startsWith("memory:"))) ||
              (c0 === 105 && value.startsWith("instructions:"));
            if (!okKind) return false;
            const a = value.charCodeAt(colon + 1);
            if (
              a > 32 &&
              a < 127 &&
              a !== 47 &&
              (colon + 2 >= value.length || value.charCodeAt(colon + 2) !== 58) &&
              value.indexOf("\n", colon + 1) === -1 &&
              value.indexOf("\r", colon + 1) === -1 &&
              value.indexOf("\u2028", colon + 1) === -1 &&
              value.indexOf("\u2029", colon + 1) === -1
            ) {
              return true;
            }
            return re.test(value);
          };
        }
        const cache = new Set<string>();
        return (value) => {
          if (typeof value !== "string") return false;
          if (cache.has(value)) return true;
          if (value.length < minLen || !re.test(value)) return false;
          if (cache.size < REGEX_CACHE_LIMIT && value.length <= REGEX_CACHE_MAX_LENGTH)
            cache.add(value);
          return true;
        };
      }
    }
    return (value) => {
      if (typeof value !== "string") return false;
      if (value.length < minLen) return false;
      if (maxLen !== undefined && value.length > maxLen) return false;
      if (exactLen !== undefined && value.length !== exactLen) return false;
      for (let i = 0; i < regexes.length; i++) if (!regexes[i]!.test(value)) return false;
      for (let i = 0; i < checks.length; i++) if (!checks[i]!(value)) return false;
      return true;
    };
  }

  if (base.type === "number") {
    let integer = false;
    let min: number | undefined;
    let max: number | undefined;
    const checks: ((value: number) => boolean)[] = [];

    for (let i = 0; i < actions.length; i++) {
      const action = actions[i]!;
      if (action.type === "integer") {
        integer = true;
      } else if (action.type === "min_value") {
        if (typeof action.requirement !== "number") return null;
        min = min === undefined ? action.requirement : Math.max(min, action.requirement);
      } else if (action.type === "max_value") {
        if (typeof action.requirement !== "number") return null;
        max = max === undefined ? action.requirement : Math.min(max, action.requirement);
      } else if (action.type === "check") {
        if (typeof action.requirement !== "function") return null;
        checks.push(action.requirement as (value: number) => boolean);
      } else {
        return null;
      }
    }

    if (integer && checks.length === 0) {
      if (min === 0 && max === undefined) return isCount;
      if (min !== undefined && max === undefined)
        return (value) => Number.isInteger(value) && (value as number) >= min;
      if (min !== undefined && max !== undefined)
        return (value) =>
          Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
    }
    if (!integer && min !== undefined && max === undefined && checks.length === 0) {
      return (value) => typeof value === "number" && !Number.isNaN(value) && value >= min;
    }
    return (value) => {
      if (typeof value !== "number" || Number.isNaN(value)) return false;
      if (integer && !Number.isInteger(value)) return false;
      if (min !== undefined && value < min) return false;
      if (max !== undefined && value > max) return false;
      for (let i = 0; i < checks.length; i++) if (!checks[i]!(value)) return false;
      return true;
    };
  }

  if (base.type === "boolean") {
    return actions.length === 0 ? (value) => typeof value === "boolean" : null;
  }

  if (base.type === "literal") {
    if (actions.length !== 0) return null;
    const expected = base.literal;
    return (value) => value === expected;
  }

  if (base.type === "picklist") {
    if (actions.length !== 0 || !Array.isArray(base.options)) return null;
    const options = base.options;
    if (options.length === 2) {
      const a = options[0];
      const b = options[1];
      return (value) => value === a || value === b;
    }
    if (options.length === 3) {
      const a = options[0];
      const b = options[1];
      const c = options[2];
      return (value) => value === a || value === b || value === c;
    }
    const set = new Set<unknown>(options);
    return (value) => set.has(value);
  }

  if (base.type === "union" && actions.length === 0 && base.options) {
    const checks: FastCheck[] = [];
    for (const option of base.options) {
      const check = compileCheck(option);
      if (!check) return null;
      checks.push(check);
    }
    return (value) => checks.some((check) => check(value));
  }

  if (base.type === "nullable" && actions.length === 0 && base.default === undefined) {
    const inner = compileCheck(base.wrapped);
    if (!inner) return null;
    return (value) => value === null || inner(value);
  }

  return null;
};

const SESSION_CELL_KEYS = ["day", "harness", "via", "sessions", "fixedTokens", "measured"] as const;
const CELL_KEYS = [
  "day",
  "harness",
  "via",
  "item",
  "sessions",
  "bare",
  "chars",
  "byModel",
  "byUser",
] as const;
const USAGE_SESSION_KEYS = [
  "day",
  "harness",
  "via",
  "project",
  "thread",
  "sessions",
  "compacted",
  "compactions",
  "manualCompactions",
  "spoke",
  "yelled",
] as const;
const USAGE_TOKEN_KEYS = [
  "day",
  "harness",
  "via",
  "project",
  "thread",
  "model",
  "requests",
  "input",
  "output",
  "reasoning",
  "cacheRead",
  "cacheWrite",
  "cacheWrite5m",
  "cacheWrite1h",
  "cacheRewrite",
  "unsplit",
  "activeSeconds",
] as const;
const USAGE_TURN_KEYS = [
  "day",
  "harness",
  "via",
  "project",
  "thread",
  "turns",
  "interrupted",
  "timed",
  "durationMs",
  "toolCalls",
  "withSubagents",
  "longer",
  "spoke",
  "yelled",
  "shouted",
  "swore",
  "thanked",
] as const;
const USAGE_HOUR_KEYS = [
  "day",
  "hour",
  "harness",
  "thread",
  "requests",
  "turns",
  "activeSeconds",
] as const;
const USAGE_TOOL_KEYS = ["day", "harness", "thread", "tool", "calls", "unattributedMcp"] as const;
const USAGE_SKILL_KEYS = ["day", "harness", "via", "project", "thread", "item", "calls"] as const;
const USAGE_ACTIVITY_KEYS = ["harness", "id", "via", "agent", "project", "model", "runs"] as const;
const USAGE_THREAD_KEYS = ["day", "harness", "via", "project", "id", "requests", "tokens"] as const;
const USAGE_AGENT_KEYS = ["harness", "id", "agent", "type"] as const;
const USAGE_AGENT_NODE_KEYS = ["harness", "id", "agent", "parent"] as const;
const USAGE_TITLE_KEYS = ["harness", "id", "title"] as const;
const WHERE_KEYS = ["machine", "harness"] as const;
const LINE_LISTING_KEYS = ["machine", "scope", "path", "listed", "pack"] as const;
const REF_KEYS = ["kind", "name"] as const;
const CHARS_KEYS = ["listed", "body"] as const;
const TOKENS_KEYS = ["value", "basis"] as const;
const USE_KEYS = ["byModel", "byUser", "lastUsed"] as const;
const EXPOSURE_KEYS = ["sessions", "share", "bare"] as const;

// Match high-volume Scan and Report cells by their exact keys and check counts.
// Reuse the compiled field checks for regexes and nested arrays.
const compileFastCell = (
  keys: readonly string[],
  entries: readonly CompiledEntry[],
  checkCount: number,
  strip: boolean,
  fallbackKeep: FastParse,
): FastParse | null => {
  const entryCheck = (key: string): FastCheck => entries.find((entry) => entry.key === key)!.check!;

  if (checkCount === 1 && hasExactKeys(keys, SESSION_CELL_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const day = input.day;
      const harness = input.harness;
      const via = input.via;
      const sessions = input.sessions;
      const fixedTokens = input.fixedTokens;
      const measured = input.measured;
      if (
        !isDay(day) ||
        !isNonEmpty(harness) ||
        !isNonEmpty(via) ||
        !isCount(sessions) ||
        !isCount(fixedTokens) ||
        !isCount(measured) ||
        measured > sessions
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, 6)) return fallbackKeep(input);
      return { day, harness, via, sessions, fixedTokens, measured };
    };
  }

  if (checkCount === 1 && hasExactKeys(keys, CELL_KEYS)) {
    const checkItem = entryCheck("item");
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const day = input.day;
      const harness = input.harness;
      const via = input.via;
      const item = input.item;
      const sessions = input.sessions;
      const bare = input.bare;
      const chars = input.chars;
      const byModel = input.byModel;
      const byUser = input.byUser;
      if (
        !isDay(day) ||
        !isNonEmpty(harness) ||
        !isNonEmpty(via) ||
        !checkItem(item) ||
        !isCount(sessions) ||
        !isCount(bare) ||
        !isCount(chars) ||
        !isCount(byModel) ||
        !isCount(byUser) ||
        bare > sessions
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, 9)) return fallbackKeep(input);
      return { day, harness, via, item, sessions, bare, chars, byModel, byUser };
    };
  }

  if (checkCount === 4 && hasExactKeys(keys, USAGE_SESSION_KEYS)) {
    const checkProject = entryCheck("project");
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const day = input.day;
      const harness = input.harness;
      const via = input.via;
      const project = input.project;
      const thread = input.thread;
      const sessions = input.sessions;
      const compacted = input.compacted;
      const compactions = input.compactions;
      const manualCompactions = input.manualCompactions;
      const spoke = input.spoke;
      const yelled = input.yelled;
      if (
        !isDay(day) ||
        !isNonEmpty(harness) ||
        !isNonEmpty(via) ||
        !checkProject(project) ||
        !isThread(thread) ||
        !isCount(sessions) ||
        !isCount(compacted) ||
        !isCount(compactions) ||
        !isCount(manualCompactions)
      )
        return INVALID;
      let present = 9;
      if (spoke !== undefined) {
        if (!isCount(spoke)) return INVALID;
        present++;
      }
      if (yelled !== undefined) {
        if (!isCount(yelled)) return INVALID;
        present++;
      }
      if (
        compacted > compactions ||
        (spoke ?? 0) > sessions ||
        (yelled ?? 0) > (spoke ?? 0) ||
        manualCompactions > compactions
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, present)) return fallbackKeep(input);
      const out: Record<string, unknown> = {
        day,
        harness,
        via,
        project,
        thread,
        sessions,
        compacted,
        compactions,
        manualCompactions,
      };
      if (spoke !== undefined) out.spoke = spoke;
      if (yelled !== undefined) out.yelled = yelled;
      return out;
    };
  }

  if (checkCount === 3 && hasExactKeys(keys, USAGE_TOKEN_KEYS)) {
    const checkProject = entryCheck("project");
    const checkModel = entryCheck("model");
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const day = input.day;
      const harness = input.harness;
      const via = input.via;
      const project = input.project;
      const thread = input.thread;
      const model = input.model;
      const requests = input.requests;
      const inputTokens = input.input;
      const output = input.output;
      const reasoning = input.reasoning;
      const cacheRead = input.cacheRead;
      const cacheWrite = input.cacheWrite;
      const cacheWrite5m = input.cacheWrite5m;
      const cacheWrite1h = input.cacheWrite1h;
      const cacheRewrite = input.cacheRewrite;
      const unsplit = input.unsplit;
      const activeSeconds = input.activeSeconds;
      if (
        !isDay(day) ||
        !isNonEmpty(harness) ||
        !isNonEmpty(via) ||
        !checkProject(project) ||
        !isThread(thread) ||
        !checkModel(model) ||
        !isCount(requests) ||
        !isCount(inputTokens) ||
        !isCount(output) ||
        !isCount(reasoning) ||
        !isCount(cacheRead) ||
        !isCount(cacheWrite) ||
        !isCount(cacheWrite5m) ||
        !isCount(cacheWrite1h) ||
        !isCount(cacheRewrite)
      )
        return INVALID;
      let present = 15;
      if (unsplit !== undefined) {
        if (!isCount(unsplit)) return INVALID;
        present++;
      }
      if (activeSeconds !== undefined) {
        if (!isCount(activeSeconds)) return INVALID;
        present++;
      }
      if (
        reasoning > output ||
        cacheWrite5m + cacheWrite1h > cacheWrite ||
        cacheRewrite > cacheWrite
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, present)) return fallbackKeep(input);
      const out: Record<string, unknown> = {
        day,
        harness,
        via,
        project,
        thread,
        model,
        requests,
        input: inputTokens,
        output,
        reasoning,
        cacheRead,
        cacheWrite,
        cacheWrite5m,
        cacheWrite1h,
        cacheRewrite,
      };
      if (unsplit !== undefined) out.unsplit = unsplit;
      if (activeSeconds !== undefined) out.activeSeconds = activeSeconds;
      return out;
    };
  }

  if (checkCount === 5 && hasExactKeys(keys, USAGE_TURN_KEYS)) {
    const checkProject = entryCheck("project");
    const longerLen = TURN_LENGTH_SECONDS.length;
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const day = input.day;
      const harness = input.harness;
      const via = input.via;
      const project = input.project;
      const thread = input.thread;
      const turns = input.turns;
      const interrupted = input.interrupted;
      const timed = input.timed;
      const durationMs = input.durationMs;
      const toolCalls = input.toolCalls;
      const withSubagents = input.withSubagents;
      const longer = input.longer;
      const spoke = input.spoke;
      const yelled = input.yelled;
      const shouted = input.shouted;
      const swore = input.swore;
      const thanked = input.thanked;
      if (
        !isDay(day) ||
        !isNonEmpty(harness) ||
        !isNonEmpty(via) ||
        !checkProject(project) ||
        !isThread(thread) ||
        !isCount(turns) ||
        !isCount(interrupted) ||
        !isCount(timed) ||
        !isCount(durationMs) ||
        !isCount(toolCalls) ||
        !isCount(withSubagents)
      )
        return INVALID;
      let present = 11;
      let longerOut: number[] | undefined;
      if (longer !== undefined) {
        if (!Array.isArray(longer) || longer.length !== longerLen) return INVALID;
        let prev = Number.POSITIVE_INFINITY;
        for (let i = 0; i < longerLen; i++) {
          const n = longer[i];
          if (!isCount(n) || n > prev) return INVALID;
          prev = n;
        }
        longerOut = (longer as number[]).slice();
        present++;
      }
      if (spoke !== undefined) {
        if (!isCount(spoke)) return INVALID;
        present++;
      }
      if (yelled !== undefined) {
        if (!isCount(yelled)) return INVALID;
        present++;
      }
      if (shouted !== undefined) {
        if (!isCount(shouted)) return INVALID;
        present++;
      }
      if (swore !== undefined) {
        if (!isCount(swore)) return INVALID;
        present++;
      }
      if (thanked !== undefined) {
        if (!isCount(thanked)) return INVALID;
        present++;
      }
      if (
        (longerOut?.[0] ?? 0) > timed ||
        (spoke ?? 0) > turns ||
        (yelled ?? 0) > (spoke ?? 0) ||
        Math.max(shouted ?? 0, swore ?? 0) > (yelled ?? 0) ||
        (thanked ?? 0) > turns
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, present)) return fallbackKeep(input);
      const out: Record<string, unknown> = {
        day,
        harness,
        via,
        project,
        thread,
        turns,
        interrupted,
        timed,
        durationMs,
        toolCalls,
        withSubagents,
      };
      if (longerOut !== undefined) out.longer = longerOut;
      if (spoke !== undefined) out.spoke = spoke;
      if (yelled !== undefined) out.yelled = yelled;
      if (shouted !== undefined) out.shouted = shouted;
      if (swore !== undefined) out.swore = swore;
      if (thanked !== undefined) out.thanked = thanked;
      return out;
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, USAGE_HOUR_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const day = input.day;
      const hour = input.hour;
      const harness = input.harness;
      const thread = input.thread;
      const requests = input.requests;
      const turns = input.turns;
      const activeSeconds = input.activeSeconds;
      if (
        !isDay(day) ||
        !Number.isInteger(hour) ||
        (hour as number) < 0 ||
        (hour as number) > 23 ||
        !isNonEmpty(harness) ||
        !isThread(thread) ||
        !isCount(requests) ||
        !isCount(turns)
      )
        return INVALID;
      let present = 6;
      if (activeSeconds !== undefined) {
        if (!isCount(activeSeconds)) return INVALID;
        present++;
      }
      if (!strip && !hasKeyCount(input, present)) return fallbackKeep(input);
      const out: Record<string, unknown> = { day, hour, harness, thread, requests, turns };
      if (activeSeconds !== undefined) out.activeSeconds = activeSeconds;
      return out;
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, USAGE_TOOL_KEYS)) {
    const checkTool = entryCheck("tool");
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const day = input.day;
      const harness = input.harness;
      const thread = input.thread;
      const tool = input.tool;
      const calls = input.calls;
      const unattributedMcp = input.unattributedMcp;
      if (
        !isDay(day) ||
        !isNonEmpty(harness) ||
        !isThread(thread) ||
        !checkTool(tool) ||
        !isCount(calls)
      )
        return INVALID;
      let present = 5;
      if (unattributedMcp !== undefined) {
        if (!isCount(unattributedMcp)) return INVALID;
        present++;
      }
      if (!strip && !hasKeyCount(input, present)) return fallbackKeep(input);
      const out: Record<string, unknown> = { day, harness, thread, tool, calls };
      if (unattributedMcp !== undefined) out.unattributedMcp = unattributedMcp;
      return out;
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, USAGE_SKILL_KEYS)) {
    const checkProject = entryCheck("project");
    const checkItem = entryCheck("item");
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { day, harness, via, project, thread, item, calls } = input;
      if (
        !isDay(day) ||
        !isNonEmpty(harness) ||
        !isNonEmpty(via) ||
        !checkProject(project) ||
        !isThread(thread) ||
        !checkItem(item) ||
        !isCount(calls)
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, 7)) return fallbackKeep(input);
      return { day, harness, via, project, thread, item, calls };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, USAGE_ACTIVITY_KEYS)) {
    const parseRuns = entries.find((entry) => entry.key === "runs")!.parse;
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { harness, id, via, agent, project, model } = input;
      if (
        !isNonEmpty(harness) ||
        !isNonEmpty(id) ||
        !isNonEmpty(via) ||
        (agent !== undefined && !isNonEmpty(agent)) ||
        !isNonEmpty(project) ||
        !isNonEmpty(model)
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, agent === undefined ? 6 : 7)) return fallbackKeep(input);
      const runs = parseRuns(input.runs);
      if (runs === INVALID) return INVALID;
      return agent === undefined
        ? { harness, id, via, project, model, runs }
        : { harness, id, via, agent, project, model, runs };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, USAGE_THREAD_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const day = input.day;
      const harness = input.harness;
      const via = input.via;
      const project = input.project;
      const id = input.id;
      const requests = input.requests;
      const tokens = input.tokens;
      if (
        !isDay(day) ||
        !isNonEmpty(harness) ||
        !isNonEmpty(via) ||
        !isNonEmpty(project) ||
        !isNonEmpty(id) ||
        !isCount(requests) ||
        !isCount(tokens)
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, 7)) return fallbackKeep(input);
      return { day, harness, via, project, id, requests, tokens };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, USAGE_AGENT_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { harness, id, agent, type } = input;
      if (!isNonEmpty(harness) || !isNonEmpty(id) || !isNonEmpty(agent) || !isNonEmpty(type))
        return INVALID;
      if (!strip && !hasKeyCount(input, 4)) return fallbackKeep(input);
      return { harness, id, agent, type };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, USAGE_AGENT_NODE_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { harness, id, agent, parent } = input;
      if (
        !isNonEmpty(harness) ||
        !isNonEmpty(id) ||
        !isNonEmpty(agent) ||
        (parent !== undefined && !isNonEmpty(parent))
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, parent === undefined ? 3 : 4)) return fallbackKeep(input);
      return parent === undefined ? { harness, id, agent } : { harness, id, agent, parent };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, USAGE_TITLE_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { harness, id, title } = input;
      if (!isNonEmpty(harness) || !isNonEmpty(id) || !isNonEmpty(title)) return INVALID;
      if (!strip && !hasKeyCount(input, 3)) return fallbackKeep(input);
      return { harness, id, title };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, WHERE_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { machine, harness } = input;
      if (!isNonEmpty(machine) || !isNonEmpty(harness)) return INVALID;
      if (!strip && !hasKeyCount(input, 2)) return fallbackKeep(input);
      return { machine, harness };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, LINE_LISTING_KEYS)) {
    const checkMachine = entryCheck("machine");
    const checkScope = entryCheck("scope");
    const checkPath = entryCheck("path");
    const checkPack = entryCheck("pack");
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { machine, scope, path, listed, pack } = input;
      if (
        !checkMachine(machine) ||
        !checkScope(scope) ||
        !checkPath(path) ||
        !isCount(listed) ||
        (pack !== undefined && !checkPack(pack))
      )
        return INVALID;
      if (pack === undefined && "pack" in input) return fallbackKeep(input);
      if (!strip && !hasKeyCount(input, pack === undefined ? 4 : 5)) return fallbackKeep(input);
      return pack === undefined
        ? { machine, scope, path, listed }
        : { machine, scope, path, listed, pack };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, REF_KEYS)) {
    const checkKind = entryCheck("kind");
    const checkName = entryCheck("name");
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { kind, name } = input;
      if (!checkKind(kind) || !checkName(name)) return INVALID;
      if (!strip && !hasKeyCount(input, 2)) return fallbackKeep(input);
      return { kind, name };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, CHARS_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { listed, body } = input;
      if (!isCount(listed) || !isCount(body)) return INVALID;
      if (!strip && !hasKeyCount(input, 2)) return fallbackKeep(input);
      return { listed, body };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, TOKENS_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { value, basis } = input;
      if (!isCount(value) || (basis !== "measured" && basis !== "estimated")) return INVALID;
      if (!strip && !hasKeyCount(input, 2)) return fallbackKeep(input);
      return { value, basis };
    };
  }

  if (checkCount === 0 && hasExactKeys(keys, USE_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { byModel, byUser, lastUsed } = input;
      if (!isCount(byModel) || !isCount(byUser) || (lastUsed !== undefined && !isDay(lastUsed)))
        return INVALID;
      if (!strip && !hasKeyCount(input, lastUsed === undefined ? 2 : 3)) return fallbackKeep(input);
      return lastUsed === undefined ? { byModel, byUser } : { byModel, byUser, lastUsed };
    };
  }

  if (checkCount === 1 && hasExactKeys(keys, EXPOSURE_KEYS)) {
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const { sessions, share, bare } = input;
      if (
        !isCount(sessions) ||
        typeof share !== "number" ||
        Number.isNaN(share) ||
        share < 0 ||
        share > 1 ||
        !isCount(bare) ||
        bare > sessions
      )
        return INVALID;
      if (!strip && !hasKeyCount(input, 3)) return fallbackKeep(input);
      return { sessions, share, bare };
    };
  }

  return null;
};

const compileNode = (raw: unknown, strip: boolean): CompiledNode | null => {
  const check = compileCheck(raw);
  if (check) return { parse: (value) => (check(value) ? value : INVALID), check };

  const unwrapped = unwrapPipe(raw);
  if (!unwrapped) return null;
  const { base, actions } = unwrapped;

  if (base.type === "nullable" && actions.length === 0 && base.default === undefined) {
    const inner = compileNode(base.wrapped, strip);
    if (!inner) return null;
    return { parse: (value) => (value === null ? null : inner.parse(value)) };
  }

  if (base.type === "array") {
    const item = compileNode(base.item, strip);
    if (!item) return null;
    let minLen = 0;
    let maxLen: number | undefined;
    let exactLen: number | undefined;
    const checks: ((value: unknown[]) => boolean)[] = [];
    for (const action of actions) {
      if (action.type === "min_length") {
        if (typeof action.requirement !== "number") return null;
        minLen = Math.max(minLen, action.requirement);
      } else if (action.type === "max_length") {
        if (typeof action.requirement !== "number") return null;
        maxLen = maxLen === undefined ? action.requirement : Math.min(maxLen, action.requirement);
      } else if (action.type === "length") {
        if (typeof action.requirement !== "number") return null;
        exactLen = action.requirement;
      } else if (action.type === "check") {
        if (typeof action.requirement !== "function") return null;
        checks.push(action.requirement as (value: unknown[]) => boolean);
      } else {
        return null;
      }
    }
    if (item.check !== undefined) {
      const checkItem = item.check;
      return {
        parse: (input) => {
          if (!Array.isArray(input)) return INVALID;
          const len = input.length;
          if (exactLen !== undefined && len !== exactLen) return INVALID;
          if (len < minLen || (maxLen !== undefined && len > maxLen)) return INVALID;
          for (let i = 0; i < len; i++) if (!checkItem(input[i])) return INVALID;
          const out = input.slice();
          for (let i = 0; i < checks.length; i++) if (!checks[i]!(out)) return INVALID;
          return out;
        },
      };
    }
    const parseItem = item.parse;
    return {
      parse: (input) => {
        if (!Array.isArray(input)) return INVALID;
        const len = input.length;
        if (exactLen !== undefined && len !== exactLen) return INVALID;
        if (len < minLen || (maxLen !== undefined && len > maxLen)) return INVALID;
        const out: unknown[] = [];
        for (let i = 0; i < len; i++) {
          const next = parseItem(input[i]);
          if (next === INVALID) return INVALID;
          out.push(next);
        }
        for (let i = 0; i < checks.length; i++) if (!checks[i]!(out)) return INVALID;
        return out;
      },
    };
  }

  if (base.type === "strict_tuple" || base.type === "tuple") {
    if (!Array.isArray(base.items)) return null;
    const strictTuple = base.type === "strict_tuple";
    const items: CompiledNode[] = [];
    for (const entry of base.items) {
      const compiled = compileNode(entry, strip);
      if (!compiled) return null;
      items.push(compiled);
    }
    const checks: ((value: unknown[]) => boolean)[] = [];
    for (const action of actions) {
      if (action.type !== "check" || typeof action.requirement !== "function") return null;
      checks.push(action.requirement as (value: unknown[]) => boolean);
    }
    const count = items.length;
    return {
      parse: (input) => {
        if (!Array.isArray(input)) return INVALID;
        if (strictTuple ? input.length !== count : input.length < count) return INVALID;
        const out: unknown[] = [];
        for (let i = 0; i < count; i++) {
          const next = items[i]!.parse(input[i]);
          if (next === INVALID) return INVALID;
          out.push(next);
        }
        for (let i = 0; i < checks.length; i++) if (!checks[i]!(out)) return INVALID;
        return out;
      },
    };
  }

  if (base.type === "record") {
    const keyCheck = compileCheck(base.key);
    const valueNode = compileNode(base.value, strip);
    if (!keyCheck || !valueNode) return null;
    const checks: ((value: Record<string, unknown>) => boolean)[] = [];
    for (const action of actions) {
      if (action.type !== "check" || typeof action.requirement !== "function") return null;
      checks.push(action.requirement as (value: Record<string, unknown>) => boolean);
    }
    return {
      parse: (input) => {
        if (!isPlainObject(input)) return INVALID;
        const out: Record<string, unknown> = {};
        for (const key in input) {
          if (key === "__proto__" || key === "constructor" || key === "prototype") return INVALID;
          if (!keyCheck(key)) return INVALID;
          const next = valueNode.parse(input[key]);
          if (next === INVALID) return INVALID;
          out[key] = next;
        }
        for (let i = 0; i < checks.length; i++) if (!checks[i]!(out)) return INVALID;
        return out;
      },
    };
  }

  if (base.type === "loose_object" || base.type === "object" || base.type === "strict_object") {
    if (!base.entries) return null;
    const checks: ((value: Record<string, unknown>) => boolean)[] = [];
    for (const action of actions) {
      if (action.type !== "check" || typeof action.requirement !== "function") return null;
      checks.push(action.requirement as (value: Record<string, unknown>) => boolean);
    }
    const entries: CompiledEntry[] = [];
    const keys: string[] = [];
    for (const [key, entrySchema] of Object.entries(base.entries)) {
      if (key in Object.prototype) return null;
      const entryUnwrapped = unwrapPipe(entrySchema);
      const isOptional =
        entryUnwrapped !== null &&
        entryUnwrapped.base.type === "optional" &&
        entryUnwrapped.actions.length === 0;
      if (isOptional && entryUnwrapped.base.default !== undefined) return null;
      const compiled = compileNode(isOptional ? entryUnwrapped.base.wrapped : entrySchema, strip);
      if (!compiled) return null;
      keys.push(key);
      entries.push({ key, optional: isOptional, check: compiled.check, parse: compiled.parse });
    }

    const entryCount = entries.length;
    const checkCount = checks.length;
    const dropUnknown = strip || base.type === "object";
    const forbidUnknown = base.type === "strict_object";

    const knownKeys = dropUnknown && !forbidUnknown ? null : new Set(keys);
    const genericParse: FastParse =
      dropUnknown && !forbidUnknown
        ? (input) => {
            if (!isPlainObject(input)) return INVALID;
            const out: Record<string, unknown> = {};
            for (let i = 0; i < entryCount; i++) {
              const entry = entries[i]!;
              const value = input[entry.key];
              if (value === undefined) {
                if (!entry.optional) return INVALID;
                if (!strip && entry.key in input) out[entry.key] = undefined;
                continue;
              }
              if (entry.check !== undefined) {
                if (!entry.check(value)) return INVALID;
                out[entry.key] = value;
              } else {
                const next = entry.parse(value);
                if (next === INVALID) return INVALID;
                out[entry.key] = next;
              }
            }
            for (let i = 0; i < checkCount; i++) if (!checks[i]!(out)) return INVALID;
            return out;
          }
        : (input) => {
            if (!isPlainObject(input)) return INVALID;
            const out: Record<string, unknown> = {};
            let present = 0;
            for (let i = 0; i < entryCount; i++) {
              const entry = entries[i]!;
              const value = input[entry.key];
              if (value === undefined) {
                if (entry.optional) {
                  if (entry.key in input) {
                    out[entry.key] = undefined;
                    present++;
                  }
                  continue;
                }
                return INVALID;
              }
              present++;
              if (entry.check !== undefined) {
                if (!entry.check(value)) return INVALID;
                out[entry.key] = value;
              } else {
                const next = entry.parse(value);
                if (next === INVALID) return INVALID;
                out[entry.key] = next;
              }
            }
            if (!hasKeyCount(input, present)) {
              for (const key in input) {
                if (knownKeys!.has(key)) continue;
                if (forbidUnknown) return INVALID;
                if (key === "__proto__" || key === "constructor" || key === "prototype")
                  return INVALID;
                out[key] = input[key];
              }
            }
            for (let i = 0; i < checkCount; i++) if (!checks[i]!(out)) return INVALID;
            return out;
          };

    if (!forbidUnknown) {
      const fastCell = compileFastCell(keys, entries, checkCount, dropUnknown, genericParse);
      if (fastCell) return { parse: fastCell };
    }
    return { parse: genericParse };
  }

  return null;
};

const stripFallback = (raw: unknown, value: unknown): unknown => {
  if (value === null || typeof value !== "object" || !isValibotNode(raw)) return value;
  const unwrapped = unwrapPipe(raw);
  const node = unwrapped ? unwrapped.base : raw;
  if (node.entries) {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const [key, entry] of Object.entries(node.entries)) {
      const val = record[key];
      if (val !== undefined) out[key] = stripFallback(entry, val);
    }
    return out;
  }
  if (node.type === "record" && node.value) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = stripFallback(node.value, entry);
    }
    return out;
  }
  if (Array.isArray(value) && node.item) {
    return value.map((entry) => stripFallback(node.item, entry));
  }
  if (Array.isArray(value) && Array.isArray(node.items)) {
    const items = node.items;
    return value.map((entry, index) => stripFallback(items[index], entry));
  }
  if (node.wrapped) return stripFallback(node.wrapped, value);
  return value;
};

// Compile only the modes this process uses. Valibot still owns all diagnostics.
const compiledParser = <T>(schema: v.GenericSchema<unknown, T>, what: string, strip = false) => {
  const validate = parser(schema, what);
  let compiled: CompiledNode | null | undefined;
  return (input: unknown): T => {
    if (compiled === undefined) compiled = compileNode(schema, strip);
    if (compiled) {
      const result = compiled.parse(input);
      if (result !== INVALID) return result as T;
    }
    const parsed = validate(input);
    return strip ? (stripFallback(schema, parsed) as T) : parsed;
  };
};

const parseScanKeep = compiledParser(ScanSchema, "Scan");
const parseScanStrip = compiledParser(ScanSchema, "Scan", true);

/** Validates a Scan; keeps unknown keys by default, or strips them when `strip` is true. */
export const parseScan = (input: unknown, options?: { strip?: boolean }): Scan =>
  options?.strip === true ? parseScanStrip(input) : parseScanKeep(input);
/** Validates a Report; keys it does not know are kept. */
export const parseReport = compiledParser(ReportSchema, "Report");
/** Validates a config file; a key it does not know is an error. */
export const parseConfig: (input: unknown) => Config = parser(ConfigSchema, "config");

/** A piece of context's id, `${kind}:${name}`. */
export const refId = (ref: Ref): Id => `${ref.kind}:${ref.name}`;

const KINDS = [
  "skill",
  "instructions",
  "mcp",
  "subagent",
  "memory",
] as const satisfies readonly Kind[];
const isKind = (kind: string): kind is Kind => KINDS.some((each) => each === kind);

/** Splits an id into its kind and name; throws when the kind is unknown or the name is empty. */
export const parseId = (id: Id): Ref => {
  const colon = id.indexOf(":");
  const kind = id.slice(0, colon);
  const name = id.slice(colon + 1);
  if (colon === -1 || !isKind(kind) || name === "") {
    throw new Error(
      `Invalid id ${JSON.stringify(id)}: expected kind:name, where kind is ${KINDS.join(", ")}`,
    );
  }
  return { kind, name };
};

/** The organisation a usage project belongs to: the owner of `owner/repo`, else the first folder of its key. */
export const orgOf = (project: string): string => {
  const home = project.startsWith("~/");
  const start = home ? 2 : project.startsWith("/") ? 1 : 0;
  const end = project.indexOf("/", start);
  if (home && (end === 2 || project.length === 2)) return "~";
  return end === -1 ? project : project.slice(0, end);
};

const DEFAULT_RULES: ResolvedConfig["rules"] = {
  "invisible-skill": { enabled: true, minSessions: 5, bareShare: 0.5 },
  "dead-skill": { enabled: true, minSessions: 20, minDays: 14 },
  "manual-only": { enabled: true, minUserUses: 3 },
  "expensive-description": { enabled: true, maxChars: 300 },
  "dead-pack": { enabled: true, minSkills: 5 },
  duplicate: { enabled: true },
  "heavy-instructions": { enabled: true, maxChars: 12000 },
  "dated-prompt": { enabled: true, minPressure: 3 },
  "missing-reference": { enabled: true },
  "idle-mcp": { enabled: true, minSessions: 20 },
  "harness-mismatch": { enabled: true, minSessions: 1 },
  drift: { enabled: true },
  "short-history": { enabled: true, minDays: 30 },
  "cache-ttl": { enabled: true },
  "cache-off": { enabled: true },
  "heavy-memory": { enabled: true, maxLines: 30, maxChars: 4000 },
  "stale-memory": { enabled: true, minFiles: 1 },
  "heavy-skill": { enabled: true, maxChars: 6000, minLoads: 20 },
  "oversized-subagent": { enabled: true, maxContext: 100000, minRequests: 500 },
  "pull-waiting": { enabled: true, maxWakes: 8, minThreads: 10 },
  "unparsed-frontmatter": { enabled: true },
  "dead-override": { enabled: true },
};

/** Applies every default to a config. The result shares no objects with its input or the defaults. */
export const resolveConfig = (config: Config = {}): ResolvedConfig => {
  const rules = structuredClone(DEFAULT_RULES);
  for (const rule of RULES) {
    const override = config.rules?.[rule];
    if (override === false) rules[rule].enabled = false;
    else if (override) {
      // An option set to undefined keeps its default.
      const set = Object.entries<unknown>(override).filter(([, value]) => value !== undefined);
      Object.assign(rules[rule], Object.fromEntries(set));
    }
  }
  const resolved: ResolvedConfig = {
    window: config.window ?? 30,
    via: { include: [...(config.via?.include ?? [])], exclude: [...(config.via?.exclude ?? [])] },
    ignore: [...(config.ignore ?? [])],
    rules,
  };
  if (config.harnesses) resolved.harnesses = [...config.harnesses];
  return resolved;
};

/** Every default: what an empty config resolves to. */
export const defaultConfig: ResolvedConfig = resolveConfig();

const DEFAULT_CLAUDE_SETTINGS_PATH = "~/.claude/settings.json";
const isCustomSettingsPath = (path: string) =>
  path !== DEFAULT_CLAUDE_SETTINGS_PATH && /(?:^|\/)settings\.json$/u.test(path);

/**
 * The Report as it may leave the user's machines in a link through loadsheet.dev: a copy without
 * line descriptions, machine-local listings, usage and backfill metadata, custom settings paths and their exact edits, or
 * auto memory lines, their findings and the config's ignores of them, whose names are the user's
 * project folders. Oversized-subagent findings stay local because their type labels come from
 * transcripts and may not name installed agents.
 * Subagent ignores stay local for the same reason.
 */
export const shareableReport = (report: Report): Report => {
  const { usage: _usage, ...rest } = report;
  return {
    ...rest,
    config: {
      ...report.config,
      ignore: report.config.ignore.filter(
        (id) => !id.startsWith("memory:") && !id.startsWith("subagent:"),
      ),
    },
    coverage: report.coverage.map(({ backfill: _backfill, ...row }) => {
      if (!row.settings || row.settings.settingsPath === DEFAULT_CLAUDE_SETTINGS_PATH) return row;
      const { settingsPath: _settingsPath, ...settings } = row.settings;
      return { ...row, settings };
    }),
    sheet: report.sheet.map((sheet) => ({
      ...sheet,
      lines: sheet.lines
        .filter((line) => line.ref.kind !== "memory")
        .map(({ description: _description, listings: _listings, ...line }) => line),
    })),
    findings: report.findings
      .filter(
        (finding) => finding.rule !== "oversized-subagent" && !finding.item?.startsWith("memory:"),
      )
      .map(({ frontmatterFiles: _frontmatterFiles, ...finding }) => {
        const fixes = finding.fixes.filter((fix) => !isCustomSettingsPath(fix.path));
        return fixes.length === finding.fixes.length
          ? finding
          : { ...finding, level: fixes.length ? finding.level : "info", fixes };
      }),
  };
};
