// What a harness adapter is written against. This entry is isomorphic: the Node readers live in `@loadsheet/kit/node`.
import type { Day, Grade, Id, Item, Settings, Signal, Thread } from "@loadsheet/schema";

import type { WakeKind } from "./tone.ts";

export {
  ACTIVE_GAP_SECONDS,
  activeGap,
  isRecord,
  lengthsPassed,
  memoryFiles,
  requestHours,
  sha256,
  threadHash,
  threadTitle,
  TITLE_CHARS,
  toolName,
} from "./helpers.ts";

export {
  byAgent,
  promptTone,
  viaHost,
  WAKE_KINDS,
  wakeKind,
  writtenBy,
  type PromptAuthor,
  type PromptTone,
  type WakeKind,
} from "./tone.ts";

/** A read-only set of text files, keyed by POSIX path relative to their root. */
export interface Files {
  /** What the files are called: `owner/repo` for a GitHub pack, the directory's name for a folder. */
  readonly name?: string;
  /** Every file's path, sorted. */
  readonly paths: readonly string[];
  /** A file's text; undefined when it is not in the set or is too large to read. */
  text(path: string): Promise<string | undefined>;
  /**
   * Whether a file or folder is at `path`: on disk for files read from it, even outside the set,
   * and in the set for files held in memory.
   */
  exists(path: string): Promise<boolean>;
  /** On-disk size, including for files too large to read. */
  size?(path: string): Promise<number | undefined>;
  /**
   * When a file last changed, in epoch milliseconds; undefined when it is not in the set or its
   * time is unknown. Absent for files with no times, such as a downloaded pack.
   */
  modified?(path: string): Promise<number | undefined>;
  /** Whether a globbed source path can be reached without links below the glob's fixed root. */
  isDirect?(path: string): Promise<boolean | undefined>;
  /**
   * `work(text)`, worked out once per text for every harness of one scan. `work` depends on its
   * text alone, and nobody changes what it returns. Absent where no scan shares the files.
   */
  once?<T>(work: (text: string) => T, text: string): T;
}

/** `work(text)`, shared with the scan's other harnesses when `files` are a scan's. */
export const once = <T>(files: Files, work: (text: string) => T, text: string): T =>
  files.once ? files.once(work, text) : work(text);

/** What every Fact carries: the session it is about, the way a Scan's cells are keyed. */
interface FactOfSession {
  /** The UTC day the session started. */
  readonly day: Day;
  /** The entrypoint or originator that started the session, such as `cli`. */
  readonly via: string;
}

/** A session started. Once per session. */
export interface SessionFact extends FactOfSession {
  readonly type: "session";
  /** The harness version that ran it, when the transcript says. */
  readonly version?: string;
}

/** The input tokens of the session's first request: what it started with. At most once per session. */
export interface TokensFact extends FactOfSession {
  readonly type: "tokens";
  readonly tokens: number;
  /**
   * The thread, as `threadHash` gives it, the project and when the request was made, in whole
   * seconds since the epoch. With all three, the request is the thread's first turn: Tally-only.
   */
  readonly threadId?: string;
  readonly project?: string;
  readonly at?: number;
}

/** The context window, in tokens, of the model the session ran. At most once per session. */
export interface WindowFact extends FactOfSession {
  readonly type: "window";
  readonly tokens: number;
}

/** The session listed an item (skill, mcp, subagent) or loaded it (instructions). At most once per session and item. */
export interface ListedFact extends FactOfSession {
  readonly type: "listed";
  readonly item: Id;
  /** Characters it put in the session's context. */
  readonly chars: number;
  /** Whether it was listed without its description. */
  readonly bare: boolean;
}

/** The session invoked an item. Once per invocation. */
export interface UsedFact extends FactOfSession {
  readonly type: "used";
  readonly item: Id;
  readonly by: "model" | "user";
}

