// Counters summed by key: what folding Facts, summing tallies and merging Scans share. Kept out of
// kit's exports; the scan cache sums its encoded tallies into it without building a Tally first.
import {
  joinRuns,
  mergeUsageLimit,
  titleKey,
  TURN_LENGTH_SECONDS,
} from "@loadsheet/schema/helpers";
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
import type {
  FirstTurn,
  PullLink,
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
  SEP,
  projectKey,
  threadKey,
  inSpan,
  sessionKey,
  sortedGroups,
  sortedValues,
  type Span,
  threadCompactionKey,
  threadTokenKey,
  usageLimitKey,
  usageSubagentKey,
  usageWakeKey,
  versionKey,
  wakeKey,
  windowKey,
} from "./sum-cells.ts";
import { addFact } from "./sum-facts.ts";
import { joinSpend, SPEND_FIELDS } from "./sum-spend.ts";

interface UsageDay {
  day: Day;
  harness: string;
  thread: Thread;
  hours: (UsageHourCell | undefined)[];
}

/** Report counters with no, rule or all query data, or just the tables an audit or thread reads. */
export type QueryMode = "none" | "rules" | "audit" | "thread" | "all";

/**
 * Sums counters by key. Sessions, cells, versions and context windows on days outside `window`,
 * when it is given, are left out, and all of them when it is false; usage on days outside
 * `usageWindow`, when it is given. The window does not cut usage: usage history keeps every day.
 */
export class Accumulator {
  readonly keep: (day: Day) => boolean;
  readonly queries: QueryMode;
  readonly report: boolean;
  readonly threadDetails: boolean;
  readonly keepRun: (seconds: number) => boolean;
  readonly keepSpend: (first: number, last: number) => boolean;
  readonly keepUsage: (day: Day) => boolean;
  readonly keepWake: (day: Day) => boolean;
  /**
   * Where the tallies added from now on stand: of two readings of one title, subagent type or
   * opener, the higher `order` wins, and of equal ones the later added. A caller whose tallies
   * arrive in any order sets it to the tally's place in a fixed order, so the sum does not depend
   * on the arrival.
   */
  order = 0;
  readonly #sessions = new Map<string, SessionCell>();
  #lastSession: SessionCell | undefined;
  /** Cells by their day, harness and via, then by item. */
  readonly #groups = new Map<string, Map<string, Cell>>();
  /** The group the last cell went to: a tally lists its cells grouped. */
  #last: { day: Day; harness: string; via: string; cells: Map<string, Cell> } | undefined;
  readonly #versions = new Map<string, VersionSeen>();
  readonly #windows = new Map<string, WindowSeen>();
  readonly #usageSessions = new Map<string, UsageSessionCell>();
  #lastUsageSession: UsageSessionCell | undefined;
  readonly #usageTokens = new Map<string, UsageTokenCell>();
  #lastUsageTokens: UsageTokenCell | undefined;
  readonly #usageTurns = new Map<string, UsageTurnCell>();
  #lastUsageTurn: UsageTurnCell | undefined;
  readonly #usageHours = new Map<string, UsageDay>();
  #lastUsageDay: UsageDay | undefined;
  readonly #usageTools = new Map<string, Map<string, UsageToolCell>>();
  #lastUsageTool:
    | { day: Day; harness: string; thread: Thread; cells: Map<string, UsageToolCell> }
    | undefined;
  readonly #usageSkills = new Map<string, UsageSkillCell>();
  readonly #usageSubagents = new Map<string, UsageSubagentCell>();
  readonly #usageWakes = new Map<string, UsageWakeCell>();
  readonly #usagePullSpend = new Map<string, UsagePullSpendCell>();
  readonly #listedSkills = new Map<Day, Set<string>>();
  readonly #usageLimits = new Map<string, UsageLimitCell>();
  readonly #usageThreads = new Map<string, UsageThreadCell>();
  #lastUsageThread: UsageThreadCell | undefined;
  /** Titles by harness and thread: the latest one set wins. */
  readonly #titles = new Map<string, UsageTitle & { order: number }>();
  readonly #usagePulls = new Map<string, UsagePullCell>();
  /** Runs by conversation, project and model, unjoined until `usageResult`. */
  readonly #activity = new Map<string, UsageActivityCell>();
  #lastActivity: UsageActivityCell | undefined;
  /** Subagent types by harness, thread and subagent: the latest one set wins. */
  readonly #agents = new Map<
    string,
    UsageAgentNode & { type?: string; typeOrder: number; parentOrder: number }
  >();
  /** Spend runs by conversation, project and model, unjoined until `result`. */
  readonly #spend = new Map<string, SpendCell>();
  #lastSpend: SpendCell | undefined;
  readonly #threadTokens = new Map<string, ThreadTokenCell>();
  #lastThreadTokens: ThreadTokenCell | undefined;
  readonly #threadTools = new Map<string, ThreadToolCell | ThreadToolCell[]>();
  #lastThreadTools: ThreadToolCell | ThreadToolCell[] | undefined;
  #lastThreadToolKey = "";
  readonly #threadCompactions = new Map<string, ThreadCompactionCell>();
  /** Each thread's first request: the earliest one wins. */
  readonly #firsts = new Map<string, FirstTurn>();
  readonly #wakes = new Map<string, WakeCell>();
  readonly #links: PullLink[] = [];
  readonly #threadLinks: ThreadLink[] = [];
  readonly #metadata: Pick<Accumulator, "titleDirect" | "agentDirect"> | undefined;

