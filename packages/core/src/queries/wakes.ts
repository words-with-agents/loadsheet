import { defineQuery, titled, type QueryRow } from "./query.ts";

interface ThreadCounter {
  byHarness: Map<string, Set<string>>;
  count: number;
  lastHarness: string | undefined;
  lastIds: Set<string> | undefined;
  lastId: string | undefined;
}

const createCounter = (): ThreadCounter => ({
  byHarness: new Map(),
  count: 0,
  lastHarness: undefined,
  lastIds: undefined,
  lastId: undefined,
});

const countThread = (counter: ThreadCounter, harness: string, id: string): void => {
  if (harness === counter.lastHarness && id === counter.lastId) return;
  let ids: Set<string> | undefined;
  if (harness === counter.lastHarness) {
    ids = counter.lastIds!;
  } else {
    counter.lastHarness = harness;
    ids = counter.byHarness.get(harness);
    if (ids === undefined) {
      ids = new Set();
      counter.byHarness.set(harness, ids);
    }
    counter.lastIds = ids;
  }
  counter.lastId = id;
  if (!ids.has(id)) {
    ids.add(id);
    counter.count += 1;
  }
};

interface WakeBucket {
  name: string;
  kinds: Map<string, { wakes: number; threads: ThreadCounter }>;
  allWakes: number;
  all: ThreadCounter;
}

export const wakes = defineQuery({
  id: "wakes",
  title: "Turns a notification started",
  why: "How many turns the harness started with a notification it wrote, a pull request's update, a scheduled task or another agent's message, rather than the user: work that runs, and costs, while nobody is typing.",
  when: "After changing how agents watch pull requests, schedule work or message each other, with --split-at the day of the change.",
  related: ["spend-after-pull", "subagent-cost"],
  run: (tables, options) => {
    const splitAt = options.splitAt;
    const buckets: WakeBucket[] = splitAt
      ? [
          { name: `before ${splitAt}`, kinds: new Map(), allWakes: 0, all: createCounter() },
          { name: `from ${splitAt}`, kinds: new Map(), allWakes: 0, all: createCounter() },
        ]
      : [{ name: "", kinds: new Map(), allWakes: 0, all: createCounter() }];
    const woken = splitAt ? createCounter() : buckets[0]!.all;
    const wakeRows = tables.wakes;
    for (let i = 0; i < wakeRows.length; i++) {
      const row = wakeRows[i]!;
      const bucket = splitAt !== undefined && row.day >= splitAt ? buckets[1]! : buckets[0]!;
      let kind = bucket.kinds.get(row.kind);
      if (!kind) {
        kind = { wakes: 0, threads: createCounter() };
        bucket.kinds.set(row.kind, kind);
      }
      kind.wakes += row.wakes;
      countThread(kind.threads, row.harness, row.id);
      bucket.allWakes += row.wakes;
      countThread(bucket.all, row.harness, row.id);
      if (splitAt !== undefined) countThread(woken, row.harness, row.id);
    }
    const sections = buckets.map((bucket) => {
      const entries = [...bucket.kinds.entries()];
      if (entries.length > 1) {
        entries.sort(([a, x], [b, y]) => y.wakes - x.wakes || (a < b ? -1 : +(a > b)));
      }
      const rows: QueryRow[] = [];
      for (let i = 0; i < entries.length; i++) {
        const [kind, each] = entries[i]!;
        rows.push({ kind, wakes: each.wakes, threads: each.threads.count });
      }
      if (rows.length > 1) {
        rows.push({ kind: "all", wakes: bucket.allWakes, threads: bucket.all.count });
      }
      return {
        title: titled("Wakes", bucket.name),
        columns: [
          { key: "kind", label: "kind" },
          { key: "wakes", label: "wakes", format: "count" as const },
          { key: "threads", label: "threads", format: "count" as const },
        ],
        rows,
      };
    });
    const total = woken.count;
    let matched = 0;
    if (total > 0) {
      const wokenMap = woken.byHarness;
      let remaining = total;
      let lastHarness: string | undefined;
      let lastIds: Set<string> | undefined;
      let lastMissId: string | undefined;
      const runs = tables.runs;
      for (let i = 0; i < runs.length; i++) {
        const row = runs[i]!;
        if (row.harness !== lastHarness) {
          lastHarness = row.harness;
          lastIds = wokenMap.get(lastHarness);
          lastMissId = undefined;
        }
        if (lastIds === undefined || row.id === lastMissId) continue;
        if (lastIds.has(row.id)) {
          lastIds.delete(row.id);
          matched += 1;
          if (lastIds.size === 0) {
            wokenMap.delete(lastHarness);
            lastIds = undefined;
          }
          if (--remaining === 0) break;
        }
        lastMissId = row.id;
      }
    }
    return {
      sections,
      coverage: [
        {
          join: "woken threads with requests in runs",
          matched,
          total,
          unit: "threads",
        },
      ],
      notes: [
        "A wake is a main-conversation message whose text starts with a notification's prefix: pull (the host's pull-request update), schedule, agent (another thread's message), relay (sent through the host's tools), delegate (a delegated task's result), task (a background task's notification), cancelled (background work a restart cancelled).",
        "Counted on the day the message was written; only the kind is kept, never the text. Claude Code transcripts only.",
      ],
    };
  },
});
