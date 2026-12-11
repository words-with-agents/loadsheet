// Stays whole: a table of declarations, one schema per type, that reads and is checked as a unit.
// Valibot schemas for the types in types.ts. Each description repeats a doc comment there, and the
// assertions at the bottom fail to compile when a schema and its type disagree.
// Scan and Report use loose objects so a reader keeps keys a newer writer added; Config uses strict
// objects so a typo is an error.
import * as v from "valibot";
import type {
  Backfill,
  Cell,
  Config,
  Coverage,
  Item,
  Line,
  Report,
  ResolvedConfig,
  RuleId,
  Scan,
  SessionCell,
  Settings,
  Signal,
  Usage,
  UsageHourCell,
  UsageLimitCell,
  UsagePullCell,
  UsageSessionCell,
  UsageTokenCell,
  UsageSkillCell,
  UsageActivityCell,
  UsageAgent,
  UsageAgentNode,
  UsagePullSpendCell,
  UsageSubagentCell,
  UsageWakeCell,
  UsageThreadCell,
  UsageTitle,
  UsageToolCell,
  UsageTurnCell,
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

const KINDS = ["skill", "instructions", "mcp", "subagent", "memory"] as const;

const describe = <S extends v.GenericSchema>(schema: S, text: string) =>
  v.pipe(schema, v.description(text));

const count = (text: string) => v.pipe(v.number(), v.integer(), v.minValue(0), v.description(text));
const nonEmpty = (text: string) => v.pipe(v.string(), v.minLength(1), v.description(text));
const strings = (text: string) => describe(v.array(v.string()), text);

const isCalendarDay = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day;
};

const DaySchema = v.pipe(
  v.string(),
  v.isoDate("must be a day written YYYY-MM-DD"),
  v.check(isCalendarDay, "must be a real calendar day"),
  v.description("A UTC calendar day, written YYYY-MM-DD."),
);
const day = (text: string) => describe(DaySchema, text);

const timestamp = (text: string) =>
  v.pipe(
    v.string(),
    v.isoTimestamp("must be an ISO 8601 timestamp"),
    v.check((value) => isCalendarDay(value.slice(0, 10)), "must be a real calendar day"),
    v.description(text),
  );

const windowOf = (text: string) =>
  v.pipe(
    v.strictTuple([DaySchema, DaySchema]),
    v.check(([first, last]) => first <= last, "the first day must not be after the last"),
    v.description(text),
  );

// The writer replaces the machine's actual home with ~. At the schema boundary, paths may still
// name locations outside home, but names, ids and project keys do not accept raw drive paths.
const SEP = String.raw`(?:/(?:\.{1,2}(?=/))?)+`;
const POSIX_HOME = String.raw`${SEP}(?:home|Users|var${SEP}home)${SEP}|${SEP}root(?:/|$)`;
const DRIVE = String.raw`[A-Za-z]:[\\/]`;
const HOME = `(?:${POSIX_HOME}|${DRIVE})`;
const NOT_HOME = new RegExp(`^(?!${HOME})`);
const WIN_SEP = String.raw`(?:[\\/](?:\.{1,2}(?=[\\/]))?)+`;
const foldCase = (word: string) =>
  word.replace(/[a-z]/gu, (letter) => `[${letter}${letter.toUpperCase()}]`);
const WIN_HOME = `[A-Za-z]:${WIN_SEP}(?:${foldCase("users")}|${foldCase("documents and settings")})${WIN_SEP}`;
const NOT_HOME_PATH = new RegExp(`^(?!(?:${POSIX_HOME}|${WIN_HOME}))`);
const RULE_SLUG = "[a-z][a-z0-9-]*";
const relativePath = (text: string, guard: RegExp = NOT_HOME) =>
  v.pipe(
    v.string(),
    v.minLength(1),
    v.regex(guard, "must be relative to the home directory (~/...), not an absolute home path"),
    v.description(text),
  );
const inventoryPath = (text: string) => relativePath(text, NOT_HOME_PATH);
const ruleId = (text: string) =>
  v.pipe(
    v.string(),
    v.regex(
      new RegExp(`^${RULE_SLUG}$`),
      "must be a rule id: lowercase letters, digits and hyphens",
    ),
    v.description(text),
  );
const name = (text: string) =>
  v.pipe(
    v.string(),
    v.minLength(1),
    v.regex(NOT_HOME, "must not be an absolute home path"),
    v.description(text),
  );

const version = (text: string) =>
  v.pipe(
    v.literal(1, (issue) =>
      typeof issue.input === "number" && issue.input > 1
        ? `was written by a newer loadsheet (schema ${issue.input}); update loadsheet to read it`
        : `must be 1, got ${issue.received}`,
    ),
    v.description(text),
  );

const SignalSchema = describe(
  v.picklist(SIGNALS),
  "A kind of evidence a harness's transcripts can provide.",
);
const GradeSchema = describe(
  v.picklist(["exact", "inferred", "none"]),
  "How well a harness provides a signal: read directly, inferred from indirect evidence, or not at all.",
);
const KindSchema = describe(
  v.picklist(KINDS),
  "What a piece of context is: a skill, an instruction file, an MCP server or a subagent.",
);
const ScopeSchema = describe(
  v.picklist(["user", "project", "plugin"]),
  "Where it is installed: the user's home, a project, or a plugin.",
);
const ManagedBySchema = describe(
  v.picklist(["fleetrc", "skills", "plugin", "hand"]),
  "What installed it and should change it: fleetrc, the skills CLI, a plugin, or the user by hand.",
);
const LevelSchema = describe(
  v.picklist(["cut", "fix", "info"]),
  "How strongly a finding asks for action: cut it, fix it, or know it.",
);

const IdSchema = v.pipe(
  v.string(),
  v.regex(
    new RegExp(String.raw`^(${KINDS.join("|")}):(?!\s*${HOME}).+$`),
    "must be kind:name, where kind is skill, instructions, mcp or subagent and name is not an absolute home path",
  ),
  v.description("A piece of context's id, `${kind}:${name}`."),
);
const id = (text: string) => describe(IdSchema, text);

// An entrypoint or harness a config may name, in the shapes the adapters accept, so a typo or a
// private path in a filter never reaches a Report's `config`: words without markup, quotes,
// slashes or invisible characters, joined by single spaces. An ignored id is any Item id. JSON
// Schema takes no regex flags, so the invisible characters are spelled out: the controls and the
// format characters a name could hide behind.
const CHAR = String.raw`[^\s<>"'\x60/\\\x00-\x1f\x7f-\x9f\xad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]`;
const WORD = `${CHAR}+(?: ${CHAR}+)*`;
const ENTRYPOINT = new RegExp(String.raw`^(?=.{1,128}$)${WORD}$`);
const entrypoints = (text: string) =>
  describe(
    v.array(
      v.pipe(
        v.string(),
        v.regex(ENTRYPOINT, "must be an entrypoint name: no slashes, quotes or markup"),
      ),
    ),
    text,
  );
const harnessIds = (text: string) =>
  describe(
    v.array(
      v.pipe(
        v.string(),
        v.regex(/^[a-z][a-z0-9-]*$/, "must be a harness id: lowercase letters, digits and hyphens"),
      ),
    ),
    text,
  );
const RefSchema = v.pipe(
  v.looseObject({
    kind: describe(KindSchema, "What the piece of context is."),
    name: name("Its name, unique within its kind."),
  }),
  v.description("Names one piece of context."),
);

const TokensSchema = v.pipe(
  v.looseObject({
    value: count("The number of tokens."),
    basis: describe(
      v.picklist(["measured", "estimated"]),
      "measured: from usage a harness reported; estimated: from a character count.",
    ),
  }),
  v.description(
    "A token count and whether it was measured from a harness's usage or estimated from characters.",
  ),
);

const CharsSchema = v.pipe(
  v.looseObject({
    listed: count(
      "Characters it puts in the context of every session that lists or loads it: a skill's or subagent's name and description, an instruction file's whole text, an MCP server's instructions.",
    ),
    body: count(
      "Characters loaded only when it is invoked: the rest of a skill's or subagent's file; 0 for instruction files and MCP servers.",
    ),
  }),
  v.description(
    "A size in characters, split into what every session pays and what only a session that invokes it pays.",
  ),
);

const MemoryStatsSchema = v.pipe(
  v.looseObject({
    folderDigest: v.optional(
      v.pipe(
        v.string(
          "Digest of the exact on-disk project folder name for resolving local fixes; absent for inventory-only folders.",
        ),
        v.regex(/^[a-f0-9]{64}$/),
      ),
    ),
    lines: v.nullable(count("Lines in the index; null when it exceeds the inventory read cap.")),
    bytes: count("The index's size in bytes."),
    files: count("Files in the memory folder, the index among them and `archive/` left out."),
    modified: v.optional(
      day(
        "The UTC day the index or a file beside it last changed; absent when the files carry no times.",
      ),
    ),
    stale: count(
      "Of those files, non-durable notes whose body names a pull request, a branch or a date, unchanged for over 30 days.",
    ),
  }),
  v.description(
    "An auto memory folder as counts, read on the machine: never a memory's text or file name.",
  ),
);

