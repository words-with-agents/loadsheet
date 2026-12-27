import { memoryFiles, type Files } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import { claudeCode } from "../src/index.ts";
import { promptScan } from "../src/prompt-scan.ts";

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
  it.each([
    ["skills/a/SKILL.md", "skills/a/", "skills/a/docs\\win.md"],
    ["skills//b/../a/SKILL.md", "skills/a/", "skills/a/docs\\win.md"],
    ["C:/skills/a/SKILL.md", "C:/skills/a/", "C:/skills/a/docs/win.md"],
  ])("normalizes relative references from %s before deduplication", async (file, prefix, win) => {
    const paths: string[] = [];
    const files = {
      ...memoryFiles({}),
      exists: async (path: string) => {
        paths.push(path);
        return true;
      },
    };
    const links = [
      "docs/guide.md",
      "./docs/guide.md",
      "docs//guide.md",
      "docs/./guide.md",
      "../a/docs/guide.md",
      "docs%5Cwin.md",
      "docs/",
      "./",
      "D:/ignore.md",
    ];
    await promptScan(files, file, links.map((path) => `[link](${path})`).join(" "));
    expect(paths).toEqual([`${prefix}docs/guide.md`, win, `${prefix}docs`, prefix.slice(0, -1)]);
  });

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

  it("caches missingReferences per shared once for home/absolute paths and keeps relative paths separate", async () => {
    const worked = new Map<(text: string) => unknown, Map<string, unknown>>();
    const sharedOnce: NonNullable<Files["once"]> = <T>(work: (text: string) => T, text: string) => {
      let map = worked.get(work);
      if (!map) worked.set(work, (map = new Map()));
      if (!map.has(text)) map.set(text, work(text));
      return map.get(text) as T;
    };
    const body = "Read [a](ref/a.md), [a2](ref/a.md#sec), and [b](ref/missing.md).";
    let probes = 0;
    const makeFiles = (existing: Record<string, string>): Files => {
      const mem = memoryFiles(existing);
      return {
        ...mem,
        once: sharedOnce,
        exists: async (path) => {
          probes += 1;
          return mem.exists(path);
        },
      };
    };

    const h1 = makeFiles({ "~/.agents/skills/s/ref/a.md": "ok" });
    const h2 = makeFiles({ "~/.agents/skills/s/ref/a.md": "ok" });
    const [r1, r2] = await Promise.all([
      promptScan(h1, "~/.agents/skills/s/SKILL.md", body),
      promptScan(h2, "~/.agents/skills/s/SKILL.md", body),
    ]);
    expect(r1).toEqual({ missingReferences: 1 });
    expect(r2).toEqual({ missingReferences: 1 });
    // Two unique relative paths (ref/a.md and ref/missing.md) probed once across both harnesses.
    expect(probes).toBe(2);

    // No relative links skips exists() altogether.
    const before = probes;
    expect(await promptScan(h1, "~/.agents/skills/s/NO_LINKS.md", "Plain prose only.")).toEqual({});
    expect(probes).toBe(before);

    // Relative paths (e.g. plugin subFiles) are not cached across different roots.
    const pluginA = makeFiles({ "skills/s/ref/a.md": "ok", "skills/s/ref/missing.md": "present" });
    const pluginB = makeFiles({});
    expect(await promptScan(pluginA, "skills/s/SKILL.md", body)).toEqual({});
    expect(await promptScan(pluginB, "skills/s/SKILL.md", body)).toEqual({ missingReferences: 2 });
  });
});
