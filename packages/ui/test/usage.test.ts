import { usageTotals } from "@loadsheet/core";
import {
  shareableReport,
  type Report as ReportData,
  type Usage,
  type UsagePullCell,
} from "@loadsheet/schema";
import { createSSRApp, h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it } from "vite-plus/test";
import { heatOf, niceAxis } from "../src/lib/table";
import { usageDaily, usageRows } from "../src/lib/usage";
import {
  Fixes,
  MySkills,
  Report,
  ReportShell,
  Usage as UsageView,
  createLoadsheet,
  exampleReport,
} from "../src/index";

// The usage page as Nuxt renders it on its server, under the report's routes.
async function render(url: string, report: ReportData = exampleReport, shared = false) {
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
          { path: "fixes", name: "fixes", component: Fixes },
          { path: "usage", name: "usage", component: UsageView },
          { path: "skills", name: "my-skills", component: MySkills },
        ],
      },
    ],
  });
  const loadsheet = createLoadsheet({ report, shareBase: () => "https://loadsheet.dev/" });
  loadsheet.shared.value = shared;
  const app = createSSRApp({ render: () => h(RouterView) })
    .use(loadsheet)
    .use(router);
  await router.push(url);
  await router.isReady();
  return renderToString(app);
}

const names = (html: string) =>
  [...html.matchAll(/<span class="nm">([^<]*)<\/span>/g)].map((match) => match[1]);