/** What a usage Fact carries besides its session: the project and the conversation it is about. */
interface FactOfThread extends FactOfSession {
  /**
   * The project: `owner/repo` when the transcript says, else the working directory as the Files
   * keys paths (`~/...` under the home directory, absolute elsewhere), or `unknown`. kit resolves a
   * folder to its repository when it builds the Scan.
   */
  readonly project: string;
  /** Whether the main conversation or a subagent's said it. */
  readonly thread: Thread;
}

/** A conversation started: a session's main one, or one subagent's. Once per conversation. */
export interface UsageSessionFact extends FactOfThread {
  readonly type: "usage-session";
}

/**
 * A conversation compacted its context. Once per compaction, keyed by the day its session
 * started; `first` is true on the conversation's first compaction only.
 */
export interface CompactionFact extends FactOfThread {
  readonly type: "compaction";
  /** Whether the user asked for it. */
  readonly manual: boolean;
  readonly first: boolean;
  /** The thread and the subagent that compacted, as on `UsageTokensFact`, when the parser knows them. */
  readonly threadId?: string;
  readonly agent?: string;
}

/**
 * Tokens of model requests. `day` is the UTC day of the requests, not of the session's start. Once
 * per request, or once per several requests summed (`requests`, default 1). The splits are parts:
 * `reasoning` of `output`, `cacheWrite5m`, `cacheWrite1h` and `cacheRewrite` of `cacheWrite`.
 * `unsplit` is its own part of the total, beside input, output and the cache.
 */
export interface UsageTokensFact extends FactOfThread {
  readonly type: "usage-tokens";
  /** The model, as the harness names it. */
  readonly model: string;
  readonly requests?: number;
  /** Input tokens neither read from nor written to the prompt cache. */
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  /** Cache-write tokens of a request 5 to 60 minutes after the previous one of its conversation. */
  readonly cacheRewrite: number;
  /** Tokens whose split is unknown, such as a thread's total alone; counted in no other counter. */
  readonly unsplit?: number;
  /** Seconds of work before these requests, as `activeGap` counts them. */
  readonly activeSeconds?: number;
  /** The thread the requests belong to, as `threadHash` gives it; a subagent's is its parent's. */
  readonly threadId?: string;
  /** A subagent's own conversation, as `threadHash` gives it; absent for the main conversation. */
  readonly agent?: string;
  /**
   * When the request was made, in whole seconds since the epoch. With `threadId`, it adds the
   * requests to the thread's activity runs.
   */
  readonly at?: number;
  /** With `at`: the request is the thread's own, but kept off its activity runs and spend. */
  readonly offTimeline?: true;
  /**
   * When the user's prompt that started the turn was written, in whole seconds since the epoch;
   * 0 before the first one. Only the main conversation of a harness that records its prompts
   * says it; a main conversation without it has unknown turns. Runs join only within one turn.
   */
  readonly since?: number;
}

/**
 * A subagent's type and the subagent that opened it, as the conversation that started it names
 * them. For each of the two, the latest one read wins.
 */
export interface UsageAgentFact {
  readonly type: "usage-agent";
  /** The thread its requests count in, the root of its tree, as `threadHash` gives it. */
  readonly threadId: string;
  /** The subagent's own conversation, as `threadHash` gives it. */
  readonly agent: string;
  /** A plain name, such as `Explore`; absent when the source names none. */
  readonly agentType?: string;
  /**
   * The subagent that opened it, as its own `agent`; absent when the thread itself did. With it a
   * reader rebuilds the tree of a thread's subagents, and each one's depth.
   */
  readonly parent?: string;
}

/**
 * A thread's title, as the harness or the host names it: the latest one read wins. It is one
 * line, at most `TITLE_CHARS` characters; `threadTitle` makes one.
 */
export interface UsageTitleFact {
  readonly type: "usage-title";
  /** The thread, as `threadHash` gives it. */
  readonly threadId: string;
  readonly title: string;
}

/**
 * The host thread a session belongs to, and the host thread that opened it. A host thread holds one
 * session per provider thread, and a delegated child is a thread of its own, so a parent and its
 * children are joined by `thread` and `opener`, not by session. Never in a Scan or the cache.
 */
