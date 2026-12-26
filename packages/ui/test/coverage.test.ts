import { NO_REPOSITORY } from "@loadsheet/core";
import type {
  Coverage,
  Line,
  ResolvedConfig,
  Scope,
  Sheet,
  Usage,
  UsageSessionCell,
  UsageSkillCell,
} from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import { coverage, movePrompt, partialBy } from "../src/lib/coverage";

const call = (harness: string, project: string, item: string, calls: number): UsageSkillCell => ({
  day: "2026-11-20",
  harness,
  via: "cli",
  project,
  thread: "main",
  item,
  calls,
});
const ran = (harness: string, project: string, sessions: number): UsageSessionCell => ({
  day: "2026-11-20",
  harness,
  via: "cli",
  project,
  thread: "main",
  sessions,
  compacted: 0,
  compactions: 0,
  manualCompactions: 0,
});
const line = (item: string, calls: number, tokens = 100, scope: Scope = "user"): Line => ({
  item,
  ref: { kind: "skill", name: item.slice(6) },
  scope,
  machines: ["m"],
  chars: { listed: 400, body: 0 },
  tokens: { value: tokens, basis: "estimated" },
  exposure: { sessions: 10, share: 1, bare: 0 },
  use: { byModel: calls, byUser: 0 },
});
const sheet = (harness: string, lines: Line[]) =>
  ({ harness, sessions: 10, lines }) as unknown as Sheet;
/** What a harness could tell on one machine: whether its sessions record skill calls, and the days a store filled in. */
const reading = (harness: string, calls = true, backfill?: [string, string]) =>
  ({
    machine: "m",
    harness,
    signals: { modelUse: calls ? "exact" : "none" },
    ...(backfill && {
      backfill: [{ store: "s", firstDay: backfill[0], lastDay: backfill[1], sessions: 1 }],
    }),
  }) as unknown as Coverage;
const readings = [reading("codex"), reading("claude-code")];

const usage: Usage = {
  sessions: [
    ran("codex", "o/a", 10),
    ran("codex", "o/b", 5),
    ran("codex", "o/c", 3),
    ran("codex", "~/tmp", 2),
    ran("claude-code", "o/a", 4),
    ran("claude-code", "o/c", 6),
    { ...ran("codex", "o/c", 50), thread: "subagent" },
  ],
  tokens: [],
  skills: [
    call("codex", "o/a", "skill:vue", 7),
    call("codex", "o/b", "skill:vue", 1),
    call("codex", "o/c", "skill:vue", 1),
    call("codex", "o/a", "skill:nuxt", 4),
    call("codex", "o/a", "skill:local", 2),
    call("codex", "~/tmp", "skill:scratch", 1),
    call("claude-code", "o/c", "skill:nuxt", 3),
  ],
};
const sheets = [
  sheet("codex", [
    line("skill:vue", 9, 50),
    line("skill:nuxt", 4, 200),
    line("skill:local", 2, 80, "project"),
    line("skill:scratch", 1, 30),
  ]),
  sheet("claude-code", [line("skill:nuxt", 3, 300)]),
];

