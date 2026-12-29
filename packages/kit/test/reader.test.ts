import { deepStrictEqual } from "node:assert";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  lineGate,
  listTranscriptFiles,
  readTranscript,
  statSidecars,
  type LineFormat,
  type ReadOptions,
  type ReadPosition,
} from "../src/node/index.ts";
import { classifyZstdBuffer } from "../src/node/zstd.ts";

interface Entry {
  n: number;
  text: string;
  seq: number;
}

// A running counter in State, so a resume that loses or doubles state shows in `seq`.
const counting: LineFormat<{ count: number }, Entry> = {
  markers: ['"k":"rec"', '"k":"rèc"'],
  initial: () => ({ count: 0 }),
  parse(line, state) {
    let value: { n?: unknown; text?: unknown };
    try {
      value = JSON.parse(line);
    } catch {
      return [];
    }
    if (typeof value.n !== "number" || typeof value.text !== "string") return [];
    state.count += 1;
    return [{ n: value.n, text: value.text, seq: state.count }];
  },
};

// mulberry32: seeded, so a failing split reproduces from the seed in the test name.
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = ["a", "b", " ", "é", "日本", "🙂", '"', "\\", "\t", "ß"];

function generate(seed: number, lines: number, longLine: number): Buffer {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const text = (length: number) => Array.from({ length }, () => pick(ALPHABET)).join("");
  let out = "";
  for (let n = 0; n < lines; n += 1) {
    const roll = next();
    const line =
      roll < 0.2
        ? JSON.stringify({ k: "noise", text: text(8) })
        : roll < 0.3
          ? JSON.stringify({ k: "rèc", n, text: text(longLine) })
          : JSON.stringify({ k: "rec", n, text: text(1 + Math.floor(next() * 12)) });
    const last = n === lines - 1;
    out += line + (last && next() < 0.5 ? "" : pick(["\n", "\r\n"]));
  }
  return Buffer.from(out);
}

let dir: string;
beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-reader-"));
});
afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

async function read(
  path: string,
  resumeFrom?: ReadPosition,
  options?: ReadOptions,
): Promise<NonNullable<Awaited<ReturnType<typeof readTranscript<{ count: number }, Entry>>>>> {
  const result = await readTranscript(path, counting, resumeFrom, options);
  expect(result).not.toBeNull();
  return result!;
}

// Each split sequence grows its own file. All sequences share the same whole-file read.
async function expectResumeMatchesFull(content: Buffer, cases: number[][], options: ReadOptions) {
  const whole = NodePath.join(dir, "whole.jsonl");
  await NodeFSP.writeFile(whole, content);
  const full = await read(whole, undefined, options);

  async function check(splits: number[], index: number) {
    const path = NodePath.join(dir, `split-${index}.jsonl`);
    let written = 0;
    let position: ReadPosition | undefined;
    const records: Entry[] = [];
    let skipped = 0;
    let last = full;
    for (const split of [...splits, content.length]) {
      const bytes = content.subarray(written, split);
      if (position === undefined) await NodeFSP.writeFile(path, bytes);
      else await NodeFSP.appendFile(path, bytes);
      written = split;
      // A cache round-trips the position through JSON.
      const resumeFrom = position && (JSON.parse(JSON.stringify(position)) as ReadPosition);
      last = await read(path, resumeFrom, options);
      if (position !== undefined && position.offset > 0) expect(last.resumed).toBe(true);
      records.push(...last.records);
      skipped += last.skippedLines;
      position = last.position;
    }
    expect(records).toEqual(full.records);
    expect(last.tail).toEqual(full.tail);
    expect(last.position).toEqual(full.position);
    expect(skipped).toBe(full.skippedLines);
  }

  for (let start = 0; start < cases.length; start += 16) {
    await Promise.all(cases.slice(start, start + 16).map(check));
  }
}

describe("resume property", () => {
  it.each([1, 2, 3])(
    "every split of a small transcript, seed %i",
    async (seed) => {
      const content = generate(seed, 8, 40);
      const options = { chunkBytes: 16, maxLineBytes: 90 };
      const cases = Array.from({ length: content.length + 1 }, (_, split) => [split]);
      await expectResumeMatchesFull(content, cases, options);
    },
    60_000,
  );

  it.each([11, 12, 13])(
    "random splits of a larger transcript, seed %i",
    async (seed) => {
      const content = generate(seed, 600, 700);
      const next = random(seed * 7919);
      const options = { chunkBytes: 1024, maxLineBytes: 1500 };
      const cases = Array.from({ length: 25 }, () =>
        Array.from({ length: 1 + Math.floor(next() * 3) }, () =>
          Math.floor(next() * content.length),
        ).sort((a, b) => a - b),
      );
      await expectResumeMatchesFull(content, cases, options);
    },
    60_000,
  );

  it("the generated transcripts exercise what the property claims to cover", () => {
    const small = generate(1, 8, 40).toString("utf8").split("\n");
    expect(Math.max(...small.map((line) => Buffer.byteLength(line)))).toBeGreaterThan(90);
    const content = generate(11, 600, 700);
    const text = content.toString("utf8");
    expect(text).toContain("\r\n");
    expect(text).toContain('"k":"noise"');
    expect(text).toMatch(/[日本🙂é]/u);
    const longest = Math.max(...text.split("\n").map((line) => Buffer.byteLength(line)));
    expect(longest).toBeGreaterThan(1500);
  });
});

