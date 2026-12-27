// @vitest-environment happy-dom
import type { Usage } from "@loadsheet/schema";
import { createApp, h, nextTick } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import SkillSunburst from "../src/components/SkillSunburst.vue";
import {
  arcIn,
  descendants,
  findNode,
  lerpArc,
  radiusAt,
  sectorPath,
  shows,
  skillLinks,
  stopsFor,
  sunTree,
} from "../src/lib/sunburst";

const RAD = 300;
const ease = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);

const usage: Usage = {
  sessions: [],
  tokens: [],
  skills: ["claude-code", "codex"].flatMap((harness, hi) =>
    Array.from({ length: 3 }, (_, p) =>
      Array.from({ length: 4 }, (_, s) => ({
        day: "2026-11-20",
        harness,
        via: "cli",
        project: `org/repo${p}`,
        thread: "main" as const,
        item: `skill:s${s}`,
        calls: 2 + ((hi * 5 + p * 3 + s) % 9),
      })),
    ).flat(),
  ),
};

let rafCb: FrameRequestCallback | null = null;
let rafId = 0;
let fakeNow = 1000;
let origMatchMedia: typeof window.matchMedia;

beforeEach(() => {
  rafCb = null;
  rafId = 0;
  fakeNow = 1000;
  origMatchMedia = window.matchMedia;
  window.matchMedia = (() => ({
    matches: false,
    media: "",
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafCb = cb;
    return ++rafId;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    rafCb = null;
  });
});

afterEach(() => {
  window.matchMedia = origMatchMedia;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("tweens zoom frames imperatively with exact SVG path and hub radius parity", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(SkillSunburst, { usage, sheets: [] }) });
  app.mount(host);
  try {
    await nextTick();
    const tree = sunTree(skillLinks(usage), ["h", "p", "s"]);
    const targetPath = [...host.querySelectorAll<SVGPathElement>(".sb-arcs path")].find((p) =>
      p.getAttribute("aria-label")!.startsWith("Claude Code,"),
    )!;
    const targetNode = findNode(tree, targetPath.dataset.key!);

    // Click to zoom into Claude Code; wait for union paths to mount once.
    targetPath.dispatchEvent(new MouseEvent("click"));
    await nextTick();
    const mountedPaths = new Map(
      [...host.querySelectorAll<SVGPathElement>(".sb-arcs path")].map((p) => [p.dataset.key!, p]),
    );
    expect(rafCb).not.toBeNull();

    // Advance to mid-zoom (frame 30/60) and verify exact parity + same DOM path instances.
    for (let f = 1; f <= 30; f++) {
      const cb = rafCb!;
      rafCb = null;
      fakeNow = 1000 + (f / 60) * 650;
      cb(fakeNow);
    }
    const eMid = ease(0.5);
    const stopsA = stopsFor(3);
    const stopsB = stopsFor(2);
    const stopsMid = stopsA.map((s, i) => s + (stopsB[i]! - s) * eMid);
    const expectedMid = new Map<string, string>();
    for (const n of descendants(tree)) {
      const c = lerpArc(arcIn(n, tree), arcIn(n, targetNode), eMid);
      if (shows(c)) {
        const r0 = radiusAt(stopsMid, RAD, c.y0);
        const r1 = radiusAt(stopsMid, RAD, c.y1);
        expectedMid.set(
          n.key,
          sectorPath(c.x0, c.x1, r0 + (c.y0 >= 1 ? 0.75 : 0), Math.max(r0, r1 - 0.75)),
        );
      }
    }
    const actualMid = new Map<string, string>();
    for (const p of host.querySelectorAll<SVGPathElement>(".sb-arcs path")) {
      // No path node was replaced during rAF tweening.
      expect(mountedPaths.get(p.dataset.key!)).toBe(p);
      const d = p.getAttribute("d") || "";
      if (d) actualMid.set(p.dataset.key!, d);
    }
    expect(actualMid).toEqual(expectedMid);
    expect(host.querySelector(".sb-hub circle")!.getAttribute("r")).toBe(
      String(radiusAt(stopsMid, RAD, 1) - 4),
    );

    // Finish zoom (frame 60/60) and verify settled state matches focus exactly.
    for (let f = 31; f <= 60 && rafCb; f++) {
      const cb = rafCb;
      rafCb = null;
      fakeNow = 1000 + (f / 60) * 650;
      cb(fakeNow);
    }
    await nextTick();
    expect(rafCb).toBeNull();
    const expectedEnd = new Map<string, string>();
    for (const n of descendants(targetNode)) {
      const c = arcIn(n, targetNode);
      if (shows(c)) {
        const r0 = radiusAt(stopsB, RAD, c.y0);
        const r1 = radiusAt(stopsB, RAD, c.y1);
        expectedEnd.set(
          n.key,
          sectorPath(c.x0, c.x1, r0 + (c.y0 >= 1 ? 0.75 : 0), Math.max(r0, r1 - 0.75)),
        );
      }
    }
    const actualEnd = new Map<string, string>();
    for (const p of host.querySelectorAll<SVGPathElement>(".sb-arcs path")) {
      actualEnd.set(p.dataset.key!, p.getAttribute("d") || "");
    }
    expect(actualEnd).toEqual(expectedEnd);
    expect(host.querySelector(".sb-hub circle")!.getAttribute("r")).toBe(
      String(radiusAt(stopsB, RAD, 1) - 4),
    );

    // Zoom back out via the hub: entering ancestor arc starts hidden (d="") before first rAF tick.
    host.querySelector(".sb-hub")!.dispatchEvent(new MouseEvent("click"));
    await nextTick();
    const entering = [...host.querySelectorAll<SVGPathElement>(".sb-arcs path")].find(
      (p) => p.dataset.key === targetNode.key,
    )!;
    expect(entering.getAttribute("d")).toBe("");
    // Flipping harness order mid-zoom cancels rAF and resets hub radius cleanly.
    const cb = rafCb!;
    rafCb = null;
    fakeNow += 325;
    cb(fakeNow);
    host.querySelector<HTMLButtonElement>(".fchip")!.dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(rafCb).toBeNull();
    expect(host.querySelector(".sb-hub circle")!.getAttribute("r")).toBe(
      String(radiusAt(stopsFor(3), RAD, 1) - 4),
    );
  } finally {
    app.unmount();
    host.remove();
  }
});

