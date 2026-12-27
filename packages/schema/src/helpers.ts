import type {
  Id,
  Kind,
  Ref,
  Report,
  RuleId,
  Signal,
  UsageAgent,
  UsageAgentNode,
  UsageLimitCell,
} from "./types.ts";

/** The rule ids, in the order a Report lists them. */
export const RULES = [
  "invisible-skill",
  "dead-skill",
  "manual-only",
  "expensive-description",
  "dead-pack",
  "duplicate",
  "heavy-instructions",
  "dated-prompt",
  "missing-reference",
  "idle-mcp",
  "harness-mismatch",
  "drift",
  "short-history",
  "cache-ttl",
  "cache-off",
  "heavy-memory",
  "stale-memory",
  "heavy-skill",
  "oversized-subagent",
  "pull-waiting",
  "unparsed-frontmatter",
  "dead-override",
] as const satisfies readonly RuleId[];

/** The signals a harness can provide. */
export const SIGNALS = [
  "listing",
  "modelUse",
  "userUse",
  "instructions",
  "mcp",
  "tokens",
  "usage",
  "cacheTtl",
  "turns",
  "hours",
  "tools",
  "limits",
] as const satisfies readonly Signal[];

export const KINDS = [
  "skill",
  "instructions",
  "mcp",
  "subagent",
  "memory",
] as const satisfies readonly Kind[];

/**
 * The lengths a turn cell's `longer` counts turns past, in seconds: 0, 30 s, 1, 2, 5, 10, 20, 30
 * and 60 minutes, and 2 hours.
 */
export const TURN_LENGTH_SECONDS = [0, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200] as const;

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

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const CALENDAR_DAY_CACHE_LIMIT = 4096;
const validCalendarDays = new Set<string>();

const digitAt = (value: string, index: number): number => {
  const code = value.charCodeAt(index) - 48;
  return code >= 0 && code <= 9 ? code : -1;
};

export const isCalendarDay = (day: string): boolean => {
  if (validCalendarDays.has(day)) return true;
  if (day.length !== 10 || day.charCodeAt(4) !== 45 || day.charCodeAt(7) !== 45) return false;
  const y0 = digitAt(day, 0);
  const y1 = digitAt(day, 1);
  const y2 = digitAt(day, 2);
  const y3 = digitAt(day, 3);
  const m0 = digitAt(day, 5);
  const m1 = digitAt(day, 6);
  const d0 = digitAt(day, 8);
  const d1 = digitAt(day, 9);
  if ((y0 | y1 | y2 | y3 | m0 | m1 | d0 | d1) < 0) return false;
  const month = m0 * 10 + m1;
  const dayOfMonth = d0 * 10 + d1;
  if (month < 1 || month > 12 || dayOfMonth < 1) return false;
  let maxDay: number = DAYS_IN_MONTH[month]!;
  if (month === 2) {
    const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
    if (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) maxDay = 29;
  }
  if (dayOfMonth > maxDay) return false;
  if (validCalendarDays.size < CALENDAR_DAY_CACHE_LIMIT) validCalendarDays.add(day);
  return true;
};

// The writer replaces the machine's actual home with ~. At the schema boundary, paths may still
// name locations outside home, but names, ids and project keys do not accept raw drive paths.
const SEP = String.raw`(?:/(?:\.{1,2}(?=/))?)+`;
const POSIX_HOME = String.raw`${SEP}(?:home|Users|var${SEP}home)${SEP}|${SEP}root(?:/|$)`;
const DRIVE = String.raw`[A-Za-z]:[\\/]`;
const HOME = `(?:${POSIX_HOME}|${DRIVE})`;
export const NOT_HOME = new RegExp(`^(?!${HOME})`);
const WIN_SEP = String.raw`(?:[\\/](?:\.{1,2}(?=[\\/]))?)+`;
const foldCase = (word: string) =>
  word.replace(/[a-z]/gu, (letter) => `[${letter}${letter.toUpperCase()}]`);
const WIN_HOME = `[A-Za-z]:${WIN_SEP}(?:${foldCase("users")}|${foldCase("documents and settings")})${WIN_SEP}`;
export const NOT_HOME_PATH = new RegExp(`^(?!(?:${POSIX_HOME}|${WIN_HOME}))`);
export const RULE_SLUG = "[a-z][a-z0-9-]*";

// An entrypoint or harness a config may name, in the shapes the adapters accept, so a typo or a
// private path in a filter never reaches a Report's `config`: words without markup, quotes,
// slashes or invisible characters, joined by single spaces. JSON Schema takes no regex flags, so
// the invisible characters are spelled out.
const CHAR = String.raw`[^\s<>"'\x60/\\\x00-\x1f\x7f-\x9f\xad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]`;
const WORD = `${CHAR}+(?: ${CHAR}+)*`;
export const ENTRYPOINT = new RegExp(String.raw`^(?=.{1,128}$)${WORD}$`);

export const ITEM_ID = new RegExp(String.raw`^(${KINDS.join("|")}):(?!\s*${HOME}).+$`);
export const SETTINGS_PATH = new RegExp(
  String.raw`^~/(?:(?!\.{1,2}/)[^/\\\x00-\x1f\x7f]+/)*settings\.json$`,
);
export const SKILL_ID = new RegExp(String.raw`^skill:(?!\s*${HOME}).+$`);
export const FINDING_ID = new RegExp(
  String.raw`^${RULE_SLUG}:(?!(?:(?:${KINDS.join("|")}):)?${HOME})[\s\S]+`,
);

// A store's name, such as `opencode.db` or `paseo-agents`: never a path.
export const STORE = /^[a-z0-9][a-z0-9._-]*$/;
// A knob, such as `settings.promptCacheTtl` or `env.FORCE_PROMPT_CACHING_5M`: never its value.
export const KNOB = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/;
// owner/repo as GitHub spells it, a `~` path, an absolute path that is not a home, or unknown.
export const REPO_KEY = String.raw`[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+`;
export const PROJECT = new RegExp(
  String.raw`^(?!${HOME})(?:${REPO_KEY}|~(?:/[^\0\n\r]*)?|/[^\0\n\r]*|unknown)$`,
);
const REPOSITORY = new RegExp(`^${REPO_KEY}$`, "u");
export const isRepositoryKey = (key: string): boolean => REPOSITORY.test(key);
export const isProjectKey = (key: string): boolean => PROJECT.test(key);

/** A tool as a usage cell keeps it: a built-in tool's name, `mcp:<server>`, or `other`. */
export const TOOL = /^[A-Za-z0-9_.:-]{1,64}$/;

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

/** A piece of context's id, `${kind}:${name}`. */
export const refId = (ref: Ref): Id => `${ref.kind}:${ref.name}`;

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
