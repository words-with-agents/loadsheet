// The typed rows `loadsheet usage query` reads: each harness's transcript Tally, as the scan cache
// decodes it, and its installed Items. Never a Report's usage, which keeps the heaviest threads and
// the last days of activity only. A column holds a counter, a day or a name the cache or an Item
// or a local session store already holds.
import type { Cell, Day, Item, SessionCell, Usage } from "@loadsheet/schema";
import { addRuns, addThreads, addUsage, indexAgents, type Keep } from "./table-rows.ts";

/** One harness's transcripts summed: the parts of kit's Tally a query reads. */
export interface TallyPart {
  /** The harness id. */
  harness: string;
  /** What the harness has installed. */
  items: readonly Item[];
  tally: {
    readonly sessions: readonly SessionCell[];
    readonly cells: readonly Cell[];
    readonly usage?: Usage;
    readonly listedSkills?: readonly { readonly day: Day; readonly item: string }[];
    readonly spend?: readonly {
      readonly harness: string;
      readonly id: string;
      readonly via: string;
      readonly agent?: string;
      readonly project: string;
      readonly model: string;
      /** first, last, requests, tokens, context, since, for each run. */
      readonly runs: readonly number[];
    }[];
    readonly threadTokens?: readonly {
      readonly day: Day;
      readonly harness: string;
      readonly id: string;
      readonly agent?: string;
      readonly via: string;
      readonly project: string;
      readonly model: string;
      readonly requests: number;
      readonly input: number;
      readonly output: number;
      readonly reasoning: number;
      readonly cacheRead: number;
      readonly cacheWrite: number;
      readonly cacheWrite5m: number;
      readonly cacheWrite1h: number;
      readonly unsplit: number;
      readonly activeSeconds: number;
      readonly first: number;
      readonly last: number;
    }[];
    readonly threadTools?: readonly {
      readonly day: Day;
      readonly harness: string;
      readonly id: string;
      readonly agent?: string;
      readonly tool: string;
      readonly calls: number;
      readonly errors: number;
    }[];
    readonly threadCompactions?: readonly {
      readonly day: Day;
      readonly harness: string;
      readonly id: string;
      readonly thread: "main" | "subagent";
      readonly agent?: string;
      readonly compactions: number;
      readonly manual: number;
    }[];
    readonly firsts?: readonly {
      readonly day: Day;
      readonly harness: string;
      readonly via: string;
      readonly project: string;
      readonly id: string;
      readonly at: number;
      readonly tokens: number;
    }[];
    readonly wakes?: readonly {
      readonly day: Day;
      readonly harness: string;
      readonly via: string;
      readonly project: string;
      readonly id: string;
      readonly kind: string;
      readonly wakes: number;
    }[];
  };
}

/** One pull request a session store counted, with the hashed thread that linked it. */
export interface StorePull {
  readonly day: Day;
  readonly harness: string;
  readonly via: string;
  readonly project: string;
  readonly model: string;
  readonly state: "open" | "merged" | "closed";
  readonly id?: string;
  readonly linkedAt?: number;
}

/** A session's the host thread and the thread that opened it, all hashes, as a store read them. */
export interface StoreThreadLink {
  readonly harness: string;
  readonly id: string;
  readonly thread: string;
  readonly title?: string;
  readonly opener?: string;
  readonly relation?: "subagent" | "fork" | "other";
}

export type ColumnType = "text" | "integer" | "real";

/** One request or several, summed by day, harness, entrypoint, project, thread and model. */
export interface TokenRow {
  day: Day;
  harness: string;
  via: string;
  /** The project as the transcript has it: `owner/repo`, a folder key such as `~/work/site`, or `unknown`. */
  project: string;
  thread: "main" | "subagent";
  model: string;
  requests: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  unsplit: number;
  activeSeconds: number;
  /** At list prices (`PRICES`); null for a model with none. */
  usd: number | null;
}

/** Conversations started, a session's main one or a subagent's, by day, harness, entrypoint, project and thread. */
export interface ConversationRow {
  day: Day;
  harness: string;
  via: string;
  project: string;
  thread: "main" | "subagent";
  sessions: number;
  compacted: number;
  compactions: number;
  manualCompactions: number;
}

