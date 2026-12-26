import { NO_REPOSITORY } from "@loadsheet/core";
import type { Line, Sheet, Usage, UsageSkillCell } from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import {
  TAU,
  arcIn,
  descendants,
  findNode,
  keyOf,
  labelOf,
  neverCalled,
  pathTo,
  radiusAt,
  ringLabel,
  sectorPath,
  skillLinks,
  stopsFor,
  sunTree,
} from "../src/lib/sunburst";

const cell = (harness: string, project: string, item: string, calls: number): UsageSkillCell => ({
  day: "2026-11-20",
  harness,
  via: "cli",
  project,
  thread: "main",
  item,
  calls,
});
const usage = (skills: UsageSkillCell[]): Usage => ({ sessions: [], tokens: [], skills });

const line = (item: string, calls: number, tokens = 100): Line => ({
  item,
  ref: { kind: "skill", name: item.slice(6) },
  scope: "user",
  machines: ["m"],
  chars: { listed: 400, body: 0 },
  tokens: { value: tokens, basis: "estimated" },
  exposure: { sessions: 10, share: 1, bare: 0 },
  use: { byModel: calls, byUser: 0 },
});

describe("skillLinks", () => {
  it("sums cells by harness, project and skill, and folds folders into no repository", () => {
    const links = skillLinks(
      usage([
        cell("codex", "onmax/loadsheet", "skill:vue", 2),
        cell("codex", "onmax/loadsheet", "skill:vue", 3),
        cell("codex", "~/scratch", "skill:vue", 1),
        cell("codex", "unknown", "skill:vue", 1),
        cell("codex", "onmax/loadsheet", "skill:nuxt", 0),
      ]),
    );
    expect(links).toEqual([
      { h: "codex", p: "onmax/loadsheet", s: "skill:vue", n: 5 },
      { h: "codex", p: NO_REPOSITORY, s: "skill:vue", n: 2 },
    ]);
  });

  it("is empty for usage without skill cells", () => {
    expect(skillLinks({ sessions: [], tokens: [] })).toEqual([]);
    expect(skillLinks(undefined)).toEqual([]);
  });

  it("caches and returns the same array reference per Usage object", () => {
    const u = usage([
      cell("codex", "onmax/loadsheet", "skill:vue", 2),
      cell("codex", "onmax/loadsheet", "skill:nuxt", 3),
    ]);
    const first = skillLinks(u);
    const second = skillLinks(u);
    expect(second).toBe(first);
    expect(skillLinks({ ...u })).not.toBe(first);
    expect(skillLinks({ ...u })).toEqual(first);
  });
});

