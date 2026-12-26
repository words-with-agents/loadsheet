import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineNuxtConfig } from "nuxt/config";
import viteHubNuxt from "vite-hub/nuxt";

const uiStyles = fileURLToPath(import.meta.resolve("@loadsheet/ui/styles.css"));
const uiFonts = join(dirname(uiStyles), "../fonts");

/** Static site routes prerendered into `.output/public` so Cloudflare serves them from edge assets without invoking the Worker. */
const staticPageRoutes = [
  "/",
  "/skills",
  "/skills/anthropics/skills",
  "/skills/obra/superpowers",
  "/skills/mattpocock/skills",
  "/skills/cursor/plugins/pstack",
  "/skills/vercel-labs/agent-skills",
  "/skills/antfu/skills",
  "/skills/ibelick/ui-skills",
  "/skills/humanlayer/skills",
  "/skills/compare/workflow",
  "/skills/compare/ui",
];

/** Client-only SPA shells (their data lives in the URL fragment, never on the server) prerendered as empty HTML shells. */
const spaShellRoutes = [
  "/report",
  "/report/usage",
  "/report/skills",
  "/report/fixes",
  "/report/activity",
  "/wrapped",
];

/** Each name served under /schema/ and the `@loadsheet/schema` file it serves, at the URL its `$id` names. */
const schemaFiles = {
  "v1.json": "report.v1.json",
  "scan.v1.json": "scan.v1.json",
  "config.v1.json": "config.v1.json",
};

