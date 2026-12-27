import { deepStrictEqual, notStrictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as v from "valibot";
import { format } from "vite-plus/fmt";
import { describe, expect, it } from "vite-plus/test";
import {
  parseReport,
  parseScan,
  ReportSchema,
  ScanSchema,
  SchemaError,
  type Report,
  type Scan,
} from "../src/index.ts";
import { parser } from "../src/parser.ts";
import * as read from "../src/read.ts";
import { generate } from "./generate.ts";

it("keeps the direct readers in sync with the validation schemas", async () => {
  for (const [file, contents] of Object.entries(generate())) {
    const { code, errors } = await format(file, contents);
    expect(errors).toEqual([]);
    await expect(code).toMatchFileSnapshot(`../src/${file}`);
  }
});

const example = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../examples/${name}.example.json`, import.meta.url), "utf8"),
  ) as unknown;
const repeat = <T>(rows: T[]) => Array.from({ length: 40 }, () => rows).flat();

// Every known object, array, tuple and record must be copied, even when the input repeats a row.
const assertCopies = (input: unknown, output: unknown) => {
  if (typeof input !== "object" || input === null) return;
  notStrictEqual(input, output);
  for (const [key, child] of Object.entries(input)) {
    assertCopies(child, (output as Record<string, unknown>)[key]);
  }
};

it.each(["report", "report.pack"])("copies %s and a large report like Valibot", (name) => {
  const raw = example(name) as Report;
  const large = {
    ...raw,
    sheet: raw.sheet.map((sheet) => ({ ...sheet, lines: repeat(sheet.lines) })),
    findings: repeat(raw.findings),
  };
  for (const input of [raw, large]) {
    const parsed = parseReport(input);
    deepStrictEqual(parsed, v.parse(ReportSchema, input));
    assertCopies(input, parsed);
  }
  const lines = parseReport(large).sheet[0]!.lines;
  notStrictEqual(lines[0], lines[raw.sheet[0]!.lines.length]);
});

it("copies large scans and strips only unknown and undefined fields on the fleet path", () => {
  const raw = example("scan") as Scan;
  const large = {
    ...raw,
    items: repeat(raw.items),
    cells: repeat(raw.cells),
    sessions: repeat(raw.sessions),
  };
  const parsed = parseScan(large);
  deepStrictEqual(parsed, v.parse(ScanSchema, large));
  assertCopies(large, parsed);
  const dirty = {
    ...large,
    extra: true,
    items: large.items.map((item) => ({ ...item, extra: true, reaches: undefined })),
  };
  deepStrictEqual(parseScan(dirty), v.parse(ScanSchema, dirty));
  const clean = { ...large, items: large.items.map(({ reaches: _reaches, ...item }) => item) };
  const stripped = parseScan(dirty, { strip: true });
  deepStrictEqual(stripped, parseScan(clean, { strip: true }));
  assertCopies(clean, stripped);
});

it("strips a freshly decoded fleet scan in place only when both options are set", () => {
  const scan = example("scan") as Scan;
  const { items, window, usage, sessions } = scan;
  const token = usage!.tokens[0]!;
  Object.assign(scan, { extra: true });
  Object.assign(items[0]!, { extra: true, reaches: undefined });
  Object.assign(sessions[0]!, { extra: true });
  Object.defineProperty(token, "__proto__", {
    value: "private",
    enumerable: true,
    configurable: true,
  });
  const clean = parseScan(scan, { strip: true });
  expect(parseScan(scan, { inPlace: true })).not.toBe(scan);
  expect(scan).toHaveProperty("extra");
  const parsed = parseScan(scan, { strip: true, inPlace: true });
  deepStrictEqual(parsed, clean);
  expect(parsed).toBe(scan);
  expect(parsed.items).toBe(items);
  expect(parsed.window).toBe(window);
  expect(parsed.usage!.tokens[0]).toBe(token);
  expect(Object.hasOwn(token, "__proto__")).toBe(false);
});

it("only caches pattern matches that passed validation", () => {
  const match = read.pattern(/^[a-z]+$/u, 2);
  for (const value of ["aa", "aa", "bb", "aa"]) expect(match(value)).toBe(value);
  for (const value of ["a", "a", "!!", "!!"]) expect(() => match(value)).toThrow();
});

it("keeps explicit undefined and loose keys but strips unknown listing keys", () => {
  const report = example("report") as Report;
  const sheet = report.sheet[0]!;
  const listing = {
    machine: "mobile",
    scope: "user",
    path: "~/skill",
    listed: 1,
    pack: undefined,
    extra: true,
  };
  const line = { ...sheet.lines[0], scope: undefined, extra: true, listings: [listing] };
  const input = { ...report, sheet: [{ ...sheet, lines: [line] }] };
  const parsed = parseReport(input);
  deepStrictEqual(parsed, v.parse(ReportSchema, input));
  const result = parsed.sheet[0]!.lines[0]!;
  expect(result).toHaveProperty("scope", undefined);
  expect(result).toHaveProperty("extra", true);
  expect(result.listings![0]).not.toHaveProperty("extra");
  notStrictEqual(result.listings![0], listing);
});

const diagnostics = (parse: (input: unknown) => unknown, input: unknown) => {
  try {
    parse(input);
  } catch (error) {
    if (error instanceof SchemaError) return { message: error.message, issues: error.issues };
    throw error;
  }
  throw new Error("expected invalid input");
};

it("returns Valibot's full paths and messages, including the newer writer hint", () => {
  const scan = example("scan") as Scan;
  const report = example("report") as Report;
  const newer = { schema: 2, tool: false };
  const badScan = {
    ...scan,
    items: [{ ...scan.items[0], digest: "broken", chars: {} }],
    window: ["2026-02-31", null],
    sessions: [null],
  };
  const badReport = {
    ...report,
    findings: [{ ...report.findings[0], evidence: { "bad key": false }, fixes: [{}] }],
    sheet: [null],
  };
  const badPredicate = { ...scan, sessions: [{ ...scan.sessions[0], sessions: 1, measured: 2 }] };
  for (const input of [null, {}, newer, badScan, badPredicate]) {
    const expected = diagnostics(
      parser(() => ScanSchema, "Scan"),
      input,
    );
    deepStrictEqual(diagnostics(parseScan, input), expected);
    deepStrictEqual(
      diagnostics(
        (value) => parseScan(value, { strip: true, inPlace: true }),
        structuredClone(input),
      ),
      expected,
    );
    deepStrictEqual(
      diagnostics((value) => parseScan(value, { strip: true }), input),
      expected,
    );
  }
  for (const input of [null, {}, newer, badReport]) {
    deepStrictEqual(
      diagnostics(parseReport, input),
      diagnostics(
        parser(() => ReportSchema, "Report"),
        input,
      ),
    );
  }
  expect(diagnostics(parseScan, newer).message).toContain("was written by a newer loadsheet");
});

describe("inlined array loops, day MRU cache, and compact looseObj parity", () => {
  const reportBase = () => structuredClone(example("report") as Report);
  const scanBase = () => structuredClone(example("scan") as Scan);
  const valibotReport = parser(() => ReportSchema, "Report");
  const valibotScan = parser(() => ScanSchema, "Scan");

  const baseTurn = {
    day: "2026-11-20",
    harness: "codex",
    via: "cli",
    project: "acme/web",
    thread: "main" as const,
    turns: 10,
    interrupted: 0,
    timed: 10,
    durationMs: 5000,
    toolCalls: 12,
    withSubagents: 1,
  };

  const baseActivity = {
    harness: "codex",
    id: "thread-1",
    via: "cli",
    project: "acme/web",
    model: "gpt-5.4",
  };

  it("validates owned run and duration arrays without copying them", () => {
    const longer = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    const runs = [100, 200, 3];
    const scan = scanBase();
    scan.usage = {
      sessions: [],
      tokens: [],
      turns: [{ ...baseTurn, longer }],
      activity: [{ ...baseActivity, runs }],
    };
    const owned = (value: unknown) => parseScan(value, { strip: true, inPlace: true });
    const parsed = owned(scan);
    expect(parsed.usage!.turns![0]!.longer).toBe(longer);
    expect(parsed.usage!.activity![0]!.runs).toBe(runs);
    longer[1] = 11;
    runs.pop();
    deepStrictEqual(diagnostics(owned, scan), diagnostics(valibotScan, scan));
  });

  it("matches Valibot on UsageTurnCell.longer valid and invalid cases", () => {
    for (const longer of [
      [10, 10, 5, 5, 5, 2, 1, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    ]) {
      const report = reportBase();
      report.usage = { sessions: [], tokens: [], turns: [{ ...baseTurn, longer }] };
      const parsed = parseReport(report);
      deepStrictEqual(parsed, v.parse(ReportSchema, report));
      notStrictEqual(parsed.usage!.turns![0]!.longer, longer);
    }

    for (const longer of [
      [],
      [10, 9, 8],
      [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
      [5, 6, 4, 3, 2, 1, 0, 0, 0, 0],
      [10, 9, 8, 7, 6, 5, 4, 3, 1, 2],
      [10, 9.5, 8, 7, 6, 5, 4, 3, 2, 1],
      [10, 9, 8, 7, 6, 5, 4, 3, 2, -1],
      [10, Number.NaN, 8, 7, 6, 5, 4, 3, 2, 1],
      [10, "9", 8, 7, 6, 5, 4, 3, 2, 1],
      [11, 9, 8, 7, 6, 5, 4, 3, 2, 1],
      null,
      {},
    ]) {
      const report = reportBase();
      report.usage = {
        sessions: [],
        tokens: [],
        turns: [{ ...baseTurn, longer: longer as never }],
      };
      deepStrictEqual(diagnostics(parseReport, report), diagnostics(valibotReport, report));
    }
  });

  it("matches Valibot on UsageActivityCell.runs valid and invalid cases", () => {
    for (const runs of [[], [0, 8_640_000_000_000, 1], [100, 200, 3, 600, 700, 2]]) {
      const report = reportBase();
      report.usage = { sessions: [], tokens: [], activity: [{ ...baseActivity, runs }] };
      const parsed = parseReport(report);
      deepStrictEqual(parsed, v.parse(ReportSchema, report));
      notStrictEqual(parsed.usage!.activity![0]!.runs, runs);
    }

    for (const runs of [
      [1],
      [1, 2],
      [1, 2, 3, 4],
      [-1, 2, 3],
      [1, 1.5, 3],
      [1, Number.NaN, 3],
      [1, 8_640_000_000_001, 3],
      [1, "2", 3],
      null,
      {},
    ]) {
      const report = reportBase();
      report.usage = {
        sessions: [],
        tokens: [],
        activity: [{ ...baseActivity, runs: runs as never }],
      };
      deepStrictEqual(diagnostics(parseReport, report), diagnostics(valibotReport, report));
    }
  });

  it("caches repeated calendar days in read.day without accepting invalid days", () => {
    for (const bad of ["", "2026-02-29", "2026-02-30", "2026-13-01", 20261120, null, undefined]) {
      expect(() => read.day(bad)).toThrow();
    }
    expect(read.day("2026-11-20")).toBe("2026-11-20");
    expect(read.day("2026-11-20")).toBe("2026-11-20");
    expect(read.day("2024-02-29")).toBe("2024-02-29");
    expect(read.day("2024-02-29")).toBe("2024-02-29");
    for (const bad of ["", "2025-02-29", "2026-11-31", "2026-11-20T00:00:00Z", null]) {
      expect(() => read.day(bad)).toThrow();
    }
    expect(read.day("2024-02-29")).toBe("2024-02-29");

    const scan = scanBase();
    const repeated = Array.from({ length: 10 }, () => ({
      ...scan.sessions[0]!,
      day: "2026-11-20",
    }));
    const validScan = { ...scan, sessions: repeated };
    deepStrictEqual(parseScan(validScan), v.parse(ScanSchema, validScan));

    const invalidScan = {
      ...scan,
      sessions: [...repeated.slice(0, 5), { ...repeated[0]!, day: "2026-02-30" }],
    };
    deepStrictEqual(diagnostics(parseScan, invalidScan), diagnostics(valibotScan, invalidScan));
  });

  it("handles extra keys, strip mode, and Valibot fallback on cold looseObj readers", () => {
    const scan = scanBase();
    const limit = {
      day: "2026-11-20",
      harness: "codex",
      windowMinutes: 300,
      reached: 1,
      usedPercent: 42.5,
      resetsAt: undefined,
      extraLimit: "keep",
    };
    const pull = {
      day: "2026-11-20",
      harness: "codex",
      via: "cli",
      project: "acme/web",
      model: "gpt-5.4",
      pulls: 2,
      merged: 1,
      closed: 0,
      open: 1,
      stale: 0,
      mergeSeconds: 600,
      mergedIn1h: 1,
      mergedIn1d: 1,
      checked: 2,
      checkedMerged: 1,
      commits: 3,
      commitsAfterOpen: 1,
      oneShot: 0,
      extraPull: 9,
    };
    const pullSpend = {
      day: "2026-11-20",
      harness: "codex",
      via: "cli",
      pulls: 2,
      joined: 2,
      tokens: 1000,
      extraSpend: true,
    };
    const backfill = {
      store: "statev2.sqlite",
      firstDay: "2026-11-01",
      lastDay: "2026-11-20",
      sessions: 4,
      extraBackfill: "ok",
    };
    const dirtyScan = {
      ...scan,
      extraRoot: "top",
      rejectedSkills: [
        {
          harness: "codex",
          item: "skill:broken",
          path: "~/.codex/skills/broken",
          extraRejected: 1,
        },
      ],
      coverage: scan.coverage.map((row, idx) =>
        idx === 0
          ? {
              ...row,
              extraCov: true,
              contextWindow: undefined,
              signals: { ...row.signals, extraSig: 1 },
              settings: { ...row.settings, caching: undefined, extraSet: "x" },
              backfill: [backfill],
            }
          : row,
      ),
      usage: {
        ...scan.usage!,
        extraUsage: 42,
        limits: [limit],
        pulls: [pull],
        pullSpend: [pullSpend],
      },
    };

    const kept = parseScan(dirtyScan, { strip: false });
    deepStrictEqual(kept, v.parse(ScanSchema, dirtyScan));
    expect(kept).toHaveProperty("extraRoot", "top");
    expect(kept.coverage[0]).toHaveProperty("extraCov", true);
    expect(kept.coverage[0]).toHaveProperty("contextWindow", undefined);
    expect(kept.coverage[0]!.signals).toHaveProperty("extraSig", 1);
    expect(kept.coverage[0]!.settings).toHaveProperty("extraSet", "x");
    expect(kept.coverage[0]!.settings).toHaveProperty("caching", undefined);
    expect(kept.coverage[0]!.backfill![0]).toHaveProperty("extraBackfill", "ok");
    expect(kept.rejectedSkills![0]).toHaveProperty("extraRejected", 1);
    expect(kept.usage).toHaveProperty("extraUsage", 42);
    expect(kept.usage!.limits![0]).toHaveProperty("extraLimit", "keep");
    expect(kept.usage!.limits![0]).toHaveProperty("resetsAt", undefined);
    expect(kept.usage!.pulls![0]).toHaveProperty("extraPull", 9);
    expect(kept.usage!.pullSpend![0]).toHaveProperty("extraSpend", true);

    const stripped = parseScan(dirtyScan, { strip: true });
    deepStrictEqual(
      parseScan(structuredClone(dirtyScan), { strip: true, inPlace: true }),
      stripped,
    );
    expect(stripped).not.toHaveProperty("extraRoot");
    expect(stripped.coverage[0]).not.toHaveProperty("extraCov");
    expect(stripped.coverage[0]).not.toHaveProperty("contextWindow");
    expect(stripped.coverage[0]!.signals).not.toHaveProperty("extraSig");
    expect(stripped.coverage[0]!.settings).not.toHaveProperty("extraSet");
    expect(stripped.coverage[0]!.settings).not.toHaveProperty("caching");
    expect(stripped.coverage[0]!.backfill![0]).not.toHaveProperty("extraBackfill");
    expect(stripped.rejectedSkills![0]).not.toHaveProperty("extraRejected");
    expect(stripped.usage).not.toHaveProperty("extraUsage");
    expect(stripped.usage!.limits![0]).not.toHaveProperty("extraLimit");
    expect(stripped.usage!.limits![0]).not.toHaveProperty("resetsAt");
    expect(stripped.usage!.pulls![0]).not.toHaveProperty("extraPull");
    expect(stripped.usage!.pullSpend![0]).not.toHaveProperty("extraSpend");

    // Verify Valibot diagnostic fallback on cold looseObj failures (required, optional, checks).
    const badBackfill = structuredClone(dirtyScan);
    badBackfill.coverage[0]!.backfill = [{ ...backfill, firstDay: "2026-11-25" }];
    const badSettings = structuredClone(dirtyScan);
    badSettings.coverage[0]!.settings = { cacheTtl: "2h" as never };
    const badLimit = structuredClone(dirtyScan);
    badLimit.usage.limits = [{ ...limit, usedPercent: -5 }];
    const badPull = structuredClone(dirtyScan);
    badPull.usage.pulls = [{ ...pull, project: "not-a-repo" }];

    for (const invalid of [badBackfill, badSettings, badLimit, badPull]) {
      const expected = diagnostics(valibotScan, invalid);
      deepStrictEqual(diagnostics(parseScan, invalid), expected);
      deepStrictEqual(
        diagnostics((x) => parseScan(x, { strip: true, inPlace: true }), structuredClone(invalid)),
        expected,
      );
      deepStrictEqual(
        diagnostics((x) => parseScan(x, { strip: true }), invalid),
        expected,
      );
    }

    const report = reportBase();
    const dirtyReport = {
      ...report,
      extraTop: true,
      config: {
        ...report.config,
        extraConfig: 1,
        rules: {
          ...report.config.rules,
          duplicate: { ...report.config.rules.duplicate, extraRule: "yes" },
        },
      },
    };
    deepStrictEqual(parseReport(dirtyReport), v.parse(ReportSchema, dirtyReport));
    const badRule = structuredClone(report);
    badRule.config.rules["dead-skill"].minDays = -1;
    deepStrictEqual(diagnostics(parseReport, badRule), diagnostics(valibotReport, badRule));
  });
});