describe("reading modes", () => {
  const line = (n: number, text = "x") => JSON.stringify({ k: "rec", n, text }) + "\n";

  it.each([4, 5])(
    "gives the same result for any chunk size, async or sync, seed %i",
    async (seed) => {
      const path = NodePath.join(dir, "t.jsonl");
      const content = generate(seed, 200, 300);
      await NodeFSP.writeFile(path, content);
      const expected = await read(path, undefined, { maxLineBytes: 600 });
      expect(expected.records.length).toBeGreaterThan(100);
      expect(expected.skippedLines).toBeGreaterThan(0);

      // Tiny async chunks cost a round trip per read. Keep the final line, including its ending.
      const small = NodePath.join(dir, "small.jsonl");
      const lines = content.toString().split(/(?<=\n)/u);
      await NodeFSP.writeFile(small, [...lines.slice(0, 39), lines.at(-1)!].join(""));
      const short = await read(small, undefined, { maxLineBytes: 600 });
      expect(short.skippedLines).toBeGreaterThan(0);
      expect(short.tail.length).toBe(expected.tail.length);

      await Promise.all(
        [1, 2, 3, 7, 13, 64, 1021, 1 << 20].flatMap((chunkBytes) =>
          [false, true].map(async (sync) => {
            const tiny = !sync && chunkBytes <= 7;
            const result = await read(tiny ? small : path, undefined, {
              maxLineBytes: 600,
              chunkBytes,
              sync,
            });
            expect(result, `chunkBytes ${chunkBytes}, sync ${sync}`).toEqual(
              tiny ? short : expected,
            );
          }),
        ),
      );
    },
  );

  it.each([false, true])("parses a line many chunks long, sync %s", async (sync) => {
    const path = NodePath.join(dir, "t.jsonl");
    const long = "日本".repeat(3000);
    await NodeFSP.writeFile(path, line(1) + line(2, long) + line(3) + line(4, long).trimEnd());
    const result = await read(path, undefined, { chunkBytes: 64, sync });
    expect(result.records.map((entry) => [entry.n, entry.text.length])).toEqual([
      [1, 1],
      [2, long.length],
      [3, 1],
    ]);
    expect(result.tail.map((entry) => [entry.n, entry.text.length])).toEqual([[4, long.length]]);
  });

  it.each([1, 2])(
    "resumes from a position in sync mode as in async mode, seed %i",
    async (seed) => {
      const content = generate(seed, 8, 40);
      const cases = Array.from({ length: Math.floor(content.length / 3) + 1 }, (_, i) => [i * 3]);
      await expectResumeMatchesFull(content, cases, {
        chunkBytes: 16,
        maxLineBytes: 90,
        sync: true,
      });
    },
    60_000,
  );

  it("resumes in one mode from a position read in the other", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    await NodeFSP.writeFile(path, line(1) + line(2));
    const first = await read(path, undefined, { sync: true });
    await NodeFSP.appendFile(path, line(3));
    const second = await read(path, first.position);
    expect(second.resumed).toBe(true);
    expect(second.records).toEqual([{ n: 3, text: "x", seq: 3 }]);
    await NodeFSP.appendFile(path, line(4));
    const third = await read(path, second.position, { sync: true });
    expect(third.resumed).toBe(true);
    expect(third.records).toEqual([{ n: 4, text: "x", seq: 4 }]);
  });

  it.each([false, true])(
    "calls skip before the marker test and decoding, sync %s",
    async (sync) => {
      const path = NodePath.join(dir, "t.jsonl");
      // A marked line that is neither UTF-8 nor JSON: parse would see U+FFFD and fail if it got there.
      const broken = Buffer.concat([
        Buffer.from('{"k":"rec","n":9,"text":"SKIP'),
        Buffer.from([0xff, 0xfe, 0xc3]),
        Buffer.from("\r\n"),
      ]);
      const content = Buffer.concat([
        Buffer.from(line(1)),
        broken,
        Buffer.from('{"k":"other"}\n' + line(2) + line(3, "SKIP").trimEnd()),
      ]);
      await NodeFSP.writeFile(path, content);
      const seen: { length: number; head: string; tail: string }[] = [];
      const parsed: string[] = [];
      const format: LineFormat<{ count: number }, Entry> = {
        ...counting,
        skip(bytes, state) {
          expect(state.count).toBeLessThan(3);
          seen.push({
            length: bytes.length,
            head: bytes.slice(0, 5),
            tail: bytes.slice(bytes.length - 3),
          });
          return bytes.includes("SKIP");
        },
        parse(raw, state) {
          parsed.push(raw);
          if (raw.includes("\uFFFD")) throw new Error("a skipped line was decoded");
          return counting.parse(raw, state);
        },
      };
      const result = await readTranscript(path, format, undefined, { chunkBytes: 5, sync });
      expect(result).not.toBeNull();
      expect(result!.records.map((entry) => [entry.n, entry.seq])).toEqual([
        [1, 1],
        [2, 2],
      ]);
      expect(result!.tail).toEqual([]);
      // Every line reaches skip, marked or not, without its carriage return.
      expect(seen.map((entry) => entry.length)).toEqual([
        Buffer.byteLength(line(1)) - 1,
        broken.length - 2,
        13,
        Buffer.byteLength(line(2)) - 1,
        Buffer.byteLength(line(3, "SKIP")) - 1,
      ]);
      expect(seen[1]).toEqual({ length: broken.length - 2, head: '{"k":', tail: "\xff\xfe\xc3" });
      expect(parsed).toEqual([line(1).trimEnd(), line(2).trimEnd()]);
      // A skipped line still moves the position past it.
      expect(result!.position.offset).toBe(content.length - Buffer.byteLength(line(3, "SKIP")) + 1);
      expect(result!.position.state).toEqual({ count: 2 });
    },
  );

  it.each([false, true])(
    "reads a kept line with quick and parses it only when quick gives no answer, sync %s",
    async (sync) => {
      const path = NodePath.join(dir, "t.jsonl");
      const content =
        line(1, "QUICK") +
        line(2, "SKIP QUICK") +
        '{"k":"other","text":"QUICK"}\r\n' +
        line(3) +
        line(4, "QUICK").replace("\n", "\r\n") +
        line(5, "QUICK").trimEnd();
      await NodeFSP.writeFile(path, content);
      const quick: string[] = [];
      const parsed: number[] = [];
      const format: LineFormat<{ count: number }, Entry> = {
        ...counting,
        skip: (bytes) => bytes.includes("SKIP"),
        quick(bytes, state) {
          quick.push(bytes.slice(0));
          if (!bytes.includes("QUICK")) return undefined;
          state.count += 1;
          return [{ n: -1, text: "quick", seq: state.count }];
        },
        parse(raw, state) {
          const records = counting.parse(raw, state);
          parsed.push(...records.map((entry) => entry.n));
          return records;
        },
      };
      const result = await readTranscript(path, format, undefined, { chunkBytes: 7, sync });
      expect(result!.records.map((entry) => [entry.n, entry.seq])).toEqual([
        [-1, 1],
        [3, 2],
        [-1, 3],
      ]);
      // Only marked lines that skip kept reach quick, without their carriage return; the
      // unfinished last line is parsed on a copy of the state.
      expect(quick).toEqual([line(1, "QUICK"), line(3), line(4, "QUICK")].map((l) => l.trimEnd()));
      expect(parsed).toEqual([3, 5]);
      expect(result!.tail).toEqual([{ n: 5, text: "QUICK", seq: 4 }]);
      expect(result!.position.state).toEqual({ count: 3 });
    },
  );
});

