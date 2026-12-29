import type { Report as ReportData } from "@loadsheet/schema";
import { createSSRApp, h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it } from "vite-plus/test";
import { packSlug } from "../src/lib/report";
import { firstSentence } from "../src/lib/context";
import { getExampleReport } from "../src/lib/examples";
import {
  Fixes,
  Landing,
  MySkills,
  NotFound,
  Overlays,
  Pack,
  Report,
  ReportShell,
  SkillPack,
  Skills,
  Usage,
  Wrapped,
  bundledPacks,
  createLoadsheet,
  exampleReport,
  type SkillCatalog,
  type SkillFiles as SkillFilesList,
} from "../src/index";

// The views as Nuxt will render them on its server: no DOM, state from the installed loadsheet, links by name.
// `pack` takes the props a host that reads packs on its server passes the pack page.
async function render(url: string, pack?: Record<string, unknown>, report?: ReportData) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: Landing },
      {
        path: "/report",
        component: ReportShell,
        children: [
          { path: "", name: "report", component: Report },
          { path: "fixes", name: "fixes", component: Fixes },
          { path: "usage", name: "usage", component: Usage },
          { path: "skills", name: "my-skills", component: MySkills },
        ],
      },
      { path: "/wrapped", name: "wrapped", component: Wrapped },
      { path: "/skills/:slug+", name: "skill-pack", component: { render: () => h("div") } },
      { path: "/pack/:slug+", name: "pack", component: Pack, props: () => pack ?? {} },
      { path: "/:rest(.*)*", component: NotFound },
    ],
  });
  const app = createSSRApp({ render: () => [h(RouterView), h(Overlays)] })
    .use(
      createLoadsheet({
        report,
        example: getExampleReport,
        packs: bundledPacks,
        shareBase: () => "https://loadsheet.dev/",
      }),
    )
    .use(router);
  await router.push(url);
  await router.isReady();
  return renderToString(app);
}

// A reviewed pack as loadsheet.dev mounts it: the catalog and the pack's file list come from its own data.
const catalog: SkillCatalog = {
  measuredAt: "2026-11-01",
  unmeasured: [],
  packs: [
    {
      slug: "acme/skills",
      title: "Acme skills",
      by: "Acme",
      repo: "acme/skills",
      sha: "abc1234",
      stars: 10,
      pushed: "2026-10-30",
      jobs: [],
      items: [
        {
          name: "review",
          path: "skills/review",
          tokens: 120,
          listed: 480,
          body: 2000,
        },
        { name: "ship", path: "skills/ship", tokens: 0, listed: 0, body: 800 },
      ],
      findings: [{ rule: "expensive-description", item: "skill:review", evidence: {} }],
    },
  ],
  copy: {
    index: { title: "Skill packs", sub: "Reviewed." },
    packs: { "acme/skills": { what: "Acme's.", pick: "Pick.", skip: "Skip.", post: ["Post."] } },
    compare: {},
  },
};
async function renderSkillPack(url: string, mainSize = 4000) {
  const files: SkillFilesList = {
    files: [
      { path: "skills/review/SKILL.md", size: mainSize },
      { path: "skills/review/refs/guide.md", size: 900 },
      { path: "skills/review/logo.png", size: 2048, binary: true },
      { path: "skills/ship/SKILL.md", size: 1200 },
    ],
  };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/skills", name: "skills", component: Skills, props: { catalog } },
      {
        path: "/skills/:slug+",
        name: "skill-pack",
        component: SkillPack,
        props: { catalog, files },
      },
      { path: "/skills/compare/:job", name: "skill-compare", component: NotFound },
      { path: "/pack/:slug+", name: "pack", component: Pack },
      { path: "/", name: "home", component: Landing },
    ],
  });
  const app = createSSRApp({ render: () => h(RouterView) })
    .use(
      createLoadsheet({
        example: getExampleReport,
        packs: bundledPacks,
        shareBase: () => "https://loadsheet.dev/",
      }),
    )
    .use(router);
  await router.push(url);
  await router.isReady();
  return renderToString(app);
}

const escape = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

