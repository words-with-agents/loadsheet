// @vitest-environment happy-dom
import type { Usage } from "@loadsheet/schema";
import { createApp, h, nextTick } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import SkillSunburst from "../src/components/SkillSunburst.vue";
import * as report from "../src/lib/report";

const call = (project: string, item: string) => ({
  day: "2026-11-20",
  harness: "codex",
  via: "cli",
  project,
  thread: "main" as const,
  item,
  calls: 1,
});
/** One harness, 4 projects, 5 skills called in each: 25 arcs. */
const usage: Usage = {
  sessions: [],
  tokens: [],
  skills: Array.from({ length: 4 }, (_, p) =>
    Array.from({ length: 5 }, (_, s) => call(`org/repo${p}`, `skill:s${s}`)),
  ).flat(),
};

let root: HTMLElement;
let unmount: () => void;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
  root = document.createElement("div");
  document.body.append(root);
  const app = createApp({ render: () => h(SkillSunburst, { usage, sheets: [] }) });
  app.mount(root);
  unmount = () => app.unmount();
});
afterEach(() => {
  unmount();
  root.remove();
  vi.useRealTimers();
});

const arcs = () => [...root.querySelectorAll<SVGPathElement>(".sb-arcs path")];
const arc = (label: string) => arcs().find((p) => p.getAttribute("aria-label")!.startsWith(label))!;
const lit = () => root.querySelectorAll(".sb-lit path.on").length;
const fading = () => root.querySelectorAll(".sb-lit path[d]:not(.on)").length;
const allLit = () => root.querySelector(".sb-lit rect")!.classList.contains("on");
/** Fires `type` on `el` and returns how many changes the arcs took for it. */
async function changes(el: Element, type: string) {
  const seen = new MutationObserver(() => {});
  seen.observe(root.querySelector(".sb-arcs")!, {
    attributes: true,
    childList: true,
    subtree: true,
  });
  el.dispatchEvent(new MouseEvent(type));
  await nextTick();
  const n = seen.takeRecords().length;
  seen.disconnect();
  return n;
}

it("dims the other arcs on hover through the mask, without touching an arc", async () => {
  const mask = () => root.querySelector(".sb-arcs")!.parentElement!.getAttribute("mask");
  expect(mask()).toBeNull();
  expect(arcs()).toHaveLength(25);
  expect(allLit()).toBe(true);
  expect(lit()).toBe(0);

  const label = root.querySelector(".sb-hub .b")!.firstChild!;
  expect(label.textContent).toBe("skill calls");
  // A skill: its own wedge, its project and its harness.
  expect(await changes(arc("s2,"), "mouseenter")).toBe(0);
  expect(allLit()).toBe(false);
  expect(lit()).toBe(3);
  expect(mask()).toBe("url(#sb-lit)");
  expect(root.querySelector(".sb-hub .b")!.firstChild).toBe(label);
  expect(label.textContent).toContain("s2");

  // Its project: one wedge over the project and its 5 skills, and the harness. The skill's wedge fades out.
  arc("s2,").dispatchEvent(new MouseEvent("mouseleave"));
  expect(await changes(arc("org/repo0,"), "mouseenter")).toBe(0);
  expect(lit()).toBe(2);
  expect(fading()).toBe(2);

  // The harness: one wedge over all 25 arcs.
  arc("org/repo0,").dispatchEvent(new MouseEvent("mouseleave"));
  expect(await changes(arc("Codex,"), "mouseenter")).toBe(0);
  expect(lit()).toBe(1);

  expect(await changes(arc("Codex,"), "mouseleave")).toBe(0);
  expect(mask()).toBeNull();
  expect(allLit()).toBe(true);
  expect(lit()).toBe(0);
});

