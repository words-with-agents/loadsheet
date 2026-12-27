import { defineQuery, titled, type QueryRow } from "./query.ts";
import type { PullLinkRow, QueryTables, RunRow } from "./tables.ts";

/** One pull request's thread spend after it was linked, until the user prompted or another pull was linked. */
export interface PullSpend {
  pull: PullLinkRow;
  tokens: number;
  requests: number;
  runs: number;
  /** Seconds from the link to the last request counted; 0 with none. */
  seconds: number;
}

interface LinkedThread {
  pulls: PullLinkRow[];
  runs: RunRow[];
}

/** The first pulls take one extra each until the remainder is spent. */
const split = (total: number, count: number, index: number) =>
  Math.floor(total / count) + (index < total % count ? 1 : 0);

/** The share of a run from `first` to `last` inside `[from, to)`: by its time, or all or nothing for one instant. */
const shareIn = (first: number, last: number, from: number, to: number) => {
  if (last <= first) return first >= from && first < to ? 1 : 0;
  return Math.max(0, Math.min(last, to) - Math.max(first, from)) / (last - first);
};

/**
 * Each pull request with a thread and a link time whose thread has runs, with the tokens of its
 * runs between the link and the user's next prompt in that thread or its next link. A run that
 * spans either end counts in proportion to its time inside, so runs, which join requests up to
 * five minutes apart, still split at the link. Pulls linked at the same second share the tokens
 * equally. `spanning` sums the tokens of runs that span a link, part of which counted. A thread
 * whose main runs say no prompt time, as from a harness that records none, could have been
 * prompted at any time, so its pulls are left out and counted in `unbounded`.
 */
