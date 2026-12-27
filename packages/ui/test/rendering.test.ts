// @vitest-environment happy-dom
import { createApp, createSSRApp, h, nextTick, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { expect, it, vi } from "vite-plus/test";
import CopyIcon from "../src/components/CopyIcon.vue";
import HarnessMark from "../src/components/HarnessMark.vue";
import Treemap, { type Block } from "../src/components/Treemap.vue";
import { tip } from "../src/lib/ui";

it("keeps the check after the first copy so it can fade out", async () => {
  const done = ref(false);
  const root = document.createElement("div");
  const app = createApp(() => h(CopyIcon, { done: done.value }));
  app.mount(root);
  try {
    expect(root.querySelector(".ci-b")).toBeNull();
    done.value = true;
    await nextTick();
    const check = root.querySelector(".done .ci-b");
    expect(check).toBeTruthy();
    done.value = false;
    await nextTick();
    expect(root.querySelector(".ci-b")).toBe(check);
    expect(await renderToString(h(CopyIcon, { done: true }))).toContain("ci-b");
  } finally {
    app.unmount();
  }
});

it("hydrates standalone marks and shares the gradient across mounted rows", async () => {
  const marks = () =>
    h(
      "div",
      ["claude-code", "codex", "codex"].map((id) => h(HarnessMark, { id })),
    );
  const root = document.createElement("div");
  root.innerHTML = await renderToString(h(marks));
  expect(root.querySelector("defs linearGradient")).toBeTruthy();
  document.body.append(root);
  const app = createSSRApp(marks);
  const warn = vi.fn();
  app.config.warnHandler = warn;
  app.mount(root);
  try {
    await nextTick();
    expect(warn).not.toHaveBeenCalled();
    expect(root.querySelectorAll("svg path")).toHaveLength(3);
    expect(root.querySelectorAll("metadata, line, defs")).toHaveLength(0);
    expect(document.querySelectorAll("#hmark-codex")).toHaveLength(1);
    expect(root.querySelectorAll('path[fill="url(#hmark-codex)"]')).toHaveLength(2);
  } finally {
    app.unmount();
    root.remove();
    document.getElementById("hmark-codex")?.closest("svg")?.remove();
  }
});

it("positions blocks relative to the nominal box and delegates nested targets and gaps", async () => {
  const blocks: Block[] = [
    { id: "s", group: "skill", name: "Skill", label: "Skill", value: 100 },
    { id: "h", group: "harness", name: "Agent", label: "Agent", value: 100 },
  ];
  const onSelect = vi.fn();
  const props = { blocks, width: 1120, height: 230, onSelect };
  const root = document.createElement("div");
  root.innerHTML = await renderToString(h(Treemap, props));
  const block = root.querySelector<HTMLElement>(".b")!;
  for (const key of ["left", "top", "width", "height"] as const) {
    expect(block.style[key]).toMatch(/%$/);
  }
  expect(parseFloat(block.style.width)).toBeCloseTo((553 / 1120) * 100);
  const app = createSSRApp(Treemap, props);
  app.mount(root);
  try {
    const move = (el: Element) => el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    const label = root.querySelector("button b")!;
    move(label);
    expect(tip.on).toBe(true);
    expect(tip.html).toContain("Skill");
    move(root.querySelector(".tm")!);
    expect(tip.on).toBe(false);
    move(block);
    expect(tip.html).toContain("Agent");
    root.querySelector(".tm")!.dispatchEvent(new MouseEvent("mouseleave"));
    expect(tip.on).toBe(false);
    block.click();
    expect(onSelect).not.toHaveBeenCalled();
    label.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("s");
  } finally {
    app.unmount();
  }
});
