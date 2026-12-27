import { defineQuery, titled, type QueryRow } from "./query.ts";

interface ThreadAcc {
  pulls: number;
  tokens: number;
  hasRuns: boolean;
}

interface PullGroup {
  project: string;
  model: string;
  pulls: number;
  merged: number;
  joined: number;
  /** Merged pull requests whose thread has tokens: the denominator for per merged. */
  mergedJoined: number;
  tokens: number;
}

interface PeriodBucket {
  name: string;
  byProject: Map<string, Map<string, PullGroup>>;
  groups: PullGroup[];
}

export const costPerMergedPull = defineQuery({
  id: "cost-per-merged-pull",
  title: "Tokens per merged pull request",
  why: "How many tokens a thread spends for each pull request it gets merged, by project and model: which models ship for less, and which projects cost more per change.",
  when: "After changing models or workflows, with --split-at the day of the change.",
  related: ["spend-after-pull", "spend-share"],
  run: (tables, options) => {
    const threadsByHarness = new Map<string, Map<string, ThreadAcc>>();
    const pulls = tables.pulls;
    {
      let lastHarness: string | undefined;
      let lastById: Map<string, ThreadAcc> | undefined;
      for (let i = 0; i < pulls.length; i++) {
        const pull = pulls[i]!;
        if (pull.thread === null) continue;
        if (pull.harness !== lastHarness) {
          lastHarness = pull.harness;
          lastById = threadsByHarness.get(lastHarness);
          if (!lastById) {
            lastById = new Map();
            threadsByHarness.set(lastHarness, lastById);
          }
        }
        const acc = lastById!.get(pull.thread);
        if (acc) acc.pulls += 1;
        else lastById!.set(pull.thread, { pulls: 1, tokens: 0, hasRuns: false });
      }
    }
    if (threadsByHarness.size > 0) {
      let lastHarness: string | undefined;
      let lastMap: Map<string, ThreadAcc> | undefined;
      let lastId: string | undefined;
      let lastAcc: ThreadAcc | undefined;
      const runs = tables.runs;
      for (let i = 0; i < runs.length; i++) {
        const row = runs[i]!;
        if (row.harness !== lastHarness) {
          lastHarness = row.harness;
          lastMap = threadsByHarness.get(lastHarness);
          lastId = undefined;
          lastAcc = undefined;
        }
        if (lastMap === undefined) continue;
        if (row.id !== lastId) {
          lastId = row.id;
          lastAcc = lastMap.get(lastId);
        }
        if (lastAcc !== undefined) {
          lastAcc.tokens += row.tokens;
          lastAcc.hasRuns = true;
        }
      }
    }
    const splitAt = options.splitAt;
    const buckets: PeriodBucket[] = splitAt
      ? [
          { name: `before ${splitAt}`, byProject: new Map(), groups: [] },
          { name: `from ${splitAt}`, byProject: new Map(), groups: [] },
        ]
      : [{ name: "", byProject: new Map(), groups: [] }];
    let joined = 0;
    {
      let lastHarness: string | undefined;
      let lastById: Map<string, ThreadAcc> | undefined;
      for (let i = 0; i < pulls.length; i++) {
        const pull = pulls[i]!;
        const bucket = splitAt !== undefined && pull.day >= splitAt ? buckets[1]! : buckets[0]!;
        let byModel = bucket.byProject.get(pull.project);
        if (!byModel) {
          byModel = new Map();
          bucket.byProject.set(pull.project, byModel);
        }
        let group = byModel.get(pull.model);
        if (!group) {
          group = {
            project: pull.project,
            model: pull.model,
            pulls: 0,
            merged: 0,
            joined: 0,
            mergedJoined: 0,
            tokens: 0,
          };
          byModel.set(pull.model, group);
          bucket.groups.push(group);
        }
        group.pulls += 1;
        if (pull.state === "merged") group.merged += 1;
        if (pull.thread !== null) {
          if (pull.harness !== lastHarness) {
            lastHarness = pull.harness;
            lastById = threadsByHarness.get(lastHarness);
          }
          const acc = lastById?.get(pull.thread);
          if (acc !== undefined && acc.hasRuns) {
            group.joined += 1;
            if (pull.state === "merged") group.mergedJoined += 1;
            joined += 1;
            // A thread's tokens are split evenly among the pull requests it linked.
            group.tokens += acc.tokens / acc.pulls;
          }
        }
      }
    }
    const sections = buckets.map((bucket) => {
      const groups = bucket.groups;
      if (groups.length > 1) {
        groups.sort(
          (a, b) =>
            b.tokens - a.tokens ||
            b.pulls - a.pulls ||
            (a.project < b.project ? -1 : +(a.project > b.project)),
        );
      }
      const rows: QueryRow[] = [];
      for (let i = 0; i < groups.length; i++) {
        const group = groups[i]!;
        rows.push({
          project: group.project,
          model: group.model,
          pulls: group.pulls,
          merged: group.merged,
          joined: group.joined,
          // Nothing joined: no estimate rather than 0.
          tokens: group.joined ? Math.round(group.tokens) : null,
          perMerged: group.mergedJoined ? Math.round(group.tokens / group.mergedJoined) : null,
          covered: group.joined === 0 ? "none" : group.joined < group.pulls ? "partial" : "full",
        });
      }
      return {
        title: titled("Pull requests by project and model", bucket.name),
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
