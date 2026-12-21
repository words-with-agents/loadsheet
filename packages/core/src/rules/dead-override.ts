import type { Finding, Id, Where } from "@loadsheet/schema";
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
 * Claude Code `skillOverrides` entries that name no observed skill. Missing inventory or usage
 * cannot distinguish a removed skill from a project skill that an override turns off.
 */
export const deadOverride = defineRule({
  id: "dead-override",
  needs: [],
  run: ({ sheets, unfiltered, config }) =>
    sheets.flatMap((sheet): Finding[] => {
      if (sheet.harness !== "claude-code") return [];
      const candidates = new Map<Id, Where[]>();
      const ignored = new Set(config.ignore);
      for (const machine of sheet.machines) {
        const overrides = sheet.settingsOn(machine)?.skillOverrides;
        if (!overrides?.length) continue;
        const live = liveSkills(unfiltered, machine);
        for (const name of overrides) {
          const item: Id = `skill:${name}`;
          if (live.has(name) || ignored.has(item)) continue;
          const where = candidates.get(item) ?? [];
          where.push({ machine, harness: sheet.harness });
          candidates.set(item, where);
        }
      }
      return [...candidates].map(([item, where]) => ({
        id: `dead-override:${item}`,
        rule: "dead-override",
        level: "info",
        item,
        where,
        evidence: { overrides: where.length },
        fixes: [],
      }));
    }),
});
