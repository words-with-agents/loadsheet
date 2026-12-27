// @vitest-environment happy-dom
import type { Coverage, Line, Report as ReportData, Sheet, Usage } from "@loadsheet/schema";
import { type Component, createApp, h, nextTick, reactive, ref } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { describe, expect, it, vi } from "vite-plus/test";
import SkillCoverage from "../src/components/SkillCoverage.vue";
import SkillSunburst from "../src/components/SkillSunburst.vue";
import ContextTable from "../src/components/ContextTable.vue";
import { agentPrompt, fixesOn } from "../src/lib/report";
import { copied, tip } from "../src/lib/ui";
import { VIEW, contextOf, freshView } from "../src/lib/context";
import {
  Fixes,
  MySkills,
  ReportShell,
  Usage as UsageView,
  createLoadsheet,
  exampleReport,
} from "../src/index";

const DAY = "2026-11-20";
const names = (n: number) => Array.from({ length: n }, (_, i) => `skill:s${i}`);
const line = (item: string, calls: number): Line => ({
  item,
  ref: { kind: "skill", name: item.slice(6) },
  scope: "user",
  machines: ["m"],
  chars: { listed: 400, body: 0 },
  tokens: { value: 100, basis: "estimated" },
  exposure: { sessions: 10, share: 1, bare: 0 },
  use: { byModel: calls, byUser: 0 },
});
const session = (project: string) => ({
  day: DAY,
  harness: "codex",
  via: "cli",
  project,
  thread: "main" as const,
  sessions: 5,
  compacted: 0,
  compactions: 0,
  manualCompactions: 0,
});
const call = (project: string, item: string) => ({
  day: DAY,
  harness: "codex",
  via: "cli",
  project,
  thread: "main" as const,
  item,
  calls: 1,
});

it("keeps a row pinned without replaying the map reveal when Table reopens", async () => {
  const sheet = exampleReport.sheet.find((entry) => entry.harness === "codex")!;
  const context = contextOf({ ...sheet, lines: names(7).map((item) => line(item, 0)) });
  const st = reactive(freshView());
  st.src.add(
    `skill:${context.segments.find((segment) => segment.id === "skill")!.items[0]!.group}`,
  );
  const open = ref(false);
  const root = document.createElement("div");
  const app = createApp({ render: () => (open.value ? h(ContextTable) : null) }).provide(VIEW, {
    st,
    ctx: () => context,
    harness: () => "codex",
    reveal: () => {},
  });
  document.body.append(root);
  app.mount(root);
  try {
    st.flash = "item:skill:skill:s6";
    st.revealPending = true;
    open.value = true;
    await nextTick();
    expect(root.querySelector("tr.flash")?.textContent).toContain("s6");
    window.dispatchEvent(new Event("pointerdown"));
    await nextTick();
    expect(root.querySelector("tr.flash")).toBeNull();
    open.value = false;
    await nextTick();
    open.value = true;
    await nextTick();
    expect(root.querySelector("tr.flash")).toBeNull();
    expect([...root.querySelectorAll("tr.it")].map((row) => row.textContent).join()).toContain(
      "s6",
    );
  } finally {
    app.unmount();
    root.remove();
  }
});

function mount(component: Component, props: Record<string, unknown> = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  createApp({ render: () => h(component, props) }).mount(root);
  return root;
}

/** The `index`th fold row button in `root`, in document order. */
const foldButton = (root: HTMLElement, index = 0) =>
  root.querySelectorAll<HTMLButtonElement>(".more-b")[index];

/** Presses "Show N more", then checks the same button stays, reads "Show less", and folds the list back. */
async function toggles(more: HTMLButtonElement | undefined, rows: () => number, shown: number) {
  expect(more?.textContent!.trim()).toMatch(/^Show \d+ more/);
  const folded = rows();
  more!.click();
  await nextTick();
  expect(rows()).toBe(shown);
  expect(more!.isConnected).toBe(true);
  expect(more!.textContent!.trim()).toBe("Show less");
  more!.click();
  await nextTick();
  expect(rows()).toBe(folded);
  expect(more!.textContent!.trim()).toMatch(/^Show \d+ more/);
}

