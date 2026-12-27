import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  isRecord,
  memoryFiles,
  requestHours,
  setSyncSha256,
  sha256,
  threadTitle,
  TITLE_CHARS,
} from "../src/helpers.ts";
import * as root from "../src/index.ts";
import * as primitives from "../src/primitives.ts";
import * as filesSubpath from "../src/node/files.ts";
import * as nodeSubpath from "../src/node/index.ts";

it("keeps a short title and counts whole code points when trimming a long one", () => {
  expect(threadTitle("  hello\n world  ")).toBe("hello world");
  const title = "🌱".repeat(TITLE_CHARS);
  expect(threadTitle(title)).toBe(title);
  expect(threadTitle(title + "!")).toBe("🌱".repeat(TITLE_CHARS - 1) + "…");
});

it("collapses whitespace and truncates clean and mixed titles at the same boundary", () => {
  const edge = "a".repeat(TITLE_CHARS - 2);
  for (const part of [
    "",
    " ",
    "  ",
    "\t",
    "\r\n",
    "\v\f",
    "\0",
    "\x7f",
    "\u00a0",
    "\u2028",
    "\ufeff",
    "🌊",
    "é",
  ]) {
    for (const value of [
      part,
      `${part}two words${part}`,
      `${edge}${part}xy`,
      `${edge} ${part}xyz`,
    ]) {
      const title = value.replace(/\s+/gu, " ").trim();
      const chars = Array.from(title);
      const expected =
        chars.length > TITLE_CHARS
          ? `${chars
              .slice(0, TITLE_CHARS - 1)
              .join("")
              .trimEnd()}…`
          : title || undefined;
      expect(threadTitle(value)).toBe(expected);
    }
  }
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

it("computes sha256 matching node:crypto across empty, ASCII, UTF-8 and concurrent calls", async () => {
  const inputs = [
    "",
    "hello world",
    "🌱 café 日本語",
    ...Array.from({ length: 64 }, (_, i) => `item-${i}`),
  ];
  const actual = await Promise.all(inputs.map((text) => sha256(text)));
  const expected = inputs.map((text) => NodeCrypto.createHash("sha256").update(text).digest("hex"));
  expect(actual).toEqual(expected);
});

it("splits requestHours across same-hour, exact hour, midnight, year and multi-hour boundaries", () => {
  const ref = (time: number, thread: "main" | "subagent", activeSeconds = 0) => {
    const HOUR_MS = 3_600_000;
    const hourOf = (ms: number) => {
      const date = new Date(ms);
      return { day: date.toISOString().slice(0, 10), hour: date.getUTCHours() };
    };
    let own: Record<string, unknown> = { type: "usage-hour", ...hourOf(time), thread, requests: 1 };
    const before: Record<string, unknown>[] = [];
    let end = time;
    let left = activeSeconds;
    while (left > 0) {
      const start = Math.floor((end - 1) / HOUR_MS) * HOUR_MS;
      const seconds = Math.min(left, Math.max(1, Math.round((end - start) / 1000)));
      const at = hourOf(start);
      if (own.day === at.day && own.hour === at.hour) own = { ...own, activeSeconds: seconds };
      else before.push({ type: "usage-hour", ...at, thread, activeSeconds: seconds });
      left -= seconds;
      end = start;
    }
    return [own, ...before];
  };

  const cases: [number, "main" | "subagent", number][] = [
    [Date.parse("2026-11-10T11:30:00.000Z"), "main", 0],
    [Date.parse("2026-11-10T11:30:00.000Z"), "main", 120],
    [Date.parse("2026-11-10T11:00:00.000Z"), "main", 60],
    [Date.parse("2026-11-10T11:00:00.000Z") + 0.5, "main", 60],
    [Date.parse("2026-11-10T11:00:00.200Z"), "main", 1],
    [Date.parse("2026-11-10T11:00:00.200Z"), "main", 5],
    [Date.parse("2026-11-10T11:00:30.000Z"), "main", 300],
    [Date.parse("2026-11-11T00:00:00.000Z"), "subagent", 90],
    [Date.parse("2026-11-11T00:01:00.000Z"), "subagent", 120],
    [Date.parse("2027-01-01T00:00:10.000Z"), "main", 7500],
  ];
  for (const [time, thread, activeSeconds] of cases) {
    expect(requestHours(time, thread, activeSeconds)).toEqual(ref(time, thread, activeSeconds));
  }
});

describe("@loadsheet/kit subpaths and sync sha256 hook", () => {
  const dist = NodePath.join(import.meta.dirname, "../dist");
  const closure = (entry: string, seen = new Set<string>()): string[] => {
    if (seen.has(entry)) return [];
    seen.add(entry);
    const code = NodeFS.readFileSync(NodePath.join(dist, entry), "utf8");
    const out = [code];
    for (const match of code.matchAll(/(?:import|export)[^;]*?from\s+["']\.\/([^"']+)["']/gu)) {
      out.push(...closure(match[1]!, seen));
    }
    return out;
  };

  it("exports browser-safe primitives matching @loadsheet/kit root", () => {
    expect(primitives.isRecord).toBe(root.isRecord);
    expect(primitives.isRecord).toBe(isRecord);
    expect(primitives.once).toBe(root.once);
    expect(primitives.sha256).toBe(root.sha256);
    expect(primitives.sha256).toBe(sha256);

    const combined = closure("primitives.mjs").join("\n");
    expect(combined).not.toContain("node:");
    expect(combined).not.toContain("whohosts");
    expect(combined).not.toContain("valibot");
    expect(combined).not.toContain("readMessages");
  });

  it("exports files helpers matching @loadsheet/kit/node without pulling scan or messages", () => {
    expect(filesSubpath.dirFiles).toBe(nodeSubpath.dirFiles);
    expect(filesSubpath.diskReads).toBe(nodeSubpath.diskReads);
    expect(filesSubpath.onDisk).toBe(nodeSubpath.onDisk);
    expect(filesSubpath.MAX_FILE_BYTES).toBe(nodeSubpath.MAX_FILE_BYTES);
    expect(filesSubpath.defaultCacheDir).toBe(nodeSubpath.defaultCacheDir);

    const combined = closure("files.mjs").join("\n");
    expect(combined).not.toContain("scanMachine");
    expect(combined).not.toContain("readMessages");
    expect(combined).not.toContain("whohosts");
    expect(combined).not.toContain("valibot");
  });

  it("matches WebCrypto SHA-256 identically with and without the sync node:crypto hook", async () => {
    const inputs = [
      "",
      "hello world",
      "🌱 café 日本語",
      "x".repeat(16 * 1024),
      ...Array.from({ length: 16 }, (_, i) => `chunk-${i}-${"a".repeat(i * 137)}`),
    ];
    try {
      setSyncSha256(undefined);
      const webCrypto = await Promise.all(inputs.map((text) => sha256(text)));

      setSyncSha256((text) => NodeCrypto.hash("sha256", text, "hex"));
      const syncHook = await Promise.all(inputs.map((text) => sha256(text)));

      const expected = inputs.map((text) =>
        NodeCrypto.createHash("sha256").update(text).digest("hex"),
      );
      expect(webCrypto).toEqual(expected);
      expect(syncHook).toEqual(expected);
    } finally {
      setSyncSha256((text) => NodeCrypto.hash("sha256", text, "hex"));
    }
  });
});