/** The text of each cell in the table row whose name is `name`. */
const cells = (html: string, name: string) => {
  const row = html
    .replace(/<!--.*?-->/g, "")
    .split("<tr")
    .find((each) => each.includes(`<span class="nm">${name}</span>`));
  return [...(row ?? "").matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((match) =>
    match[1]!.replace(/<[^>]+>/g, "").trim(),
  );
};
/** One day's pull requests for one model, every counter 0 but `counts`. */
const pullCell = (
  model: string,
  counts: Partial<UsagePullCell>,
  day = "2026-11-20",
): UsagePullCell => ({
  day,
  harness: "claude-code",
  via: "t3-code",
  project: "acme/app",
  model,
  pulls: 0,
  merged: 0,
  closed: 0,
  open: 0,
  stale: 0,
  mergeSeconds: 0,
  mergedIn1h: 0,
  mergedIn1d: 0,
  checked: 0,
  checkedMerged: 0,
  commits: 0,
  commitsAfterOpen: 0,
  oneShot: 0,
  ...counts,
});
/** The example report with its pull requests replaced, and its sessions and tokens when given. */
const withPulls = (pulls: UsagePullCell[], usage: Partial<Usage> = {}): ReportData => ({
  ...exampleReport,
  usage: { ...exampleReport.usage!, ...usage, pulls },
});
/** The heat cells of the pull request row named `name`, as their class lists. */
const heats = (html: string, name: string) =>
  [
    ...(html
      .split("<tr")
      .find((each) => each.includes(`<span class="nm">${name}</span>`))
      ?.matchAll(/class="(r num heat[^"]*)"/g) ?? []),
  ].map((match) => match[1]);

const labels = (rows: ReturnType<typeof usageRows>) =>
  rows.map((row) => (row.t === "more" ? `+${row.n}` : row.label));

describe("the usage page", () => {
  it("sums every harness, then lists one row per org, as loadsheet usage counts them", async () => {
    const html = await render("/report/usage");
    expect(html).toContain("22 sessions, 69.1M tokens");
    expect(html).toContain("By org and project, 2026-11-20 to 2026-11-22, on 2 of 3 machines.");
    expect(names(html)).toEqual(["acme", "no repository", "All harnesses"]);
    // acme: 14 + 5 sessions, 3 + 1 compacted, 68.6M of 69.1M tokens; no share column.
    expect(cells(html, "acme").slice(0, 4)).toEqual(["acme", "19", "21%", "68.6M"]);
    expect(html).not.toContain(">Share<");
    // Rows that open say whether they are; "no repository" holds no projects to open onto.
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
  });

  it("leaves the harness switch out of its header, since it counts every harness", async () => {
    expect(await render("/report")).toMatch(/aria-label="Harness"/);
    expect(await render("/report/usage")).not.toMatch(/aria-label="Harness"/);
  });

  it("sorts by any count, and leaves the compaction rate untinted", async () => {
    const html = await render("/report/usage");
    const sorted = html
      .replace(/<!--.*?-->/g, "")
      .match(/<th[^>]*aria-sort="descending"[^>]*>.*?<\/th>/);
    expect(sorted?.[0]).toMatch(/class="on sh"/);
    expect(sorted?.[0]).toContain("Tokens");
    // Compactions aren't observed for every session, so the compaction rate is a plain number.
    expect(html).not.toContain("heat");
    expect(html).not.toMatch(/<tr[^>]*class="[^"]*\blow\b/);
  });

  it("asks one question per tab and keeps the tab in the address", async () => {
    // With no threads kept apart and no pull requests, the page has one tab and no tab list.
    const { pulls: _, ...usage } = exampleReport.usage!;
    expect(await render("/report/usage", { ...exampleReport, usage })).not.toContain(
      'aria-label="Usage"',
    );
    const thread = (id: string, tokens: number) => ({
      day: "2026-11-22",
      harness: "claude-code",
      via: "cli",
      project: "acme/web",
      id,
      requests: 3,
      tokens,
    });
    const withThreads: ReportData = {
      ...exampleReport,
      usage: {
        ...usage,
        threads: [thread("a", 2_000_000), thread("b", 500_000)],
        titles: [{ harness: "claude-code", id: "a", title: "Fix the login form" }],
      },
    };
    const projects = await render("/report/usage", withThreads);
    expect(projects).toContain('aria-label="Usage"');
    expect(projects).toContain("22 sessions, 69.1M tokens");
    const threads = await render("/report/usage?tab=threads", withThreads);
    expect(threads).toContain("2 threads, 2.5M tokens");
    expect(threads).toContain("By thread,");
    expect(threads).toContain("Fix the login form");
  });

  it("puts the skill calls in a tab of their own, the sunburst over the shared cells", async () => {
    const skill = (project: string, item: string, calls: number) => ({
      day: "2026-11-22",
      harness: "claude-code",
      via: "cli",
      project,
      thread: "main" as const,
      item,
      calls,
    });
    const withSkills: ReportData = {
      ...exampleReport,
      usage: {
        ...exampleReport.usage!,
        skills: [skill("acme/web", "skill:review", 30), skill("acme/app", "skill:deploy", 12)],
      },
    };
    expect(await render("/report/usage")).not.toContain("Skill calls");
    const projects = await render("/report/usage", withSkills);
    expect(projects).toContain(">Skill calls<");
    expect(projects).not.toContain('class="sb"');
    const html = (await render("/report/usage?tab=skills", withSkills)).replace(/<!--.*?-->/g, "");
    expect(html).toContain("42 skill calls");
    expect(html).toContain("By harness, project and skill,");
    expect(html).toContain('class="sb-chart"');
    const grid = html.split('class="ctable cv-g"')[1]!.split("</table>")[0]!;
    expect([...grid.matchAll(/<td[^>]*aria-label="([^"]+)"/g)].map((m) => m[1])).toEqual([
      "acme/web: 30 calls",
      "acme/app: 0 calls",
      "acme/web: 0 calls",
      "acme/app: 12 calls",
    ]);
    expect(grid.match(/<i class="l(?:32|50|72|100)"/g)).toHaveLength(2);
    expect(grid).toContain("width:40%");
    expect(html).toMatch(/aria-sort="descending"><button[^>]*class="on sh"[^>]*>Calls/);
    expect(html).toContain('class="tcell"');
    // A skill unused in two harnesses reads as two rows: each names its harness, not just a dot.
    expect(html).toMatch(/class="sb-dh-n">(Claude Code|Codex)</);
  });

  it("shows what each model's pull requests became, and places the models with enough of them", async () => {
    const html = (await render("/report/usage?tab=pulls")).replace(/<!--.*?-->/g, "");
    // 100 opened, 79 merged.
    expect(html).toContain("100 pull requests, 79% merged");
    expect(html).toContain("What do the columns count?");
    // Opus (38 checked and merged) and Codex (31) have 30 one-shot samples each; Sonnet (10) stays off the chart.
    const scatter = html.match(/<figure class="psc"[^>]*aria-label="([^"]*)"/)?.[1] ?? "";
    expect(scatter).toContain("claude-opus-4-5");
    expect(scatter).toContain("gpt-5.1-codex");
    expect(scatter).not.toContain("claude-sonnet-4-5");
    // Sonnet keeps its counts and only its rates go untinted; against all models' 70%, Opus merges 82% in a day.
    expect(cells(html, "claude-sonnet-4-5")[0]).toBe("claude-sonnet-4-5");
    expect(heats(html, "claude-sonnet-4-5")).toEqual(Array(4).fill("r num heat low"));
    expect(html).toMatch(/class="r num heat up"[^>]*>\s*82%<span class="dl">\+12 pt/);
    // Codex has 31 merged, enough for every rate, and trails the average on all four.
    expect(heats(html, "gpt-5.1-codex")).toEqual(Array(4).fill("r num heat dn"));
    expect(html).toMatch(/<tr class="all"><td><span class="nm">All models/);
  });

  it("reads each pull request rate from its own count, and places a model only when both of its rates have enough", async () => {
    const enough = { pulls: 40, merged: 32, mergedIn1d: 20, checked: 40, checkedMerged: 32 };
    const html = await render(
      "/report/usage?tab=pulls",
      withPulls([
        // 50 opened, all asked about, one merged: its one-shot of 100% rests on one pull request.
        pullCell("solo", {
          pulls: 50,
          merged: 1,
          open: 49,
          checked: 50,
          checkedMerged: 1,
          oneShot: 1,
        }),
        pullCell("steady", { ...enough, commitsAfterOpen: 20, oneShot: 16 }),
        pullCell("busy", { ...enough, commitsAfterOpen: 60, oneShot: 8 }),
      ]),
    );
    // In a day, to merge and one-shot are muted; follow-ups, from 50 asked about, keep their tint.
    expect(heats(html, "solo")).toEqual([
      "r num heat low",
      "r num heat low",
      "r num heat up",
      "r num heat low",
    ]);
    expect(cells(html, "solo")[1]).toBe("50");
    const scatter = html.match(/<figure class="psc"[^>]*aria-label="([^"]*)"/)?.[1] ?? "";
    expect(scatter).toContain("steady, 50% one-shot, 0.5 follow-ups");
    expect(scatter).toContain("busy, 25% one-shot, 1.5 follow-ups");
    expect(scatter).not.toContain("solo");
  });

  it("dates the pull requests by the days they were opened, not the days the sessions ran", async () => {
    const html = await render(
      "/report/usage?tab=pulls",
      withPulls([
        pullCell("m", { pulls: 2, merged: 1 }, "2026-10-01"),
        pullCell("m", { pulls: 1 }, "2026-10-03"),
      ]),
    );
    expect(html).toContain("By the model of the agent that opened them, 2026-10-01 to 2026-10-03,");
    const projects = await render("/report/usage");
    expect(projects).toContain("By org and project, 2026-11-20 to 2026-11-22,");
  });

  it("shows only the pull requests when the report holds no session or token from the days they were opened", async () => {
    const html = (
      await render(
        "/report/usage",
        withPulls([pullCell("m", { pulls: 3, merged: 2 }, "2026-11-25")], {
          sessions: [],
          tokens: [],
          threads: [],
        }),
      )
    ).replace(/<!--.*?-->/g, "");
    expect(html).toContain("3 pull requests, 67% merged");
    expect(html).toContain("By the model of the agent that opened them, on 2026-11-25,");
    expect(html).toContain('class="ctable pt"');
    expect(html).not.toContain('class="ctable ut"');
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain("undefined");
    expect(html).not.toContain("Nothing to count yet");
  });

  it("tells a shared report that usage stays on the user's machines", async () => {
    const html = await render("/report/usage", shareableReport(exampleReport), true);
    expect(html).toContain("Usage stays on your machines");
    expect(html).toContain("npx loadsheet usage");
    expect(html).not.toContain("acme");
  });

  it("says so when no session counted anything", async () => {
    const html = await render("/report/usage", {
      ...exampleReport,
      usage: { sessions: [], tokens: [] },
    });
    expect(html).toContain("Nothing to count yet");
  });

  it("is linked from the header only when the report has usage", async () => {
    const own = await render("/report");
    expect(own).toMatch(/<nav class="pages" aria-label="Report pages">/);
    expect(own).toContain('href="/report/usage"');
    expect(own).toContain("See your </span>Wrapped");
    const shared = await render("/report", shareableReport(exampleReport), true);
    expect(shared).toContain('href="/report/fixes"');
    expect(shared).not.toContain('href="/report/usage"');
    expect(shared).not.toContain("Wrapped");
  });
});