it("lights a skill in every project from its table row, and reuses faded shapes without removing paths", async () => {
  const row = [...root.querySelectorAll(".sbt tbody tr")].find((tr) =>
    tr.textContent!.includes("s3"),
  )!;
  expect(await changes(row, "mouseenter")).toBe(0);
  // 4 wedges, 4 projects, 1 harness.
  expect(lit()).toBe(9);
  expect(await changes(row, "mouseleave")).toBe(0);
  expect(lit()).toBe(0);
  expect(fading()).toBe(9);

  const slots = [...root.querySelectorAll(".sb-lit path")];
  vi.advanceTimersByTime(1000);
  expect(await changes(arc("Codex,"), "mouseenter")).toBe(0);
  expect(lit()).toBe(1);
  expect(fading()).toBe(0);
  const paths = root.querySelectorAll(".sb-lit path");
  expect(paths).toHaveLength(slots.length);
  slots.forEach((slot, i) => expect(paths[i]).toBe(slot));
  expect(slots.some((slot) => slot.classList.contains("on"))).toBe(true);
});

it("delegates focus and keyboard activation to the targeted arc", async () => {
  const skill = arc("s2,");
  skill.dispatchEvent(new FocusEvent("focus"));
  await nextTick();
  expect(lit()).toBe(3);
  skill.dispatchEvent(new FocusEvent("blur"));
  await nextTick();
  expect(lit()).toBe(0);
  for (const key of ["Enter", " "]) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    skill.dispatchEvent(event);
    await nextTick();
    expect(event.defaultPrevented).toBe(true);
    expect(lit()).toBe(key === "Enter" ? 3 : 0);
  }
});

it("keeps a clicked skill lit, and its arc focusable", async () => {
  arc("s1,").dispatchEvent(new MouseEvent("click"));
  await nextTick();
  expect(allLit()).toBe(false);
  expect(lit()).toBe(3);
  expect(arcs().every((p) => p.getAttribute("tabindex") === "0")).toBe(true);
});