const DatedPromptSchema = v.pipe(
  v.looseObject({
    pressure: count(
      'Pressure language: MUST, NEVER, ALWAYS, CRITICAL or IMPORTANT in caps, `!!`, and boosters such as "be extra careful".',
    ),
    scaffolds: count(
      'Reasoning scaffolds: "think step by step", "show your reasoning", `<scratchpad>` tags, word caps.',
    ),
    fossils: count(
      "Fossils: retired model names, update suppressors, anti-formatting rules, delegation mandates, verification rituals, stated limits.",
    ),
  }),
  v.description(
    "Prompt patterns written for older models in a skill's or instruction file's text, outside code, as counts per group of the Claude Code prompt audit: never the text that matched.",
  ),
);

const ItemSchema = v.pipe(
  v.looseObject({
    id: id("Its id, `${kind}:${name}`."),
    ref: describe(RefSchema, "Its kind and name."),
    harnesses: strings("Ids of the harnesses that load it from this path."),
    scope: describe(ScopeSchema, "Where it is installed."),
    pack: v.optional(name("Where it came from: a plugin name, `owner/repo`, or a fleetrc source.")),
    managedBy: describe(ManagedBySchema, "What installed it."),
    path: inventoryPath(
      "Its file or folder, relative to the home directory (`~/...`) or to the project.",
    ),
    reaches: v.optional(
      v.pipe(
        v.array(
          inventoryPath(
            "Its file or folder, relative to the home directory (`~/...`) or to the project.",
          ),
        ),
        v.description(
          "The paths of the other Items of this machine that removing this one would take or break, worked out on the machine's disk; absent when that is not known.",
        ),
      ),
    ),
    digest: v.pipe(
      v.string(),
      v.regex(/^[0-9a-f]{64}$/, "must be a lowercase hex sha256"),
      v.description(
        "The sha256 of its file content (or metadata for an oversized memory index), as lowercase hex.",
      ),
    ),
    chars: describe(
      CharsSchema,
      "Its size in characters: listed is paid by every session that lists or loads it, body only by a session that invokes it.",
    ),
    modelInvocable: describe(v.boolean(), "Whether the model may invoke it on its own."),
    description: v.optional(
      describe(
        v.string(),
        "A skill's or subagent's description, the text the harness lists for it; absent for other kinds.",
      ),
    ),
    frontmatter: v.optional(
      describe(
        v.picklist(["lenient", "invalid"]),
        "A skill's or subagent's frontmatter that is not valid YAML: lenient when quoting its values that hold `: ` makes it parse, invalid when nothing does; absent when it is valid or missing.",
      ),
    ),
    memory: v.optional(
      describe(
        MemoryStatsSchema,
        "A memory index's size and its folder's, as counts; absent for other kinds.",
      ),
    ),
    dated: v.optional(
      describe(
        DatedPromptSchema,
        "A skill's or instruction file's prompt patterns written for older models, as counts; absent when none matched and for other kinds.",
      ),
    ),
    missingReferences: v.optional(
      count(
        "How many relative paths a skill's or instruction file's text names that are not there, outside code blocks; absent when none and for other kinds.",
      ),
    ),
  }),
  v.check(
    (item) => item.id === `${item.ref.kind}:${item.ref.name}`,
    "id must be ref.kind:ref.name",
  ),
  v.description(
    "One installed piece of context found on disk (or in a pack). The same id at two paths is two Items.",
  ),
);

const CellSchema = v.pipe(
  v.looseObject({
    day: day("The day the sessions started."),
    harness: nonEmpty("The harness id."),
    via: nonEmpty(
      "The entrypoint or originator that started the sessions, such as cli or an app's name.",
    ),
    item: id("The item's id."),
    sessions: count("Sessions that listed it (skill, mcp, subagent) or loaded it (instructions)."),
    bare: count("Of those sessions, how many listed it without its description."),
    chars: count("Characters it occupied, summed over those sessions."),
    byModel: count("Times the model invoked it."),
    byUser: count("Times the user invoked it."),
  }),
  v.check((cell) => cell.bare <= cell.sessions, "bare must not exceed sessions"),
  v.description(
    "Additive usage counters for one item, in one harness, on one day, through one entrypoint.",
  ),
);

const SessionCellSchema = v.pipe(
  v.looseObject({
    day: day("The day the sessions started."),
    harness: nonEmpty("The harness id."),
    via: nonEmpty("The entrypoint or originator that started the sessions."),
    sessions: count("Sessions started."),
    fixedTokens: count("First-request input tokens, summed over the sessions that reported them."),
    measured: count("Sessions that reported their first-request input tokens."),
  }),
  v.check((cell) => cell.measured <= cell.sessions, "measured must not exceed sessions"),
  v.description(
    "Additive session totals for one harness, day and entrypoint: the denominator for every share.",
  ),
);

// A store's name, such as `opencode.db` or `t3-code`: never a path.
const STORE = /^[a-z0-9][a-z0-9._-]*$/;
// A knob, such as `settings.promptCacheTtl` or `env.FORCE_PROMPT_CACHING_5M`: never its value.
const KNOB = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/;
// owner/repo as GitHub spells it, a `~` path, an absolute path that is not a home, or unknown.
const REPO_KEY = String.raw`[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+`;
const PROJECT = new RegExp(
  String.raw`^(?!${HOME})(?:${REPO_KEY}|~(?:/[^\0\n\r]*)?|/[^\0\n\r]*|unknown)$`,
);
const REPOSITORY = new RegExp(`^${REPO_KEY}$`, "u");
export const isRepositoryKey = (key: string): boolean => REPOSITORY.test(key);
export const isProjectKey = (key: string): boolean => PROJECT.test(key);
const TtlSchema = v.picklist(["5m", "1h"]);

const SettingsSchema = v.pipe(
  v.looseObject({
    settingsPath: v.optional(
      v.pipe(
        v.string(),
        v.regex(
          new RegExp(String.raw`^~/(?:(?!\.{1,2}/)[^/\\\x00-\x1f\x7f]+/)*settings\.json$`),
          "must be a home-relative settings file",
        ),
        v.description("The active settings.json, only when it can be named relative to home."),
      ),
    ),
    cacheTtl: v.optional(
      describe(
        TtlSchema,
        "How long the main conversation's prompt cache lives, as the settings set it.",
      ),
    ),
    cacheTtlFrom: v.optional(
      v.pipe(
        v.string(),
        v.regex(KNOB, "must name a setting or variable, such as settings.promptCacheTtl"),
        v.description(
          "Which knob set cacheTtl, such as `settings.promptCacheTtl`, `env.FORCE_PROMPT_CACHING_5M` or `default`.",
        ),
      ),
    ),
    subagentCacheTtl: v.optional(
      describe(TtlSchema, "How long a subagent's prompt cache lives, as the settings set it."),
    ),
    caching: v.optional(
      describe(v.picklist(["on", "off"]), "Whether prompt caching is on or turned off."),
    ),
    cachingFrom: v.optional(
      v.pipe(
        v.string(),
        v.regex(KNOB, "must name a setting or variable, such as env.DISABLE_PROMPT_CACHING"),
        v.description(
          "Which variable turned caching off, such as `settings.env.DISABLE_PROMPT_CACHING`; absent when it is on.",
        ),
      ),
    ),
    retentionDays: v.optional(count("Days the harness keeps a transcript before it deletes it.")),
    docMaxBytes: v.optional(count("The most bytes of an instruction file the harness reads.")),
    autoCompact: v.optional(
      describe(
        v.boolean(),
        "Whether the harness compacts a conversation on its own when its context fills.",
      ),
    ),
    autoCompactWindow: v.optional(
      count("The context size in tokens at which the harness compacts on its own."),
    ),
    skillOverrides: v.optional(
      describe(
        v.array(v.pipe(v.string(), v.minLength(1))),
        "The skill names Claude Code's `skillOverrides` sets, sorted; absent when it sets none.",
      ),
    ),
  }),
  v.description(
    "What a harness's settings and environment set, as derived values: never a setting's text or an environment variable's value.",
  ),
);

const StoreNameSchema = v.pipe(
  v.string(),
  v.regex(STORE, "must be a store name: lowercase letters, digits, dots and hyphens"),
);

const BackfillSchema = v.pipe(
  v.looseObject({
    store: describe(StoreNameSchema, "The store, by name, such as `statev2.sqlite`."),
    firstDay: day("The first day it added usage on."),
    lastDay: day("The last day it added usage on."),
    sessions: count("Conversations it added, subagents' included."),
  }),
  v.check((each) => each.firstDay <= each.lastDay, "the first day must not be after the last"),
  v.description(
    "What one session store added to a harness's usage, for sessions whose own files are gone.",
  ),
);

