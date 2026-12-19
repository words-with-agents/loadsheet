import { defineQuery, periods, titled, type QueryRow } from "./query.ts";

export const costPerMergedPull = defineQuery({
  id: "cost-per-merged-pull",
  title: "Tokens per merged pull request",
  why: "How many tokens a thread spends for each pull request it gets merged, by project and model: which models ship for less, and which projects cost more per change.",
  when: "After changing models or workflows, with --split-at the day of the change.",
  related: ["spend-after-pull", "spend-share"],
  run: (tables, options) => {
    const threadTokens = new Map<string, number>();
    for (const row of tables.runs) {
      const key = `${row.harness} ${row.id}`;
      threadTokens.set(key, (threadTokens.get(key) ?? 0) + row.tokens);
    }
    const pullsOf = new Map<string, number>();
    for (const pull of tables.pulls) {
      if (pull.thread === null) continue;
      const key = `${pull.harness} ${pull.thread}`;
      pullsOf.set(key, (pullsOf.get(key) ?? 0) + 1);
    }
    let joined = 0;
    const sections = periods(options.splitAt).map(({ name, has }) => {
      const groups = new Map<
        string,
        {
          project: string;
          model: string;
          pulls: number;
          merged: number;
          joined: number;
          /** Merged pull requests whose thread has tokens: the denominator for per merged. */
          mergedJoined: number;
          tokens: number;
        }
      >();
      for (const pull of tables.pulls) {
        if (!has(pull.day)) continue;
        const key = `${pull.project}\u0000${pull.model}`;
        const group = groups.get(key) ?? {
          project: pull.project,
          model: pull.model,
          pulls: 0,
          merged: 0,
          joined: 0,
          mergedJoined: 0,
          tokens: 0,
        };
        group.pulls += 1;
        if (pull.state === "merged") group.merged += 1;
        const thread = pull.thread === null ? undefined : `${pull.harness} ${pull.thread}`;
        const tokens = thread === undefined ? undefined : threadTokens.get(thread);
        if (thread !== undefined && tokens !== undefined) {
          group.joined += 1;
          if (pull.state === "merged") group.mergedJoined += 1;
          joined += 1;
          // A thread's tokens are split evenly among the pull requests it linked.
          group.tokens += tokens / pullsOf.get(thread)!;
        }
        groups.set(key, group);
      }
      const rows: QueryRow[] = [...groups.values()]
        .sort(
          (a, b) =>
            b.tokens - a.tokens ||
            b.pulls - a.pulls ||
            (a.project < b.project ? -1 : +(a.project > b.project)),
        )
        .map((group) => ({
          project: group.project,
          model: group.model,
          pulls: group.pulls,
          merged: group.merged,
          joined: group.joined,
          // Nothing joined: no estimate rather than 0.
          tokens: group.joined ? Math.round(group.tokens) : null,
          perMerged: group.mergedJoined ? Math.round(group.tokens / group.mergedJoined) : null,
          covered: group.joined === 0 ? "none" : group.joined < group.pulls ? "partial" : "full",
        }));
      return {
        title: titled("Pull requests by project and model", name),
        columns: [
          { key: "project", label: "project" },
          { key: "model", label: "model" },
          { key: "pulls", label: "pulls", format: "count" as const },
          { key: "merged", label: "merged", format: "count" as const },
          { key: "joined", label: "with tokens", format: "count" as const },
          { key: "tokens", label: "thread tokens", format: "tokens" as const },
          { key: "perMerged", label: "per merged", format: "tokens" as const },
          { key: "covered", label: "covered" },
        ],
        rows,
      };
    });
    return {
      sections,
      coverage: [
        {
          join: "pull requests whose thread has tokens in runs",
          matched: joined,
          total: tables.pulls.length,
          unit: "pulls",
        },
      ],
      notes: [
        "Thread tokens: every run of the linking thread in the range, main and subagent, split evenly among the pull requests it linked.",
        "Per merged: the thread tokens of the group's pull requests that have them, open and closed ones included, over those of them that merged; – when none merged.",
        "Covered: full when every pull request in the group has thread tokens, partial when some have none, none when none do; partial estimates rest on part of the group.",
        "Model: the linking thread's model when it linked the pull request, as the host recorded it.",
      ],
    };
  },
});
