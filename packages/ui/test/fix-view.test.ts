import { parseReport, type Finding, type Fix } from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import example from "../../../examples/report.example.json";
import {
  agentPrompt,
  coverage,
  evidence,
  findingName,
  fixesOn,
  fixView,
  fixViews,
  hasOverrideNotes,
} from "../src/lib/report";

describe("the fix for a heavy memory index", () => {
  const report = parseReport(example);
  const finding = report.findings.find((f) => f.rule === "heavy-memory")!;
  const path = "~/.claude/projects/~-work-monorepo/memory/MEMORY.md";
  it("reports measured size without claiming the index was loaded", () => {
    expect(evidence({ ...finding, evidence: { lines: 250, chars: 30_000 } }, report)).toBe(
      "250 lines and 30,000 characters on disk. Session loads are not verified.",
    );
  });
  const text = (lines: number, chars: number) =>
    fixView(
      {
        ...finding,
        fixes: [{ ...finding.fixes[0]!, run: undefined }],
        evidence: { ...finding.evidence, lines, chars },
      },
      report,
    )?.text;

  it("names the limit the index is over, or both", () => {
    const { maxLines, maxChars } = finding.evidence as Record<string, number>;
    expect(text(maxLines! + 1, 10)).toBe(`Shorten ${path} to under ${maxLines} lines`);
    expect(text(1, maxChars! + 1)).toBe(
      `Shorten ${path} to under ${maxChars!.toLocaleString("en-US")} characters`,
    );
    expect(text(maxLines! + 1, maxChars! + 1)).toBe(
      `Shorten ${path} to under ${maxLines} lines and ${maxChars!.toLocaleString("en-US")} characters`,
    );
  });

  it("keeps the shortening limits when the fix has a read-only locator", () => {
    const fix = { ...finding.fixes[0]!, run: "node -e 'console.log(123)'" };
    const view = fixView({ ...finding, fixes: [fix] }, report);
    expect(view).toEqual({
      type: "ask",
      hasCommand: true,
      text: `Shorten the memory index to under 30 lines and 4,000 characters. To locate it, run: ${fix.run}`,
    });
  });

  it("includes the character limit for an oversized copy grouped with a line-heavy copy", () => {
    const prompt = agentPrompt(
      [
        {
          ...finding,
          evidence: {
            lines: 31,
            chars: 100,
            maxLines: 30,
            maxChars: 4_000,
            oversizedBytes: 1_100_000,
          },
          fixes: [
            { ...finding.fixes[0]!, machine: "laptop", run: "locate-laptop" },
            { ...finding.fixes[0]!, machine: "server", run: "locate-server" },
          ],
        },
      ],
      report,
    );
    expect(prompt).toContain(
      "On server: Shorten the memory index to under 30 lines and 4,000 characters. To locate it, run: locate-server",
    );
  });
});

it("copies each memory command with its own machine, including the stale index edit", () => {
  const report = parseReport(example);
  const heavy = report.findings.find((finding) => finding.rule === "heavy-memory")!;
  const stale = report.findings.find((finding) => finding.rule === "stale-memory")!;
  const [archive, shorten] = stale.fixes;
  const machines = ["laptop", "server"];
  const prompt = agentPrompt(
    [
      {
        ...heavy,
        fixes: machines.map((machine) => ({
          ...heavy.fixes[0]!,
          machine,
          run: `heavy-${machine}`,
        })),
      },
      {
        ...stale,
        item: heavy.item,
        fixes: machines.flatMap((machine) => [
          { ...archive!, machine, run: `archive-${machine}` },
          { ...shorten!, machine, run: `index-${machine}` },
        ]),
      },
    ],
    report,
  );
  const lines = prompt.split("\n");
  expect(lines.filter((line) => line.includes("Recommended fix:"))).toHaveLength(6);
  for (const machine of machines) {
    const labeled = lines.filter((line) => line.includes(`On ${machine}:`));
    expect(labeled).toEqual([
      expect.stringContaining(`run: heavy-${machine}`),
      expect.stringContaining(`archive-${machine}`),
      expect.stringContaining(`run: index-${machine}`),
    ]);
    expect(labeled[2]).toContain("Shorten");
  }
});