const CoverageSchema = v.pipe(
  v.looseObject({
    machine: nonEmpty("The machine's name."),
    harness: nonEmpty("The harness id."),
    installed: describe(v.boolean(), "Whether the harness's home exists on that machine."),
    sessions: count("Sessions found in the window."),
    versions: strings("Harness versions seen in those sessions."),
    firstDay: v.optional(day("The first day with a session.")),
    lastDay: v.optional(day("The last day with a session.")),
    signals: v.pipe(
      v.looseObject({
        listing: GradeSchema,
        modelUse: GradeSchema,
        userUse: GradeSchema,
        instructions: GradeSchema,
        mcp: GradeSchema,
        tokens: GradeSchema,
        usage: GradeSchema,
        cacheTtl: GradeSchema,
        turns: GradeSchema,
        hours: GradeSchema,
        tools: GradeSchema,
        limits: GradeSchema,
      }),
      v.description("How well each signal is provided."),
    ),
    contextWindow: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.description(
          "The model's context window in tokens, as the harness reports it in its latest session or, failing that, its settings; absent when unknown.",
        ),
      ),
    ),
    settings: v.optional(
      describe(
        SettingsSchema,
        "What the harness's settings and environment set, as derived values, never their text; absent when the harness reads none.",
      ),
    ),
    unread: v.optional(
      describe(
        v.array(StoreNameSchema),
        "The session stores of this harness that could not be read, by name, such as `opencode.db`; absent when every store was read.",
      ),
    ),
    backfill: v.optional(
      describe(
        v.array(BackfillSchema),
        "The session stores that filled in this harness's sessions whose own files are gone, each with the days and sessions it added; absent when none did.",
      ),
    ),
  }),
  v.description("What one harness on one machine could tell."),
);

const THREADS = ["main", "subagent"] as const;
const ThreadSchema = describe(
  v.picklist(THREADS),
  "Which conversation of a session a usage counter is about: the main one, or a subagent's.",
);

const PROJECT_TEXT =
  "The project the sessions ran in: `owner/repo`, a folder under the home directory (`~/...`), an absolute path outside it, or `unknown`.";
const project = () =>
  v.pipe(
    v.string(),
    v.regex(
      PROJECT,
      "must be owner/repo, ~/..., unknown, or an absolute path that is not an absolute home path",
    ),
    v.description(PROJECT_TEXT),
  );

const UsageSessionCellSchema = v.pipe(
  v.looseObject({
    day: day("The day the sessions started."),
    harness: nonEmpty("The harness id."),
    via: nonEmpty("The entrypoint or originator that started the sessions."),
    project: project(),
    thread: describe(
      ThreadSchema,
      "Whether these are main conversations or subagents' conversations.",
    ),
    sessions: count("Sessions started; a subagent's conversation counts as one."),
    compacted: count("Of those sessions, how many compacted their context at least once."),
    compactions: count("Compactions in those sessions, automatic and manual."),
    manualCompactions: count("Of those compactions, how many the user asked for."),
    spoke: v.optional(
      count(
        "Of those sessions, how many had at least one prompt the user wrote themselves, not one an agent wrote in their place, such as a brief to a delegated agent. Absent means 0.",
      ),
    ),
    yelled: v.optional(
      count(
        "Of those sessions, how many had at least one prompt where the user yelled, as `yelled` on turn cells counts it. Absent means 0.",
      ),
    ),
  }),
  v.check((cell) => cell.compacted <= cell.compactions, "compacted must not exceed compactions"),
  v.check((cell) => (cell.spoke ?? 0) <= cell.sessions, "spoke must not exceed sessions"),
  v.check((cell) => (cell.yelled ?? 0) <= (cell.spoke ?? 0), "yelled must not exceed spoke"),
  v.check(
    (cell) => cell.manualCompactions <= cell.compactions,
    "manualCompactions must not exceed compactions",
  ),
  v.description("Additive session counters for one project, harness, day, entrypoint and thread."),
);

const UsageTokenCellSchema = v.pipe(
  v.looseObject({
    day: day("The day the requests were made."),
    harness: nonEmpty("The harness id."),
    via: nonEmpty("The entrypoint or originator that started the sessions."),
    project: project(),
    thread: describe(
      ThreadSchema,
      "Whether the requests came from main conversations or subagents' conversations.",
    ),
    model: name("The model the requests went to, as the harness names it."),
    requests: count("Model requests counted."),
    input: count(
      "Input tokens sent without the prompt cache: neither read from it nor written to it.",
    ),
    output: count("Output tokens, reasoning included."),
    reasoning: count("Of the output tokens, how many were reasoning."),
    cacheRead: count("Input tokens read from the prompt cache."),
    cacheWrite: count("Input tokens written to the prompt cache."),
    cacheWrite5m: count("Of the cache writes, the tokens written to a cache that lives 5 minutes."),
    cacheWrite1h: count(
      "Of the cache writes, the tokens written to a cache that lives 1 hour; with cacheWrite5m at most cacheWrite, and the rest of unknown lifetime.",
    ),
    cacheRewrite: count(
      "Five-minute cache writes 5 to 60 minutes after a request to the same model in the conversation: possible reuse with a longer cache, not guaranteed hits.",
    ),
    unsplit: v.optional(
      count(
        "Tokens whose split into input, output and cache is unknown, counted in no other counter. Absent means 0.",
      ),
    ),
    activeSeconds: v.optional(
      count(
        "Seconds of work before these requests: each request adds the time since its conversation's previous request when that is at most 300 seconds. Absent means 0.",
      ),
    ),
  }),
  v.check((cell) => cell.reasoning <= cell.output, "reasoning must not exceed output"),
  v.check(
    (cell) => cell.cacheWrite5m + cell.cacheWrite1h <= cell.cacheWrite,
    "cacheWrite5m and cacheWrite1h must not exceed cacheWrite",
  ),
  v.check(
    (cell) => cell.cacheRewrite <= cell.cacheWrite,
    "cacheRewrite must not exceed cacheWrite",
  ),
  v.description(
    "Additive token counters for one project, harness, day, entrypoint, thread and model.",
  ),
);

/**
 * The lengths a turn cell's `longer` counts turns past, in seconds: 0, 30 s, 1, 2, 5, 10, 20, 30
 * and 60 minutes, and 2 hours.
 */
export const TURN_LENGTH_SECONDS = [0, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200] as const;

/**
 * The swear lexicon's entries, as Wrapped shows them: a turn cell's `swears` counts, for entry i,
 * the prompts that matched `SWEAR_WORDS[i]`. Each entry stands for its variants ("fucking" counts
 * under "fuck"); kit's `promptSwears` holds the patterns. Counts are keyed by this list alone, never
 * by the words as typed.
 */
export const SWEAR_WORDS = [
  "fuck",
  "wtf",
  "wth",
  "stfu",
  "ffs",
  "omfg",
  "fml",
  "shit",
  "bullshit",
  "crap",
  "damn",
  "dammit",
  "goddamn",
  "stupid",
  "idiot",
  "moron",
  "dumbass",
  "asshole",
  "bitch",
  "pissed",
  "jesus christ",
  "you're useless",
  "you're dumb",
  "you're incompetent",
  "you're worthless",
  "pathetic",
  "this is garbage",
  "mierda",
  "joder",
  "jódete",
  "jodido",
  "coño",
  "puta",
  "hostia",
  "cabrón",
  "gilipollas",
  "imbécil",
  "estúpido",
  "pendejo",
  "carajo",
  "cojones",
  "capullo",
  "pelotudo",
  "me cago",
  "eres un inútil",
] as const;

/**
 * The polite words' entries, as Wrapped shows them: a turn cell's `polite` counts, for entry i, the
 * prompts that matched `POLITE_WORDS[i]`. Each entry stands for its spellings ("thx" counts under
 * "thanks", "porfa" under "por favor"); kit's `promptPolite` holds the patterns. Counts are keyed by
 * this list alone, never by the words as typed.
 */
export const POLITE_WORDS = ["thanks", "thank you", "please", "gracias", "por favor"] as const;

/** A turn cell's word counts, by the cell's key: the list whose entries its array counts. */
export const TONE_WORDS = { swears: SWEAR_WORDS, polite: POLITE_WORDS } as const;
export const TONE_KEYS = [
  "swears",
  "polite",
] as const satisfies readonly (keyof typeof TONE_WORDS)[];

