import { describe, expect, it } from "vite-plus/test";
import { packRow, packSource, type SkillPack } from "../src/lib/skills";

describe("packSource and packRow long-description matching", () => {
  it("matches exact expensive-description skill findings and ignores other rules or missing items", () => {
    const pack: SkillPack = {
      slug: "acme/skills",
      title: "Acme",
      by: "Acme",
      repo: "acme/skills",
      sha: "abc123",
      stars: 10,
      pushed: "2026-11-01",
      jobs: [],
      items: [
        { name: "alpha", path: "SKILL.md", tokens: 120, listed: 480, body: 1000 },
        { name: "beta", path: "skills/beta", tokens: 80, listed: 320, body: 900 },
        { name: "gamma", path: "skills/gamma", tokens: 0, listed: 0, body: 500 },
        { name: "delta", path: "skills/delta", tokens: 60, listed: 240, body: 400 },
      ],
      findings: [
        { rule: "expensive-description", item: "skill:beta", evidence: { listedChars: 320 } },
        { rule: "dead-skill", item: "skill:alpha", evidence: {} },
        { rule: "expensive-description", item: "instructions:CLAUDE.md", evidence: {} },
        { rule: "expensive-description", evidence: {} },
        { rule: "expensive-description", item: "skill:delta", evidence: { listedChars: 350 } },
      ],
    };

    expect(packRow(pack).flags).toBe(4);

    const source = packSource(pack, {
      files: [
        { path: "SKILL.md", size: 1000 },
        { path: "skills/beta/SKILL.md", size: 900 },
      ],
    });

    expect(source.skills).toEqual([
      { dir: "", main: "SKILL.md", tokens: 120, long: false },
      { dir: "skills/beta", main: "skills/beta/SKILL.md", tokens: 80, long: true },
      { dir: "skills/gamma", main: "skills/gamma/SKILL.md", tokens: 0, long: false },
      { dir: "skills/delta", main: "skills/delta/SKILL.md", tokens: 60, long: true },
    ]);
  });

  it("handles 5,000 skills against 5,000 findings with exact parity", () => {
    const count = 5000;
    const items = Array.from({ length: count }, (_, i) => ({
      name: `skill-${i}`,
      path: `skills/skill-${i}`,
      tokens: 100,
      listed: 400,
      body: 1000,
    }));
    const findings = Array.from({ length: count }, (_, i) => ({
      rule: i % 2 === 0 ? "expensive-description" : "dead-skill",
      item: `skill:skill-${i}`,
      evidence: {},
    }));
    const pack: SkillPack = {
      slug: "acme/big",
      title: "Big",
      by: "Acme",
      repo: "acme/big",
      sha: "abc123",
      stars: 1,
      pushed: "2026-11-01",
      jobs: [],
      items,
      findings,
    };

    const source = packSource(pack, { files: [] });
    expect(source.skills).toHaveLength(count);
    for (let i = 0; i < count; i++) {
      expect(source.skills[i]!.long).toBe(i % 2 === 0);
    }
  });
});
