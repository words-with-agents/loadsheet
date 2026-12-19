// Stays whole: a table of declarations, one type per entry, that reads and is checked as a unit.
// The public contract. schemas.ts mirrors every type here and is compile-time-checked against it;
// each doc comment is repeated there as the JSON Schema description.

/** A UTC calendar day, written YYYY-MM-DD. */
export type Day = string;

/** A kind of evidence a harness's transcripts can provide. */
export type Signal =
  | "listing"
  | "modelUse"
  | "userUse"
  | "instructions"
  | "mcp"
  | "tokens"
  | "usage"
  | "cacheTtl"
  | "turns"
  | "hours"
  | "tools"
  | "limits";

/** How well a harness provides a signal: read directly, inferred from indirect evidence, or not at all. */
export type Grade = "exact" | "inferred" | "none";

/** What a piece of context is: a skill, an instruction file, an MCP server, a subagent, or a project's auto memory index. */
export type Kind = "skill" | "instructions" | "mcp" | "subagent" | "memory";

/** Names one piece of context. */
export interface Ref {
  /** What the piece of context is. */
  kind: Kind;
  /** Its name, unique within its kind. */
  name: string;
}

/** A piece of context's id, `${kind}:${name}`. */
export type Id = string;

/** Where it is installed: the user's home, a project, or a plugin. */
export type Scope = "user" | "project" | "plugin";

/** What installed it and should change it: fleetrc, the skills CLI, a plugin, or the user by hand. */
export type ManagedBy = "fleetrc" | "skills" | "plugin" | "hand";

/** A token count and whether it was measured from a harness's usage or estimated from characters. */
export interface Tokens {
  /** The number of tokens. */
  value: number;
  /** measured: from usage a harness reported; estimated: from a character count. */
  basis: "measured" | "estimated";
}

/** One installed piece of context found on disk (or in a pack). The same id at two paths is two Items. */
export interface Item {
  /** Its id, `${kind}:${name}`. */
  id: Id;
  /** Its kind and name. */
  ref: Ref;
  /** Ids of the harnesses that load it from this path. */
  harnesses: string[];
  /** Where it is installed. */
  scope: Scope;
  /** Where it came from: a plugin name, `owner/repo`, or a fleetrc source. */
  pack?: string;
  /** What installed it. */
  managedBy: ManagedBy;
  /** Its file or folder, relative to the home directory (`~/...`) or to the project. */
  path: string;
  /** The paths of the other Items of this machine that removing this one would take or break, worked out on the machine's disk; absent when that is not known. */
  reaches?: string[];
  /** The sha256 of its file content (or metadata for an oversized memory index), as lowercase hex. */
  digest: string;
  /** Its size in characters: listed is paid by every session that lists or loads it, body only by a session that invokes it. */
  chars: Chars;
  /** Whether the model may invoke it on its own. */
  modelInvocable: boolean;
  /** A skill's or subagent's description, the text the harness lists for it; absent for other kinds. */
  description?: string;
  /** A skill's or subagent's frontmatter that is not valid YAML: lenient when quoting its values that hold `: ` makes it parse, invalid when nothing does; absent when it is valid or missing. */
  frontmatter?: "lenient" | "invalid";
  /** A memory index's size and its folder's, as counts; absent for other kinds. */
  memory?: MemoryStats;
  /** A skill's or instruction file's prompt patterns written for older models, as counts; absent when none matched and for other kinds. */
  dated?: DatedPrompt;
  /** How many relative paths a skill's or instruction file's text names that are not there, outside code blocks; absent when none and for other kinds. */
  missingReferences?: number;
}

/**
 * Prompt patterns written for older models in a skill's or instruction file's text, outside code,
 * as counts per group of the Claude Code prompt audit: never the text that matched.
 */
export interface DatedPrompt {
  /** Pressure language: MUST, NEVER, ALWAYS, CRITICAL or IMPORTANT in caps, `!!`, and boosters such as "be extra careful". */
  pressure: number;
  /** Reasoning scaffolds: "think step by step", "show your reasoning", `<scratchpad>` tags, word caps. */
  scaffolds: number;
  /** Fossils: retired model names, update suppressors, anti-formatting rules, delegation mandates, verification rituals, stated limits. */
  fossils: number;
}

/** An auto memory folder as counts, read on the machine: never a memory's text or file name. */
export interface MemoryStats {
  /** Digest of the exact on-disk project folder name for resolving local fixes; absent for inventory-only folders. */
  folderDigest?: string;
  /** Lines in the index; null when it exceeds the inventory read cap. */
  lines: number | null;
  /** The index's size in bytes. */
  bytes: number;
  /** Files in the memory folder, the index among them and `archive/` left out. */
  files: number;
  /** The UTC day the index or a file beside it last changed; absent when the files carry no times. */
  modified?: Day;
  /** Of those files, non-durable notes whose body names a pull request, a branch or a date, unchanged for over 30 days. */
  stale: number;
}