it("lists shared changes once without widening their machine scope", () => {
  const report = parseReport(example);
  const budget: Fix = {
    action: "set",
    path: "~/.claude/settings.json",
    set: { key: "env.SLASH_COMMAND_TOOL_CHAR_BUDGET", value: "71181" },
  };
  const hidden = (machines: string[][]) =>
    report.findings
      .filter((f) => f.rule === "invisible-skill")
      .map((f, index) => ({
        ...f,
        fixes: machines[index]!.map((machine) => ({ ...budget, machine })),
      }));
  const lines = (machines: string[][]) =>
    agentPrompt(hidden(machines), report)
      .split("\n")
      .filter((line) => line.startsWith("   Recommended fix: "));
  const set = "Set env.SLASH_COMMAND_TOOL_CHAR_BUDGET: 71181 in ~/.claude/settings.json";
  expect(lines([["laptop", "server"], ["laptop"]])).toEqual([
    `   Recommended fix: [A1] On laptop: ${set}`,
    `   Recommended fix: On server: ${set}`,
    "   Recommended fix: Same action as [A1] under finding 1.",
  ]);
  expect(
    lines([
      ["laptop", "server"],
      ["laptop", "server"],
    ]),
  ).toEqual([
    `   Recommended fix: [A1] On laptop and server: ${set}`,
    "   Recommended fix: Same action as [A1] under finding 1.",
  ]);
});

describe("the fix for a long skill description", () => {
  const report = parseReport(example);
  const finding = report.findings.find((f) => f.rule === "expensive-description")!;
  const limit = report.config.rules["expensive-description"].maxChars.toLocaleString("en-US");
  const view = (extra: Partial<Fix>) =>
    fixView({ ...finding, fixes: [{ ...finding.fixes[0]!, ...extra }] }, report)?.text;

  it("asks to shorten a hand-made skill where it is", () => {
    expect(view({ managedBy: undefined, pack: undefined })).toBe(
      `Shorten the description of the api-designer skill in ${finding.fixes[0]!.path} to ${limit} characters`,
    );
  });

  it("copies separate shortening targets and groups only identical advice", () => {
    const installed = { ...finding.fixes[0]!, managedBy: "skills", pack: "acme/skills" } as const;
    const fleet = {
      ...finding,
      fixes: [
        { ...installed, machine: "laptop", managedBy: undefined, pack: undefined },
        { ...installed, machine: "server" },
        { ...installed, machine: "desktop" },
        { ...installed, machine: "other", pack: "other/skills" },
      ],
    };
    const [header] = agentPrompt([fleet], report).split("\n");
    const lines = agentPrompt([fleet], report).split("\nFindings:\n")[1]!.split("\n");
    const [local, shared, other] = fixViews(fleet, report).map((view) => view.text);
    expect(header).toContain("3 fixes");
    expect(local).toContain(
      `On laptop: Shorten the description of the api-designer skill in ${installed.path}`,
    );
    expect(local).not.toContain("acme/skills");
    expect(shared).toMatch(/On server and desktop: .* in acme\/skills .*npx skills update/u);
    expect(other).toMatch(/On other: .* in other\/skills/u);
    expect(lines[0]).toMatch(/^1\. Long description: api-designer\. /u);
    expect(lines.slice(1)).toEqual(
      [local, shared, other].map((text) => `   Recommended fix: ${text}`),
    );
  });

  it("deduplicates cmd, set and ask views by all fields without delimiter collisions", () => {
    const base = finding.fixes[0]!;
    const mixed = {
      ...finding,
      fixes: [
        { ...base, run: "cmd-a", machine: "m1" },
        { ...base, run: "cmd-a", machine: "m2" },
        { ...base, run: undefined, path: "a:b/c", set: { key: "k", value: "v" }, machine: "m1" },
        { ...base, run: undefined, path: "a/b:c", set: { key: "k", value: "v" }, machine: "m2" },
        { ...base, run: undefined, path: "a/b:c", set: { key: "k", value: "v" }, machine: "m3" },
        {
          ...base,
          run: undefined,
          managedBy: undefined,
          pack: undefined,
          path: "~/.claude/skills/x/SKILL.md",
          machine: "m1",
        },
        {
          ...base,
          run: undefined,
          managedBy: undefined,
          pack: undefined,
          path: "~/.claude/skills/x/SKILL.md",
          machine: "m2",
        },
      ] satisfies Fix[],
    };
    const views = fixViews(mixed, report);
    expect(views).toEqual([
      { type: "cmd", text: "cmd-a" },
      { type: "set", text: "k: v", file: "c" },
      { type: "set", text: "k: v", file: "b:c" },
      {
        type: "ask",
        text: `On m1 and m2: Shorten the description of the api-designer skill in ~/.claude/skills/x/SKILL.md to ${limit} characters`,
      },
    ]);
  });

  it.each([
    ["claude-code", "~/.claude/skills/api-designer/SKILL.md", "acme/skills"],
    ["codex", "acme/skills", "~/.claude/skills/api-designer/SKILL.md"],
  ])("only shows and copies shortening targets for %s", (harness, included, excluded) => {
    const installed = { ...finding.fixes[0]!, machine: "laptop" };
    const scopedReport = {
      ...report,
      findings: [
        {
          ...finding,
          where: ["claude-code", "codex"].map((harness) => ({ machine: "laptop", harness })),
          fixes: [
            {
              ...installed,
              harnesses: ["claude-code"],
              path: "~/.claude/skills/api-designer/SKILL.md",
              managedBy: undefined,
              pack: undefined,
            },
            { ...installed, harnesses: ["codex"], managedBy: "skills", pack: "acme/skills" },
            { ...installed, harnesses: ["claude-code", "codex"], pack: "shared/skills" },
            { ...installed, harnesses: undefined, pack: "unscoped/skills" },
          ] satisfies Fix[],
        },
      ],
    };
    const findings = fixesOn(scopedReport, harness);
    const views = findings.flatMap((f) => fixViews(f, scopedReport));
    expect(views).toHaveLength(3);
    const prompt = agentPrompt(findings, scopedReport);
    for (const text of [views.map((view) => view.text).join("\n"), prompt]) {
      expect(text).toContain(included);
      expect(text).toContain("shared/skills");
      expect(text).toContain("unscoped/skills");
      expect(text).not.toContain(excluded);
    }
  });

  it.each([
    [
      { managedBy: "skills", pack: "acme/skills" },
      "in acme/skills (or ask its author): `npx skills update` replaces the installed copy",
    ],
    [
      { managedBy: "fleetrc", pack: "mine" },
      "in fleetrc's mine source: an edit of the installed copy blocks fleetrc's later syncs",
    ],
    [
      { managedBy: "plugin", pack: "tools" },
      "in the tools plugin's source (or ask its author): a plugin update replaces the installed copy",
    ],
  ] as const)("sends the change to the source of a managed skill (%o)", (managed, where) => {
    expect(view(managed)).toBe(
      `Shorten the description of the api-designer skill to ${limit} characters ${where}`,
    );
  });
});