describe("readTranscript", () => {
  const line = (n: number, text = "x") => JSON.stringify({ k: "rec", n, text }) + "\n";

  it.each(["compact", "grow"])(
    "wipes every written byte when the window must %s before EOF",
    async (mode) => {
      // A reader with no spare window yet: one another test grew would have room for this file.
      vi.resetModules();
      const { readTranscript } = await import("../src/node/reader.ts");
      const path = NodePath.join(dir, "t.jsonl");
      // Fill the first window. The final read moves the tail, then returns zero bytes.
      const chunkBytes = 1 << 20;
      const input = Buffer.alloc(4 * chunkBytes, 120);
      input[mode === "compact" ? input.length - 5 : 1] = 10;
      await NodeFSP.writeFile(path, input);
      const lines: Uint8Array[] = [];
      const result = await readTranscript(
        path,
        {
          ...counting,
          skip({ bytes }) {
            lines.push(bytes);
            return true;
          },
        },
        undefined,
        { chunkBytes, wipe: true },
      );
      expect(result).not.toBeNull();
      expect(lines).toHaveLength(2);
      const [first, tail] = lines;
      expect(first!.buffer === tail!.buffer).toBe(mode === "compact");
      expect(new Uint8Array(first!.buffer).every((byte) => byte === 0)).toBe(true);
      expect(tail!.every((byte) => byte === 0)).toBe(true);
    },
  );

  it("wipes the whole read even if parsing the first line fails", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    const input = line(1) + line(2);
    await NodeFSP.writeFile(path, input);
    let written: Uint8Array | undefined;
    const result = await readTranscript(
      path,
      {
        ...counting,
        skip({ bytes }) {
          written = new Uint8Array(bytes.buffer, bytes.byteOffset, input.length);
          throw new Error("failed parse");
        },
      },
      undefined,
      { sync: true, wipe: true },
    );
    expect(result).toBeNull();
    expect(written?.every((byte) => byte === 0)).toBe(true);
  });

  it("reads every line up to the limit in one window, which the next read takes over", async () => {
    const paths = [NodePath.join(dir, "a.jsonl"), NodePath.join(dir, "b.jsonl")];
    const longest = "x".repeat(8 * 1024 * 1024 - 100);
    for (const path of paths) await NodeFSP.writeFile(path, line(1, longest) + line(2));
    const allocate = vi.spyOn(Buffer, "allocUnsafe");
    const windows: number[][] = [];
    try {
      for (const path of paths) {
        allocate.mockClear();
        expect((await read(path, undefined, { sync: true })).records).toHaveLength(2);
        windows.push(allocate.mock.calls.map(([bytes]) => bytes).filter((bytes) => bytes > 1e6));
      }
    } finally {
      allocate.mockRestore();
    }
    expect(Math.max(...windows[0]!)).toBeLessThanOrEqual((8 * 1024 + 256) * 1024);
    expect(windows[1]).toEqual([]);
  });

  it("outgrows one window at most for a long line", async () => {
    vi.resetModules();
    const fresh = await import("../src/node/reader.ts");
    const path = NodePath.join(dir, "t.jsonl");
    await NodeFSP.writeFile(path, line(1, "x".repeat(7 * 1024 * 1024)) + line(2));
    const allocate = vi.spyOn(Buffer, "allocUnsafe");
    try {
      const result = await fresh.readTranscript(path, counting, undefined, { sync: true });
      expect(result?.records).toHaveLength(2);
      expect(allocate.mock.calls.filter(([bytes]) => bytes > 1e6)).toHaveLength(2);
    } finally {
      allocate.mockRestore();
    }
  });

  it("hands complete lines' records over as it parses them, from the start again on a retry", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    await NodeFSP.writeFile(path, line(1));
    const { position } = await read(path);
    await NodeFSP.appendFile(path, line(2) + line(3) + line(4).trimEnd());
    const taken: number[][] = [];
    let failing = true;
    const result = await readTranscript(
      path,
      {
        ...counting,
        parse: (text, state) => {
          const entries = counting.parse(text, state);
          if (entries[0]?.n === 3 && failing) {
            expect(taken).toEqual([[2]]);
            failing = false;
            throw new Error("unreadable from here");
          }
          return entries;
        },
      },
      position,
      undefined,
      () => {
        const records: number[] = [];
        taken.push(records);
        return ({ n }) => records.push(n);
      },
    );
    expect(taken).toEqual([[2], [1, 2, 3]]);
    expect(result?.records).toEqual([]);
    expect(result?.tail.map(({ n }) => n)).toEqual([4]);
  });

  it("passes physical line indexes along with the place, including the tail", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    const place = { home: dir, env: {} };
    const format: LineFormat<null, { home: string | undefined; index: number | undefined }> = {
      markers: counting.markers,
      initial: () => null,
      parse: (_line, _state, currentPlace, _parentNames, index) => [
        { home: currentPlace?.home, index },
      ],
    };
    await NodeFSP.writeFile(path, line(1) + line(2, "x".repeat(128)) + line(3).trimEnd());
    const result = await readTranscript(path, format, undefined, { place, maxLineBytes: 64 });
    expect(result?.records).toEqual([{ home: dir, index: 0 }]);
    expect(result?.skippedLines).toBe(1);
    expect(result?.tail).toEqual([{ home: dir, index: 2 }]);
  });

  it("reads a file rewritten before the offset in full", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    await NodeFSP.writeFile(path, line(1) + line(2));
    const first = await read(path);
    await NodeFSP.writeFile(path, line(1, "y") + line(2) + line(3));
    const second = await read(path, first.position);
    expect(second.resumed).toBe(false);
    expect(second.records.map((entry) => [entry.n, entry.seq])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
  });

  it("reads in full a file that grew after a rewrite further back than the old guard", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    const long = line(2, "x".repeat(128));
    await NodeFSP.writeFile(path, line(1) + long);
    const first = await read(path);
    await NodeFSP.writeFile(path, line(1, "y") + long + line(3));
    const second = await read(path, first.position);
    expect(second.resumed).toBe(false);
    expect(second.records.map((entry) => [entry.n, entry.text.length, entry.seq])).toEqual([
      [1, 1, 1],
      [2, 128, 2],
      [3, 1, 3],
    ]);
    expect(second.records[0]!.text).toBe("y");
  });

  it("streams a file that grew since listing and resumes a split UTF-8 character", async () => {
    vi.resetModules();
    const fresh = await import("../src/node/reader.ts");
    const path = NodePath.join(dir, "growing.jsonl");
    const row = line(1, "x".repeat(4096));
    const last = Buffer.from(line(2, "🙂"));
    const cut = last.indexOf("🙂") + 2;
    const body = Buffer.concat([Buffer.from(row.repeat(300)), last.subarray(0, cut)]);
    await NodeFSP.writeFile(path, body);
    let largest = 0;
    const partial = await fresh.readTranscript(
      path,
      {
        ...counting,
        skip(line) {
          largest = Math.max(largest, line.bytes.buffer.byteLength);
          return false;
        },
      },
      undefined,
      { size: row.length },
    );
    expect(partial?.records).toHaveLength(300);
    expect(partial?.tail).toEqual([]);
    expect(largest).toBeLessThan(body.length);
    await NodeFSP.appendFile(path, last.subarray(cut));
    const resumed = await read(path, partial?.position);
    expect(resumed.resumed).toBe(true);
    expect(resumed.records).toEqual([{ n: 2, text: "🙂", seq: 301 }]);
  });

  it("reads a truncated file in full", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    await NodeFSP.writeFile(path, line(1) + line(2));
    const first = await read(path);
    await NodeFSP.writeFile(path, line(1));
    const second = await read(path, first.position);
    expect(second.resumed).toBe(false);
    expect(second.records.map((entry) => entry.n)).toEqual([1]);
  });

  it("resumes an appended file and parses only the new lines", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    await NodeFSP.writeFile(path, line(1) + line(2));
    const first = await read(path);
    await NodeFSP.appendFile(path, line(3));
    const second = await read(path, first.position);
    expect(second.resumed).toBe(true);
    expect(second.records).toEqual([{ n: 3, text: "x", seq: 3 }]);
  });

  it("reports an unterminated line in tail and counts it once after it is completed", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    const third = Buffer.from(line(3, "工具").trimEnd());
    const split = third.indexOf(Buffer.from("工")) + 1;
    await NodeFSP.writeFile(path, Buffer.concat([Buffer.from(line(1)), third.subarray(0, split)]));
    const partial = await read(path);
    expect(partial.records.map((entry) => entry.n)).toEqual([1]);
    expect(partial.tail).toEqual([]);
    expect(partial.position.offset).toBe(Buffer.byteLength(line(1)));

    await NodeFSP.appendFile(path, third.subarray(split));
    const whole = await read(path, partial.position);
    expect(whole.records).toEqual([]);
    expect(whole.tail).toEqual([{ n: 3, text: "工具", seq: 2 }]);
    expect(whole.position).toEqual(partial.position);

    await NodeFSP.appendFile(path, "\r\n" + line(4));
    const done = await read(path, whole.position);
    expect(done.records.map((entry) => [entry.n, entry.seq])).toEqual([
      [3, 2],
      [4, 3],
    ]);
    expect(done.tail).toEqual([]);
    expect(done.position.offset).toBe((await NodeFSP.stat(path)).size);
  });

  it("skips and counts an oversized line without corrupting its neighbours", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    const big = line(2, "z".repeat(5000));
    await NodeFSP.writeFile(path, line(1) + big + line(3) + big.trimEnd());
    const options = { maxLineBytes: 1000, chunkBytes: 64 };
    const result = await read(path, undefined, options);
    expect(result.records.map((entry) => [entry.n, entry.seq])).toEqual([
      [1, 1],
      [3, 2],
    ]);
    expect(result.skippedLines).toBe(1);
    expect(result.tail).toEqual([]);

    await NodeFSP.appendFile(path, "\n" + line(4));
    const resumed = await read(path, result.position, options);
    expect(resumed.skippedLines).toBe(1);
    expect(resumed.records.map((entry) => [entry.n, entry.seq])).toEqual([[4, 3]]);
  });

  it("skips lines without a marker before decoding them", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    await NodeFSP.writeFile(path, '{"k":"other","n":1,"text":"x"}\nnot json\n' + line(2));
    const seen: string[] = [];
    const format: LineFormat<{ count: number }, Entry> = {
      ...counting,
      parse(raw, state) {
        seen.push(raw);
        return counting.parse(raw, state);
      },
    };
    const result = await readTranscript(path, format);
    expect(seen).toEqual([line(2).trimEnd()]);
    expect(result?.records.map((entry) => entry.n)).toEqual([2]);
  });

  it("does not share state with a saved position", async () => {
    const path = NodePath.join(dir, "t.jsonl");
    await NodeFSP.writeFile(path, line(1));
    const first = await readTranscript(path, counting);
    const saved = first!.position.state;
    await NodeFSP.appendFile(path, line(2));
    await readTranscript(path, counting, first!.position);
    expect(saved).toEqual({ count: 1 });
  });

  it("reads a .jsonl.zst file in full each time", async () => {
    const plainPath = NodePath.join(dir, "t.jsonl");
    const path = NodePath.join(dir, "t.jsonl.zst");
    const content = line(1) + line(2, "日本") + line(3).trimEnd();
    await NodeFSP.writeFile(plainPath, content);
    await NodeFSP.writeFile(path, NodeZlib.zstdCompressSync(content));
    const plain = await read(plainPath);
    const first = await read(path);
    expect(first.records).toEqual(plain.records);
    expect(first.tail).toEqual(plain.tail);
    expect(first.resumed).toBe(false);
    expect(first.position.offset).toBe(0);

    await NodeFSP.writeFile(path, NodeZlib.zstdCompressSync(content + "\n" + line(4)));
    const second = await read(path, plain.position);
    expect(second.resumed).toBe(false);
    expect(second.records.map((entry) => entry.n)).toEqual([1, 2, 3, 4]);
  });

  it("reads every frame of a .jsonl.zst file, wherever a chunk ends", async () => {
    const path = NodePath.join(dir, "t.jsonl.zst");
    const frames = [line(1) + line(2), line(3, "日本"), line(4) + line(5)];
    const file = Buffer.concat(frames.map((frame) => NodeZlib.zstdCompressSync(frame)));
    await NodeFSP.writeFile(path, file);
    for (const chunkBytes of [file.length, 7, 1]) {
      const result = await readTranscript(path, counting, undefined, { chunkBytes });
      expect(result!.records.map((entry) => entry.n)).toEqual([1, 2, 3, 4, 5]);
    }

    for (const broken of [file.subarray(0, -3), Buffer.concat([file, Buffer.from("junk")])]) {
      await NodeFSP.writeFile(path, broken);
      expect(await readTranscript(path, counting)).toBeNull();
      expect(await readTranscript(path, counting, undefined, { chunkBytes: 7 })).toBeNull();
    }
  });

  it("reads a .jsonl.zst file cut anywhere only when the cut is where a frame ends", async () => {
    const path = NodePath.join(dir, "t.jsonl.zst");
    const frames = [line(1) + line(2), line(3), line(4) + line(5)].map((frame) =>
      NodeZlib.zstdCompressSync(frame),
    );
    const file = Buffer.concat(frames);
    const ends = new Map([
      [frames[0]!.length, [1, 2]],
      [frames[0]!.length + frames[1]!.length, [1, 2, 3]],
    ]);
    for (let cut = 0; cut < file.length; cut += 1) {
      await NodeFSP.writeFile(path, file.subarray(0, cut));
      for (const chunkBytes of [file.length, 5]) {
        const result = await readTranscript(path, counting, undefined, { chunkBytes });
        expect(result?.records.map((entry) => entry.n) ?? null, `cut at ${cut}`).toEqual(
          ends.get(cut) ?? null,
        );
      }
    }
  });

  it("follows the blocks, checksum and skippable frames of a .jsonl.zst file", async () => {
    const path = NodePath.join(dir, "t.jsonl.zst");
    // Past zstd's 128 KiB block size: several compressed blocks, then run-length ones.
    let body = line(1);
    for (const record of generate(7, 6000, 40).toString().split(/\r?\n/u)) body += record + "\n";
    body += JSON.stringify({ k: "noise", text: "a".repeat(400_000) }) + "\n" + line(2);
    const checked = NodeZlib.zstdCompressSync(body, {
      params: { [NodeZlib.constants.ZSTD_c_checksumFlag]: 1 },
    });
    const skippable = Buffer.from([0x53, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);
    const file = Buffer.concat([skippable, checked, NodeZlib.zstdCompressSync(line(3))]);

    await NodeFSP.writeFile(path, file);
    const whole = await readTranscript(path, counting);
    expect(whole!.records.at(0)!.n).toBe(1);
    expect(whole!.records.slice(-2).map((entry) => entry.n)).toEqual([2, 3]);

    await NodeFSP.writeFile(path, file.subarray(0, skippable.length + checked.length));
    const first = await readTranscript(path, counting);
    expect(first!.records.at(-1)!.n).toBe(2);

    for (const cut of [skippable.length - 1, skippable.length + checked.length - 1]) {
      await NodeFSP.writeFile(path, file.subarray(0, cut));
      expect(await readTranscript(path, counting), `cut at ${cut}`).toBeNull();
    }
  });

  it("returns null for a corrupt .zst file", async () => {
    const path = NodePath.join(dir, "t.jsonl.zst");
    await NodeFSP.writeFile(path, "not a zstd frame");
    expect(await readTranscript(path, counting)).toBeNull();
  });

  it("returns null for a missing file", async () => {
    expect(await readTranscript(NodePath.join(dir, "missing.jsonl"), counting)).toBeNull();
  });

  it("caches the line gate across placed() calls sharing the same markers", async () => {
    const path = NodePath.join(dir, "gate-cache.jsonl");
    await NodeFSP.writeFile(path, line(1) + line(2));
    let reads = 0;
    const raw: readonly [string, ...string[]] = ['"k":"rec"', '"k":"rèc"'];
    const markers = new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) reads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const format: LineFormat<{ count: number }, Entry> = { ...counting, markers };
    for (let index = 0; index < 5; index += 1) {
      const result = await readTranscript(path, format, undefined, {
        place: { home: `${dir}/${index}`, env: {} },
      });
      expect(result?.records.map((entry) => entry.n)).toEqual([1, 2]);
    }
    expect(reads).toBe(1);
  });

  it.each([false, true])(
    "replays from byte 0 when a resumed read throws, sync %s",
    async (sync) => {
      const path = NodePath.join(dir, "replay.jsonl");
      const firstLine = JSON.stringify({ k: "rec", n: 1, text: "seed" }) + "\n";
      const secondLine = JSON.stringify({ k: "rec", n: 2, text: "answer" }) + "\n";
      await NodeFSP.writeFile(path, firstLine);
      const memory = new WeakMap<{ count: number }, string>();
      const format: LineFormat<{ count: number }, Entry> = {
        markers: counting.markers,
        initial: () => ({ count: 0 }),
        parse(raw, state) {
          const value = JSON.parse(raw) as { n: number; text: string };
          state.count += 1;
          if (value.text === "seed") memory.set(state, "recovered");
          if (value.text === "answer") {
            const label = memory.get(state);
            if (label === undefined) throw new Error("needs replay");
            return [{ n: value.n, text: label, seq: state.count }];
          }
          return [{ n: value.n, text: value.text, seq: state.count }];
        },
      };
      const first = await readTranscript(path, format, undefined, { sync });
      expect(first?.resumed).toBe(false);
      await NodeFSP.appendFile(path, secondLine);
      const saved = JSON.parse(JSON.stringify(first!.position)) as ReadPosition;
      const replayed = await readTranscript(path, format, saved, { sync });
      expect(replayed?.resumed).toBe(false);
      expect(replayed?.records).toEqual([
        { n: 1, text: "seed", seq: 1 },
        { n: 2, text: "recovered", seq: 2 },
      ]);
    },
  );

  it("reads large multi-frame .jsonl.zst files past the 256 KiB chunk size and returns null on parser throw", async () => {
    const path = NodePath.join(dir, "large-multi.jsonl.zst");
    const pad = "x".repeat(512);
    const frameA = Array.from({ length: 700 }, (_, i) => line(i + 1, pad)).join("");
    const frameB = Array.from({ length: 700 }, (_, i) => line(701 + i, pad)).join("");
    const compressed = Buffer.concat([
      NodeZlib.zstdCompressSync(frameA),
      NodeZlib.zstdCompressSync(frameB),
    ]);
    await NodeFSP.writeFile(path, compressed);
    const plain = NodePath.join(dir, "large-multi.jsonl");
    await NodeFSP.writeFile(plain, frameA + frameB);
    const expected = await read(plain);
    const actual = await read(path);
    expect(actual.records).toEqual(expected.records);
    expect(actual.tail).toEqual(expected.tail);

    const failing: LineFormat<{ count: number }, Entry> = {
      ...counting,
      parse(raw, state) {
        if (state.count === 10) throw new Error("boom");
        return counting.parse(raw, state);
      },
    };
    expect(await readTranscript(path, failing)).toBeNull();
  });

  describe("asParent", () => {
    const parent: LineFormat<{ count: number }, Entry> = {
      ...counting,
      parent: {
        path: () => undefined,
        markers: ['"names"'],
        collect(text, names) {
          for (const name of (JSON.parse(text) as { names: string[] }).names) names.add(name);
        },
      },
    };
    const names = (...list: string[]) => JSON.stringify({ k: "rec", n: 0, text: "", names: list });
    const options: ReadOptions = { asParent: true, maxLineBytes: 64 };

    it("collects names from every line, leaving out an oversized one, and commits none of the tail's", async () => {
      const path = NodePath.join(dir, "parent.jsonl");
      const long = names("long", "x".repeat(64));
      await NodeFSP.writeFile(
        path,
        `${names("a")}\n${line(1)}${long}\r\n${names("b")}\r\n${names("tail")}`,
      );
      const first = await readTranscript(path, parent, undefined, options);
      expect(first!.skippedLines).toBe(1);
      expect(first!.records.map((entry) => entry.seq)).toEqual([1, 2, 3]);
      expect(first!.names).toEqual(["a", "b", "tail"]);
      expect(first!.position.names).toEqual(["a", "b"]);

      // A resumed read adds the names of the lines after the position to the committed ones.
      await NodeFSP.appendFile(path, `\n${names("c")}\n`);
      const resumed = await readTranscript(path, parent, first!.position, options);
      expect(resumed!.resumed).toBe(true);
      expect(resumed!.names).toEqual(["a", "b", "tail", "c"]);
      expect(resumed!.position.names).toEqual(resumed!.names);
      expect(await readTranscript(path, parent, undefined, options)).toMatchObject({
        names: resumed!.names,
      });

      // A position saved without names is not resumed from.
      const { names: _names, ...position } = resumed!.position;
      const again = await readTranscript(path, parent, position, options);
      expect(again!.resumed).toBe(false);
      expect(again!.names).toEqual(resumed!.names);
      expect((await readTranscript(path, parent, position))!.names).toBeUndefined();
    });

    it("collects names from a .zst file", async () => {
      const path = NodePath.join(dir, "parent.jsonl.zst");
      await NodeFSP.writeFile(path, NodeZlib.zstdCompressSync(`${names("a")}\n${names("b")}`));
      const read = await readTranscript(path, parent, undefined, options);
      expect(read!.names).toEqual(["a", "b"]);
      expect(read!.position.names).toEqual(["a"]);
    });

    it("skips parent collection on lines skip or quick handled while collecting unskipped lines", async () => {
      const path = NodePath.join(dir, "parent-skip-quick.jsonl");
      const collected: string[] = [];
      const format: LineFormat<{ started: boolean }, Entry> = {
        markers: ['"k":"rec"'],
        initial: () => ({ started: false }),
        skip(bytes, state) {
          if (!state.started) return false;
          return bytes.includes('"type":"progress"');
        },
        quick(bytes, state) {
          if (!bytes.includes('"type":"quick"')) return undefined;
          state.started = true;
          return [{ n: 99, text: "q", seq: 1 }];
        },
        parse(raw, state) {
          state.started = true;
          const parsed = JSON.parse(raw) as { n?: number; text?: string };
          return typeof parsed.n === "number"
            ? [{ n: parsed.n, text: parsed.text ?? "", seq: 1 }]
            : [];
        },
        parent: {
          path: () => undefined,
          markers: ['"mcp_instructions_delta"', '"deferred_tools_delta"'],
          collect(text, set) {
            collected.push(text);
            const rec = JSON.parse(text) as { name?: string };
            if (rec.name) set.add(rec.name);
          },
        },
      };
      // Line 0 (state.started === false): MCP delta without format marker is still collected.
      // Line 1: normal record sets state.started = true.
      // Line 2: progress line containing marker substring is skipped by skip() -> never reaches collect().
      // Line 3: quick line containing marker substring is handled by quick() -> never reaches collect().
      // Line 4: later MCP delta after started is still collected.
      const lines = [
        JSON.stringify({ type: "attachment", kind: "mcp_instructions_delta", name: "first" }),
        JSON.stringify({ k: "rec", n: 1, text: "start" }),
        JSON.stringify({
          k: "rec",
          type: "progress",
          text: '"mcp_instructions_delta"',
          name: "noise1",
        }),
        JSON.stringify({ k: "rec", type: "quick", text: '"deferred_tools_delta"', name: "noise2" }),
        JSON.stringify({
          k: "rec",
          type: "attachment",
          kind: "deferred_tools_delta",
          name: "second",
        }),
      ];
      await NodeFSP.writeFile(path, `${lines.join("\n")}\n`);
      const res = await readTranscript(path, format, undefined, { asParent: true, sync: true });
      expect(res!.names).toEqual(["first", "second"]);
      expect(collected).toHaveLength(2);
    });

    it("passes parentNames to quick and records parentAnswers", async () => {
      const path = NodePath.join(dir, "child-quick.jsonl");
      const format: LineFormat<{ count: number }, Entry> = {
        markers: ['"k":"rec"'],
        initial: () => ({ count: 0 }),
        quick(bytes, state, parentNames) {
          if (!bytes.includes('"k":"rec"')) return undefined;
          state.count += 1;
          const hasSrv = parentNames?.has("srv") === true;
          const hasOther = parentNames?.has("other") === true;
          return [{ n: state.count, text: `${hasSrv}:${hasOther}`, seq: state.count }];
        },
        parse() {
          throw new Error("quick should have handled the line");
        },
      };
      await NodeFSP.writeFile(path, `${JSON.stringify({ k: "rec" })}\n`);
      const res = await readTranscript(path, format, undefined, {
        sync: true,
        parentContext: { names: new Set(["srv"]) },
      });
      expect(res!.records).toEqual([{ n: 1, text: "true:false", seq: 1 }]);
      expect(res!.position.parentAnswers).toHaveLength(2);
    });
  });
});