/** A size in characters, split into what every session pays and what only a session that invokes it pays. */
export interface Chars {
  /** Characters it puts in the context of every session that lists or loads it: a skill's or subagent's name and description, an instruction file's whole text, an MCP server's instructions. */
  listed: number;
  /** Characters loaded only when it is invoked: the rest of a skill's or subagent's file; 0 for instruction files and MCP servers. */
  body: number;
}

/** Additive usage counters for one item, in one harness, on one day, through one entrypoint. */
export interface Cell {
  /** The day the sessions started. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The entrypoint or originator that started the sessions, such as cli or an app's name. */
  via: string;
  /** The item's id. */
  item: Id;
  /** Sessions that listed it (skill, mcp, subagent) or loaded it (instructions). */
  sessions: number;
  /** Of those sessions, how many listed it without its description. */
  bare: number;
  /** Characters it occupied, summed over those sessions. */
  chars: number;
  /** Times the model invoked it. */
  byModel: number;
  /** Times the user invoked it. */
  byUser: number;
}

/** Additive session totals for one harness, day and entrypoint: the denominator for every share. */
export interface SessionCell {
  /** The day the sessions started. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The entrypoint or originator that started the sessions. */
  via: string;
  /** Sessions started. */
  sessions: number;
  /** First-request input tokens, summed over the sessions that reported them. */
  fixedTokens: number;
  /** Sessions that reported their first-request input tokens. */
  measured: number;
}

/** What one harness on one machine could tell. */
export interface Coverage {
  /** The machine's name. */
  machine: string;
  /** The harness id. */
  harness: string;
  /** Whether the harness's home exists on that machine. */
  installed: boolean;
  /** Sessions found in the window. */
  sessions: number;
  /** Harness versions seen in those sessions. */
  versions: string[];
  /** The first day with a session. */
  firstDay?: Day;
  /** The last day with a session. */
  lastDay?: Day;
  /** How well each signal is provided. */
  signals: Record<Signal, Grade>;
  /** The model's context window in tokens, as the harness reports it in its latest session or, failing that, its settings; absent when unknown. */
  contextWindow?: number;
  /** What the harness's settings and environment set, as derived values, never their text; absent when the harness reads none. */
  settings?: Settings;
  /** The session stores of this harness that could not be read, by name, such as `opencode.db`; absent when every store was read. */
  unread?: string[];
  /** The session stores that filled in this harness's sessions whose own files are gone, each with the days and sessions it added; absent when none did. */
  backfill?: Backfill[];
}

/** What one session store added to a harness's usage, for sessions whose own files are gone. */
export interface Backfill {
  /** The store, by name, such as `statev2.sqlite`. */
  store: string;
  /** The first day it added usage on. */
  firstDay: Day;
  /** The last day it added usage on. */
  lastDay: Day;
  /** Conversations it added, subagents' included. */
  sessions: number;
}

/** What a harness's settings and environment set, as derived values: never a setting's text or an environment variable's value. */
export interface Settings {
  /** The active settings.json, only when it can be named relative to home. */
  settingsPath?: string;
  /** How long the main conversation's prompt cache lives, as the settings set it. */
  cacheTtl?: "5m" | "1h";
  /** Which knob set cacheTtl, such as `settings.promptCacheTtl`, `env.FORCE_PROMPT_CACHING_5M` or `default`. */
  cacheTtlFrom?: string;
  /** How long a subagent's prompt cache lives, as the settings set it. */
  subagentCacheTtl?: "5m" | "1h";
  /** Whether prompt caching is on or turned off. */
  caching?: "on" | "off";
  /** Which variable turned caching off, such as `settings.env.DISABLE_PROMPT_CACHING`; absent when it is on. */
  cachingFrom?: string;
  /** Days the harness keeps a transcript before it deletes it. */
  retentionDays?: number;
  /** The most bytes of an instruction file the harness reads. */
  docMaxBytes?: number;
  /** Whether the harness compacts a conversation on its own when its context fills. */
  autoCompact?: boolean;
  /** The context size in tokens at which the harness compacts on its own. */
  autoCompactWindow?: number;
  /** The skill names Claude Code's `skillOverrides` sets, sorted; absent when it sets none. */
  skillOverrides?: string[];
}

/** Which conversation of a session a usage counter is about: the main one, or a subagent's. */
export type Thread = "main" | "subagent";

