// Counters summed by key: what folding Facts, summing tallies and merging Scans share. Kept out of
// kit's exports; the scan cache sums its encoded tallies into it without building a Tally first.
import { joinRuns, mergeUsageLimit, titleKey, TURN_LENGTH_SECONDS } from "@loadsheet/schema";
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
  firstKey,
  inSpan,
  sessionKey,
  sortedGroups,
  sortedValues,
  type Span,
  threadCompactionKey,
  threadTokenKey,
  usageHourKey,
  usageLimitKey,
  usageSubagentKey,
  usageWakeKey,
  versionKey,
  wakeKey,
  windowKey,
} from "./sum-cells.ts";
import { addFact } from "./sum-facts.ts";
import { joinSpend, SPEND_FIELDS } from "./sum-spend.ts";

/** Which query-only tally parts `Accumulator` keeps: none, only rule parts in window, or all. */
export type QueryMode = "none" | "rules" | "all";

/**
 * Sums counters by key. Sessions, cells, versions and context windows on days outside `window`,
 * when it is given, are left out, and all of them when it is false; usage on days outside
 * `usageWindow`, when it is given. The window does not cut usage: usage history keeps every day.
 */
export class Accumulator {
  readonly keep: (day: Day) => boolean;
  readonly queries: QueryMode;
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
  readonly #usageHours = new Map<string, UsageHourCell>();
  #lastUsageHour: UsageHourCell | undefined;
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
  readonly #titles = new Map<string, UsageTitle>();
  readonly #usagePulls = new Map<string, UsagePullCell>();
  /** Runs by conversation, project and model, unjoined until `usageResult`. */
  readonly #activity = new Map<string, UsageActivityCell>();
  #lastActivity: UsageActivityCell | undefined;
  /** Subagent types by harness, thread and subagent: the latest one set wins. */
  readonly #agents = new Map<string, UsageAgentNode & { type?: string }>();
  /** The `order` of the reading that set each title, and each agent's type and opener; 0 when unset. */
  readonly #titleOrders = new Map<string, number>();
  readonly #agentOrders = new Map<string, { type: number; parent: number }>();
  /** Spend runs by conversation, project and model, unjoined until `result`. */
  readonly #spend = new Map<string, SpendCell>();
  #lastSpend: SpendCell | undefined;
  readonly #threadTokens = new Map<string, ThreadTokenCell>();
  #lastThreadTokens: ThreadTokenCell | undefined;
  readonly #threadTools = new Map<string, Map<string, ThreadToolCell>>();
  #lastThreadTools:
    | {
        day: Day;
        harness: string;
        id: string;
        agent: string | undefined;
        cells: Map<string, ThreadToolCell>;
      }
    | undefined;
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
    queries: QueryMode = "all",
    activityFloor?: number,
  ) {
    this.queries = queries;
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
    const key = sessionKey(day, harness, via);
    let cell = this.#sessions.get(key);
    if (!cell) {
      cell = blankSession(day, harness, via);
      this.#sessions.set(key, cell);
    }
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
    const last = this.#lastUsageHour;
    if (
      last !== undefined &&
      last.hour === hour &&
      last.day === day &&
      last.thread === thread &&
      last.harness === harness
    ) {
      return last;
    }
    const mapKey = usageHourKey(day, harness, thread, hour);
    let cell = this.#usageHours.get(mapKey);
    if (!cell) {
      cell = blankUsageHour(day, harness, thread, hour);
      this.#usageHours.set(mapKey, cell);
    }
    this.#lastUsageHour = cell;
    return cell;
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
    if (this.#metadata) return this.#metadata.title(title, order);
    const { harness, id } = title;
    const key = titleKey(title);
    if ((this.#titleOrders.get(key) ?? 0) > order) return;
    if (order) this.#titleOrders.set(key, order);
    this.#titles.set(key, { harness, id, title: title.title });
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
        cell = {
          harness,
          id,
          via,
          ...(agent === undefined ? {} : { agent }),
          project,
          model,
          runs: [],
        };
        cells.set(key, cell);
      }
      if (kind === "activity") this.#lastActivity = cell;
      else this.#lastSpend = cell;
    }
    return cell.runs;
  }

  /** Adds a conversation's tokens of a day: counters sum, the first and last request widen. */
  addThreadTokens(from: ThreadTokenCell): void {
    let cell = this.#lastThreadTokens;
    if (
      cell === undefined ||
      cell.id !== from.id ||
      cell.model !== from.model ||
      cell.day !== from.day ||
      (cell.agent ?? "") !== (from.agent ?? "") ||
      cell.project !== from.project ||
      cell.via !== from.via ||
      cell.harness !== from.harness
    ) {
      const mapKey = threadTokenKey(from);
      cell = this.#threadTokens.get(mapKey);
      if (!cell) {
        cell = { ...from };
        this.#threadTokens.set(mapKey, cell);
        this.#lastThreadTokens = cell;
        return;
      }
      this.#lastThreadTokens = cell;
    }
    cell.requests += from.requests;
    cell.input += from.input;
    cell.output += from.output;
    cell.reasoning += from.reasoning;
    cell.cacheRead += from.cacheRead;
    cell.cacheWrite += from.cacheWrite;
    cell.cacheWrite5m += from.cacheWrite5m;
    cell.cacheWrite1h += from.cacheWrite1h;
    cell.unsplit += from.unsplit;
    cell.activeSeconds += from.activeSeconds;
    if (from.first < cell.first) cell.first = from.first;
    if (from.last > cell.last) cell.last = from.last;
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
    let last = this.#lastThreadTools;
    if (last?.day !== day || last.harness !== harness || last.id !== id || last.agent !== agent) {
      const key = `${day}${SEP}${harness}${SEP}${id}${SEP}${agent ?? ""}`;
      let cells = this.#threadTools.get(key);
      if (!cells) {
        cells = new Map();
        this.#threadTools.set(key, cells);
      }
      last = { day, harness, id, agent, cells };
      this.#lastThreadTools = last;
    }
    let cell = last.cells.get(tool);
    if (!cell) {
      cell = {
        day,
        harness,
        id,
        ...(agent === undefined ? {} : { agent }),
        tool,
        calls: 0,
        errors: 0,
      };
      last.cells.set(tool, cell);
    }
    cell.calls += calls;
    cell.errors += errors;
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
    for (const from of usage.sessions) {
      if (!this.keepUsage(from.day)) continue;
      addUsageSession(
        from,
        this.usageSession(from.day, from.harness, from.via, from.project, from.thread),
      );
    }
    for (const from of usage.tokens) {
      if (!this.keepUsage(from.day)) continue;
      addUsageTokens(
        from,
        this.usageTokens(from.day, from.harness, from.via, from.project, from.thread, from.model),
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
    for (const from of usage.threads ?? []) {
      if (!this.keepUsage(from.day)) continue;
      addUsageThread(
        from,
        this.usageThread(from.day, from.harness, from.via, from.project, from.id),
      );
    }
    for (const title of usage.titles ?? []) this.title(title);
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
    this.usageDetails(usage);
  }

  /** The sections that use the same accumulator for both tallies and sorted scans. */
  usageDetails(usage: Usage): void {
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
    if (!old) {
      const keep = this.keep;
      for (const from of tally.sessions) {
        if (!keep(from.day)) continue;
        addSession(from, this.session(from.day, from.harness, from.via));
      }
      for (const from of tally.cells) {
        if (!keep(from.day)) continue;
        addCell(from, this.cell(from.day, from.harness, from.via, from.item));
      }
      for (const seen of tally.versions) if (keep(seen.day)) this.version(seen);
      for (const seen of tally.windows ?? []) if (keep(seen.day)) this.window(seen);
    }
    if (tally.usage) this.usage(tally.usage);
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
        for (let offset = 0; offset < SPEND_FIELDS; offset++) runs.push(cell.runs[index + offset]!);
      }
    }
    for (const cell of tally.wakes ?? []) this.addWakes(cell, cell.wakes);
    if (this.queries === "rules") return;
    for (const cell of tally.threadTokens ?? [])
      if (this.keepUsage(cell.day)) this.addThreadTokens(cell);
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
    for (const first of tally.firsts ?? []) this.first(first);
  }

  /** The `order` that won each sorted title, agent type and agent opener in `usageResult()`. */
  metadataOrders(): { titles: number[]; agents: number[]; openers: number[] } {
    const titles = [...this.#titles.keys()]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((key) => this.#titleOrders.get(key) ?? 0);
    const agents: number[] = [];
    const openers: number[] = [];
    for (const [key, value] of [...this.#agents].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const orders = this.#agentOrders.get(key);
      if (value.type !== undefined) agents.push(orders?.type ?? 0);
      if (value.parent !== undefined) openers.push(orders?.parent ?? 0);
    }
    return { titles, agents, openers };
  }

  result(): Tally {
    // A call moved to its MCP tool's name can leave its first cell empty.
    const threadTools = sortedGroups(this.#threadTools).filter((cell) => cell.calls || cell.errors);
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
    const titles = sortedValues(this.#titles);
    const keptTitles = counted ? titles.filter((title) => counted.has(titleKey(title))) : titles;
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
      keptTitles.length,
      this.#activity.size,
      this.#agents.size,
    ];
    if (sizes.every((size) => size === 0)) return undefined;
    const usage: Usage = {
      sessions: sortedValues(this.#usageSessions),
      tokens: sortedValues(this.#usageTokens),
    };
    if (this.#usageTurns.size) usage.turns = sortedValues(this.#usageTurns);
    if (this.#usageHours.size) usage.hours = sortedValues(this.#usageHours);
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

/** Adds a turn cell's optional counters into `cell`: its lengths and its tone. */
const addTurnExtras = (cell: UsageTurnCell, from: UsageTurnCell): void => {
  if (from.longer) {
    const longer = (cell.longer ??= TURN_LENGTH_SECONDS.map(() => 0));
    from.longer.forEach((n, index) => (longer[index]! += n));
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
