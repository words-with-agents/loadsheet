import * as v from "valibot";
import { isCalendarDay, TURN_LENGTH_SECONDS } from "./helpers.ts";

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

export const parser =
  <T>(getSchema: () => v.GenericSchema<unknown, T>, what: string) =>
  (input: unknown): T => {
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
    const result = v.safeParse(getSchema(), input);
    if (result.success) return result.output;
    throw new SchemaError(
      what,
      result.issues.flatMap((issue) => leaves(issue)),
    );
  };

export const INVALID = Symbol("invalid");
const REGEX_CACHE_LIMIT = 2048;
const REGEX_CACHE_MAX_LENGTH = 256;

export type FastCheck = (input: unknown) => boolean;
type FastParse = (input: unknown) => unknown;

interface ValibotAction {
  readonly kind?: string;
  readonly type?: string;
  readonly requirement?: unknown;
}

export interface ValibotNode {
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

export interface CompiledNode {
  readonly parse: FastParse;
  readonly check?: FastCheck;
}

interface CompiledEntry {
  readonly key: string;
  readonly optional: boolean;
  readonly check?: FastCheck;
  readonly parse: FastParse;
}

export type FastCellCompiler = (
  keys: readonly string[],
  entries: readonly CompiledEntry[],
  checkCount: number,
  strip: boolean,
  fallbackKeep: FastParse,
  checks: readonly ((value: Record<string, unknown>) => boolean)[],
) => FastParse | null;

export const isValibotNode = (value: unknown): value is ValibotNode =>
  typeof value === "object" && value !== null;

export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (value.constructor === Object) return true;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

export const isCount = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0;

export const isNonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1;

export const isDay = (value: unknown): value is string =>
  typeof value === "string" && isCalendarDay(value);

const isThread = (value: unknown): value is "main" | "subagent" =>
  value === "main" || value === "subagent";

export const hasKeyCount = (record: Record<string, unknown>, expected: number): boolean => {
  let count = 0;
  for (const _ in record) count++;
  return count === expected;
};

export const hasExactKeys = (keys: readonly string[], expected: readonly string[]): boolean => {
  if (keys.length !== expected.length) return false;
  for (let i = 0; i < keys.length; i++) if (keys[i] !== expected[i]) return false;
  return true;
};

export const unwrapPipe = (
  raw: unknown,
): { base: ValibotNode; actions: ValibotAction[] } | null => {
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
const LINE_KEYS = [
  "item",
  "ref",
  "scope",
  "pack",
  "managedBy",
  "machines",
  "listings",
  "path",
  "chars",
  "tokens",
  "exposure",
  "use",
  "description",
] as const;
const FINDING_KEYS = [
  "id",
  "rule",
  "level",
  "item",
  "pack",
  "via",
  "where",
  "frontmatterFiles",
  "evidence",
  "savesTokens",
  "fixes",
] as const;
const FIX_KEYS = [
  "machine",
  "harnesses",
  "action",
  "path",
  "run",
  "managedBy",
  "pack",
  "set",
] as const;
const WHERE_KEYS = ["machine", "harness"] as const;
const LINE_LISTING_KEYS = ["machine", "scope", "path", "listed", "pack"] as const;
const REF_KEYS = ["kind", "name"] as const;
const CHARS_KEYS = ["listed", "body"] as const;
const TOKENS_KEYS = ["value", "basis"] as const;
const USE_KEYS = ["byModel", "byUser", "lastUsed"] as const;
const EXPOSURE_KEYS = ["sessions", "share", "bare"] as const;

// Match high-volume Report and Usage cells by their exact keys and check counts.
// Reuse the compiled field checks for regexes and nested arrays.
const compileReportFastCell: FastCellCompiler = (
  keys,
  entries,
  checkCount,
  strip,
  fallbackKeep,
  checks,
) => {
  const entryCheck = (key: string): FastCheck => entries.find((entry) => entry.key === key)!.check!;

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

  // The key match gives us a parser per field in schema order. Reuse these
  // for nested copies and the schema's own checks for cross-field rules.
  const fieldParsers = <K extends string>(fields: readonly K[]) =>
    Object.fromEntries(fields.map((key, index) => [key, entries[index]!.parse])) as Record<
      K,
      FastParse
    >;

  if (checkCount === 2 && hasExactKeys(keys, LINE_KEYS)) {
    const parse = fieldParsers(LINE_KEYS);
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const item = parse.item(input.item);
      const ref = parse.ref(input.ref);
      const scope = input.scope === undefined ? undefined : parse.scope(input.scope);
      const pack = input.pack === undefined ? undefined : parse.pack(input.pack);
      const managedBy =
        input.managedBy === undefined ? undefined : parse.managedBy(input.managedBy);
      const machines = parse.machines(input.machines);
      const listings = input.listings === undefined ? undefined : parse.listings(input.listings);
      const path = input.path === undefined ? undefined : parse.path(input.path);
      const chars = parse.chars(input.chars);
      const tokens = parse.tokens(input.tokens);
      const exposure = parse.exposure(input.exposure);
      const use = parse.use(input.use);
      const description =
        input.description === undefined ? undefined : parse.description(input.description);
      if (
        item === INVALID ||
        ref === INVALID ||
        scope === INVALID ||
        pack === INVALID ||
        managedBy === INVALID ||
        machines === INVALID ||
        listings === INVALID ||
        path === INVALID ||
        chars === INVALID ||
        tokens === INVALID ||
        exposure === INVALID ||
        use === INVALID ||
        description === INVALID
      )
        return INVALID;
      const out: Record<string, unknown> = { item, ref };
      let present = 7;
      if (scope !== undefined) {
        out.scope = scope;
        present++;
      }
      if (pack !== undefined) {
        out.pack = pack;
        present++;
      }
      if (managedBy !== undefined) {
        out.managedBy = managedBy;
        present++;
      }
      out.machines = machines;
      if (listings !== undefined) {
        out.listings = listings;
        present++;
      }
      if (path !== undefined) {
        out.path = path;
        present++;
      }
      out.chars = chars;
      out.tokens = tokens;
      out.exposure = exposure;
      out.use = use;
      if (description !== undefined) {
        out.description = description;
        present++;
      }
      if (!strip && !hasKeyCount(input, present)) return fallbackKeep(input);
      return checks[0]!(out) && checks[1]!(out) ? out : INVALID;
    };
  }

  if (checkCount === 1 && hasExactKeys(keys, FINDING_KEYS)) {
    const parse = fieldParsers(FINDING_KEYS);
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const id = parse.id(input.id);
      const rule = parse.rule(input.rule);
      const level = parse.level(input.level);
      const item = input.item === undefined ? undefined : parse.item(input.item);
      const pack = input.pack === undefined ? undefined : parse.pack(input.pack);
      const via = input.via === undefined ? undefined : parse.via(input.via);
      const where = parse.where(input.where);
      const frontmatterFiles =
        input.frontmatterFiles === undefined
          ? undefined
          : parse.frontmatterFiles(input.frontmatterFiles);
      const evidence = parse.evidence(input.evidence);
      const savesTokens =
        input.savesTokens === undefined ? undefined : parse.savesTokens(input.savesTokens);
      const fixes = parse.fixes(input.fixes);
      if (
        id === INVALID ||
        rule === INVALID ||
        level === INVALID ||
        item === INVALID ||
        pack === INVALID ||
        via === INVALID ||
        where === INVALID ||
        frontmatterFiles === INVALID ||
        evidence === INVALID ||
        savesTokens === INVALID ||
        fixes === INVALID
      )
        return INVALID;
      const out: Record<string, unknown> = { id, rule, level };
      let present = 6;
      if (item !== undefined) {
        out.item = item;
        present++;
      }
      if (pack !== undefined) {
        out.pack = pack;
        present++;
      }
      if (via !== undefined) {
        out.via = via;
        present++;
      }
      out.where = where;
      if (frontmatterFiles !== undefined) {
        out.frontmatterFiles = frontmatterFiles;
        present++;
      }
      out.evidence = evidence;
      if (savesTokens !== undefined) {
        out.savesTokens = savesTokens;
        present++;
      }
      out.fixes = fixes;
      if (!strip && !hasKeyCount(input, present)) return fallbackKeep(input);
      return checks[0]!(out) ? out : INVALID;
    };
  }

