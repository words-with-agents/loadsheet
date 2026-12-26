import { expect, it } from "vite-plus/test";
import { foldFacts } from "../src/fold.ts";
import { sortedValues } from "../src/sum-cells.ts";

it("orders sorted and reversed maps by UTF-16 code unit, including empty and NUL fields", () => {
  const keys = ["", "\0", "A", "A\0", "A\0Z", "A\0é", "a", "é", "😀", "\ue000"];
  const entries = keys.map((key, index) => [key, index] as const);
  const expected = entries.map(([, index]) => index);
  expect(sortedValues(new Map(entries))).toStrictEqual(expected);
  expect(sortedValues(new Map(entries.reverse()))).toStrictEqual(expected);
});

it("sorts tools inside each day, harness and conversation after revisiting a group", () => {
  const day = "2026-11-01";
  const base = { type: "usage-tool", day, thread: "main", threadId: "b" } as const;
  const tally = foldFacts("h", [
    { ...base, tool: "é" },
    { ...base, tool: "Z", agent: "x", thread: "subagent" },
    { ...base, tool: "A", threadId: "a" },
    { ...base, tool: "A\0b" },
    { ...base, tool: "é", errors: 1 },
    { ...base, tool: "Z", day: "2026-10-31" },
  ]);
  expect(
    tally.threadTools?.map((c) => [c.day, c.id, c.agent, c.tool, c.calls, c.errors]),
  ).toStrictEqual([
    ["2026-10-31", "b", undefined, "Z", 1, 0],
    [day, "a", undefined, "A", 1, 0],
    [day, "b", undefined, "A\0b", 1, 0],
    [day, "b", undefined, "é", 2, 1],
    [day, "b", "x", "Z", 1, 0],
  ]);
  expect(tally.usage?.tools?.map((c) => [c.day, c.thread, c.tool, c.calls])).toStrictEqual([
    ["2026-10-31", "main", "Z", 1],
    [day, "main", "A", 1],
    [day, "main", "A\0b", 1],
    [day, "main", "é", 2],
    [day, "subagent", "Z", 1],
  ]);
});
