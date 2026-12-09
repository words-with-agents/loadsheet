import { wrappedData } from "@loadsheet/core";
import { describe, expect, it } from "vite-plus/test";
import { exampleReport } from "../src/index";
import { COPY } from "../src/lib/wrapped/copy";
import { createContext } from "../src/lib/wrapped/story/state";

const data = wrappedData(exampleReport)!;

/** `count` days from `first`, `step` days apart. */
const every = (first: string, step: number, count: number) =>
  Array.from({ length: count }, (_, i) =>
    new Date(Date.parse(`${first}T00:00:00Z`) + i * step * 864e5).toISOString().slice(0, 10),
  );

/** The days slide's rows for a window from `firstDay` to `lastDay` where each harness used `days`. */
const rows = (perHarness: Record<string, string[]>, firstDay: string, lastDay: string) =>
  createContext(
    {
      ...data,
      harnesses: Object.keys(perHarness).map((harness) => ({ ...data.harnesses[0]!, harness })),
      window: { ...data.window, firstDay, lastDay, perHarness },
    },
    COPY,
  ).HARNESS_ROWS.map(({ h, n, runs, more }) => ({ h, n, runs, more }));

describe("the days slide's rows", () => {
  it("draws a run per stretch of consecutive days, so a pause shows", () => {
    expect(
      rows(
        {
          "copilot-chat": ["2026-02-09", "2026-02-16", "2026-02-17", "2026-02-27", "2026-03-04"],
        },
        "2026-02-01",
        "2026-03-04",
      ),
    ).toEqual([
      {
        h: "copilot-chat",
        n: 5,
        runs: [
          [8, 1],
          [15, 2],
          [26, 1],
          [31, 1],
        ],
        more: ["r0-0", "r0-1", "r0-2"],
      },
    ]);
  });

  it("keeps every weekend of a year apart, and sorts rows by days used", () => {
    const weekends = every("2026-01-03", 7, 52).flatMap((saturday) => every(saturday, 1, 2));
    const [codex, pi] = rows({ pi: ["2026-01-03"], codex: weekends }, "2026-01-01", "2026-12-31");
    expect(codex).toMatchObject({ h: "codex", n: 104 });
    expect(codex!.runs).toHaveLength(52);
    expect(codex!.runs.slice(0, 2)).toEqual([
      [2, 2],
      [9, 2],
    ]);
    expect(pi).toEqual({ h: "pi", n: 1, runs: [[2, 1]], more: [] });
  });

  it("keeps a 1-day pause in a long window", () => {
    const [row] = rows(
      { codex: ["2026-01-01", "2026-01-02", "2026-01-04"] },
      "2026-01-01",
      "2027-03-24",
    );
    expect(row!.runs).toEqual([
      [0, 2],
      [3, 1],
    ]);
  });
});