/** Additive session counters for one project, harness, day, entrypoint and thread. */
export interface UsageSessionCell {
  /** The day the sessions started. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The entrypoint or originator that started the sessions. */
  via: string;
  /** The project the sessions ran in: `owner/repo`, a folder under the home directory (`~/...`), an absolute path outside it, or `unknown`. */
  project: string;
  /** Whether these are main conversations or subagents' conversations. */
  thread: Thread;
  /** Sessions started; a subagent's conversation counts as one. */
  sessions: number;
  /** Of those sessions, how many compacted their context at least once. */
  compacted: number;
  /** Compactions in those sessions, automatic and manual. */
  compactions: number;
  /** Of those compactions, how many the user asked for. */
  manualCompactions: number;
  /** Of those sessions, how many had at least one prompt the user wrote themselves, not one an agent wrote in their place, such as a brief to a delegated agent. Absent means 0. */
  spoke?: number;
  /** Of those sessions, how many had at least one prompt where the user yelled, as `yelled` on turn cells counts it. Absent means 0. */
  yelled?: number;
}

/** Additive token counters for one project, harness, day, entrypoint, thread and model. */
export interface UsageTokenCell {
  /** The day the requests were made. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The entrypoint or originator that started the sessions. */
  via: string;
  /** The project the sessions ran in: `owner/repo`, a folder under the home directory (`~/...`), an absolute path outside it, or `unknown`. */
  project: string;
  /** Whether the requests came from main conversations or subagents' conversations. */
  thread: Thread;
  /** The model the requests went to, as the harness names it. */
  model: string;
  /** Model requests counted. */
  requests: number;
  /** Input tokens sent without the prompt cache: neither read from it nor written to it. */
  input: number;
  /** Output tokens, reasoning included. */
  output: number;
  /** Of the output tokens, how many were reasoning. */
  reasoning: number;
  /** Input tokens read from the prompt cache. */
  cacheRead: number;
  /** Input tokens written to the prompt cache. */
  cacheWrite: number;
  /** Of the cache writes, the tokens written to a cache that lives 5 minutes. */
  cacheWrite5m: number;
  /** Of the cache writes, the tokens written to a cache that lives 1 hour; with cacheWrite5m at most cacheWrite, and the rest of unknown lifetime. */
  cacheWrite1h: number;
  /** Five-minute cache writes 5 to 60 minutes after a request to the same model in the conversation: possible reuse with a longer cache, not guaranteed hits. */
  cacheRewrite: number;
  /** Tokens whose split into input, output and cache is unknown, counted in no other counter. Absent means 0. */
  unsplit?: number;
  /** Seconds of work before these requests: each request adds the time since its conversation's previous request when that is at most 300 seconds. Absent means 0. */
  activeSeconds?: number;
}

/** Additive turn counters for one project, harness, day, entrypoint and thread. A turn is one prompt and the work the agent did for it. */
export interface UsageTurnCell {
  /** The day the turns started. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The entrypoint or originator that started the sessions. */
  via: string;
  /** The project the sessions ran in: `owner/repo`, a folder under the home directory (`~/...`), an absolute path outside it, or `unknown`. */
  project: string;
  /** Whether the turns were in main conversations or subagents' conversations. */
  thread: Thread;
  /** Turns started. */
  turns: number;
  /** Of those turns, how many the user interrupted. */
  interrupted: number;
  /** Of those turns, how many have a measured duration. */
  timed: number;
  /** The summed duration of the timed turns, in milliseconds. */
  durationMs: number;
  /** Tool calls the model made in those turns. */
  toolCalls: number;
  /** Of those turns, how many started at least one subagent. */
  withSubagents: number;
  /** Timed turns by length: entry i counts the turns that ran at least `TURN_LENGTH_SECONDS[i]` seconds (0, 30 s, 1, 2, 5, 10, 20, 30 and 60 minutes, 2 hours), so the first is every timed turn whose length was followed and the entries never rise. Absent when no turn's length was followed. */
  longer?: number[];
  /** Of those turns, how many began with a prompt the user wrote themselves, not one an agent wrote in their place. Only these prompts have a tone. Absent means 0. */
  spoke?: number;
  /** Of those turns, how many began with a prompt where the user yelled: in capitals, with a swear word or insult, or with a word that says they are fed up, such as "wtf" or "bro". Absent means 0. */
  yelled?: number;
  /** Of the yelled prompts, how many were written mostly in capitals. Absent means 0. */
  shouted?: number;
  /** Of the yelled prompts, how many had a swear word or an insult. Absent means 0. */
  swore?: number;
  /** Of the prompts that swore, entry i counts those that matched the swear-lexicon entry `SWEAR_WORDS[i]`, once per prompt however often it appears. A prompt that matched two entries counts in both. Absent when no prompt matched one. */
  swears?: number[];
  /** Of those turns, how many began with a prompt that said please or thanks. Absent means 0. */
  thanked?: number;
  /** Of the prompts that said please or thanks, entry i counts those that matched the polite-word entry `POLITE_WORDS[i]`, once per prompt however often it appears. A prompt that matched two entries counts in both. Absent when no prompt matched one. */
  polite?: number[];
}

