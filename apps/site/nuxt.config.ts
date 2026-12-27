import { copyFileSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defineNuxtConfig } from "nuxt/config";
import viteHubNuxt from "vite-hub/nuxt";

const uiStyles = fileURLToPath(import.meta.resolve("@loadsheet/ui/styles.css"));
const uiTokensStyles = join(dirname(uiStyles), "tokens.css");
const uiFonts = join(dirname(uiStyles), "../fonts");
const kitScopedCss = fileURLToPath(import.meta.resolve("@vite-hub/kit/styles/default.scoped.css"));
const docsPkg = fileURLToPath(import.meta.resolve("@vite-hub/docs/package.json"));
const docsDir = dirname(docsPkg);
const docsRequire = createRequire(docsPkg);
const viteHubUiStyles = docsRequire.resolve("@vite-hub/ui/styles.css");
const comarkCodeStyles = docsRequire.resolve("comark-code/style.css");
const stub = (name: string) => join(import.meta.dirname, "stubs", name);
const prunedKitCssPath = join(
  import.meta.dirname,
  "node_modules/.cache/loadsheet-kit/default.pruned.css",
);
const prunedTokensCssPath = join(
  import.meta.dirname,
  "node_modules/.cache/loadsheet-kit/tokens.pruned.css",
);
const lazyMarkdownMiddlewarePath = join(
  import.meta.dirname,
  "node_modules/.cache/loadsheet-nitro/docs-markdown-middleware.mjs",
);

const VIRTUAL_WHOHOSTS_ADAPTERS = "\0loadsheet:whohosts-adapters";

/**
 * In site client and SSR bundles, `@loadsheet/core`'s `unreadUsageStores` only reads each host
 * adapter's `{ host: { id, name }, paths("/").stateDb }` metadata — never the Node SQLite queries
 * in `whohosts/adapters`. Resolve the real `whohosts/adapters` at build time and emit only that
 * metadata so client and SSR bundles stay small while keeping host definitions in `whohosts`.
 */
function browserWhohostsMetadata() {
  let codePromise: Promise<string> | undefined;
  const loadMetadata = () =>
    (codePromise ??= (async () => {
      const req = createRequire(new URL("../../packages/core/package.json", import.meta.url));
      const modUrl = pathToFileURL(req.resolve("whohosts/adapters")).href;
      const mod: unknown = await import(modUrl);
      const rawAdapters =
        typeof mod === "object" && mod !== null && "adapters" in mod && Array.isArray(mod.adapters)
          ? mod.adapters
          : [];
      const entries: { host: { id: string; name: string }; sessions: boolean; stateDb?: string }[] =
        [];
      for (const adapter of rawAdapters) {
        if (typeof adapter !== "object" || adapter === null) continue;
        const host =
          "host" in adapter && typeof adapter.host === "object" && adapter.host !== null
            ? adapter.host
            : undefined;
        const id = host && "id" in host && typeof host.id === "string" ? host.id : undefined;
        const name =
          host && "name" in host && typeof host.name === "string" ? host.name : undefined;
        if (!id || !name) continue;
        const hasSessions = "sessions" in adapter && Boolean(adapter.sessions);
        const pathsFn =
          "paths" in adapter && typeof adapter.paths === "function" ? adapter.paths : undefined;
        const resolved: unknown = hasSessions && pathsFn ? pathsFn("/") : undefined;
        const stateDb =
          typeof resolved === "object" &&
          resolved !== null &&
          "stateDb" in resolved &&
          typeof resolved.stateDb === "string"
            ? resolved.stateDb
            : undefined;
        entries.push({ host: { id, name }, sessions: hasSessions, stateDb });
      }
      return `export const adapters = ${JSON.stringify(entries)}.map((e) => ({
  host: e.host,
  sessions: e.sessions ? true : undefined,
  paths: () => ({ stateDb: e.stateDb }),
}));\n`;
    })());

  return {
    name: "loadsheet:browser-whohosts-metadata",
    enforce: "pre" as const,
    resolveId(source: string) {
      if (source === "whohosts/adapters") return VIRTUAL_WHOHOSTS_ADAPTERS;
      return null;
    },
    async load(id: string) {
      if (id === VIRTUAL_WHOHOSTS_ADAPTERS) return loadMetadata();
      return null;
    },
  };
}

/** Non-page paths that never render HTML or Markdown copies, so docs Markdown negotiation can skip them. */
const NON_PAGE_MARKDOWN_PREFIXES = [
  "/api/",
  "/_vitehub/",
  "/_nuxt/",
  "/_og/",
  "/_docs/",
  "/fonts/",
  "/schema/",
  "/.well-known/",
];

