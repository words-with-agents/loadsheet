import { deepStrictEqual, notStrictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as v from "valibot";
import { format } from "vite-plus/fmt";
import { expect, it } from "vite-plus/test";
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
  for (const input of [null, {}, newer, badScan]) {
    const expected = diagnostics(
      parser(() => ScanSchema, "Scan"),
      input,
    );
    deepStrictEqual(diagnostics(parseScan, input), expected);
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