/** Additive activity counters for one harness, day, hour and thread. */
export interface UsageHourCell {
  /** The UTC day. */
  day: Day;
  /** The UTC hour of the day, 0 to 23. */
  hour: number;
  /** The harness id. */
  harness: string;
  /** Whether the activity was in main conversations or subagents' conversations. */
  thread: Thread;
  /** Model requests made in that hour. */
  requests: number;
  /** Turns started in that hour. */
  turns: number;
  /** Seconds of work in that hour, as token cells count `activeSeconds`; divided by 3,600, how many conversations ran at once on average. Absent means 0. */
  activeSeconds?: number;
}

/** Additive tool-call counters for one harness, day, thread and tool. */
export interface UsageToolCell {
  /** The day of the calls. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** Whether the calls were made in main conversations or subagents' conversations. */
  thread: Thread;
  /** The tool: a built-in tool's name, `mcp:<server>` for any tool of an MCP server, or `other` for a name loadsheet does not keep. */
  tool: string;
  /** Calls made. */
  calls: number;
  /** Calls to MCP tools whose server could not be verified. */
  unattributedMcp?: number;
}

/** Additive skill-invocation counters for one harness, day, via, project, thread and skill. */
export interface UsageSkillCell {
  /** The day of the invocations. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The entrypoint or originator that started the sessions. */
  via: string;
  /** The project the sessions ran in: `owner/repo`, a folder under the home directory (`~/...`), an absolute path outside it, or `unknown`. */
  project: string;
  /** Whether the invocations were in main conversations or subagents' conversations. */
  thread: Thread;
  /** The skill invoked, `skill:<name>`. */
  item: Id;
  /** Invocations, by the model or the user. */
  calls: number;
}

/** One harness's rate-limit window on one day: the latest reading of how much of it is used, and how often the limit was hit. A gauge, not a sum: merging two keeps the later reading and the higher peak, and sums `reached`. */
export interface UsageLimitCell {
  /** The day of the readings. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The window's length in minutes, such as 300 or 10080; 0 when the harness does not say. */
  windowMinutes: number;
  /** The share of the window used at the latest reading, in percent; absent when there was none. */
  usedPercent?: number;
  /** When the latest reading was taken, in seconds since the epoch with millisecond precision; absent with usedPercent. */
  at?: number;
  /** When the window resets, as of the latest reading, in seconds since the epoch; absent when unknown. */
  resetsAt?: number;
  /** The highest share used at any reading that day, in percent; absent with usedPercent. */
  peakUsedPercent?: number;
  /** How many times the limit was reached. */
  reached: number;
}

/** One thread's tokens on one day: a conversation with its subagents, as the harness keeps it apart. */
export interface UsageThreadCell {
  /** The day of the requests. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The entrypoint, as a session cell's. */
  via: string;
  /** The project, as a session cell's. */
  project: string;
  /** A hash of the harness's id for the thread, never the id itself: the same for its subagents. */
  id: string;
  /** Model requests made. */
  requests: number;
  /** Input, output, cache read and cache write tokens, and those whose split is unknown. */
  tokens: number;
}

/** A thread's title, as its harness or T3 Code names it. It stays on the machines that read it. */
export interface UsageTitle {
  /** The harness id. */
  harness: string;
  /** The thread, as a thread cell's `id`. */
  id: string;
  /** The title, on one line. */
  title: string;
}

/** Additive counters for the pull requests agents opened in one repository, harness, entrypoint, model and day, each counted once, under the agent that first linked it. States are as last known: GitHub's when it was asked, else the app's last copy. */
export interface UsagePullCell {
  /** The day the pull requests were opened: GitHub's creation day when it was asked, else the day an agent first linked each one. */
  day: Day;
  /** The harness of the agent that first linked them. */
  harness: string;
  /** The app the agent ran in, such as `t3-code`. */
  via: string;
  /** The repository, `owner/repo`. */
  project: string;
  /** The model of the agent that first linked them, as the harness names it. */
  model: string;
  /** Pull requests counted. */
  pulls: number;
  /** Of those, how many were merged. */
  merged: number;
  /** Of those, how many were closed without merging. */
  closed: number;
  /** Of those, how many are still open. */
  open: number;
  /** Of the open ones, how many were last seen open more than 7 days before the scan, with no answer from GitHub since: their state is likely out of date. */
  stale: number;
  /** The summed time from opening to merging of the merged ones, in seconds. */
  mergeSeconds: number;
  /** Of the merged ones, how many merged within an hour of opening. */
  mergedIn1h: number;
  /** Of the merged ones, how many merged within a day of opening; includes mergedIn1h. */
  mergedIn1d: number;
  /** Of the pull requests, how many GitHub answered for: the commit counters cover these only. */
  checked: number;
  /** Of the merged ones, how many GitHub answered for: the share of them that is oneShot. */
  checkedMerged: number;
  /** Commits in the checked pull requests. */
  commits: number;
  /** Of those commits, how many were written after the pull request was opened, by their author date. */
  commitsAfterOpen: number;
  /** Of the checked pull requests that were merged, how many got no commit written after they were opened. */
  oneShot: number;
}

