import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite-plus";

const UI_SDK_LAYER = "@layer ui-sdk{";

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
    const kept = splitSelectors(prelude).filter((selector) => {
      const slots = [...selector.matchAll(/\[data-slot=["']?([a-z0-9-]+)["']?\]/g)];
      return !slots.length || slots.some((match) => keepSlot(match[1]));
    });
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
    generateBundle(_, bundle) {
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
        for (const match of file.code.matchAll(/\[data-slot\^?=["'`]?([a-z0-9-]+)["'`]?\]/g))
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
      page.source = html;
    },
  };
}

export default defineConfig({
  // Relative paths, so the page works from whatever folder `loadsheet build` copies it into.
  base: "./",
  plugins: [vue(), singleFile()],
  resolve: {
    dedupe: ["vue", "vue-router"],
    // Read the contract from source so the app needs no package build.
    alias: {
      "@loadsheet/schema": fileURLToPath(
        new URL("../../packages/schema/src/index.ts", import.meta.url),
      ),
      "@loadsheet/core": fileURLToPath(
        new URL("../../packages/core/src/index.ts", import.meta.url),
      ),
    },
  },
  // Assets inline as data URIs and the CSS stays one sheet, so singleFile leaves nothing behind in assets/.
  build: {
    assetsInlineLimit: 1_000_000,
    cssCodeSplit: false,
    rolldownOptions: { output: { codeSplitting: false } },
  },
});