it("adds forty skills at a time and shows the right tooltip on a nested cell", async () => {
  const root = mount(SkillCoverage, {
    usage: { sessions: [session("o/a")], tokens: [], skills: names(55).map((s) => call("o/a", s)) },
    sheets: [],
    harness: null,
    readings: [],
    partial: false,
    span: "today",
  });
  const button = foldButton(root)!;
  const cells = () => root.querySelectorAll(".cv-x");
  expect(cells()).toHaveLength(12);
  expect(button.textContent!.trim()).toBe("Show 40 more of 43");
  button.click();
  await nextTick();
  expect(cells()).toHaveLength(52);
  cells()[51]!
    .querySelector("i")!
    .dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  expect(tip.html).toContain("o/a");
  expect(tip.html).toContain("1 call");
  root.querySelector(".cv-nm")!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  expect(tip.on).toBe(false);
  button.click();
  await nextTick();
  expect(cells()).toHaveLength(55);
  expect(button.textContent!.trim()).toBe("Show less");
  button.click();
  await nextTick();
  expect(cells()).toHaveLength(12);
  root.remove();
});

it("pages fix groups independently and copies the full prompt before expanding", async () => {
  const source = fixesOn(exampleReport, "claude-code").filter((f) => f.fixes.length);
  const findings = ["cut", "fix"].flatMap((level) => {
    const finding = source.find((f) => f.level === level)!;
    return Array.from({ length: 123 }, (_, i) => ({
      ...finding,
      id: `${level}-${i}`,
      item: `skill:s${i}`,
    }));
  });
  const report = { ...exampleReport, findings };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", name: "report", component: Fixes }],
  });
  await router.push("/?h=claude-code");
  const root = document.createElement("div");
  const app = createApp(Fixes)
    .use(router)
    .use(createLoadsheet({ report, shareBase: () => "https://loadsheet.dev/" }));
  app.mount(root);
  try {
    const counts = () =>
      [...root.querySelectorAll(".fxg")].map((g) => g.querySelectorAll("li").length);
    expect(counts()).toEqual([40, 40]);
    root.querySelector<HTMLButtonElement>(".ph button")!.click();
    await vi.waitFor(() => expect(copied.key).toBe("agent-prompt"));
    expect(await navigator.clipboard.readText()).toBe(
      agentPrompt(fixesOn(report, "claude-code"), report),
    );
    const button = foldButton(root)!;
    expect(button.textContent!.trim()).toBe("Show 80 more of 83");
    button.click();
    await nextTick();
    expect(counts()).toEqual([120, 40]);
    button.click();
    await nextTick();
    expect(counts()).toEqual([123, 40]);
    await router.replace("/?h=codex");
    await router.replace("/?h=claude-code");
    await nextTick();
    expect(counts()).toEqual([40, 40]);
  } finally {
    app.unmount();
  }
});