/** Kit `data-slot` families used by `@loadsheet/ui` and `apps/site/app/`. */
const LOADSHEET_KIT_SLOTS = [
  "button",
  "dialog",
  "segmented-control",
  "stack",
  "tabs",
  "toast",
  "tree",
  "vh-empty",
];

const keepLoadsheetSlot = (slot: string) =>
  LOADSHEET_KIT_SLOTS.some((family) => slot === family || slot.startsWith(`${family}-`));

/** Splits CSS inside a block into top-level rules and at-rules without breaking strings, comments, or nesting. */
function splitCssBlocks(src: string): string[] {
  const blocks: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        blocks.push(src.slice(start, i + 1));
        start = i + 1;
      }
    } else if (ch === ";" && depth === 0) {
      blocks.push(src.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < src.length) blocks.push(src.slice(start));
  return blocks;
}

/** Splits a CSS selector list by top-level commas (outside brackets, parens, strings, and comments). */
function splitSelectors(prelude: string): string[] {
  const out: string[] = [];
  let start = 0;
  let parens = 0;
  let brackets = 0;
  let quote = "";
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "/" && prelude[i + 1] === "*") {
      const end = prelude.indexOf("*/", i + 2);
      i = end < 0 ? prelude.length : end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") parens++;
    else if (ch === ")") parens--;
    else if (ch === "[") brackets++;
    else if (ch === "]") brackets--;
    else if (ch === "," && parens === 0 && brackets === 0) {
      out.push(prelude.slice(start, i));
      start = i + 1;
    }
  }
  if (start < prelude.length) out.push(prelude.slice(start));
  return out;
}

/**
 * Drops `@layer ui-sdk` rules whose `[data-slot="..."]` never appears in loadsheet's app pages.
 * Keeps every non-slot rule, keyframes/property/font-face declaration, and every rule matching
 * `LOADSHEET_KIT_SLOTS`. Leaves docs pages' copy of `default.scoped.css` untouched.
 */