/** One conversation's work in the last three days of a scan, as runs of model requests: what the Activity page draws. */
export interface UsageActivityCell {
  /** The harness id. */
  harness: string;
  /** The thread, as a thread cell's `id`. */
  id: string;
  /** The entrypoint, as a session cell's. */
  via: string;
  /** A hash of the subagent's own id when a subagent made the requests; absent for the thread's main conversation. */
  agent?: string;
  /** The project, as a session cell's. */
  project: string;
  /** The model, as the harness names it. */
  model: string;
  /** Runs of requests at most 300 seconds apart, oldest first, flattened: the first request's time, the last request's time, both in seconds since the epoch, and the requests made. */
  runs: number[];
}

/** A node in a thread's known subagent ancestry. */
export interface UsageAgentNode {
  /** The harness id. */
  harness: string;
  /** The thread, as a thread cell's `id`. */
  id: string;
  /** The subagent, as an activity cell's `agent`. */
  agent: string;
  /** The subagent that opened it, as that one's `agent`; absent when the thread itself opened it, or when the transcript does not say. */
  parent?: string;
}

/** A subagent whose type is known. */
export interface UsageAgent extends Omit<UsageAgentNode, "parent"> {
  /** Its type, such as `Explore`. */
  type: string;
}

/** Subagent requests of one type and model, on the day of each run's first request, with their prompts' size: what the oversized-subagent rule judges. */
export interface UsageSubagentCell {
  /** The UTC day. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The entrypoint, as a session cell's. */
  via: string;
  /** The subagent's type, such as `Explore`, as the call that started it named it. */
  type: string;
  /** The model, as the harness names it. */
  model: string;
  /** Requests made. */
  requests: number;
  /** Input and cache tokens, summed over the requests: the prompts' size. */
  context: number;
}

/** Turns a notification of one kind started in one thread on a day, rather than the user: what the pull-waiting rule judges. */
export interface UsageWakeCell {
  /** The UTC day the notification was written. */
  day: Day;
  /** The harness id. */
  harness: string;
  /** The entrypoint, as a session cell's. */
  via: string;
  /** The thread, as a thread cell's `id`. */
  id: string;
  /** What wrote it: pull, schedule, agent, relay, delegate, task or cancelled. */
  kind: string;
  /** Turns it started. */
  wakes: number;
}

/** The pull requests agents opened on a day and what their threads spent after linking them: the pull-waiting rule's evidence. */
export interface UsagePullSpendCell {
  /** The UTC day the pull requests were opened. */
  day: Day;
  /** The harness of the thread that linked them. */
  harness: string;
  /** The entrypoint, as a session cell's. */
  via: string;
  /** Pull requests counted. */
  pulls: number;
  /** Of those, the ones whose thread was found with its runs and prompts. */
  joined: number;
  /** Tokens those threads spent after the link, before the user's next prompt. */
  tokens: number;
}

/** A machine's or a Report's usage history: sessions, tokens, turns, hours, tools, skills, rate limits and pull requests as counters, and threads with their titles. */
export interface Usage {
  /** Session counters. */
  sessions: UsageSessionCell[];
  /** Token counters. */
  tokens: UsageTokenCell[];
  /** Turn counters; absent when no harness read reports turns. */
  turns?: UsageTurnCell[];
  /** Activity by hour of the day; absent when no harness read reports it. */
  hours?: UsageHourCell[];
  /** Tool calls by tool; absent when no harness read reports them. */
  tools?: UsageToolCell[];
  /** Skill invocations by project; absent when no harness read reports them. */
  skills?: UsageSkillCell[];
  /** Rate-limit readings; absent when no harness read reports them. */
  limits?: UsageLimitCell[];
  /** Tokens by thread; absent when no harness read keeps its threads apart. */
  threads?: UsageThreadCell[];
  /** The titles of the threads in `threads` that have one; absent when none has. */
  titles?: UsageTitle[];
  /** Pull requests agents opened; absent when no app read reports them. */
  pulls?: UsagePullCell[];
  /** Each conversation's runs of requests in the scan's last three days; absent when no harness read times its requests. A Scan keeps only those days, and a Report the runs of its Scans. */
  activity?: UsageActivityCell[];
  /** Known types of subagents in `activity` and of their openers. */
  agents?: UsageAgent[];
  /** Known subagent ancestry. Each parent names another node of the same harness and thread. */
  agentTree?: UsageAgentNode[];
  /** Subagent requests by type and model in the scan's window; absent when no subagent's type is known. A Scan's alone, for the rules: a Report leaves it out. */
  subagents?: UsageSubagentCell[];
  /** Turns a notification started, by thread and kind, in the scan's window; absent when no harness read reports them. A Scan's alone, for the rules. */
  wakes?: UsageWakeCell[];
  /** Pull requests by day with the spend after their link, in the scan's window; absent when no store reports them. A Scan's alone, for the rules. */
  pullSpend?: UsagePullSpendCell[];
}