it.each([true, false])(
  "matches streamed reads and guards across partial and oversized tails (sync %s)",
  async (sync) => {
    const path = NodePath.join(dir, "read.jsonl");
    const line = JSON.stringify({ k: "rec", n: 1, text: "🦊" });
    for (const length of [0, 64, 256 * 1024 + 3]) {
      const bytes = Buffer.from(line + "\n" + "x".repeat(length) + "\n" + line.slice(0, 8));
      await NodeFSP.writeFile(path, bytes);
      const options = { sync, wipe: true, maxLineBytes: 100 };
      const initial = await read(path, undefined, { ...options, size: bytes.length });
      deepStrictEqual(initial, await read(path, undefined, { ...options, chunkBytes: 257 }));
      await NodeFSP.appendFile(path, line.slice(8) + "\n" + "z".repeat(165));
      const resumed = await read(path, initial.position, options);
      expect(resumed.resumed).toBe(true);
      deepStrictEqual(resumed, await read(path, initial.position, { ...options, chunkBytes: 3 }));
      deepStrictEqual(resumed.position, (await read(path, undefined, options)).position);
    }
  },
);

describe("listTranscriptFiles", () => {
  it("returns depth-first order across concurrent three-level subtrees", async () => {
    const paths = [
      "a/1/subagents/a.jsonl",
      "a/1/subagents/z.jsonl.zst",
      "a/z.jsonl",
      "b.jsonl",
      "c/2/subagents/a.jsonl",
      "c/3/subagents/z.jsonl",
    ];
    for (const name of paths) {
      const path = NodePath.join(dir, name);
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
      await NodeFSP.writeFile(path, "");
    }
    const listed = await listTranscriptFiles(dir, 0, undefined, (_name, depth) => depth < 3);
    deepStrictEqual(
      listed.files.map((f) => NodePath.relative(dir, f.path)),
      paths.map((p) => NodePath.normalize(p)),
    );
  });

  it("finds nested .jsonl and .jsonl.zst files modified since the cutoff", async () => {
    const nested = NodePath.join(dir, "nested");
    await NodeFSP.mkdir(nested);
    const plain = NodePath.join(dir, "a.jsonl");
    const compressed = NodePath.join(nested, "b.jsonl.zst");
    const old = NodePath.join(nested, "old.jsonl");
    for (const path of [plain, compressed, old]) await NodeFSP.writeFile(path, "{}\n");
    await NodeFSP.writeFile(NodePath.join(nested, "c.zst"), "");
    await NodeFSP.writeFile(NodePath.join(nested, "d.jsonl.tmp"), "");
    await NodeFSP.utimes(old, 1, 1);

    const listed = await listTranscriptFiles(dir, Date.parse("2026-01-01T00:00:00Z"));
    expect(listed.files.map((file) => file.path).sort()).toEqual([plain, compressed].sort());
    expect(listed.files[0]?.size).toBe(3);
    expect(listed.failedPaths).toBe(0);
  });

  it("keeps depth-first order, checks sidecars locally and follows file links only", async () => {
    const nested = NodePath.join(dir, "a");
    await NodeFSP.mkdir(nested);
    const child = NodePath.join(nested, "agent.jsonl.zst");
    const sibling = NodePath.join(dir, "a.jsonl");
    const link = NodePath.join(dir, "agent.jsonl");
    await NodeFSP.writeFile(child, "child");
    await NodeFSP.writeFile(sibling, "sibling");
    await NodeFSP.writeFile(NodePath.join(nested, "agent.meta.json"), "{}");
    await NodeFSP.symlink(child, link);
    await NodeFSP.symlink(nested, NodePath.join(dir, "linked"), "dir");
    await NodeFSP.symlink("missing", NodePath.join(dir, "gone.jsonl"));

    const listed = await listTranscriptFiles(dir, 0, (path) =>
      NodePath.basename(path).startsWith("agent.")
        ? NodePath.join(NodePath.dirname(path), "agent.meta.json")
        : undefined,
    );
    expect(listed.failedPaths).toBe(0);
    expect(listed.files.map(({ path, size, hasSidecar }) => [path, size, hasSidecar])).toEqual([
      [child, 5, true],
      [sibling, 7, undefined],
      [link, 5, undefined],
    ]);
  });

  it("prunes by parent depth and counts only failures in visited directories", async () => {
    const project = NodePath.join(dir, "project");
    const kept = NodePath.join(project, "kept", "nested", "a.jsonl");
    await NodeFSP.mkdir(NodePath.dirname(kept), { recursive: true });
    await NodeFSP.writeFile(kept, "{}");
    await NodeFSP.mkdir(NodePath.join(project, "skip"));
    await NodeFSP.writeFile(NodePath.join(project, "skip", "hidden.jsonl"), "{}");
    await NodeFSP.symlink("loop.jsonl", NodePath.join(project, "loop.jsonl"));
    const listed = await listTranscriptFiles(
      dir,
      0,
      undefined,
      (name, depth) => depth !== 1 || name !== "skip",
    );
    expect(listed.files.map((file) => file.path)).toEqual([kept]);
    expect(listed.failedPaths).toBe(1);
  });

  it("ignores linked and vanished sidecars even across multiple stat batches", async () => {
    const sidecar = { path: (path: string) => path + ".meta", fact: () => undefined };
    const files = Array.from({ length: 70 }, (_, i) => NodePath.join(dir, i + ".jsonl"));
    for (const path of files) {
      await NodeFSP.writeFile(path, "");
      await NodeFSP.writeFile(sidecar.path(path), "{}");
    }
    const listed = await listTranscriptFiles(dir, 0, sidecar.path);
    await NodeFSP.unlink(sidecar.path(files[0]!));
    await NodeFSP.unlink(sidecar.path(files[1]!));
    await NodeFSP.symlink(sidecar.path(files[2]!), sidecar.path(files[1]!));
    const infos = await statSidecars(listed.files, sidecar);
    expect([...infos.keys()].sort()).toEqual(files.slice(2).sort());
    expect(infos.get(files[2]!)?.size).toBe(2);
  });

  it.skipIf(process.getuid?.() === 0)(
    "counts an unreadable directory and keeps its siblings",
    async () => {
      const locked = NodePath.join(dir, "locked");
      const sibling = NodePath.join(dir, "session.jsonl");
      await NodeFSP.mkdir(locked, { mode: 0 });
      try {
        await NodeFSP.writeFile(sibling, "{}");
        const listed = await listTranscriptFiles(dir, 0);
        expect(listed.failedPaths).toBe(1);
        expect(listed.files.map((file) => file.path)).toEqual([sibling]);
      } finally {
        await NodeFSP.chmod(locked, 0o700);
      }
    },
  );

  it("counts a missing root as failed", async () => {
    expect((await listTranscriptFiles(NodePath.join(dir, "none"), 0)).failedPaths).toBe(1);
  });

  it("preserves readdir order when more files are queued than can be stat'd at once", async () => {
    await Promise.all(
      Array.from({ length: 128 }, (_, index) =>
        NodeFSP.writeFile(NodePath.join(dir, `session-${index}.jsonl`), ""),
      ),
    );
    const expected = (await NodeFSP.readdir(dir, { withFileTypes: true })).map((entry) =>
      NodePath.join(dir, entry.name),
    );
    const listed = await listTranscriptFiles(dir, 0);
    expect(listed.files.map((file) => file.path)).toEqual(expected);
    expect(listed.failedPaths).toBe(0);
  });
});