describe("the one prompt for the selected agent's report", () => {
  const report = parseReport(example);
  const fixable = report.findings.filter((f) => f.fixes.length);
  const prompt = agentPrompt(fixable, report);
  const [head = "", body = ""] = prompt.split("\nFindings:\n");
  const entries = body.split(/\n(?=\d+\. )/u);

  it("asks for a grouped, keep-skip-change round before it changes anything", () => {
    expect(head.trim().split("\n")).toHaveLength(1);
    expect(head).toMatch(/\d+ fixes? from loadsheet/u);
    expect(head).toContain("up to five keep, skip or change questions");
    expect(head).toContain("dependent edits together");
    expect(head).toContain("list every action and its target before asking for approval");
    expect(head).toContain("show the revised actions and wait for approval");
    expect(head).toContain("Apply only approved actions at their source");
  });

  it("lists every finding with its what, why and recommended fix", () => {
    expect(entries).toHaveLength(fixable.length);
    entries.forEach((entry, index) => {
      const finding = fixable[index]!;
      const [found, ...fixes] = entry.split("\n");
      expect(found).toMatch(new RegExp(`^${index + 1}\\. `, "u"));
      expect(found).toContain(evidence(finding, report));
      expect(fixes.length).toBeGreaterThan(0);
      expect(fixes.every((line) => line.startsWith("   Recommended fix: "))).toBe(true);
    });
    const unused = fixable.find((f) => f.rule === "dead-skill")!;
    const entry = entries[fixable.indexOf(unused)]!;
    expect(entry).toContain(`Never used: ${unused.item!.replace(/^skill:/u, "")}.`);
    expect(entry).toContain(fixView(unused, report)!.text);
    expect(entry).toContain(
      `saves about ${unused.savesTokens!.value.toLocaleString("en-US")} tokens`,
    );
  });

  it("leads each fix with its machine when the finding holds on several", () => {
    const unused = fixable.find((f) => f.rule === "dead-skill")!;
    const fixes = ["laptop", "server"].map((machine) => ({
      ...unused.fixes[0]!,
      machine,
      run: `fix-${machine}`,
    }));
    const prompt = agentPrompt([{ ...unused, fixes }], report);
    expect(prompt).toContain("Recommended fix: On laptop: fix-laptop\n");
    expect(prompt).toContain("Recommended fix: On server: fix-server");
  });

  it("keeps both cache settings on the only machine that needs them", () => {
    const path = "~/.claude/settings.json";
    const finding: Finding = {
      id: "cache-ttl:claude-code:cli",
      rule: "cache-ttl",
      level: "fix",
      where: ["laptop", "server"].map((machine) => ({ machine, harness: "claude-code" })),
      evidence: {},
      fixes: [
        {
          action: "set",
          path,
          machine: "laptop",
          set: { key: "env.FORCE_PROMPT_CACHING_5M", value: "0" },
        },
        { action: "set", path, machine: "laptop", set: { key: "promptCacheTtl", value: "1h" } },
      ],
    };
    const actions = (fixes: Fix[]) =>
      agentPrompt([{ ...finding, fixes }], report)
        .split("\n")
        .filter((line) => line.startsWith("   Recommended fix: "));
    const [first, second] = [
      `   Recommended fix: On laptop: Set env.FORCE_PROMPT_CACHING_5M: 0 in ${path}`,
      `   Recommended fix: On laptop: Set promptCacheTtl: 1h in ${path}`,
    ];
    expect(actions(finding.fixes)).toEqual([first, second]);
    expect(actions(finding.fixes.slice(1))).toEqual([second]);
  });

  it("leaves out a finding with no fix", () => {
    const unused = fixable[0]!;
    expect(agentPrompt([{ ...unused, fixes: [] }], report)).toContain("0 fixes");
  });
});