  /** Release cells without changing the mode or touching previously returned tallies. */
  reset(): void {
    this.order = 0;
    if (this.#sessions.size) this.#sessions.clear();
    if (this.#groups.size) this.#groups.clear();
    if (this.#versions.size) this.#versions.clear();
    if (this.#windows.size) this.#windows.clear();
    if (this.#usageSessions.size) this.#usageSessions.clear();
    if (this.#usageTokens.size) this.#usageTokens.clear();
    if (this.#usageTurns.size) this.#usageTurns.clear();
    if (this.#usageHours.size) this.#usageHours.clear();
    if (this.#usageTools.size) this.#usageTools.clear();
    if (this.#usageSkills.size) this.#usageSkills.clear();
    if (this.#usageSubagents.size) this.#usageSubagents.clear();
    if (this.#usageWakes.size) this.#usageWakes.clear();
    if (this.#usagePullSpend.size) this.#usagePullSpend.clear();
    if (this.#listedSkills.size) this.#listedSkills.clear();
    if (this.#usageLimits.size) this.#usageLimits.clear();
    if (this.#usageThreads.size) this.#usageThreads.clear();
    if (this.#titles.size) this.#titles.clear();
    if (this.#usagePulls.size) this.#usagePulls.clear();
    if (this.#activity.size) this.#activity.clear();
    if (this.#agents.size) this.#agents.clear();
    if (this.#spend.size) this.#spend.clear();
    if (this.#threadTokens.size) this.#threadTokens.clear();
    if (this.#threadTools.size) this.#threadTools.clear();
    if (this.#threadCompactions.size) this.#threadCompactions.clear();
    if (this.#firsts.size) this.#firsts.clear();
    if (this.#wakes.size) this.#wakes.clear();
    this.#lastSession = undefined;
    this.#last = undefined;
    this.#lastUsageSession = undefined;
    this.#lastUsageTokens = undefined;
    this.#lastUsageTurn = undefined;
    this.#lastUsageDay = undefined;
    this.#lastUsageTool = undefined;
    this.#lastUsageThread = undefined;
    this.#lastActivity = undefined;
    this.#lastSpend = undefined;
    this.#lastThreadTokens = undefined;
    this.#lastThreadTools = undefined;
    this.#lastThreadToolKey = "";
    this.#links.length = this.#threadLinks.length = 0;
  }

  constructor(
    window?: Span | false,
    usageWindow?: Span,
    metadata?: Pick<Accumulator, "titleDirect" | "agentDirect">,
    queries: QueryMode = "all",
    activityFloor?: number,
  ) {
    this.queries = queries;
    this.report = queries !== "audit" && queries !== "thread";
    this.threadDetails = queries === "all" || queries === "thread";
    const start = usageWindow ? Date.parse(usageWindow[0]) / 1000 : -Infinity;
    const end = usageWindow ? Date.parse(usageWindow[1]) / 1000 + 86_400 : Infinity;
    const activityStart = activityFloor === undefined ? start : Math.max(start, activityFloor);
    this.keepRun = (seconds) => seconds >= activityStart && seconds < end;
    this.keep = inSpan(window);
    this.keepUsage = inSpan(usageWindow);
    if (queries === "none") {
      this.keepSpend = () => false;
      this.keepWake = () => false;
    } else if (queries === "rules") {
      if (window === false) {
        this.keepSpend = () => false;
        this.keepWake = () => false;
      } else if (window) {
        const winStart = Date.parse(window[0]) / 1000;
        const winEnd = Date.parse(window[1]) / 1000 + 86_400;
        this.keepSpend = (first, last) =>
          last >= start && last < end && first >= winStart && first < winEnd;
        this.keepWake = (day) => this.keep(day) && this.keepUsage(day);
      } else {
        this.keepSpend = (_first, last) => last >= start && last < end;
        this.keepWake = this.keepUsage;
      }
    } else {
      this.keepSpend = (_first, last) => last >= start && last < end;
      this.keepWake = this.keepUsage;
    }
    this.#metadata = metadata;
  }

  session(day: Day, harness: string, via: string): SessionCell {
    const last = this.#lastSession;
    if (last?.day === day && last.harness === harness && last.via === via) return last;
    const key = sessionKey(day, harness, via);
    let cell = this.#sessions.get(key);
    if (!cell) {
      cell = blankSession(day, harness, via);
      this.#sessions.set(key, cell);
    }
    this.#lastSession = cell;
    return cell;
  }

  cell(day: Day, harness: string, via: string, item: string): Cell {
    let last = this.#last;
    if (last?.day !== day || last.harness !== harness || last.via !== via) {
      const key = sessionKey(day, harness, via);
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
      cell = blankCell(day, harness, via, item);
      last.cells.set(item, cell);
    }
    return cell;
  }

  usageSession(
    day: Day,
    harness: string,
    via: string,
    project: string,
    thread: Thread,
  ): UsageSessionCell {
    const last = this.#lastUsageSession;
    if (
      last !== undefined &&
      last.day === day &&
      last.project === project &&
      last.thread === thread &&
      last.via === via &&
      last.harness === harness
    ) {
      return last;
    }
    const mapKey = projectKey(day, harness, via, project, thread);
    let cell = this.#usageSessions.get(mapKey);
    if (!cell) {
      cell = blankUsageSession(day, harness, via, project, thread);
      this.#usageSessions.set(mapKey, cell);
    }
    this.#lastUsageSession = cell;
    return cell;
  }

  usageTokens(
    day: Day,
    harness: string,
    via: string,
    project: string,
    thread: Thread,
    model: string,
  ): UsageTokenCell {
    const last = this.#lastUsageTokens;
    if (
      last !== undefined &&
      last.model === model &&
      last.day === day &&
      last.project === project &&
      last.thread === thread &&
      last.via === via &&
      last.harness === harness
    ) {
      return last;
    }
    const mapKey = `${projectKey(day, harness, via, project, thread)}${SEP}${model}`;
    let cell = this.#usageTokens.get(mapKey);
    if (!cell) {
      cell = blankUsageTokens(day, harness, via, project, thread, model);
      this.#usageTokens.set(mapKey, cell);
    }
    this.#lastUsageTokens = cell;
    return cell;
  }

  usageTurn(
    day: Day,
    harness: string,
    via: string,
    project: string,
    thread: Thread,
  ): UsageTurnCell {
    const last = this.#lastUsageTurn;
    if (
      last !== undefined &&
      last.day === day &&
      last.project === project &&
      last.thread === thread &&
      last.via === via &&
      last.harness === harness
    ) {
      return last;
    }
    const mapKey = projectKey(day, harness, via, project, thread);
    let cell = this.#usageTurns.get(mapKey);
    if (!cell) {
      cell = blankUsageTurn(day, harness, via, project, thread);
      this.#usageTurns.set(mapKey, cell);
    }
    this.#lastUsageTurn = cell;
    return cell;
  }

  usageHour(day: Day, harness: string, thread: Thread, hour: number): UsageHourCell {
    let bucket = this.#lastUsageDay;
    if (bucket?.day !== day || bucket.harness !== harness || bucket.thread !== thread) {
      const key = sessionKey(day, harness, thread);
      bucket = this.#usageHours.get(key);
      if (!bucket) {
        bucket = { day, harness, thread, hours: Array<UsageHourCell | undefined>(24) };
        this.#usageHours.set(key, bucket);
      }
      this.#lastUsageDay = bucket;
    }
    return (bucket.hours[hour] ??= blankUsageHour(day, harness, thread, hour));
  }

  addUsageTool(
    day: Day,
    harness: string,
    thread: Thread,
    tool: string,
    calls: number,
    unattributedMcp?: number,
  ): void {
    let last = this.#lastUsageTool;
    if (last?.day !== day || last.harness !== harness || last.thread !== thread) {
      const key = sessionKey(day, harness, thread);
      let cells = this.#usageTools.get(key);
      if (!cells) {
        cells = new Map();
        this.#usageTools.set(key, cells);
      }
      last = { day, harness, thread, cells };
      this.#lastUsageTool = last;
    }
    let cell = last.cells.get(tool);
    if (!cell) {
      cell = { day, harness, thread, tool, calls: 0 };
      last.cells.set(tool, cell);
    }
    cell.calls += calls;
    if (unattributedMcp) cell.unattributedMcp = (cell.unattributedMcp ?? 0) + unattributedMcp;
  }

  /** Notes a skill some session listed, which vouches for calls of it by that name. */
  listedSkill(day: Day, item: string): void {
    if (!this.keepUsage(day)) return;
    let items = this.#listedSkills.get(day);
    if (!items) {
      items = new Set();
      this.#listedSkills.set(day, items);
    }
    items.add(item);
  }

  addUsageSkill(
    day: Day,
    harness: string,
    via: string,
    project: string,
    thread: Thread,
    item: string,
    calls: number,
  ): void {
    const key = `${projectKey(day, harness, via, project, thread)}${SEP}${item}`;
    let cell = this.#usageSkills.get(key);
    if (!cell) {
      cell = { day, harness, via, project, thread, item, calls: 0 };
      this.#usageSkills.set(key, cell);
    }
    cell.calls += calls;
  }

  usageThread(
    day: Day,
    harness: string,
    via: string,
    project: string,
    id: string,
  ): UsageThreadCell {
    const last = this.#lastUsageThread;
    if (
      last !== undefined &&
      last.id === id &&
      last.day === day &&
      last.project === project &&
      last.via === via &&
      last.harness === harness
    ) {
      return last;
    }
    const mapKey = projectKey(day, harness, via, project, id);
    let cell = this.#usageThreads.get(mapKey);
    if (!cell) {
      cell = blankUsageThread(day, harness, via, project, id);
      this.#usageThreads.set(mapKey, cell);
    }
    this.#lastUsageThread = cell;
    return cell;
  }

  title(title: UsageTitle, order = this.order): void {
    this.titleDirect(title.harness, title.id, title.title, order);
  }

  titleDirect(harness: string, id: string, title: string, order = this.order): void {
    if (this.#metadata) return this.#metadata.titleDirect(harness, id, title, order);
    const key = threadKey(harness, id);
    const seen = this.#titles.get(key);
    if ((seen?.order ?? 0) > order) return;
    if (seen) {
      seen.title = title;
      seen.order = order;
    } else this.#titles.set(key, { harness, id, title, order });
  }

  /** The flat runs to append to for one conversation. */
  runs(
    kind: "activity" | "spend",
    harness: string,
    id: string,
    via: string,
    agent: string | undefined,
    project: string,
    model: string,
  ): number[] {
    let cell = kind === "activity" ? this.#lastActivity : this.#lastSpend;
    if (
      !cell ||
      cell.id !== id ||
      cell.model !== model ||
      (cell.agent ?? "") !== (agent ?? "") ||
      cell.project !== project ||
      cell.via !== via ||
      cell.harness !== harness
    ) {
      const cells = kind === "activity" ? this.#activity : this.#spend;
      const key = activityKey(harness, id, via, agent, project, model);
      cell = cells.get(key);
      if (!cell) {
        cell =
          agent === undefined
            ? { harness, id, via, project, model, runs: [] }
            : { harness, id, via, agent, project, model, runs: [] };
        cells.set(key, cell);
      }
      if (kind === "activity") this.#lastActivity = cell;
      else this.#lastSpend = cell;
    }
    return cell.runs;
  }

  /** Adds a conversation's tokens of a day: counters sum, the first and last request widen. */
  addThreadTokensDirect(
    day: Day,
    harness: string,
    id: string,
    agent: string | undefined,
    via: string,
    project: string,
    model: string,
    requests: number,
    input: number,
    output: number,
    reasoning: number,
    cacheRead: number,
    cacheWrite: number,
    cacheWrite5m: number,
    cacheWrite1h: number,
    unsplit: number,
    activeSeconds: number,
    first: number,
    last: number,
  ): void {
    let cell = this.#lastThreadTokens;
    if (
      cell === undefined ||
      cell.id !== id ||
      cell.model !== model ||
      cell.day !== day ||
      (cell.agent ?? "") !== (agent ?? "") ||
      cell.project !== project ||
      cell.via !== via ||
      cell.harness !== harness
    ) {
      const key = threadTokenKey(day, harness, id, agent, via, project, model);
      cell = this.#threadTokens.get(key);
      if (!cell) {
        const created: ThreadTokenCell & { agent?: string } = {
          day,
          harness,
          id,
          via,
          project,
          model,
          requests,
          input,
          output,
          reasoning,
          cacheRead,
          cacheWrite,
          cacheWrite5m,
          cacheWrite1h,
          unsplit,
          activeSeconds,
          first,
          last,
        };
        if (agent !== undefined) created.agent = agent;
        this.#threadTokens.set(key, created);
        this.#lastThreadTokens = created;
        return;
      }
      this.#lastThreadTokens = cell;
    }
    cell.requests += requests;
    cell.input += input;
    cell.output += output;
    cell.reasoning += reasoning;
    cell.cacheRead += cacheRead;
    cell.cacheWrite += cacheWrite;
    cell.cacheWrite5m += cacheWrite5m;
    cell.cacheWrite1h += cacheWrite1h;
    cell.unsplit += unsplit;
    cell.activeSeconds += activeSeconds;
    if (first < cell.first) cell.first = first;
    if (last > cell.last) cell.last = last;
  }

  addThreadTools(
    day: Day,
    harness: string,
    id: string,
    agent: string | undefined,
    tool: string,
    calls: number,
    errors = 0,
  ): void {
    let group = this.#lastThreadTools;
    const first = Array.isArray(group) ? group[0] : group;
    if (
      first?.day !== day ||
      first.harness !== harness ||
      first.id !== id ||
      first.agent !== agent
    ) {
      this.#lastThreadToolKey = `${day}${SEP}${harness}${SEP}${id}${SEP}${agent ?? ""}`;
      this.#lastThreadTools = group = this.#threadTools.get(this.#lastThreadToolKey);
    }
    const seen = Array.isArray(group) ? group.find((cell) => cell.tool === tool) : group;
    if (seen?.tool === tool) {
      seen.calls += calls;
      seen.errors += errors;
      return;
    }
    const cell =
      agent === undefined
        ? { day, harness, id, tool, calls, errors }
        : { day, harness, id, agent, tool, calls, errors };
    if (Array.isArray(group)) group.push(cell);
    else {
      this.#lastThreadTools = group ? [group, cell] : cell;
      this.#threadTools.set(this.#lastThreadToolKey, this.#lastThreadTools);
    }
  }

  addThreadCompactions(
    from: Omit<ThreadCompactionCell, "compactions" | "manual">,
    counts: Pick<ThreadCompactionCell, "compactions" | "manual">,
  ): void {
    const { day, harness, id, thread, agent } = from;
    const cell = cellIn(this.#threadCompactions, threadCompactionKey(from), () => ({
      day,
      harness,
      id,
      thread,
      ...(agent === undefined ? {} : { agent }),
      compactions: 0,
      manual: 0,
    }));
    cell.compactions += counts.compactions;
    cell.manual += counts.manual;
  }

  /** Notes a thread's first request; of two, the earlier one wins, then the larger. */
  firstDirect(
    day: Day,
    harness: string,
    via: string,
    project: string,
    id: string,
    at: number,
    tokens: number,
  ): void {
    if (!this.keepUsage(day)) return;
    const key = threadKey(harness, id);
    const seen = this.#firsts.get(key);
    if (seen && (seen.at < at || (seen.at === at && seen.tokens >= tokens))) return;
    this.#firsts.set(key, { day, harness, via, project, id, at, tokens });
  }

  addWakes(key: Omit<WakeCell, "wakes">, wakes: number): void {
    if (!this.keepWake(key.day)) return;
    const { day, harness, via, project, id, kind } = key;
    cellIn(this.#wakes, wakeKey(key), () => ({
      day,
      harness,
      via,
      project,
      id,
      kind,
      wakes: 0,
    })).wakes += wakes;
  }

  /** Keeps a subagent's type and opener: a later reading replaces only what it names. */
  agent(agent: UsageAgentNode & { type?: string }, order = this.order): void {
    this.agentDirect(agent.harness, agent.id, agent.agent, agent.type, agent.parent, order);
  }

  agentDirect(
    harness: string,
    id: string,
    agent: string,
    type: string | undefined,
    parent: string | undefined,
    order = this.order,
  ): void {
    if (this.#metadata) return this.#metadata.agentDirect(harness, id, agent, type, parent, order);
    if (type === undefined && parent === undefined) return;
    const key = agentKey(harness, id, agent);
    let seen = this.#agents.get(key);
    if (!seen) {
      if (order < 0) return;
      seen = { harness, id, agent, typeOrder: 0, parentOrder: 0 };
      this.#agents.set(key, seen);
    }
    if (type !== undefined && seen.typeOrder <= order) {
      seen.type = type;
      seen.typeOrder = order;
    }
    if (parent !== undefined && seen.parentOrder <= order) {
      seen.parent = parent;
      seen.parentOrder = order;
    }
  }

  /**
   * Merges a limit reading into its day's cell. A gauge: the later reading wins `usedPercent`,
   * `at` and `resetsAt` (on a tie, the higher share, so the order of merging never matters), the
   * peak is the highest share seen, and `reached` sums.
   */
  usageLimit(from: UsageLimitCell): void {
    const { day, harness, windowMinutes } = from;
    const cell = cellIn(this.#usageLimits, usageLimitKey(from), () => ({
      day,
      harness,
      windowMinutes,
      reached: 0,
    }));
    mergeUsageLimit(cell, from);
  }

  usagePull(day: Day, harness: string, via: string, project: string, model: string): UsagePullCell {
    return cellIn(this.#usagePulls, projectKey(day, harness, via, project, model), () => ({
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
    }));
  }

  /** Adds a Usage's cells inside the usage window. */
  usage(usage: Usage): void {
    if (this.queries !== "thread") {
      for (const from of usage.tokens) {
        if (!this.keepUsage(from.day)) continue;
        addUsageTokens(
          from,
          this.usageTokens(from.day, from.harness, from.via, from.project, from.thread, from.model),
        );
      }
      for (const from of usage.skills ?? []) {
        if (this.keepUsage(from.day))
          this.addUsageSkill(
            from.day,
            from.harness,
            from.via,
            from.project,
            from.thread,
            from.item,
            from.calls,
          );
      }
    }
    if (this.queries !== "audit") {
      for (const title of usage.titles ?? []) this.title(title);
    }
    this.usageDetails(usage);
    if (!this.report) return;
    for (const from of usage.sessions) {
      if (!this.keepUsage(from.day)) continue;
      addUsageSession(
        from,
        this.usageSession(from.day, from.harness, from.via, from.project, from.thread),
      );
    }
    for (const from of usage.turns ?? []) {
      if (!this.keepUsage(from.day)) continue;
      addUsageTurn(
        from,
        this.usageTurn(from.day, from.harness, from.via, from.project, from.thread),
      );
    }
    for (const from of usage.hours ?? []) {
      if (!this.keepUsage(from.day)) continue;
      addUsageHour(from, this.usageHour(from.day, from.harness, from.thread, from.hour));
    }
    for (const from of usage.tools ?? []) {
      if (!this.keepUsage(from.day)) continue;
      this.addUsageTool(
        from.day,
        from.harness,
        from.thread,
        from.tool,
        from.calls,
        from.unattributedMcp,
      );
    }
    for (const from of usage.threads ?? []) {
      if (!this.keepUsage(from.day)) continue;
      addUsageThread(
        from,
        this.usageThread(from.day, from.harness, from.via, from.project, from.id),
      );
    }
    for (const from of usage.activity ?? []) {
      let runs: number[] | undefined;
      for (let index = 0; index + 2 < from.runs.length; index += 3) {
        if (!this.keepRun(from.runs[index + 1]!)) continue;
        runs ??= this.runs(
          "activity",
          from.harness,
          from.id,
          from.via,
          from.agent,
          from.project,
          from.model,
        );
        runs.push(from.runs[index]!, from.runs[index + 1]!, from.runs[index + 2]!);
      }
    }
  }

  /** The sections that use the same accumulator for both tallies and sorted scans. */
  usageDetails(usage: Usage): void {
    for (const agent of usage.agents ?? []) this.agent(agent);
    for (const node of usage.agentTree ?? []) this.agent(node);
    if (!this.report) return;
    for (const from of usage.subagents ?? []) {
      if (!this.keepUsage(from.day)) continue;
      const cell = cellIn(this.#usageSubagents, usageSubagentKey(from), () => ({
        ...from,
        requests: 0,
        context: 0,
      }));
      cell.requests += from.requests;
      cell.context += from.context;
    }
    for (const from of usage.wakes ?? []) {
      if (!this.keepUsage(from.day)) continue;
      cellIn(this.#usageWakes, usageWakeKey(from), () => ({ ...from, wakes: 0 })).wakes +=
        from.wakes;
    }
    for (const from of usage.pullSpend ?? []) {
      if (!this.keepUsage(from.day)) continue;
      const cell = cellIn(
        this.#usagePullSpend,
        sessionKey(from.day, from.harness, from.via),
        () => ({
          ...from,
          pulls: 0,
          joined: 0,
          tokens: 0,
        }),
      );
      cell.pulls += from.pulls;
      cell.joined += from.joined;
      cell.tokens += from.tokens;
    }
    for (const from of usage.limits ?? []) if (this.keepUsage(from.day)) this.usageLimit(from);
    for (const from of usage.pulls ?? []) {
      if (!this.keepUsage(from.day)) continue;
      const cell = this.usagePull(from.day, from.harness, from.via, from.project, from.model);
      for (const counter of PULL_COUNTERS) cell[counter] += from[counter];
    }
  }

  versionDirect(harness: string, day: Day, version: string): void {
    const key = versionKey(harness, day, version);
    if (!this.#versions.has(key)) this.#versions.set(key, { harness, day, version });
  }

  windowDirect(harness: string, day: Day, tokens: number): void {
    const key = windowKey(harness, day, tokens);
    if (!this.#windows.has(key)) this.#windows.set(key, { harness, day, tokens });
  }

  fact(harness: string, fact: Fact): void {
    addFact(this, harness, fact);
  }

  /** Notes a session's the host thread and opener. */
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

  tally(tally: Tally, old = false): void {
    const keep = this.keep;
    if (!old && this.queries !== "thread") {
      for (const from of tally.sessions) {
        if (!keep(from.day)) continue;
        addSession(from, this.session(from.day, from.harness, from.via));
      }
    }
    if (!old && this.report) {
      for (const from of tally.cells) {
        if (!keep(from.day)) continue;
        addCell(from, this.cell(from.day, from.harness, from.via, from.item));
      }
      for (const seen of tally.versions)
        if (keep(seen.day)) this.versionDirect(seen.harness, seen.day, seen.version);
      for (const seen of tally.windows ?? [])
        if (keep(seen.day)) this.windowDirect(seen.harness, seen.day, seen.tokens);
    }
    if (tally.usage) this.usage(tally.usage);
    if (this.queries !== "thread") {
      for (const { day, item } of tally.listedSkills ?? []) this.listedSkill(day, item);
      if (this.queries === "none") return;
      for (const cell of tally.spend ?? []) {
        let runs: number[] | undefined;
        for (let index = 0; index + SPEND_FIELDS - 1 < cell.runs.length; index += SPEND_FIELDS) {
          if (!this.keepSpend(cell.runs[index]!, cell.runs[index + 1]!)) continue;
          runs ??= this.runs(
            "spend",
            cell.harness,
            cell.id,
            cell.via,
            cell.agent,
            cell.project,
            cell.model,
          );
          for (let offset = 0; offset < SPEND_FIELDS; offset++)
            runs.push(cell.runs[index + offset]!);
        }
      }
    }
    for (const cell of tally.wakes ?? []) this.addWakes(cell, cell.wakes);
    if (this.queries === "all" || this.queries === "audit") {
      for (const { day, harness, via, project, id, at, tokens } of tally.firsts ?? [])
        this.firstDirect(day, harness, via, project, id, at, tokens);
    }
    if (!this.threadDetails) return;
    for (const cell of tally.threadTokens ?? [])
      if (this.keepUsage(cell.day))
        this.addThreadTokensDirect(
          cell.day,
          cell.harness,
          cell.id,
          cell.agent,
          cell.via,
          cell.project,
          cell.model,
          cell.requests,
          cell.input,
          cell.output,
          cell.reasoning,
          cell.cacheRead,
          cell.cacheWrite,
          cell.cacheWrite5m,
          cell.cacheWrite1h,
          cell.unsplit,
          cell.activeSeconds,
          cell.first,
          cell.last,
        );
    for (const cell of tally.threadTools ?? [])
      if (this.keepUsage(cell.day))
        this.addThreadTools(
          cell.day,
          cell.harness,
          cell.id,
          cell.agent,
          cell.tool,
          cell.calls,
          cell.errors,
        );
    for (const cell of tally.threadCompactions ?? [])
      if (this.keepUsage(cell.day)) this.addThreadCompactions(cell, cell);
  }

  /** The `order` that won each sorted title, agent type and agent opener in `usageResult()`. */
  metadataOrders(): { titles: number[]; agents: number[]; openers: number[] } {
    const titles = sortedValues(this.#titles).map((entry) => entry.order);
    const agents: number[] = [];
    const openers: number[] = [];
    for (const value of sortedValues(this.#agents)) {
      if (value.type !== undefined) agents.push(value.typeOrder);
      if (value.parent !== undefined) openers.push(value.parentOrder);
    }
    return { titles, agents, openers };
  }

  result(): Tally {
    // A call moved to its MCP tool's name can leave its first cell empty.
    const threadTools: ThreadToolCell[] = [];
    for (const group of sortedValues(this.#threadTools)) {
      if (Array.isArray(group)) {
        for (let i = 1; i < group.length; i++) {
          if (group[i]!.tool < group[i - 1]!.tool) {
            group.sort((a, b) => (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0));
            break;
          }
        }
        for (const cell of group) if (cell.calls || cell.errors) threadTools.push(cell);
      } else if (group.calls || group.errors) threadTools.push(group);
    }
    const tally: Tally = {
      sessions: sortedValues(this.#sessions),
      cells: sortedGroups(this.#groups),
      versions: sortedValues(this.#versions),
    };
    const usage = this.usageResult();
    return {
      ...tally,
      ...(this.#windows.size === 0 ? {} : { windows: sortedValues(this.#windows) }),
      ...(usage ? { usage } : {}),
      ...(this.#listedSkills.size
        ? {
            listedSkills: [...this.#listedSkills.keys()]
              .sort()
              .flatMap((day) =>
                [...this.#listedSkills.get(day)!].sort().map((item) => ({ day, item })),
              ),
          }
        : {}),
      ...(this.#spend.size
        ? {
            spend: sortedValues(this.#spend).map((cell) => ({
              ...cell,
              runs: joinSpend(cell.runs),
            })),
          }
        : {}),
      ...(this.#threadTokens.size ? { threadTokens: sortedValues(this.#threadTokens) } : {}),
      ...(threadTools.length ? { threadTools } : {}),
      ...(this.#threadCompactions.size
        ? { threadCompactions: sortedValues(this.#threadCompactions) }
        : {}),
      ...(this.#firsts.size ? { firsts: sortedValues(this.#firsts) } : {}),
      ...(this.#wakes.size ? { wakes: sortedValues(this.#wakes) } : {}),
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
    const titles = sortedValues(this.#titles).map(({ harness, id, title }) => ({
      harness,
      id,
      title,
    }));
    const keptTitles = counted ? titles.filter((title) => counted.has(titleKey(title))) : titles;
    if (
      this.#usageSessions.size === 0 &&
      this.#usageTokens.size === 0 &&
      this.#usageTurns.size === 0 &&
      this.#usageHours.size === 0 &&
      this.#usageTools.size === 0 &&
      this.#usageSkills.size === 0 &&
      this.#usageSubagents.size === 0 &&
      this.#usageWakes.size === 0 &&
      this.#usagePullSpend.size === 0 &&
      this.#usageLimits.size === 0 &&
      this.#usageThreads.size === 0 &&
      this.#usagePulls.size === 0 &&
      keptTitles.length === 0 &&
      this.#activity.size === 0 &&
      this.#agents.size === 0
    )
      return undefined;
    const usage: Usage = {
      sessions: sortedValues(this.#usageSessions),
      tokens: sortedValues(this.#usageTokens),
    };
    if (this.#usageTurns.size) usage.turns = sortedValues(this.#usageTurns);
    if (this.#usageHours.size) {
      usage.hours = [];
      for (const { hours } of sortedValues(this.#usageHours)) {
        for (let h = 0; h < 24; h++) {
          const cell = hours[h];
          if (cell) usage.hours.push(cell);
        }
      }
    }
    if (this.#usageTools.size) usage.tools = sortedGroups(this.#usageTools);
    if (this.#usageSkills.size) usage.skills = sortedValues(this.#usageSkills);
    if (this.#usageSubagents.size) usage.subagents = sortedValues(this.#usageSubagents);
    if (this.#usageWakes.size) usage.wakes = sortedValues(this.#usageWakes);
    if (this.#usagePullSpend.size) usage.pullSpend = sortedValues(this.#usagePullSpend);
    if (this.#usageLimits.size) usage.limits = sortedValues(this.#usageLimits);
    if (this.#usageThreads.size) usage.threads = sortedValues(this.#usageThreads);
    if (keptTitles.length) usage.titles = keptTitles;
    if (this.#usagePulls.size) usage.pulls = sortedValues(this.#usagePulls);
    if (this.#activity.size)
      usage.activity = sortedValues(this.#activity).map((cell) => ({
        ...cell,
        runs: cell.runs.length === 3 ? cell.runs.slice() : joinRuns(cell.runs),
      }));
    if (this.#agents.size) Object.assign(usage, this.usageAgents());
    return usage;
  }

  private usageAgents(): { agents?: UsageAgent[]; agentTree?: UsageAgentNode[] } {
    const agents: UsageAgent[] = [];
    const agentTree: UsageAgentNode[] = [];
    for (const { harness, id, agent, type, parent } of sortedValues(this.#agents)) {
      if (type !== undefined) agents.push({ harness, id, agent, type });
      if (parent !== undefined) agentTree.push({ harness, id, agent, parent });
    }
    return {
      ...(agents.length ? { agents } : {}),
      ...(agentTree.length ? { agentTree } : {}),
    };
  }
}

// A sorted merge starts a fresh cell on the first reading. Accumulator supplies its own cell.
const blankSession = (day: Day, harness: string, via: string): SessionCell => ({
  day,
  harness,
  via,
  sessions: 0,
  fixedTokens: 0,
  measured: 0,
});

export const addSession = (
  from: SessionCell,
  cell = blankSession(from.day, from.harness, from.via),
): SessionCell => {
  cell.sessions += from.sessions;
  cell.fixedTokens += from.fixedTokens;
  cell.measured += from.measured;
  return cell;
};

const blankCell = (day: Day, harness: string, via: string, item: string): Cell => ({
  day,
  harness,
  via,
  item,
  sessions: 0,
  bare: 0,
  chars: 0,
  byModel: 0,
  byUser: 0,
});

export const addCell = (
  from: Cell,
  cell = blankCell(from.day, from.harness, from.via, from.item),
): Cell => {
  cell.sessions += from.sessions;
  cell.bare += from.bare;
  cell.chars += from.chars;
  cell.byModel += from.byModel;
  cell.byUser += from.byUser;
  return cell;
};

const blankUsageSession = (
  day: Day,
  harness: string,
  via: string,
  project: string,
  thread: Thread,
): UsageSessionCell => ({
  day,
  harness,
  via,
  project,
  thread,
  sessions: 0,
  compacted: 0,
  compactions: 0,
  manualCompactions: 0,
});

export const addUsageSession = (
  from: UsageSessionCell,
  cell = blankUsageSession(from.day, from.harness, from.via, from.project, from.thread),
): UsageSessionCell => {
  cell.sessions += from.sessions;
  cell.compacted += from.compacted;
  cell.compactions += from.compactions;
  cell.manualCompactions += from.manualCompactions;
  if (from.spoke) cell.spoke = (cell.spoke ?? 0) + from.spoke;
  if (from.yelled) cell.yelled = (cell.yelled ?? 0) + from.yelled;
  return cell;
};

const blankUsageTokens = (
  day: Day,
  harness: string,
  via: string,
  project: string,
  thread: Thread,
  model: string,
): UsageTokenCell => ({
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
});

export const addUsageTokens = (
  from: UsageTokenCell,
  cell = blankUsageTokens(from.day, from.harness, from.via, from.project, from.thread, from.model),
): UsageTokenCell => {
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
  return cell;
};

const blankUsageTurn = (
  day: Day,
  harness: string,
  via: string,
  project: string,
  thread: Thread,
): UsageTurnCell => ({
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
});

export const addUsageTurn = (
  from: UsageTurnCell,
  cell = blankUsageTurn(from.day, from.harness, from.via, from.project, from.thread),
): UsageTurnCell => {
  cell.turns += from.turns;
  cell.interrupted += from.interrupted;
  cell.timed += from.timed;
  cell.durationMs += from.durationMs;
  cell.toolCalls += from.toolCalls;
  cell.withSubagents += from.withSubagents;
  addTurnExtras(cell, from);
  return cell;
};

const blankUsageHour = (
  day: Day,
  harness: string,
  thread: Thread,
  hour: number,
): UsageHourCell => ({ day, hour, harness, thread, requests: 0, turns: 0 });

export const addUsageHour = (
  from: UsageHourCell,
  cell = blankUsageHour(from.day, from.harness, from.thread, from.hour),
): UsageHourCell => {
  cell.requests += from.requests;
  cell.turns += from.turns;
  if (from.activeSeconds) cell.activeSeconds = (cell.activeSeconds ?? 0) + from.activeSeconds;
  return cell;
};

const blankUsageThread = (
  day: Day,
  harness: string,
  via: string,
  project: string,
  id: string,
): UsageThreadCell => ({ day, harness, via, project, id, requests: 0, tokens: 0 });

export const addUsageThread = (
  from: UsageThreadCell,
  cell = blankUsageThread(from.day, from.harness, from.via, from.project, from.id),
): UsageThreadCell => {
  cell.requests += from.requests;
  cell.tokens += from.tokens;
  return cell;
};

const emptyLengths = TURN_LENGTH_SECONDS.map(() => 0);

/** Adds a turn cell's optional counters into `cell`: its lengths and its tone. */
const addTurnExtras = (cell: UsageTurnCell, from: UsageTurnCell): void => {
  if (from.longer) {
    const longer = (cell.longer ??= emptyLengths.slice());
    for (let i = 0; i < from.longer.length; i++) longer[i]! += from.longer[i]!;
  }
  addTone(cell, from);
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

// Taking the spare out of its slot lets a nested fold or overlapping read borrow its own.
const spares: Partial<Record<QueryMode, Accumulator>> = {};

export const takeAccumulator = (mode: QueryMode): Accumulator => {
  const spare = spares[mode];
  spares[mode] = undefined;
  return spare ?? new Accumulator(undefined, undefined, undefined, mode);
};

export const releaseAccumulator = (sum: Accumulator): void => {
  sum.reset();
  spares[sum.queries] = sum;
};
