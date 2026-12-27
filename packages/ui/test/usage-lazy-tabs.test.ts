import { pullTotals, threadTotals } from "@loadsheet/core";
import type { Report as ReportData, UsagePullCell } from "@loadsheet/schema";
import { createSSRApp, h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { renderToString } from "vue/server-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { exampleReport } from "../src/lib/examples";

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("@loadsheet/core");
});

const pullCell = (model: string, pulls: number): UsagePullCell => ({
  day: "2026-11-20",
  harness: "claude-code",
  via: "cli",
  project: "acme/app",
  model,
  pulls,
  merged: pulls,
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
});

describe("lazy tab guards in Usage.vue", () => {
  it("renders all four tab labels on Projects without running threadTotals or pullTotals", async () => {
    vi.resetModules();
    const threadSpy = vi.fn(threadTotals);
    const pullSpy = vi.fn(pullTotals);
    vi.doMock("@loadsheet/core", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@loadsheet/core")>();
      return { ...actual, threadTotals: threadSpy, pullTotals: pullSpy };
    });

    const [{ createLoadsheet }, { default: UsageView }] = await Promise.all([
      import("../src/lib/state"),
      import("../src/views/Usage.vue"),
    ]);

    const renderUsage = async (url: string, report: ReportData) => {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: "/report/usage", name: "usage", component: UsageView }],
      });
      const app = createSSRApp({ render: () => h(RouterView) })
        .use(createLoadsheet({ report, shareBase: () => "https://loadsheet.dev/" }))
        .use(router);
      await router.push(url);
      await router.isReady();
      return renderToString(app);
    };

    const fullReport: ReportData = {
      ...exampleReport,
      usage: {
        ...exampleReport.usage!,
        threads: [
          {
            day: "2026-11-22",
            harness: "claude-code",
            via: "cli",
            project: "acme/web",
            id: "t1",
            requests: 2,
            tokens: 500_000,
          },
        ],
        skills: [
          {
            day: "2026-11-22",
            harness: "claude-code",
            via: "cli",
            project: "acme/web",
            thread: "main",
            item: "skill:review",
            calls: 4,
          },
        ],
        pulls: [pullCell("claude-opus-4-5", 3)],
      },
    };

    const projectsHtml = await renderUsage("/report/usage", fullReport);
    expect(projectsHtml).toContain(">Projects<");
    expect(projectsHtml).toContain(">Threads<");
    expect(projectsHtml).toContain(">Skill calls<");
    expect(projectsHtml).toContain(">Pull requests<");
    expect(threadSpy).toHaveBeenCalledTimes(0);
    expect(pullSpy).toHaveBeenCalledTimes(0);

    // Zero-count cells do not advertise empty tabs.
    const zeroReport: ReportData = {
      ...fullReport,
      usage: {
        ...fullReport.usage!,
        threads: [],
        skills: [{ ...fullReport.usage!.skills![0]!, calls: 0 }],
        pulls: [pullCell("claude-opus-4-5", 0)],
      },
    };
    const zeroHtml = await renderUsage("/report/usage", zeroReport);
    expect(zeroHtml).not.toContain(">Threads<");
    expect(zeroHtml).not.toContain(">Skill calls<");
    expect(zeroHtml).not.toContain(">Pull requests<");
    expect(threadSpy).toHaveBeenCalledTimes(0);
    expect(pullSpy).toHaveBeenCalledTimes(0);

    // Opening the Threads or Pull requests tab computes that tab's totals on demand.
    expect(await renderUsage("/report/usage?tab=threads", fullReport)).toContain("1 thread");
    expect(threadSpy).toHaveBeenCalledTimes(1);
    expect(pullSpy).toHaveBeenCalledTimes(0);

    expect(await renderUsage("/report/usage?tab=pulls", fullReport)).toContain("3 pull requests");
    expect(pullSpy).toHaveBeenCalledTimes(1);
  });
});
