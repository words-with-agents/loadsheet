import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import nuxtConfig from "../nuxt.config.ts";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../app/skills/${path}`, import.meta.url), "utf8"));
const { packs } = read("packs.json") as { packs: { slug: string }[] };
const copy = read("copy.json") as { compare: Record<string, unknown> };

describe("site performance configuration", () => {
  test("prerenders every static sitemap route, reviewed skill page, comparison, and SPA shell", () => {
    const prerenderRoutes = new Set(nuxtConfig.nitro?.prerender?.routes ?? []);
    const routeRules = nuxtConfig.routeRules ?? {};

    const expectedStatic = [
      "/",
      "/skills",
      ...packs.map((p) => `/skills/${p.slug}`),
      ...Object.keys(copy.compare).map((job) => `/skills/compare/${job}`),
    ];
    for (const route of expectedStatic) {
      expect(prerenderRoutes).toContain(route);
      expect(routeRules[route]).toEqual({ prerender: true });
    }

    const expectedSpaShells = [
      "/report",
      "/report/usage",
      "/report/skills",
      "/report/fixes",
      "/report/activity",
      "/wrapped",
    ];
    for (const route of expectedSpaShells) {
      expect(prerenderRoutes).toContain(route);
      expect(routeRules[route]).toEqual({ ssr: false, prerender: true });
    }
    expect(routeRules["/report/**"]).toEqual({ ssr: false });

    for (const route of nuxtConfig.docs?.sitemap ?? []) {
      if (route.startsWith("/pack/")) continue;
      expect(prerenderRoutes).toContain(route);
    }
  });

  test("configures local icon server bundle and all three self-hosted Geist fonts", () => {
    expect(nuxtConfig.icon).toMatchObject({
      provider: { server: "server", client: "iconify" },
      serverBundle: "local",
    });
    const families = nuxtConfig.fonts?.families ?? [];
    expect(families.map((f) => f.name)).toEqual(["Geist", "Geist Mono", "Geist Pixel Square"]);
    expect(families[2]?.preload).toBe(false);
    expect(families.map((f) => f.src)).toEqual([
      "/fonts/geist.woff2",
      "/fonts/geist-mono.woff2",
      "/fonts/geist-pixel-square.woff2",
    ]);
  });

  test("disables inlineStyles, scopes docs CSS, <UApp>, colors, and @vite-hub/ui plugin to docs layouts, and prunes kit CSS for app pages", async () => {
    expect(nuxtConfig.features?.inlineStyles).toBe(false);
    expect(nuxtConfig.css ?? []).not.toContain("@loadsheet/ui/styles.css");
    const layerStyle = nuxtConfig.app?.head?.style?.find((s) => s.id === "ui-sdk-layer-order");
    expect(layerStyle?.textContent).toBe(
      "@layer properties, theme, base, kit, ui-sdk, comark, components, utilities;",
    );
    const fontStyle = nuxtConfig.app?.head?.style?.find((s) => s.id === "site-fonts");
    expect(fontStyle?.textContent).toContain("/fonts/geist.woff2");
    expect(fontStyle?.textContent).toContain("/fonts/geist-mono.woff2");
    expect(fontStyle?.textContent).toContain("/fonts/geist-pixel-square.woff2");

    const appVue = readFileSync(new URL("../app/app.vue", import.meta.url), "utf8");
    expect(appVue).not.toContain("<UApp");
    for (const layoutFile of ["../app/layouts/docs.vue", "../app/layouts/docs-article.vue"]) {
      const layoutSrc = readFileSync(new URL(layoutFile, import.meta.url), "utf8");
      expect(layoutSrc).toContain("<UApp>");
      expect(layoutSrc).toContain("#build/docs/docs.css");
      expect(layoutSrc).toContain("#vitehub-ui-styles");
      expect(layoutSrc).toContain("comark-code/style.css");
    }

    const defaultLayout = readFileSync(
      new URL("../app/layouts/default.vue", import.meta.url),
      "utf8",
    );
    expect(defaultLayout).not.toContain("<style");
    expect(nuxtConfig.app?.head?.style).toContainEqual({
      textContent: "body{margin:0}.loadsheet{min-height:100dvh}",
    });
    expect(defaultLayout).not.toMatch(/from\s+["']@loadsheet\/ui["']/);
    const packPage = readFileSync(
      new URL("../app/pages/pack/[...slug].vue", import.meta.url),
      "utf8",
    );
    expect(packPage).not.toMatch(/from\s+["']@loadsheet\/ui["']/);
    expect(packPage).not.toContain("parseReport");
    expect(packPage).toContain("useFetch<Report>");

    const reportPage = readFileSync(new URL("../app/pages/report.vue", import.meta.url), "utf8");
    expect(reportPage).not.toMatch(/^\s*import\b[^;\n]*["']@loadsheet\/ui\/examples["']/m);
    expect(reportPage).toContain('import("@loadsheet/ui/examples")');

    const wrappedView = readFileSync(
      new URL("../../../packages/ui/src/views/Wrapped.vue", import.meta.url),
      "utf8",
    );
    expect(wrappedView).not.toMatch(/^\s*import\s*\{[^}]*\bwrappedData\b/m);
    expect(wrappedView).toContain('import("../lib/wrapped/story/nav")');

    // Inline module removes global docs.css, @vite-hub/ui styles.css, and nuxt-fonts-global.css
    // so Vite emits no empty/extra render-blocking `entry.*.css` stylesheet.
    const cssFilterMod = (nuxtConfig.modules ?? []).find(
      (m) => typeof m === "function" && m.name === "scopeDocsCss",
    ) as
      | ((
          _: unknown,
          nuxt: {
            options: {
              css: string[];
              build?: {
                templates?: Array<{
                  filename?: string;
                  getContents?: (data: unknown) => string | Promise<string>;
                }>;
              };
            };
            hook: (n: string, fn: () => void) => void;
          },
        ) => void)
      | undefined;
    expect(cssFilterMod).toBeTypeOf("function");
    let doneHook: (() => void) | undefined;
    const docsCssTemplate: {
      filename: string;
      getContents: (data: unknown) => string | Promise<string>;
    } = {
      filename: "docs/docs.css",
      getContents: () =>
        [
          "@layer theme, base, kit, comark, components, utilities;",
          '@import "/nm/tailwindcss/index.css";',
          '@import "/nm/@nuxt/ui/dist/runtime/index.css";',
          '@import "/nm/@vite-hub/kit/dist/styles/default.scoped.css" layer(kit);',
          '@import "/nm/@vite-hub/docs/dist/runtime/theme/design.css";',
        ].join("\n"),
    };
    const uiTemplate: typeof docsCssTemplate = {
      filename: "ui.css",
      getContents: () => '@source "/site/app/**/*";\n@source "./ui";',
    };
    const fakeNuxt = {
      options: {
        css: [
          "/app/.nuxt/docs/docs.css",
          "/app/.nuxt/nuxt-fonts-global.css",
          "#build/nuxt-fonts-global.css",
          "/nm/@vite-hub/ui/dist/styles.css",
        ],
        build: { templates: [docsCssTemplate, uiTemplate] },
      },
      hook: (name: string, fn: () => void) => {
        if (name === "modules:done") doneHook = fn;
      },
    };
    cssFilterMod!(undefined, fakeNuxt);
    expect(doneHook).toBeTypeOf("function");
    doneHook!();
    expect(fakeNuxt.options.css).toEqual([]);
    const renderedDocsCss = await docsCssTemplate.getContents({});
    expect(renderedDocsCss).not.toContain("default.scoped.css");
    expect(renderedDocsCss).toContain('tailwindcss/index.css" source(none)');
    const index = renderedDocsCss.match(/"([^"]+nuxt-ui-index.css)"/)![1]!;
    const sources = readFileSync(index, "utf8");
    expect(sources).toContain("/components/prose/Kbd.vue");
    expect(sources).toContain("/components/Kbd.vue");
    expect(sources).not.toContain("EditorToolbar.vue");
    const ui = await uiTemplate.getContents({});
    expect(ui).toContain("/site/app/layouts/docs*.vue");
    expect(ui).not.toContain('@source "./ui";');
    for (const name of ["kbd", "prose/kbd", "command-palette", "modal", "slideover"])
      expect(ui).toContain(`@source "./ui/${name}.ts";`);
    expect(ui).not.toContain("editor-toolbar.ts");
    expect(renderedDocsCss).toContain("design.css");

    const plugin = (nuxtConfig.vite?.plugins ?? []).find(
      (p) => p && typeof p === "object" && "name" in p && p.name === "loadsheet-site-css-dedupe",
    ) as
      | {
          resolveId?: (source: string) => string | undefined;
          transform?: (code: string, id: string) => string | undefined;
        }
      | undefined;
    expect(plugin?.transform).toBeTypeOf("function");
    expect(plugin?.resolveId).toBeTypeOf("function");

    const uiStyles = fileURLToPath(import.meta.resolve("@loadsheet/ui/styles.css"));
    const sourceCss = readFileSync(uiStyles, "utf8");
    const rewritten = plugin!.transform!(sourceCss, uiStyles);
    expect(rewritten).toBeDefined();
    expect(rewritten).not.toContain("@vite-hub/kit/styles/default.scoped.css");
    expect(rewritten).toContain("default.pruned.css");
    expect(rewritten).toContain("tokens.pruned.css");
    expect(rewritten).not.toContain('./tokens.css"');
    expect(rewritten).toContain("@vite-hub/kit/styles/tokens.css");
    expect(rewritten).toContain("./app.css");

    const prunedMatch = rewritten!.match(/@import\s+"([^"]*default\.pruned\.css)";/);
    expect(prunedMatch?.[1]).toBeDefined();
    const prunedCss = readFileSync(prunedMatch![1]!, "utf8");
    for (const kept of [
      "button",
      "dialog-content",
      "segmented-control",
      "tabs-tab",
      "toast-region",
      "tree-item",
      "vh-empty",
    ]) {
      expect(prunedCss).toContain(`data-slot="${kept}"`);
    }
    for (const dropped of ["carousel", "calendar", "timeline"]) {
      expect(prunedCss).not.toContain(`data-slot="${dropped}"`);
    }

    const tokensMatch = rewritten!.match(/@import\s+"([^"]*tokens\.pruned\.css)";/);
    expect(tokensMatch?.[1]).toBeDefined();
    const prunedTokensCss = readFileSync(tokensMatch![1]!, "utf8");
    expect(prunedTokensCss).not.toContain("@font-face");
    expect(prunedTokensCss).not.toContain("geist.woff2");
    expect(prunedTokensCss).toContain(".loadsheet {");

    const docsPkg = fileURLToPath(import.meta.resolve("@vite-hub/docs/package.json"));
    const viteHubUiStyles = createRequire(docsPkg).resolve("@vite-hub/ui/styles.css");
    const prunedViteHubUi = plugin!.transform!(
      readFileSync(viteHubUiStyles, "utf8"),
      viteHubUiStyles,
    );
    expect(prunedViteHubUi).toBeDefined();
    expect(prunedViteHubUi!).toContain('[data-slot="copy-button"]');
    expect(prunedViteHubUi!).toContain('[data-slot="copy-button-icon"]');
    expect(prunedViteHubUi!).toContain("@keyframes copy-button-spin");
    expect(prunedViteHubUi!).not.toContain("comark-chat/style.css");
    expect(prunedViteHubUi!).not.toContain("@xterm/xterm");
    expect(prunedViteHubUi!).not.toContain('data-slot="message-group"');
    expect(prunedViteHubUi!.length).toBeLessThan(10_000);

    const strippedDocsCss = plugin!.transform!(
      '@import "/nm/tailwindcss/index.css";\n@import "/nm/@vite-hub/kit/dist/styles/default.scoped.css" layer(kit);\n@import "/nm/design.css";',
      "/app/.nuxt/docs/docs.css",
    );
    expect(strippedDocsCss).not.toContain("default.scoped.css");
    expect(strippedDocsCss).toContain("tailwindcss/index.css");
    expect(strippedDocsCss).toContain("design.css");

    const comarkTransformed = plugin!.transform!(
      'useHead({ link: [{ rel: "stylesheet" }] })',
      "/node_modules/@vite-hub/docs/dist/runtime/app/plugins/comark-css.ts",
    );
    expect(comarkTransformed).toContain("defineNuxtPlugin");
    expect(comarkTransformed).not.toContain("import(");
    expect(comarkTransformed).not.toContain("useHead");

    const searchPath = join(dirname(docsPkg), "dist/runtime/app/components/AppSearch.vue");
    const search = plugin!.transform!(readFileSync(searchPath, "utf8"), searchPath);
    expect(search).not.toContain("onNuxtReady");
    expect(search).toContain("watch(open");
    expect(search).toContain("meta_k");
    expect(search).toMatch(/<LazyUContentSearch\s+v-if="status !== 'idle'"/);
    expect(search).toContain("/api/_docs/search.json");

    const iconStrokeTransformed = plugin!.transform!(
      'import { docsIconStroke } from "#docs/navigation"',
      "/node_modules/@vite-hub/docs/dist/runtime/app/plugins/icon-stroke.ts",
    );
    expect(iconStrokeTransformed).toContain(
      'const isDocsPath = (path) => path === "/docs" || path.startsWith("/docs/")',
    );
    expect(iconStrokeTransformed).toContain('import("#docs/navigation")');
    expect(iconStrokeTransformed).not.toContain("useDocsConfig");

    const docsLayoutTransformed = plugin!.transform!(
      'import manifest from "#docs/manifest"',
      "/node_modules/@vite-hub/docs/dist/runtime/app/middleware/docs-layout.ts",
    );
    expect(docsLayoutTransformed).toContain("if (!isDocsPath(to.path)) return");
    expect(docsLayoutTransformed).toContain('import("#docs/manifest")');
    expect(docsLayoutTransformed).toContain('import("#docs/navigation")');
    expect(docsLayoutTransformed).not.toContain("useDocsConfig");
    expect(docsLayoutTransformed).not.toContain("isDocsStartLink");

    const colorsTransformed = plugin!.transform!(
      "export default defineNuxtPlugin(async () => {})",
      "/node_modules/@nuxt/ui/dist/runtime/plugins/colors.js",
    );
    expect(colorsTransformed).toContain(
      'const isDocsPath = (path) => path === "/docs" || path.startsWith("/docs/")',
    );
    expect(colorsTransformed).toContain("isDocsPath(route.path)");
    expect(colorsTransformed).toContain("useRouter().beforeResolve");

    const skillPackPage = readFileSync(
      new URL("../app/pages/skills/[...slug].vue", import.meta.url),
      "utf8",
    );
    expect(skillPackPage).not.toContain("useAsyncData");
    expect(skillPackPage).toContain("await filesOf(");

    const vhuiTransformed = plugin!.transform!(
      `import { r as startRelativeClock, t as provideRelativeNow } from "../relative-time-ABC.js";