/** Recorded sessions (including subagents where counted), by day, harness and entrypoint. */
export interface SessionRow {
  day: Day;
  harness: string;
  via: string;
  sessions: number;
  /** First-request input tokens, summed over the sessions that reported them. */
  fixedTokens: number;
  /** Sessions that reported them. */
  measured: number;
}

/** Skill invocations, by the model or the user, on the day their session started. */
export interface SkillCallRow {
  day: Day;
  harness: string;
  via: string;
  project: string;
  thread: "main" | "subagent";
  /** `skill:<name>`. */
  item: string;
  calls: number;
}

/** An installed Item of one harness. */
export interface ItemRow {
  harness: string;
  /** `${kind}:${name}`. */
  id: string;
  kind: string;
  name: string;
  scope: string;
  managedBy: string;
  pack: string | null;
  /** Characters every session that lists or loads it pays. */
  listedChars: number;
  /** Characters only a session that invokes it pays. */
  bodyChars: number;
  modelInvocable: number;
  /** For a project's memory index: the files in its memory folder, the index among them; else null. */
  memoryFiles: number | null;
  /** For a measured memory index: its lines; else null. */
  memoryLines: number | null;
  /** For a memory index: its bytes; else null. */
  memoryBytes: number | null;
  /** For a memory index: its folder's memories that look like dated state a month old; else null. */
  memoryStale: number | null;
}

/**
 * One run of a conversation's requests: requests at most `RUN_GAP_SECONDS` apart, within one turn
 * of the main conversation. Times are whole seconds since the epoch.
 */
export interface RunRow {
  /** The UTC day of the run's first request. */
  day: Day;
  harness: string;
  via: string;
  project: string;
  thread: "main" | "subagent";
  /** The thread's key, a hash of its session id; a subagent's is its parent's. */
  id: string;
  /** A subagent's own key, a hash of its id; null for the main conversation. */
  agent: string | null;
  /** The subagent's type, such as `Explore`, when the call that started it said. */
  agentType: string | null;
  /** The key of the subagent that opened this one, as another run's `agent`; null for the main conversation and for a subagent the thread itself opened. */
  parent: string | null;
  model: string;
  first: number;
  last: number;
  requests: number;
  /** Input, output and cache tokens. */
  tokens: number;
  /** Input and cache tokens: the prompts' size, summed over the requests. */
  context: number;
  /**
   * When the user's prompt that started the turn was written, 0 before any; null for a subagent's
   * run, and for a harness that records no prompts, whose turns are unknown.
   */
  since: number | null;
}

/**
 * One conversation's tokens on one day, by project and model, from the requests that name their
 * thread: what `loadsheet usage thread` reads.
 */
export interface ThreadTokenRow {
  /** The UTC day of the requests. */
  day: Day;
  harness: string;
  via: string;
  project: string;
  thread: "main" | "subagent";
  /** The thread's key, a hash of its session id; a subagent's is its parent's. */
  id: string;
  /** A subagent's own key, a hash of its id; null for the main conversation. */
  agent: string | null;
  /** The subagent's type, such as `Explore`, when the call that started it said. */
  agentType: string | null;
  /** The key of the subagent that opened this one; null for the main conversation and for a subagent the thread itself opened. */
  parent: string | null;
  model: string;
  requests: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  unsplit: number;
  activeSeconds: number;
  /** The day's first and last request, in whole seconds since the epoch. */
  first: number;
  last: number;
  /** At list prices (`PRICES`); null for a model with none. */
  usd: number | null;
}

/** Calls of one tool by one conversation on one day, and how many returned an error. `tool` is a built-in tool's name, `mcp:<server>/<tool>` for a verified server's tool, or `mcp:<server>`. */
export interface ThreadToolRow {
  day: Day;
  harness: string;
  id: string;
  /** A subagent's own key; null for the main conversation. */
  agent: string | null;
  tool: string;
  calls: number;
  errors: number;
}

/** Compactions of one conversation on one day, and how many the user asked for. */
export interface ThreadCompactionRow {
  day: Day;
  harness: string;
  id: string;
  thread: "main" | "subagent";
  /** A subagent's own key, when known. */
  agent: string | null;
  compactions: number;
  manual: number;
}