const UsageTurnCellSchema = v.pipe(
  v.looseObject({
    day: day("The day the turns started."),
    harness: nonEmpty("The harness id."),
    via: nonEmpty("The entrypoint or originator that started the sessions."),
    project: project(),
    thread: describe(
      ThreadSchema,
      "Whether the turns were in main conversations or subagents' conversations.",
    ),
    turns: count("Turns started."),
    interrupted: count("Of those turns, how many the user interrupted."),
    timed: count("Of those turns, how many have a measured duration."),
    durationMs: count("The summed duration of the timed turns, in milliseconds."),
    toolCalls: count("Tool calls the model made in those turns."),
    withSubagents: count("Of those turns, how many started at least one subagent."),
    longer: v.optional(
      v.pipe(
        v.array(v.pipe(v.number(), v.integer(), v.minValue(0))),
        v.length(TURN_LENGTH_SECONDS.length, `must have ${TURN_LENGTH_SECONDS.length} entries`),
        v.check(
          (counts) => counts.every((n, index) => index === 0 || n <= counts[index - 1]!),
          "must never rise",
        ),
        v.description(
          "Timed turns by length: entry i counts the turns that ran at least `TURN_LENGTH_SECONDS[i]` seconds (0, 30 s, 1, 2, 5, 10, 20, 30 and 60 minutes, 2 hours), so the first is every timed turn whose length was followed and the entries never rise. Absent when no turn's length was followed.",
        ),
      ),
    ),
    spoke: v.optional(
      count(
        "Of those turns, how many began with a prompt the user wrote themselves, not one an agent wrote in their place. Only these prompts have a tone. Absent means 0.",
      ),
    ),
    yelled: v.optional(
      count(
        'Of those turns, how many began with a prompt where the user yelled: in capitals, with a swear word or insult, or with a word that says they are fed up, such as "wtf" or "bro". Absent means 0.',
      ),
    ),
    shouted: v.optional(
      count("Of the yelled prompts, how many were written mostly in capitals. Absent means 0."),
    ),
    swore: v.optional(
      count("Of the yelled prompts, how many had a swear word or an insult. Absent means 0."),
    ),
    swears: v.optional(
      v.pipe(
        v.array(v.pipe(v.number(), v.integer(), v.minValue(0))),
        v.length(SWEAR_WORDS.length, `must have ${SWEAR_WORDS.length} entries`),
        v.description(
          "Of the prompts that swore, entry i counts those that matched the swear-lexicon entry `SWEAR_WORDS[i]`, once per prompt however often it appears. A prompt that matched two entries counts in both. Absent when no prompt matched one.",
        ),
      ),
    ),
    thanked: v.optional(
      count(
        "Of those turns, how many began with a prompt that said please or thanks. Absent means 0.",
      ),
    ),
    polite: v.optional(
      v.pipe(
        v.array(v.pipe(v.number(), v.integer(), v.minValue(0))),
        v.length(POLITE_WORDS.length, `must have ${POLITE_WORDS.length} entries`),
        v.description(
          "Of the prompts that said please or thanks, entry i counts those that matched the polite-word entry `POLITE_WORDS[i]`, once per prompt however often it appears. A prompt that matched two entries counts in both. Absent when no prompt matched one.",
        ),
      ),
    ),
  }),
  v.check((cell) => (cell.longer?.[0] ?? 0) <= cell.timed, "longer[0] must not exceed timed"),
  v.check((cell) => (cell.spoke ?? 0) <= cell.turns, "spoke must not exceed turns"),
  v.check((cell) => (cell.yelled ?? 0) <= (cell.spoke ?? 0), "yelled must not exceed spoke"),
  v.check(
    (cell) => Math.max(cell.shouted ?? 0, cell.swore ?? 0) <= (cell.yelled ?? 0),
    "shouted and swore must not exceed yelled",
  ),
  v.check(
    (cell) => (cell.swears ?? []).every((n) => n <= (cell.swore ?? 0)),
    "each swears entry must not exceed swore",
  ),
  v.check((cell) => (cell.thanked ?? 0) <= cell.turns, "thanked must not exceed turns"),
  v.check(
    (cell) => (cell.polite ?? []).every((n) => n <= (cell.thanked ?? 0)),
    "each polite entry must not exceed thanked",
  ),
  v.description(
    "Additive turn counters for one project, harness, day, entrypoint and thread. A turn is one prompt and the work the agent did for it.",
  ),
);

const UsageHourCellSchema = v.pipe(
  v.looseObject({
    day: day("The UTC day."),
    hour: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(23),
      v.description("The UTC hour of the day, 0 to 23."),
    ),
    harness: nonEmpty("The harness id."),
    thread: describe(
      ThreadSchema,
      "Whether the activity was in main conversations or subagents' conversations.",
    ),
    requests: count("Model requests made in that hour."),
    turns: count("Turns started in that hour."),
    activeSeconds: v.optional(
      count(
        "Seconds of work in that hour, as token cells count `activeSeconds`; divided by 3,600, how many conversations ran at once on average. Absent means 0.",
      ),
    ),
  }),
  v.description("Additive activity counters for one harness, day, hour and thread."),
);

/** A tool as a usage cell keeps it: a built-in tool's name, `mcp:<server>`, or `other`. */
const TOOL = /^[A-Za-z0-9_.:-]{1,64}$/;

const UsageToolCellSchema = v.pipe(
  v.looseObject({
    day: day("The day of the calls."),
    harness: nonEmpty("The harness id."),
    thread: describe(
      ThreadSchema,
      "Whether the calls were made in main conversations or subagents' conversations.",
    ),
    tool: v.pipe(
      v.string(),
      v.regex(TOOL, "must be 1 to 64 letters, digits, `_`, `.`, `:` or `-`"),
      v.description(
        "The tool: a built-in tool's name, `mcp:<server>` for any tool of an MCP server, or `other` for a name loadsheet does not keep.",
      ),
    ),
    calls: count("Calls made."),
    unattributedMcp: v.optional(count("Calls to MCP tools whose server could not be verified.")),
  }),
  v.description("Additive tool-call counters for one harness, day, thread and tool."),
);

const UsageSkillCellSchema = v.pipe(
  v.looseObject({
    day: day("The day of the invocations."),
    harness: nonEmpty("The harness id."),
    via: nonEmpty("The entrypoint or originator that started the sessions."),
    project: project(),
    thread: describe(
      ThreadSchema,
      "Whether the invocations were in main conversations or subagents' conversations.",
    ),
    item: v.pipe(
      v.string(),
      v.regex(
        new RegExp(String.raw`^skill:(?!\s*${HOME}).+$`),
        "must be skill:name, where name is not an absolute home path",
      ),
      v.description("The skill invoked, `skill:<name>`."),
    ),
    calls: count("Invocations, by the model or the user."),
  }),
  v.description(
    "Additive skill-invocation counters for one harness, day, via, project, thread and skill.",
  ),
);

const gauge = (text: string) => v.optional(v.pipe(v.number(), v.minValue(0), v.description(text)));
const epoch = (text: string) =>
  v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.description(text)));

const UsageLimitCellSchema = v.pipe(
  v.looseObject({
    day: day("The day of the readings."),
    harness: nonEmpty("The harness id."),
    windowMinutes: count(
      "The window's length in minutes, such as 300 or 10080; 0 when the harness does not say.",
    ),
    usedPercent: gauge(
      "The share of the window used at the latest reading, in percent; absent when there was none.",
    ),
    at: gauge(
      "When the latest reading was taken, in seconds since the epoch with millisecond precision; absent with usedPercent.",
    ),
    resetsAt: epoch(
      "When the window resets, as of the latest reading, in seconds since the epoch; absent when unknown.",
    ),
    peakUsedPercent: gauge(
      "The highest share used at any reading that day, in percent; absent with usedPercent.",
    ),
    reached: count("How many times the limit was reached."),
  }),
  v.description(
    "One harness's rate-limit window on one day: the latest reading of how much of it is used, and how often the limit was hit. A gauge, not a sum: merging two keeps the later reading and the higher peak, and sums `reached`.",
  ),
);

const UsageThreadCellSchema = v.pipe(
  v.looseObject({
    day: day("The day of the requests."),
    harness: nonEmpty("The harness id."),
    via: nonEmpty("The entrypoint, as a session cell's."),
    project: nonEmpty("The project, as a session cell's."),
    id: nonEmpty(
      "A hash of the harness's id for the thread, never the id itself: the same for its subagents.",
    ),
    requests: count("Model requests made."),
    tokens: count(
      "Input, output, cache read and cache write tokens, and those whose split is unknown.",
    ),
  }),
  v.description(
    "One thread's tokens on one day: a conversation with its subagents, as the harness keeps it apart.",
  ),
);

const UsageTitleSchema = v.pipe(
  v.looseObject({
    harness: nonEmpty("The harness id."),
    id: nonEmpty("The thread, as a thread cell's `id`."),
    title: nonEmpty("The title, on one line."),
  }),
  v.description(
    "A thread's title, as its harness or T3 Code names it. It stays on the machines that read it.",
  ),
);