import { t as createViteHubUI } from "../config-XYZ.js";`,
      "/node_modules/@vite-hub/ui/dist/runtime/nuxt-plugin.js",
    );
    expect(vhuiTransformed).toContain("isDocsPath");
    expect(vhuiTransformed).toContain("nuxtApp.runWithContext");
    expect(vhuiTransformed).toContain("../relative-time-ABC.js");
    expect(vhuiTransformed).toContain("../config-XYZ.js");
  });

  test("stubs unused heavy docs and editor packages without aliasing comark-charts/info", () => {
    const nitroAlias = nuxtConfig.nitro?.alias ?? {};
    expect(nitroAlias).toHaveProperty("comark-charts/vue");
    expect(nitroAlias).toHaveProperty("comark-charts/html");
    expect(nitroAlias).not.toHaveProperty("comark-charts");
    expect(nitroAlias).toHaveProperty("comark-pele");
    expect(nitroAlias).toHaveProperty("comark-pele/vue");
    expect(nitroAlias).toHaveProperty("comark-pele/html");
    expect(nitroAlias).toHaveProperty("pele");
    expect(nitroAlias).toHaveProperty("temml");
    expect(nitroAlias).toHaveProperty("katex");
    expect(nitroAlias).toHaveProperty("katex/dist/katex.min.css");

    const plugin = (nuxtConfig.vite?.plugins ?? []).find(
      (p) => p && typeof p === "object" && "name" in p && p.name === "loadsheet-site-css-dedupe",
    ) as { resolveId?: (source: string) => string | undefined } | undefined;
    expect(plugin?.resolveId!("comark-charts/vue")).toMatch(/stubs\/comark-charts\.ts$/);
    expect(plugin?.resolveId!("comark-charts/info")).toBeUndefined();
    expect(plugin?.resolveId!("comark-pele")).toMatch(/stubs\/comark-pele\.ts$/);
    expect(plugin?.resolveId!("temml")).toMatch(/stubs\/temml\.ts$/);
    expect(plugin?.resolveId!("katex")).toMatch(/stubs\/temml\.ts$/);
    expect(plugin?.resolveId!("katex/dist/katex.min.css")).toMatch(/stubs\/empty-component\.ts$/);
    expect(plugin?.resolveId!("@nuxt/ui/components/EditorDragHandle.vue")).toMatch(
      /stubs\/empty-component\.ts$/,
    );
    expect(
      plugin?.resolveId!("/nm/@vite-hub/docs/dist/runtime/app/components/DocsLearn.vue"),
    ).toMatch(/stubs\/empty-component\.ts$/);
    expect(
      plugin?.resolveId!("/nm/@vite-hub/docs/dist/runtime/app/components/DocsPlayground.vue"),
    ).toMatch(/stubs\/empty-component\.ts$/);
  });

  test("replaces whohosts/adapters with build-time host metadata in site Vite bundles", async () => {
    const plugin = (nuxtConfig.vite?.plugins ?? []).find(
      (p) =>
        p &&
        typeof p === "object" &&
        "name" in p &&
        p.name === "loadsheet:browser-whohosts-metadata",
    ) as
      | {
          resolveId?: (source: string) => string | null;
          load?: (id: string) => Promise<string | null>;
        }
      | undefined;
    expect(plugin?.resolveId).toBeTypeOf("function");
    expect(plugin?.load).toBeTypeOf("function");

    const virtualId = plugin!.resolveId!("whohosts/adapters");
    expect(virtualId).toBe("\0loadsheet:whohosts-adapters");
    expect(plugin!.resolveId!("whohosts/paths")).toBeNull();

    const code = await plugin!.load!(virtualId!);
    expect(code).toContain("export const adapters =");
    expect(code).toContain("stateDb");
    expect(code).not.toMatch(/SELECT\s/i);

    const dedupe = (nuxtConfig.vite?.plugins ?? []).find(
      (p) => p && typeof p === "object" && "name" in p && p.name === "loadsheet-site-css-dedupe",
    ) as { transform?: (code: string, id: string) => string | undefined } | undefined;
    expect(
      dedupe?.transform?.(
        'import { harnessName, lastSegment } from "./report";',
        "/repo/packages/ui/src/lib/context.ts",
      ),
    ).toBe('import { harnessName, lastSegment } from "./format";');
  });

  test("marks non-middleware Nitro route handlers lazy and gates the docs Markdown middleware", async () => {
    const buildBefore = nuxtConfig.hooks?.["nitro:build:before"] as
      | ((nitro: {
          options: {
            handlers: Array<{
              route?: string;
              middleware?: boolean;
              lazy?: boolean;
              handler: string;
            }>;
          };
        }) => void)
      | undefined;
    expect(buildBefore).toBeTypeOf("function");

    const cacheWrapperPath = fileURLToPath(
      new URL(
        "../node_modules/.cache/loadsheet-nitro/docs-markdown-middleware.mjs",
        import.meta.url,
      ),
    );
    const previousWrapper = existsSync(cacheWrapperPath)
      ? readFileSync(cacheWrapperPath, "utf8")
      : null;

    const dir = mkdtempSync(join(tmpdir(), "loadsheet-site-md-"));
    const fakeMarkdownHandler = join(dir, "@vite-hub/docs/dist/runtime/server/markdown.js");
    mkdirSync(dirname(fakeMarkdownHandler), { recursive: true });
    const stateKey = `__loadsheetTestMd_${Date.now()}`;
    writeFileSync(
      fakeMarkdownHandler,
      `globalThis[${JSON.stringify(stateKey)}] = (globalThis[${JSON.stringify(stateKey)}] ?? 0) + 1;
