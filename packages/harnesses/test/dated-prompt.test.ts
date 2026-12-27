import { memoryFiles } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import { datedPrompt } from "../src/dated-prompt.ts";
import { claudeCode } from "../src/index.ts";

const DATED = [
  "# Rules",
  "",
  "IMPORTANT: You MUST run the tests. NEVER push to main!!",
  "Be extra careful with migrations.",
  "Think step by step before you answer.",
  "Plan in a <scratchpad> first.",
  "Hold all findings for the final response.",
  "Double-check your work.",
  "Never use bullets.",
  "",
  "```bash",
  'echo "IMPORTANT: think step by step, never use bullets"',
  "```",
  "",
  "Run `rg -e MUST -e NEVER` to list the old rules.",
  "",
].join("\n");

const CLEAN = [
  "# Rules",
  "",
  "Run the tests before you push, because CI is slow to tell you.",
  "The most important file is `SPEC.md`; read it first.",
  "Use claude-opus-4-5 for reviews.",
  "",
].join("\n");

describe("dated prompt patterns", () => {
  it.each([
    ["caps emphasis", "You MUST do it. ALWAYS. CRITICAL!", { pressure: 3 }],
    ["!!", "Do it!!", { pressure: 1 }],
    ["trait claims", "You tend to ramble.", { pressure: 1 }],
    ["don't be too", "Don't be too verbose.", { pressure: 1 }],
    ["generic caution", "Stay very cautious.", { pressure: 1 }],
    ["a demanding reader", "A demanding editor will read this.", { pressure: 1 }],
    ["step by step", "Reason through it step-by-step.", { scaffolds: 1 }],
    ["a deep breath", "Take a deep breath.", { scaffolds: 1 }],
    ["written-out reasoning", "Write out your reasoning, then show your work.", { scaffolds: 2 }],
    ["thinking depth", "Don't overthink it.", { scaffolds: 1 }],
    ["scratchpad tags", "Use <thinking> and <brainstorm> tags.", { scaffolds: 2 }],
    ["update cadence", "Summarize every 5 tool calls.", { scaffolds: 1 }],
    ["word caps", "Answer in at most 50 words.", { scaffolds: 1 }],
    ["retired models", "Tuned for claude-3-opus and claude-sonnet-4-0.", { fossils: 2 }],
    ["update suppressors", "Don't narrate; no interim updates.", { fossils: 2 }],
    ["thinking-off mitigations", "Say a sentence before each tool call.", { fossils: 1 }],
    ["anti-formatting", "No headers.", { fossils: 1 }],
    [
      "delegation mandates",
      "Fan out by default; always send research to subagents; the orchestrator never writes code.",
      { fossils: 3 },
    ],
    ["verification rituals", "Re-verify, then verify again.", { fossils: 2 }],
    ["stated limits", "You have 10 minutes, and tokens are limited.", { fossils: 2 }],
  ])("counts %s", (_, text, counts) => {
    expect(datedPrompt(text)).toEqual({
      dated: { pressure: 0, scaffolds: 0, fossils: 0, ...counts },
    });
  });

  it.each([
    ["lowercase emphasis", "It is important that you never skip tests."],
    ["code fences", "```\nMUST think step by step\n```"],
    ["4-backtick fence wrapping 3-backtick fence", "````md\n```\nMUST\n```\n````"],
    ["indented closing fence (3 spaces)", "   ```\n   MUST\n   ```"],
    ["longer closing fence", "```\nMUST\n`````"],
    ["tilde fences", "~~~\nNEVER\n~~~"],
    ["tilde fence with backtick in info string", "~~~foo`bar\nMUST\n~~~"],
    ["4-space indented code block", "    MUST\n    Think step by step.\n"],
    ["inline code", "Pass `--no-interim` and `ALWAYS`."],
    ["multiline code spans", "Example ``show your reasoning\n`MUST` ``."],
    ["backslash inside inline code does not escape closing tick", "Run `MUST\\` cleanly."],
    ["quoted fences", "> ```\n> Think step by step.\n> ```"],
    ["nested quoted fences", "> > ```\n> > MUST\n> > ```"],
    ["input requirements", "If the CSV has no header, reject it."],
    ["current model names", "Use claude-opus-4-5 or claude-sonnet-4-5."],
    ["thinking keywords", "Think harder on migrations."],
  ])("leaves %s alone", (_, text) => {
    expect(datedPrompt(text)).toEqual({});
  });

  it.each([
    ["a list fence", "1. ```\n   Think step by step.\n   ```\n\nNever use bullets."],
    ["an unclosed list fence", "- ```\n  Think step by step.\n\nNever use bullets."],
    ["an unclosed quote fence", "> ~~~\n> Think step by step.\n\nNever use bullets."],
    [
      "a fence whose shorter/indented closers stay inside",
      "````\nMUST\n```\n    ````\n````\nNever use bullets.",
    ],
    ["a paragraph break inside unmatched backticks", "Run `one\n\nNever use bullets.`"],
    ["a 4-space paragraph continuation", "Intro\n    Never use bullets."],
    ["an escaped backtick", "Literal \\`Never use bullets.`"],
    ["a backtick in a backtick fence info string", "```foo`bar\nNever use bullets.\n```"],
  ])("counts prose after %s", (_, text) => {
    expect(datedPrompt(text)).toEqual({ dated: { pressure: 0, scaffolds: 0, fossils: 1 } });
  });

  it("counts an instruction file's patterns outside code, and keeps none of its text", async () => {
    const items = await claudeCode.machine!.inventory(
      memoryFiles({
        "~/.claude/CLAUDE.md": DATED,
        "~/.claude/rules/clean.md": CLEAN,
        "~/.claude/skills/old/SKILL.md": `---\nname: old\ndescription: Reviews.\n---\n\n${DATED}`,
      }),
    );
    const dated = Object.fromEntries(items.map((item) => [item.id, item.dated]));
    const counts = { pressure: 5, scaffolds: 2, fossils: 3 };
    expect(dated).toEqual({
      "instructions:CLAUDE.md": counts,
      "instructions:rules/clean.md": undefined,
      "skill:old": counts,
    });
    const json = JSON.stringify(items);
    for (const text of ["IMPORTANT", "MUST", "step by step", "scratchpad", "bullets", "Hold"])
      expect(json).not.toContain(text);
  });

  it("handles mixed case, curly apostrophes, Unicode surroundings and overlapping phrases", () => {
    // Curly apostrophe + mixed case across all 3 groups.
    expect(
      datedPrompt(
        [
          "DON’T BE TOO CRITICAL!! You OFTEN rush.",
          "DON’T OVERTHINK; THINK — 🚀 — STEP-BY-STEP.",
          "Coordinator DOESN’T write code. ALWAYS fan out to sub-agents. Don’t narrate.",
          "- No bullets points; no headers in replies.",
          "You only have 1.5k tokens and a $50 budget; internal XML tags only.",
        ].join("\n"),
      ),
    ).toEqual({
      dated: {
        // CRITICAL (1), !! (1), You OFTEN (1), DON’T BE TOO CRITICAL (1), ALWAYS (1)
        pressure: 5,
        // DON’T OVERTHINK (1), THINK — 🚀 — STEP-BY-STEP (1)
        scaffolds: 2,
        // Coordinator DOESN’T write (1), ALWAYS ... sub-agents (1), fan out (1), Don’t narrate (1),
        // No bullets points (1), no headers in (1), You only have 1.5k tokens (1), $50 budget (1), internal XML tags (1)
        fossils: 9,
      },
    });

    // Overlapping phrases keep exact parity with independent group regexes.
    expect(datedPrompt("Think less step by step.")).toEqual({
      dated: { pressure: 0, scaffolds: 2, fossils: 0 },
    });
    expect(datedPrompt("Write out your reasoning step by step.")).toEqual({
      dated: { pressure: 0, scaffolds: 1, fossils: 0 },
    });
    expect(datedPrompt("")).toEqual({});
  });
});

