import { expect, it } from "vite-plus/test";
import { scanMarkdown } from "../src/markdown.ts";

it("excludes fenced examples in sibling numbered items and resumes scanning prose", () => {
  const result = scanMarkdown("1. Intro\n2. ~~~md\n   [fake](fake.md)\n   ~~~\n   [real](real.md)");
  expect([...result.destinations]).toEqual(["real.md"]);
  expect(result.prose).not.toContain("fake");
  expect(result.prose).toContain("real");
  expect(scanMarkdown("Intro\n2. ~~~md\n   [real](real.md)").destinations.has("real.md")).toBe(
    true,
  );
});

it("skips raw HTML blocks when extracting links", () => {
  const result = scanMarkdown(
    "<pre>\n[fake](fake.md)\n</pre>\n[real](real.md)\n<div>\n[hidden](hidden.md)\n</div>\n\n[next](next.md)",
  );
  expect([...result.destinations]).toEqual(["real.md", "next.md"]);
});

it("resolves consecutive definitions and preserves trailing inline content", () => {
  const definitions = Array.from({ length: 2000 }, (_, i) => `  [ref${i}]: ${i}.md`);
  const result = scanMarkdown(
    [...definitions, "[last]:", "  last.md", "[ref0] [ref1999] [last]"].join("\n"),
  );
  expect([...result.destinations]).toEqual(["0.md", "1999.md", "last.md"]);
});

it("counts the remaining tab columns as indentation after each block quote marker", () => {
  const source = ">\t  [first](one.md)\n>\t  [next](two.md)\n>\t [real](real.md)";
  const { prose, destinations } = scanMarkdown(source);
  expect(prose).toBe(">\t\n>\t\n>\t [real](real.md)");
  expect([...destinations]).toEqual(["real.md"]);
  expect(scanMarkdown(source, false).prose).toBe(prose);
});