it("renders only visible arcs when zoomed in, keeps hover mask working, and preserves harness rim", async () => {
  const origMatchMedia = window.matchMedia;
  window.matchMedia = ((q: string) => ({
    matches: q.includes("reduce"),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  const host = document.createElement("div");
  document.body.append(host);
  const sheets = [
    {
      harness: "codex",
      sessions: 10,
      lines: [
        {
          item: "skill:unused",
          ref: { kind: "skill" as const, name: "unused" },
          scope: "user" as const,
          machines: ["m"],
          chars: { listed: 100, body: 0 },
          tokens: { value: 50, basis: "estimated" as const },
          exposure: { sessions: 10, share: 1, bare: 0 },
          use: { byModel: 0, byUser: 0 },
        },
      ],
    },
  ];
  const app = createApp({ render: () => h(SkillSunburst, { usage, sheets }) });
  app.mount(host);
  try {
    const qArcs = () => [...host.querySelectorAll<SVGPathElement>(".sb-arcs path")];
    const qArc = (label: string) =>
      qArcs().find((p) => p.getAttribute("aria-label")!.startsWith(label))!;
    const qRim = () => host.querySelectorAll(".sb-rim path").length;

    expect(qArcs()).toHaveLength(25);
    expect(qRim()).toBe(1);

    // Zoom into Codex harness: only its 4 projects + 20 skills render (24 arcs), and the rim stays.
    qArc("Codex,").dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(qArcs()).toHaveLength(24);
    expect(qRim()).toBe(1);

    // Zoom into org/repo0: only its 5 skills render (5 arcs), and the rim hides.
    qArc("org/repo0,").dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(qArcs()).toHaveLength(5);
    expect(qRim()).toBe(0);

    // Hover mask works without mutating arcs while zoomed in.
    const seen = new MutationObserver(() => {});
    seen.observe(host.querySelector(".sb-arcs")!, {
      attributes: true,
      childList: true,
      subtree: true,
    });
    qArc("s0,").dispatchEvent(new MouseEvent("mouseenter"));
    await nextTick();
    expect(seen.takeRecords()).toHaveLength(0);
    seen.disconnect();
    expect(host.querySelector(".sb-lit rect")!.classList.contains("on")).toBe(false);
    expect(host.querySelectorAll(".sb-lit path.on")).toHaveLength(1);

    // Zoom back out via the hub to Codex, then root: all 25 arcs return.
    host.querySelector(".sb-hub")!.dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(qArcs()).toHaveLength(24);
    host.querySelector(".sb-hub")!.dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(qArcs()).toHaveLength(25);
  } finally {
    app.unmount();
    host.remove();
    window.matchMedia = origMatchMedia;
  }
});

it("renders no table row again on hover, and follows every control that changes the rows", async () => {
  const names = vi.spyOn(report, "itemName");
  const host = document.createElement("div");
  document.body.append(host);
  const sheet = (harness: string) => ({
    harness,
    sessions: 10,
    lines: Array.from({ length: 9 }, (_, i) => ({
      item: `skill:${harness}-unused${i}`,
      ref: { kind: "skill" as const, name: `${harness}-unused${i}` },
      scope: "user" as const,
      machines: ["m"],
      chars: { listed: 100, body: 0 },
      tokens: { value: 50 + i, basis: "estimated" as const },
      exposure: { sessions: 10, share: 1, bare: 0 },
      use: { byModel: 0, byUser: 0 },
    })),
  });
  const skills = Array.from({ length: 9 }, (_, s) =>
    Array.from({ length: s + 1 }, (_, p) => ({
      ...call(`org/repo${p}`, `skill:s${s}`),
      harness: s % 2 ? "codex" : "grok",
      calls: 10 - s,
    })),
  ).flat();
  const app = createApp({
    render: () =>
      h(SkillSunburst, {
        usage: { sessions: [], tokens: [], skills },
        sheets: [sheet("codex"), sheet("grok")],
      }),
  });
  app.mount(host);
  const click = async (el: Element) => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
  };
  const button = (text: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent!.includes(text))!;
  const called = () =>
    [...host.querySelectorAll(".sbt tbody tr:not(.sb-dead, .sb-dh, .more-row) .mono")].map(
      (cell) => cell.textContent,
    );
  const dead = () => host.querySelectorAll(".sb-dead").length;
  try {
    expect([called().length, dead()]).toEqual([5, 5]);
    await click(button("Show 4 more"));
    expect([called().length, dead()]).toEqual([9, 5]);
    await click(button("Show 13 more"));
    expect([called().length, dead()]).toEqual([9, 18]);

    names.mockClear();
    const path = host.querySelector('.sb-arcs path[role="button"]')!;
    const row = host.querySelector(".sbt tbody tr")!;
    for (const el of [path, row]) {
      el.dispatchEvent(new MouseEvent("mouseenter"));
      await nextTick();
      expect(host.querySelector(".sb-lit rect")!.classList.contains("on")).toBe(false);
      el.dispatchEvent(new MouseEvent("mouseleave"));
      await nextTick();
      expect(host.querySelector(".sb-lit rect")!.classList.contains("on")).toBe(true);
    }
    expect(names).not.toHaveBeenCalled();

    const byCalls = called();
    await click(button("Projects"));
    expect(called()[0]).toBe("s8");
    expect(called()).not.toEqual(byCalls);

    // One harness: its 4 called skills, and its own never-called ones, folded again.
    await click(host.querySelectorAll(".fchip")[1]!);
    expect([called().length, dead()]).toEqual([4, 5]);
    expect(host.querySelector(".sb-dh")!.textContent).toContain("Never called in Codex");
    await click(host.querySelectorAll(".fchip")[1]!);
    expect([called().length, dead()]).toEqual([5, 5]);

    // Skill first has no never-called rows.
    await click(button("Skill first"));
    expect([called().length, dead()]).toEqual([5, 0]);
    await click(button("Harness first"));
    expect([called().length, dead()]).toEqual([5, 5]);
  } finally {
    app.unmount();
    host.remove();
    names.mockRestore();
  }
});
