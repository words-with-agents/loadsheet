import { QUERY_TABLES, queryTables, type QueryTables } from "@loadsheet/core";
import { splitRecordedProject, sumTallies, type Tally } from "@loadsheet/kit";
import { expect, it, vi } from "vite-plus/test";
import { queryTally, sqlAnswer } from "../src/query.ts";

const day = "2026-11-11";
const harness = "codex";
const at = Date.parse(day) / 1000;
const all = new Set(QUERY_TABLES.map(({ key }) => key));

const part = (project: string, id: string): Tally => {
  const key = { harness, via: "cli", project };
  const thread = { ...key, day, thread: "main" } as const;
  const model = "gpt-6";
  const counts = {
    requests: 1,
    input: 20,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    reasoning: 0,
    activeSeconds: 1,
    unsplit: 0,
  };
  return {
    sessions: [],
    cells: [],
    versions: [],
    usage: {
      sessions: [{ ...thread, sessions: 1, compacted: 0, compactions: 0, manualCompactions: 0 }],
      tokens: [{ ...thread, model, ...counts, cacheRewrite: 0 }],
      skills: [{ ...thread, item: "skill:check", calls: 1 }],
    },
    spend: [{ ...key, id, model, runs: [at, at, 1, 25, 20, 0] }],
    threadTokens: [{ ...key, day, id, model, ...counts, first: at, last: at }],
    threadTools: [{ day, harness, id, tool: "read", calls: 2, errors: 0 }],
    firsts: [{ ...key, day, id, at, tokens: 20 }],
    wakes: [{ ...key, day, id, kind: "pull", wakes: 1 }],
  };
};

it("folds checkouts with each other and existing repository rows for every project table", () => {
  const projects = ["acme/app@~/one", "acme/app@~/two", "acme/app", "~/local"];
  const tally = sumTallies(projects.map((project) => part(project, "a")));
  const original = structuredClone(tally);
  const expected = sumTallies(projects.map((project) => part(project.split("@")[0]!, "a")));
  const rows = (input: Tally, only: ReadonlySet<keyof QueryTables>) =>
    queryTables(
      [{ harness, tally: input, items: [] }],
      { since: day, until: day },
      undefined,
      only,
    );
  expect(queryTally(tally, splitRecordedProject, sumTallies, all)).toStrictEqual(expected);
  for (const key of all) {
    const only = new Set([key]);
    const result = queryTally(tally, splitRecordedProject, sumTallies, only);
    expect(rows(result, only)).toStrictEqual(rows(expected, only));
    expect(result.threadTools).toBe(tally.threadTools);
    if (key !== "runs") expect(result.spend).toBe(tally.spend);
  }
  expect(tally).toStrictEqual(original);
});

it("reuses runs when distinct threads record separate checkouts", () => {
  const tally = sumTallies([part("acme/app@~/one", "a"), part("acme/app@~/two", "b")]);
  const result = queryTally(tally, splitRecordedProject, sumTallies, all);
  expect(result).toStrictEqual(sumTallies([part("acme/app", "a"), part("acme/app", "b")]));
  expect(result.spend![0]!.runs).toBe(tally.spend![0]!.runs);
  expect(queryTally(tally, splitRecordedProject, sumTallies, new Set(["items"]))).toBe(tally);
  expect(queryTally(result, splitRecordedProject, sumTallies, all)).toBe(result);
});

it("looks up an unrecorded project only once across all selected tables", () => {
  const tally = sumTallies([part("~/local", "a"), part("~/local", "b")]);
  const split = vi.fn(splitRecordedProject);
  expect(queryTally(tally, split, sumTallies, all)).toBe(tally);
  expect(split).toHaveBeenCalledExactlyOnceWith("~/local");
});

it("keeps duplicate SQL labels, nulls and column order in the rendered table", () => {
  const columns = ["name", "name", "0"];
  const rows = [
    ["one", null, 1],
    ["two", "second", 0],
  ];
  expect(sqlAnswer(columns, rows)).toStrictEqual({
    sections: [
      {
        title: "Result",
        columns: columns.map((label, index) => ({ key: String(index), label })),
        rows: rows.map((row) => Object.fromEntries(row.map((value, i) => [String(i), value]))),
      },
    ],
    coverage: [],
    notes: ["2 rows"],
  });
});
