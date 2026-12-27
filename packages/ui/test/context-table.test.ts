// @vitest-environment happy-dom
import type { Line } from "@loadsheet/schema";
import { createApp, createSSRApp, h, nextTick, reactive } from "vue";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it, vi } from "vite-plus/test";
import ContextTable from "../src/components/ContextTable.vue";
import { VIEW, contextOf, freshView, groupNote } from "../src/lib/context";
import { exampleReport } from "../src/index";

function makeSkills(count: number) {
  const sheet = exampleReport.sheet.find((entry) => entry.harness === "codex")!;
  const lines: Line[] = Array.from({ length: count }, (_, i) => ({
    item: `skill:s${i}`,
    ref: { kind: "skill", name: `s${i}` },
    scope: "user",
    machines: ["m"],
    chars: { listed: 200, body: 0 },
    tokens: { value: 100 + (i % 50), basis: "estimated" },
    exposure: { sessions: 10, share: 1, bare: 0 },
    use: { byModel: 1, byUser: 0 },
    description: `Skill ${i} description.`,
  }));
  return contextOf({ ...sheet, lines });
}

describe("ContextTable scroll window", () => {
  it("uses single-element mini bars and CSS chevrons without per-row SVGs", async () => {
    const context = makeSkills(8);
    const st = reactive(freshView());
    st.all = true;
    const root = document.createElement("div");
    const app = createApp({ render: () => h(ContextTable) }).provide(VIEW, {
      st,
      ctx: () => context,
      harness: () => "codex",
      reveal: () => {},
    });
    app.mount(root);
    try {
      await nextTick();
      expect(root.querySelectorAll("tr.it")).toHaveLength(8);
      expect(root.querySelectorAll("tr.it .car.ic")).toHaveLength(8);
      expect(root.querySelectorAll("tr.it .car.ic svg")).toHaveLength(0);
      expect(root.querySelectorAll(".mini")).toHaveLength(0);
      const bars = root.querySelectorAll<HTMLElement>(".mini-b");
      expect(bars.length).toBeGreaterThan(8);
      expect(bars[0]!.style.getPropertyValue("--bw")).toMatch(/%$/);
      expect(bars[0]!.style.getPropertyValue("--bc")).toContain("var(");
    } finally {
      app.unmount();
    }
  });

  it("focuses a map target outside the initial window on mount", async () => {
    const context = makeSkills(300);
    const st = reactive(freshView());
    st.src.add("skill:personal");
    st.more.add("skill:personal");
    st.flash = `item:skill:${context.segments.find((s) => s.id === "skill")!.items.at(-1)!.id}`;
    st.revealPending = true;
    const root = document.body.appendChild(document.createElement("div"));
    const app = createApp({ render: () => h(ContextTable) }).provide(VIEW, {
      st,
      ctx: () => context,
      harness: () => "codex",
      reveal: () => {},
    });
    app.mount(root);
    try {
      await nextTick();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(document.activeElement?.matches(".ctable tr.flash")).toBe(true);
    } finally {
      app.unmount();
      root.remove();
    }
  });

  it("keeps a bounded slice while scrolling past an expanded description", async () => {
    const context = makeSkills(300);
    const st = reactive(freshView());
    const root = document.createElement("div");
    let measure: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          measure = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const app = createApp(ContextTable).provide(VIEW, {
      st,
      ctx: () => context,
      harness: () => "codex",
      reveal: () => {},
    });
    app.mount(root);
    try {
      await nextTick();
      expect(root.querySelector("tbody tr[aria-hidden]")).toBeNull();
      st.all = true;
      await nextTick();
      const body = root.querySelector("tbody")!;
      const items = () => body.querySelectorAll("tr.it");
      const first = body.querySelector<HTMLElement>("tr.it")!;
      const name = first.querySelector(".nm")!.textContent;
      expect(items().length).toBeLessThan(50);
      first.click();
      await nextTick();
      expect(first.querySelector(".dfull")).toBeTruthy();
      let top = 0;
      body.getBoundingClientRect = () => new DOMRect(0, top, 900, 0);
      for (const row of body.children)
        row.getBoundingClientRect = () => new DOMRect(0, 0, 900, row === first ? 129 : 29);
      measure!();
      await nextTick();
      top = -(150 * 29 + 100);
      window.dispatchEvent(new Event("scroll"));
      await nextTick();
      expect(body.querySelector("tr")!.style.height).toBe(`${142 * 29 + 100}px`);
      expect(body.querySelectorAll("tr[aria-hidden]")).toHaveLength(2);
      expect(items()).toHaveLength(45);
      const edge = items()[0]!;
      for (const row of items())
        row.getBoundingClientRect = () => new DOMRect(0, 0, 900, row === edge ? 28.5 : 29);
      measure!();
      await nextTick();
      expect(body.querySelector("tr")!.style.height).toBe(`${142 * 29 + 100}px`);
      top = 0;
      window.dispatchEvent(new Event("scroll"));
      await nextTick();
      expect(items()[0]!.querySelector(".nm")!.textContent).toBe(name);
      expect(items()[0]!.querySelector(".dfull")).toBeTruthy();
      st.all = false;
      await nextTick();
      expect(body.querySelector("tr[aria-hidden]")).toBeNull();
    } finally {
      app.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("hydrates the complete table in place before windowing it", async () => {
    const context = makeSkills(150);
    const view = {
      st: reactive({ ...freshView(), all: true }),
      ctx: () => context,
      harness: () => "codex",
      reveal: () => {},
    };
    const root = document.body.appendChild(document.createElement("div"));
    const server = () => createSSRApp(ContextTable).provide(VIEW, view);
    const hydrated = server();
    try {
      root.innerHTML = await renderToString(server());
      const last = root.querySelectorAll("tr.it")[149];
      expect(last).toBeTruthy();
      hydrated.mount(root);
      expect(root.querySelectorAll("tr.it")[149]).toBe(last);
      await nextTick();
      expect(root.querySelectorAll("tr.it").length).toBeLessThan(50);
    } finally {
      hydrated.unmount();
      root.remove();
    }
  });

  it("renders every skill description in large server-rendered tables", async () => {
    vi.stubGlobal("requestAnimationFrame", undefined);
    try {
      const context = makeSkills(150);
      const st = reactive(freshView());
      st.all = true;
      const app = createSSRApp({ render: () => h(ContextTable) }).provide(VIEW, {
        st,
        ctx: () => context,
        harness: () => "codex",
        reveal: () => {},
      });
      const html = await renderToString(app);
      expect(html).toContain('class="mini-b"');
      expect(html.match(/Skill \d+ description/g)).toHaveLength(150);
      expect(html).toContain("Skill 100 description.");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("keeps the first personal folder on a tie, including paths ending in a slash", () => {
  const skill = makeSkills(1).segments.find((s) => s.id === "skill")!.items[0]!;
  const items = ["~/a/one/", "~/b/two", "~/b/three", "~/a/four"].map((path) => ({
    ...skill,
    path,
  }));
  expect(groupNote("personal", items)).toBe("~/a");
});
