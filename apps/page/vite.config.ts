import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite-plus";

const UI_SDK_LAYER = "@layer ui-sdk{";
const VIRTUAL_WHOHOSTS_ADAPTERS = "\0loadsheet:whohosts-adapters";
const VIRTUAL_DIRECT_REPORT = "\0loadsheet:direct-report";

/**
 * In the single-file offline page (`codeSplitting: false`), replace `@loadsheet/schema/report`'s
 * `parseReport` with the zero-Valibot `parseReportDirect` so neither Valibot nor the Valibot
 * schema definitions are bundled into `dist/index.html`.
 */
function directReportOnly(): Plugin {
  const reportSrc = fileURLToPath(new URL("../../packages/schema/src/report.ts", import.meta.url));
  const virtualCode = `export {
  ACTIVITY_SECONDS,
  DATED_STATE,
  isProjectKey,
  isRepositoryKey,
  joinRuns,
  MAX_FILE_BYTES,
  MEMORY_ARCHIVABLE_FRONTMATTER,
  MEMORY_FRONTMATTER,
  MEMORY_FRONTMATTER_START,
  orgOf,
  parseId,
  parseReportDirect,
  parseReportDirect as parseReport,
  refId,
  RULES,
  RUN_GAP_SECONDS,
  SchemaError,
  shareableReport,
  SIGNALS,
  STALE_MEMORY_DAYS,
  titleKey,
  TURN_LENGTH_SECONDS,
} from ${JSON.stringify(reportSrc)};\n`;
  return {
    name: "loadsheet:direct-report-only",
    enforce: "pre",
    resolveId(source) {
      if (source === VIRTUAL_DIRECT_REPORT || source === "@loadsheet/schema/report")
        return VIRTUAL_DIRECT_REPORT;
      return null;
    },
    load(id) {
      if (id === VIRTUAL_DIRECT_REPORT) return virtualCode;
      return null;
    },
  };
}

/**
 * In the static browser bundle, `@loadsheet/core`'s `unreadUsageStores` only reads each host
 * adapter's `{ host: { id, name }, paths("/").stateDb }` metadata — never the 44 KB of Node SQLite
 * queries in `whohosts/adapters`. Resolve the real `whohosts/adapters` at build time and emit only
 * that metadata so browser bundles stay small while keeping host definitions in `whohosts`.
 */
function browserWhohostsMetadata(): Plugin {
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
    enforce: "pre",
    resolveId(source) {
      if (source === "whohosts/adapters") return VIRTUAL_WHOHOSTS_ADAPTERS;
      return null;
    },
    async load(id) {
      if (id === VIRTUAL_WHOHOSTS_ADAPTERS) return loadMetadata();
      return null;
    },
  };
}

/** Splits CSS inside a block into top-level rules and at-rules without breaking strings or nesting. */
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

/** Splits a CSS selector list by top-level commas (outside brackets, parens and strings). */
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

