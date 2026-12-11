// Counters summed by key: what folding Facts, summing tallies and merging Scans share. Kept out of
// kit's exports; the scan cache sums its encoded tallies into it without building a Tally first.
import {
  joinRuns,
  mergeUsageLimit,
  TONE_KEYS,
  TONE_WORDS,
  titleKey,
  TURN_LENGTH_SECONDS,
} from "@loadsheet/schema";
import type {
  Cell,
  Day,
  SessionCell,
  Thread,
  Usage,
  UsageActivityCell,
  UsageAgent,
  UsageAgentNode,
  UsageHourCell,
  UsageLimitCell,
  UsagePullCell,
  UsagePullSpendCell,
  UsageSessionCell,
  UsageSkillCell,
  UsageSubagentCell,
  UsageThreadCell,
  UsageTitle,
  UsageTokenCell,
  UsageToolCell,
  UsageTurnCell,
  UsageWakeCell,
} from "@loadsheet/schema";
import type { Fact } from "./index.ts";
import { THREAD_TOKEN_COUNTS } from "./fold.ts";
import type {
  FirstTurn,
  PullLink,
  SkillListed,
  SpendCell,
  Tally,
  ThreadCompactionCell,
  ThreadLink,
  ThreadTokenCell,
  ThreadToolCell,
  VersionSeen,
  WakeCell,
  WindowSeen,
} from "./fold.ts";
import {
  activityKey,
  addTone,
  agentKey,
  cellIn,
  cellKey,
  dayOfSeconds,
  firstKey,
  inSpan,
  SEP,
  sessionKey,
  sortedBy,
  type Span,
  threadCompactionKey,
  threadTokenKey,
  threadToolKey,
  usageHourKey,
  usageLimitKey,
  usagePullKey,
  usageSessionKey,
  usageSkillKey,
  usageSubagentKey,
  usageThreadKey,
  usageTokenKey,
  usageToolKey,
  usageTurnKey,
  usageWakeKey,
  versionKey,
  wakeKey,
  windowKey,
} from "./sum-cells.ts";
import { addFact } from "./sum-facts.ts";
import { joinSpend, SPEND_FIELDS } from "./sum-spend.ts";

/**
 * Sums counters by key. Sessions, cells, versions and context windows on days outside `window`,
 * when it is given, are left out, and all of them when it is false; usage on days outside
 * `usageWindow`, when it is given. The window does not cut usage: usage history keeps every day.
 */
export class Accumulator {
  readonly keep: (day: Day) => boolean;
  readonly keepUsage: (day: Day) => boolean;
  /**
   * Where the tallies added from now on stand: of two readings of one title, subagent type or
   * opener, the higher `order` wins, and of equal ones the later added. A caller whose tallies
   * arrive in any order sets it to the tally's place in a fixed order, so the sum does not depend
   * on the arrival.
   */
  order = 0;
  readonly #sessions = new Map<string, SessionCell>();
  /** Cells by their day, harness and via, then by item. */
  readonly #groups = new Map<string, Map<string, Cell>>();
  /** The group the last cell went to: a tally lists its cells grouped. */
  #last: { day: Day; harness: string; via: string; cells: Map<string, Cell> } | undefined;
  readonly #versions = new Map<string, VersionSeen>();
  readonly #windows = new Map<string, WindowSeen>();
  readonly #usageSessions = new Map<string, UsageSessionCell>();
  readonly #usageTokens = new Map<string, UsageTokenCell>();
  readonly #usageTurns = new Map<string, UsageTurnCell>();
  readonly #usageHours = new Map<string, UsageHourCell>();
  readonly #usageTools = new Map<string, UsageToolCell>();
  readonly #usageSkills = new Map<string, UsageSkillCell>();
  readonly #usageSubagents = new Map<string, UsageSubagentCell>();
  readonly #usageWakes = new Map<string, UsageWakeCell>();
  readonly #usagePullSpend = new Map<string, UsagePullSpendCell>();
  readonly #listedSkills = new Map<string, SkillListed>();
  readonly #usageLimits = new Map<string, UsageLimitCell>();
  readonly #usageThreads = new Map<string, UsageThreadCell>();
  /** Titles by harness and thread: the latest one set wins. */
  readonly #titles = new Map<string, UsageTitle>();
  readonly #usagePulls = new Map<string, UsagePullCell>();
  /** Runs by conversation, project and model, unjoined until `usageResult`. */
  readonly #activity = new Map<string, UsageActivityCell>();
  /** Subagent types by harness, thread and subagent: the latest one set wins. */
  readonly #agents = new Map<string, UsageAgentNode & { type?: string }>();
  /** The `order` of the reading that set each title, and each agent's type and opener; 0 when unset. */
  readonly #titleOrders = new Map<string, number>();
  readonly #agentOrders = new Map<string, { type: number; parent: number }>();
  /** Spend runs by conversation, project and model, unjoined until `result`. */
  readonly #spend = new Map<string, SpendCell>();
  readonly #threadTokens = new Map<string, ThreadTokenCell>();
  readonly #threadTools = new Map<string, ThreadToolCell>();
  readonly #threadCompactions = new Map<string, ThreadCompactionCell>();
  /** Each thread's first request: the earliest one wins. */
  readonly #firsts = new Map<string, FirstTurn>();
  readonly #wakes = new Map<string, WakeCell>();
  readonly #links: PullLink[] = [];
  readonly #threadLinks: ThreadLink[] = [];
  readonly #metadata: Pick<Accumulator, "title" | "agent"> | undefined;