export default (event) => \`md:\${event.req.method}:\${new URL(event.req.url).pathname}\`;
`,
    );

    try {
      const handlers: Array<{
        route?: string;
        middleware?: boolean;
        lazy?: boolean;
        handler: string;
      }> = [
        { route: "/api/_docs/search.json", handler: "/nm/docs/search.js" },
        { route: "/sitemap.xml", handler: "/nm/docs/sitemap.js" },
        { route: "/llms.txt", handler: "/nm/docs/llms.js" },
        { route: "/mcp", handler: "/nm/docs/mcp.js" },
        { route: "/_vitehub/health", handler: "/.vitehub/nitro/health.mjs" },
        { route: "/_vitehub/page/tools", handler: "/nm/comments/page-tools.js" },
        { route: "/raw/**", handler: "/nm/docs/raw.js" },
        { route: "/api/_docs/page/**", handler: "/nm/docs/page.js" },
        { middleware: true, handler: "/.vitehub/nitro/blob/middleware.ts" },
        { middleware: true, handler: fakeMarkdownHandler },
      ];

      buildBefore!({ options: { handlers } });

      for (const h of handlers.slice(0, 8)) {
        expect(h.lazy).toBe(true);
      }
      expect(handlers[8]!.lazy).toBeUndefined();
      expect(handlers[8]!.handler).toBe("/.vitehub/nitro/blob/middleware.ts");
      expect(handlers[9]!.handler).toBe(cacheWrapperPath);

      const { default: wrapped } = (await import(
        `${pathToFileURL(cacheWrapperPath).href}?t=${Date.now()}`
      )) as {
        default: (
          event: { req: { method: string; url: string }; url: URL },
          next: () => void,
        ) => unknown;
      };
      const makeEvent = (method: string, path: string) => {
        const url = new URL(`https://loadsheet.dev${path}`);
        return { req: { method, url: url.href }, url };
      };

      // Skipped requests return synchronously without importing the underlying docs Markdown module.
      for (const [method, path] of [
        ["POST", "/mcp"],
        ["POST", "/docs"],
        ["GET", "/robots.txt"],
        ["GET", "/_vitehub"],
        ["GET", "/_vitehub/health"],
        ["GET", "/api/resolve?source=mattpocock/skills"],
        ["GET", "/_nuxt/entry.js"],
        ["GET", "/_og/s/card.png"],
        ["GET", "/_docs/comark.css"],
        ["GET", "/fonts/geist.woff2"],
        ["GET", "/schema/v1.json"],
        ["GET", "/.well-known/api-catalog"],
      ] as const) {
        expect(wrapped(makeEvent(method, path), () => {})).toBeUndefined();
      }
      expect((globalThis as Record<string, unknown>)[stateKey]).toBeUndefined();

      // Page and Markdown routes dynamically load the handler once and cache it.
      expect(await wrapped(makeEvent("GET", "/docs/agent.md"), () => {})).toBe(
        "md:GET:/docs/agent.md",
      );
      expect(wrapped(makeEvent("GET", "/pack/mattpocock/skills"), () => {})).toBe(
        "md:GET:/pack/mattpocock/skills",
      );
      expect(wrapped(makeEvent("HEAD", "/docs"), () => {})).toBe("md:HEAD:/docs");
      expect((globalThis as Record<string, unknown>)[stateKey]).toBe(1);
    } finally {
      delete (globalThis as Record<string, unknown>)[stateKey];
      rmSync(dir, { recursive: true, force: true });
      if (previousWrapper !== null) writeFileSync(cacheWrapperPath, previousWrapper);
    }
  });
});

