import type { Finding } from "@loadsheet/schema";
import { unsetOverrideFixes } from "../fixes.ts";
import { defineRule, type Unfiltered } from "./rule.ts";

/**
 * Claude Code's bundled skills and built-in commands that `skillOverrides` can set, as 2.1.340
 * lists them: they exist when no folder holds them, and when `disableBundledSkills` is on.
 */
const BUILT_IN = new Set([
  "agents",
  "auto-mode-setup",
  "autocompact",
  "batch",
  "claude-api",
  "clear",
  "code-review",
  "color",
  "compact",
  "config",
  "context",
  "dataviz",
  "debug",
  "deep-research",
  "design",
  "design-sync",
  "doctor",
  "effort",
  "fast",
  "fewer-permission-prompts",
  "focus",
  "goal",
  "init",
  "insights",
  "loop",
  "mcp",
  "model",
  "output-style",
  "plugin-authoring",
  "recap",
  "reload-plugins",
  "reload-skills",
  "rename",
  "run",
  "run-skill-generator",
  "security-review",
  "ship",
  "simplify",
  "steward",
  "team-onboarding",
  "update-config",
  "usage",
  "verify",
  "workflow-authoring",
]);

/**
 * The skill names a machine shows: every skill Item of every harness there, a plugin's under its
 * own name too, and every skill a session listed or invoked, such as a project's or a bundled one.
 */
const liveSkills = (unfiltered: Unfiltered, machine: string) => {
  const live = new Set(BUILT_IN);
  for (const item of unfiltered.items(machine)) {
    if (item.ref.kind !== "skill") continue;
    live.add(item.ref.name);
    live.add(item.ref.name.slice(item.ref.name.lastIndexOf(":") + 1));
  }
  for (const cell of unfiltered.cells(machine)) {
    if (cell.item.startsWith("skill:")) live.add(cell.item.slice("skill:".length));
  }
  return live;
};

/**
 * Claude Code `skillOverrides` entries that name no skill the machine shows: the skill they set was
 * removed or renamed, so they do nothing. The fix takes each entry out of settings.json. A
 * project's skill an entry turns off is listed in no session, so loadsheet cannot tell it from a
 * removed one.
 */
export const deadOverride = defineRule({
  id: "dead-override",
  needs: [],
  run: ({ sheets, unfiltered }) =>
    sheets.flatMap((sheet): Finding[] => {
      if (sheet.harness !== "claude-code") return [];
      const where = [];
      const fixes = [];
      for (const machine of sheet.machines) {
        const live = liveSkills(unfiltered, machine);
        const dead = (sheet.settingsOn(machine)?.skillOverrides ?? []).filter(
          (name) => !live.has(name),
        );
        if (!dead.length) continue;
        where.push({ machine, harness: sheet.harness });
        fixes.push(...unsetOverrideFixes(sheet, machine, dead));
      }
      if (!fixes.length) return [];
      return [
        {
          id: `dead-override:${sheet.harness}`,
          rule: "dead-override",
          level: "fix",
          where,
          evidence: { overrides: fixes.length },
          fixes,
        },
      ];
    }),
});
