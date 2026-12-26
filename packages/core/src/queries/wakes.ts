import { defineQuery, periods, titled, type QueryRow } from "./query.ts";

export const wakes = defineQuery({
  id: "wakes",
  title: "Turns a notification started",
  why: "How many turns the harness started with a notification it wrote, a pull request's update, a scheduled task or another agent's message, rather than the user: work that runs, and costs, while nobody is typing.",
  when: "After changing how agents watch pull requests, schedule work or message each other, with --split-at the day of the change.",
  related: ["spend-after-pull", "subagent-cost"],
  run: (tables, options) => {
    const sections = periods(options.splitAt).map(({ name, has }) => {
      const kinds = new Map<string, { wakes: number; threads: Set<string> }>();
      const all = { wakes: 0, threads: new Set<string>() };
      for (const row of tables.wakes) {
        if (!has(row.day)) continue;
        const kind = kinds.get(row.kind) ?? { wakes: 0, threads: new Set<string>() };
        const thread = `${row.harness} ${row.id}`;
        kind.wakes += row.wakes;
        kind.threads.add(thread);
        kinds.set(row.kind, kind);
        all.wakes += row.wakes;
        all.threads.add(thread);
      }
      const rows: QueryRow[] = [...kinds]
        .sort(([a, x], [b, y]) => y.wakes - x.wakes || (a < b ? -1 : +(a > b)))
        .map(([kind, each]) => ({ kind, wakes: each.wakes, threads: each.threads.size }));
      if (rows.length > 1) rows.push({ kind: "all", wakes: all.wakes, threads: all.threads.size });
      return {
        title: titled("Wakes", name),
        columns: [
          { key: "kind", label: "kind" },
          { key: "wakes", label: "wakes", format: "count" as const },
          { key: "threads", label: "threads", format: "count" as const },
        ],
        rows,
      };
    });
    const woken = new Map<string, Set<string>>();
    let total = 0;
    for (const row of tables.wakes) {
      let ids = woken.get(row.harness);
      if (!ids) {
        ids = new Set();
        woken.set(row.harness, ids);
      }
      if (!ids.has(row.id)) {
        ids.add(row.id);
        total += 1;
      }
    }
    let matched = 0;
    if (total > 0) {
      let remaining = total;
      let lastHarness = "";
      let lastIds: Set<string> | undefined;
      for (const row of tables.runs) {
        if (row.harness !== lastHarness) {
          lastHarness = row.harness;
          lastIds = woken.get(lastHarness);
        }
        if (lastIds !== undefined && lastIds.has(row.id)) {
          lastIds.delete(row.id);
          matched += 1;
          if (lastIds.size === 0) {
            woken.delete(lastHarness);
            lastIds = undefined;
          }
          if (--remaining === 0) break;
        }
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