describe("sunTree", () => {
  const links = [
    { h: "claude-code", p: "a/x", s: "skill:vue", n: 6 },
    { h: "claude-code", p: "a/y", s: "skill:nuxt", n: 2 },
    { h: "codex", p: "a/x", s: "skill:vue", n: 4 },
  ];

  it("splits each ring by calls, biggest first", () => {
    const root = sunTree(links, ["h", "p", "s"]);
    expect(root.value).toBe(12);
    const [claude, codex] = root.children;
    expect(claude!.id).toBe("claude-code");
    expect(claude!.x1 - claude!.x0).toBeCloseTo((TAU * 8) / 12);
    expect(codex!.x0).toBeCloseTo(claude!.x1);
    expect(codex!.x1).toBeCloseTo(TAU);
    expect(findNode(root, keyOf(["claude-code", "a/x", "skill:vue"])).value).toBe(6);
    expect(descendants(root)).toHaveLength(2 + 3 + 3);
  });

  it("colours a node above the harnesses by the busiest harness under it", () => {
    const root = sunTree(links, ["s", "p", "h"]);
    const vue = root.children[0]!;
    expect(vue.id).toBe("skill:vue");
    expect(vue.harness).toBe("claude-code");
    expect(findNode(root, keyOf(["skill:vue", "a/x", "codex"])).harness).toBe("codex");
  });

  it("spreads a focused arc over the whole turn", () => {
    const root = sunTree(links, ["h", "p", "s"]);
    const codex = findNode(root, "codex");
    expect(arcIn(codex, codex)).toEqual({ x0: 0, x1: TAU, y0: 0, y1: 1 });
    const under = arcIn(findNode(root, keyOf(["codex", "a/x"])), codex);
    expect(under.x1 - under.x0).toBeCloseTo(TAU);
    expect(under.y0).toBe(1);
    expect(arcIn(findNode(root, "claude-code"), codex).x1).toBe(0);
  });

  it("keeps any character of a name inside one node", () => {
    const root = sunTree(
      [
        { h: "codex", p: "a/x", s: "skill:debug|trace", n: 3 },
        { h: "codex", p: "a/x|skill:debug", s: "trace", n: 1 },
      ],
      ["h", "p", "s"],
    );
    const debug = findNode(root, keyOf(["codex", "a/x", "skill:debug|trace"]));
    expect(debug.value).toBe(3);
    expect(pathTo(debug).map((n) => n.id)).toEqual(["codex", "a/x", "skill:debug|trace"]);
    expect(descendants(root)).toHaveLength(1 + 2 + 2);
  });

  it("names a project by its repo, or in full by owner and repo", () => {
    expect(ringLabel("p", "alpha/web", String)).toBe("web");
    expect(ringLabel("p", "alpha/web", String, true)).toBe("alpha/web");
  });

  it("breaks harness ties alphabetically above the harness ring and preserves exact node attributes", () => {
    const tied = [
      { h: "codex", p: "a/x", s: "skill:vue", n: 5 },
      { h: "claude-code", p: "a/x", s: "skill:vue", n: 5 },
      { h: "gemini", p: "a/x", s: "skill:vue", n: 2 },
    ];
    for (const order of [
      ["h", "p", "s"],
      ["s", "p", "h"],
      ["p", "s", "h"],
      ["p", "s"],
    ] as const) {
      const root = sunTree(tied, order);
      expect(root.value).toBe(12);
      if (order[0] !== "h") {
        expect(root.children[0]!.harness).toBe("claude-code");
      }
      for (const n of descendants(root)) {
        expect(findNode(root, n.key)).toBe(n);
      }
    }
  });

  it("finds nodes by path key and falls back to root on missing or empty keys", () => {
    const root = sunTree(links, ["h", "p", "s"]);
    expect(findNode(root, null)).toBe(root);
    expect(findNode(root, "")).toBe(root);
    expect(findNode(root, "missing")).toBe(root);
    expect(findNode(root, keyOf(["claude-code", "a/x", "skill:missing"]))).toBe(root);
    expect(findNode(root, keyOf(["claude-code", "a/x", "skill:vue", "extra"]))).toBe(root);
    const leaf = findNode(root, keyOf(["claude-code", "a/x", "skill:vue"]));
    expect(leaf.id).toBe("skill:vue");
    expect(leaf.harness).toBe("claude-code");
    // Works on manually constructed nodes not indexed by sunTree.
    const manual = { ...root, children: [{ ...leaf, parent: undefined, children: [] }] };
    expect(findNode(manual, leaf.id)).toBe(manual.children[0]);
  });
});

describe("drawing", () => {
  it("draws a full ring and a sector", () => {
    expect(sectorPath(0, TAU, 10, 20)).toMatch(/^M.*Z$/);
    expect(sectorPath(0, 1, 10, 20)).toMatch(/^M.*L.*Z$/);
    expect(sectorPath(1, 1, 10, 20)).toBe("");
  });

  it("puts ring boundaries at the stops", () => {
    const stops = stopsFor(3);
    expect(radiusAt(stops, 300, 1)).toBeCloseTo(90);
    expect(radiusAt(stops, 300, 4)).toBeCloseTo(300);
  });

  it("labels an arc only when it has room, cut to fit", () => {
    const r = (y: number) => radiusAt(stopsFor(3), 300, y);
    expect(labelOf("vue", { x0: 0, x1: 0.01, y0: 3, y1: 4 }, r)).toBeUndefined();
    const wide = labelOf(
      "a-very-long-skill-name-that-will-not-fit",
      { x0: 0, x1: 1, y0: 3, y1: 4 },
      r,
    );
    expect(wide?.text.endsWith("…")).toBe(true);
    expect(wide?.inner).toBe(false);
    expect(labelOf("Codex", { x0: 0, x1: 2, y0: 1, y1: 2 }, r)?.inner).toBe(true);
  });
});

describe("neverCalled", () => {
  it("lists installed skills never used, less any the usage counted", () => {
    const sheet: Sheet = {
      harness: "claude-code",
      sessions: 10,
      lines: [line("skill:vue", 0, 50), line("skill:nuxt", 0, 300), line("skill:pinia", 4)],
    };
    const dead = neverCalled([sheet], [{ h: "claude-code", p: "a/x", s: "skill:vue", n: 1 }]);
    expect(dead.get("claude-code")).toEqual({
      harness: "claude-code",
      installed: 3,
      skills: [{ item: "skill:nuxt", tokens: 300 }],
    });
  });
});