export interface UsageLineageFact {
  readonly type: "usage-lineage";
  /** The session, as `threadHash` gives its native id: the key of its tokens. */
  readonly threadId: string;
  /** The host thread, as `threadHash` gives its id: the same for each session of the thread. */
  readonly thread: string;
  /** The host thread's title, cut as a Scan cuts one (`threadTitle`). */
  readonly title?: string;
  /** The host thread that opened it, as `threadHash` gives its id; absent when the host records none. */
  readonly opener?: string;
  /** How it was opened, with `opener`: a delegate, a copy of the opener's conversation, or another relation. */
  readonly relation?: "subagent" | "fork" | "other";
}

/**
 * Turns of a conversation, keyed by the UTC day each turn started, not of the session's start. A turn is one prompt and the work
 * the agent did for it. Each counter defaults to 0, so a parser can say a turn started, then add
 * its duration or tool calls as it reads them: `timed` and `durationMs` once the turn's length is
 * known, `interrupted` when the user stopped it, `withSubagents` the first time it starts one.
 */
export interface UsageTurnFact extends FactOfThread {
  readonly type: "usage-turn";
  readonly turns?: number;
  readonly interrupted?: number;
  readonly timed?: number;
  readonly durationMs?: number;
  readonly toolCalls?: number;
  readonly withSubagents?: number;
  /** The indexes into `TURN_LENGTH_SECONDS` of the lengths the turn ran past with this Fact, as `lengthsPassed` gives them. */
  readonly longer?: readonly number[];
  /** Set on the Fact that starts a turn: 1 when the user wrote its prompt, not an agent (`byAgent`). */
  readonly spoke?: number;
  /** Set on the Fact that starts a turn the user spoke, from `promptTone` of its prompt: 1 when it is true. */
  readonly yelled?: number;
  readonly shouted?: number;
  readonly swore?: number;
  readonly thanked?: number;
}

/** A conversation's first prompt the user wrote, not an agent. At most once per conversation, keyed by the day its session started. */
export interface UsageSpokeFact extends FactOfThread {
  readonly type: "usage-spoke";
}

/** A conversation's first prompt where the user yelled. At most once per conversation, keyed by the day its session started. */
export interface UsageYelledFact extends FactOfThread {
  readonly type: "usage-yelled";
}

/** Activity in one UTC hour: model requests made and turns started in it. Counters default to 0. */
export interface UsageHourFact {
  readonly type: "usage-hour";
  /** The UTC day of the activity, not of the session's start. */
  readonly day: Day;
  /** The UTC hour, 0 to 23. */
  readonly hour: number;
  readonly thread: Thread;
  readonly requests?: number;
  readonly turns?: number;
  /** Seconds of work in the hour, as `activeGap` counts them for its requests. */
  readonly activeSeconds?: number;
}

/** Calls of one tool (`calls`, default 1), on the UTC day they were made. `tool` is a `toolName`. */
export interface UsageToolFact {
  readonly type: "usage-tool";
  readonly day: Day;
  readonly thread: Thread;
  readonly tool: string;
  readonly calls?: number;
  /** Calls of the tool that returned an error; a fact with `calls: 0` only adds these, to the thread's tool cell. */
  readonly errors?: number;
  /** What the thread's tool cell names instead of `tool`: `mcp:<server>/<tool>` for a verified server's tool. Never in the Scan. */
  readonly threadTool?: string;
  /** On a `calls: 0` fact, the `threadTool` a call of `tool` turned out to have: the thread's tool cell moves the call to it. */
  readonly named?: string;
  readonly unattributedMcp?: number;
  /** The thread the call belongs to and the subagent that made it, as on `UsageTokensFact`. */
  readonly threadId?: string;
  readonly agent?: string;
}

/** Invocations of one skill (`calls`, default 1) by the model or the user. `item` is `skill:<name>`. */
export interface UsageSkillFact extends FactOfThread {
  readonly type: "usage-skill";
  readonly item: Id;
  readonly calls?: number;
}