  constructor(
    window?: Span | false,
    usageWindow?: Span,
    metadata?: Pick<Accumulator, "title" | "agent">,
  ) {
    this.keep = inSpan(window);
    this.keepUsage = inSpan(usageWindow);
    this.#metadata = metadata;
  }

  session(day: Day, harness: string, via: string): SessionCell {
    const key = sessionKey({ day, harness, via });
    let cell = this.#sessions.get(key);
    if (!cell) {
      cell = { day, harness, via, sessions: 0, fixedTokens: 0, measured: 0 };
      this.#sessions.set(key, cell);
    }
    return cell;
  }

  cell(day: Day, harness: string, via: string, item: string): Cell {
    let last = this.#last;
    if (last?.day !== day || last.harness !== harness || last.via !== via) {
      const key = sessionKey({ day, harness, via });
      let cells = this.#groups.get(key);
      if (!cells) {
        cells = new Map();
        this.#groups.set(key, cells);
      }
      last = { day, harness, via, cells };
      this.#last = last;
    }
    let cell = last.cells.get(item);
    if (!cell) {
      cell = { day, harness, via, item, sessions: 0, bare: 0, chars: 0, byModel: 0, byUser: 0 };
      last.cells.set(item, cell);
    }
    return cell;
  }

  usageSession(key: {
    day: Day;
    harness: string;
    via: string;
    project: string;
    thread: Thread;
  }): UsageSessionCell {
    const { day, harness, via, project, thread } = key;
    const blank: UsageSessionCell = {
      day,
      harness,
      via,
      project,
      thread,
      sessions: 0,
      compacted: 0,
      compactions: 0,
      manualCompactions: 0,
    };
    const id = usageSessionKey(blank);
    let cell = this.#usageSessions.get(id);
    if (!cell) {
      cell = blank;
      this.#usageSessions.set(id, cell);
    }
    return cell;
  }

  usageTokens(key: {
    day: Day;
    harness: string;
    via: string;
    project: string;
    thread: Thread;
    model: string;
  }): UsageTokenCell {
    const { day, harness, via, project, thread, model } = key;
    const blank: UsageTokenCell = {
      day,
      harness,
      via,
      project,
      thread,
      model,
      requests: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      cacheRewrite: 0,
    };
    const id = usageTokenKey(blank);
    let cell = this.#usageTokens.get(id);
    if (!cell) {
      cell = blank;
      this.#usageTokens.set(id, cell);
    }
    return cell;
  }

