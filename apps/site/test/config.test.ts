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

  test("scopes @loadsheet/ui CSS to the default layout and deduplicates kit and comark CSS", () => {
    expect(nuxtConfig.css ?? []).not.toContain("@loadsheet/ui/styles.css");
    const layerStyle = nuxtConfig.app?.head?.style?.find((s) => s.id === "ui-sdk-layer-order");
    expect(layerStyle?.textContent).toBe(
      "@layer properties, theme, base, kit, ui-sdk, comark, components, utilities;",
    );

    const plugin = (nuxtConfig.vite?.plugins ?? []).find(
      (p) => p && typeof p === "object" && "name" in p && p.name === "loadsheet-site-css-dedupe",
    ) as { transform?: (code: string, id: string) => string | undefined } | undefined;
    expect(plugin?.transform).toBeTypeOf("function");

    const uiStyles = fileURLToPath(import.meta.resolve("@loadsheet/ui/styles.css"));
    const sourceCss = readFileSync(uiStyles, "utf8");
    const stripped = plugin!.transform!(sourceCss, uiStyles);
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain("@vite-hub/kit/styles/default.scoped.css");
    expect(stripped).toContain("@vite-hub/kit/styles/tokens.css");
    expect(stripped).toContain("./app.css");

    const comarkTransformed = plugin!.transform!(
      'useHead({ link: [{ rel: "stylesheet" }] })',
      "/node_modules/@vite-hub/docs/dist/runtime/app/plugins/comark-css.ts",
    );
    expect(comarkTransformed).toContain(
      'route.path === "/docs" || route.path.startsWith("/docs/")',
    );
  });
});
