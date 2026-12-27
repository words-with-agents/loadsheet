// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { expect, it, vi } from "vite-plus/test";
import { ReportShell, createLoadsheet, exampleReport } from "../src/index";

it("reuses the measured header limits until the pages or Wrapped button change", async () => {
  let resize: (width: number) => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(readonly notify: (entries: { contentRect: { width: number } }[]) => void) {}
      observe(el: Element) {
        if (el.matches(".bar")) resize = (width) => this.notify([{ contentRect: { width } }]);
      }
      disconnect() {}
      unobserve() {}
    },
  );
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ["home", "report", "usage", "my-skills", "wrapped"].map((name) => ({
      name,
      path: "/" + name,
      component: { render: () => null },
    })),
  });
  await router.push("/report");
  const state = createLoadsheet({ report: exampleReport, shareBase: () => "/" });
  const app = createApp(ReportShell).use(router).use(state);
  const root = document.createElement("div");
  app.mount(root);
  try {
    await nextTick();
    const bar = root.querySelector<HTMLElement>(".bar")!;
    let width = 0;
    const checks: string[] = [];
    let indicator = 400;
    Object.defineProperty(bar, "clientWidth", { get: () => width });
    Object.defineProperty(bar, "scrollWidth", {
      get() {
        const mode = bar.dataset.fit!;
        checks.push(mode);
        const row =
          500 +
          100 * bar.querySelectorAll(".pages a").length +
          (bar.querySelector(".wl") ? 100 : 0);
        return mode === "row" ? row : mode === "stack" ? 600 : indicator;
      },
    });
    const fit = (w: number) => {
      width = w;
      resize(w);
      return bar.dataset.fit;
    };
    expect([900, 899, 600, 599, 400, 399, 320].map(fit)).toEqual([
      "row",
      "stack",
      "stack",
      "marks",
      "marks",
      "wrap",
      "wrap",
    ]);
    expect(checks).not.toContain("wrap");
    checks.length = 0;
    expect([399, 400, 599, 600, 899, 900, 1000].map(fit)).toEqual([
      "wrap",
      "marks",
      "marks",
      "stack",
      "stack",
      "row",
      "row",
    ]);
    expect(checks).toEqual([]);
    // Switching between routes with the same header items does not invalidate or re-measure.
    await router.push("/my-skills");
    await nextTick();
    expect(checks).toEqual([]);
    expect(bar.dataset.fit).toBe("row");
    await router.push("/report");
    await nextTick();
    expect(checks).toEqual([]);
    expect(fit(850)).toBe("stack");
    state.shared.value = true;
    await nextTick();
    expect(bar.dataset.fit).toBe("row");
    expect(fit(750)).toBe("stack");
    state.report.value = { ...exampleReport, usage: undefined };
    await nextTick();
    expect(bar.dataset.fit).toBe("row");
    expect(fit(710)).toBe("row");
    // The full-size indicator can still overflow on the first frame with the labels hidden.
    indicator = 610;
    expect(fit(590)).toBe("wrap");
    indicator = 400;
    expect(fit(580)).toBe("marks");
  } finally {
    app.unmount();
    vi.unstubAllGlobals();
  }
});