describe("lineGate", () => {
  it("matches single, multiple, overlapping, multi-byte UTF-8 and empty markers", () => {
    const single = lineGate(['"entrypoint"']);
    expect(single(Buffer.from('{"entrypoint":"cli"}'))).toBe(true);
    expect(single(Buffer.from('{"other":1}'))).toBe(false);

    const multi = lineGate(['"first"', '"second"', '"sec"', '"café"']);
    expect(multi(Buffer.from('{"a":"first"}'))).toBe(true);
    expect(multi(Buffer.from('{"a":"second"}'))).toBe(true);
    expect(multi(Buffer.from('{"a":"sec"}'))).toBe(true);
    expect(multi(Buffer.from('{"a":"café"}'))).toBe(true);
    expect(multi(Buffer.from('{"a":"cafe"}'))).toBe(false);

    const empty = lineGate(['"missing"', ""]);
    expect(empty(Buffer.from("anything"))).toBe(true);
    expect(empty(Buffer.alloc(0))).toBe(true);
  });

  it("matches markers spanning the 512-byte head boundary and markers longer than 512 bytes", () => {
    const gate = lineGate(['"tail"', '"BOUNDARY"']);
    // Place `"BOUNDARY"` starting at byte 508 so it straddles byte 512.
    const straddle = Buffer.concat([
      Buffer.alloc(508, 0x61),
      Buffer.from('"BOUNDARY"'),
      Buffer.alloc(100, 0x61),
    ]);
    expect(gate(straddle)).toBe(true);

    const inHead = Buffer.concat([
      Buffer.alloc(100, 0x61),
      Buffer.from('"BOUNDARY"'),
      Buffer.alloc(1000, 0x61),
    ]);
    expect(gate(inHead)).toBe(true);

    const afterHead = Buffer.concat([
      Buffer.alloc(2000, 0x61),
      Buffer.from('"BOUNDARY"'),
      Buffer.alloc(100, 0x61),
    ]);
    expect(gate(afterHead)).toBe(true);

    const miss = Buffer.alloc(2000, 0x61);
    expect(gate(miss)).toBe(false);

    const longMarker = "M".repeat(600);
    const longGate = lineGate(['"tail"', longMarker]);
    const withLong = Buffer.concat([
      Buffer.alloc(50, 0x61),
      Buffer.from(longMarker),
      Buffer.alloc(50, 0x61),
    ]);
    expect(longGate(withLong)).toBe(true);
    expect(longGate(Buffer.alloc(700, 0x61))).toBe(false);
  });
});