/** Filters unused `[data-slot="..."]` branches inside `:is(...)` / `:where(...)` pseudo-lists. */
function prunePseudoLists(selector: string, keepSlot: (slot: string) => boolean): string | null {
  let out = "";
  let i = 0;
  while (i < selector.length) {
    const match = selector.slice(i).match(/^:(?:is|where)\(/);
    if (!match) {
      out += selector[i++];
      continue;
    }
    const prefix = match[0];
    const start = i + prefix.length;
    let depth = 1;
    let quote = "";
    let j = start;
    for (; j < selector.length; j++) {
      const ch = selector[j];
      if (quote) {
        if (ch === "\\") j++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) {
      out += selector.slice(i);
      break;
    }
    const inner = selector.slice(start, j);
    const parts = splitSelectors(inner);
    const keptParts: string[] = [];
    for (const part of parts) {
      const pruned = prunePseudoLists(part, keepSlot);
      if (pruned === null) continue;
      const slots = [...pruned.matchAll(/\[data-slot=["']?([a-z0-9-]+)["']?\]/g)];
      if (!slots.length || slots.some((m) => keepSlot(m[1]))) keptParts.push(pruned);
    }
    if (!keptParts.length) return null;
    out += `${prefix}${keptParts.join(",")})`;
    i = j + 1;
  }
  return out;
}

/**
 * Drops rules inside `@layer ui-sdk` whose `[data-slot="..."]` never appears in the bundled page.
 * Keeps every `@ui-sdk/vue/*` family imported in the module graph (plus its `-*` parts), every
 * literal `data-slot` referenced by JS, and all non-slot/at-rule declarations.
 */
function pruneUiSdkLayer(css: string, keepSlot: (slot: string) => boolean): string {
  const start = css.indexOf(UI_SDK_LAYER);
  if (start < 0) return css;
  let depth = 0;
  let end = -1;
  let quote = "";
  for (let i = start; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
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
  if (end < 0) return css;

  const pruneBlock = (block: string): string => {
    const brace = block.indexOf("{");
    if (brace < 0) return block;
    const prelude = block.slice(0, brace).trim();
    const body = block.slice(brace + 1, -1);
    if (
      prelude.startsWith("@keyframes") ||
      prelude.startsWith("@-webkit-keyframes") ||
      prelude.startsWith("@property") ||
      prelude.startsWith("@font-face")
    )
      return block;
    if (prelude.startsWith("@")) {
      const kept = splitCssBlocks(body).map(pruneBlock).filter(Boolean).join("");
      return kept ? `${prelude}{${kept}}` : "";
    }
    const kept: string[] = [];
    for (const selector of splitSelectors(prelude)) {
      const pruned = prunePseudoLists(selector, keepSlot);
      if (pruned === null) continue;
      const slots = [...pruned.matchAll(/\[data-slot=["']?([a-z0-9-]+)["']?\]/g)];
      if (!slots.length || slots.some((match) => keepSlot(match[1]))) kept.push(pruned);
    }
    return kept.length ? `${kept.join(",")}{${body}}` : "";
  };

  const inner = css.slice(start + UI_SDK_LAYER.length, end);
  const pruned = splitCssBlocks(inner).map(pruneBlock).filter(Boolean).join("");
  return `${css.slice(0, start)}${UI_SDK_LAYER}${pruned}}${css.slice(end + 1)}`;
}

/**
 * Folds the entry script and the stylesheet into index.html, so the built page is one file that opens by
 * double-click: Chromium won't load a module script from file://, but it runs one written inline.
 */
function singleFile(): Plugin {
  return {
    name: "loadsheet:single-file",
    enforce: "post",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        if (!("index.html" in bundle)) return;
        const page = bundle["index.html"];
        if (page.type !== "asset") return;

        const families = new Set<string>();
        for (const id of this.getModuleIds()) {
          const match = id.match(/@ui-sdk\/vue\/(?:dist\/)?([a-z][a-z0-9-]*)(?:\/|\.)/);
          if (match && match[1] !== "index") families.add(match[1]);
        }
        const exactSlots = new Set<string>();
        for (const file of Object.values(bundle)) {
          if (file.type !== "chunk") continue;
          for (const match of file.code.matchAll(/"data-slot":\s*["'`]([a-z0-9-]+)["'`]/g))
            exactSlots.add(match[1]);
        }
        const keepSlot = (slot: string) => {
          if (exactSlots.has(slot)) return true;
          for (const family of families) {
            if (slot === family || slot.startsWith(`${family}-`)) return true;
          }
          return false;
        };

        let html = String(page.source);
        for (const [name, file] of Object.entries(bundle)) {
          const tag = new RegExp(
            `<(script|link)[^>]*?(src|href)="[^"]*${name.replace(/[.]/g, "\\.")}"[^>]*>(</script>)?`,
          );
          if (file.type === "chunk" && file.isEntry) {
            html = html.replace(
              tag,
              () =>
                `<script type="module">${file.code.replaceAll("</script", "<\\/script")}</script>`,
            );
          } else if (file.type === "asset" && name.endsWith(".css")) {
            const css = pruneUiSdkLayer(String(file.source), keepSlot);
            html = html.replace(tag, () => `<style>${css}</style>`);
          } else continue;
          delete bundle[name];
        }
        if (html.includes("__VITE_PRELOAD__")) {
          this.error(
            "singleFile: built index.html still contains unresolved __VITE_PRELOAD__ references",
          );
        }
        page.source = html;
      },
    },
  };
}

export default defineConfig({
  // Relative paths, so the page works from whatever folder `loadsheet build` copies it into.
  base: "./",
  define: { __VUE_OPTIONS_API__: false },
  plugins: [browserWhohostsMetadata(), directReportOnly(), vue(), singleFile()],
  resolve: {
    dedupe: ["vue", "vue-router"],
    // Read the contract from source so the app needs no package build.
    alias: {
      "@loadsheet/schema/helpers": fileURLToPath(
        new URL("../../packages/schema/src/helpers.ts", import.meta.url),
      ),
      "@loadsheet/schema/report": VIRTUAL_DIRECT_REPORT,
      "@loadsheet/schema": fileURLToPath(
        new URL("../../packages/schema/src/index.ts", import.meta.url),
      ),
      "@loadsheet/core/pack": fileURLToPath(
        new URL("../../packages/core/src/pack.ts", import.meta.url),
      ),
      "@loadsheet/core/queries": fileURLToPath(
        new URL("../../packages/core/src/queries-entry.ts", import.meta.url),
      ),
      "@loadsheet/core/report": fileURLToPath(
        new URL("../../packages/core/src/report-entry.ts", import.meta.url),
      ),
      "@loadsheet/core/setup": fileURLToPath(
        new URL("../../packages/core/src/setup.ts", import.meta.url),
      ),
      "@loadsheet/core": fileURLToPath(
        new URL("../../packages/core/src/index.ts", import.meta.url),
      ),
    },
  },
  // Assets inline as data URIs and the CSS stays one sheet, so singleFile leaves nothing behind in assets/.
  // modulePreload must be off: singleFile inlines the sole entry chunk before Vite rewrites __VITE_PRELOAD__.
  build: {
    assetsInlineLimit: 1_000_000,
    cssCodeSplit: false,
    modulePreload: false,
    rolldownOptions: { output: { codeSplitting: false } },
  },
});
