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
});