describe("a list opened past its top five keeps its fold row as Show less", () => {
  it("in the move list", async () => {
    // Seven global Codex skills, each called only in o/a while Codex also runs in o/b: seven moves.
    const items = names(7);
    const usage: Usage = {
      sessions: ["o/a", "o/b"].map(session),
      tokens: [],
      skills: items.map((item) => call("o/a", item)),
    };
    const sheets = [
      { harness: "codex", sessions: 10, lines: items.map((i) => line(i, 1)) } as unknown as Sheet,
    ];
    const readings = [
      { machine: "m", harness: "codex", signals: { modelUse: "exact" } } as unknown as Coverage,
    ];
    const root = mount(SkillCoverage, {
      usage,
      sheets,
      harness: null,
      readings,
      partial: false,
      span: "in the last 30 days",
    });
    await toggles(
      foldButton(root),
      () => root.querySelectorAll(".cvt tbody tr:not(.more-row)").length,
      7,
    );
  });

  it("in the sunburst's skills and never-called lists", async () => {
    const called = names(7);
    const dead = Array.from({ length: 7 }, (_, i) => `skill:d${i}`);
    const usage: Usage = {
      sessions: [session("o/a")],
      tokens: [],
      skills: called.map((item) => call("o/a", item)),
    };
    const sheets = [
      {
        harness: "codex",
        sessions: 10,
        lines: [...called.map((i) => line(i, 1)), ...dead.map((i) => line(i, 0))],
      } as unknown as Sheet,
    ];
    const root = mount(SkillSunburst, { usage, sheets });
    const skills = () =>
      root.querySelectorAll(".sbt tbody tr:not(.more-row):not(.sb-dh):not(.sb-dead)").length;
    await toggles(foldButton(root, 0), skills, 7);
    await toggles(foldButton(root, 1), () => root.querySelectorAll("tr.sb-dead").length, 7);
  });

  it("in the usage page's projects, threads and pull request tables", async () => {
    const orgs = Array.from({ length: 8 }, (_, i) => `org${i}/repo`);
    const base = exampleReport.usage!;
    const report: ReportData = {
      ...exampleReport,
      usage: {
        ...base,
        pulls: Array.from({ length: 62 }, (_, i) => ({
          ...base.pulls![0]!,
          model: `model-${i}`,
          pulls: i + 20,
        })),
        sessions: orgs.map((project) => ({
          ...base.sessions.find((c) => c.thread === "main")!,
          project,
        })),
        tokens: orgs.map((project, i) => ({ ...base.tokens[0]!, project, input: 1000 * (8 - i) })),
        threads: Array.from({ length: 7 }, (_, i) => ({
          day: "2026-11-22",
          harness: "claude-code",
          via: "cli",
          project: "acme/web",
          id: `t${i}`,
          requests: 3,
          tokens: 1000 * (7 - i),
        })),
      },
    };
    const page = async (url: string) => {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: "/", name: "home", component: { render: () => null } },
          { path: "/wrapped", name: "wrapped", component: { render: () => null } },
          {
            path: "/report",
            component: ReportShell,
            children: [
              { path: "", name: "report", component: { render: () => null } },
              { path: "fixes", name: "fixes", component: { render: () => null } },
              { path: "usage", name: "usage", component: UsageView },
              { path: "skills", name: "my-skills", component: MySkills },
            ],
          },
        ],
      });
      const root = document.createElement("div");
      document.body.append(root);
      const loadsheet = createLoadsheet({ report, shareBase: () => "https://loadsheet.dev/" });
      const app = createApp({ render: () => h(RouterView) })
        .use(loadsheet)
        .use(router);
      await router.push(url);
      await router.isReady();
      app.mount(root);
      await nextTick();
      return root;
    };

    const projects = await page("/report/usage");
    // Each org's row names it in `.nm`; the All harnesses row is one more.
    await toggles(foldButton(projects), () => projects.querySelectorAll(".nm").length - 1, 8);

    const pulls = await page("/report/usage?tab=pulls");
    const models = () => pulls.querySelectorAll(".pt tr:not(.all) .nm").length;
    const total = pulls.querySelector(".pt .all")!.textContent;
    expect(total).toContain("All models");
    expect(models()).toBe(20);
    const more = foldButton(pulls)!;
    expect(more.textContent).toContain("Show 40 more");
    more.click();
    await nextTick();
    expect(models()).toBe(60);
    expect(more.textContent).toContain("Show 2 more");
    more.click();
    await nextTick();
    expect(models()).toBe(62);
    expect(more.textContent).toContain("Show less");
    more.click();
    await nextTick();
    expect(models()).toBe(20);
    expect(pulls.querySelector(".pt .all")!.textContent).toBe(total);

    const threads = await page("/report/usage?tab=threads");
    await toggles(
      foldButton(threads),
      () => threads.querySelectorAll("tbody tr:not(.more-row)").length,
      7,
    );
  });
});

it("removes the skill grid before the tabs controller makes its panel inert", async () => {
  const report = {
    ...exampleReport,
    usage: { ...exampleReport.usage!, skills: [call("o/a", "skill:review")] },
  };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/report/usage", name: "usage", component: UsageView }],
  });
  await router.push("/report/usage?tab=skills");
  const root = document.body.appendChild(document.createElement("div"));
  const app = createApp(UsageView)
    .use(router)
    .use(createLoadsheet({ report, shareBase: () => "https://loadsheet.dev/" }));
  app.mount(root);
  try {
    await nextTick();
    const grid = root.querySelector(".cv-g")!;
    const panel = grid.closest<HTMLElement>('[role="tabpanel"]')!;
    const set = panel.setAttribute.bind(panel);
    const gridAtExit: boolean[] = [];
    panel.setAttribute = (name, value) => {
      if (name === "inert") gridAtExit.push(panel.contains(grid));
      set(name, value);
    };
    await router.replace("/report/usage");
    await nextTick();
    expect(gridAtExit).toEqual([false]);
    expect(root.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Projects");
  } finally {
    app.unmount();
    root.remove();
  }
});