describe("coverage", () => {
  it("reuses the skill links across harness changes and reads each new report", () => {
    let reads = 0;
    const report = {
      ...usage,
      get skills() {
        reads++;
        return usage.skills;
      },
    };
    expect(coverage(report, sheets, null).cell("skill:nuxt", "o/c")?.n).toBe(3);
    const first = reads;
    expect(coverage(report, sheets, "codex").cell("skill:nuxt", "o/c")).toBeUndefined();
    expect(reads).toBe(first);
    expect(coverage({ ...usage, skills: [] }, sheets, null).called).toEqual([]);
  });

  it("counts shared folders across harnesses but keeps the grid on the selected harness", () => {
    const shared = { ...line("skill:nuxt", 1), path: "~/.agents/skills/nuxt" };
    const grid = coverage(
      usage,
      [sheet("codex", [shared]), sheet("claude-code", [shared, line("skill:nuxt", 3, 300)])],
      "codex",
      readings,
    );
    expect(grid.called.find((s) => s.s === shared.item)).toEqual({
      s: shared.item,
      calls: 4,
      projects: [["o/a", 4]],
      tokens: 100,
      global: ["claude-code", "codex"],
      reach: [
        ["o/a", 4],
        ["o/c", 3],
      ],
      saves: 700,
      narrow: true,
    });
  });

  it("rounds fractional tokens after adding each project's savings", () => {
    const skill = line("skill:tiny", 1);
    skill.exposure.share = 0.0005;
    const data = {
      sessions: Array.from({ length: 10 }, (_, i) => ran("codex", `o/p${i}`, 1)),
      skills: [call("codex", "o/a", skill.item, 1)],
      tokens: [],
    };
    const grid = coverage(data, [sheet("codex", [skill])], null, readings);
    expect(grid.called[0]).toMatchObject({ saves: 0, narrow: false });
  });

  it("orders project columns by sessions and keeps no repository last", () => {
    const all = coverage(usage, sheets, null, readings);
    expect(all.projects.map((p) => [p.id, p.sessions])).toEqual([
      ["o/a", 14],
      ["o/c", 9],
      ["o/b", 5],
      [NO_REPOSITORY, 2],
    ]);
    // The columns stay when one harness is on view; only its sessions count.
    expect(
      coverage(usage, sheets, "claude-code", readings).projects.map((p) => [p.id, p.sessions]),
    ).toEqual([
      ["o/a", 4],
      ["o/c", 6],
      ["o/b", 0],
      [NO_REPOSITORY, 0],
    ]);
  });

  it("sorts called skills by spread, then calls", () => {
    const all = coverage(usage, sheets, null, readings);
    expect(all.called.map((s) => [s.s, s.projects.length, s.calls])).toEqual([
      ["skill:vue", 3, 9],
      ["skill:nuxt", 2, 7],
      ["skill:local", 1, 2],
      ["skill:scratch", 1, 1],
    ]);
    expect(all.cell("skill:nuxt", "o/c")).toEqual({ n: 3, by: new Map([["claude-code", 3]]) });
    expect(all.cell("skill:nuxt", "o/b")).toBeUndefined();
  });

  it("saves the global copy's tokens in the main sessions of projects that never call it", () => {
    const all = coverage(usage, sheets, null, readings);
    const nuxt = all.called.find((s) => s.s === "skill:nuxt")!;
    // Codex's o/b and no-repository sessions at 200; with every harness on view, o/a and o/c call it.
    expect(nuxt.global).toEqual(["claude-code", "codex"]);
    expect(nuxt.saves).toBe((5 + 2) * 200);
    expect(nuxt.tokens).toBe(300);
    expect(all.narrow.map((s) => s.s)).toEqual(["skill:nuxt"]);

    // One harness on view counts only its own calls, so codex's call in o/a no longer covers claude-code there.
    const claude = coverage(usage, sheets, "claude-code", readings);
    expect(claude.called.map((s) => [s.s, s.saves])).toEqual([["skill:nuxt", 4 * 300]]);
  });

  it("does not suggest moving project skills, skills called outside a repository, or wide ones", () => {
    const all = coverage(usage, sheets, null, readings);
    const by = new Map(all.called.map((s) => [s.s, s]));
    expect(by.get("skill:local")!.narrow).toBe(false);
    expect(by.get("skill:scratch")!.narrow).toBe(false);
    expect(by.get("skill:vue")!.narrow).toBe(false);
  });

  it("keeps columns with equal sessions in place when a harness filters the calls", () => {
    const tie: Usage = {
      sessions: [ran("codex", "o/alpha", 3), ran("claude-code", "o/beta", 3)],
      tokens: [],
      skills: [
        call("codex", "o/alpha", "skill:vue", 4),
        call("codex", "o/beta", "skill:vue", 1),
        call("claude-code", "o/beta", "skill:vue", 10),
      ],
    };
    const ids = (h: string | null) => coverage(tie, [], h).projects.map((p) => p.id);
    expect(ids(null)).toEqual(["o/beta", "o/alpha"]);
    // Codex alone calls o/alpha more, but the columns keep every harness's order.
    expect(ids("codex")).toEqual(ids(null));
  });

  it("does not suggest a move a harness without skill calls could still need", () => {
    // OpenCode reads the same global folder and records sessions in o/b, but not which skills they called.
    const shared = { ...line("skill:nuxt", 4, 200), path: "~/.agents/skills/nuxt" };
    const both = [sheet("codex", [shared]), sheet("opencode", [shared])];
    const withOpencode = { ...usage, sessions: [...usage.sessions, ran("opencode", "o/b", 9)] };
    const nuxt = (r: Coverage[]) =>
      coverage(withOpencode, both, "codex", r).called.find((s) => s.s === "skill:nuxt")!;
    expect(nuxt([...readings, reading("opencode", false)])).toMatchObject({
      global: ["codex", "opencode"],
      narrow: false,
    });
    // Nor without a reading at all, as in a report that carries none.
    expect(nuxt([]).narrow).toBe(false);
    // Once OpenCode records calls, its sessions in o/b count toward what the move saves.
    expect(nuxt([...readings, reading("opencode")])).toMatchObject({
      narrow: true,
      saves: (5 + 3 + 2 + 9) * 200,
    });
  });

  it("does not count days a store without skill calls filled in", () => {
    const back = [reading("codex", true, ["2026-11-01", "2026-11-20"]), reading("claude-code")];
    const nuxt = coverage(usage, sheets, null, back).called.find((s) => s.s === "skill:nuxt")!;
    expect(nuxt.saves).toBe(0);
    expect(nuxt.narrow).toBe(false);
  });

  it("does not suggest a move while a filled-in project's calls are unknown", () => {
    // A store filled in Codex's o/b sessions on the 10th; the 20th's native sessions still save tokens.
    const back = [reading("codex", true, ["2026-11-01", "2026-11-15"]), reading("claude-code")];
    const filled = (p: string) => ({
      ...usage,
      sessions: [...usage.sessions, { ...ran("codex", p, 20), day: "2026-11-10" }],
    });
    const nuxt = (p: string) =>
      coverage(filled(p), sheets, null, back).called.find((s) => s.s === "skill:nuxt")!;
    expect(nuxt("o/b")).toMatchObject({ saves: (5 + 2) * 200, narrow: false });
    // Filled-in sessions in a project the move puts it in leave nothing unknown.
    expect(nuxt("o/a")).toMatchObject({ saves: (5 + 2) * 200, narrow: true });
  });

  it("counts a filled-in subagent's project as unknown, but saves only in main sessions", () => {
    // Codex's main sessions in o/b were read natively; a store filled in a subagent there on the 10th.
    const back = [reading("codex", true, ["2026-11-01", "2026-11-15"]), reading("claude-code")];
    const u = {
      ...usage,
      sessions: [
        ...usage.sessions,
        { ...ran("codex", "o/b", 20), day: "2026-11-10", thread: "subagent" as const },
      ],
    };
    const nuxt = coverage(u, sheets, null, back).called.find((s) => s.s === "skill:nuxt")!;
    expect(nuxt).toMatchObject({ saves: (5 + 2) * 200, narrow: false });
  });

  it("finds every report option that leaves sessions or calls out", () => {
    const base = {
      window: 30,
      via: { include: [], exclude: [] },
      ignore: [],
    } as unknown as ResolvedConfig;
    expect(partialBy(base)).toEqual([]);
    // The window and ignored items don't hide calls: a move names its days, and ignore only hides findings.
    expect(partialBy({ ...base, window: 7, usageWindow: 7, ignore: ["skill:vue"] })).toEqual([]);
    expect(partialBy({ ...base, harnesses: ["codex"] })).toEqual(["harnesses"]);
    expect(partialBy({ ...base, via: { include: ["cli"], exclude: [] } })).toEqual(["via.include"]);
    expect(partialBy({ ...base, via: { include: [], exclude: ["t3"] } })).toEqual(["via.exclude"]);
  });

  it("does not suggest a move when the report read only some harnesses", () => {
    // OpenCode shares the folder; a report read with `--harness codex` has no sheet or reading for it.
    const shared = { ...line("skill:nuxt", 4, 200), path: "~/.agents/skills/nuxt" };
    const whole = coverage(usage, [sheet("codex", [shared]), sheet("opencode", [shared])], null, [
      ...readings,
      reading("opencode", false),
    ]);
    const codexOnly = coverage(usage, [sheet("codex", [shared])], null, readings, true);
    const nuxt = (c: typeof whole) => c.called.find((s) => s.s === "skill:nuxt")!;
    expect(nuxt(whole).narrow).toBe(false);
    expect(nuxt(codexOnly)).toMatchObject({ global: ["codex"], narrow: false });
    expect(codexOnly.narrow).toEqual([]);
    // The same report read whole would offer the move, so only the filter holds it back.
    expect(nuxt(coverage(usage, [sheet("codex", [shared])], null, readings)).narrow).toBe(true);
  });

  it("never moves Codex's bundled skills, but keeps their calls", () => {
    const bundled = { ...line("skill:imagegen", 1, 90), path: "~/.codex/skills/.system/imagegen" };
    const u = { ...usage, skills: [...usage.skills!, call("codex", "o/a", "skill:imagegen", 2)] };
    const all = coverage(u, [sheet("codex", [bundled])], null, readings);
    expect(all.called.find((s) => s.s === "skill:imagegen")).toMatchObject({
      calls: 2,
      global: [],
      narrow: false,
    });
  });

  it("shades cells by the quantiles of every cell's calls", () => {
    const { level } = coverage(usage, sheets, null, readings);
    expect(level(1)).toBe(32);
    expect(level(7)).toBe(100);
  });

  it("is empty without skill calls", () => {
    const none = coverage(undefined, [], null);
    expect([none.projects, none.called, none.narrow]).toEqual([[], [], []]);
  });
});

describe("movePrompt", () => {
  it("names the skill, its projects, the window and the harnesses holding the global copy", () => {
    const nuxt = coverage(usage, sheets, null, readings).called.find((s) => s.s === "skill:nuxt")!;
    expect(movePrompt(nuxt, "in the last 30 days", (h) => h.toUpperCase())).toBe(
      "Move my `nuxt` skill from my global skills into o/a and o/c: in the last 30 days only those " +
        "projects called it. Put it in each project's skills folder for CLAUDE-CODE, CODEX, then remove " +
        "the global copy.",
    );
  });
});
