import { shareableReport, type Report as ReportData } from "@loadsheet/schema";
import { createSSRApp, h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it } from "vite-plus/test";
import {
  activityOf,
  concurrency,
  dayName,
  groupsOf,
  MIN,
  packLanes,
  rowAtY,
  rowsOf,
} from "../src/lib/activity";
import { drawAxis, drawRows, type Frame, type Palette } from "../src/lib/timeline";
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

  it("uses request totals and breaks model and project ties in first-seen order", () => {
    const cell = withActivity.usage!.activity![0]!;
    const at = cell.runs[0]!;
    const activity = [
      { ...cell, runs: [at, at, 1] },
      { ...cell, model: "other", project: "acme/api", runs: [at, at, 3] },
      { ...cell, via: "web", runs: [at, at, 2] },
    ];
    const usage = { ...withActivity.usage!, activity };
    const chat = () => activityOf({ ...withActivity, usage }).chats[0]!;
    expect(chat()).toMatchObject({ model: cell.model, project: cell.project });
    activity.push({ ...cell, model: "other", project: "acme/api", runs: [at, at, 1] });
    expect(chat()).toMatchObject({ model: "other", project: "acme/api" });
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

  it("reuses activity for a report and joins unsorted and nearby runs even for one cell", () => {
    const cell = withActivity.usage!.activity![0]!;
    const activity = [{ ...cell, runs: [901, 910, 4, 400, 600, 2, 0, 100, 1] }];
    const report = { ...withActivity, usage: { ...withActivity.usage!, activity } };
    const act = activityOf(report);
    expect(activityOf(report)).toBe(act);
    expect(activityOf({ ...report })).not.toBe(act);
    expect(act.chats[0]!.bursts).toEqual([
      { a: 0, b: 600_000, requests: 3 },
      { a: 901_000, b: 931_000, requests: 4 },
    ]);
  });

  it("keeps live and idle chats newest first and only merges a project when drawn", () => {
    const chat = activityOf(withActivity).chats[0]!;
    let reads = 0;
    const chats = [false, true, true, false].map((live, i) => ({
      ...chat,
      live,
      end: NOW - i,
      get bursts() {
        reads++;
        return chat.bursts;
      },
    }));
    const groups = groupsOf(chats);
    const group = groups[0]!;
    expect(group.end).toBe(NOW);
    expect(group.live).toBe(2);
    expect(group.chats.map((c) => c.end)).toEqual([NOW - 1, NOW - 2, NOW, NOW - 3]);
    const row = rowsOf(groups, new Set(), new Set()).list[0]!;
    expect(reads).toBe(0);
    if (row.kind !== "g") throw new Error("Missing project row");
    expect(row.bursts).toBe(group.bursts);
    expect(reads).toBe(4);
  });

  it("matches inclusive minute counts for overlapping, disjoint and long bursts per lane", () => {
    const chat = activityOf(withActivity).chats[0]!;
    const burst = (a: number, b: number) => ({ a: a * MIN, b: b * MIN, requests: 1 });
    const main = [burst(-8, -1), burst(-0.2, 2), burst(1, 1.5), burst(2.5, 3), burst(6, 9)];
    const sub = [burst(1, 3), burst(3.9, 5), burst(7, 8), burst(4322, 4323)];
    const long = [burst(-10, 5000)];
    const chats = [
      { ...chat, bursts: main, subs: [{ ...chat.subs[0]!, bursts: sub }] },
      { ...chat, bursts: long, subs: [] },
    ];
    const counts = (...lanes: (typeof main)[]) =>
      Uint16Array.from(
        { length: 4321 },
        (_, i) =>
          lanes.filter((lane) => lane.some(({ a, b }) => a < (i + 1) * MIN && b >= i * MIN)).length,
      );
    expect(concurrency(chats, 0, 4320 * MIN)).toEqual({
      main: counts(main, long),
      sub: counts(sub),
      peak: 3,
      peakChats: 2,
      peakSubs: 1,
      peakAt: MIN,
    });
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

  it("handles 150k subagents on one thread without overflowing the call stack", () => {
    const baseSec = Math.floor(NOW / 1000) - 7200;
    const count = 150_000;
    const activity = Array.from({ length: count }, (_, i) => ({
      harness: "claude-code",
      id: "large-thread",
      via: "cli",
      agent: `sub-${i}`,
      project: "acme/app",
      model: "claude-sonnet-5-5",
      runs: [baseSec + (i % 3600), baseSec + (i % 3600) + 10, 1],
    }));
    const act = activityOf({
      ...withActivity,
      usage: { sessions: [], tokens: [], activity },
    });
    expect(act.chats).toHaveLength(1);
    expect(act.subs).toBe(count);
    expect(act.chats[0]!.start).toBe(baseSec * 1000);
    expect(act.chats[0]!.end).toBe((baseSec + 3599) * 1000 + 30_000);
  });

  it("merges overlapping project bursts and resolves rowAtY by binary search", () => {
    const multi: ReportData = {
      ...withActivity,
      usage: {
        ...withActivity.usage!,
        activity: [
          ...withActivity.usage!.activity!,
          {
            harness: "claude-code",
            id: "a2",
            via: "cli",
            project: "acme/app",
            model: "claude-opus-5-5",
            runs: [
              s("2026-11-22T09:15:00Z"),
              s("2026-11-22T09:45:00Z"),
              12,
              s("2026-11-22T10:30:00Z"),
              s("2026-11-22T10:40:00Z"),
              4,
            ],
          },
        ],
      },
    };
    const act = activityOf(multi);
    const groups = groupsOf(act.chats);
    const acme = groups.find((g) => g.project === "acme/app")!;
    expect(acme.live).toBe(1);
    expect(acme.subs).toBe(1);
    // 09:00-09:30 and 09:15-09:45 merge into 09:00-09:45; 10:30-10:40 and 11:58-11:58:30 stay separate.
    expect(acme.bursts).toEqual([
      { a: Date.parse("2026-11-22T09:00:00Z"), b: Date.parse("2026-11-22T09:45:00Z") },
      { a: Date.parse("2026-11-22T10:30:00Z"), b: Date.parse("2026-11-22T10:40:00Z") },
      { a: Date.parse("2026-11-22T11:58:00Z"), b: Date.parse("2026-11-22T11:58:30Z") },
    ]);

    const { list, height } = rowsOf(groups, new Set(), new Set(["claude-code\0a"]));
    expect(rowAtY([], 0)).toBeUndefined();
    expect(rowAtY(list, -1)).toBeUndefined();
    expect(rowAtY(list, Number.NaN)).toBeUndefined();
    expect(rowAtY(list, height)).toBeUndefined();
    for (let y = 0; y < height; y++) {
      expect(rowAtY(list, y)).toBe(list.find((q) => y >= q.y && y < q.y + q.h));
    }

    // drawRows uses the pre-merged group summary bursts (3 bars instead of 4 raw bursts) and skips scrolled rows.
    const rects: { fill: string; y: number; h: number }[] = [];
    const paths: number[] = [];
    let measures = 0;
    const noop = () => {};
    const ctx = {
      fillStyle: "",
      font: "",
      textBaseline: "",
      setTransform: noop,
      clearRect: noop,
      fillRect: (_x: number, y: number, _w: number, h: number) => {
        rects.push({ fill: typeof ctx.fillStyle === "string" ? ctx.fillStyle : "", y, h });
      },
      fillText: noop,
      beginPath: () => paths.push(0),
      roundRect: () => paths[paths.length - 1]!++,
      fill: noop,
      arc: noop,
      measureText: () => {
        measures++;
        return { width: 20 };
      },
    } as unknown as CanvasRenderingContext2D;
    const palette: Palette = {
      fg: "#000",
      fgSoft: "fgSoft",
      muted: "#666",
      dim: "#999",
      line: "#ddd",
      line2: "#ccc",
      sunk: "#eee",
      group: "#fff",
      acc: "#06f",
      accSoft: "#ccf",
      accHl: "#eef",
      onAcc: "#fff",
      other: "#888",
      sub: "#a0f",
      idle: "#ccc",
      mono: "monospace",
      sans: "sans-serif",
      harness: {},
    };
    const frame: Frame = {
      w: 800,
      h: 40,
      dpr: 1,
      t1: NOW,
      span: 24 * 3600_000,
      act,
      C: palette,
    };
    drawRows(ctx, frame, list, 0, undefined);
    const groupBars = rects.filter((r) => r.fill === "fgSoft" && r.h === 2);
    expect(groupBars).toHaveLength(3);
    // Both bursts share a path. The live dot has its own, with no room to measure a label.
    expect(paths).toEqual([2, 0]);
    expect(measures).toBe(0);
    rects.length = 0;
    drawRows(ctx, { ...frame, span: 60 * MIN }, list, 0, undefined);
    expect(rects.filter((r) => r.fill === "fgSoft" && r.h === 2)).toHaveLength(1);
  });

  it("formats weekday labels identically across all seven days and collapses flat axis runs", () => {
    const start = Date.parse("2026-11-15T12:00:00Z"); // Sunday
    for (let i = 0; i < 7; i++) {
      const t = start + i * 86_400_000;
      const d = new Date(t);
      expect(dayName(t)).toBe(`${d.toLocaleDateString("en", { weekday: "short" })} ${d.getDate()}`);
    }

    const act = activityOf(withActivity);
    const conc = concurrency(act.chats, act.since, act.now);
    const palette: Palette = {
      fg: "#000",
      fgSoft: "fgSoft",
      muted: "#666",
      dim: "#999",
      line: "#ddd",
      line2: "#ccc",
      sunk: "#eee",
      group: "#fff",
      acc: "#06f",
      accSoft: "#ccf",
      accHl: "#eef",
      onAcc: "#fff",
      other: "#888",
      sub: "#a0f",
      idle: "#ccc",
      mono: "monospace",
      sans: "sans-serif",
      harness: {},
    };
    const drawAt = (w: number) => {
      const paths: [number, number][][] = [];
      let current: [number, number][] = [];
      const noop = () => {};
      const ctx = {
        fillStyle: "",
        font: "",
        textBaseline: "",
        setTransform: noop,
        clearRect: noop,
        fillRect: noop,
        fillText: noop,
        beginPath: () => {
          current = [];
          paths.push(current);
        },
        moveTo: (x: number, y: number) => current.push([x, y]),
        lineTo: (x: number, y: number) => current.push([x, y]),
        roundRect: noop,
        fill: noop,
        measureText: () => ({ width: 20 }),
      } as unknown as CanvasRenderingContext2D;
      drawAxis(ctx, { w, h: 64, dpr: 1, t1: NOW, span: 24 * 3600_000, act, C: palette }, conc);
      return paths.filter((p) => p.length > 0);
    };

    const wide = drawAt(1000);
    expect(wide).toHaveLength(2);
    // Flat-run collapsing emits far fewer points than 2 * cols (2000) and stays bounded at w.
    for (const poly of wide) {
      expect(poly.length).toBeLessThan(40);
      expect(poly[0]![0]).toBe(0);
      expect(poly.at(-1)![0]).toBe(1000);
    }
    // Reusing the scratch buffers at a smaller width never reads past the new column count.
    const narrow = drawAt(320);
    expect(narrow).toHaveLength(2);
    for (const poly of narrow) {
      expect(poly.every(([x]) => x >= 0 && x <= 320)).toBe(true);
      expect(poly.at(-1)![0]).toBe(320);
    }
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
    expect(html).not.toContain("act-run");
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
