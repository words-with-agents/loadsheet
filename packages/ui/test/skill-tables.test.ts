// @vitest-environment happy-dom
import type { Line } from "@loadsheet/schema";
import { createApp, h, nextTick, reactive } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { MySkills, createLoadsheet, exampleReport } from "../src/index";
import ContextMap from "../src/components/ContextMap.vue";
import ContextTable from "../src/components/ContextTable.vue";
import { VIEW, contextOf, freshView } from "../src/lib/context";

const base = exampleReport.sheet.find((s) => s.harness === "codex")!;
function skill(name: string, n: number, tokens: number, lastUsed?: string): Line {
  return {
    item: `skill:${name}`,
    ref: { kind: "skill", name },
    path: `~/skills/${name}`,
    scope: name.includes(":") ? "plugin" : "user",
    machines: ["m"],
    chars: { listed: tokens * 4, body: 0 },
    tokens: { value: tokens, basis: "estimated" },
    exposure: { sessions: 10, share: 1, bare: 0 },
    use: { byModel: n, byUser: 0, lastUsed },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("ranks names, descriptions and loaded bodies, then scales bars to the filtered rows", async () => {
  const lines = [
    skill("Tools:Scan", 1, 100, "2026-11-19"),
    skill("rescan", 2, 200, "2026-11-21"),
    { ...skill("check", 4, 50, "2026-11-20"), description: "A SCAN <test>" },
    skill("body", 8, 400),
    skill("other", 16, 800),
  ];
  const report = { ...exampleReport, sheet: [{ ...base, lines }] };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: MySkills }],
  });
  await router.push("/?h=codex");
  const files = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", () => files.promise);
  const root = document.createElement("div");
  const app = createApp(MySkills)
    .use(router)
    .use(createLoadsheet({ report, shareBase: () => "/" }));
  app.mount(root);
  try {
    const names = () => [...root.querySelectorAll(".sk-nm button")].map((el) => el.textContent);
    const widths = () =>
      [...root.querySelectorAll<HTMLElement>("tbody tr:first-child .trk i")].map(
        (bar) => bar.style.width,
      );
    const input = root.querySelector("input")!;
    input.value = " sCaN ";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    expect(names()).toEqual(["Tools:Scan", "rescan", "check"]);
    expect(widths()).toEqual(["25%", "50%", "50%"]);
    expect(root.querySelector(".sk-what")?.textContent).toBe("A SCAN <test>");
    expect(root.querySelector(".sk-hit")?.textContent).toBe("SCAN");
    expect(root.querySelector(".sk-what test")).toBeNull();
    files.resolve(
      Response.json({
        "~/skills/body": "Body mentions Scan",
        "~/skills/other": "---\nname: Scan\n---\nNothing here",
      }),
    );
    await vi.waitFor(() => expect(names()).toEqual(["Tools:Scan", "rescan", "check", "body"]));
    expect(widths()).toEqual(["12.5%", "25%", "25%"]);
    input.value = "";
    input.dispatchEvent(new Event("input"));
    root.querySelectorAll<HTMLButtonElement>(".sh")[1]!.click();
    await nextTick();
    expect(names()).toEqual(["rescan", "check", "Tools:Scan", "body", "other"]);
    expect(root.querySelector(".sk-what")?.textContent).toBe("A SCAN <test>");
    expect(root.querySelector(".sk-hit")).toBeNull();
    root.querySelectorAll(".fchips")[0]!.querySelectorAll("button")[1]!.click();
    await nextTick();
    expect(names()).toEqual(["rescan", "check", "body", "other"]);
  } finally {
    app.unmount();
  }
});

