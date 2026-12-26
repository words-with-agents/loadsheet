import { describe, expect, it } from "vite-plus/test";
import { jsonObject, jsonRecord } from "../src/json.ts";
import { sumUsage, type SessionModelUsage } from "../src/sessions.ts";
import { addUsage, eachJsonLine } from "../src/sessions/session.ts";

const tokens = (input: number, output: number) => ({
  input,
  cacheRead: 10,
  cacheWrite: 1,
  output,
  reasoning: 2,
});

describe("addUsage", () => {
  it("keeps one entry per model, thread and agent", () => {
    const usage = new Map<string, SessionModelUsage>();
    addUsage(usage, { model: "a", thread: "main" }, tokens(5, 7));
    addUsage(usage, { model: "a", thread: "main" }, tokens(1, 1));
    addUsage(usage, { model: "b", thread: "main" }, tokens(3, 3));
    addUsage(usage, { model: "a", thread: "subagent", agent: "x" }, tokens(4, 4));
    const entries = [...usage.values()];
    expect(entries).toEqual([
      {
        model: "a",
        thread: "main",
        input: 6,
        cacheRead: 20,
        cacheWrite: 2,
        output: 8,
        reasoning: 4,
      },
      { model: "b", thread: "main", ...tokens(3, 3) },
      { model: "a", thread: "subagent", agent: "x", ...tokens(4, 4) },
    ]);
    expect(sumUsage(entries)).toEqual({
      input: 13,
      cacheRead: 40,
      cacheWrite: 4,
      output: 15,
      reasoning: 8,
    });
  });

  it("never collides keys across colons or empty vs missing agent ids", () => {
    const usage = new Map<string, SessionModelUsage>();
    addUsage(usage, { model: "a", thread: "subagent" }, tokens(1, 0));
    addUsage(usage, { model: "a", thread: "subagent", agent: "" }, tokens(2, 0));
    addUsage(usage, { model: "a:", thread: "subagent" }, tokens(3, 0));
    addUsage(usage, { model: "a:b", thread: "subagent", agent: "c" }, tokens(4, 0));
    addUsage(usage, { model: "a", thread: "subagent", agent: "b:c" }, tokens(5, 0));
    expect([...usage.values()].map((entry) => [entry.model, entry.agent, entry.input])).toEqual([
      ["a", undefined, 1],
      ["a", "", 2],
      ["a:", undefined, 3],
      ["a:b", "c", 4],
      ["a", "b:c", 5],
    ]);
  });
});

describe("eachJsonLine", () => {
  it("counts lines that hold no object and passes over blank ones, including CRLF and unicode spaces", () => {
    const records: Record<string, unknown>[] = [];
    const text = [
      '  {"type":"a"}  \r',
      "",
      "   \t\r",
      "\u00a0",
      "[1]",
      "123",
      '"plain"',
      "true",
      "null",
      '{"type":"b"}\r',
      '{"type":"assistant","partial',
      "{bad}",
      '\uFEFF{"type":"bom"}',
    ].join("\n");
    const unread = eachJsonLine(text, (record) => records.push(record));
    expect({ records, unread }).toEqual({
      records: [{ type: "a" }, { type: "b" }],
      unread: 8,
    });
  });
});

describe("jsonRecord", () => {
  it("parses JSON objects with optional whitespace and rejects plain text, arrays, primitives and malformed JSON", () => {
    expect(jsonRecord('{"ok":true}')).toEqual({ ok: true });
    expect(jsonRecord(' \t\r\n {"ok":1} \r\n ')).toEqual({ ok: 1 });
    expect(jsonRecord("{}")).toEqual({});
    expect(jsonRecord("")).toBeUndefined();
    expect(jsonRecord("   \t\n ")).toBeUndefined();
    expect(jsonRecord("plain text output")).toBeUndefined();
    expect(jsonRecord("[1, 2, 3]")).toBeUndefined();
    expect(jsonRecord('"string"')).toBeUndefined();
    expect(jsonRecord("42")).toBeUndefined();
    expect(jsonRecord("true")).toBeUndefined();
    expect(jsonRecord("null")).toBeUndefined();
    expect(jsonRecord('{"truncated": 1')).toBeUndefined();
    expect(jsonRecord("{bad}")).toBeUndefined();
    expect(jsonRecord("{} trailing")).toBeUndefined();
    expect(jsonRecord('\uFEFF{"bom":true}')).toBeUndefined();
    expect(jsonObject("plain text")).toEqual({});
    expect(jsonObject(' {"k":"v"} ')).toEqual({ k: "v" });
  });
});