  usageTurn(key: {
    day: Day;
    harness: string;
    via: string;
    project: string;
    thread: Thread;
  }): UsageTurnCell {
    const { day, harness, via, project, thread } = key;
    const blank: UsageTurnCell = {
      day,
      harness,
      via,
      project,
      thread,
      turns: 0,
      interrupted: 0,
      timed: 0,
      durationMs: 0,
      toolCalls: 0,
      withSubagents: 0,
    };
    return cellIn(this.#usageTurns, usageTurnKey(blank), blank);
  }

  usageHour(key: { day: Day; harness: string; thread: Thread; hour: number }): UsageHourCell {
    const { day, harness, thread, hour } = key;
    const blank: UsageHourCell = { day, hour, harness, thread, requests: 0, turns: 0 };
    return cellIn(this.#usageHours, usageHourKey(blank), blank);
  }

  addUsageTool(
    key: { day: Day; harness: string; thread: Thread; tool: string },
    calls: number,
    unattributedMcp?: number,
  ): void {
    const { day, harness, thread, tool } = key;
    const blank: UsageToolCell = { day, harness, thread, tool, calls: 0 };
    const cell = cellIn(this.#usageTools, usageToolKey(blank), blank);
    cell.calls += calls;
    if (unattributedMcp) cell.unattributedMcp = (cell.unattributedMcp ?? 0) + unattributedMcp;
  }

  /** Notes a skill some session listed, which vouches for calls of it by that name. */
  listedSkill(day: Day, item: string): void {
    if (this.keepUsage(day)) this.#listedSkills.set([day, item].join(SEP), { day, item });
  }

  addUsageSkill(
    key: { day: Day; harness: string; via: string; project: string; thread: Thread; item: string },
    calls: number,
  ): void {
    const { day, harness, via, project, thread, item } = key;
    const blank: UsageSkillCell = { day, harness, via, project, thread, item, calls: 0 };
    cellIn(this.#usageSkills, usageSkillKey(blank), blank).calls += calls;
  }

  usageThread(key: {
    day: Day;
    harness: string;
    via: string;
    project: string;
    id: string;
  }): UsageThreadCell {
    const { day, harness, via, project, id } = key;
    const blank: UsageThreadCell = { day, harness, via, project, id, requests: 0, tokens: 0 };
    return cellIn(this.#usageThreads, usageThreadKey(blank), blank);
  }

  title(title: UsageTitle, order = this.order): void {
    if (this.#metadata) return this.#metadata.title(title, order);
    const { harness, id } = title;
    const key = titleKey(title);
    if ((this.#titleOrders.get(key) ?? 0) > order) return;
    if (order) this.#titleOrders.set(key, order);
    this.#titles.set(key, { harness, id, title: title.title });
  }

  /** Adds runs, flattened as an activity cell's, to the conversation's activity. */
  activity(key: Omit<UsageActivityCell, "runs">, runs: readonly number[]): void {
    const { harness, id, via, agent, project, model } = key;
    const blank: UsageActivityCell = {
      harness,
      id,
      via,
      ...(agent === undefined ? {} : { agent }),
      project,
      model,
      runs: [],
    };
    const cell = cellIn(this.#activity, activityKey(blank), blank);
    for (const value of runs) cell.runs.push(value);
  }

  /** Adds runs, flattened as a spend cell's, to the conversation's spend. */
  spend(key: Omit<SpendCell, "runs">, runs: readonly number[]): void {
    const { harness, id, via, agent, project, model } = key;
    const blank: SpendCell = {
      harness,
      id,
      via,
      ...(agent === undefined ? {} : { agent }),
      project,
      model,
      runs: [],
    };
    const cell = cellIn(this.#spend, activityKey(blank), blank);
    for (const value of runs) cell.runs.push(value);
  }

  /** Adds a conversation's tokens of a day: counters sum, the first and last request widen. */
  addThreadTokens(from: ThreadTokenCell): void {
    const key = threadTokenKey(from);
    const cell = this.#threadTokens.get(key);
    if (!cell) {
      this.#threadTokens.set(key, { ...from });
      return;
    }
    for (const name of THREAD_TOKEN_COUNTS) cell[name] += from[name];
    cell.first = Math.min(cell.first, from.first);
    cell.last = Math.max(cell.last, from.last);
  }

  addThreadTools(from: Omit<ThreadToolCell, "calls" | "errors">, calls: number, errors = 0): void {
    const { day, harness, id, agent, tool } = from;
    const blank: ThreadToolCell = {
      day,
      harness,
      id,
      ...(agent === undefined ? {} : { agent }),
      tool,
      calls: 0,
      errors: 0,
    };
    const cell = cellIn(this.#threadTools, threadToolKey(blank), blank);
    cell.calls += calls;
    cell.errors += errors;
  }

  addThreadCompactions(
    from: Omit<ThreadCompactionCell, "compactions" | "manual">,
    counts: Pick<ThreadCompactionCell, "compactions" | "manual">,
  ): void {
    const { day, harness, id, thread, agent } = from;
    const blank: ThreadCompactionCell = {
      day,
      harness,
      id,
      thread,
      ...(agent === undefined ? {} : { agent }),
      compactions: 0,
      manual: 0,
    };
    const cell = cellIn(this.#threadCompactions, threadCompactionKey(blank), blank);
    cell.compactions += counts.compactions;
    cell.manual += counts.manual;
  }

  /** Notes a thread's first request; of two, the earlier one wins, then the larger. */
  first(first: FirstTurn): void {
    if (!this.keepUsage(first.day)) return;
    const key = firstKey(first);
    const seen = this.#firsts.get(key);
    if (seen && (seen.at < first.at || (seen.at === first.at && seen.tokens >= first.tokens)))
      return;
    const { day, harness, via, project, id, at, tokens } = first;
    this.#firsts.set(key, { day, harness, via, project, id, at, tokens });
  }

  addWakes(key: Omit<WakeCell, "wakes">, wakes: number): void {
    if (!this.keepUsage(key.day)) return;
    const { day, harness, via, project, id, kind } = key;
    cellIn(this.#wakes, wakeKey(key), { day, harness, via, project, id, kind, wakes: 0 }).wakes +=
      wakes;
  }

  /** Keeps a subagent's type and opener: a later reading replaces only what it names. */
  agent(agent: UsageAgentNode & { type?: string }, order = this.order): void {
    if (this.#metadata) return this.#metadata.agent(agent, order);
    const { harness, id } = agent;
    const key = agentKey(agent);
    const seen = this.#agents.get(key);
    const orders = this.#agentOrders.get(key) ?? { type: 0, parent: 0 };
    let { type, parent } = seen ?? {};
    if (agent.type !== undefined && orders.type <= order) {
      type = agent.type;
      orders.type = order;
    }
    if (agent.parent !== undefined && orders.parent <= order) {
      parent = agent.parent;
      orders.parent = order;
    }
    if (type === undefined && parent === undefined) return;
    if (order) this.#agentOrders.set(key, orders);
    this.#agents.set(key, {
      harness,
      id,
      agent: agent.agent,
      ...(type === undefined ? {} : { type }),
      ...(parent === undefined ? {} : { parent }),
    });
  }

  /**
   * Merges a limit reading into its day's cell. A gauge: the later reading wins `usedPercent`,
   * `at` and `resetsAt` (on a tie, the higher share, so the order of merging never matters), the
   * peak is the highest share seen, and `reached` sums.
   */
  usageLimit(from: UsageLimitCell): void {
    const { day, harness, windowMinutes } = from;
    const blank: UsageLimitCell = { day, harness, windowMinutes, reached: 0 };
    const cell = cellIn(this.#usageLimits, usageLimitKey(blank), blank);
    mergeUsageLimit(cell, from);
  }

  usagePull(key: {
    day: Day;
    harness: string;
    via: string;
    project: string;
    model: string;
  }): UsagePullCell {
    const { day, harness, via, project, model } = key;
    const blank: UsagePullCell = {
      day,
      harness,
      via,
      project,
      model,
      pulls: 0,
      merged: 0,
      closed: 0,
      open: 0,
      stale: 0,
      mergeSeconds: 0,
      mergedIn1h: 0,
      mergedIn1d: 0,
      checked: 0,
      checkedMerged: 0,
      commits: 0,
      commitsAfterOpen: 0,
      oneShot: 0,
    };
    return cellIn(this.#usagePulls, usagePullKey(blank), blank);
  }

  /** Adds a Usage's cells inside the usage window. */
  usage(usage: Usage): void {
    for (const from of usage.sessions) {
      if (!this.keepUsage(from.day)) continue;
      const cell = this.usageSession(from);
      cell.sessions += from.sessions;
      cell.compacted += from.compacted;
      cell.compactions += from.compactions;
      cell.manualCompactions += from.manualCompactions;
      if (from.spoke) cell.spoke = (cell.spoke ?? 0) + from.spoke;
      if (from.yelled) cell.yelled = (cell.yelled ?? 0) + from.yelled;
    }
    for (const from of usage.tokens) {
      if (!this.keepUsage(from.day)) continue;
      const cell = this.usageTokens(from);
      cell.requests += from.requests;
      cell.input += from.input;
      cell.output += from.output;
      cell.reasoning += from.reasoning;
      cell.cacheRead += from.cacheRead;
      cell.cacheWrite += from.cacheWrite;
      cell.cacheWrite5m += from.cacheWrite5m;
      cell.cacheWrite1h += from.cacheWrite1h;
      cell.cacheRewrite += from.cacheRewrite;
      if (from.unsplit) cell.unsplit = (cell.unsplit ?? 0) + from.unsplit;
      if (from.activeSeconds) cell.activeSeconds = (cell.activeSeconds ?? 0) + from.activeSeconds;
    }
    for (const from of usage.turns ?? []) {
      if (!this.keepUsage(from.day)) continue;
      const cell = this.usageTurn(from);
      cell.turns += from.turns;
      cell.interrupted += from.interrupted;
      cell.timed += from.timed;
      cell.durationMs += from.durationMs;
      cell.toolCalls += from.toolCalls;
      cell.withSubagents += from.withSubagents;
      addTurnExtras(cell, from);
    }
    for (const from of usage.hours ?? []) {
      if (!this.keepUsage(from.day)) continue;
      const cell = this.usageHour(from);
      cell.requests += from.requests;
      cell.turns += from.turns;
      if (from.activeSeconds) cell.activeSeconds = (cell.activeSeconds ?? 0) + from.activeSeconds;
    }
    for (const from of usage.tools ?? []) {
      if (!this.keepUsage(from.day)) continue;
      this.addUsageTool(from, from.calls, from.unattributedMcp);
    }
    for (const from of usage.skills ?? []) {
      if (this.keepUsage(from.day)) this.addUsageSkill(from, from.calls);
    }
    for (const from of usage.subagents ?? []) {
      if (!this.keepUsage(from.day)) continue;
      const cell = cellIn(this.#usageSubagents, usageSubagentKey(from), {
        ...from,
        requests: 0,
        context: 0,
      });
      cell.requests += from.requests;
      cell.context += from.context;
    }
    for (const from of usage.wakes ?? []) {
      if (!this.keepUsage(from.day)) continue;
      cellIn(this.#usageWakes, usageWakeKey(from), { ...from, wakes: 0 }).wakes += from.wakes;
    }
    for (const from of usage.pullSpend ?? []) {
      if (!this.keepUsage(from.day)) continue;
      const cell = cellIn(this.#usagePullSpend, sessionKey(from), {
        ...from,
        pulls: 0,
        joined: 0,
        tokens: 0,
      });
      cell.pulls += from.pulls;
      cell.joined += from.joined;
      cell.tokens += from.tokens;
    }
    for (const from of usage.limits ?? []) if (this.keepUsage(from.day)) this.usageLimit(from);
    for (const from of usage.threads ?? []) {
      if (!this.keepUsage(from.day)) continue;
      const cell = this.usageThread(from);
      cell.requests += from.requests;
      cell.tokens += from.tokens;
    }
    for (const title of usage.titles ?? []) this.title(title);
    for (const from of usage.pulls ?? []) {
      if (!this.keepUsage(from.day)) continue;
      const cell = this.usagePull(from);
      for (const counter of PULL_COUNTERS) cell[counter] += from[counter];
    }
    for (const from of usage.activity ?? []) {
      const runs: number[] = [];
      for (let index = 0; index + 2 < from.runs.length; index += 3) {
        if (this.keepUsage(dayOfSeconds(from.runs[index + 1]!)))
          runs.push(from.runs[index]!, from.runs[index + 1]!, from.runs[index + 2]!);
      }
      if (runs.length) this.activity(from, runs);
    }
    for (const agent of usage.agents ?? []) this.agent(agent);
    for (const node of usage.agentTree ?? []) this.agent(node);
  }

  version(seen: VersionSeen): void {
    const { harness, day, version } = seen;
    this.#versions.set(versionKey(seen), { harness, day, version });
  }

  window(seen: WindowSeen): void {
    const { harness, day, tokens } = seen;
    this.#windows.set(windowKey(seen), { harness, day, tokens });
  }

  fact(harness: string, fact: Fact): void {
    addFact(this, harness, fact);
  }

  /** Notes a session's T3 thread and opener. */
  threadLink(link: ThreadLink): void {
    this.#threadLinks.push(link);
  }

  threadLinks(): ThreadLink[] {
    return [...this.#threadLinks];
  }

  /** Notes a pull request a Fact counted, with the thread that linked it. */
  link(pull: PullLink): void {
    this.#links.push(pull);
  }

  tally(tally: Tally): void {
    const keep = this.keep;
    for (const from of tally.sessions) {
      if (!keep(from.day)) continue;
      const cell = this.session(from.day, from.harness, from.via);
      cell.sessions += from.sessions;
      cell.fixedTokens += from.fixedTokens;
      cell.measured += from.measured;
    }
    for (const from of tally.cells) {
      if (!keep(from.day)) continue;
      const cell = this.cell(from.day, from.harness, from.via, from.item);
      cell.sessions += from.sessions;
      cell.bare += from.bare;
      cell.chars += from.chars;
      cell.byModel += from.byModel;
      cell.byUser += from.byUser;
    }
    for (const seen of tally.versions) if (keep(seen.day)) this.version(seen);
    for (const seen of tally.windows ?? []) if (keep(seen.day)) this.window(seen);
    if (tally.usage) this.usage(tally.usage);
    for (const { day, item } of tally.listedSkills ?? []) this.listedSkill(day, item);
    for (const cell of tally.spend ?? []) {
      const runs: number[] = [];
      for (let index = 0; index + SPEND_FIELDS - 1 < cell.runs.length; index += SPEND_FIELDS) {
        if (this.keepUsage(dayOfSeconds(cell.runs[index + 1]!)))
          runs.push(...cell.runs.slice(index, index + SPEND_FIELDS));
      }
      if (runs.length) this.spend(cell, runs);
    }
    for (const cell of tally.threadTokens ?? [])
      if (this.keepUsage(cell.day)) this.addThreadTokens(cell);
    for (const cell of tally.threadTools ?? [])
      if (this.keepUsage(cell.day)) this.addThreadTools(cell, cell.calls, cell.errors);
    for (const cell of tally.threadCompactions ?? [])
      if (this.keepUsage(cell.day)) this.addThreadCompactions(cell, cell);
    for (const first of tally.firsts ?? []) this.first(first);
    for (const cell of tally.wakes ?? []) this.addWakes(cell, cell.wakes);
  }

  result(): Tally {
    const cells: Cell[] = [];
    for (const group of this.#groups.values()) for (const cell of group.values()) cells.push(cell);
    // A call moved to its MCP tool's name can leave its first cell empty.
    const threadTools = [...this.#threadTools.values()].filter((cell) => cell.calls || cell.errors);
    const tally: Tally = {
      sessions: sortedBy(this.#sessions.values(), sessionKey),
      cells: sortedBy(cells, cellKey),
      versions: sortedBy(this.#versions.values(), versionKey),
    };
    const usage = this.usageResult();
    return {
      ...tally,
      ...(this.#windows.size === 0 ? {} : { windows: sortedBy(this.#windows.values(), windowKey) }),
      ...(usage ? { usage } : {}),
      ...(this.#listedSkills.size
        ? {
            listedSkills: sortedBy(this.#listedSkills.values(), (listed) =>
              [listed.day, listed.item].join(SEP),
            ),
          }
        : {}),
      ...(this.#spend.size
        ? {
            spend: sortedBy(this.#spend.values(), activityKey).map((cell) => ({
              ...cell,
              runs: joinSpend(cell.runs),
            })),
          }
        : {}),
      ...(this.#threadTokens.size
        ? { threadTokens: sortedBy(this.#threadTokens.values(), threadTokenKey) }
        : {}),
      ...(threadTools.length ? { threadTools: sortedBy(threadTools, threadToolKey) } : {}),
      ...(this.#threadCompactions.size
        ? { threadCompactions: sortedBy(this.#threadCompactions.values(), threadCompactionKey) }
        : {}),
      ...(this.#firsts.size ? { firsts: sortedBy(this.#firsts.values(), firstKey) } : {}),
      ...(this.#wakes.size ? { wakes: sortedBy(this.#wakes.values(), wakeKey) } : {}),
    };
  }

  /** The pull requests counted from Facts so far, each with the thread that linked it. */
  pullLinks(): PullLink[] {
    return [...this.#links];
  }

  /**
   * The usage cells summed so far, sorted; undefined when there are none. With
   * `onlyCountedTitles`, it keeps only the titles of threads it has cells of.
   */
  usageResult(options: { onlyCountedTitles?: boolean } = {}): Usage | undefined {
    const counted = options.onlyCountedTitles
      ? new Set([...this.#usageThreads.values()].map(titleKey))
      : undefined;
    const titles = [...this.#titles.entries()]
      .filter(([key]) => !counted || counted.has(key))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, title]) => title);
    const sizes = [
      this.#usageSessions.size,
      this.#usageTokens.size,
      this.#usageTurns.size,
      this.#usageHours.size,
      this.#usageTools.size,
      this.#usageSkills.size,
      this.#usageSubagents.size,
      this.#usageWakes.size,
      this.#usagePullSpend.size,
      this.#usageLimits.size,
      this.#usageThreads.size,
      this.#usagePulls.size,
      titles.length,
      this.#activity.size,
      this.#agents.size,
    ];
    if (sizes.every((size) => size === 0)) return undefined;
    return {
      sessions: sortedBy(this.#usageSessions.values(), usageSessionKey),
      tokens: sortedBy(this.#usageTokens.values(), usageTokenKey),
      ...(this.#usageTurns.size
        ? { turns: sortedBy(this.#usageTurns.values(), usageTurnKey) }
        : {}),
      ...(this.#usageHours.size
        ? { hours: sortedBy(this.#usageHours.values(), usageHourKey) }
        : {}),
      ...(this.#usageTools.size
        ? { tools: sortedBy(this.#usageTools.values(), usageToolKey) }
        : {}),
      ...(this.#usageSkills.size
        ? { skills: sortedBy(this.#usageSkills.values(), usageSkillKey) }
        : {}),
      ...(this.#usageSubagents.size
        ? { subagents: sortedBy(this.#usageSubagents.values(), usageSubagentKey) }
        : {}),
      ...(this.#usageWakes.size
        ? { wakes: sortedBy(this.#usageWakes.values(), usageWakeKey) }
        : {}),
      ...(this.#usagePullSpend.size
        ? { pullSpend: sortedBy(this.#usagePullSpend.values(), sessionKey) }
        : {}),
      ...(this.#usageLimits.size
        ? { limits: sortedBy(this.#usageLimits.values(), usageLimitKey) }
        : {}),
      ...(this.#usageThreads.size
        ? { threads: sortedBy(this.#usageThreads.values(), usageThreadKey) }
        : {}),
      ...(titles.length ? { titles } : {}),
      ...(this.#usagePulls.size
        ? { pulls: sortedBy(this.#usagePulls.values(), usagePullKey) }
        : {}),
      ...(this.#activity.size
        ? {
            activity: sortedBy(this.#activity.values(), activityKey).map((cell) => ({
              ...cell,
              runs: joinRuns(cell.runs),
            })),
          }
        : {}),
      ...this.usageAgents(),
    };
  }

  private usageAgents(): { agents?: UsageAgent[]; agentTree?: UsageAgentNode[] } {
    const agents: UsageAgent[] = [];
    const agentTree: UsageAgentNode[] = [];
    for (const { harness, id, agent, type, parent } of sortedBy(this.#agents.values(), agentKey)) {
      if (type !== undefined) agents.push({ harness, id, agent, type });
      if (parent !== undefined) agentTree.push({ harness, id, agent, parent });
    }
    return {
      ...(agents.length ? { agents } : {}),
      ...(agentTree.length ? { agentTree } : {}),
    };
  }
}

/** Adds a turn cell's optional counters into `cell`: its lengths, its tone and its word counts. */
const addTurnExtras = (cell: UsageTurnCell, from: UsageTurnCell): void => {
  if (from.longer) {
    const longer = (cell.longer ??= TURN_LENGTH_SECONDS.map(() => 0));
    from.longer.forEach((n, index) => (longer[index]! += n));
  }
  addTone(cell, from);
  for (const key of TONE_KEYS) {
    const counts = from[key];
    if (!counts) continue;
    const sum = (cell[key] ??= TONE_WORDS[key].map(() => 0));
    counts.forEach((n, index) => (sum[index]! += n));
  }
};

/** The counters of a pull-request cell, which sum. */
export const PULL_COUNTERS = [
  "pulls",
  "merged",
  "closed",
  "open",
  "stale",
  "mergeSeconds",
  "mergedIn1h",
  "mergedIn1d",
  "checked",
  "checkedMerged",
  "commits",
  "commitsAfterOpen",
  "oneShot",
] as const satisfies readonly (keyof UsagePullCell)[];
