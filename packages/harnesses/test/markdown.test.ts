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

it("handles pathological unmatched brackets and images with trailing links linearly", () => {
  const links = Array.from({ length: 500 }, (_, i) => `[a${i}](u${i}.md)`).join(" ");
  const brackets = scanMarkdown("[".repeat(5000) + links);
  expect(brackets.destinations.size).toBe(500);
  expect(brackets.destinations.has("u0.md")).toBe(true);
  expect(brackets.destinations.has("u499.md")).toBe(true);

  const images = scanMarkdown("![".repeat(5000) + links);
  expect(images.destinations.size).toBe(500);

  // An inner link deactivates an outer link opener, while an image inside a link keeps both.
  const nested = scanMarkdown("[outer [inner](inner.md)](outer.md) [![img](img.png)](wrap.md)");
  expect([...nested.destinations]).toEqual(["inner.md", "img.png", "wrap.md"]);
});

it("matches LF, CRLF and bare CR line endings identically", () => {
  const lf = [
    "# Heading",
    "",
    "Plain paragraph with `inline code` and [link](a.md) plus [ref][r].",
    "",
    "```ts",
    "const x = [fake](fake.md);",
    "```",
    "",
    "Setext",
    "------",
    "",
    "[r]: ref.md",
    "",
  ].join("\n");
  const expected = scanMarkdown(lf);
  for (const eol of ["\r\n", "\r"]) {
    const variant = scanMarkdown(lf.replaceAll("\n", eol));
    expect([...variant.destinations]).toEqual([...expected.destinations]);
    expect(variant.prose.replaceAll("\r\n", "\n").replaceAll("\r", "\n")).toBe(expected.prose);
  }
});

it("handles reference and shortcut links with and without definitions", () => {
  const withoutDefs = scanMarkdown("No defs: [foo][bar] [baz] [] [ok](real.md) `code`");
  expect([...withoutDefs.destinations]).toEqual(["real.md"]);
  expect(withoutDefs.prose).not.toContain("code");

  const withDefs = scanMarkdown(
    "[a]: a.md\n[b]: b.md\n[c]: c.md\n\n[x][a] [b][] [c] [missing][nope] [also-missing]",
  );
  expect([...withDefs.destinations]).toEqual(["a.md", "b.md", "c.md"]);

  // Plain prose without ticks or brackets and inline-code-only prose without HTML/escapes.
  expect(scanMarkdown("Just plain prose.\nSecond line.").prose).toBe(
    "Just plain prose.\nSecond line.",
  );
  expect(scanMarkdown("Only `code` and ``more `code` `` here.", false).prose).toBe(
    "Only   and   here.",
  );
});

it("scans large tables, unclosed HTML comments, and distinct backtick runs linearly", () => {
  // Multi-line table with thousands of inline code spans (addCodeRange monotone cursor).
  const table = Array.from({ length: 5000 }, (_, i) => `| \`k${i}\` | \`v${i}\` |`).join("\n");
  const tTable = performance.now();
  const tableRes = scanMarkdown(table, true);
  expect(performance.now() - tTable).toBeLessThan(200);
  expect(tableRes.prose.split("\n")[0]).toBe("|   |   |");
  expect(tableRes.prose.split("\n").at(-1)).toBe("|   |   |");

  // Multi-line code spans crossing segments keep exact prose boundaries.
  expect(scanMarkdown("a\n`b\nc`\n`d`\ne\n`f\ng\nh`", true).prose).toBe("a\n \n\n \ne\n \n\n");

  // Unclosed HTML comments do not rescan to EOF per comment.
  const comments = `\`x\` ${"<!-- ".repeat(10_000)}`;
  const tComments = performance.now();
  const commentRes = scanMarkdown(comments, true);
  expect(performance.now() - tComments).toBeLessThan(200);
  expect(commentRes.prose).toBe(`  ${"<!-- ".repeat(10_000)}`);
  expect(scanMarkdown("x <!-- ok --> `a` <!-- unclosed <!-- again", true).prose).toBe(
    "x <!-- ok -->   <!-- unclosed <!-- again",
  );

  // Distinct unmatched backtick runs build the lazy tick index once.
  const ticks = Array.from({ length: 400 }, (_, i) => `${"`".repeat(i + 1)}a`).join(" ");
  const tTicks = performance.now();
  const tickRes = scanMarkdown(ticks, false);
  expect(performance.now() - tTicks).toBeLessThan(200);
  expect(tickRes.prose).toBe(ticks);

  // Mixed unmatched, matched, and escaped backticks after tick index is built.
  expect(scanMarkdown("`unmatched ``matched`` ```unmatched ````matched```` `", true).prose).toBe(
    " ",
  );
  expect(scanMarkdown("`unmatched \\```x``", true).prose).toBe("`unmatched \\` ");
});

it("handles plain-start paragraphs, quotes/parens/dots, and definition-only blocks accurately", () => {
  const source = [
    "Alpha paragraph",
    '"Quoted start" and (paren start) and .dot start',
    "'Single quoted' and [inline](a.md) plus [ref][r]",
    "",
    "No ticks or brackets in this whole block.",
    "Still plain prose on line two.",
    "",
    "  [r]: b.md",
    "[unused]: c.md",
    "",
    "> Quote line",
    ">   [quoted](q.md)",
  ].join("\n");
  const res = scanMarkdown(source, true);
  expect([...res.destinations]).toEqual(["a.md", "b.md", "q.md"]);
  expect(res.prose).toBe(source);
});

it("finds sparse inline markers after many plain paragraphs", () => {
  const source = "a\n\n".repeat(50000) + "[x](a.md) `code`";
  const result = scanMarkdown(source, true);
  expect([...result.destinations]).toEqual(["a.md"]);
  expect(result.prose.endsWith("[x](a.md)  ")).toBe(true);
});