it("joins adjacent tiny skills across projects and expands them as their project zooms in", async () => {
  const base = usage.skills![0]!;
  const small: Usage = {
    ...usage,
    skills: [
      { ...base, item: "skill:main", calls: 2000 },
      ...["org/a", "org/b"].flatMap((project) =>
        ["skill:one", "skill:two"].map((item) => ({ ...base, project, item, calls: 1 })),
      ),
    ],
  };
  const host = document.createElement("div");
  const app = createApp({ render: () => h(SkillSunburst, { usage: small, sheets: [] }) });
  app.mount(host);
  try {
    const tails = host.querySelectorAll(".sb-tail");
    expect(tails).toHaveLength(1);
    for (const path of tails) {
      expect(path.getAttribute("d")).toBeTruthy();
      expect(path.getAttribute("aria-hidden")).toBe("true");
      expect(path.hasAttribute("tabindex")).toBe(false);
      expect(path.classList.contains("sb-s0")).toBe(true);
    }
    expect(host.querySelectorAll(".sbt tbody tr")).toHaveLength(3);
    host.querySelector('.sb-arcs [aria-label^="org/a,"]')!.dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(host.querySelectorAll(".sb-tail")).toHaveLength(1);
    rafCb!(fakeNow + 650);
    await nextTick();
    expect(host.querySelectorAll(".sb-tail")).toHaveLength(0);
    expect(host.querySelectorAll(".sb-arcs path[tabindex]")).toHaveLength(2);
  } finally {
    app.unmount();
  }
});

it("combines adjacent tiny projects across rings and expands them on zoom", async () => {
  const skill = usage.skills![0]!;
  const small = Array.from({ length: 30 }, (_, i) => ({
    ...skill,
    harness: "codex",
    project: `org/p${i}`,
    item: `skill:s${i}`,
    calls: 1,
  }));
  const data = { ...usage, skills: [{ ...skill, calls: 10000 }, ...small] };
  const host = document.createElement("div");
  const app = createApp({ render: () => h(SkillSunburst, { usage: data, sheets: [] }) });
  app.mount(host);
  try {
    await nextTick();
    expect(host.querySelectorAll(".sb-arcs .sb-tail")).toHaveLength(2);
    host.querySelector('.sb-arcs [aria-label^="Codex,"]')!.dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(host.querySelectorAll('.sb-arcs [aria-label^="org/p"]')).toHaveLength(30);
  } finally {
    app.unmount();
  }
});

it("keeps tiny skills keyboard accessible and separates harness colors in Skill first", async () => {
  const skill = usage.skills![0]!;
  const small = Array.from({ length: 25 }, (_, i) => ({
    ...skill,
    item: `skill:tiny${i}`,
    calls: 1,
  }));
  const skills = [{ ...skill, calls: 5000 }, ...small, { ...small[0]!, harness: "codex" }];
  const host = document.createElement("div");
  const app = createApp({
    render: () => h(SkillSunburst, { usage: { ...usage, skills }, sheets: [] }),
  });
  app.mount(host);
  try {
    await nextTick();
    Array.from(host.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Skill first")!
      .click();
    await nextTick();
    expect.soft(host.querySelectorAll('.sb-arcs .sb-fa[tabindex="0"]')).toHaveLength(26);
    expect(host.querySelectorAll(".sb-arcs .sb-tail.sb-f1")).toHaveLength(1);
    host
      .querySelector('.sb-arcs [aria-label^="tiny0,"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await nextTick();
    expect(host.querySelector('.sb-arcs [aria-label^="Codex,"]')).toBeTruthy();
  } finally {
    app.unmount();
  }
});