const UsagePullCellSchema = v.pipe(
  v.looseObject({
    day: day(
      "The day the pull requests were opened: GitHub's creation day when it was asked, else the day an agent first linked each one.",
    ),
    harness: nonEmpty("The harness of the agent that first linked them."),
    via: nonEmpty("The app the agent ran in, such as `t3-code`."),
    project: v.pipe(
      v.string(),
      v.regex(new RegExp(`^${REPO_KEY}$`), "must be owner/repo"),
      v.description("The repository, `owner/repo`."),
    ),
    model: nonEmpty("The model of the agent that first linked them, as the harness names it."),
    pulls: count("Pull requests counted."),
    merged: count("Of those, how many were merged."),
    closed: count("Of those, how many were closed without merging."),
    open: count("Of those, how many are still open."),
    stale: count(
      "Of the open ones, how many were last seen open more than 7 days before the scan, with no answer from GitHub since: their state is likely out of date.",
    ),
    mergeSeconds: count("The summed time from opening to merging of the merged ones, in seconds."),
    mergedIn1h: count("Of the merged ones, how many merged within an hour of opening."),
    mergedIn1d: count(
      "Of the merged ones, how many merged within a day of opening; includes mergedIn1h.",
    ),
    checked: count(
      "Of the pull requests, how many GitHub answered for: the commit counters cover these only.",
    ),
    checkedMerged: count(
      "Of the merged ones, how many GitHub answered for: the share of them that is oneShot.",
    ),
    commits: count("Commits in the checked pull requests."),
    commitsAfterOpen: count(
      "Of those commits, how many were written after the pull request was opened, by their author date.",
    ),
    oneShot: count(
      "Of the checked pull requests that were merged, how many got no commit written after they were opened.",
    ),
  }),
  v.description(
    "Additive counters for the pull requests agents opened in one repository, harness, entrypoint, model and day, each counted once, under the agent that first linked it. States are as last known: GitHub's when it was asked, else the app's last copy.",
  ),
);

const UsageActivityCellSchema = v.pipe(
  v.looseObject({
    harness: nonEmpty("The harness id."),
    id: nonEmpty("The thread, as a thread cell's `id`."),
    via: nonEmpty("The entrypoint, as a session cell's."),
    agent: v.optional(
      nonEmpty(
        "A hash of the subagent's own id when a subagent made the requests; absent for the thread's main conversation.",
      ),
    ),
    project: nonEmpty("The project, as a session cell's."),
    model: nonEmpty("The model, as the harness names it."),
    runs: v.pipe(
      // At most the last second a JavaScript Date can hold, so every time is a valid one.
      v.array(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(8_640_000_000_000))),
      v.check((runs) => runs.length % 3 === 0, "must hold whole runs of three numbers"),
      v.description(
        "Runs of requests at most 300 seconds apart, oldest first, flattened: the first request's time, the last request's time, both in seconds since the epoch, and the requests made.",
      ),
    ),
  }),
  v.description(
    "One conversation's work in the last three days of a scan, as runs of model requests: what the Activity page draws.",
  ),
);

const agentIdentity = {
  harness: nonEmpty("The harness id."),
  id: nonEmpty("The thread, as a thread cell's `id`."),
  agent: nonEmpty("The subagent, as an activity cell's `agent`."),
};

const UsageAgentSchema = v.pipe(
  v.looseObject({ ...agentIdentity, type: nonEmpty("Its type, such as `Explore`.") }),
  v.description("A subagent whose type is known."),
);

const UsageAgentNodeSchema = v.pipe(
  v.looseObject({
    ...agentIdentity,
    parent: v.optional(
      nonEmpty(
        "The subagent that opened it, as that one's `agent`; absent when the thread itself opened it, or when the transcript does not say.",
      ),
    ),
  }),
  v.description("A node in a thread's known subagent ancestry."),
);

const UsageSubagentCellSchema = v.pipe(
  v.looseObject({
    day: day("The UTC day."),
    harness: nonEmpty("The harness id."),
    via: nonEmpty("The entrypoint, as a session cell's."),
    type: nonEmpty("The subagent's type, such as `Explore`, as the call that started it named it."),
    model: nonEmpty("The model, as the harness names it."),
    requests: count("Requests made."),
    context: count("Input and cache tokens, summed over the requests: the prompts' size."),
  }),
  v.description(
    "Subagent requests of one type and model, on the day of each run's first request, with their prompts' size: what the oversized-subagent rule judges.",
  ),
);

const UsageWakeCellSchema = v.pipe(
  v.looseObject({
    day: day("The UTC day the notification was written."),
    harness: nonEmpty("The harness id."),
    via: nonEmpty("The entrypoint, as a session cell's."),
    id: nonEmpty("The thread, as a thread cell's `id`."),
    kind: nonEmpty("What wrote it: pull, schedule, agent, relay, delegate, task or cancelled."),
    wakes: count("Turns it started."),
  }),
  v.description(
    "Turns a notification of one kind started in one thread on a day, rather than the user: what the pull-waiting rule judges.",
  ),
);

const UsagePullSpendCellSchema = v.pipe(
  v.looseObject({
    day: day("The UTC day the pull requests were opened."),
    harness: nonEmpty("The harness of the thread that linked them."),
    via: nonEmpty("The entrypoint, as a session cell's."),
    pulls: count("Pull requests counted."),
    joined: count("Of those, the ones whose thread was found with its runs and prompts."),
    tokens: count("Tokens those threads spent after the link, before the user's next prompt."),
  }),
  v.description(
    "The pull requests agents opened on a day and what their threads spent after linking them: the pull-waiting rule's evidence.",
  ),
);

const UsageSchema = v.pipe(
  v.looseObject({
    sessions: describe(v.array(UsageSessionCellSchema), "Session counters."),
    tokens: describe(v.array(UsageTokenCellSchema), "Token counters."),
    turns: v.optional(
      describe(
        v.array(UsageTurnCellSchema),
        "Turn counters; absent when no harness read reports turns.",
      ),
    ),
    hours: v.optional(
      describe(
        v.array(UsageHourCellSchema),
        "Activity by hour of the day; absent when no harness read reports it.",
      ),
    ),
    tools: v.optional(
      describe(
        v.array(UsageToolCellSchema),
        "Tool calls by tool; absent when no harness read reports them.",
      ),
    ),
    skills: v.optional(
      describe(
        v.array(UsageSkillCellSchema),
        "Skill invocations by project; absent when no harness read reports them.",
      ),
    ),
    limits: v.optional(
      describe(
        v.array(UsageLimitCellSchema),
        "Rate-limit readings; absent when no harness read reports them.",
      ),
    ),
    threads: v.optional(
      describe(
        v.array(UsageThreadCellSchema),
        "Tokens by thread; absent when no harness read keeps its threads apart.",
      ),
    ),
    titles: v.optional(
      describe(
        v.array(UsageTitleSchema),
        "The titles of the threads in `threads` that have one; absent when none has.",
      ),
    ),
    pulls: v.optional(
      describe(
        v.array(UsagePullCellSchema),
        "Pull requests agents opened; absent when no app read reports them.",
      ),
    ),
    activity: v.optional(
      describe(
        v.array(UsageActivityCellSchema),
        "Each conversation's runs of requests in the scan's last three days; absent when no harness read times its requests. A Scan keeps only those days, and a Report the runs of its Scans.",
      ),
    ),
    agents: v.optional(
      describe(
        v.array(UsageAgentSchema),
        "Known types of subagents in `activity` and of their openers.",
      ),
    ),
    agentTree: v.optional(
      describe(
        v.array(UsageAgentNodeSchema),
        "Known subagent ancestry. Each parent names another node of the same harness and thread.",
      ),
    ),
    subagents: v.optional(
      describe(
        v.array(UsageSubagentCellSchema),
        "Subagent requests by type and model in the scan's window; absent when no subagent's type is known. A Scan's alone, for the rules: a Report leaves it out.",
      ),
    ),
    wakes: v.optional(
      describe(
        v.array(UsageWakeCellSchema),
        "Turns a notification started, by thread and kind, in the scan's window; absent when no harness read reports them. A Scan's alone, for the rules.",
      ),
    ),
    pullSpend: v.optional(
      describe(
        v.array(UsagePullSpendCellSchema),
        "Pull requests by day with the spend after their link, in the scan's window; absent when no store reports them. A Scan's alone, for the rules.",
      ),
    ),
  }),
  v.description(
    "A machine's or a Report's usage history: sessions, tokens, turns, hours, tools, skills, rate limits and pull requests as counters, and threads with their titles.",
  ),
);

const scanSchema = v.pipe(
  v.looseObject({
    schema: version("The schema version, 1."),
    tool: nonEmpty("The tool and version that wrote it, such as loadsheet@0.0.1."),
    machine: nonEmpty("The machine's name."),
    scannedAt: timestamp("When it was scanned, as an ISO 8601 timestamp."),
    window: windowOf("The first and last day it covers, inclusive."),
    coverage: describe(v.array(CoverageSchema), "What each harness on this machine could tell."),
    rejectedSkills: v.optional(
      describe(
        v.array(
          v.looseObject({
            harness: nonEmpty("The harness id."),
            item: id("The skill's id, named by its folder."),
            path: inventoryPath("The skill folder."),
          }),
        ),
        "Skills rejected for invalid YAML, separate from the installed inventory.",
      ),
    ),
    items: describe(
      v.array(
        v.pipe(
          ItemSchema,
          v.check(
            (item) =>
              item.description === undefined ||
              item.ref.kind === "skill" ||
              item.ref.kind === "subagent",
            "only a skill or subagent carries a description",
          ),
          v.check(
            (item) => item.memory === undefined || item.ref.kind === "memory",
            "only a memory index carries memory counts",
          ),
        ),
      ),
      "Installed pieces of context.",
    ),
    sessions: describe(v.array(SessionCellSchema), "Session totals."),
    cells: describe(v.array(CellSchema), "Usage counters."),
    usage: v.optional(
      describe(
        UsageSchema,
        "Sessions and tokens per project, on every day the machine has a record of, not only the window's; absent when no harness read reports them.",
      ),
    ),
  }),
  v.description(
    "One machine's counters for a window: what is installed and how it was used, with no text but thread titles. Scans of the same machine merge by summing their counters; Scans of different machines stay separate, and a Report is built from the list.",
  ),
);