/**
 * A reading of a rate-limit window, or the limit being reached (`reached`, default 0), on the UTC
 * day it was read. `windowMinutes` is 0 when the harness does not say the window's length. It is a
 * gauge: the reading with the later `at` wins.
 */
export interface UsageLimitFact {
  readonly type: "usage-limit";
  readonly day: Day;
  readonly windowMinutes: number;
  /** The share of the window used, in percent. */
  readonly usedPercent?: number;
  /** When it was read, in seconds since the epoch, with millisecond precision. */
  readonly at?: number;
  /** When the window resets, in seconds since the epoch. */
  readonly resetsAt?: number;
  readonly reached?: number;
}

/**
 * One pull request an agent opened, once, under the agent that first linked it. `day` is the day it
 * was opened. `mergeSeconds` is its time from opening to merging when it was merged. `stale` marks
 * an open one whose state was last seen more than 7 days ago. The commit counters are given only
 * when GitHub answered for it, which makes it `checked`.
 */
export interface UsagePullFact {
  readonly type: "usage-pull";
  readonly day: Day;
  readonly via: string;
  /** The repository, `owner/repo`. */
  readonly project: string;
  readonly model: string;
  readonly state: "open" | "merged" | "closed";
  readonly stale?: boolean;
  readonly mergeSeconds?: number;
  readonly commits?: number;
  readonly commitsAfterOpen?: number;
  /**
   * The thread that linked it, as `threadHash` gives it, and when, in seconds since the epoch:
   * the thread's native session for a Claude Code or Codex thread, the host's own otherwise.
   * Tally-only, so pulls join to the thread's tokens.
   */
  readonly threadId?: string;
  readonly linkedAt?: number;
}

/** One turn that a notification its harness wrote started, not the user. Once per such turn. */
export interface UsageWakeFact extends FactOfThread {
  readonly type: "usage-wake";
  readonly kind: WakeKind;
  /** The thread, as `threadHash` gives it. */
  readonly threadId: string;
}

/**
 * What one transcript line says, in names, days, counters and thread titles only: no other text,
 * no session id unhashed, no path. A Scan is a sum over Facts: `session` and `tokens` fill a SessionCell and the Coverage,
 * `window` the Coverage's context window, `listed` and `used` fill the Cell of their item, and the
 * `usage-*` and `compaction` Facts fill the Scan's usage. Every one is counted where it is read, so
 * a transcript read in two parts sums to the same as one read whole; `usage-limit` is the one
 * gauge, and merges by its reading's time instead.
 */
export type Fact =
  | SessionFact
  | TokensFact
  | WindowFact
  | ListedFact
  | UsedFact
  | UsageSessionFact
  | CompactionFact
  | UsageSpokeFact
  | UsageYelledFact
  | UsageTokensFact
  | UsageTurnFact
  | UsageHourFact
  | UsageToolFact
  | UsageSkillFact
  | UsageLimitFact
  | UsageTitleFact
  | UsagePullFact
  | UsageLineageFact
  | UsageAgentFact
  | UsageWakeFact;

/**
 * One transcript line's bytes, before they are decoded: a view the reader points at each line in
 * turn, so it is valid only during the call it is passed to.
 */
export interface LineBytes {
  /** Bytes in the line, without its newline or carriage return. */
  readonly length: number;
  /** The bytes themselves, to read a few of them without making a string. */
  readonly bytes: Uint8Array;
  /** Whether the line's bytes contain the UTF-8 bytes of `ascii`. */
  includes(ascii: string): boolean;
  /** Bytes `start` to `end` (default the line's end) as latin1: one character per byte. */
  slice(start: number, end?: number): string;
}

/** How a child transcript reads verified names from its parent. Collected names may be cached. */
export interface TranscriptParent {
  path(child: string): string | undefined;
  readonly markers: readonly [string, ...string[]];
  collect(line: string, names: Set<string>): void;
}

