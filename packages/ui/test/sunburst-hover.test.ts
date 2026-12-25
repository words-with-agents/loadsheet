// @vitest-environment happy-dom
import type { Usage } from "@loadsheet/schema";
import { createApp, h, nextTick } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import SkillSunburst from "../src/components/SkillSunburst.vue";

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
const fading = () => root.querySelectorAll(".sb-lit path:not(.on)").length;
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
  expect(arcs()).toHaveLength(25);
  expect(allLit()).toBe(true);
  expect(lit()).toBe(0);

  // A skill: its own wedge, its project and its harness.
  expect(await changes(arc("s2,"), "mouseenter")).toBe(0);
  expect(allLit()).toBe(false);
  expect(lit()).toBe(3);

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
  expect(allLit()).toBe(true);
  expect(lit()).toBe(0);
});

it("lights a skill in every project from its table row, and drops the shapes that faded", async () => {
  const row = [...root.querySelectorAll(".sbt tbody tr")].find((tr) =>
    tr.textContent!.includes("s3"),
  )!;
  expect(await changes(row, "mouseenter")).toBe(0);
  // 4 wedges, 4 projects, 1 harness.
  expect(lit()).toBe(9);
  expect(await changes(row, "mouseleave")).toBe(0);
  expect(lit()).toBe(0);
  expect(fading()).toBe(9);

  vi.advanceTimersByTime(1000);
  expect(await changes(arc("Codex,"), "mouseenter")).toBe(0);
  expect(lit()).toBe(1);
  expect(fading()).toBe(0);
});

it("keeps a clicked skill lit, and its arc focusable", async () => {
  arc("s1,").dispatchEvent(new MouseEvent("click"));
  await nextTick();
  expect(allLit()).toBe(false);
  expect(lit()).toBe(3);
  expect(arcs().every((p) => p.getAttribute("tabindex") === "0")).toBe(true);
});