describe("the usage table's rows", () => {
  const totals = usageTotals(exampleReport.usage);

  it("open an org onto its projects and close it again", () => {
    const open = new Set<string>();
    expect(labels(usageRows(totals, open, new Set()))).toEqual([
      "acme",
      "no repository",
      "All harnesses",
    ]);
    open.add("org:acme");
    const rows = usageRows(totals, open, new Set());
    expect(labels(rows)).toEqual([
      "acme",
      "acme/web",
      "acme/api",
      "no repository",
      "All harnesses",
    ]);
    expect(rows.find((row) => row.key === "org:acme")).toMatchObject({ open: true });
    open.delete("org:acme");
    expect(labels(usageRows(totals, open, new Set()))).toHaveLength(3);
  });

  it("open the total onto each harness", () => {
    expect(labels(usageRows(totals, new Set(["all"]), new Set()))).toEqual([
      "acme",
      "no repository",
      "All harnesses",
      "Claude Code",
      "Codex",
    ]);
  });

  it("name the one harness instead of a total that opens onto it", () => {
    const one = usageTotals({
      ...exampleReport.usage!,
      sessions: exampleReport.usage!.sessions.filter((cell) => cell.harness === "claude-code"),
      tokens: exampleReport.usage!.tokens.filter((cell) => cell.harness === "claude-code"),
    });
    expect(usageRows(one, new Set(["all"]), new Set()).at(-1)).toMatchObject({
      label: "Claude Code",
      canOpen: false,
      open: false,
    });
  });

  it("keep interleaved projects in their own org and leave local folders collapsed", () => {
    const data = usageTotals({
      sessions: [],
      tokens: ["a/web", "b/web", "a/api", "~/local", "b/api"].map((project, i) => ({
        ...exampleReport.usage!.tokens[0]!,
        project,
        input: 5 - i,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      })),
    });
    const rows = usageRows(data, new Set(["org:a", "org:b", "org:no repository"]), new Set());
    expect(labels(rows).slice(0, -1)).toEqual([
      "a",
      "a/web",
      "a/api",
      "b",
      "b/web",
      "b/api",
      "no repository",
    ]);
    expect(rows.at(-2)).toMatchObject({ canOpen: false, open: false });
  });

  it("fold an org's projects past the top five behind one row", () => {
    const usage: Usage = {
      sessions: [],
      tokens: Array.from({ length: 8 }, (_, index) => ({
        ...exampleReport.usage!.tokens[0]!,
        project: `acme/p${index}`,
        input: 1000 * (8 - index),
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      })),
    };
    const many = usageTotals(usage);
    const open = new Set(["org:acme"]);
    const folded = usageRows(many, open, new Set());
    expect(labels(folded).slice(0, -1)).toEqual([
      "acme",
      "acme/p0",
      "acme/p1",
      "acme/p2",
      "acme/p3",
      "acme/p4",
      "+3",
    ]);
    expect(folded.at(-2)).toMatchObject({ t: "more", tokens: 6000, open: false });
    // Shown whole, the list keeps its fold row below it, now to fold it again.
    const whole = usageRows(many, open, new Set(["org:acme"]));
    expect(whole).toHaveLength(11);
    expect(whole.at(-2)).toMatchObject({ t: "more", n: 3, open: true });
  });

  it("sort each list by the column picked, and fold orgs past the top five", () => {
    const usage: Usage = {
      sessions: Array.from({ length: 8 }, (_, index) => ({
        ...exampleReport.usage!.sessions.find((cell) => cell.thread === "main")!,
        project: `org${index}/repo`,
        sessions: index + 1,
      })),
      tokens: Array.from({ length: 8 }, (_, index) => ({
        ...exampleReport.usage!.tokens[0]!,
        project: `org${index}/repo`,
        input: 1000 * (8 - index),
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      })),
    };
    const many = usageTotals(usage);
    const rows = usageRows(many, new Set(), new Set());
    expect(labels(rows)).toEqual([
      "org0",
      "org1",
      "org2",
      "org3",
      "org4",
      "+3",
      expect.any(String),
    ]);
    const bySessions = usageRows(
      many,
      new Set(),
      new Set(["orgs"]),
      (a, b) => b.sessions - a.sessions,
    );
    expect(labels(bySessions).slice(0, 3)).toEqual(["org7", "org6", "org5"]);
  });
});