/** One machine's counters for a window: what is installed and how it was used, with no text but thread titles. Scans of the same machine merge by summing their counters; Scans of different machines stay separate, and a Report is built from the list. */
export interface Scan {
  /** The schema version, 1. */
  schema: 1;
  /** The tool and version that wrote it, such as loadsheet@0.0.1. */
  tool: string;
  /** The machine's name. */
  machine: string;
  /** When it was scanned, as an ISO 8601 timestamp. */
  scannedAt: string;
  /** The first and last day it covers, inclusive. */
  window: [Day, Day];
  /** What each harness on this machine could tell. */
  coverage: Coverage[];
  /** Installed pieces of context. */
  items: Item[];
  /** Skills rejected for invalid YAML, separate from the installed inventory. */
  rejectedSkills?: {
    /** The harness id. */
    harness: string;
    /** The skill's id, named by its folder. */
    item: Id;
    /** The skill folder. */
    path: string;
  }[];
  /** Session totals. */
  sessions: SessionCell[];
  /** Usage counters. */
  cells: Cell[];
  /** Sessions and tokens per project, on every day the machine has a record of, not only the window's; absent when no harness read reports them. */
  usage?: Usage;
}

/** A rule's id. */
export type RuleId =
  | "invisible-skill"
  | "dead-skill"
  | "manual-only"
  | "expensive-description"
  | "dead-pack"
  | "duplicate"
  | "heavy-instructions"
  | "dated-prompt"
  | "missing-reference"
  | "idle-mcp"
  | "harness-mismatch"
  | "drift"
  | "short-history"
  | "cache-ttl"
  | "cache-off"
  | "heavy-memory"
  | "stale-memory"
  | "heavy-skill"
  | "oversized-subagent"
  | "pull-waiting"
  | "unparsed-frontmatter"
  | "dead-override";

/** How strongly a finding asks for action: cut it, fix it, or know it. */
export type Level = "cut" | "fix" | "info";

/** User config file. Every field is optional. */
export interface Config {
  /** The JSON Schema this file follows. */
  $schema?: string;
  /** Days of history to read, default 30. */
  window?: number;
  /** Read only these harness ids. */
  harnesses?: string[];
  /** Filter sessions by entrypoint or originator. */
  via?: {
    /** Read only sessions from these entrypoints. */
    include?: string[];
    /** Skip sessions from these entrypoints. */
    exclude?: string[];
  };
  /** Item ids never reported. */
  ignore?: string[];
  /** Per rule: false turns it off, an object overrides its thresholds. */
  rules?: { [R in RuleId]?: false | Partial<RuleOptions[R]> };
}