describe("cold initial state", () => {
  it("isolates nested templates across cold reads", async () => {
    const path = NodePath.join(dir, "cold.jsonl");
    await NodeFSP.writeFile(path, JSON.stringify({ k: "rec", n: 1, text: "a" }) + "\n");
    const counter = { count: 0 };
    const format: LineFormat<{ counter: typeof counter }, Entry> = {
      markers: counting.markers,
      initial: () => ({ counter }),
      parse: (text, state) => counting.parse(text, state.counter),
    };

    for (let i = 0; i < 2; i++) {
      const result = await readTranscript(path, format);
      expect(result?.records[0]?.seq).toBe(1);
    }
    expect(counter.count).toBe(0);
  });

  it("uses format.initial() directly on cold reads while cloning resumed state", async () => {
    const path = NodePath.join(dir, "cold.jsonl");
    await NodeFSP.writeFile(path, JSON.stringify({ k: "rec", n: 1, text: "a" }) + "\n");
    const created: { count: number }[] = [];
    const seen: { count: number }[] = [];
    const tracked: LineFormat<{ count: number }, Entry> = {
      ...counting,
      freshInitialState: true,
      initial() {
        const state = { count: 0 };
        created.push(state);
        return state;
      },
      parse(line, state) {
        seen.push(state);
        return counting.parse(line, state);
      },
    };

    const cold = await readTranscript(path, tracked);
    expect(cold).not.toBeNull();
    expect(created).toHaveLength(1);
    expect(seen[0]).toBe(created[0]);

    await NodeFSP.appendFile(path, JSON.stringify({ k: "rec", n: 2, text: "b" }) + "\n");
    const savedState = cold!.position.state as { count: number };
    const resumed = await readTranscript(path, tracked, cold!.position);
    expect(resumed).not.toBeNull();
    expect(resumed!.resumed).toBe(true);
    expect(savedState.count).toBe(1);
    expect((resumed!.position.state as { count: number }).count).toBe(2);
    expect(seen[1]).not.toBe(savedState);
  });
});

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFS>();
  return { ...fs, readSync: vi.fn(fs.readSync) };
});

