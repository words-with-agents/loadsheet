// @vitest-environment happy-dom
import { createApp, createSSRApp, nextTick } from "vue";
import { renderToString } from "vue/server-renderer";
import { expect, it, vi } from "vite-plus/test";
import { Activity, createLoadsheet, exampleReport } from "../src/index";
import { activityOf, groupsOf, rowsOf } from "../src/lib/activity";

it("hydrates a bounded list and keeps the keyboard and canvas on the same rows", async () => {
  const harness = "codex";
  const at = Date.parse(exampleReport.generatedAt) / 1000;
  const chats = Array.from({ length: 120 }, (_, i) => ({
    harness,
    id: String(i),
    via: "cli",
    project: "acme/app",
    model: "m",
    runs: [at - i, at - i, 1],
  }));
  const subs = Array.from({ length: 50 }, (_, i) => ({ ...chats[0]!, agent: String(i) }));
  const report = {
    ...exampleReport,
    usage: {
      ...exampleReport.usage!,
      activity: [...chats, ...subs],
      titles: chats.map(({ id }) => ({ harness, id, title: `Chat ${id}` })),
    },
  };
  const makeApp = () =>
    createSSRApp(Activity).use(createLoadsheet({ report, shareBase: () => "/" }));
  const root = document.createElement("div");
  root.innerHTML = await renderToString(makeApp());
  document.body.append(root);
  const list = root.querySelector<HTMLElement>(".act-list")!;
  const scroller = root.querySelector<HTMLElement>(".act-scroll")!;
  Object.defineProperty(scroller, "clientHeight", { value: 400 });
  const first = list.querySelector<HTMLElement>(".act-r")!;
  const initial = list.children.length;
  expect(initial).toBeLessThan(30);
  const app = makeApp();
  const warnings: string[] = [];
  app.config.warnHandler = (message) => warnings.push(message);
  app.mount(root);
  try {
    await nextTick();
    expect(warnings).toEqual([]);
    expect(list.children.length).toBeLessThan(initial);
    expect(list.querySelector(".act-r")).toBe(first);
    first.focus();
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await nextTick();
    expect(first.getAttribute("aria-expanded")).toBe("true");
    const next = list.querySelectorAll<HTMLElement>(".act-r")[1]!;
    expect(next.textContent).toContain("Chat 1");
    next.focus();
    expect(scroller.scrollTop).toBeGreaterThan(0);

    const groups = groupsOf(activityOf(report).chats);
    const rows = rowsOf(groups, new Set(), new Set([groups[0]!.chats[0]!.key]));
    const scroll = async (y: number) => {
      scroller.scrollTop = y;
      scroller.dispatchEvent(new Event("scroll"));
      await nextTick();
    };
    const target = rows.list.find((r) => r.kind === "r" && r.c.id === "90")!;
    await scroll(target.y);
    expect(document.activeElement).toBe(next);
    next.blur();
    await nextTick();
    expect(list.querySelector(".act-g-first")).toBeNull();
    const top = parseFloat(list.style.paddingTop);
    const bottom = parseFloat(list.style.paddingBottom);
    expect(top).toBeGreaterThan(0);
    expect(top + list.children.length * target.h + bottom).toBe(rows.height);
    root.querySelector(".act-tl")!.dispatchEvent(new PointerEvent("pointermove", { clientY: 1 }));
    await nextTick();
    expect(list.querySelector(".act-hl .act-ti")?.textContent).toBe("Chat 90");
    const last = list.lastElementChild;
    await scroll(target.y + 110);
    expect(list.lastElementChild).toBe(last);
    expect(parseFloat(list.style.paddingTop)).toBe(top);
    await scroll(target.y + 180);
    expect(list.lastElementChild).not.toBe(last);
    expect(parseFloat(list.style.paddingTop)).toBeLessThanOrEqual(target.y + 180 - 120);
    await scroll(target.y - 100);
    expect(parseFloat(list.style.paddingTop)).toBeLessThanOrEqual(target.y - 100 - 120);
    await scroll(rows.height - 400);
    expect(list.style.paddingBottom).toBe("0px");
    expect(list.lastElementChild?.textContent).toContain("Chat 119");
  } finally {
    app.unmount();
    root.remove();
  }
});

it("coalesces a pan with scrolling and keeps the axis intact when only rows change", async () => {
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++id, fn);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  const paint = async () => {
    await nextTick();
    const batch = [...frames.values()];
    frames.clear();
    for (const fn of batch) fn(0);
  };
  const root = document.createElement("div");
  const app = createApp(Activity).use(
    createLoadsheet({ report: exampleReport, shareBase: () => "/" }),
  );
  app.mount(root);
  const tl = root.querySelector<HTMLCanvasElement>(".act-tl")!;
  const axis = root.querySelector<HTMLCanvasElement>(".act-axis")!;
  const scroller = root.querySelector<HTMLElement>(".act-scroll")!;
  const column = root.querySelector<HTMLElement>(".act-col")!;
  const rows = vi.spyOn(tl, "getContext");
  const ticks = vi.spyOn(axis, "getContext");
  try {
    Object.defineProperty(column, "clientWidth", { value: 801 });
    window.dispatchEvent(new Event("resize"));
    await paint();
    expect(tl.width).toBe(801);
    const width = vi.spyOn(tl, "width", "set");
    const height = vi.spyOn(axis, "height", "set");
    rows.mockClear();
    ticks.mockClear();
    window.dispatchEvent(new Event("resize"));
    scroller.dispatchEvent(new Event("scroll"));
    scroller.dispatchEvent(new Event("scroll"));
    await paint();
    expect(width).not.toHaveBeenCalled();
    expect(height).not.toHaveBeenCalled();
    expect(rows).toHaveBeenCalledTimes(1);
    expect(ticks).not.toHaveBeenCalled();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
    scroller.dispatchEvent(new Event("scroll"));
    await paint();
    expect(rows).toHaveBeenCalledTimes(2);
    expect(ticks).toHaveBeenCalledTimes(1);
    scroller.dispatchEvent(new Event("scroll"));
    expect(frames.size).toBe(1);
  } finally {
    app.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
  expect(frames.size).toBe(0);
});