/** Each rule's thresholds. */
export interface RuleOptions {
  /** A skill listed without its description in most sessions. */
  "invisible-skill": {
    /** Least sessions that listed it, default 5. */
    minSessions: number;
    /** Least share of those that listed it bare, default 0.5. */
    bareShare: number;
  };
  /** A skill listed for weeks and never invoked. */
  "dead-skill": {
    /** Least sessions that listed it, default 20. */
    minSessions: number;
    /** Least days of history, default 14. */
    minDays: number;
  };
  /** A model-invocable skill only the user invokes. */
  "manual-only": {
    /** Least user invocations, default 3. */
    minUserUses: number;
  };
  /** A skill whose listing entry is longer than it should be. */
  "expensive-description": {
    /** Most listed characters, default 300. */
    maxChars: number;
  };
  /** A pack none of whose skills is used. */
  "dead-pack": {
    /** Least skills in the pack, default 5. */
    minSkills: number;
  };
  /** The same piece of context installed more than once. */
  duplicate: {};
  /** An instruction file larger than it should be. */
  "heavy-instructions": {
    /** Most characters, default 12000. */
    maxChars: number;
  };
  /** A skill or instruction file with prompt patterns written for older models. */
  "dated-prompt": {
    /** Least pressure signals in one file, default 3; one scaffold or fossil is enough. */
    minPressure: number;
  };
  /** A skill or instruction file that names files that are not there. */
  "missing-reference": {};
  /** An MCP server listed and never called. */
  "idle-mcp": {
    /** Least sessions that listed it, default 20. */
    minSessions: number;
  };
  /** Context installed for a harness that is not used. */
  "harness-mismatch": {
    /** A harness with fewer sessions in the window counts as unused, default 1. */
    minSessions: number;
  };
  /** The same piece of context differs between machines. */
  drift: {};
  /** Too little history to judge. */
  "short-history": {
    /** Least days of history, default 30. */
    minDays: number;
  };
  /** Claude Code's prompt cache kept 5 minutes on recent days. */
  "cache-ttl": {};
  /** No request read the prompt cache. */
  "cache-off": {};
  /** An auto memory index longer than it should be. */
  "heavy-memory": {
    /** Most lines, default 30. */
    maxLines: number;
    /** Most characters, default 4000. */
    maxChars: number;
  };
  /** Memories that look like dated state and have not changed in 30 days. */
  "stale-memory": {
    /** Least stale memories in one folder, default 1. */
    minFiles: number;
  };
  /** A skill whose body is long and loaded often. */
  "heavy-skill": {
    /** Most body characters, default 6000. */
    maxChars: number;
    /** Least loads in the window, default 20. */
    minLoads: number;
  };
  /** A subagent type whose requests carry a large context on one model. */
  "oversized-subagent": {
    /** Most mean context tokens per request, default 100000. */
    maxContext: number;
    /** Least requests in the window, default 500. */
    minRequests: number;
  };
  /** Threads that pull-request notifications keep waking. */
  "pull-waiting": {
    /** Most pull-request wakes per woken thread, default 8. */
    maxWakes: number;
    /** Least woken threads in the window, default 10. */
    minThreads: number;
  };
  /** A skill or subagent whose frontmatter is not valid YAML. */
  "unparsed-frontmatter": {};
  /** A Claude Code skillOverrides entry for a skill not observed on its machine. */
  "dead-override": {};
}

/** Config with every default applied; this is what a Report carries. */
export interface ResolvedConfig {
  /** Days of history read. */
  window: number;
  /** Days of usage history kept, when `loadsheet usage --days` set them; absent, usage keeps every day the machines have a record of. */
  usageWindow?: number;
  /** Only these harness ids were read, when set. */
  harnesses?: string[];
  /** The entrypoint filter. */
  via: {
    /** Only sessions from these entrypoints were read, when not empty. */
    include: string[];
    /** Sessions from these entrypoints were skipped. */
    exclude: string[];
  };
  /** Item ids never reported. */
  ignore: string[];
  /** Each rule, whether it runs, and its thresholds. */
  rules: {
    [R in RuleId]: {
      /** Whether the rule runs. */
      enabled: boolean;
    } & RuleOptions[R];
  };
}

/** One piece of context on a harness's sheet, aggregated over machines. */
export interface Line {
  /** Its id. */
  item: Id;
  /** Its kind and name. */
  ref: Ref;
  /** Where it is installed; absent when it is no longer installed on any machine read. */
  scope?: Scope;
  /** Where it came from. */
  pack?: string;
  /** What installed it; absent when it is no longer installed on any machine read. */
  managedBy?: ManagedBy;
  /** Machines where it is installed or was seen; empty in pack mode. */
  machines: string[];
  /** Machine-local listing measurements used for fleet projections. Kept out of share links. */
  listings?: {
    /** The machine with this install. */
    machine: string;
    scope: Scope;
    /** The file or folder of this install. */
    path: string;
    /** Characters in the listing. */
    listed: number;
    /** Where it came from. */
    pack?: string;
  }[];
  /** Its file or folder, relative to the home directory or the project; absent when it is no longer installed on any machine read. */
  path?: string;
  /** Its size in characters; body is 0 when it is no longer installed, because nothing is left to measure. */
  chars: Chars;
  /** What it adds to every session's context. */
  tokens: Tokens;
  /** How many sessions it was in. */
  exposure: Exposure;
  /** How often it was invoked. */
  use: Use;
  /** A skill's or subagent's description, the text the harness lists for it; absent for other kinds. A Report shared through loadsheet.dev carries none. */
  description?: string;
}

/** How many sessions a line was in. */
export interface Exposure {
  /** Sessions that listed or loaded it. */
  sessions: number;
  /** Those sessions as a share, 0 to 1, of the harness's sessions. */
  share: number;
  /** Of those sessions, how many listed it without its description. */
  bare: number;
}

/** How often a line was invoked. */
export interface Use {
  /** Times the model invoked it. */
  byModel: number;
  /** Times the user invoked it. */
  byUser: number;
  /** The start day of the last session that invoked it. */
  lastUsed?: Day;
}