function pruneKitUiSdkCss(css: string): string {
  const pruneBlock = (block: string): string => {
    const trimmed = block.replace(/\/\*[\s\S]*?\*\//g, "").trim();
    if (!trimmed) return "";
    const brace = block.indexOf("{");
    if (brace < 0) return block;
    const prelude = block
      .slice(0, brace)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .trim();
    const body = block.slice(brace + 1, -1);
    if (/^@(?:(?:-webkit-)?keyframes|property|font-face)\b/.test(prelude)) return block;
    if (prelude.startsWith("@")) {
      const kept = splitCssBlocks(body).map(pruneBlock).filter(Boolean).join("\n");
      return kept ? `${prelude} {\n${kept}\n}` : "";
    }
    const kept = splitSelectors(prelude).filter((selector) => {
      const slots = [...selector.matchAll(/\[data-slot\^?=["']?([a-z0-9-]+)["']?\]/g)];
      return !slots.length || slots.some((match) => keepLoadsheetSlot(match[1]!));
    });
    return kept.length ? `${kept.join(",")} {${body}}` : "";
  };

  let out = "";
  let pos = 0;
  const re = /@layer\s+ui-sdk\s*\{/g;
  for (let match = re.exec(css); match; match = re.exec(css)) {
    if (match.index < pos) continue;
    let depth = 0;
    let end = -1;
    let quote = "";
    for (let i = match.index; i < css.length; i++) {
      const ch = css[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === "/" && css[i + 1] === "*") {
        const commentEnd = css.indexOf("*/", i + 2);
        i = commentEnd < 0 ? css.length : commentEnd + 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    out += css.slice(pos, match.index);
    const inner = css.slice(match.index + match[0].length, end);
    const pruned = splitCssBlocks(inner).map(pruneBlock).filter(Boolean).join("\n");
    out += `@layer ui-sdk {\n${pruned}\n}`;
    pos = end + 1;
    re.lastIndex = pos;
  }
  return out + css.slice(pos);
}

/** Strips `@font-face` blocks from CSS already declared via `<style id="site-fonts">`. */
function stripFontFaces(css: string): string {
  return splitCssBlocks(css)
    .filter((block) => !/^@font-face\b/.test(block.replace(/\/\*[\s\S]*?\*\//g, "").trim()))
    .join("");
}

/**
 * Prunes `@vite-hub/ui/dist/styles.css` on `/docs` to only the rules used by `CopyButton`
 * (`data-slot="copy-button*"`), `@keyframes`, and `@layer` order declarations.
 */
function pruneViteHubUiCss(css: string): string {
  const pruneBlock = (block: string): string => {
    const trimmed = block.replace(/\/\*[\s\S]*?\*\//g, "").trim();
    if (!trimmed) return "";
    const brace = block.indexOf("{");
    if (brace < 0) return /^@layer\b/.test(trimmed) ? trimmed : "";
    const prelude = block
      .slice(0, brace)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .trim();
    const body = block.slice(brace + 1, -1);
    if (/^@(?:-webkit-)?keyframes\b/.test(prelude)) return block;
    if (prelude.startsWith("@")) {
      const kept = splitCssBlocks(body).map(pruneBlock).filter(Boolean).join("\n");
      return kept ? `${prelude} {\n${kept}\n}` : "";
    }
    const kept = splitSelectors(prelude).filter((selector) =>
      /\[data-slot\^?=["']?copy-button(?:-[a-z0-9-]+)?["']?\]/.test(selector),
    );
    return kept.length ? `${kept.join(",")} {${body}}` : "";
  };
  return splitCssBlocks(css).map(pruneBlock).filter(Boolean).join("\n");
}

let wrotePrunedKitCss = false;
function ensurePrunedKitCss(): string {
  if (!wrotePrunedKitCss) {
    mkdirSync(dirname(prunedKitCssPath), { recursive: true });
    writeFileSync(prunedKitCssPath, pruneKitUiSdkCss(readFileSync(kitScopedCss, "utf8")));
    wrotePrunedKitCss = true;
  }
  return prunedKitCssPath;
}

let wrotePrunedTokensCss = false;
function ensureStrippedTokensCss(): string {
  if (!wrotePrunedTokensCss) {
    mkdirSync(dirname(prunedTokensCssPath), { recursive: true });
    writeFileSync(prunedTokensCssPath, stripFontFaces(readFileSync(uiTokensStyles, "utf8")));
    wrotePrunedTokensCss = true;
  }
  return prunedTokensCssPath;
}

const stripDocsKitImport = (css: string) =>
  css.replace(
    /^@import\s+["'][^"']*\/@vite-hub\/kit\/dist\/styles\/default\.scoped\.css["'][^;]*;\s*$/m,
    "",
  );

/** Unused heavy docs/editor packages (no charts, Mermaid, math, Tiptap, or interactive workspaces in `content/docs`). */
const exactStubAliases = new Map<string, string>([
  ["comark-charts", stub("comark-charts.ts")],
  ["comark-charts/vue", stub("comark-charts.ts")],
  ["comark-charts/html", stub("comark-charts.ts")],
  ["comark-pele", stub("comark-pele.ts")],
  ["comark-pele/vue", stub("comark-pele.ts")],
  ["comark-pele/html", stub("comark-pele.ts")],
  ["pele", stub("comark-pele.ts")],
  ["temml", stub("temml.ts")],
  ["katex", stub("temml.ts")],
  ["katex/dist/katex.min.css", stub("empty-component.ts")],
  ["@nuxt/ui/components/EditorDragHandle.vue", stub("empty-component.ts")],
  ["@nuxt/ui/components/EditorSuggestionMenu.vue", stub("empty-component.ts")],
  ["@nuxt/ui/components/EditorToolbar.vue", stub("empty-component.ts")],
]);

const emptyComponentSuffixes = [
  "/@nuxt/ui/dist/runtime/components/EditorDragHandle.vue",
  "/@nuxt/ui/dist/runtime/components/EditorSuggestionMenu.vue",
  "/@nuxt/ui/dist/runtime/components/EditorToolbar.vue",
  "/@vite-hub/docs/dist/runtime/app/components/DocsLearn.vue",
  "/@vite-hub/docs/dist/runtime/app/components/DocsPlayground.vue",
];

const stubbedComponent = (file: string) =>
  emptyComponentSuffixes.some((suffix) => file.endsWith(suffix));

/** Trace docs' Nuxt UI components and their generated themes. Comark may render any prose tag. */
function docsUiSources() {
  const index = fileURLToPath(import.meta.resolve("@nuxt/ui/runtime/index.css"));
  const runtime = dirname(index);
  const components = new Map<string, string>();
  const files = new Set<string>();
  const themes = new Set<string>();
  for (const file of globSync(join(runtime, "components/**/*.vue"))) {
    if (stubbedComponent(file)) continue;
    if (file.includes("/prose/")) files.add(file);
    else components.set(basename(file, ".vue"), file);
  }
  function scan(file: string) {
    const source = readFileSync(file, "utf8");
    for (const [, name] of source.matchAll(/\b(?:Lazy)?U([A-Z]\w*)/g)) {
      const component = components.get(name!);
      if (component) files.add(component);
    }
    for (const [, path] of source.matchAll(/["'](\.[^"']*?\.vue)["']/g)) {
      const component = resolve(dirname(file), path!);
      if (component.startsWith(runtime + "/components/") && !stubbedComponent(component))
        files.add(component);
    }
    for (const [, theme] of source.matchAll(/#build\/ui\/([\w/-]+)/g))
      themes.add(`./ui/${theme}.ts`);
  }
  for (const file of globSync([
    join(import.meta.dirname, "app/layouts/docs*.vue"),
    join(import.meta.dirname, "content/**/*.*"),
    join(docsDir, "dist/runtime/app/**/*.{vue,js,ts}"),
  ])) {
    if (!stubbedComponent(file)) scan(file);
  }
  // Iterating the set also visits components added by the preceding imports.
  for (const file of files) scan(file);
  const sources = (paths: Set<string>) =>
    [...paths]
      .sort()
      .map((path) => `@source "${path}";`)
      .join("\n");
  const cached = join(dirname(prunedKitCssPath), "nuxt-ui-index.css");
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(
    cached,
    readFileSync(index, "utf8")
      .replace("./keyframes.css", join(runtime, "keyframes.css"))
      .replace('@source "./components";', sources(files)),
  );
  return { cached, themes: sources(themes) };
}

/** Extracts an imported member's exported key from an ESM named-import clause (`r as startRelativeClock` -> `r`). */
function exportedKeyOf(clause: string, localName: string): string | undefined {
  for (const part of clause.split(",")) {
    const trimmed = part.trim();
    const aliasMatch = trimmed.match(/^(\w+)\s+as\s+(\w+)$/);
    if (aliasMatch && aliasMatch[2] === localName) return aliasMatch[1];
    if (trimmed === localName) return trimmed;
  }
  return undefined;
}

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

const siteFonts = [
  { name: "Geist", src: "/fonts/geist.woff2", weight: "100 900", global: true },
  { name: "Geist Mono", src: "/fonts/geist-mono.woff2", weight: "100 900", global: true },
  {
    name: "Geist Pixel Square",
    src: "/fonts/geist-pixel-square.woff2",
    weight: "400",
    preload: false,
    global: true,
  },
] as const;

const siteFontsCss = siteFonts
  .map(
    (font) =>
      `@font-face{font-family:'${font.name}';src:url("${font.src}") format("woff2");font-display:swap;font-weight:${font.weight}}`,
  )
  .join("");

export default defineNuxtConfig({
  compatibilityDate: "2026-11-01",
  // Serve edge-cached immutable `<link rel="stylesheet">` assets instead of inlining 100–430 KB of CSS
  // into every prerendered HTML document and bundling 570 KB of `*-styles*.mjs` into the Worker.
  features: { inlineStyles: false },
  alias: {
    "#docs-base-layout": join(docsDir, "dist/runtime/app/layouts/docs.vue"),
    "#vitehub-ui-styles": viteHubUiStyles,
    "comark-code/style.css": comarkCodeStyles,
  },
  modules: [
    "@nuxt/ui",
    "@ui-sdk/vue/nuxt",
    "@vite-hub/kit/nuxt",
    viteHubNuxt,
    "vite-hub/docs/nuxt",
    // Keep `.nuxt/docs/docs.css` (Tailwind, Nuxt UI, docs theme) and `@vite-hub/ui/dist/styles.css`
    // out of the global entry CSS (`layouts/docs.vue` and `layouts/docs-article.vue` import them),
    // and drop `#build/nuxt-fonts-global.css` (inlined in `app.head.style` below) so Vite emits no
    // render-blocking `entry.*.css` request.
    function scopeDocsCss(_, nuxt) {
      nuxt.hook("modules:done", () => {
        nuxt.options.css = nuxt.options.css.filter(
          (entry) =>
            !(
              typeof entry === "string" &&
              (entry.endsWith("/docs/docs.css") ||
                entry.endsWith("/@vite-hub/ui/dist/styles.css") ||
                entry.endsWith("nuxt-fonts-global.css"))
            ),
        );
        // Drop dead `@layer kit` from `/docs` CSS before `@tailwindcss/vite` resolves `@import`s:
        // no `.ui-sdk` elements exist on any docs page.
        const docsCssTemplate = nuxt.options.build?.templates?.find(
          (t) => t.filename === "docs/docs.css",
        );
        if (docsCssTemplate && typeof docsCssTemplate.getContents === "function") {
          const orig = docsCssTemplate.getContents;
          const { cached, themes } = docsUiSources();
          docsCssTemplate.getContents = async (data) =>
            stripDocsKitImport(await orig(data))
              .replace('tailwindcss/index.css";', 'tailwindcss/index.css" source(none);')
              .replace(/"[^"]*\/@nuxt\/ui\/dist\/runtime\/index\.css"/, JSON.stringify(cached));
          const ui = nuxt.options.build.templates.find((t) => t.filename === "ui.css");
          if (ui?.getContents) {
            const contents = ui.getContents;
            ui.getContents = async (data) =>
              (await contents(data))
                .replace('/app/**/*";', '/app/layouts/docs*.vue";')
                .replace('@source "./ui";', themes);
          }
        }
      });
    },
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
    families: siteFonts.map((font) => ({ ...font })),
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
    // Stub unused heavy docs/editor packages (no charts, Mermaid, or math in `content/docs`).
    // Keep bare `comark-charts` unaliased here so `comark-charts/info` metadata still resolves.
    alias: {
      "comark-charts/vue": stub("comark-charts.ts"),
      "comark-charts/html": stub("comark-charts.ts"),
      "comark-pele/vue": stub("comark-pele.ts"),
      "comark-pele/html": stub("comark-pele.ts"),
      "comark-pele": stub("comark-pele.ts"),
      pele: stub("comark-pele.ts"),
      temml: stub("temml.ts"),
      katex: stub("temml.ts"),
      "katex/dist/katex.min.css": stub("empty-component.ts"),
    },
    publicAssets: [{ dir: uiFonts, baseURL: "/fonts", maxAge: 31_536_000 }],
    // The packs /api/resolve keeps for five minutes live in each Worker's memory: a Report is some tens of kilobytes, so
    // this holds hundreds and drops the least recently used. A Report past the limit is not kept.
    cache: { memory: { maxBytes: 8 * 1024 * 1024, maxSize: 500 } },
    hooks: {
      // Client-only shells have no layout during prerender.
      "prerender:generate"(route) {
        if (spaShellRoutes.includes(route.route) && route.contents)
          route.contents = route.contents.replace(
            "</head>",
            `<link rel="preload" as="font" crossorigin href="${siteFonts[2].src}"></head>`,
          );
      },
    },
    prerender: {
      routes: [...staticPageRoutes, ...spaShellRoutes],
    },
  },
  vite: {
    plugins: [
      browserWhohostsMetadata(),
      {
        name: "loadsheet-site-css-dedupe",
        enforce: "pre",
        resolveId(source) {
          const stubbed = exactStubAliases.get(source);
          if (stubbed) return stubbed;
          const clean = source.split("?")[0];
          if (clean && stubbedComponent(clean)) return stub("empty-component.ts");
        },
        transform(code, id) {
          const cleanId = id.split("?")[0];
          // Avoid a static module edge from `context.ts` to `report.ts` for pure format helpers so
          // `/pack/*` does not share a chunk with `report.ts` (Valibot + core).
          if (cleanId?.endsWith("/packages/ui/src/lib/context.ts")) {
            return code.replace(
              /^import\s*\{\s*harnessName\s*,\s*lastSegment\s*\}\s*from\s*["']\.\/report["'];?\s*$/m,
              'import { harnessName, lastSegment } from "./format";',
            );
          }
          // Prune `@vite-hub/kit/styles/default.scoped.css` to only the slots loadsheet's own views use,
          // and strip redundant Geist `@font-face` declarations from `tokens.css` (already in `#site-fonts`).
          if (cleanId === uiStyles)
            return code
              .replace(
                /^@import\s+["']@vite-hub\/kit\/styles\/default\.scoped\.css["'];?\s*$/m,
                `@import ${JSON.stringify(ensurePrunedKitCss())};`,
              )
              .replace(
                /^@import\s+["']\.\/tokens\.css["'];?\s*$/m,
                `@import ${JSON.stringify(ensureStrippedTokensCss())};`,
              );
          if (cleanId === uiTokensStyles) return stripFontFaces(code);
          // Fallback strip of `@layer kit` if `docs/docs.css` reaches the Vite transform with it intact.
          if (cleanId?.endsWith("/docs/docs.css")) return stripDocsKitImport(code);
          // Prune `#vitehub-ui-styles` on `/docs` to only `CopyButton` rules + keyframes.
          if (cleanId === viteHubUiStyles) return pruneViteHubUiCss(code);
          // The docs layouts import the code styles. A global URL import preloads them on every route.
          if (cleanId?.endsWith("/@vite-hub/docs/dist/runtime/app/plugins/comark-css.ts")) {
            return `import { defineNuxtPlugin } from "#imports"
export default defineNuxtPlugin(() => {})`;
          }
          // The search component owns the shortcut once mounted. Until then the shell opens it.
          if (id.endsWith("/@vite-hub/docs/dist/runtime/app/components/AppSearch.vue")) {
            return code
              .replace(
                "if (!import.meta.dev && !savesData()) onNuxtReady(() => load())",
                `const stopShortcut = defineShortcuts({
  meta_k: { usingInput: true, handler: () => { open.value = true } },
})
if (open.value) void load()`,
              )
              .replace(
                "<LazyUContentSearch",
                `<LazyUContentSearch v-if="status !== 'idle'" @vue:mounted="stopShortcut"`,
              );
          }
          // Gate `@vite-hub/docs` icon-stroke plugin to `/docs` so `#docs/navigation` stays out of `#entry`.
          if (cleanId?.endsWith("/@vite-hub/docs/dist/runtime/app/plugins/icon-stroke.ts")) {
            return `import { defineNuxtPlugin, useAppConfig, useRoute, useRouter, useRuntimeConfig } from "#imports"
const isDocsPath = (path) => path === "/docs" || path.startsWith("/docs/")

export default defineNuxtPlugin(async () => {
  const icon = useAppConfig().icon
  const stroke = useRuntimeConfig().public.docs?.icons?.stroke
  if (!icon || icon.customize || stroke === false) return
  let pending
  const install = () =>
    (pending ??= import("#docs/navigation").then(({ docsIconStroke }) => {
      if (!icon.customize) icon.customize = (content) => docsIconStroke(content, stroke)
    }))
  if (isDocsPath(useRoute().path)) await install()
  if (import.meta.client) {
    useRouter().beforeResolve(async (to) => {
      if (isDocsPath(to.path)) await install()
    })
  }
})
`;
          }
          // Gate `@vite-hub/docs` layout middleware to `/docs` so `#docs/manifest` and `#docs/navigation` stay out of `#entry`.
          if (cleanId?.endsWith("/@vite-hub/docs/dist/runtime/app/middleware/docs-layout.ts")) {
            return `import { defineNuxtRouteMiddleware, navigateTo, useRuntimeConfig } from "#imports"
const isDocsPath = (path) => path === "/docs" || path.startsWith("/docs/")
let loaded

export default defineNuxtRouteMiddleware(async (to, from) => {
  if (!isDocsPath(to.path)) return
  const [manifestMod, panelsMod, navMod, shellMod] = await (loaded ??= Promise.all([
    import("#docs/manifest"),
    import("#docs/panels"),
    import("#docs/navigation"),
    import("#docs/shell"),
  ]))
  const manifest = manifestMod.default
  const panels = panelsMod.default
  const config = useRuntimeConfig().public.docs
  const isStartLink = (path) => {
    const normalized = navMod.normalizeDocsPath(path)
    return (config?.start?.links ?? []).some(
      (link) => link.to !== config?.base && navMod.normalizeDocsPath(link.to) === normalized,
    )
  }
  await navMod.loadDocsPanels(manifest, to.path, panels)
  const found = navMod.findDocsPage(manifest, to.path)
  if (found)
    to.meta.layout =
      navMod.isDocsWorkspaceLayout(found.page.layout) ||
      (found.page.layout !== "home" &&
        (found.section || found.page.path === manifest.root?.path || isStartLink(to.path)))
        ? "docs"
        : shellMod.articleLayout
  else if (navMod.docsSectionForPath(manifest, to.path)) to.meta.layout = "docs"
  else if (
    import.meta.client &&
    from.matched.length > 0 &&
    to.name === "docs-page" &&
    to.path !== from.path
  )
    return navigateTo(navMod.docsAppPath(to.fullPath, useRuntimeConfig().app.baseURL), {
      external: true,
    })
})
`;
          }
          // Scope `@nuxt/ui`'s `<style id="nuxt-ui-colors">` (~6.5 KB) to `/docs` routes so app pages
          // neither inline unused Tailwind palette tokens nor fetch `tailwindcss/colors` on boot.
          if (cleanId?.endsWith("/@nuxt/ui/dist/runtime/plugins/colors.js")) {
            return `import { computed, shallowRef } from "vue";
import { colors as bundledColors, loadColors } from "#build/ui-colors";
import { defineNuxtPlugin, injectHead, useAppConfig, useHead, useNuxtApp, useRoute, useRouter } from "#imports";
const isDocsPath = (path) => path === "/docs" || path.startsWith("/docs/");
const shades = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];
function getColor(colors, color, shade) {
  if (colors && color in colors && typeof colors[color] === "object" && shade in colors[color]) {
    return colors[color][shade];
  }
  return "";
}
function generateShades(colors, key, value, prefix) {
  const prefixStr = prefix ? \`\${prefix}-\` : "";
  return shades
    .map(
      (shade) =>
        \`--ui-color-\${key}-\${shade}: var(--\${prefixStr}color-\${value === "neutral" ? "old-neutral" : value}-\${shade}, \${getColor(colors, value, shade)});\`,
    )
    .join("\\n  ");
}
function generateColor(key, shade) {
  return \`--ui-\${key}: var(--ui-color-\${key}-\${shade});\`;
}
function generateRoot(colors, uiColors, prefix) {
  const { neutral, ...rest } = uiColors;
  return \`@layer theme {
  :root, :host {
  \${Object.entries(uiColors).map(([key, value]) => generateShades(colors, key, value, prefix)).join("\\n  ")}
  }
  :root, :host, .light {
  \${Object.keys(rest).map((key) => generateColor(key, 500)).join("\\n  ")}
  }
  .dark {
  \${Object.keys(rest).map((key) => generateColor(key, 400)).join("\\n  ")}
  }
}\`;
}
const FALLBACK_RE = /(var\\(--[^,;]+,) [^;]*\\);/g;
function logLoadError(error) {
  console.error("[@nuxt/ui] Failed to load the colors palette:", error);
}
function removeTemporaryColorsStyle() {
  document.querySelector("[data-nuxt-ui-colors]")?.remove();
}
export default defineNuxtPlugin(async () => {
  const appConfig = useAppConfig();
  const nuxtApp = useNuxtApp();
  const head = injectHead();
  const route = useRoute();
  const onDocs = isDocsPath(route.path);
  const ssrStyle =
    import.meta.client && !bundledColors && onDocs && nuxtApp.isHydrating && nuxtApp.payload.serverRendered
      ? (document.getElementById("nuxt-ui-colors")?.textContent ?? void 0)
      : void 0;
  const ssrSkeleton = ssrStyle?.replace(FALLBACK_RE, "$1 );");
  const colors = shallowRef(bundledColors);
  let loading;
  const ensureColors = () => {
    if (colors.value) return Promise.resolve(colors.value);
    return (loading ??= loadColors().then(
      (loaded) => {
        colors.value = loaded;
        return loaded;
      },
      (error) => {
        loading = void 0;
        logLoadError(error);
      },
    ));
  };
  if (onDocs && ssrStyle === void 0) {
    await ensureColors();
  }
  const hydrated = shallowRef(false);
  if (ssrStyle !== void 0) {
    nuxtApp.hooks.hookOnce("app:suspense:resolve", () => {
      hydrated.value = true;
    });
  }
  if (import.meta.client) {
    useRouter().beforeResolve(async (to) => {
      if (isDocsPath(to.path) && !colors.value && ssrStyle === void 0) {
        await ensureColors();
      }
    });
  }
  const root = computed(() => {
    if (!isDocsPath(route.path)) return "";
    const prefix = appConfig.ui.prefix;
    if (ssrStyle === void 0 || colors.value) {
      return generateRoot(colors.value, appConfig.ui.colors, prefix);
    }
    if (hydrated.value && generateRoot(void 0, appConfig.ui.colors, prefix) !== ssrSkeleton) {
      void ensureColors();
    }
    return ssrStyle;
  });
  if (import.meta.client && onDocs && nuxtApp.isHydrating && !nuxtApp.payload.serverRendered) {
    const style = document.createElement("style");
    style.textContent = root.value;
    style.setAttribute("data-nuxt-ui-colors", "");
    document.head.appendChild(style);
    const unhook = head.hooks?.hook("dom:rendered", () => {
      removeTemporaryColorsStyle();
      unhook?.();
    });
  }
  useHead(
    () =>
      isDocsPath(route.path)
        ? { style: [{ innerHTML: root.value, tagPriority: "critical", id: "nuxt-ui-colors" }] }
        : {},
    { head },
  );
});
`;
          }
          // Lazy-load `@vite-hub/ui`'s spring motion engine & relative clock only on `/docs` routes
          // so app pages do not pull ~74 KB into `#entry`.
          if (cleanId?.endsWith("/@vite-hub/ui/dist/runtime/nuxt-plugin.js")) {
            const relMatch = code.match(
              /import\s*\{([^}]+)\}\s*from\s*["'](\.\.\/relative-time-[^"']+)["'];?/,
            );
            const cfgMatch = code.match(
              /import\s*\{([^}]+)\}\s*from\s*["'](\.\.\/config-[^"']+)["'];?/,
            );
            const startKey = relMatch && exportedKeyOf(relMatch[1]!, "startRelativeClock");
            const provideKey = relMatch && exportedKeyOf(relMatch[1]!, "provideRelativeNow");
            const createKey = cfgMatch && exportedKeyOf(cfgMatch[1]!, "createViteHubUI");
            if (relMatch && cfgMatch && startKey && provideKey && createKey) {
              return `import { defineNuxtPlugin, useAppConfig, useRoute, useRouter, useRuntimeConfig, useState } from "#imports";
const isDocsPath = (path) => path === "/docs" || path.startsWith("/docs/");
function iconsIn(appConfig, key) {
  const config = Reflect.get(appConfig, key);
  if (typeof config !== "object" || config === null || !("icons" in config)) return void 0;
  const icons = config.icons;
  return typeof icons === "object" && icons !== null ? icons : void 0;
}
export default defineNuxtPlugin(async (nuxtApp) => {
  let pending;
  const install = () => (pending ??= (async () => {
    const [relMod, cfgMod] = await Promise.all([
      import(${JSON.stringify(relMatch[2])}),
      import(${JSON.stringify(cfgMatch[2])}),
    ]);
    nuxtApp.runWithContext(() => {
      const options = useRuntimeConfig().public.viteHubUI;
      const appConfig = useAppConfig();
      const icons = () => ({
        ...iconsIn(appConfig, "ui"),
        ...iconsIn(appConfig, "viteHubUI"),
      });
      nuxtApp.vueApp.use(cfgMod[${JSON.stringify(createKey)}]({ ...options, icons }));
      const now = useState("vite-hub-ui:now", () => Date.now());
      relMod[${JSON.stringify(provideKey)}](now, nuxtApp.vueApp);
      if (import.meta.client) {
        if (nuxtApp.isHydrating) {
          nuxtApp.hooks.hookOnce("app:suspense:resolve", () => void relMod[${JSON.stringify(startKey)}](now));
        } else {
          relMod[${JSON.stringify(startKey)}](now);
        }
      }
    });
  })());
  if (isDocsPath(useRoute().path)) await install();
  if (import.meta.client) {
    useRouter().beforeResolve(async (to) => {
      if (isDocsPath(to.path)) await install();
    });
  }
});
`;
            }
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
        {
          textContent: "body{margin:0}.loadsheet{min-height:100dvh}",
        },
        {
          id: "site-fonts",
          textContent: siteFontsCss,
          tagPriority: "low",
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
    // Lazy-load non-middleware route handlers (docs API, sitemap, llms, MCP, health, page tools, icon,
    // agent-discovery) and gate the docs Markdown middleware so cold Worker starts on `/api/resolve`
    // or `/_vitehub/health` do not eagerly parse or dynamically load docs/Comark code.
    "nitro:build:before"(nitro) {
      if (Array.isArray(nitro.options.publicAssets)) {
        nitro.options.publicAssets = nitro.options.publicAssets.filter(
          (asset) => asset.baseURL !== "/_docs",
        );
      }
      for (const handler of nitro.options.handlers) {
        if (!handler.middleware && handler.route) {
          handler.lazy = true;
          continue;
        }
        if (
          handler.middleware &&
          typeof handler.handler === "string" &&
          handler.handler
            .replace(/\\/g, "/")
            .endsWith("/@vite-hub/docs/dist/runtime/server/markdown.js")
        ) {
          mkdirSync(dirname(lazyMarkdownMiddlewarePath), { recursive: true });
          writeFileSync(
            lazyMarkdownMiddlewarePath,
            `const skipPrefixes = ${JSON.stringify(NON_PAGE_MARKDOWN_PREFIXES)};
let loaded;
let pending;
export default (event, next) => {
  const method = event.req.method;
  if (method !== "GET" && method !== "HEAD") return;
  const path = event.url?.pathname ?? new URL(event.req.url).pathname;
  if (
    path === "/robots.txt" ||
    path === "/_vitehub" ||
    skipPrefixes.some((prefix) => path.startsWith(prefix))
  ) {
    return;
  }
  if (loaded) return loaded(event, next);
  return (pending ??= import(${JSON.stringify(handler.handler)}).then((mod) => (loaded = mod.default))).then(
    (fn) => fn(event, next),
  );
};
`,
          );
          handler.handler = lazyMarkdownMiddlewarePath;
        }
      }
    },
  },
});