/** How a harness's transcript lines become Facts for `readTranscript` in `@loadsheet/kit/node`. */
export interface TranscriptFormat<State> {
  /** Whether to enter a child directory. Its parent is at depth zero for a transcript root. */
  readonly shouldDescend?: (name: string, depth: number) => boolean;
  /** A line that contains none of these byte strings is skipped before it is decoded. */
  readonly markers: readonly [string, ...string[]];
  /**
   * What `parse` remembers within one transcript, such as the session's day and whether its
   * listing was counted. It is saved in the cache between runs, so it is plain JSON data and
   * holds nothing a Scan may not hold.
   */
  initial(): State;
  /** Skip the copy only when each initial() call owns all mutable state, including nested objects. */
  readonly freshInitialState?: boolean;
  /** Copies state for a provisional tail, including any metadata held only in memory. */
  forkState?(state: State): State;
  /** False if reading more lines requires replaying the transcript. */
  canResume?(state: State): boolean;
  /**
   * True only when `parse` would return no Facts and leave `state` unchanged. Called before the
   * marker test and before the line is decoded, so it saves both on lines that cannot matter.
   */
  skip?(line: LineBytes, state: State): boolean;
  /**
   * Reads a line `skip` and the markers kept from its bytes alone: `parse`'s Facts, with `state`
   * changed as `parse` would change it, or undefined, with `state` untouched, to have the line
   * decoded and parsed. Not called for a file's unterminated last line.
   */
  quick?(line: LineBytes, state: State): readonly Fact[] | undefined;
  /**
   * May mutate `state`. A throw fails the whole read, so catch malformed lines inside. `place` is
   * the machine's, for writing a working directory the way the Files keys paths; nothing of it
   * goes into `state`. kit's readers always pass it; a test may leave it out.
   */
  parse(line: string, state: State, place?: Place, parentNames?: ParentNames): readonly Fact[];
  /** Facts for the current end of the log. Must not mutate state; recomputed rather than cached. */
  provisional?(state: State): readonly Fact[];
  /** Verified names a child can inherit from the main transcript of its session. */
  readonly parent?: TranscriptParent;
  /** Resolve provisional thread attribution against the hashed ids of the listed transcripts. */
  threadFallback?(
    state: State,
    listed: ReadonlySet<string>,
  ): { from: string; to: string } | undefined;
  /** Optional metadata read independently of transcript caching. */
  readonly sidecar?: {
    path(transcript: string): string | undefined;
    fact(transcript: string, text: string): UsageAgentFact | undefined;
  };
}

/**
 * The names a parent gives, to look up only: kit notes each answer, and keeps what it read of a
 * child until the parent answers one of them differently.
 */
export type ParentNames = Pick<ReadonlySet<string>, "has">;

/** Where things are on one machine. A harness derives its own paths from it and reads nothing. */
export interface Place {
  /** The user's home directory, absolute. */
  readonly home: string;
  /** The environment, for variables that move a harness's home, such as `CLAUDE_CONFIG_DIR`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The working directory, absolute, for a harness that takes a relative variable under it; home when absent. */
  readonly cwd?: string;
  /** Path syntax for agent locations, to distinguish a Windows `//server/share` from a POSIX `//` path. */
  readonly pathStyle?: "win32" | "posix";
  readonly gitWorktree?: string;
  readonly gitMainWorktree?: string;
}

/**
 * A usage Fact a session store read. It is about the store's harness, or, with `harness`, about
 * another one, as when the host's database holds the sessions of an agent it drives. A store says
 * only usage: its sessions never count as a harness's SessionCells.
 */
export type StoreFact = (
  | UsageSessionFact
  | CompactionFact
  | UsageTokensFact
  | UsageTurnFact
  | UsageHourFact
  | UsageTitleFact
  | UsagePullFact
  | UsageLineageFact
) & {
  readonly harness?: string;
};

/**
 * A file a harness names by version, such as Codex's `state_5.sqlite`: kit lists `dir` and takes
 * the file whose name matches `pattern` with the highest number in its first capture group.
 */
