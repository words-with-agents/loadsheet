import { expect, it } from "vite-plus/test";
import { threadTitle, TITLE_CHARS } from "../src/helpers.ts";

it("keeps a short title and counts whole code points when trimming a long one", () => {
  expect(threadTitle("  hello\n world  ")).toBe("hello world");
  const title = "🌱".repeat(TITLE_CHARS);
  expect(threadTitle(title)).toBe(title);
  expect(threadTitle(title + "!")).toBe("🌱".repeat(TITLE_CHARS - 1) + "…");
});
