import * as v from "valibot";
import {
  ConfigSchema,
  POLITE_WORDS,
  ReportSchema,
  RULES,
  SIGNALS,
  ScanSchema,
  SWEAR_WORDS,
  TONE_KEYS,
  TONE_WORDS,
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

/**
 * Lists of runs, flattened as an activity cell's `runs`, joined into the fewest runs, oldest
 * first: runs that overlap or are at most `RUN_GAP_SECONDS` apart become one, their requests
 * summed. Every run lies inside one run of the whole, so the runs of two halves of a conversation
 * join to the runs of all of it.
 */
export const joinRuns = (...lists: readonly (readonly number[])[]): number[] => {
  const runs: [number, number, number][] = [];
  for (const list of lists) {
    for (let index = 0; index + 2 < list.length; index += 3) {
      runs.push([list[index]!, list[index + 1]!, list[index + 2]!]);
    }
  }
  runs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const joined: [number, number, number][] = [];
  for (const run of runs) {
    const previous = joined.at(-1);
    if (previous && run[0] - previous[1] <= RUN_GAP_SECONDS) {
      previous[1] = Math.max(previous[1], run[1]);
      previous[2] += run[2];
    } else {
      joined.push(run);
    }
  }
  return joined.flat();
};
export {
  ConfigSchema,
  POLITE_WORDS,
  ReportSchema,
  RULES,
  SIGNALS,
  ScanSchema,
  SWEAR_WORDS,
  TONE_KEYS,
  TONE_WORDS,
  TURN_LENGTH_SECONDS,
};
export { isProjectKey, isRepositoryKey } from "./schemas.ts";

/** Retain metadata for the active lanes and close the tree over their known openers. */
export const retainUsageAgents = (
  agents: readonly UsageAgent[],
  tree: readonly UsageAgentNode[],
  ran: (agent: UsageAgentNode) => boolean,
): { agents?: UsageAgent[]; agentTree?: UsageAgentNode[] } => {
  const key = ({ harness, id, agent }: UsageAgentNode) => [harness, id, agent].join("\0");
  const known = new Map(tree.map((node) => [key(node), node]));
  const kept = new Set<string>();
  for (const node of tree) {
    if (!ran(node)) continue;
    let each = node;
    while (!kept.has(key(each))) {
      const id = key(each);
      kept.add(id);
      if (!each.parent) break;
      const opener = { harness: each.harness, id: each.id, agent: each.parent };
      const openerKey = key(opener);
      let parent = known.get(openerKey);
      if (!parent) known.set(openerKey, (parent = opener));
      each = parent;
    }
  }
  const types = agents.filter((agent) => ran(agent) || kept.has(key(agent)));
  const ancestry = [...known].filter(([id]) => kept.has(id)).map(([, node]) => node);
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

/** Validates a Scan; keys it does not know are kept. */
export const parseScan: (input: unknown) => Scan = parser(ScanSchema, "Scan");
/** Validates a Report; keys it does not know are kept. */
export const parseReport: (input: unknown) => Report = parser(ReportSchema, "Report");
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
  if (project.startsWith("/")) return `/${project.split("/")[1] ?? ""}`;
  if (project === "~" || project.startsWith("~/")) {
    const first = project.split("/")[1];
    return first ? `~/${first}` : "~";
  }
  return project.split("/")[0]!;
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