export const pullSpends = (
  tables: Pick<QueryTables, "runs" | "pulls">,
): { spends: PullSpend[]; linked: number; joined: number; unbounded: number; spanning: number } => {
  const links = new Map<string, Map<string, LinkedThread>>();
  // Keep the first link order even when harnesses are interleaved.
  const threads: LinkedThread[] = [];
  let linked = 0;
  for (const pull of tables.pulls) {
    if (pull.thread === null || pull.linkedAt === null) continue;
    linked += 1;
    let byId = links.get(pull.harness);
    if (!byId) links.set(pull.harness, (byId = new Map()));
    let thread = byId.get(pull.thread);
    if (!thread) {
      thread = { pulls: [], runs: [] };
      byId.set(pull.thread, thread);
      threads.push(thread);
    }
    thread.pulls.push(pull);
  }
  if (!linked) return { spends: [], linked, joined: 0, unbounded: 0, spanning: 0 };

  let lastHarness: string | undefined;
  let lastById: Map<string, LinkedThread> | undefined;
  let lastId: string | undefined;
  let runs: RunRow[] | undefined;
  const allRuns = tables.runs;
  for (let i = 0; i < allRuns.length; i++) {
    const row = allRuns[i]!;
    if (row.harness !== lastHarness) {
      lastHarness = row.harness;
      lastById = links.get(lastHarness);
      lastId = undefined;
      runs = undefined;
    }
    if (lastById === undefined) continue;
    if (row.id !== lastId) {
      lastId = row.id;
      runs = lastById.get(lastId)?.runs;
    }
    if (runs !== undefined) runs.push(row);
  }
  const spends: PullSpend[] = [];
  let spanning = 0;
  let joined = 0;
  let unbounded = 0;
  for (let t = 0; t < threads.length; t++) {
    const { pulls, runs: thread } = threads[t]!;
    if (!thread.length) continue;
    joined += pulls.length;
    const firstAt = pulls[0]!.linkedAt!;
    let singleTime = true;
    for (let p = 1; p < pulls.length; p++) {
      if (pulls[p]!.linkedAt !== firstAt) {
        singleTime = false;
        break;
      }
    }
    if (singleTime) {
      let hasPrompt = false;
      let end = Infinity;
      for (let r = 0; r < thread.length; r++) {
        const row = thread[r]!;
        const since = row.since;
        if (since !== null) {
          if (row.thread === "main") hasPrompt = true;
          if (since > firstAt && since < end) end = since;
        }
      }
      if (!hasPrompt) {
        unbounded += pulls.length;
        continue;
      }
      let tokens = 0;
      let requests = 0;
      let counted = 0;
      let lastAt = firstAt;
      for (let r = 0; r < thread.length; r++) {
        const row = thread[r]!;
        if (row.first >= end || (firstAt > row.last && firstAt > row.first)) continue;
        if (row.first < firstAt && row.last > firstAt) spanning += row.tokens;
        const share = shareIn(row.first, row.last, firstAt, end);
        if (!share) continue;
        tokens += row.tokens * share;
        requests += row.requests * share;
        counted += 1;
        const clamped = row.last < end ? row.last : end;
        if (clamped > lastAt) lastAt = clamped;
      }
      const totalTokens = Math.round(tokens);
      const totalRequests = Math.round(requests);
      const seconds = lastAt - firstAt;
      if (pulls.length === 1) {
        spends.push({
          pull: pulls[0]!,
          tokens: totalTokens,
          requests: totalRequests,
          runs: counted,
          seconds,
        });
      } else {
        for (let position = 0; position < pulls.length; position++) {
          spends.push({
            pull: pulls[position]!,
            tokens: split(totalTokens, pulls.length, position),
            requests: split(totalRequests, pulls.length, position),
            runs: counted,
            seconds,
          });
        }
      }
      continue;
    }
    let hasPrompt = false;
    for (let r = 0; r < thread.length; r++) {
      const row = thread[r]!;
      if (row.thread === "main" && row.since !== null) {
        hasPrompt = true;
        break;
      }
    }
    if (!hasPrompt) {
      unbounded += pulls.length;
      continue;
    }
    const pullsByTime = Map.groupBy(pulls, (pull) => pull.linkedAt!);
    const times = [...pullsByTime.keys()].sort((a, b) => a - b);
    const prompts = new Set<number>();
    for (const row of thread) if (row.since !== null) prompts.add(row.since);
    const ordered = [...prompts].sort((a, b) => a - b);
    let prompt = 0;
    const windows = times.map((at, index) => {
      while (prompt < ordered.length && ordered[prompt]! <= at) prompt++;
      const end = Math.min(times[index + 1] ?? Infinity, ordered[prompt] ?? Infinity);
      return { at, end, tokens: 0, requests: 0, counted: 0, last: at };
    });
    // Windows never overlap. Find the first one a run can touch, keeping runs in input
    // order so fractional shares still round the same way.
    for (const row of thread) {
      let low = 0;
      let high = windows.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (windows[mid]!.end <= row.first) low = mid + 1;
        else high = mid;
      }
      for (let i = low; i < windows.length; i++) {
        const window = windows[i]!;
        if (window.at > row.last && window.at > row.first) break;
        if (row.first < window.at && row.last > window.at) spanning += row.tokens;
        const share = shareIn(row.first, row.last, window.at, window.end);
        if (!share) continue;
        window.tokens += row.tokens * share;
        window.requests += row.requests * share;
        window.counted++;
        window.last = Math.max(window.last, Math.min(row.last, window.end));
      }
    }
    for (const { at, tokens, requests, counted, last } of windows) {
      const shared = pullsByTime.get(at)!;
      const totalTokens = Math.round(tokens);
      const totalRequests = Math.round(requests);
      for (const [position, pull] of shared.entries()) {
        spends.push({
          pull,
          tokens: split(totalTokens, shared.length, position),
          requests: split(totalRequests, shared.length, position),
          runs: counted,
          seconds: last - at,
        });
      }
    }
  }
  return { spends, linked, joined, unbounded, spanning };
};