export interface VersionedFile {
  /** The folder, absolute. */
  readonly dir: string;
  /** A whole file name, with the version as its first capture group: `/^state_(\d+)\.sqlite$/`. */
  readonly pattern: RegExp;
}

/**
 * A local JSON file whose contents a SQLite store's query reads through a bound parameter, such as
 * a cache another tool keeps of usage it read. kit reads and parses the file, or hands its bytes
 * to `open`; `read` turns the document into the value bound, as JSON, to `param`. A missing or
 * unparsable file binds `[]`, so the database alone still counts.
 */
export interface StoreInput {
  /** The parameter the query names it by, such as `$scanCache`. */
  readonly param: `$${string}`;
  /** The file, absolute, or the newest of the files a folder holds by version. */
  path(place: Place): string | VersionedFile;
  /**
   * The document from the file's bytes, in place of `JSON.parse`: for a file too large to parse
   * whole, whose `read` needs only part of it. kit runs it once per file in a scan, shared by every
   * input with the same `open`; throwing counts as a file it cannot parse. Pure, like `read`.
   */
  readonly open?: (bytes: Uint8Array) => unknown;
  /**
   * The value to bind, from the parsed or opened document; pure, so it runs anywhere. `native`
   * holds the ids kit binds as `$native`, for skipping what the transcripts count. Like
   * `$native`, it may hold ids, which stay in memory and in the query. The document is shared by every store of the scan
   * that reads the file, so `read` leaves it as it is. A file that is not there binds `[]`; one
   * kit cannot read or parse, or that `read` throws on, such as a version it does not know, binds
   * `[]` and lists the store as unread.
   */
  read(document: unknown, native: ReadonlySet<string>): unknown;
  /** Facts from the reduced input when the database cannot supply rows, with driver labels by id. */
  fallback?(
    value: unknown,
    place: Place,
    sinceMs: number,
    driven: ReadonlyMap<string, string>,
  ): StoreFact[];
}

/** One row of a store's SELECT, by column name. */
export type StoreRow = Readonly<Record<string, number | bigint | string | null | Uint8Array>>;

interface StoreIdentity {
  /** Its name in `Coverage.unread`, such as `opencode.db`: never a path. */
  readonly name: string;
  /** Unique within a harness in the worker's store lookup. Defaults to `name`. */
  readonly id?: string;
}

/**
 * A SQLite database a harness keeps its sessions in. kit opens it read-only, creating no file
 * beside it, runs `query` once and passes the rows to `facts`. A database it cannot open or
 * query is listed in the Coverage's `unread`; one that does not exist is not.
 */
export interface SqliteStore extends StoreIdentity {
  readonly kind: "sqlite";
  /** The database file, absolute, or the newest of the files a folder holds by version. */
  path(place: Place): string | VersionedFile;
  /**
   * One SELECT. Unless `since` is `none`, `$since` is bound to the usage window's first instant,
   * as epoch milliseconds or an ISO 8601 timestamp. When the store names a `native` harness, `$native` is bound to a
   * JSON array of ids for `json_each($native)`. It selects numbers, model names, folders, thread
   * ids and titles only: a message or payload stays in SQLite, so `json_extract` the one field
   * needed. `facts` hashes a thread id with `threadHash` and keeps a title through `threadTitle`.
   */
  readonly query: string;
  readonly since: "ms" | "iso" | "none";
  /**
   * The harness whose sessions the store also holds copies of. kit binds `$native` to the ids
   * (`MachineReader.sessionId`) of that harness's transcripts this scan read, so the query
   * can skip the sessions those files count. The ids stay in memory and in the query.
   */
  readonly native?: string;
  /**
   * The harnesses whose sessions the store fills in where their transcripts are gone. Its Facts
   * about one of them count only when this scan listed that harness's transcripts, since only
   * then does `$native` name every session they count.
   */
  readonly supplies?: readonly string[];
  /**
   * The harness whose sessions in the store a `SessionDriver` may have driven. kit binds `$driven`
   * to a JSON array of `{ "id", "via" }`, one per id of a session a driver recorded for it, so the
   * query can credit those rows to the driver. The ids stay in memory and in the query.
   */
  readonly driven?: string;
  /** JSON files the query reads as parameters of their own. */
  readonly inputs?: readonly StoreInput[];
  /**
   * It only names or links threads: one it cannot read, such as a database without the column, leaves no
   * usage incomplete, so no Coverage lists it as unread.
   */
  readonly titles?: true;
  /** The rows as Facts; a project is keyed as the Files keys paths, through `place`. */
  facts(rows: readonly StoreRow[], place: Place): StoreFact[];
}