export default defineNuxtConfig({
  compatibilityDate: "2026-11-01",
  modules: [
    "@nuxt/ui",
    "@ui-sdk/vue/nuxt",
    "@vite-hub/kit/nuxt",
    viteHubNuxt,
    "vite-hub/docs/nuxt",
    "vite-doctor/nuxt",
  ],
  vitehub: {
    name: "loadsheet",
    host: "cloudflare",
    publicUrl: "https://loadsheet.dev",
    console: true,
    health: true,
    // The files and Highlight screenshots that people attach to a comment.
    blob: { driver: "cloudflare", binding: "BLOB", bucketName: "loadsheet-blob" },
    // /api/resolve takes 30 sources a minute per address.
    rateLimit: true,
    // `vitehub deploy` requests these after an upload, with the health route.
    deploy: { check: ["/", "/docs", "/schema/v1.json"] },
  },
  docs: {
    site: { name: "loadsheet", url: "https://loadsheet.dev" },
    // The Markdown copies the docs serve at a page's URL plus `.md`, which the link checker finds no file for.
    linkChecker: {
      excludeLinks: ["/docs/agent.md", "/docs/reference/rules.md", "/docs/reference/schemas.md"],
    },
    // The app's pages, next to every docs page. The pack pages are the ones the home page links to; the skill pages are
    // the reviewed packs in app/skills/packs.json.
    sitemap: [
      "/",
      "/pack/mattpocock/skills",
      "/pack/cursor/plugins/pstack",
      ...staticPageRoutes.slice(1),
    ],
  },
  // Geist, Geist Mono and Geist Pixel Square, the fonts loadsheet's pages draw in, for every page and the docs'
  // OG images. Left to its provider, @nuxt/fonts would serve static cuts from Google and strip the stylesheet's own.
  fonts: {
    families: [
      { name: "Geist", src: "/fonts/geist.woff2", weight: "100 900", global: true },
      { name: "Geist Mono", src: "/fonts/geist-mono.woff2", weight: "100 900", global: true },
      {
        name: "Geist Pixel Square",
        src: "/fonts/geist-pixel-square.woff2",
        weight: "400",
        global: true,
      },
    ],
  },
  // Keep only the local `vitehub` icon collection in the server bundle instead of 220+ remote jsdelivr JSON fetches
  // that time out during SSR/prerender; missing lucide icons resolve on demand via Iconify API (~1.5 KB) and inline
  // into prerendered HTML, while interactive client icons fetch directly from Iconify CDN without waking the Worker.
  icon: {
    provider: { server: "server", client: "iconify" },
    serverBundle: "local",
    fetchTimeout: 5000,
  },
  nitro: {
    publicAssets: [{ dir: uiFonts, baseURL: "/fonts", maxAge: 31_536_000 }],
    // The packs /api/resolve keeps for five minutes live in each Worker's memory: a Report is some tens of kilobytes, so
    // this holds hundreds and drops the least recently used. A Report past the limit is not kept.
    cache: { memory: { maxBytes: 8 * 1024 * 1024, maxSize: 500 } },
    prerender: {
      routes: [...staticPageRoutes, ...spaShellRoutes],
    },
  },
  vite: {
    plugins: [
      {
        name: "loadsheet-site-css-dedupe",
        enforce: "pre",
        transform(code, id) {
          const cleanId = id.split("?")[0];
          // `@vite-hub/docs` already imports `@vite-hub/kit/styles/default.scoped.css` globally in `@layer kit`;
          // omit the duplicate import from `@loadsheet/ui/styles.css` so non-docs pages do not ship it twice.
          if (cleanId === uiStyles)
            return code.replace(
              /^@import\s+["']@vite-hub\/kit\/styles\/default\.scoped\.css["'];?\s*$/m,
              "",
            );
          // Load `/_docs/comark-*.css` (~215 KB) only on `/docs` routes; app pages do not render Comark blocks.
          if (cleanId?.endsWith("/@vite-hub/docs/dist/runtime/app/plugins/comark-css.ts")) {
            return `import file, { names } from "#docs/comark-css"
import { defineNuxtPlugin, useHead, useRoute, useRuntimeConfig } from "#imports"

export default defineNuxtPlugin(() => {
  const { baseURL, cdnURL } = useRuntimeConfig().app
  const base = (cdnURL || baseURL).replace(/\\/*$/, "/")
  const marks = Object.fromEntries(names.map((name) => [\`data-comark-\${name}\`, ""]))
  const route = useRoute()
  useHead(() =>
    route.path === "/docs" || route.path.startsWith("/docs/")
      ? { link: [{ rel: "stylesheet", href: \`\${base}_docs/\${file}\`, tagPriority: "low", ...marks }] }
      : {},
  )
})
`;
          }
        },
      },
    ],
  },
  // loadsheet's pages and the kit read the theme from `data-theme` on <html>, and Nuxt UI from its class; one stored
  // choice, under the key loadsheet's theme button writes, sets both.
  colorMode: { storageKey: "theme", dataValue: "theme" },
  app: {
    head: {
      htmlAttrs: { lang: "en" },
      title: "loadsheet",
      meta: [
        {
          name: "description",
          content:
            "See what your coding agent reads before you type: the context each skill, instruction file and MCP server costs, and whether any session used it.",
        },
      ],
      // ui-sdk prepends its runtime `<style id="ui-sdk-…">` tags to <head>, which would declare the kit's layer before
      // Preflight's `base` and let `button { font: inherit; color: inherit }` beat its parts. It places them after a
      // style whose id starts with `ui-sdk-`, so this one goes first and fixes the order (including `docs.css`'s `kit`).
      style: [
        {
          id: "ui-sdk-layer-order",
          textContent:
            "@layer properties, theme, base, kit, ui-sdk, comark, components, utilities;",
          tagPriority: "critical",
        },
      ],
    },
  },
  $development: {
    vitehub: { console: { auth: false } },
  },
  // @loadsheet/ui ships Vue source, not a build.
  build: { transpile: ["@loadsheet/ui"] },
  routeRules: {
    ...Object.fromEntries(staticPageRoutes.map((route) => [route, { prerender: true }])),
    // A shared Report lives in the URL fragment, so these pages render only in the browser.
    ...Object.fromEntries(spaShellRoutes.map((route) => [route, { ssr: false, prerender: true }])),
    "/report/**": { ssr: false },
  },
  hooks: {
    // The JSON Schemas at https://loadsheet.dev/schema/*.json, the URLs their `$id`s name.
    // Not under .nuxt, which a fresh build clears after this hook runs.
    "nitro:config"(config) {
      const dir = join(import.meta.dirname, "node_modules/.cache/loadsheet-schema");
      mkdirSync(dir, { recursive: true });
      for (const [name, source] of Object.entries(schemaFiles))
        copyFileSync(
          fileURLToPath(new URL(`../../packages/schema/schema/${source}`, import.meta.url)),
          join(dir, name),
        );
      (config.publicAssets ??= []).push({ dir, baseURL: "/schema", maxAge: 300 });
    },
  },
});