describe("findings without exact edits", () => {
  const report = parseReport(example);
  it("shows invalid YAML as a manual fix, never as an edit in the agent prompt", () => {
    const finding = {
      ...report.findings.find((f) => f.rule === "unparsed-frontmatter")!,
      level: "fix" as const,
      evidence: { files: 1, invalid: 1 },
      frontmatterFiles: [
        {
          machine: "laptop",
          harness: "codex",
          path: "~/.codex/skills/broken",
          status: "invalid" as const,
        },
      ],
    };
    const broken = { ...report, findings: [finding] };
    expect(fixesOn(broken, finding.where[0]!.harness)).toEqual([finding]);
    expect(findingName(finding)).toBe(finding.item!.slice("skill:".length));
    expect(evidence(finding, broken)).toContain("Correct the YAML");
    expect(evidence(finding, broken)).toContain(
      "~/.codex/skills/broken (Codex on laptop; invalid YAML)",
    );
    expect(fixViews(finding, broken)).toEqual([]);
    expect(agentPrompt([finding], broken)).not.toContain(findingName(finding));
    expect(agentPrompt([finding], broken)).not.toContain("~/.codex/skills/broken");
  });

  it("lists unobserved override names in the notes without proposing removal", () => {
    const finding = report.findings.find((f) => f.rule === "dead-override")!;
    expect(hasOverrideNotes(report, "claude-code")).toBe(true);
    expect(coverage(report).join("\n")).toContain("loadsheet did not see pr-reviewer.");
    const fleetFinding = {
      ...finding,
      where: [
        { machine: "laptop", harness: "claude-code" },
        { machine: "desktop", harness: "claude-code" },
      ],
    };
    expect(coverage({ ...report, findings: [fleetFinding] }).join("\n")).toContain(
      "Claude Code on laptop and desktop: loadsheet did not see pr-reviewer.",
    );
    expect(fixesOn(report, "claude-code")).not.toContain(finding);
    expect(agentPrompt([finding], report)).not.toContain("pr-reviewer");
  });
});