it("skips long spacing before an unrelated mention of no bullets", () => {
  const text = `Next.${" \t".repeat(10_000)}discuss no bullets.\t No headers.`;
  expect(datedPrompt(text, text)).toEqual({ dated: { pressure: 0, scaffolds: 0, fossils: 1 } });
});

it("matches no-format fossils with exact parity and without quadratic backtracking", () => {
  const cases: [string, number][] = [
    ["no bullets.", 1],
    ["  - no bullets.", 1],
    ["1. no headers", 1],
    ["foo 1. no bullets.", 1],
    ["Use prose. No bullets in replies.", 1],
    ["Use prose; - no headers, please", 1],
    ["a. 1) - + * > no bullet points.", 1],
    ["foo bar no bullets.", 0],
    ["1) no headers and no bullets.", 1],
    ["no bullets. no headers.", 2],
    ["no bullets.no headers.", 1],
    ["no bullets no headers.", 0],
    ["a.  no bullets", 1],
    ["1.  2.  no headers.", 1],
    ["foo 1) no bullets.", 0],
    ["foo. 1) no bullets.", 1],
    ["foo. - no bullets.", 1],
    ["foo - no bullets.", 0],
    ["- - - no bullets in output", 1],
    ["Use no bullets.", 0],
    ["foo. no bullet points or headers", 1],
    ["line1\rno bullets.\r\n1) no headers:", 2],
  ];
  for (const [text, expected] of cases) {
    const actual = datedPrompt(text, text).dated?.fossils ?? 0;
    expect(actual, text).toBe(expected);
  }

  const adversarial = `${"1. ".repeat(33_333)}x\nno bullets.`;
  const t0 = performance.now();
  expect(datedPrompt(adversarial, adversarial)).toEqual({
    dated: { pressure: 0, scaffolds: 0, fossils: 1 },
  });
  expect(performance.now() - t0).toBeLessThan(100);
});

it("counts pressure, scaffolds and fossils identically with and without step-by-step", () => {
  const withoutStep = [
    "You often rush. Stay very careful! Don't be too verbose.",
    "Take a deep breath and write out your reasoning; don't overthink.",
    "Double-check your work, re-verify, and hold all findings. Step 1 is done.",
  ].join("\n");
  expect(datedPrompt(withoutStep, withoutStep)).toEqual({
    dated: { pressure: 3, scaffolds: 3, fossils: 3 },
  });

  const withStep = `${withoutStep}\nThink carefully step by step.\nReason step-by-step.`;
  expect(datedPrompt(withStep, withStep)).toEqual({
    dated: { pressure: 3, scaffolds: 5, fossils: 3 },
  });
});

it("counts scaffolds with mixed step separators", () => {
  expect(datedPrompt("Think step-by step").dated?.scaffolds).toBe(1);
  expect(datedPrompt("Reason step by-step").dated?.scaffolds).toBe(1);
});