const outputPublicDir = fileURLToPath(new URL("../.output/public", import.meta.url));
const outputNuxtDir = join(outputPublicDir, "_nuxt");

describe.runIf(existsSync(outputNuxtDir))("built site output", () => {
  test("emits zero KaTeX fonts, zero duplicate _nuxt Geist fonts, and zero KaTeX @font-face rules", () => {
    const nuxtFiles = readdirSync(outputNuxtDir);
    expect(nuxtFiles.filter((file) => file.startsWith("KaTeX_"))).toEqual([]);
    expect(nuxtFiles.filter((file) => /^geist.*\.woff2$/i.test(file))).toEqual([]);

    for (const file of nuxtFiles.filter((name) => name.endsWith(".css"))) {
      const css = readFileSync(join(outputNuxtDir, file), "utf8");
      expect(css).not.toMatch(/@font-face\s*\{[^}]*KaTeX/i);
      expect(css).not.toContain("KaTeX_");
    }
  });

  test("loads code styles once on docs only and inlines the default layout", () => {
    const code = readdirSync(outputNuxtDir).filter(
      (file) =>
        file.endsWith(".css") &&
        readFileSync(join(outputNuxtDir, file), "utf8").includes(".ck[data-code-lines]"),
    );
    expect(code.length).toBeGreaterThan(0);
    for (const file of readdirSync(outputPublicDir, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".html")) continue;
      const html = readFileSync(join(outputPublicDir, file), "utf8");
      const links = html.match(/<link\b[^>]+>/g) ?? [];
      const docs = file === "docs.html" || file.startsWith("docs/");
      if (docs || ["index.html", "report.html", "skills.html"].includes(file))
        expect(
          links.filter(
            (tag) => tag.includes('rel="preload"') && tag.includes("geist-pixel-square.woff2"),
          ),
          file,
        ).toHaveLength(docs ? 0 : 1);
      const styles = links.filter((tag) => code.some((name) => tag.includes(name)));
      expect(styles, file).toHaveLength(docs ? 1 : 0);
      if (docs) expect(styles[0]).toContain('rel="stylesheet"');
      expect(
        links.some((tag) => /\/default\.[^"]+\.css/.test(tag)),
        file,
      ).toBe(false);
      expect(html, file).toContain("body{margin:0}.loadsheet{min-height:100dvh}");
    }
  });

  test("keeps /docs CSS lean with comark-code and CopyButton styles intact and no @layer kit", () => {
    const docsHtml = readFileSync(join(outputPublicDir, "docs.html"), "utf8");
    const links = [...docsHtml.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi)].map((m) => m[0]);
    expect(links.length).toBeGreaterThan(0);
    expect(existsSync(join(outputPublicDir, "_docs"))).toBe(false);

    let totalBytes = 0;
    let combinedCss = "";
    for (const link of links) {
      const href = link.match(/href="([^"]+)"/)?.[1];
      expect(href).toBeDefined();
      const css = readFileSync(join(outputPublicDir, href!.replace(/^\//, "")), "utf8");
      totalBytes += Buffer.byteLength(css);
      combinedCss += `${css}\n`;
    }

    expect(totalBytes).toBeLessThan(240_000);
    expect(combinedCss).toContain("copy-button");
    expect(combinedCss).toContain("copy-button-spin");
    expect(combinedCss).toContain(".ck-bar");
    expect(combinedCss).toContain(".shiki");
    expect(combinedCss).not.toContain("@layer ui-sdk");
    expect(combinedCss).not.toContain("data-slot=message-group");
  });
});