/** One session's folder in a FolderStore: the JSON files kit read from it. */
export interface StoreFolder {
  /** The folder's path below the store's root, as it is spelled on the disk. */
  readonly folder: string;
  /** Each of the store's `files` by name; undefined when missing, unreadable or too large. */
  readonly files: Readonly<Record<string, string | undefined>>;
}

/**
 * A folder holding one folder per session, of small JSON files. kit reads the `files` of each
 * session folder whose first file changed in the window and passes them to `facts`.
 */
export interface FolderStore extends StoreIdentity {
  readonly kind: "folder";
  /** The folder the session folders are under, absolute. */
  root(place: Place): string;
  /** How many folders below the root a session's folder is: 1 for `<root>/<id>`. */
  readonly depth: number;
  /** The files to read in each session folder; the first one's mtime says whether it changed. */
  readonly files: readonly [string, ...string[]];
  facts(session: StoreFolder, place: Place): StoreFact[];
}

/** Where a harness keeps sessions other than JSONL transcripts. */
export type SessionStore = SqliteStore | FolderStore;

/**
 * A session another tool drove, as that tool's record says: the harness that ran it, the ids it
 * goes by, and the via its usage counts under in place of the one its transcript or row gives.
 */
export interface DrivenSession {
  /** The harness that ran it, by loadsheet's id. */
  readonly harness: string;
  /**
   * Its ids as the harness names it: `MachineReader.sessionId` of its main transcript, or the id
   * a store's row has. A transcript whose id is one of them, or starts with one and a `/`, as a
   * Claude Code subagent's does, is the session's.
   */
  readonly ids: readonly string[];
  readonly via: string;
  /**
   * What the record alone says, such as that the session started. They count only for a harness
   * loadsheet reads no transcripts or stores of, which would count the session themselves.
   */
  readonly facts: readonly StoreFact[];
  /** Use these facts if no transcript accounted for these ids, even when a reader exists. */
  readonly fallback?: "missing-transcript";
}

/**
 * A tool that drives other agents and keeps a JSON record of each session, such as Paseo. kit
 * reads every `.json` file `depth` folders below the root and passes its text to `read`. The ids
 * it returns stay in memory: never in a Scan or the cache.
 */
export interface JsonSessionDriver {
  /** Its name in `Coverage.unread`, such as `paseo-agents`: never a path. */
  readonly name: string;
  /** The id its Coverage row takes when it cannot be read. */
  readonly harness: string;
  /** The folder the records are under, absolute. */
  root(place: Place): string;
  /** How many folders below the root a record is: 1 for `<root>/<folder>/<id>.json`. */
  readonly depth: number;
  /** Also read records directly in the root, as Paseo does, preferring the configured depth for matching filenames. */
  readonly includeRoot?: boolean;
  /**
   * A JSON file every record is read with, such as the driver's config: kit reads it once per scan
   * as a store's input, and passes `read`'s value, `[]` when the file is not there, or undefined
   * when it cannot be read or parsed, to each record's `read`.
   */
  readonly input?: Pick<StoreInput, "path" | "open" | "read">;
  /** The session a record's text describes; undefined, or a throw, for one it cannot use. */
  read(text: string, place: Place, input?: unknown): DrivenSession | undefined;
}

