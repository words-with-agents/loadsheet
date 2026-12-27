import { estimateTokens } from "../rules/rule.ts";
import { defineQuery, percentOf, periods, titled, type QueryRow } from "./query.ts";
import type { ItemRow } from "./tables.ts";

/** The installed body of each skill a call names: the calling harness's Item, else any harness's. */
const bodies = (items: readonly ItemRow[]) => {
  const own = new Map<string, Map<string, number>>();
  const any = new Map<string, number>();
  for (const item of items) {
    if (item.kind !== "skill") continue;
    let skills = own.get(item.harness);
    if (!skills) own.set(item.harness, (skills = new Map()));
    if (!skills.has(item.id)) skills.set(item.id, item.bodyChars);
    if (!any.has(item.id)) any.set(item.id, item.bodyChars);
  }
  return (harness: string, id: string) => own.get(harness)?.get(id) ?? any.get(id);
};

interface Skill {
  loads: number;
  body: number | null;
  chars: number;
}

const rowsOf = (skills: Map<string, Skill>): QueryRow[] => {
  const all = [...skills.values()].reduce((sum, skill) => sum + skill.chars, 0);
  return [...skills]
    .sort(([a, x], [b, y]) => y.chars - x.chars || y.loads - x.loads || (a < b ? -1 : +(a > b)))
    .map(([item, skill]) => ({
      skill: item.slice("skill:".length),
      loads: skill.loads,
      body: skill.body,
      loaded: skill.body === null ? null : estimateTokens(skill.chars),
      share: skill.body === null ? null : percentOf(skill.chars, all),
    }));
};

export const skillWeight = defineQuery({
  id: "skill-weight",
  title: "Skill weight",
  why: "Which skills' bodies take the most context once loaded: loads times the installed body, so a long skill loaded often shows above a longer one loaded once.",
  when: "Before trimming a skill, to pick the one whose shorter body saves the most.",
  related: ["first-turn-context", "spend-share"],
  run: (tables, options) => {
    const body = bodies(tables.items);
    const buckets = periods(options.splitAt).map((period) => ({
      ...period,
      skills: new Map<string, Skill>(),
    }));
    let loads = 0;
    let matched = 0;
    for (const row of tables.skillCalls) {
      const { skills } = buckets[0]!.has(row.day) ? buckets[0]! : buckets[1]!;
      const chars = body(row.harness, row.item);
      let skill = skills.get(row.item);
      if (!skill) {
        skill = { loads: 0, body: null, chars: 0 };
        skills.set(row.item, skill);
      }
      skill.loads += row.calls;
      loads += row.calls;
      if (chars !== undefined) {
        skill.body = Math.max(skill.body ?? 0, chars);
        skill.chars += row.calls * chars;
        matched += row.calls;
      }
    }
    const sections = buckets.map(({ name, skills }) => {
      return {
        title: titled("Skills", name),
        columns: [
          { key: "skill", label: "skill" },
          { key: "loads", label: "loads", format: "count" as const },
          { key: "body", label: "body chars", format: "chars" as const },
          { key: "loaded", label: "loaded", format: "tokens" as const },
          { key: "share", label: "share", format: "percent" as const },
        ],
        rows: rowsOf(skills),
      };
    });
    return {
      sections,
      coverage: [
        { join: "skill loads matched to an installed skill", matched, total: loads, unit: "loads" },
      ],
      notes: [
        "A load is one invocation, by the model or the user, counted on the day its session started.",
        "loaded: loads × the body installed now, about 4 characters a token; a skill that changed since weighs as it is today.",
      ],
    };
  },
});