describe("the usage table's cells", () => {
  it("sum each row's tokens per day over the last 30 days", () => {
    const daily = usageDaily(exampleReport.usage);
    const all = daily.get("all")!;
    expect(all).toHaveLength(30);
    expect(all.reduce((a, b) => a + b, 0)).toBe(usageTotals(exampleReport.usage).all.tokens);
    expect(daily.get("org:acme")!.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    expect(daily.get("org:acme:acme/web")).toBeDefined();
  });

  it("step a chart axis by 1, 2 or 5 × 10ⁿ, so its labels stay few however far it runs", () => {
    expect(niceAxis(1.035)).toEqual({ end: 1.5, ticks: [0, 0.5, 1, 1.5] });
    expect(niceAxis(0.5)).toEqual({ end: 0.5, ticks: [0, 0.1, 0.2, 0.3, 0.4, 0.5] });
    // An average of 39 follow-ups, with room: six labels, not 46.
    expect(niceAxis(39 * 1.15)).toEqual({ end: 50, ticks: [0, 10, 20, 30, 40, 50] });
    for (const max of [0.7, 3.4, 12, 87, 260, 4100]) {
      const { end, ticks } = niceAxis(max);
      expect(end).toBeGreaterThanOrEqual(max);
      expect(ticks.length).toBeGreaterThanOrEqual(3);
      expect(ticks.length).toBeLessThanOrEqual(6);
    }
  });

  it("tint a rate by its distance from the All row, in the direction that is better", () => {
    expect(heatOf(41, 18, 23, "lower", 0, "pt")).toEqual({ level: 1, tone: "dn", delta: "+23 pt" });
    expect(heatOf(50, 25, 50, "higher", 0, "pt")).toMatchObject({ level: 0.5, tone: "up" });
    expect(heatOf(1.8, 4.4, 2.6, "lower", 1)).toMatchObject({ tone: "up", delta: "−2.6" });
    expect(heatOf(18.2, 18, 5, "lower")).toEqual({ level: 0, delta: "" });
  });
});