/**
 * A session's the host thread and the host thread that opened it, in hash space: `id` is a
 * `thread_tokens.id`, `thread` the hash of the host thread, which every session of it shares, `title` its title, and
 * `opener` the `thread` of the thread that opened this one. Only the host's own threads have one.
 */
export interface ThreadLinkRow {
  harness: string;
  id: string;
  thread: string;
  /** the host's title of the thread, cut to 120 characters. */
  title: string | null;
  opener: string | null;
  /** `subagent` for a delegate, `fork` for a copy of the opener's conversation, else `other`. */
  relation: string | null;
}

/** A thread's title, as its harness names it, cut to 120 characters. */
export interface TitleRow {
  harness: string;
  id: string;
  title: string;
}

/** One main thread's first request. */
export interface FirstTurnRow {
  day: Day;
  harness: string;
  via: string;
  project: string;
  id: string;
  /** Whole seconds since the epoch. */
  at: number;
  /** `at` as UTC, to the minute: `2026-11-30T18:04Z`. */
  time: string;
  /** Input, cache read and cache write tokens. */
  tokens: number;
}

/** Turns a notification its harness wrote started, by day, thread and kind. */
export interface WakeRow {
  day: Day;
  harness: string;
  via: string;
  project: string;
  id: string;
  /** One of kit's `WAKE_KINDS`: pull, schedule, agent, relay, delegate, task, cancelled. */
  kind: string;
  wakes: number;
}

/** One pull request an agent opened, by the day it was opened, with the thread that linked it. */
export interface PullLinkRow {
  day: Day;
  /** The harness of the thread that linked it. */
  harness: string;
  via: string;
  project: string;
  model: string;
  state: string;
  /** The linking thread's key, as `runs.id` has it; null when the store did not say. */
  thread: string | null;
  /** When it was linked, in whole seconds since the epoch. */
  linkedAt: number | null;
}

export interface QueryTables {
  tokens: TokenRow[];
  conversations: ConversationRow[];
  sessions: SessionRow[];
  skillCalls: SkillCallRow[];
  items: ItemRow[];
  runs: RunRow[];
  firstTurns: FirstTurnRow[];
  wakes: WakeRow[];
  pulls: PullLinkRow[];
  threadTokens: ThreadTokenRow[];
  threadTools: ThreadToolRow[];
  threadCompactions: ThreadCompactionRow[];
  threadLinks: ThreadLinkRow[];
  titles: TitleRow[];
}

const TOKEN_COLUMNS = {
  day: "text",
  harness: "text",
  via: "text",
  project: "text",
  thread: "text",
  model: "text",
  requests: "integer",
  input: "integer",
  output: "integer",
  reasoning: "integer",
  cacheRead: "integer",
  cacheWrite: "integer",
  cacheWrite5m: "integer",
  cacheWrite1h: "integer",
  unsplit: "integer",
  activeSeconds: "integer",
  usd: "real",
} as const satisfies Record<keyof TokenRow, ColumnType>;

const CONVERSATION_COLUMNS = {
  day: "text",
  harness: "text",
  via: "text",
  project: "text",
  thread: "text",
  sessions: "integer",
  compacted: "integer",
  compactions: "integer",
  manualCompactions: "integer",
} as const satisfies Record<keyof ConversationRow, ColumnType>;

const SESSION_COLUMNS = {
  day: "text",
  harness: "text",
  via: "text",
  sessions: "integer",
  fixedTokens: "integer",
  measured: "integer",
} as const satisfies Record<keyof SessionRow, ColumnType>;

const SKILL_CALL_COLUMNS = {
  day: "text",
  harness: "text",
  via: "text",
  project: "text",
  thread: "text",
  item: "text",
  calls: "integer",
} as const satisfies Record<keyof SkillCallRow, ColumnType>;

const ITEM_COLUMNS = {
  harness: "text",
  id: "text",
  kind: "text",
  name: "text",
  scope: "text",
  managedBy: "text",
  pack: "text",
  listedChars: "integer",
  bodyChars: "integer",
  modelInvocable: "integer",
  memoryFiles: "integer",
  memoryLines: "integer",
  memoryBytes: "integer",
  memoryStale: "integer",
} as const satisfies Record<keyof ItemRow, ColumnType>;