// Config objects reject keys they do not know, so a typo is reported instead of ignored.
const strict = <E extends v.ObjectEntries>(entries: E) =>
  v.strictObject(entries, (issue) =>
    issue.expected === "never"
      ? `unknown key ${issue.received}`
      : `must be an object, got ${issue.received}`,
  );

// Rule thresholds. Each rule's entries build both its strict, partial Config form and its
// complete ResolvedConfig form, so the two cannot list different options.
const ruleEntries = {
  "invisible-skill": {
    minSessions: count("Least sessions that listed it, default 5."),
    bareShare: v.pipe(
      v.number(),
      v.minValue(0),
      v.maxValue(1),
      v.description("Least share of those that listed it bare, default 0.5."),
    ),
  },
  "dead-skill": {
    minSessions: count("Least sessions that listed it, default 20."),
    minDays: count("Least days of history, default 14."),
  },
  "manual-only": { minUserUses: count("Least user invocations, default 3.") },
  "expensive-description": { maxChars: count("Most listed characters, default 300.") },
  "dead-pack": { minSkills: count("Least skills in the pack, default 5.") },
  duplicate: {},
  "heavy-instructions": { maxChars: count("Most characters, default 12000.") },
  "dated-prompt": {
    minPressure: count(
      "Least pressure signals in one file, default 3; one scaffold or fossil is enough.",
    ),
  },
  "missing-reference": {},
  "idle-mcp": { minSessions: count("Least sessions that listed it, default 20.") },
  "harness-mismatch": {
    minSessions: count("A harness with fewer sessions in the window counts as unused, default 1."),
  },
  drift: {},
  "short-history": { minDays: count("Least days of history, default 30.") },
  "cache-ttl": {},
  "cache-off": {},
  "heavy-memory": {
    maxLines: count("Most lines, default 30."),
    maxChars: count("Most characters, default 4000."),
  },
  "stale-memory": { minFiles: count("Least stale memories in one folder, default 1.") },
  "heavy-skill": {
    maxChars: count("Most body characters, default 6000."),
    minLoads: count("Least loads in the window, default 20."),
  },
  "oversized-subagent": {
    maxContext: count("Most mean context tokens per request, default 100000."),
    minRequests: count("Least requests in the window, default 500."),
  },
  "pull-waiting": {
    maxWakes: count("Most pull-request wakes per woken thread, default 8."),
    minThreads: count("Least woken threads in the window, default 10."),
  },
  "unparsed-frontmatter": {},
  "dead-override": {},
} as const satisfies Record<RuleId, v.ObjectEntries>;

const ruleDocs: Record<RuleId, string> = {
  "invisible-skill": "A skill listed without its description in most sessions.",
  "dead-skill": "A skill listed for weeks and never invoked.",
  "manual-only": "A model-invocable skill only the user invokes.",
  "expensive-description": "A skill whose listing entry is longer than it should be.",
  "dead-pack": "A pack none of whose skills is used.",
  duplicate: "The same piece of context installed more than once.",
  "heavy-instructions": "An instruction file larger than it should be.",
  "dated-prompt": "A skill or instruction file with prompt patterns written for older models.",
  "missing-reference": "A skill or instruction file that names files that are not there.",
  "idle-mcp": "An MCP server listed and never called.",
  "harness-mismatch": "Context installed for a harness that is not used.",
  drift: "The same piece of context differs between machines.",
  "short-history": "Too little history to judge.",
  "cache-ttl": "Claude Code's prompt cache kept 5 minutes on recent days.",
  "cache-off": "No request read the prompt cache.",
  "heavy-memory": "An auto memory index longer than it should be.",
  "stale-memory": "Memories that look like dated state and have not changed in 30 days.",
  "heavy-skill": "A skill whose body is long and loaded often.",
  "oversized-subagent": "A subagent type whose requests carry a large context on one model.",
  "pull-waiting": "Threads that pull-request notifications keep waking.",
  "unparsed-frontmatter": "A skill or subagent whose frontmatter is not valid YAML.",
  "dead-override": "A Claude Code skillOverrides entry for a skill not observed on its machine.",
};

const configRule = <E extends v.ObjectEntries>(entries: E, doc: string) =>
  v.optional(describe(v.union([v.literal(false), v.partial(strict(entries))]), doc));

const resolvedRule = <E extends v.ObjectEntries>(entries: E, doc: string) =>
  describe(
    v.looseObject({ enabled: describe(v.boolean(), "Whether the rule runs."), ...entries }),
    doc,
  );

const configSchema = v.pipe(
  strict({
    $schema: v.optional(describe(v.string(), "The JSON Schema this file follows.")),
    window: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.description("Days of history to read, default 30."),
      ),
    ),
    harnesses: v.optional(harnessIds("Read only these harness ids.")),
    via: v.optional(
      v.pipe(
        strict({
          include: v.optional(entrypoints("Read only sessions from these entrypoints.")),
          exclude: v.optional(entrypoints("Skip sessions from these entrypoints.")),
        }),
        v.description("Filter sessions by entrypoint or originator."),
      ),
    ),
    ignore: v.optional(describe(v.array(IdSchema), "Item ids never reported.")),
    rules: v.optional(
      v.pipe(
        strict({
          "invisible-skill": configRule(
            ruleEntries["invisible-skill"],
            ruleDocs["invisible-skill"],
          ),
          "dead-skill": configRule(ruleEntries["dead-skill"], ruleDocs["dead-skill"]),
          "manual-only": configRule(ruleEntries["manual-only"], ruleDocs["manual-only"]),
          "expensive-description": configRule(
            ruleEntries["expensive-description"],
            ruleDocs["expensive-description"],
          ),
          "dead-pack": configRule(ruleEntries["dead-pack"], ruleDocs["dead-pack"]),
          duplicate: configRule(ruleEntries["duplicate"], ruleDocs["duplicate"]),
          "heavy-instructions": configRule(
            ruleEntries["heavy-instructions"],
            ruleDocs["heavy-instructions"],
          ),
          "dated-prompt": configRule(ruleEntries["dated-prompt"], ruleDocs["dated-prompt"]),
          "missing-reference": configRule(
            ruleEntries["missing-reference"],
            ruleDocs["missing-reference"],
          ),
          "idle-mcp": configRule(ruleEntries["idle-mcp"], ruleDocs["idle-mcp"]),
          "harness-mismatch": configRule(
            ruleEntries["harness-mismatch"],
            ruleDocs["harness-mismatch"],
          ),
          drift: configRule(ruleEntries["drift"], ruleDocs["drift"]),
          "short-history": configRule(ruleEntries["short-history"], ruleDocs["short-history"]),
          "cache-ttl": configRule(ruleEntries["cache-ttl"], ruleDocs["cache-ttl"]),
          "cache-off": configRule(ruleEntries["cache-off"], ruleDocs["cache-off"]),
          "heavy-memory": configRule(ruleEntries["heavy-memory"], ruleDocs["heavy-memory"]),
          "stale-memory": configRule(ruleEntries["stale-memory"], ruleDocs["stale-memory"]),
          "heavy-skill": configRule(ruleEntries["heavy-skill"], ruleDocs["heavy-skill"]),
          "oversized-subagent": configRule(
            ruleEntries["oversized-subagent"],
            ruleDocs["oversized-subagent"],
          ),
          "pull-waiting": configRule(ruleEntries["pull-waiting"], ruleDocs["pull-waiting"]),
          "unparsed-frontmatter": configRule(
            ruleEntries["unparsed-frontmatter"],
            ruleDocs["unparsed-frontmatter"],
          ),
          "dead-override": configRule(ruleEntries["dead-override"], ruleDocs["dead-override"]),
        }),
        v.description("Per rule: false turns it off, an object overrides its thresholds."),
      ),
    ),
  }),
  v.description("User config file. Every field is optional."),
);

