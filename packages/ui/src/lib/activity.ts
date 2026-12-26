import { pad } from "@loadsheet/core";
import { ACTIVITY_SECONDS, joinRuns, type Report } from "@loadsheet/schema";
import { projectOf } from "./report";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** A lane whose last request is this close to the report's time is running. */
const LIVE_MS = 5 * MIN;
/** A run of one request is drawn this long, so it can be seen and hovered. */
const SHORTEST_MS = 30_000;
/** A chat draws at most this many subagent lanes under its bursts. */
const LANES = 3;

/** A run of requests in milliseconds since the epoch. */
export interface Burst {
  a: number;
  b: number;
  requests: number;
}

interface Lane {
  bursts: Burst[];
  start: number;
  end: number;
  live: boolean;
  requests: number;
  /** The model of most of its requests. */
  model: string;
}

/** A subagent of a chat. */
export interface Sub extends Lane {
  id: string;
  /** Its type, such as `Explore`; empty when its parent named none. */
  type: string;
  /** The lane it draws in under its chat's bursts. */
  lane: number;
}

/** One thread's main conversation and its subagents. */
export interface Chat extends Lane {
  key: string;
  harness: string;
  id: string;
  title: string;
  /** Whether `title` is the harness's own, not "untitled". */
  titled: boolean;
  project: string;
  subs: Sub[];
  /** Time inside bursts, the main conversation's only. */
  active: number;
}

/** What `usage.activity` holds, as the Activity page draws it. */
export interface Activity {
  /** The report's time: "now" on the page. */
  now: number;
  /** The start of the window the scan kept. */
  since: number;
  chats: Chat[];
  liveChats: number;
  liveSubs: number;
  subs: number;
}

function lane(runs: number[], models: Map<string, number>, now: number): Lane {
  const bursts: Burst[] = [];
  let requests = 0;
  // A lane is live from its last real request, not the drawing minimum; one with none is not.
  let last = -Infinity;
  for (let i = 0; i + 2 < runs.length; i += 3) {
    const a = runs[i]! * 1000;
    last = Math.max(last, runs[i + 1]! * 1000);
    bursts.push({ a, b: Math.max(runs[i + 1]! * 1000, a + SHORTEST_MS), requests: runs[i + 2]! });
    requests += runs[i + 2]!;
  }
  const start = bursts[0]?.a ?? now;
  const end = bursts.reduce((t, b) => Math.max(t, b.b), start);
  const model = [...models].sort((x, y) => y[1] - x[1])[0]?.[0] ?? "";
  return { bursts, start, end, live: now - last < LIVE_MS, requests, model };
}

/** Greedy lanes for subagents taken in order of start: the first lane free again, else the one that frees soonest. */
function laneTaker(max: number) {
  const ends: number[] = [];
  return (x: { start: number; end: number }) => {
    let i = ends.findIndex((e) => e <= x.start);
    if (i < 0) {
      if (ends.length < max) {
        i = ends.length;
      } else {
        i = 0;
        let minEnd = ends[0]!;
        for (let j = 1; j < ends.length; j++) {
          if (ends[j]! < minEnd) {
            minEnd = ends[j]!;
            i = j;
          }
        }
      }
    }
    ends[i] = x.end;
    return i;
  };
}

/** Joins many run lists without spreading them onto the call stack. */
function joinRunLists(lists: readonly (readonly number[])[]): number[] {
  if (lists.length === 0) return [];
  if (lists.length === 1) return joinRuns(lists[0]!);
  if (lists.length <= 1024) return joinRuns(...lists);
  const flat: number[] = [];
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) flat.push(list[i]!);
  }
  return joinRuns(flat);
}
/**
 * The lane of each subagent, sorted by start.
 * @internal
 */
export const packLanes = (subs: readonly { start: number; end: number }[], max = LANES): number[] =>
  subs.map(laneTaker(max));