export const spendAfterPull = defineQuery({
  id: "spend-after-pull",
  title: "Spend after a pull request was linked",
  why: "How many tokens a thread spends after its pull request is linked, before the user prompts it again: watching, fixing CI and answering reviews on its own.",
  when: "After changing how agents watch and babysit pull requests, with --split-at the day of the change.",
  related: ["wakes", "cost-per-merged-pull"],
  run: (tables, options) => {
    const { spends, linked, joined, unbounded, spanning } = pullSpends(tables);
    const splitAt = options.splitAt;
    const buckets: {
      name: string;
      states: Map<string, { pulls: number; spent: number; tokens: number; max: number }>;
      top: PullSpend[];
    }[] = splitAt
      ? [
          { name: `before ${splitAt}`, states: new Map(), top: [] },
          { name: `from ${splitAt}`, states: new Map(), top: [] },
        ]
      : [{ name: "", states: new Map(), top: [] }];
    for (let i = 0; i < spends.length; i++) {
      const spend = spends[i]!;
      const bucket = splitAt !== undefined && spend.pull.day >= splitAt ? buckets[1]! : buckets[0]!;
      let state = bucket.states.get(spend.pull.state);
      if (!state) {
        state = { pulls: 0, spent: 0, tokens: 0, max: 0 };
        bucket.states.set(spend.pull.state, state);
      }
      state.pulls += 1;
      if (spend.tokens > 0) {
        state.spent += 1;
        state.tokens += spend.tokens;
        if (spend.tokens > state.max) state.max = spend.tokens;
        const top = bucket.top;
        const len = top.length;
        if (len < 10 || spend.tokens > top[9]!.tokens) {
          let pos = len < 10 ? len : 9;
          while (pos > 0 && spend.tokens > top[pos - 1]!.tokens) {
            top[pos] = top[pos - 1]!;
            pos -= 1;
          }
          top[pos] = spend;
        }
      }
    }
    const sections = buckets.flatMap(({ name, states, top }) => {
      const stateEntries = [...states.entries()];
      if (stateEntries.length > 1) {
        stateEntries.sort(([a, x], [b, y]) => y.tokens - x.tokens || (a < b ? -1 : +(a > b)));
      }
      const rows: QueryRow[] = [];
      for (let i = 0; i < stateEntries.length; i++) {
        const [state, each] = stateEntries[i]!;
        rows.push({
          state,
          pulls: each.pulls,
          spent: each.spent,
          tokens: each.tokens,
          mean: each.pulls ? Math.round(each.tokens / each.pulls) : null,
          max: each.max,
        });
      }
      const heaviest: QueryRow[] = [];
      for (let i = 0; i < top.length; i++) {
        const spend = top[i]!;
        heaviest.push({
          project: spend.pull.project,
          model: spend.pull.model,
          state: spend.pull.state,
          runs: spend.runs,
          requests: spend.requests,
          tokens: spend.tokens,
          hours: Math.round((spend.seconds / 3600) * 10) / 10,
        });
      }
      return [
        {
          title: titled("Pull requests by state", name),
          columns: [
            { key: "state", label: "state" },
            { key: "pulls", label: "pulls", format: "count" as const },
            { key: "spent", label: "with spend", format: "count" as const },
            { key: "tokens", label: "tokens after link", format: "tokens" as const },
            { key: "mean", label: "mean per pull", format: "tokens" as const },
            { key: "max", label: "max", format: "tokens" as const },
          ],
          rows,
        },
        {
          title: titled("Heaviest", name),
          columns: [
            { key: "project", label: "project" },
            { key: "model", label: "model" },
            { key: "state", label: "state" },
            { key: "runs", label: "runs", format: "count" as const },
            { key: "requests", label: "requests", format: "count" as const },
            { key: "tokens", label: "tokens", format: "tokens" as const },
            { key: "hours", label: "hours after link" },
          ],
          rows: heaviest,
        },
      ];
    });
    return {
      sections,
      coverage: [
        {
          join: "pull requests whose store named their thread",
          matched: linked,
          total: tables.pulls.length,
          unit: "pulls",
        },
        {
          join: "of those, threads with runs",
          matched: joined,
          total: linked,
          unit: "pulls",
        },
        {
          join: "of those, threads whose harness records the user's prompts",
          matched: joined - unbounded,
          total: joined,
          unit: "pulls",
        },
      ],
      notes: [
        "Counted: the thread's runs, main and subagent, between the link and the user's next prompt in the thread or its next pull request's link. A wake is no prompt.",
        "A thread from a harness that records no prompt times is left out rather than charged for turns the user may have started; the last coverage line counts them.",
        `A run spanning a link counts in proportion to its time after it: ${Math.round(spanning).toLocaleString("en-US")} tokens were in such runs.`,
        "Pull requests come from the host's database; one whose thread the host keeps no provider thread for, or whose transcript is gone or out of range, joins to no runs.",
      ],
    };
  },
});