const ResolvedConfigSchema = v.pipe(
  v.looseObject({
    window: v.pipe(v.number(), v.integer(), v.minValue(1), v.description("Days of history read.")),
    usageWindow: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.description(
          "Days of usage history kept, when `loadsheet usage --days` set them; absent, usage keeps every day the machines have a record of.",
        ),
      ),
    ),
    harnesses: v.optional(harnessIds("Only these harness ids were read, when set.")),
    via: v.pipe(
      v.looseObject({
        include: entrypoints("Only sessions from these entrypoints were read, when not empty."),
        exclude: entrypoints("Sessions from these entrypoints were skipped."),
      }),
      v.description("The entrypoint filter."),
    ),
    ignore: describe(v.array(IdSchema), "Item ids never reported."),
    rules: v.pipe(
      v.looseObject({
        "invisible-skill": resolvedRule(
          ruleEntries["invisible-skill"],
          ruleDocs["invisible-skill"],
        ),
        "dead-skill": resolvedRule(ruleEntries["dead-skill"], ruleDocs["dead-skill"]),
        "manual-only": resolvedRule(ruleEntries["manual-only"], ruleDocs["manual-only"]),
        "expensive-description": resolvedRule(
          ruleEntries["expensive-description"],
          ruleDocs["expensive-description"],
        ),
        "dead-pack": resolvedRule(ruleEntries["dead-pack"], ruleDocs["dead-pack"]),
        duplicate: resolvedRule(ruleEntries["duplicate"], ruleDocs["duplicate"]),
        "heavy-instructions": resolvedRule(
          ruleEntries["heavy-instructions"],
          ruleDocs["heavy-instructions"],
        ),
        "dated-prompt": resolvedRule(ruleEntries["dated-prompt"], ruleDocs["dated-prompt"]),
        "missing-reference": resolvedRule(
          ruleEntries["missing-reference"],
          ruleDocs["missing-reference"],
        ),
        "idle-mcp": resolvedRule(ruleEntries["idle-mcp"], ruleDocs["idle-mcp"]),
        "harness-mismatch": resolvedRule(
          ruleEntries["harness-mismatch"],
          ruleDocs["harness-mismatch"],
        ),
        drift: resolvedRule(ruleEntries["drift"], ruleDocs["drift"]),
        "short-history": resolvedRule(ruleEntries["short-history"], ruleDocs["short-history"]),
        "cache-ttl": resolvedRule(ruleEntries["cache-ttl"], ruleDocs["cache-ttl"]),
        "cache-off": resolvedRule(ruleEntries["cache-off"], ruleDocs["cache-off"]),
        "heavy-memory": resolvedRule(ruleEntries["heavy-memory"], ruleDocs["heavy-memory"]),
        "stale-memory": resolvedRule(ruleEntries["stale-memory"], ruleDocs["stale-memory"]),
        "heavy-skill": resolvedRule(ruleEntries["heavy-skill"], ruleDocs["heavy-skill"]),
        "oversized-subagent": resolvedRule(
          ruleEntries["oversized-subagent"],
          ruleDocs["oversized-subagent"],
        ),
        "pull-waiting": resolvedRule(ruleEntries["pull-waiting"], ruleDocs["pull-waiting"]),
        "unparsed-frontmatter": resolvedRule(
          ruleEntries["unparsed-frontmatter"],
          ruleDocs["unparsed-frontmatter"],
        ),
        "dead-override": resolvedRule(ruleEntries["dead-override"], ruleDocs["dead-override"]),
      }),
      v.description("Each rule, whether it runs, and its thresholds."),
    ),
  }),
  v.description("Config with every default applied; this is what a Report carries."),
);

const LineSchema = v.pipe(
  v.looseObject({
    item: id("Its id."),
    ref: describe(RefSchema, "Its kind and name."),
    scope: v.optional(
      describe(
        ScopeSchema,
        "Where it is installed; absent when it is no longer installed on any machine read.",
      ),
    ),
    pack: v.optional(name("Where it came from.")),
    managedBy: v.optional(
      describe(
        ManagedBySchema,
        "What installed it; absent when it is no longer installed on any machine read.",
      ),
    ),
    machines: strings("Machines where it is installed or was seen; empty in pack mode."),
    listings: v.optional(
      describe(
        v.array(
          v.object({
            machine: name("The machine with this install."),
            scope: ScopeSchema,
            path: inventoryPath("The file or folder of this install."),
            listed: count("Characters in the listing."),
            pack: v.optional(name("Where it came from.")),
          }),
        ),
        "Machine-local listing measurements used for fleet projections.",
      ),
    ),
    path: v.optional(
      inventoryPath(
        "Its file or folder, relative to the home directory or the project; absent when it is no longer installed on any machine read.",
      ),
    ),
    chars: describe(
      CharsSchema,
      "Its size in characters; body is 0 when it is no longer installed, because nothing is left to measure.",
    ),
    tokens: describe(TokensSchema, "What it adds to every session's context."),
    exposure: v.pipe(
      v.looseObject({
        sessions: count("Sessions that listed or loaded it."),
        share: v.pipe(
          v.number(),
          v.minValue(0),
          v.maxValue(1),
          v.description("Those sessions as a share, 0 to 1, of the harness's sessions."),
        ),
        bare: count("Of those sessions, how many listed it without its description."),
      }),
      v.check((exposure) => exposure.bare <= exposure.sessions, "bare must not exceed sessions"),
      v.description("How many sessions it was in."),
    ),
    use: v.pipe(
      v.looseObject({
        byModel: count("Times the model invoked it."),
        byUser: count("Times the user invoked it."),
        lastUsed: v.optional(day("The start day of the last session that invoked it.")),
      }),
      v.description("How often it was invoked."),
    ),
    description: v.optional(
      describe(
        v.string(),
        "A skill's or subagent's description, the text the harness lists for it; absent for other kinds. A Report shared through loadsheet.dev carries none.",
      ),
    ),
  }),
  v.check(
    (line) => line.item === `${line.ref.kind}:${line.ref.name}`,
    "item must be ref.kind:ref.name",
  ),
  v.check(
    (line) =>
      line.description === undefined || line.ref.kind === "skill" || line.ref.kind === "subagent",
    "only a skill or subagent line carries a description",
  ),
  v.description("One piece of context on a harness's sheet, aggregated over machines."),
);

const SheetSchema = v.pipe(
  v.looseObject({
    harness: nonEmpty("The harness id."),
    sessions: count("Its sessions in the window, over all machines."),
    fixedTokens: v.optional(
      describe(
        TokensSchema,
        "Tokens a session starts with now: averaged over whole days, newest first, until they hold at least 20 measurements or all 7 recent days are included. When those days have no measurements, uses the whole window; absent when no session reported them.",
      ),
    ),
    contextWindow: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.description(
          "The model's context window in tokens: the largest any machine's coverage for this harness reports; absent when none does.",
        ),
      ),
    ),
    lines: describe(v.array(LineSchema), "One line per piece of context."),
  }),
  v.description("What one harness loads, line by line."),
);

const FixSchema = v.pipe(
  v.looseObject({
    machine: v.optional(
      nonEmpty(
        "The machine to change; absent in pack mode, where the change goes to the pack's source.",
      ),
    ),
    harnesses: v.optional(
      describe(
        v.array(v.pipe(v.string(), v.minLength(1))),
        "Harnesses this edit applies to, when recorded per edit rather than only on the finding.",
      ),
    ),
    action: describe(
      v.picklist(["remove", "hide-from-model", "shorten", "dedupe", "set"]),
      "What to do.",
    ),
    path: inventoryPath(
      "The file or folder to change, relative to the home directory or the project.",
    ),
    run: v.optional(nonEmpty("The exact command, when one exists.")),
    managedBy: v.optional(
      describe(
        ManagedBySchema,
        "For shorten: the installer of a file not made by hand, whose next update replaces it, so the change goes to its source.",
      ),
    ),
    pack: v.optional(
      name(
        "For shorten, with managedBy: the source the installer copies the file from, a plugin name, `owner/repo`, or a fleetrc source.",
      ),
    ),
    set: v.optional(
      v.pipe(
        v.looseObject({
          key: nonEmpty("The key to set."),
          value: describe(
            v.union([v.string(), v.number(), v.boolean()]),
            "The value to set it to.",
          ),
        }),
        v.description("The key and value to set, for set and hide-from-model."),
      ),
    ),
  }),
  v.check(
    (fix) =>
      (fix.action !== "set" && fix.action !== "hide-from-model") ||
      fix.set !== undefined ||
      fix.run !== undefined,
    "set and hide-from-model need set or run",
  ),
  v.description("One change the user's agent should make."),
);

