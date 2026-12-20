import { memoryFiles } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import { claudeCode } from "../src/index.ts";

const SKILL = [
  "---",
  "name: refs",
  "description: Reads its references.",
  "---",
  "",
  "Read [the guide](references/guide.md) and [its intro](references/guide.md#intro).",
  "Then [the old notes](references/old.md) and `references/gone.md`.",
  "Read [the manual][manual] and look at ![the diagram][diagram].",
  "Run `scripts/run.sh` in the skill, and edit `src/app.ts` in the project.",
  "See [the site](https://example.com/x.md), [usage](#usage), [root](/etc/x.md), [home](~/x.md)",
  "and [far up](../../../../x.md).",
  "Write [one](references/<name>.md), `references/{name}.md` or `references/*.md`.",
  "",
  "```md",
  "[in code](references/code.md) and `references/code.md`",
  "```",
  "",
  "[manual]: references/guide.md",
  "[MANUAL]: references/shadowed.md",
  "[diagram]: references/diagram.png",
  "[unused]: references/unused.md",
  "",
].join("\n");

const inventory = (files: Record<string, string>) =>
  claudeCode.machine!.inventory(memoryFiles(files));

describe("missing references", () => {
  it("counts the relative paths a skill or instruction file names that are not there", async () => {
    const items = await inventory({
      "~/.claude/CLAUDE.md": "Follow [the rule](rules/clean.md) and [the gone one](rules/gone.md).",
      "~/.claude/rules/clean.md": "Read `SPEC.md` and `packages/core/src/x.ts` first.",
      "~/.claude/skills/refs/SKILL.md": SKILL,
      "~/.claude/skills/refs/references/guide.md": "# Guide",
      "~/.claude/skills/refs/scripts/run.sh": "echo",
    });
    expect(Object.fromEntries(items.map((item) => [item.id, item.missingReferences]))).toEqual({
      "instructions:CLAUDE.md": 1,
      "instructions:rules/clean.md": undefined,
      "skill:refs": 2,
    });
    const json = JSON.stringify(items);
    for (const text of ["old.md", "gone.md", "guide.md", "run.sh", "diagram.png"])
      expect(json).not.toContain(text);
  });

  it("ignores inline examples even when their first folder exists", async () => {
    const items = await inventory({
      "~/.claude/CLAUDE.md": "For example, `rules/example.md`.",
      "~/.claude/rules/clean.md": "# A real rule",
    });
    expect(items.every((item) => item.missingReferences === undefined)).toBe(true);
  });

  it("handles nested images, reference forms, parens, angle brackets, and code/comments", async () => {
    const items = await inventory({
      "~/.claude/CLAUDE.md": [
        "[![logo](assets/logo.png)](docs/home(1).md)",
        "See [collapsed][] and [shortcut] and [not-ref][missing].",
        'Open [spaced](<docs/my guide.md> "guide").',
        "<!-- [hidden](docs/hidden.md) -->",
        "",
        "    [indented](docs/indented.md)",
        "",
        "````md",
        "```",
        "[fenced](docs/fenced.md)",
        "```",
        "````",
        "",
        "[collapsed]:",
        "  docs/collapsed.md",
        '  "title"',
        "[shortcut]: docs/shortcut.md",
        "[not-ref]: docs/should-not-match.md",
      ].join("\n"),
      "~/.claude/assets/logo.png": "",
      "~/.claude/docs/home(1).md": "# Home",
      "~/.claude/docs/collapsed.md": "# Collapsed",
    });
    // Missing: docs/shortcut.md and docs/my guide.md (2 missing).
    // Ignored: hidden (HTML comment), indented (indented code), fenced (4-tick fence),
    // should-not-match (followed by undefined [missing] label).
    expect(items[0]?.missingReferences).toBe(2);
  });
});
