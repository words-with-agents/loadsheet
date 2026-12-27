import { Buffer } from "node:buffer";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Place } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import { jsonRecord } from "../src/json.ts";
import {
  claudeMessages,
  codexMessages,
  piMessages,
  type RecordMessageFormat,
} from "../src/messages.ts";

const FIXTURES = NodePath.join(import.meta.dirname, "fixtures/messages");
const PLACE: Place = { home: "/home/user", env: { CLAUDE_CONFIG_DIR: FIXTURES } };
const CODEX_PLACE: Place = {
  home: "/home/user",
  env: { CODEX_HOME: NodePath.join(FIXTURES, "codex") },
};

const walkJsonl = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsonl(full));
    else if (entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out.sort();
};

const checkRecordParity = <State>(
  format: RecordMessageFormat<State>,
  lines: readonly string[],
  place: Place,
  path: string,
) => {
  const stateString = format.initial();
  const stateRecord = format.initial();
  const source = format.fromPath?.(path);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    const context = { place, ...(source ? { source } : {}), file: "f", lineIndex };
    const fromString = format.parse(line, stateString, context);
    const fromRecord = format.parseRecord(jsonRecord(line), stateRecord, context);
    expect(fromRecord, `line ${lineIndex}: ${line.slice(0, 120)}`).toEqual(fromString);
    expect(stateRecord, `state at line ${lineIndex}`).toEqual(stateString);
  }
};

describe("parseRecord", () => {
  it("matches parse on every Claude Code, Codex and Pi line, malformed ones included", () => {
    const malformed = [
      "",
      '{"type":"user","broken":',
      "42",
      '"just a string"',
      "null",
      "[1,2,3]",
      '{"type":"user","timestamp":"2026-01-10T10:00:00.000Z","message":{"role":"user","content":"cut',
    ];
    for (const file of walkJsonl(NodePath.join(FIXTURES, "projects"))) {
      const lines = [...NodeFS.readFileSync(file, "utf8").split("\n"), ...malformed];
      checkRecordParity(claudeMessages, lines, PLACE, file);
    }
    for (const file of walkJsonl(NodePath.join(FIXTURES, "codex"))) {
      const lines = [...NodeFS.readFileSync(file, "utf8").split("\n"), ...malformed];
      checkRecordParity(codexMessages, lines, CODEX_PLACE, file);
    }
    const piFile = NodePath.join(import.meta.dirname, "fixtures/pi/session.jsonl");
    const piLines = [...NodeFS.readFileSync(piFile, "utf8").split("\n"), ...malformed];
    checkRecordParity(piMessages, piLines, PLACE, piFile);
  });
});

it("reads prompts, writes and results without decoding large bodies or changing fallback keys", () => {
  const timestamp = "2026-01-10T10:00:00.000Z";
  const data = "A".repeat(2 * 1024 * 1024);
  const image = { type: "image", source: { data } };
  const text = { type: "text", text: 'café 🚀 "ok"\n' };
  const check = <State>(format: RecordMessageFormat<State>, row: object, fast = true) => {
    const line = JSON.stringify({ timestamp, ...row });
    const context = { place: PLACE, file: "f", lineIndex: 37 };
    const quick = (source: string, state: State) => {
      const bytes = Buffer.from(source);
      return format.quick!(
        {
          bytes,
          length: bytes.length,
          includes: (name) => bytes.includes(name),
          slice: (start, end) => bytes.toString("latin1", start, end),
        },
        state,
        context,
      );
    };
    const state = format.initial();
    const expected = format.initial();
    const result = quick(line, state);
    expect(result !== undefined).toBe(fast);
    expect(result ?? format.parse(line, state, context)).toStrictEqual(
      format.parse(line, expected, context),
    );
    expect(state).toStrictEqual(expected);
    const clean = format.initial();
    expect(quick(line.slice(0, -1), clean)).toBeUndefined();
    expect(clean).toStrictEqual(format.initial());
  };
  const user = { type: "user", message: { role: "user", content: [image, text] } };
  check(claudeMessages, { ...user, uuid: "a" });
  check(claudeMessages, user, false);
  check(claudeMessages, {
    type: "user",
    uuid: "b",
    message: { content: [{ type: "tool_result", content: [image] }] },
    toolUseResult: { interrupted: true },
  });
  check(claudeMessages, {
    type: "assistant",
    uuid: "c",
    message: { content: [text, { type: "tool_use", name: "Write", input: { content: data } }] },
  });
  check(piMessages, {
    type: "message",
    id: "p",
    timestamp: Date.parse(timestamp),
    message: user.message,
  });
  check(piMessages, { type: "message", message: user.message }, false);
  check(piMessages, {
    type: "message",
    id: "q",
    message: {
      role: "assistant",
      content: [text, { type: "toolCall", name: "write", arguments: { data } }],
    },
  });
  check(piMessages, { type: "compaction", id: "r", summary: data });
  check(codexMessages, {
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [
        { type: "input_image", image_url: data },
        { type: "input_text", text: text.text },
      ],
    },
  });
});
