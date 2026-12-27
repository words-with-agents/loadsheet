import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

describe("the built single-file page", () => {
  it("inlines assets with zero unresolved __VITE_PRELOAD__, schema prose or valibot", () => {
    // CI restores package artifacts, including the Brotli-compressed page shipped by the CLI.
    const page = new URL("../../../packages/loadsheet/dist/web/index.html.br", import.meta.url);
    const html = brotliDecompressSync(readFileSync(page)).toString("utf8");
    expect(html).toContain('<script type="module">');
    expect(html).toContain("<style>");
    expect(html).not.toContain("__VITE_PRELOAD__");
    expect(html).not.toContain("One installed piece of context found on disk");
    expect(html).not.toContain("What loadsheet found: one sheet per harness");
    expect(html).not.toContain("User config file. Every field is optional.");
    expect(html).not.toContain("Invalid type: Expected");
    expect(html).not.toContain("loose_object");
    expect(html).not.toContain("getReportSchema");
  });
});
