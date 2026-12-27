import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
    expect(families.map((f) => f.src)).toEqual([
      "/fonts/geist.woff2",
      "/fonts/geist-mono.woff2",
      "/fonts/geist-pixel-square.woff2",
    ]);
  });

  test("disables inlineStyles, scopes docs CSS, <UApp>, colors, and @vite-hub/ui plugin to docs layouts, and prunes kit CSS for app pages", () => {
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
    }

    const defaultLayout = readFileSync(
      new URL("../app/layouts/default.vue", import.meta.url),
      "utf8",
    );
    expect(defaultLayout).toMatch(/^body\s*\{\s*margin:\s*0;/m);
    expect(defaultLayout).not.toMatch(/from\s+["']@loadsheet\/ui["']/);
    const packPage = readFileSync(
      new URL("../app/pages/pack/[...slug].vue", import.meta.url),
      "utf8",
    );
    expect(packPage).not.toMatch(/from\s+["']@loadsheet\/ui["']/);

    // Inline module removes global docs.css, @vite-hub/ui styles.css, and nuxt-fonts-global.css
    // so Vite emits no empty/extra render-blocking `entry.*.css` stylesheet.
    const cssFilterMod = (nuxtConfig.modules ?? []).find(
      (m) => typeof m === "function" && m.name === "scopeDocsCss",
    ) as
      | ((
          _: unknown,
          nuxt: { options: { css: string[] }; hook: (n: string, fn: () => void) => void },
        ) => void)
      | undefined;
    expect(cssFilterMod).toBeTypeOf("function");
    let doneHook: (() => void) | undefined;
    const fakeNuxt = {
      options: {
        css: [
          "/app/.nuxt/docs/docs.css",
          "/app/.nuxt/nuxt-fonts-global.css",
          "#build/nuxt-fonts-global.css",
          "/nm/@vite-hub/ui/dist/styles.css",
        ],
      },
      hook: (name: string, fn: () => void) => {
        if (name === "modules:done") doneHook = fn;
      },
    };
    cssFilterMod!(undefined, fakeNuxt);
    expect(doneHook).toBeTypeOf("function");
    doneHook!();
    expect(fakeNuxt.options.css).toEqual([]);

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

    const comarkTransformed = plugin!.transform!(
      'useHead({ link: [{ rel: "stylesheet" }] })',
      "/node_modules/@vite-hub/docs/dist/runtime/app/plugins/comark-css.ts",
    );
    expect(comarkTransformed).toContain(
      'route.path === "/docs" || route.path.startsWith("/docs/")',
    );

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

    const plugin = (nuxtConfig.vite?.plugins ?? []).find(
      (p) => p && typeof p === "object" && "name" in p && p.name === "loadsheet-site-css-dedupe",
    ) as { resolveId?: (source: string) => string | undefined } | undefined;
    expect(plugin?.resolveId!("comark-charts/vue")).toMatch(/stubs\/comark-charts\.ts$/);
    expect(plugin?.resolveId!("comark-charts/info")).toBeUndefined();
    expect(plugin?.resolveId!("comark-pele")).toMatch(/stubs\/comark-pele\.ts$/);
    expect(plugin?.resolveId!("temml")).toMatch(/stubs\/temml\.ts$/);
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
});