const RUN_COLUMNS = {
  day: "text",
  harness: "text",
  via: "text",
  project: "text",
  thread: "text",
  id: "text",
  agent: "text",
  agentType: "text",
  parent: "text",
  model: "text",
  first: "integer",
  last: "integer",
  requests: "integer",
  tokens: "integer",
  context: "integer",
  since: "integer",
} as const satisfies Record<keyof RunRow, ColumnType>;

const FIRST_TURN_COLUMNS = {
  day: "text",
  harness: "text",
  via: "text",
  project: "text",
  id: "text",
  at: "integer",
  time: "text",
  tokens: "integer",
} as const satisfies Record<keyof FirstTurnRow, ColumnType>;

const WAKE_COLUMNS = {
  day: "text",
  harness: "text",
  via: "text",
  project: "text",
  id: "text",
  kind: "text",
  wakes: "integer",
} as const satisfies Record<keyof WakeRow, ColumnType>;

const PULL_COLUMNS = {
  day: "text",
  harness: "text",
  via: "text",
  project: "text",
  model: "text",
  state: "text",
  thread: "text",
  linkedAt: "integer",
} as const satisfies Record<keyof PullLinkRow, ColumnType>;

const THREAD_TOKEN_COLUMNS = {
  day: "text",
  harness: "text",
  via: "text",
  project: "text",
  thread: "text",
  id: "text",
  agent: "text",
  agentType: "text",
  parent: "text",
  model: "text",
  requests: "integer",
  input: "integer",
  output: "integer",
  reasoning: "integer",
  cacheRead: "integer",
  cacheWrite: "integer",
  cacheWrite5m: "integer",
  cacheWrite1h: "integer",
  unsplit: "integer",
  activeSeconds: "integer",
  first: "integer",
  last: "integer",
  usd: "real",
} as const satisfies Record<keyof ThreadTokenRow, ColumnType>;

const THREAD_TOOL_COLUMNS = {
  day: "text",
  harness: "text",
  id: "text",
  agent: "text",
  tool: "text",
  calls: "integer",
  errors: "integer",
} as const satisfies Record<keyof ThreadToolRow, ColumnType>;

const THREAD_COMPACTION_COLUMNS = {
  day: "text",
  harness: "text",
  id: "text",
  thread: "text",
  agent: "text",
  compactions: "integer",
  manual: "integer",
} as const satisfies Record<keyof ThreadCompactionRow, ColumnType>;

const THREAD_LINK_COLUMNS = {
  harness: "text",
  id: "text",
  thread: "text",
  title: "text",
  opener: "text",
  relation: "text",
} as const satisfies Record<keyof ThreadLinkRow, ColumnType>;

const TITLE_COLUMNS = {
  harness: "text",
  id: "text",
  title: "text",
} as const satisfies Record<keyof TitleRow, ColumnType>;

/** Each table's SQL name, its key in `QueryTables`, and its columns in order. */
export const QUERY_TABLES = [
  { name: "tokens", key: "tokens", columns: TOKEN_COLUMNS },
  { name: "conversations", key: "conversations", columns: CONVERSATION_COLUMNS },
  { name: "sessions", key: "sessions", columns: SESSION_COLUMNS },
  { name: "skill_calls", key: "skillCalls", columns: SKILL_CALL_COLUMNS },
  { name: "items", key: "items", columns: ITEM_COLUMNS },
  { name: "runs", key: "runs", columns: RUN_COLUMNS },
  { name: "first_turns", key: "firstTurns", columns: FIRST_TURN_COLUMNS },
  { name: "wakes", key: "wakes", columns: WAKE_COLUMNS },
  { name: "pulls", key: "pulls", columns: PULL_COLUMNS },
  { name: "thread_tokens", key: "threadTokens", columns: THREAD_TOKEN_COLUMNS },
  { name: "thread_tools", key: "threadTools", columns: THREAD_TOOL_COLUMNS },
  { name: "thread_compactions", key: "threadCompactions", columns: THREAD_COMPACTION_COLUMNS },
  { name: "thread_links", key: "threadLinks", columns: THREAD_LINK_COLUMNS },
  { name: "titles", key: "titles", columns: TITLE_COLUMNS },
] as const satisfies readonly {
  name: string;
  key: keyof QueryTables;
  columns: Record<string, ColumnType>;
}[];

