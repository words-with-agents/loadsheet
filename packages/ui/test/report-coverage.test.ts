import { describe, expect, it } from "vite-plus/test";
import { exampleReport } from "../src/lib/examples";
import { coverage } from "../src/lib/report";

describe("installed report coverage", () => {
  it("identifies files with identical dated-prompt counts on the same machine", () => {
    const finding = exampleReport.findings.find((entry) => entry.rule === "dated-prompt")!;
    const skill = { ...finding, item: "skill:review" as const };

    expect(coverage({ ...exampleReport, findings: [finding, skill] }).slice(-2)).toEqual([
      "Claude Code on laptop: monorepo/CLAUDE.md: 7 pressure signals, 1 reasoning scaffold and 2 fossils outside code.",
      "Claude Code on laptop: review: 7 pressure signals, 1 reasoning scaffold and 2 fossils outside code.",
    ]);
  });
});