const FindingSchema = v.pipe(
  v.looseObject({
    id: v.pipe(
      v.string(),
      v.regex(
        new RegExp(String.raw`^${RULE_SLUG}:(?!(?:(?:${KINDS.join("|")}):)?${HOME})[\s\S]+`),
        "must be rule:target, where the target is not an absolute home path",
      ),
      v.description(
        "A stable id, `${rule}:${item ?? pack ?? harness}`, then `:${via}` for a finding about one entrypoint.",
      ),
    ),
    rule: ruleId("The rule that found it: a RuleId, or the id of a rule a newer loadsheet added."),
    level: describe(LevelSchema, "How strongly it asks for action."),
    item: v.optional(
      id(
        "The item it is about; absent for pack-level and harness-level findings such as dead-pack and short-history.",
      ),
    ),
    pack: v.optional(name("The pack it is about, for dead-pack.")),
    via: v.optional(nonEmpty("The entrypoint it is about, for cache-ttl.")),
    where: describe(
      v.array(
        v.pipe(
          v.looseObject({
            machine: nonEmpty("The machine's name."),
            harness: nonEmpty("The harness id."),
          }),
          v.description("A machine and harness."),
        ),
      ),
      "Where it applies; empty in pack mode.",
    ),
    frontmatterFiles: v.optional(
      describe(
        v.array(
          v.looseObject({
            machine: v.optional(nonEmpty("The affected machine; absent in pack mode.")),
            harness: nonEmpty("The harness id."),
            path: inventoryPath("The affected file or skill folder."),
            status: describe(
              v.picklist(["lenient", "invalid"]),
              "Whether the lenient parser could read this copy.",
            ),
          }),
        ),
        "Local frontmatter diagnostics, not edits. Omitted from shared reports.",
      ),
    ),
    evidence: describe(v.record(v.string(), v.number()), "The numbers the rule judged on."),
    savesTokens: v.optional(describe(TokensSchema, "Tokens it would save per session.")),
    fixes: describe(v.array(FixSchema), "Changes that resolve it."),
  }),
  v.check((finding) => finding.id.startsWith(`${finding.rule}:`), "id must start with rule:"),
  v.description("Something a rule found."),
);

const SkippedSchema = v.pipe(
  v.looseObject({
    rule: ruleId("The rule: a RuleId, or the id of a rule a newer loadsheet added."),
    harness: nonEmpty("The harness id."),
    reason: describe(
      v.picklist(["missing-signal", "not-enough-data"]),
      "missing-signal: the harness does not provide a signal the rule needs; not-enough-data: too few sessions.",
    ),
    missing: v.optional(
      describe(v.array(SignalSchema), "The signals it needs and the harness does not provide."),
    ),
  }),
  v.description("A rule that did not run on a harness, and why."),
);

const reportSchema = v.pipe(
  v.looseObject({
    schema: version("The schema version, 1."),
    tool: nonEmpty("The tool and version that wrote it, such as loadsheet@0.0.1."),
    generatedAt: timestamp("When it was generated, as an ISO 8601 timestamp."),
    mode: describe(
      v.picklist(["local", "fleet", "pack"]),
      "local: this machine; fleet: several machines; pack: a public pack, without usage.",
    ),
    source: v.optional(relativePath("In pack mode, the directory name or GitHub URL read.")),
    machines: describe(
      v.array(
        v.pipe(
          v.looseObject({
            name: nonEmpty("The machine's name."),
            reachable: describe(v.boolean(), "Whether its Scan was read."),
            scannedAt: v.optional(timestamp("When it was scanned.")),
            error: v.optional(describe(v.string(), "Why it could not be read.")),
          }),
          v.description("A machine a Report read from."),
        ),
      ),
      "The machines read; empty in pack mode.",
    ),
    window: windowOf("The first and last day it covers, inclusive."),
    config: describe(ResolvedConfigSchema, "The config it ran with."),
    coverage: describe(
      v.array(CoverageSchema),
      "What each harness on each machine could tell; empty in pack mode.",
    ),
    sheet: describe(v.array(SheetSchema), "One sheet per harness, aggregated over machines."),
    findings: describe(v.array(FindingSchema), "What the rules found."),
    skipped: describe(v.array(SkippedSchema), "Rules that did not run, per harness."),
    usage: v.optional(
      describe(
        UsageSchema,
        "Sessions and tokens per project, summed over machines and filtered by harness and entrypoint as the sheets are, on every day the Scans hold or the last `config.usageWindow` days; absent when no machine reports them, and from a Report shared through loadsheet.dev.",
      ),
    ),
  }),
  v.forward(
    v.check(
      (report) => report.mode !== "pack" || report.machines.length === 0,
      "a pack report does not name machines",
    ),
    ["machines"],
  ),
  v.forward(
    v.check(
      (report) => report.mode !== "pack" || report.coverage.length === 0,
      "a pack report does not carry machine coverage",
    ),
    ["coverage"],
  ),
  v.forward(
    v.check(
      (report) =>
        report.mode !== "pack" ||
        report.sheet.every((sheet) => sheet.lines.every((line) => line.machines.length === 0)),
      "a pack line does not name machines",
    ),
    ["sheet"],
  ),
  v.forward(
    v.check(
      (report) =>
        report.mode !== "pack" || report.findings.every((finding) => finding.where.length === 0),
      "a pack finding does not name machines in where",
    ),
    ["findings"],
  ),
  v.forward(
    v.check(
      (report) =>
        report.mode !== "pack" ||
        report.findings.every((finding) => finding.fixes.every((fix) => fix.machine === undefined)),
      "a pack fix does not name a machine",
    ),
    ["findings"],
  ),
  v.forward(
    v.check(
      (report) =>
        report.mode === "pack" ||
        report.findings.every((finding) => finding.fixes.every((fix) => fix.machine !== undefined)),
      "outside pack mode every fix names its machine",
    ),
    ["findings"],
  ),
  v.description(
    "What loadsheet found: one sheet per harness and the findings, with no text but thread titles.",
  ),
);

// Compile-time checks that each schema's output is exactly its type. Loose objects add a
// `[key: string]: unknown` index signature to the output; Strip removes it (and only it) first.
type Strip<T> = T extends readonly unknown[]
  ? { [K in keyof T]: Strip<T[K]> }
  : T extends object
    ? { [K in keyof T as string extends K ? (unknown extends T[K] ? never : K) : K]: Strip<T[K]> }
    : T;
type Same<A, B> =
  (<G>() => G extends Strip<A> ? 1 : 2) extends <G>() => G extends Strip<B> ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

type SchemasMatchTypes = [
  Assert<Same<v.InferOutput<typeof scanSchema>, Scan>>,
  Assert<Same<v.InferOutput<typeof ItemSchema>, Item>>,
  Assert<Same<v.InferOutput<typeof CellSchema>, Cell>>,
  Assert<Same<v.InferOutput<typeof SessionCellSchema>, SessionCell>>,
  Assert<Same<v.InferOutput<typeof CoverageSchema>, Coverage>>,
  Assert<Same<v.InferOutput<typeof BackfillSchema>, Backfill>>,
  Assert<Same<v.InferOutput<typeof SettingsSchema>, Settings>>,
  Assert<Same<v.InferOutput<typeof UsageSchema>, Usage>>,
  Assert<Same<v.InferOutput<typeof UsageSessionCellSchema>, UsageSessionCell>>,
  Assert<Same<v.InferOutput<typeof UsageTokenCellSchema>, UsageTokenCell>>,
  Assert<Same<v.InferOutput<typeof UsageTurnCellSchema>, UsageTurnCell>>,
  Assert<Same<v.InferOutput<typeof UsageHourCellSchema>, UsageHourCell>>,
  Assert<Same<v.InferOutput<typeof UsageToolCellSchema>, UsageToolCell>>,
  Assert<Same<v.InferOutput<typeof UsageSkillCellSchema>, UsageSkillCell>>,
  Assert<Same<v.InferOutput<typeof UsageLimitCellSchema>, UsageLimitCell>>,
  Assert<Same<v.InferOutput<typeof UsageThreadCellSchema>, UsageThreadCell>>,
  Assert<Same<v.InferOutput<typeof UsageTitleSchema>, UsageTitle>>,
  Assert<Same<v.InferOutput<typeof UsagePullCellSchema>, UsagePullCell>>,
  Assert<Same<v.InferOutput<typeof UsageActivityCellSchema>, UsageActivityCell>>,
  Assert<Same<v.InferOutput<typeof UsageAgentSchema>, UsageAgent>>,
  Assert<Same<v.InferOutput<typeof UsageAgentNodeSchema>, UsageAgentNode>>,
  Assert<Same<v.InferOutput<typeof UsageSubagentCellSchema>, UsageSubagentCell>>,
  Assert<Same<v.InferOutput<typeof UsageWakeCellSchema>, UsageWakeCell>>,
  Assert<Same<v.InferOutput<typeof UsagePullSpendCellSchema>, UsagePullSpendCell>>,
  Assert<Same<v.InferOutput<typeof LineSchema>, Line>>,
  Assert<Same<v.InferOutput<typeof ResolvedConfigSchema>, ResolvedConfig>>,
  Assert<Same<v.InferOutput<typeof configSchema>, Config>>,
  Assert<Same<v.InferOutput<typeof reportSchema>, Report>>,
];

// The exported schemas carry only their output type. Their inferred valibot types would put
// ~100 KB of declarations in the package's d.ts; the assertions above check those types instead.
/** Validates a Scan with valibot; see parseScan. */
export const ScanSchema: v.GenericSchema<unknown, Scan> = scanSchema;
/** Validates a Report with valibot; see parseReport. */
export const ReportSchema: v.GenericSchema<unknown, Report> = reportSchema;
/** Validates a config file with valibot; see parseConfig. */
export const ConfigSchema: v.GenericSchema<unknown, Config> = configSchema;