/** The days, and optionally the harnesses, the tables keep. */
export interface TableRange {
  since: Day;
  until: Day;
  harnesses?: readonly string[];
  includeAllThreadLinks?: boolean;
}

/**
 * The rows of every table from each harness's Tally and Items, inside `range`. A skill call
 * counts only when an Item or a listing names its skill, as in a Scan: its name comes from
 * transcript text.
 */
export const queryTables = (
  parts: readonly TallyPart[],
  range: TableRange,
  stores: {
    readonly pulls: readonly StorePull[];
    readonly titles?: readonly TitleRow[];
    readonly threadLinks?: readonly StoreThreadLink[];
  } = { pulls: [] },
): QueryTables => {
  const keep: Keep = {
    wanted: (harness) => !range.harnesses || range.harnesses.includes(harness),
    inRange: (day) => day >= range.since && day <= range.until,
  };
  const { wanted, inRange } = keep;
  const titles = new Map<string, TitleRow>();
  const addTitle = ({ harness, id, title }: TitleRow) => {
    if (wanted(harness)) titles.set(JSON.stringify([harness, id]), { harness, id, title });
  };
  const tables: QueryTables = {
    tokens: [],
    conversations: [],
    sessions: [],
    skillCalls: [],
    items: [],
    runs: [],
    firstTurns: [],
    wakes: [],
    pulls: [],
    threadTokens: [],
    threadTools: [],
    threadCompactions: [],
    threadLinks: [],
    titles: [],
  };
  for (const link of stores.threadLinks ?? []) {
    if (!range.includeAllThreadLinks && !wanted(link.harness)) continue;
    const { harness, id, thread } = link;
    tables.threadLinks.push({
      harness,
      id,
      thread,
      title: link.title ?? null,
      opener: link.opener ?? null,
      relation: link.relation ?? null,
    });
  }
  for (const pull of stores.pulls) {
    if (!inRange(pull.day) || !wanted(pull.harness)) continue;
    const { day, harness, via, project, model, state } = pull;
    tables.pulls.push({
      day,
      harness,
      via,
      project,
      model,
      state,
      thread: pull.id ?? null,
      linkedAt: pull.linkedAt ?? null,
    });
  }
  for (const part of parts) {
    const { harness, items, tally } = part;
    if (!wanted(harness)) continue;
    for (const item of items) {
      tables.items.push({
        harness,
        id: item.id,
        kind: item.ref.kind,
        name: item.ref.name,
        scope: item.scope,
        managedBy: item.managedBy,
        pack: item.pack ?? null,
        listedChars: item.chars.listed,
        bodyChars: item.chars.body,
        modelInvocable: item.modelInvocable ? 1 : 0,
        memoryFiles: item.memory?.files ?? null,
        memoryLines: item.memory?.lines ?? null,
        memoryBytes: item.memory?.bytes ?? null,
        memoryStale: item.memory?.stale ?? null,
      });
    }
    for (const cell of tally.sessions) {
      if (!inRange(cell.day) || !wanted(cell.harness)) continue;
      const { day, via, sessions, fixedTokens, measured } = cell;
      tables.sessions.push({ day, harness: cell.harness, via, sessions, fixedTokens, measured });
    }
    for (const first of tally.firsts ?? []) {
      if (!inRange(first.day) || !wanted(first.harness)) continue;
      const { day, via, project, id, at, tokens } = first;
      const time = `${new Date(at * 1000).toISOString().slice(0, 16)}Z`;
      tables.firstTurns.push({ day, harness: first.harness, via, project, id, at, time, tokens });
    }
    for (const cell of tally.wakes ?? []) {
      if (!inRange(cell.day) || !wanted(cell.harness)) continue;
      const { day, via, project, id, kind, wakes } = cell;
      tables.wakes.push({ day, harness: cell.harness, via, project, id, kind, wakes });
    }
    const agents = tally.spend?.length || tally.threadTokens?.length ? indexAgents(tally) : null;
    addRuns(tables, tally, keep, agents);
    addThreads(tables, tally, keep, agents);
    for (const title of tally.usage?.titles ?? []) addTitle(title);
    if (tally.usage) addUsage(tables, part, tally.usage, keep);
  }
  for (const title of stores.titles ?? []) addTitle(title);
  tables.titles = [...titles.values()];
  return tables;
};