/**
  The chats of the report's activity, newest last activity first: each thread's main conversation with its runs joined
  across models and projects, and each subagent as its own lane. A thread whose main conversation made no request in
  the window still shows, for its subagents.
*/
export function activityOf(report: Report): Activity {
  const usage = report.usage;
  const now = Date.parse(report.generatedAt);
  const since = now - ACTIVITY_SECONDS * 1000;
  const titles = new Map((usage?.titles ?? []).map((t) => [`${t.harness}\0${t.id}`, t.title]));
  const types = new Map(
    (usage?.agents ?? []).map((a) => [`${a.harness}\0${a.id}\0${a.agent}`, a.type]),
  );
  interface Gather {
    harness: string;
    id: string;
    runs: number[][];
    models: Map<string, number>;
    projects: Map<string, number>;
    subs: Map<string, { runs: number[][]; models: Map<string, number> }>;
  }
  const threads = new Map<string, Gather>();
  const add = (into: Map<string, number>, key: string, runs: number[]) => {
    let n = 0;
    for (let i = 2; i < runs.length; i += 3) n += runs[i]!;
    into.set(key, (into.get(key) ?? 0) + n);
  };
  for (const cell of usage?.activity ?? []) {
    const key = `${cell.harness}\0${cell.id}`;
    let t = threads.get(key);
    if (!t) {
      t = {
        harness: cell.harness,
        id: cell.id,
        runs: [],
        models: new Map(),
        projects: new Map(),
        subs: new Map(),
      };
      threads.set(key, t);
    }
    add(t.projects, cell.project, cell.runs);
    if (cell.agent === undefined) {
      t.runs.push(cell.runs);
      add(t.models, cell.model, cell.runs);
      continue;
    }
    let s = t.subs.get(cell.agent);
    if (!s) t.subs.set(cell.agent, (s = { runs: [], models: new Map() }));
    s.runs.push(cell.runs);
    add(s.models, cell.model, cell.runs);
  }
  const chats: Chat[] = [];
  let liveChats = 0;
  for (const [key, t] of threads) {
    const take = laneTaker(LANES);
    const subs: Sub[] = [...t.subs]
      .map(([id, s]) => ({
        ...lane(joinRunLists(s.runs), s.models, now),
        id,
        type: types.get(`${key}\0${id}`) ?? "",
      }))
      .sort((x, y) => x.start - y.start)
      .map((s) => ({ ...s, lane: take(s) }));
    const main = lane(joinRunLists(t.runs), t.models, now);
    if (main.live) liveChats += 1;
    let start = main.bursts.length ? main.start : Infinity;
    let end = main.bursts.length ? main.end : -Infinity;
    for (const s of subs) {
      if (s.start < start) start = s.start;
      if (s.end > end) end = s.end;
    }
    const title = titles.get(key);
    const project = projectOf([...t.projects].sort((x, y) => y[1] - x[1])[0]?.[0] ?? "unknown");
    chats.push({
      ...main,
      start,
      end,
      live: main.live || subs.some((s) => s.live),
      requests: main.requests + subs.reduce((n, s) => n + s.requests, 0),
      key,
      harness: t.harness,
      id: t.id,
      title: title ?? `untitled, ${project}`,
      titled: title !== undefined,
      project,
      subs,
      active: main.bursts.reduce((n, b) => n + b.b - b.a, 0),
    });
  }
  chats.sort((x, y) => y.end - x.end);
  return {
    now,
    since,
    chats,
    liveChats,
    liveSubs: chats.reduce((n, c) => n + c.subs.filter((s) => s.live).length, 0),
    subs: chats.reduce((n, c) => n + c.subs.length, 0),
  };
}

/** Merged, sorted, disjoint active intervals `[a, b]` across all chats in a project. */
function mergeBursts(chats: readonly Chat[]): { a: number; b: number }[] {
  const all: { a: number; b: number }[] = [];
  for (const c of chats) for (const b of c.bursts) all.push(b);
  if (all.length <= 1) return all.map((b) => ({ a: b.a, b: b.b }));
  all.sort((x, y) => x.a - y.a);
  const out: { a: number; b: number }[] = [];
  let a = all[0]!.a;
  let b = all[0]!.b;
  for (let i = 1; i < all.length; i++) {
    const next = all[i]!;
    if (next.a <= b) {
      if (next.b > b) b = next.b;
    } else {
      out.push({ a, b });
      a = next.a;
      b = next.b;
    }
  }
  out.push({ a, b });
  return out;
}

/** A project's chats, running first, then by last activity. */
export interface Group {
  project: string;
  chats: Chat[];
  /** Merged active intervals `[a, b]` across all chats in this project, sorted and disjoint. */
  bursts: { a: number; b: number }[];
  end: number;
  live: number;
  subs: number;
}

