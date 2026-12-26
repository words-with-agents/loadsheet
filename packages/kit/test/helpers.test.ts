import { expect, it } from "vite-plus/test";
import { memoryFiles, threadTitle, TITLE_CHARS } from "../src/helpers.ts";

it("keeps a short title and counts whole code points when trimming a long one", () => {
  expect(threadTitle("  hello\n world  ")).toBe("hello world");
  const title = "🌱".repeat(TITLE_CHARS);
  expect(threadTitle(title)).toBe(title);
  expect(threadTitle(title + "!")).toBe("🌱".repeat(TITLE_CHARS - 1) + "…");
});

it("finds files and parent directories only at path boundaries", async () => {
  const files = memoryFiles({ "foobar/a/b.txt": "body", "other.txt": "" });
  for (const path of ["foobar", "foobar/a", "foobar/a/b.txt", "other.txt"]) {
    expect(await files.exists(path)).toBe(true);
  }
  for (const path of ["foo", "foobar/", "foobar/a/b", "other.txt/a", ""]) {
    expect(await files.exists(path)).toBe(false);
  }
  expect(await files.text("foobar/a")).toBeUndefined();
});