  if (checkCount === 1 && hasExactKeys(keys, FIX_KEYS)) {
    const parse = fieldParsers(FIX_KEYS);
    return (input) => {
      if (!isPlainObject(input)) return INVALID;
      const machine = input.machine === undefined ? undefined : parse.machine(input.machine);
      const harnesses =
        input.harnesses === undefined ? undefined : parse.harnesses(input.harnesses);
      const action = parse.action(input.action);
      const path = parse.path(input.path);
      const run = input.run === undefined ? undefined : parse.run(input.run);
      const managedBy =
        input.managedBy === undefined ? undefined : parse.managedBy(input.managedBy);
      const pack = input.pack === undefined ? undefined : parse.pack(input.pack);
      const set = input.set === undefined ? undefined : parse.set(input.set);
      if (
        machine === INVALID ||
        harnesses === INVALID ||
        action === INVALID ||
        path === INVALID ||
        run === INVALID ||
        managedBy === INVALID ||
        pack === INVALID ||
        set === INVALID
      )
        return INVALID;
      const out: Record<string, unknown> = {};
      let present = 2;
      if (machine !== undefined) {
        out.machine = machine;
        present++;
      }
      if (harnesses !== undefined) {
        out.harnesses = harnesses;
        present++;
      }
      out.action = action;
      out.path = path;
      if (run !== undefined) {
        out.run = run;
        present++;
      }
      if (managedBy !== undefined) {
        out.managedBy = managedBy;
        present++;
      }
      if (pack !== undefined) {
        out.pack = pack;
        present++;
      }
      if (set !== undefined) {
        out.set = set;
        present++;
      }
      if (!strip && !hasKeyCount(input, present)) return fallbackKeep(input);
      return checks[0]!(out) ? out : INVALID;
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

export const compileNode = (
  raw: unknown,
  strip: boolean,
  extraFastCell?: FastCellCompiler,
): CompiledNode | null => {
  // A shared schema (e.g. count or day) needs one validator per compilation.
  // Keep the cache local so Scan strip mode never shares parsers with Report.
  const nodes = new Map<unknown, CompiledNode>();
  const compile = (schema: unknown): CompiledNode | null => {
    const cached = nodes.get(schema);
    if (cached) return cached;
    const node = compileSchema(schema, strip, extraFastCell, compile);
    if (node) nodes.set(schema, node);
    return node;
  };
  return compile(raw);
};

const compileSchema = (
  raw: unknown,
  strip: boolean,
  extraFastCell: FastCellCompiler | undefined,
  compile: (schema: unknown) => CompiledNode | null,
): CompiledNode | null => {
  const check = compileCheck(raw);
  if (check) return { parse: (value) => (check(value) ? value : INVALID), check };

  const unwrapped = unwrapPipe(raw);
  if (!unwrapped) return null;
  const { base, actions } = unwrapped;

  if (base.type === "nullable" && actions.length === 0 && base.default === undefined) {
    const inner = compile(base.wrapped);
    if (!inner) return null;
    return { parse: (value) => (value === null ? null : inner.parse(value)) };
  }

  if (base.type === "array") {
    const item = compile(base.item);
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
      const compiled = compile(entry);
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
    const valueNode = compile(base.value);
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
      const compiled = compile(isOptional ? entryUnwrapped.base.wrapped : entrySchema);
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
      const fastCell =
        extraFastCell?.(keys, entries, checkCount, dropUnknown, genericParse, checks) ??
        compileReportFastCell(keys, entries, checkCount, dropUnknown, genericParse, checks);
      if (fastCell) return { parse: fastCell };
    }
    return { parse: genericParse };
  }

  return null;
};

/** Compiles a Report parser without Scan-only strip fallback; Valibot still owns all diagnostics. */
export const compiledReportParser = <T>(
  getSchema: () => v.GenericSchema<unknown, T>,
  what: string,
) => {
  const validate = parser(getSchema, what);
  let compiled: CompiledNode | null | undefined;
  return (input: unknown): T => {
    if (compiled === undefined) compiled = compileNode(getSchema(), false);
    if (compiled) {
      const result = compiled.parse(input);
      if (result !== INVALID) return result as T;
    }
    return validate(input);
  };
};