describe("the views on a server", () => {
  it("prefers populated Setup over a memory-only harness when neither has sessions", async () => {
    const report = {
      ...exampleReport,
      coverage: exampleReport.coverage
        .filter((entry) => entry.harness === "claude-code" || entry.harness === "codex")
        .map((entry) => ({ ...entry, sessions: 0 })),
      sheet: exampleReport.sheet
        .filter((sheet) => sheet.harness === "codex")
        .map((sheet) => ({ ...sheet, sessions: 0 })),
      usage: undefined,
      findings: exampleReport.findings.filter((finding) => finding.rule === "heavy-memory"),
    };
    expect(await render("/report?view=table", undefined, report)).toContain("Find a skill or file");
    expect(await render("/report/fixes?h=claude-code", undefined, report)).toContain(
      "Shorten the memory index",
    );
  });

  it("links to and renders memory fixes without startup-context data", async () => {
    const memoryOnly = {
      ...exampleReport,
      coverage: [],
      sheet: [],
      usage: undefined,
      findings: exampleReport.findings.filter((finding) => finding.rule === "heavy-memory"),
    };
    const setup = await render("/report", undefined, memoryOnly);
    expect(setup).toContain("No startup-context data");
    expect(setup).toContain('href="/report/fixes"');
    expect(setup).toContain("View fixes");
    const fixes = await render("/report/fixes", undefined, memoryOnly);
    expect(fixes).toContain("Shorten the memory index");
    expect(fixes).not.toContain("No sessions found");
  });

  it("shows missing references as manual review without a copy action", async () => {
    const report: ReportData = {
      ...exampleReport,
      findings: [
        {
          id: "missing-reference:instructions:CLAUDE.md",
          rule: "missing-reference",
          level: "fix",
          item: "instructions:CLAUDE.md",
          where: [
            { harness: "claude-code", machine: "laptop" },
            { harness: "codex", machine: "server" },
          ],
          evidence: { missing: 2 },
          fixes: [],
        },
      ],
    };
    const html = await render("/report/fixes?h=claude-code", undefined, report);
    expect(html).toContain("Manual review");
    expect(html).toContain("CLAUDE.md: Up to 2 relative paths missing per copy.");
    expect(html).toContain("Affected machines: laptop");
    expect(html).not.toContain("Affected machines: server");
    expect(html).not.toContain("Copy prompt for your agent");
  });

  it("keeps prose readable while marking script-backed fixes for a compact preview", async () => {
    const fixes = await render("/report/fixes?h=claude-code", undefined, exampleReport);
    expect(fixes).toMatch(
      /<div class="cmd" data-type="ask"><span>On laptop and server: Shorten the description of the api-designer skill/,
    );
    expect(fixes).toMatch(
      /<div class="cmd" data-type="ask" data-compact="true"><span>Shorten the memory index/,
    );
    expect(fixes).toMatch(/<div class="cmd" data-type="cmd" data-compact="true"><code>/);
  });
  it("renders usage and its navigation when there are no setup sheets", async () => {
    const report = {
      ...exampleReport,
      sheet: [],
      coverage: [{ ...exampleReport.coverage[0]!, unread: ["opencode.db"] }],
      usage: {
        sessions: [
          { ...exampleReport.usage!.sessions[0]!, harness: "opencode", project: "acme/app" },
        ],
        tokens: [],
      },
    };
    expect(await render("/report", undefined, report)).toContain('href="/report/usage"');
    const html = await render("/report/usage", undefined, report);
    expect(html).toContain("acme");
    expect(html).toContain("Usage is incomplete");
    expect(html).toContain("opencode.db");
    expect(html).not.toContain("No sessions found");
  });
  it("render Wrapped's place on the server, and the story only in the browser", async () => {
    // the example is not the user's, and a shared report carries no usage: both get the command
    expect(await render("/wrapped")).toContain("Wrapped stays on your machines");
    expect(await render("/report/usage")).not.toContain('href="/wrapped"');
    const own = { ...exampleReport };
    const html = await render("/wrapped", undefined, own);
    expect(html).toContain('class="wrapped"');
    expect(html).not.toContain("vh-empty");
    expect(await render("/report/usage", undefined, own)).toContain('href="/wrapped"');
    const none = { ...exampleReport, usage: { ...exampleReport.usage!, tokens: [] } };
    expect(await render("/wrapped", undefined, none)).toContain("Nothing to wrap yet");
    expect(await render("/report/usage", undefined, none)).not.toContain('href="/wrapped"');
  });

  it("render Share in the header, its dialog closed until pressed", async () => {
    const html = await render("/report");
    expect(html).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*>[\s\S]*?Share\s*<\/button>/);
    expect(html).not.toContain("https://loadsheet.dev/report#r=");
  });

  it("render the Skills page without asking for files", async () => {
    // Skills is a page in the header, after Usage, and the one marked on its own route.
    const nav = (html: string) => html.match(/<nav class="pages"[^]*?<\/nav>/)?.[0] ?? "";
    expect(nav(await render("/report"))).toMatch(
      /href="\/report\/usage"[^>]*>Usage.*href="\/report\/skills"[^>]*>Skills/,
    );
    const html = await render("/report/skills");
    expect(nav(html)).toMatch(/aria-current="page" href="\/report\/skills"/);
    expect(html).toContain('class="sk-t sk-mine"');
    expect(html).toContain('aria-sort="descending"');
    expect(html).toContain('class="tcell"');
    expect(html).toContain(">Last used<");
    expect(html).not.toContain("Reading the folder");

    // Recorded calls show when the report can't read every kind of call; only "never" needs both.
    const partial = await render("/report/skills", undefined, { ...exampleReport, coverage: [] });
    expect(partial).toContain(">Last used<");
    expect(partial).toContain("Used <b>");
    expect(partial).not.toContain("Never used");

    // With no use to show, the use columns leave and it sorts by tokens.
    const unused = {
      ...exampleReport,
      coverage: [],
      sheet: exampleReport.sheet.map((sheet) => ({
        ...sheet,
        lines: sheet.lines.map((l) => ({
          ...l,
          use: { ...l.use, byModel: 0, byUser: 0, lastUsed: undefined },
        })),
      })),
    };
    const unread = await render("/report/skills", undefined, unused);
    expect(unread).not.toContain(">Last used<");
    expect(unread).not.toContain("Used <b>");
    expect(unread).toMatch(/aria-sort="descending"[^]*?Tokens every session/);
  });

  it("run where there is no document", () => {
    expect(typeof document).toBe("undefined");
  });

  it.each([
    ["/", "See what your coding agent reads before you type."],
    ["/report", "used before you type"],
    ["/report?view=table", "Of window"],
    ["/report/fixes", "loadsheet never edits your files."],
    ["/pack/mattpocock/skills", "Adds 566 tokens to every session"],
    ["/pack/cursor/plugins/pstack", "principle-guard-the-context-window"],
    ["/nowhere", "This link doesn’t hold a report"],
  ])("render %s", async (url, text) => {
    const html = await render(url);
    expect(html).toContain(text);
  });

  const source = exampleReport.sheet.find((sheet) => sheet.harness === "claude-code")!;

  it("lists harnesses with sessions, setup or fixes, plus the current one", async () => {
    const report = {
      ...exampleReport,
      coverage: [],
      sheet: [
        { ...source, sessions: 0, lines: [] },
        { ...source, harness: "opencode", sessions: 3 },
        { ...source, harness: "gemini", sessions: 0 },
        { ...source, harness: "cursor", sessions: 0, lines: [] },
      ],
      usage: undefined,
      findings: exampleReport.findings.filter((finding) => finding.rule === "heavy-memory"),
    };
    const html = await render("/report", undefined, report);
    expect(html).toMatch(/aria-label="Harness"/);
    expect(html).toContain("OpenCode");
    expect(html).toContain("Gemini");
    expect(html).toContain("Claude Code");
    expect(html).not.toContain("Cursor");
    expect(await render("/report?h=cursor", undefined, report)).toContain("Cursor");
  });

  it("keeps the actual limit when startup goes over it", async () => {
    const report = {
      ...exampleReport,
      sheet: [
        {
          ...source,
          fixedTokens: { value: 215_000, basis: "measured" as const },
          contextWindow: 200_000,
        },
      ],
    };
    const html = await render("/report?view=table", undefined, report);
    expect(html).toContain("200k chat limit");
    expect(html).toContain("108%");
    expect(html).toContain('Free for your chat<small class="num">0 tokens');
  });

  it("reports setup cost without claiming headroom when built-ins are unmeasured", async () => {
    const report = { ...exampleReport, sheet: [{ ...source, fixedTokens: undefined }] };
    const html = await render("/report?view=table", undefined, report);
    expect(html).toContain("tokens</span> from your setup");
    expect(html).toContain('Free for your chat<small class="num">Unknown');
    expect(html).toContain("Free for your chat is unknown");
    expect(html).not.toContain("free for your chat.");
  });

  it.each([200_000, 210_000])("reports zero headroom with %i setup tokens", async (tokens) => {
    const line = source.lines.find((line) => line.scope)!;
    const report = {
      ...exampleReport,
      sheet: [
        {
          ...source,
          fixedTokens: undefined,
          contextWindow: 200_000,
          lines: [{ ...line, tokens: { ...line.tokens, value: tokens } }],
        },
      ],
    };
    const html = await render("/report?view=table", undefined, report);
    expect(html).toContain("tokens</span> from your setup");
    expect(html).toContain("Your setup alone uses");
    expect(html).toContain('Free for your chat<small class="num">0 tokens');
    expect(html).toContain('class="sw free"></span>Free</td><td class="r num">0</td>');
  });

  it("associates the token definition with the help button", async () => {
    const html = await render("/report");
    const id = html.match(/aria-label="What is a token\?" aria-describedby="([^"]+)"/)?.[1];
    expect(id).toBeTruthy();
    expect(html).toContain(`id="${id}" hidden>A token is a small piece of text`);
  });

  it.each(["mattpocock/skills", "cursor/plugins/pstack", "acme/tools/plugins/review"])(
    "keeps %s when the pack form is submitted unchanged",
    async (slug) => {
      const html = await render(`/pack/${slug}`);
      const input = html.match(/<input[^>]*id="pack-url"[^>]*>/)?.[0];
      const value = input?.match(/value="([^"]+)"/)?.[1];
      expect(packSlug(value!)).toBe(slug);
    },
  );

  it("render a pack a host passes in, each skill with its description", async () => {
    const pack = bundledPacks["mattpocock/skills"]!;
    const html = await render("/pack/someone/else", { pack });
    for (const l of pack.report.sheet[0]!.lines.filter((l) => l.description)) {
      expect(html).toContain(l.ref.name);
      expect(html).toContain(escape(firstSentence(l.description!)));
    }
  });

  it("hides the previous pack while loading and after an error", async () => {
    const pack = bundledPacks["mattpocock/skills"];
    for (const state of [{ pending: true }, { error: { code: "not-found", message: "" } }]) {
      const html = await render("/pack/someone/else", { pack, ...state });
      expect(html).not.toContain("Adds 566 tokens");
      expect(html).toContain(state.pending ? "Reading someone/else" : "Can’t find someone/else");
    }
  });

  it.each([
    [{ pending: true }, "Reading someone/else"],
    [{ error: { code: "not-found", message: "" } }, "Can’t find someone/else on GitHub"],
    [{ error: { code: "not-found", message: "" } }, "npx loadsheet ./"],
    [{ error: { code: "rate-limited", message: "" } }, "Try again"],
  ])("render a pack's state %j", async (props, text) => {
    expect(await render("/pack/someone/else", props)).toContain(text);
  });

  it("render a reviewed pack's files with its skills' listing tokens, before any text loads", async () => {
    const html = await renderSkillPack("/skills/acme/skills");
    expect(html).toContain('class="sk-fb"');
    expect(html).toContain("skills/review/SKILL.md");
    expect(html).toContain("120 tokens every session");
    expect(html).toContain("long description");
    expect(html).toContain("Loading from GitHub…");
    const big = await renderSkillPack("/skills/acme/skills", 300_000);
    expect(big).toContain("Too large to show here.");
    expect(big).toContain(
      'href="https://github.com/acme/skills/blob/abc1234/skills/review/SKILL.md"',
    );
  });

  it("link to the pack page by name, one slug segment per folder", async () => {
    const html = await render("/");
    expect(html).toContain('href="/pack/mattpocock/skills"');
    expect(html).not.toContain("%2F");
  });
});