it("groups plugin skills in both views and measures every tile before hiding overflowing labels", async () => {
  const lines = [
    skill("one", 1, 200),
    skill("two", 1, 100),
    skill("x:first", 1, 200),
    skill("x:second", 1, 150),
    skill("off", 0, 0),
    ...Array.from({ length: 32 }, (_, i): Line => ({
      ...skill("server", 1, 10),
      item: `mcp:server${i}`,
      ref: { kind: "mcp", name: `server${i}` },
    })),
  ];
  const context = contextOf({ ...base, lines });
  const st = reactive(freshView());
  st.all = true;
  let resize: (width: number) => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(
        callback: (entries: { contentRect: { width: number; height: number } }[]) => void,
      ) {
        resize = (width) => callback([{ contentRect: { width, height: 600 } }]);
      }
      observe() {}
      disconnect() {}
    },
  );
  const root = document.createElement("div");
  const app = createApp({ render: () => [h(ContextTable), h(ContextMap)] }).provide(VIEW, {
    st,
    ctx: () => context,
    harness: () => "codex",
    reveal: () => {},
  });
  app.mount(root);
  try {
    await nextTick();
    resize!(1000);
    await new Promise((done) => requestAnimationFrame(done));
    expect(
      [...root.querySelectorAll(".src")].map((tr) => [
        tr.querySelector("td:nth-child(2)")?.textContent,
        tr.querySelector(".c-n")?.textContent,
      ]),
    ).toEqual([
      ["350", "2"],
      ["300", "2"],
      ["0", "1"],
    ]);
    expect([...root.querySelectorAll(".it.l2 .nm")].map((n) => n.textContent)).toEqual([
      "x:first",
      "x:second",
      "one",
      "two",
      "off",
    ]);
    expect(root.querySelector(".tile.group:not(.more-tile) .tn")?.textContent).toBe("x plugin");
    expect(root.querySelector('[aria-label*="+2 more"]')?.getAttribute("aria-label")).toContain(
      "20 tokens",
    );
    const labels = [...root.querySelectorAll<HTMLElement>(".tile.jumps > .tt")];
    expect(labels).toHaveLength(2);
    const events: string[] = [];
    labels.forEach((label, i) => {
      let hidden = false;
      Object.defineProperty(label, "hidden", {
        get: () => hidden,
        set: (value: boolean) => {
          hidden = value;
          events.push(`${value ? "hide" : "show"}${i}`);
        },
      });
      Object.defineProperties(label.parentElement!, {
        scrollHeight: {
          get: () => {
            events.push(`read${i}`);
            return 102 - i;
          },
        },
        clientHeight: { value: 100 },
      });
    });
    resize!(1100);
    await new Promise((done) => requestAnimationFrame(done));
    // Already-visible labels skip redundant hidden = false writes; all reads finish before hiding.
    expect(events).toEqual(["read0", "read1", "hide0"]);
    events.length = 0;
    resize!(1200);
    await new Promise((done) => requestAnimationFrame(done));
    // A previously hidden label is revealed before any layout read, while visible ones stay untouched.
    expect(events).toEqual(["show0", "read0", "read1", "hide0"]);
  } finally {
    app.unmount();
  }
});

it("keeps the largest personal and project skills visible and opens their overflow in the table", async () => {
  const lines = (["user", "project"] as const).flatMap((scope) =>
    Array.from({ length: 40 }, (_, i) => ({
      ...skill(`${scope}-${i}`, 1, i ? 1 : 1000),
      scope,
    })),
  );
  const context = contextOf({ ...base, lines });
  const st = reactive(freshView());
  const reveal = vi.fn();
  let resize: (width: number) => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(
        callback: (entries: { contentRect: { width: number; height: number } }[]) => void,
      ) {
        resize = (width) => callback([{ contentRect: { width, height: 600 } }]);
      }
      observe() {}
      disconnect() {}
    },
  );
  const root = document.createElement("div");
  const app = createApp(ContextMap).provide(VIEW, {
    st,
    ctx: () => context,
    harness: () => "codex",
    reveal,
  });
  app.mount(root);
  try {
    await nextTick();
    resize!(100);
    resize!(1000);
    await new Promise((done) => requestAnimationFrame(done));
    expect(root.querySelectorAll(".tile.jumps")).toHaveLength(2);
    const tiles = root.querySelectorAll<HTMLElement>('.more-tile[aria-label*="+39 more"]');
    expect(tiles).toHaveLength(2);
    for (const tile of tiles) tile.click();
    expect(reveal).toHaveBeenCalledWith("skill", { group: "personal" });
    expect(st.more.has("skill:personal")).toBe(true);
    expect(reveal).toHaveBeenCalledWith("pskill", { more: true });
  } finally {
    app.unmount();
  }
});