/** A driver that records its provider sessions in a read-only SQLite database. */
export interface SqliteSessionDriver {
  readonly kind: "sqlite";
  readonly name: string;
  readonly harness: string;
  path(place: Place): string;
  /** One SELECT, with `$since` bound to the first instant of the usage window as ISO 8601. */
  readonly query: string;
  readRows(rows: readonly StoreRow[], place: Place): readonly DrivenSession[];
}

export type SessionDriver = JsonSessionDriver | SqliteSessionDriver;

/**
 * A folder's repository as a harness remembers it: a project under `prefix`, a path keyed as the
 * Files keys paths, is `project`, an `owner/repo`. The longest matching prefix wins.
 */
export interface ProjectHint {
  readonly prefix: string;
  readonly project: string;
}

/** What a harness keeps on a machine. Paths are absolute and joined with `/`. */
export interface MachineReader<State> {
  /** The harness's home directory and default install probe. */
  home(place: Place): string;
  /** When supplied, require one of these paths for inventory, but not for transcript discovery. */
  installRoots?(place: Place): readonly string[];
  /**
   * The directories and files that hold what is installed for the user. kit reads them into one
   * Files, keyed `~/...` under the home directory and by absolute path elsewhere.
   */
  sources: {
    (place: Place): string[];
    /** Each group lists candidate roots in preference order. Use the first nonempty folder. */
    extraSources?(
      files: Files,
      place: Place,
      children: (dir: string) => Promise<string[]>,
    ): Promise<string[][]>;
    /** Whether to omit assets below a skill in a skills source. */
    stopAtSkillMd?: boolean;
  };
  /**
   * The pieces of context in those files, with paths as the Files keys them. `place` is for telling
   * which key an absolute path in a config file names; nothing of it goes into an Item.
   */
  inventory(
    files: Files,
    place?: Place,
    rejectSkill?: (item: Id, path: string) => void,
  ): Promise<Item[]>;
  /**
   * The model's context window in tokens as the harness's settings in those files give it, for
   * when no session in the window reported one; undefined when they do not say.
   */
  contextWindow?(files: Files, place?: Place): Promise<number | undefined>;
  /**
   * What the harness's settings in those files and `place.env` set, as derived values: never a
   * setting's text or a variable's value. Undefined when it reads none.
   */
  settings?(files: Files, place: Place): Promise<Settings | undefined>;
  /**
   * Which repository a project folder belongs to, as the harness's own files remember it, for a
   * folder that is gone from the disk, such as a deleted worktree.
   */
  projects?(files: Files, place: Place): Promise<ProjectHint[]>;
  /**
   * The directories its session transcripts are under; absent, with `transcripts`, for a harness
   * loadsheet reads the inventory of only. Such a harness has no sessions in a Scan.
   */
  roots?(place: Place): string[];
  /** How its transcript lines become Facts; absent, with `roots`, for an inventory-only harness. */
  readonly transcripts?: TranscriptFormat<State>;
  /**
   * The id of a transcript file under `roots`, for a store that keeps copies of its sessions to
   * skip what the transcripts count (`SqliteStore.native`): a session's main transcript by the
   * session's id as the harness names it, and another file, such as a subagent's, by an id of its
   * own that holds the session's; undefined for a file no store keeps. kit passes the ids to
   * stores only, never to a Scan or the cache.
   */
  sessionId?(path: string): string | undefined;
  /** Its session stores that are not JSONL transcripts, read for usage only. */
  stores?(place: Place): SessionStore[];
}

/** One coding agent loadsheet can read. */
export interface Harness<State = unknown> {
  /** Its id, such as `claude-code`. */
  readonly id: string;
  /** How well its transcripts provide each signal. */
  readonly signals: Record<Signal, Grade>;
  /** The pieces of context in a pack's files. */
  inventory(files: Files): Promise<Item[]>;
  /** How to read it on a machine; absent while only its packs can be read. */
  readonly machine?: MachineReader<State>;
}

/** Declares a harness; it only checks the shape. */
export const defineHarness = <H extends Harness>(harness: H): H => harness;

export * from "./fold.ts";
export * from "./project.ts";
