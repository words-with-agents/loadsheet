import { describe, expect, it } from "vite-plus/test";
import { pullSpends } from "../src/index.ts";

const common = {
  day: "2026-11-21",
  harness: "claude-code",
  via: "t3-code",
  project: "site",
  model: "test",
};
const main = {
  ...common,
  id: "t1",
  thread: "main",
  agent: null,
  agentType: null,
  parent: null,
  context: 0,
} as const;
const link = (linkedAt: number, project: string) => ({
  ...common,
  state: "open",
  thread: main.id,
  linkedAt,
  project,
});

describe("pullSpends", () => {
  it("splits out-of-order runs at links and prompts, sharing simultaneous links in input order", () => {
    const pulls = [link(30, "last"), link(10, "one"), link(20, "next"), link(10, "two")];
    const agent = { ...main, thread: "subagent", agent: "a1" } as const;
    const runs = [
      { ...main, first: 30, last: 30, since: 30, tokens: 9, requests: 1 },
      { ...main, first: 25, last: 26, since: 25, tokens: 100, requests: 3 },
      { ...agent, first: 10, last: 10, since: -1, tokens: 1, requests: 1 },
      { ...main, first: 20, last: 20, since: 10, tokens: 4, requests: 1 },
      { ...agent, first: 0, last: 40, since: null, tokens: 400, requests: 8 },
    ];
    expect(pullSpends({ pulls, runs })).toEqual({
      linked: 4,
      joined: 4,
      unbounded: 0,
      spanning: 1200,
      spends: [
        { pull: pulls[1], tokens: 51, requests: 2, runs: 2, seconds: 10 },
        { pull: pulls[3], tokens: 50, requests: 1, runs: 2, seconds: 10 },
        { pull: pulls[2], tokens: 54, requests: 2, runs: 2, seconds: 5 },
        { pull: pulls[0], tokens: 109, requests: 3, runs: 2, seconds: 10 },
      ],
    });
  });

  it("preserves first link order across harnesses and skips unrelated runs", () => {
    const pulls = [
      link(10, "first"),
      { ...link(10, "second"), harness: "codex" },
      { ...link(10, "third"), thread: "t2" },
      { ...link(10, "missing"), thread: "t3" },
    ];
    const run = { ...main, first: 10, last: 10, since: 0, tokens: 1, requests: 1 };
    const runs = [
      { ...run, id: "t2", tokens: 3 },
      run,
      { ...run, harness: "codex", tokens: 2 },
      ...Array.from({ length: 100 }, (_, i) => ({ ...run, id: `other-${i}` })),
      run,
    ];
    expect(pullSpends({ pulls, runs })).toMatchObject({
      linked: 4,
      joined: 3,
      spends: [
        { pull: pulls[0], tokens: 2, runs: 2 },
        { pull: pulls[1], tokens: 2, runs: 1 },
        { pull: pulls[2], tokens: 3, runs: 1 },
      ],
    });
    expect(pullSpends({ pulls: [], runs }).spends).toEqual([]);
  });

  it("keeps fractional shares in input order when rounding a half token", () => {
    const pulls = [link(30, "one")];
    const runs = [2, 2, 11].map((first) => ({
      ...main,
      first,
      last: first + 30,
      since: 0,
      tokens: 1,
      requests: 1,
    }));
    expect(pullSpends({ pulls, runs }).spends[0]).toMatchObject({ tokens: 1, requests: 1 });
    expect(pullSpends({ pulls, runs: runs.toReversed() }).spends[0]).toMatchObject({
      tokens: 0,
      requests: 0,
    });
  });
});