describe("readSmallSync reusable buffer and growth fallback", () => {
  it("matches plain reads across empty, exact-size, grown, shrunk and wiped files", async () => {
    const empty = NodePath.join(dir, "empty.jsonl");
    await NodeFSP.writeFile(empty, "");
    const emptyRes = await readTranscript(empty, counting, undefined, { sync: true, size: 0 });
    expect(emptyRes?.records).toEqual([]);
    expect(emptyRes?.position.offset).toBe(0);

    const small = NodePath.join(dir, "small.jsonl");
    const lines =
      Array.from({ length: 10 }, (_, i) =>
        JSON.stringify({ k: "rec", n: i + 1, text: `line-${i}` }),
      ).join("\n") + "\n";
    await NodeFSP.writeFile(small, lines);
    const actualSize = Buffer.byteLength(lines);

    const baseline = await readTranscript(small, counting, undefined, { sync: false });
    // Exact knownSize uses reusable readSmallSync buffer.
    expect(
      await readTranscript(small, counting, undefined, { sync: true, size: actualSize }),
    ).toEqual(baseline);
    // A short read on an unchanged file must not truncate the cached tally.
    vi.mocked(NodeFS.readSync).mockReturnValueOnce(32);
    expect(
      await readTranscript(small, counting, undefined, { sync: true, size: actualSize }),
    ).toEqual(baseline);
    // Concurrent growth (knownSize < actualSize): falls back cleanly to readPlainSync.
    for (const staleSize of [0, 10, actualSize - 1]) {
      expect(
        await readTranscript(small, counting, undefined, { sync: true, size: staleSize }),
      ).toEqual(baseline);
    }
    // Concurrent shrink (knownSize > actualSize): reads full shrunken file cleanly.
    expect(
      await readTranscript(small, counting, undefined, { sync: true, size: actualSize + 100 }),
    ).toEqual(baseline);
    // Wipe mode uses reusable buffer and zeroes the read slice in finally.
    vi.mocked(NodeFS.readSync).mockClear();
    expect(
      await readTranscript(small, counting, undefined, {
        sync: true,
        size: actualSize,
        wipe: true,
      }),
    ).toEqual(baseline);
    const wipeCall = vi.mocked(NodeFS.readSync).mock.calls[0];
    expect(wipeCall).toBeDefined();
    const wipeBuf = wipeCall![1] as Buffer;
    expect(wipeBuf.subarray(0, actualSize).every((byte) => byte === 0)).toBe(true);

    // Wipe mode also zeroes the reusable buffer before falling back on concurrent growth.
    vi.mocked(NodeFS.readSync).mockClear();
    expect(
      await readTranscript(small, counting, undefined, {
        sync: true,
        size: 10,
        wipe: true,
      }),
    ).toEqual(baseline);
    const grownWipeBuf = vi.mocked(NodeFS.readSync).mock.calls[0]![1] as Buffer;
    expect(grownWipeBuf.subarray(0, 11).every((byte) => byte === 0)).toBe(true);

    // Growth past CHUNK_BYTES (256 KB) also falls back cleanly to readPlainSync.
    const grown = NodePath.join(dir, "grown.jsonl");
    const bigLine = JSON.stringify({ k: "rec", n: 1, text: "x".repeat(150_000) }) + "\n";
    const bigContent = bigLine + bigLine;
    await NodeFSP.writeFile(grown, bigContent);
    const bigBaseline = await readTranscript(grown, counting, undefined, { sync: false });
    expect(await readTranscript(grown, counting, undefined, { sync: true, size: 1024 })).toEqual(
      bigBaseline,
    );
  });
});

