import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

describe("the built single-file page", () => {
  it("inlines assets with zero unresolved __VITE_PRELOAD__ references or schema prose", () => {
    const html = readFileSync(new URL("../dist/index.html", import.meta.url), "utf8");
    expect(html).toContain('<script type="module">');
    expect(html).toContain("<style>");
    expect(html).not.toContain("__VITE_PRELOAD__");
    expect(html).not.toContain("One installed piece of context found on disk");
    expect(html).not.toContain("What loadsheet found: one sheet per harness");
    expect(html).not.toContain("User config file. Every field is optional.");
  });
});
