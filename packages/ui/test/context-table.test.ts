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

describe("ContextTable DOM and progressive chunking", () => {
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

  it("focuses a map target beyond the first two batches on mount", async () => {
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

  it("renders <=120 rows synchronously and chunks >120 rows across animation frames with clean cancellation", async () => {
    const pending = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const cancelSpy = vi.fn((id: number) => {
      pending.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);

    const flushFrame = async () => {
      const batch = [...pending.entries()];
      pending.clear();
      for (const [, cb] of batch) cb(performance.now());
      await nextTick();
    };

    const context = makeSkills(300);
    const st = reactive(freshView());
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
      // Folded view has far fewer than 120 rows: synchronous, no rAF scheduled.
      expect(pending.size).toBe(0);

      // Expanding 300+ rows renders the first 100 rows synchronously, then appends remaining chunks.
      st.all = true;
      await nextTick();
      expect(root.querySelectorAll("tbody tr")).toHaveLength(100);
      expect(pending.size).toBe(1);

      await flushFrame();
      expect(root.querySelectorAll("tbody tr")).toHaveLength(240);
      expect(pending.size).toBe(1);

      // Collapsing mid-chunking cancels the queued rAF cleanly.
      st.all = false;
      await nextTick();
      expect(cancelSpy).toHaveBeenCalled();
      expect(pending.size).toBe(0);
      expect(root.querySelectorAll("tbody tr").length).toBeLessThan(20);

      // Expanding again mounts all rows across animation frames.
      st.all = true;
      await nextTick();
      expect(root.querySelectorAll("tbody tr")).toHaveLength(100);
      let frames = 0;
      while (pending.size > 0 && frames < 10) {
        await flushFrame();
        frames++;
      }
      expect(frames).toBeLessThanOrEqual(4);
      // 300 skills + grp + src + free = 303 rows.
      expect(root.querySelectorAll("tbody tr")).toHaveLength(303);
    } finally {
      app.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("cancels pending chunking when unmounted mid-expansion", async () => {
    const cancelSpy = vi.fn();
    vi.stubGlobal("requestAnimationFrame", () => 42);
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);

    const context = makeSkills(200);
    const st = reactive(freshView());
    const root = document.createElement("div");
    const app = createApp({ render: () => h(ContextTable) }).provide(VIEW, {
      st,
      ctx: () => context,
      harness: () => "codex",
      reveal: () => {},
    });
    app.mount(root);
    st.all = true;
    await nextTick();
    app.unmount();
    expect(cancelSpy).toHaveBeenCalledWith(42);
    vi.unstubAllGlobals();
  });

  it("streams a large initial mount but hydrates the complete table in place", async () => {
    const context = makeSkills(150);
    const view = {
      st: reactive({ ...freshView(), all: true }),
      ctx: () => context,
      harness: () => "codex",
      reveal: () => {},
    };
    const root = document.createElement("div");
    document.body.append(root);
    const frame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", frame);
    const client = createApp(ContextTable).provide(VIEW, view);
    const server = () => createSSRApp(ContextTable).provide(VIEW, view);
    const hydrated = server();
    try {
      client.mount(root);
      expect(root.querySelectorAll("tbody tr")).toHaveLength(100);
      frame.mock.calls[0]![0]();
      await nextTick();
      expect(root.querySelectorAll("tr.it")).toHaveLength(150);
      client.unmount();
      frame.mockClear();
      root.innerHTML = await renderToString(server());
      const last = root.querySelectorAll("tr.it")[149];
      expect(last).toBeTruthy();
      hydrated.mount(root);
      await nextTick();
      expect(root.querySelectorAll("tr.it")[149]).toBe(last);
      expect(frame).not.toHaveBeenCalled();
      hydrated.unmount();
    } finally {
      root.remove();
      vi.unstubAllGlobals();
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
