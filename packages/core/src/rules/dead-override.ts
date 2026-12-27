import type { Finding, Id, Where } from "@loadsheet/schema";
import { defineRule } from "./rule.ts";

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
      const ignored = config.ignore.length > 0 ? new Set(config.ignore) : null;
      for (const machine of sheet.machines) {
        const overrides = sheet.settingsOn(machine)?.skillOverrides;
        if (!overrides?.length) continue;
        let pending: Set<string> | undefined;
        let ordered: string[] | undefined;
        for (let i = 0; i < overrides.length; i++) {
          const name = overrides[i]!;
          if (BUILT_IN.has(name)) continue;
          if (ignored !== null && ignored.has(`skill:${name}`)) continue;
          if (pending === undefined) {
            pending = new Set();
            ordered = [];
          }
          pending.add(name);
          ordered!.push(name);
        }
        if (pending === undefined) continue;

        const items = unfiltered.items(machine);
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!;
          if (item.ref.kind !== "skill") continue;
          const name = item.ref.name;
          pending.delete(name);
          const colon = name.lastIndexOf(":");
          if (colon !== -1) pending.delete(name.slice(colon + 1));
          if (pending.size === 0) break;
        }
        if (pending.size === 0) continue;

        const pendingIds = new Set<string>();
        for (const name of pending) pendingIds.add(`skill:${name}`);
        const cells = unfiltered.cells(machine);
        for (let i = 0; i < cells.length; i++) {
          if (pendingIds.delete(cells[i]!.item) && pendingIds.size === 0) break;
        }
        if (pendingIds.size === 0) continue;

        for (let i = 0; i < ordered!.length; i++) {
          const item: Id = `skill:${ordered![i]!}`;
          if (!pendingIds.has(item)) continue;
          let where = candidates.get(item);
          if (!where) {
            where = [];
            candidates.set(item, where);
          }
          where.push({ machine, harness: sheet.harness });
        }
      }
      const findings: Finding[] = [];
      for (const [item, where] of candidates) {
        findings.push({
          id: `dead-override:${item}`,
          rule: "dead-override",
          level: "info",
          item,
          where,
          evidence: { overrides: where.length },
          fixes: [],
        });
      }
      return findings;
    }),
});