describe("overlapped sidecar lstat in listTranscriptFiles", () => {
  it("resolves regular sidecars during the walk while ignoring symlinks and old transcripts", async () => {
    const sidecarPath = (path: string) => path.replace(/\.jsonl(?:\.zst)?$/u, ".meta.json");
    const keep = NodePath.join(dir, "keep.jsonl");
    const linked = NodePath.join(dir, "linked.jsonl");
    const old = NodePath.join(dir, "old.jsonl");
    await NodeFSP.writeFile(keep, "{}\n");
    await NodeFSP.writeFile(sidecarPath(keep), '{"parentAgentId":"a"}');
    await NodeFSP.writeFile(linked, "{}\n");
    await NodeFSP.symlink(sidecarPath(keep), sidecarPath(linked));
    await NodeFSP.writeFile(old, "{}\n");
    await NodeFSP.writeFile(sidecarPath(old), '{"parentAgentId":"b"}');
    await NodeFSP.utimes(old, 1, 1);

    const listed = await listTranscriptFiles(dir, Date.parse("2026-01-01T00:00:00Z"), sidecarPath);
    expect(listed.files.map((f) => f.path).sort()).toEqual([keep, linked].sort());
    expect([...listed.sidecars.keys()]).toEqual([keep]);
    expect(listed.sidecars.get(keep)?.source).toBe(sidecarPath(keep));
    expect(listed.sidecars.get(keep)?.size).toBe(21);
  });
});

describe("zstd classification and synchronous single-frame fast path", () => {
  const skippableFrame = (payload: Buffer): Buffer => {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(0x184d2a55, 0);
    header.writeUInt32LE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };

  it("classifies single, multi, skippable, empty, truncated and corrupt zstd buffers", () => {
    const one = NodeZlib.zstdCompressSync(Buffer.from('{"k":"rec","n":1,"text":"a"}\n'));
    const two = NodeZlib.zstdCompressSync(Buffer.from('{"k":"rec","n":2,"text":"b"}\n'));
    const emptyContent = NodeZlib.zstdCompressSync(Buffer.alloc(0));
    const withChecksum = NodeZlib.zstdCompressSync(Buffer.from("hello\n"), {
      params: { [NodeZlib.constants.ZSTD_c_checksumFlag]: 1 },
    });
    const skip = skippableFrame(Buffer.from("skip-meta"));

    expect(classifyZstdBuffer(one)).toBe("single");
    expect(classifyZstdBuffer(emptyContent)).toBe("single");
    expect(classifyZstdBuffer(withChecksum)).toBe("single");

    expect(classifyZstdBuffer(Buffer.concat([one, two]))).toBe("multi");
    expect(classifyZstdBuffer(skip)).toBe("multi");
    expect(classifyZstdBuffer(Buffer.concat([skip, one]))).toBe("multi");
    expect(classifyZstdBuffer(Buffer.concat([one, skip]))).toBe("multi");

    expect(classifyZstdBuffer(Buffer.alloc(0))).toBe("invalid");
    expect(classifyZstdBuffer(one.subarray(0, 3))).toBe("invalid");
    expect(classifyZstdBuffer(one.subarray(0, one.length - 1))).toBe("invalid");
    expect(classifyZstdBuffer(Buffer.from('{"not":"zstd"}\n'))).toBe("invalid");
    expect(classifyZstdBuffer(Buffer.concat([one, Buffer.from([0x00])]))).toBe("invalid");
    expect(classifyZstdBuffer(Buffer.concat([one, Buffer.from("junk")]))).toBe("invalid");
    expect(classifyZstdBuffer(Buffer.concat([one, two.subarray(0, two.length - 1)]))).toBe(
      "invalid",
    );
    expect(classifyZstdBuffer(skip.subarray(0, skip.length - 1))).toBe("invalid");
    // Reserved descriptor bit (bit 3) must be rejected.
    const badDescriptor = Buffer.from(one);
    badDescriptor[4] = badDescriptor[4]! | 0x08;
    expect(classifyZstdBuffer(badDescriptor)).toBe("invalid");
  });

  it("matches streaming reads across single, multi-frame, skippable, truncated, empty and large .jsonl.zst files", async () => {
    const line1 = `${JSON.stringify({ k: "rec", n: 1, text: "first" })}\n`;
    const line2 = `${JSON.stringify({ k: "rec", n: 2, text: "second" })}\n`;
    const tail = JSON.stringify({ k: "rec", n: 3, text: "unterminated" });
    const f1 = NodeZlib.zstdCompressSync(Buffer.from(line1));
    const f2 = NodeZlib.zstdCompressSync(Buffer.from(line2 + tail));
    const skip = skippableFrame(Buffer.from("metadata"));

    const cases: Array<[string, Buffer, boolean]> = [
      ["single.jsonl.zst", NodeZlib.zstdCompressSync(Buffer.from(line1 + line2 + tail)), true],
      [
        "high-expansion.jsonl.zst",
        NodeZlib.zstdCompressSync(
          Buffer.from("A".repeat(1024 * 1024) + "\n" + line1 + line2 + tail),
        ),
        true,
      ],
      ["multi.jsonl.zst", Buffer.concat([f1, f2]), true],
      ["skippable.jsonl.zst", Buffer.concat([skip, f1, f2]), true],
      ["empty.jsonl.zst", Buffer.alloc(0), false],
      ["truncated.jsonl.zst", f1.subarray(0, f1.length - 2), false],
      ["corrupt.jsonl.zst", Buffer.from("not zstd bytes\n"), false],
    ];

    for (const [name, payload, shouldSucceed] of cases) {
      const path = NodePath.join(dir, name);
      await NodeFSP.writeFile(path, payload);
      const streamed = await readTranscript(path, counting, undefined, { sync: false });
      const fast = await readTranscript(path, counting, undefined, {
        sync: true,
        size: payload.length,
      });
      const wiped = await readTranscript(path, counting, undefined, {
        sync: true,
        size: payload.length,
        wipe: true,
      });
      if (shouldSucceed) {
        expect(streamed, name).not.toBeNull();
        expect(streamed!.records.length + streamed!.tail.length, name).toBe(3);
      } else {
        expect(streamed, name).toBeNull();
      }
      deepStrictEqual(fast, streamed);
      deepStrictEqual(wiped, streamed);
    }

    // Stale knownSize (grown file) falls back cleanly to streaming.
    const singlePath = NodePath.join(dir, "single.jsonl.zst");
    const singleExpected = await readTranscript(singlePath, counting, undefined, { sync: false });
    deepStrictEqual(
      await readTranscript(singlePath, counting, undefined, { sync: true, size: 4 }),
      singleExpected,
    );
  });
});

it.each([true, false])(
  "wipes borrowed bytes and matches streamed guards, oversized lines and tails (sync %s)",
  async (sync) => {
    const path = NodePath.join(dir, "borrow.jsonl");
    const row = '{"k":"rec","n":1,"text":"é"}';
    for (const tail of [row, row.slice(0, -2), "x".repeat(90)]) {
      const body = [row, "x".repeat(85), row, tail].join("\r\n");
      await NodeFSP.writeFile(path, body);
      const held: Uint8Array[] = [];
      const direct = await readTranscript(
        path,
        {
          ...counting,
          skip(line) {
            held.push(line.bytes);
            return false;
          },
        },
        undefined,
        { sync, wipe: true, size: Buffer.byteLength(body), maxLineBytes: 64 },
      );
      expect(held.length).toBeGreaterThanOrEqual(2);
      expect(held.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true);
      deepStrictEqual(
        direct,
        await read(path, undefined, { sync, chunkBytes: 9, maxLineBytes: 64 }),
      );
    }
  },
);

it("finds long-line markers straddling either 512-byte cut", () => {
  const gate = lineGate(["abc", "rècord"]);
  for (const marker of ["abc", "rècord"]) {
    for (const at of [0, 511, 760, 1535, 2040]) {
      const buf = Buffer.alloc(2048, 32);
      buf.write(marker, at);
      expect(gate(buf)).toBe(true);
    }
  }
  expect(gate(Buffer.alloc(2048, 32))).toBe(false);
});