/** The chats by project: projects with a running chat first, then the most recent. */
export function groupsOf(chats: readonly Chat[]): Group[] {
  const by = new Map<string, Chat[]>();
  for (const c of chats) {
    let list = by.get(c.project);
    if (!list) {
      list = [];
      by.set(c.project, list);
    }
    list.push(c);
  }
  const groups: Group[] = [];
  for (const [project, list] of by) {
    list.sort((x, y) => Number(y.live) - Number(x.live) || y.end - x.end);
    let end = -Infinity;
    let live = 0;
    let subs = 0;
    for (const c of list) {
      if (c.end > end) end = c.end;
      if (c.live) live++;
      subs += c.subs.length;
    }
    groups.push({ project, chats: list, bursts: mergeBursts(list), end, live, subs });
  }
  return groups.sort((x, y) => Number(y.live > 0) - Number(x.live > 0) || y.end - x.end);
}

/** How many chats and subagents were making requests in each minute from `since` to `now`, and the peak. */
export function concurrency(chats: readonly Chat[], since: number, now: number) {
  const n = Math.max(1, Math.ceil((now - since) / MIN) + 1);
  const main = new Uint16Array(n);
  const sub = new Uint16Array(n);
  const seen = new Int32Array(n).fill(-1);
  let lane = 0;
  const fill = (into: Uint16Array, bursts: readonly Burst[]) => {
    for (const b of bursts) {
      const hi = Math.min(n - 1, Math.floor((b.b - since) / MIN));
      for (let i = Math.max(0, Math.floor((b.a - since) / MIN)); i <= hi; i++) {
        if (seen[i] === lane) continue;
        seen[i] = lane;
        into[i]!++;
      }
    }
    lane++;
  };
  for (const c of chats) {
    fill(main, c.bursts);
    for (const s of c.subs) fill(sub, s.bursts);
  }
  let peak = 0;
  let at = 0;
  for (let i = 0; i < n; i++)
    if (main[i]! + sub[i]! > peak) {
      peak = main[i]! + sub[i]!;
      at = i;
    }
  return {
    main,
    sub,
    peak,
    peakChats: main[at] ?? 0,
    peakSubs: sub[at] ?? 0,
    peakAt: since + at * MIN,
  };
}

export type Concurrency = ReturnType<typeof concurrency>;

/** Row heights; the list's CSS sets the same. */
const ROW = { g: 32, r: 44, s: 26 } as const;
/** A row of the list and the timeline beside it: a project's heading, a chat, or one of its subagents. */
export type Row =
  | {
      kind: "g";
      y: number;
      h: number;
      project: string;
      chats: Chat[];
      bursts: { a: number; b: number }[];
      live: number;
      subs: number;
    }
  | { kind: "r"; y: number; h: number; c: Chat }
  | { kind: "s"; y: number; h: number; c: Chat; s: Sub };

/** The rows of the groups, top to bottom: `closed` projects show only their heading, `open` chats their subagents. */
export function rowsOf(groups: readonly Group[], closed: Set<string>, open: Set<string>) {
  const list: Row[] = [];
  let y = 0;
  for (const g of groups) {
    list.push({
      kind: "g",
      y,
      h: ROW.g,
      project: g.project,
      chats: g.chats,
      bursts: g.bursts,
      live: g.live,
      subs: g.subs,
    });
    y += ROW.g;
    if (closed.has(g.project)) continue;
    for (const c of g.chats) {
      list.push({ kind: "r", y, h: ROW.r, c });
      y += ROW.r;
      if (open.has(c.key))
        for (const s of c.subs) {
          list.push({ kind: "s", y, h: ROW.s, c, s });
          y += ROW.s;
        }
    }
  }
  return { list, height: y };
}

/** The row at vertical offset `y`, by binary search on the sorted, contiguous `rows`. */
export function rowAtY(rows: readonly Row[], y: number): Row | undefined {
  if (!(y >= 0)) return undefined;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = rows[mid]!;
    if (y < r.y) hi = mid - 1;
    else if (y >= r.y + r.h) lo = mid + 1;
    else return r;
  }
  return undefined;
}

// ─── formatting
/** A time of day as `14:05`. */
export const hm = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** A day as `Thu 3`. */
export const dayName = (t: number) => {
  const d = new Date(t);
  return `${d.toLocaleDateString("en", { weekday: "short" })} ${d.getDate()}`;
};
/** A duration as `<1m`, `25m` or `2h 05m`. */
export const dur = (ms: number) => {
  const m = Math.round(ms / MIN);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${pad(m % 60)}m` : ""}`;
};
