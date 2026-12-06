import type { Fact, TranscriptFormat } from "../../src/index.ts";

export const usageFacts: Fact[] = [
  {
    type: "usage-tokens",
    day: "2026-11-24",
    via: "cli",
    project: "owner/repo",
    thread: "main",
    model: "test-model",
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheRewrite: 0,
    unsplit: 300,
  },
  {
    type: "usage-pull",
    day: "2026-11-24",
    via: "cli",
    project: "owner/repo",
    model: "test-model",
    state: "merged",
    mergeSeconds: 1800,
    commits: 2,
  },
];

/** A transcript format for the worker tests: a `start` line opens the session, `use` lines use. */
export const countingFormat: TranscriptFormat<{ day?: string }> = {
  markers: ['"t":"'],
  initial: () => ({}),
  parse(line, state): Fact[] {
    const value = JSON.parse(line) as { t: string; day?: string; item?: string };
    if (value.t === "usage") return usageFacts;
    if (value.t === "start") {
      state.day = value.day!;
      return [{ type: "session", day: state.day, via: "cli" }];
    }
    if (value.t === "use" && state.day !== undefined) {
      return [{ type: "used", day: state.day, via: "cli", item: value.item!, by: "model" }];
    }
    return [];
  },
};