/** What one harness loads, line by line. */
export interface Sheet {
  /** The harness id. */
  harness: string;
  /** Its sessions in the window, over all machines. */
  sessions: number;
  /** Tokens a session starts with now: averaged over whole days, newest first, until they hold at least 20 measurements or all 7 recent days are included. When those days have no measurements, uses the whole window; absent when no session reported them. */
  fixedTokens?: Tokens;
  /** The model's context window in tokens: the largest any machine's coverage for this harness reports; absent when none does. */
  contextWindow?: number;
  /** One line per piece of context. */
  lines: Line[];
}

/** One change the user's agent should make. */
export interface Fix {
  /** The machine to change; absent in pack mode, where the change goes to the pack's source. */
  machine?: string;
  /** Harnesses this edit applies to, when recorded per edit rather than only on the finding. */
  harnesses?: string[];
  /** What to do. */
  action: "remove" | "hide-from-model" | "shorten" | "dedupe" | "set";
  /** The file or folder to change, relative to the home directory or the project. */
  path: string;
  /** The exact command, when one exists. */
  run?: string;
  /** For shorten: the installer of a file not made by hand, whose next update replaces it, so the change goes to its source. */
  managedBy?: ManagedBy;
  /** For shorten, with managedBy: the source the installer copies the file from, a plugin name, `owner/repo`, or a fleetrc source. */
  pack?: string;
  /** The key and value to set, for set and hide-from-model. */
  set?: {
    /** The key to set. */
    key: string;
    /** The value to set it to. */
    value: string | number | boolean;
  };
}

/** Something a rule found. */
export interface Finding {
  /** A stable id, `${rule}:${item ?? pack ?? harness}`, then `:${via}` for a finding about one entrypoint. */
  id: string;
  /** The rule that found it: a RuleId, or the id of a rule a newer loadsheet added. */
  rule: string;
  /** How strongly it asks for action. */
  level: Level;
  /** The item it is about; absent for pack-level and harness-level findings such as dead-pack and short-history. */
  item?: Id;
  /** The pack it is about, for dead-pack. */
  pack?: string;
  /** The entrypoint it is about, for cache-ttl. */
  via?: string;
  /** Where it applies; empty in pack mode. */
  where: Where[];
  /** Local frontmatter diagnostics, not edits. Omitted from shared reports. */
  frontmatterFiles?: {
    /** The affected machine; absent in pack mode. */
    machine?: string;
    /** The harness id. */
    harness: string;
    /** The affected file or skill folder. */
    path: string;
    /** Whether the lenient parser could read this copy. */
    status: "lenient" | "invalid";
  }[];
  /** The numbers the rule judged on. */
  evidence: Record<string, number>;
  /** Tokens it would save per session. */
  savesTokens?: Tokens;
  /** Changes that resolve it. */
  fixes: Fix[];
}

/** A machine and harness. */
export interface Where {
  /** The machine's name. */
  machine: string;
  /** The harness id. */
  harness: string;
}

/** A rule that did not run on a harness, and why. */
export interface Skipped {
  /** The rule: a RuleId, or the id of a rule a newer loadsheet added. */
  rule: string;
  /** The harness id. */
  harness: string;
  /** missing-signal: the harness does not provide a signal the rule needs; not-enough-data: too few sessions. */
  reason: "missing-signal" | "not-enough-data";
  /** The signals it needs and the harness does not provide. */
  missing?: Signal[];
}

/** A machine a Report read from. */
export interface Machine {
  /** The machine's name. */
  name: string;
  /** Whether its Scan was read. */
  reachable: boolean;
  /** When it was scanned. */
  scannedAt?: string;
  /** Why it could not be read. */
  error?: string;
}

/** What loadsheet found: one sheet per harness and the findings, with no text but thread titles. */
export interface Report {
  /** The schema version, 1. */
  schema: 1;
  /** The tool and version that wrote it, such as loadsheet@0.0.1. */
  tool: string;
  /** When it was generated, as an ISO 8601 timestamp. */
  generatedAt: string;
  /** local: this machine; fleet: several machines; pack: a public pack, without usage. */
  mode: "local" | "fleet" | "pack";
  /** In pack mode, the directory name or GitHub URL read. */
  source?: string;
  /** The machines read; empty in pack mode. */
  machines: Machine[];
  /** The first and last day it covers, inclusive. */
  window: [Day, Day];
  /** The config it ran with. */
  config: ResolvedConfig;
  /** What each harness on each machine could tell; empty in pack mode. */
  coverage: Coverage[];
  /** One sheet per harness, aggregated over machines. */
  sheet: Sheet[];
  /** What the rules found. */
  findings: Finding[];
  /** Rules that did not run, per harness. */
  skipped: Skipped[];
  /** Sessions and tokens per project, summed over machines and filtered by harness and entrypoint as the sheets are, on every day the Scans hold or the last `config.usageWindow` days; absent when no machine reports them, and from a Report shared through loadsheet.dev. */
  usage?: Usage;
}
