// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { describe, expect, it, vi } from "vite-plus/test";
import Landing from "../src/views/Landing.vue";
import Overlays from "../src/components/Overlays.vue";
import { exampleReport } from "../src/lib/examples";
import * as format from "../src/lib/format";
import {
  costOn,
  fmt,
  harnessName,
  isDead,
  kindOf,
  packRoute,
  shortName,
  totals,
} from "../src/lib/report";
import { createLoadsheet } from "../src/lib/state";
import { toastsActive } from "../src/lib/ui";

async function mountLanding() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: Landing },
      { path: "/report", name: "report", component: { render: () => h("div") } },
      { path: "/skills/:slug+", name: "skill-pack", component: { render: () => h("div") } },
      { path: "/pack/:slug+", name: "pack", component: { render: () => h("div") } },
    ],
  });
  await router.push("/");
  await router.isReady();
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({ render: () => [h(Landing), h(Overlays)] })
    .use(
      createLoadsheet({
        shareBase: () => "https://loadsheet.dev/",
      }),
    )
    .use(router);
  app.mount(root);
  await nextTick();
  return {
    root,
    router,
    cleanup: () => {
      app.unmount();
      root.remove();
    },
  };
}

describe("Landing preview and native tabs", () => {
  it("matches the bundled report and links to the live pack and reviewed folder", async () => {
    toastsActive.value = false;
    const { root, cleanup } = await mountLanding();
    try {
      const sheet = exampleReport.sheet.reduce((a, b) => (b.sessions > a.sessions ? b : a));
      const harness = harnessName(sheet.harness);
      const sum = totals(sheet);
      const cost = costOn(sheet);

      // Treemap renders every line from the busiest sheet plus the harness block.
      const mapText = root.querySelector(".tm-land")?.textContent ?? "";
      expect(mapText).toContain(`${harness} itself`);
      for (const line of sheet.lines) {
        expect(mapText).toContain(line.ref.name);
        const label = shortName(line);
        if (cost(line) >= 50) expect(mapText).toContain(label);
      }

      // Legend matches every kind total, dead count, and harness total.
      const legendText = root.querySelector(".key")?.textContent ?? "";
      expect(legendText).toContain(`${harness} itself${fmt(sum.harness)}`);
      for (const kind of sum.kinds) {
        expect(legendText).toContain(`${kind.many} ${kind.count}${fmt(kind.tokens)}`);
      }
      expect(legendText).toContain(`Never used ${sum.dead.count}${fmt(sum.dead.tokens)}`);

      const links = [...root.querySelectorAll<HTMLAnchorElement>(".ex a")];
      expect(links.map((a) => a.textContent?.trim())).toEqual([
        `${harness} report`,
        "mattpocock/skills",
        "cursor/plugins/pstack review",
      ]);
      expect(links[1]?.getAttribute("href")).toBe("/pack/mattpocock/skills");
      expect(links[2]?.getAttribute("href")).toBe("/skills/cursor/plugins/pstack");

      // ToastRegion stays unmounted until a toast is triggered.
      expect(toastsActive.value).toBe(false);
      expect(root.querySelector('[data-slot="toast-region"]')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("keeps an invalid pack editable and opens only the corrected source", async () => {
    const { root, router, cleanup } = await mountLanding();
    try {
      const field = root.querySelector<HTMLInputElement>("#pack-url")!;
      const submit = root.querySelector<HTMLButtonElement>(".pack button")!;
      field.value = "missing-owner";
      field.dispatchEvent(new Event("input"));
      submit.focus();
      submit.click();
      await nextTick();
      expect(router.currentRoute.value.path).toBe("/");
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe("missing-owner");
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(field.getAttribute("aria-describedby")).toBe(root.querySelector('[role="alert"]')?.id);

      field.value = "owner/skills";
      field.dispatchEvent(new Event("input"));
      await nextTick();
      expect(root.querySelector('[role="alert"]')).toBeNull();
      expect(field.hasAttribute("aria-invalid")).toBe(false);
      submit.click();
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe("/pack/owner/skills"));
    } finally {
      cleanup();
    }
  });

  it("supports accessible tab switching by click and keyboard", async () => {
    const { root, cleanup } = await mountLanding();
    try {
      const tablist = root.querySelector('[role="tablist"]');
      expect(tablist?.getAttribute("aria-label")).toBe("How to run it");
      const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      const panels = [...root.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
      expect(tabs.map((t) => t.textContent?.trim())).toEqual(["For humans", "For agents"]);
      expect(panels).toHaveLength(2);

      // Initially "For humans" is selected and visible.
      expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
      expect(tabs[0]!.hasAttribute("data-selected")).toBe(true);
      expect(tabs[0]!.tabIndex).toBe(0);
      expect(tabs[1]!.getAttribute("aria-selected")).toBe("false");
      expect(tabs[1]!.tabIndex).toBe(-1);
      expect(panels[0]!.hidden).toBe(false);
      expect(panels[1]!.hidden).toBe(true);
      expect(tabs[0]!.getAttribute("aria-controls")).toBe(panels[0]!.id);
      expect(panels[0]!.getAttribute("aria-labelledby")).toBe(tabs[0]!.id);

      // ArrowRight switches to "For agents".
      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await nextTick();
      expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
      expect(tabs[1]!.hasAttribute("data-selected")).toBe(true);
      expect(panels[0]!.hidden).toBe(true);
      expect(panels[1]!.hidden).toBe(false);

      // Home returns to "For humans"; End moves to "For agents"; click switches back.
      tabs[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      await nextTick();
      expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");

      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      await nextTick();
      expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");

      tabs[0]!.click();
      await nextTick();
      expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
      expect(panels[0]!.hidden).toBe(false);
    } finally {
      cleanup();
    }
  });
});

describe("pure format helpers", () => {
  it.each([
    "",
    "github.com/owner",
    "https://gitlab.com/team/tools",
    "team/tools extra",
    "team/..",
    "team/tools/tree/main?next=/private",
    "team/tools/tree/main#next=/private",
    "team/tools/../private",
    "github.com/team/tools/issues/1",
  ])("rejects incomplete or unrelated pack input %s", (source) => {
    expect(format.packSlug(source)).toBeUndefined();
  });

  it("exports pure formatting and route helpers safely", () => {
    expect(format.fmt(1234.6)).toBe("1,235");
    expect(format.K(950)).toBe("950");
    expect(format.K(1200)).toBe("1.2k");
    expect(format.K(2000)).toBe("2k");
    expect(format.day("2026-11-05")).toBe("5 Nov");
    expect(format.plural(1, "skill")).toBe("1 skill");
    expect(format.plural(3, "skill")).toBe("3 skills");
    expect(format.lastSegment("a/b/c.md")).toBe("c.md");
    expect(format.packSlug("https://github.com/owner/repo/tree/main/plugins/p")).toBe(
      "owner/repo/plugins/p",
    );
    expect(format.packSlug("cursor/plugins/pstack")).toBe("cursor/plugins/pstack");
    expect(format.packRoute("owner/repo/dir")).toEqual(packRoute("owner/repo/dir"));
    expect(format.routeSlug(["owner", "repo", "dir"])).toBe("owner/repo/dir");
    expect(format.harnessName("claude-code")).toBe("Claude Code");
    expect(format.harnessName("toString")).toBe("toString");
    expect(format.itemName("skill:foo")).toBe("foo");
    expect(isDead(exampleReport.sheet[0]!.lines[0]!)).toBe(false);
    expect(kindOf(exampleReport.sheet[0]!.lines[0]!)).toBe("instr");
  });
});
