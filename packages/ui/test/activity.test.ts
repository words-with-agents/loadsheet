import { shareableReport, type Report as ReportData } from "@loadsheet/schema";
import { createSSRApp, h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it } from "vite-plus/test";
import { activityOf, concurrency, groupsOf, packLanes } from "../src/lib/activity";
import { shareLink, sharePath } from "../src/lib/report";
import { Activity, Report, ReportShell, createLoadsheet, exampleReport } from "../src/index";

const NOW = Date.parse("2026-11-22T12:00:00Z");
const s = (iso: string) => Date.parse(iso) / 1000;

const withActivity: ReportData = {
  ...exampleReport,
  generatedAt: new Date(NOW).toISOString(),
  usage: {
    ...exampleReport.usage!,
    activity: [
      {
        harness: "claude-code",
        id: "a",
        via: "cli",
        project: "acme/app",
        model: "claude-opus-5-5",
        runs: [s("2026-11-22T09:00:00Z"), s("2026-11-22T09:30:00Z"), 40],
      },
      {
        harness: "claude-code",
        id: "a",
        via: "cli",
        project: "acme/app",
        model: "claude-sonnet-5-5",
        runs: [s("2026-11-22T11:58:00Z"), s("2026-11-22T11:58:00Z"), 1],
      },
      {
        harness: "claude-code",
        id: "a",
        via: "cli",
        agent: "x",
        project: "acme/app",
        model: "claude-haiku-5-5",
        runs: [s("2026-11-22T09:10:00Z"), s("2026-11-22T09:20:00Z"), 5],
      },
      {
        harness: "codex",
        id: "b",
        via: "codex_cli_rs",
        project: "~/notes",
        model: "gpt-6",
        runs: [s("2026-11-21T20:00:00Z"), s("2026-11-21T20:45:00Z"), 9],
      },
    ],
    agents: [{ harness: "claude-code", id: "a", agent: "x", type: "Explore" }],
    titles: [{ harness: "claude-code", id: "a", title: "Fix the build" }],
  },
};

describe("activityOf", () => {
  it("makes one chat per thread, its models joined, and its subagents as lanes", () => {
    const act = activityOf(withActivity);
    expect(act.now).toBe(NOW);
    expect(act.chats.map((c) => [c.title, c.project, c.live, c.subs.length])).toEqual([
      ["Fix the build", "acme/app", true, 1],
      ["untitled, no repository", "no repository", false, 0],
    ]);
    const [a] = act.chats;
    expect(a!.model).toBe("claude-opus-5-5");
    expect(a!.requests).toBe(46);
    expect(a!.bursts).toHaveLength(2);
    // A single request is drawn 30 seconds long.
    expect(a!.bursts[1]!.b - a!.bursts[1]!.a).toBe(30_000);
    expect(a!.subs[0]).toMatchObject({ type: "Explore", model: "claude-haiku-5-5", live: false });
    expect([act.liveChats, act.liveSubs, act.subs]).toEqual([1, 0, 1]);
  });

  it("counts a chat as running from its last request, not the drawn 30 seconds", () => {
    const at = s("2026-11-22T11:55:00Z") - 10;
    const usage = {
      sessions: [],
      tokens: [],
      activity: [
        { harness: "codex", id: "c", via: "cli", project: "p", model: "m", runs: [at, at, 1] },
      ],
    };
    const act = activityOf({ ...withActivity, usage });
    expect(act.chats.map((c) => c.live)).toEqual([false]);
    expect(act.liveChats).toBe(0);
  });

  it("counts what worked at once, by minute, and groups running projects first", () => {
    const act = activityOf(withActivity);
    const conc = concurrency(act.chats, act.since, act.now);
    expect([conc.peak, conc.peakChats, conc.peakSubs]).toEqual([2, 1, 1]);
    expect(groupsOf(act.chats).map((g) => [g.project, g.live])).toEqual([
      ["acme/app", 1],
      ["no repository", 0],
    ]);
  });

  it("packs overlapping subagents into at most 3 lanes", () => {
    const at = (start: number, end: number) => ({ start, end });
    expect(packLanes([at(0, 10), at(5, 20), at(6, 8), at(7, 9), at(12, 30)])).toEqual([
      0, 1, 2, 2, 0,
    ]);
  });

  it("is empty for a shared report", () => {
    expect(activityOf(shareableReport(withActivity)).chats).toEqual([]);
  });
});

async function render(url: string, report: ReportData) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: { render: () => null } },
      { path: "/wrapped", name: "wrapped", component: { render: () => null } },
      {
        path: "/report",
        component: ReportShell,
        children: [
          { path: "", name: "report", component: Report },
          { path: "fixes", name: "fixes", component: { render: () => null } },
          { path: "usage", name: "usage", component: { render: () => null } },
          { path: "activity", name: "activity", component: Activity },
          { path: "skills", name: "my-skills", component: { render: () => null } },
        ],
      },
    ],
  });
  const app = createSSRApp({ render: () => h(RouterView) })
    .use(createLoadsheet({ report, shareBase: () => "https://loadsheet.dev/" }))
    .use(router);
  await router.push(url);
  await router.isReady();
  return renderToString(app);
}

describe("the Activity page", () => {
  it("is a header page when the report holds activity", async () => {
    const html = await render("/report", withActivity);
    expect(html).toContain('href="/report/activity"');
    expect(await render("/report", exampleReport)).not.toContain("/report/activity");
  });

  it("lists each project's chats and says how many are running", async () => {
    const html = await render("/report/activity", withActivity);
    const nav = html.match(/<nav class="pages"[^]*?<\/nav>/)?.[0] ?? "";
    expect(nav).toMatch(/aria-current="page" href="\/report\/activity"/);
    expect(nav).not.toMatch(/aria-current="page" href="\/report"/);
    expect(nav).toMatch(
      /href="\/report\/usage".*href="\/report\/activity".*href="\/report\/skills"/,
    );
    expect(html).toContain("agent running now");
    expect(html).toContain("2 chats and 1 subagent in the last 3 days");
    expect(html).toContain("Fix the build");
    expect(html).toContain("untitled, no repository");
  });
});

describe("a link shared from a usage page", () => {
  it("opens Setup, with the share code and harness kept", async () => {
    for (const name of ["activity", "usage"]) {
      const path = sharePath({ name, path: `/report/${name}` }, "/report");
      const link = await shareLink(withActivity, "https://loadsheet.dev/", path, "codex");
      expect(link).toMatch(/^https:\/\/loadsheet\.dev\/#\/report\?h=codex&r=\S+$/);
    }
    expect(sharePath({ name: "my-skills", path: "/report/skills" }, "/report")).toBe(
      "/report/skills",
    );
  });
});
