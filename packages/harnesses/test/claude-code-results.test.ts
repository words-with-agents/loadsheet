import { Buffer } from "node:buffer";
import type { Fact, LineBytes } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import { claudeTranscripts, type ClaudeState } from "../src/index.ts";

const bytes = (buffer: Buffer): LineBytes => ({
  length: buffer.length,
  bytes: buffer,
  includes: (ascii) => buffer.includes(ascii, 0, "latin1"),
  slice: (start, end) => buffer.toString("latin1", start, end ?? buffer.length),
});
const fork = (state: ClaudeState) => claudeTranscripts.forkState!(state);

/**
 * Reads one line from its bytes and parses it, each on its own copy of `state`. Where the bytes
 * give an answer, it must be parse's, with the same state after; where they do not, the state is
 * left as it was. Returns parse's copy, whose pending labels the next line needs.
 */
const both = (line: string, state: ClaudeState) => {
  const quick = fork(state);
  const parsed = fork(state);
  const facts = claudeTranscripts.quick!(bytes(Buffer.from(line)), quick);
  const expected = claudeTranscripts.parse(line, parsed);
  if (facts === undefined) expect(quick, line).toEqual(state);
  else {
    expect(facts, line).toEqual(expected);
    expect(quick, line).toEqual(parsed);
  }
  return { read: facts !== undefined, facts: expected, state: parsed };
};

const at = { timestamp: "2026-11-10T10:00:00.000Z", entrypoint: "cli", version: "2.1.0" };
const head = (side: boolean) => ({
  parentUuid: "4f1c2d3e-0000-4000-8000-000000000000",
  isSidechain: side,
  ...(side ? { agentId: "a0780ba1b25e12d91" } : {}),
  userType: "external",
  cwd: "/home/jo/app",
  sessionId: "5f1c2d3e-0000-4000-8000-000000000000",
});
const user = (side: boolean, content: unknown, extra: object = {}) =>
  JSON.stringify({
    ...head(side),
    type: "user",
    message: { role: "user", content },
    uuid: "u",
    ...at,
    ...extra,
  });
const assistant = (side: boolean, content: unknown[]) =>
  JSON.stringify({
    ...head(side),
    message: { model: "claude-opus-5-5", id: "msg_1", role: "assistant", content },
    type: "assistant",
    ...at,
  });
const listing = JSON.stringify({
  ...head(false),
  attachment: {
    type: "mcp_instructions_delta",
    addedNames: ["srv"],
    addedBlocks: ["use it"],
  },
  type: "attachment",
  ...at,
});
const call = (id: string, name = "Bash", input: object = {}) => ({
  type: "tool_use",
  id,
  name,
  input,
});
const result = (id: unknown, extra: object = {}) => ({
  type: "tool_result",
  tool_use_id: id,
  content: [{ type: "text", text: 'x "is_error":true "tool_use_id":"b" {"type":"text"}' }],
  ...extra,
});

/** The state after `lines`, parsed in order. */
const after = (lines: string[]) => {
  let state = claudeTranscripts.initial();
  for (const line of lines) {
    state = fork(state);
    claudeTranscripts.parse(line, state);
  }
  return state;
};
// Four calls wait: Bash `a` and `b`, `mcp__srv__go` (`m`), which no listing named, and Read `r`.
const CALLS = [call("a"), call("b"), call("m", "mcp__srv__go"), call("r", "Read")];
const STATES: Record<string, ClaudeState> = {
  "main, calls waiting": after([
    user(false, "go"),
    listing,
    user(false, "go"),
    assistant(false, CALLS),
  ]),
  "subagent, calls waiting": after([assistant(true, CALLS)]),
  "subagent, an Agent call waiting": after([
    assistant(true, [...CALLS, call("s", "Agent", { subagent_type: "Plan" })]),
  ]),
  "pending command": after([
    user(false, "go"),
    assistant(false, CALLS),
    user(false, "<command-message>a</command-message>\n<command-name>/a</command-name>"),
  ]),
  "pending listing": after([user(false, "go"), assistant(false, CALLS), listing]),
  "nothing waiting": after([user(false, "go")]),
  "first line": claudeTranscripts.initial(),
};

const spaced = (line: string) => JSON.stringify(JSON.parse(line), null, 1).replace(/\n\s*/gu, " ");
const LINES = [false, true].flatMap((side) => [
  user(side, [result("a")]),
  user(side, [result("a", { is_error: true })]),
  user(side, [result("a", { is_error: false }), result("b", { is_error: true }), result("z")]),
  user(side, [result("m")]),
  user(side, [result("m", { is_error: true })]),
  user(side, [result("a"), result("b"), result("m"), result("r")]),
  user(side, [result(1), result(null), result("a")]),
  user(side, [result("a")], { toolUseResult: { stdout: "x", interrupted: false } }),
  user(side, [result("a")], { toolUseResult: { stdout: "x", interrupted: true } }),
  user(side, [result("a")], { toolUseResult: { agentId: "a1b2c3", status: "completed" } }),
  user(side, [result("a")], { toolUseResult: "Error: no" }),
  user(side, [result("a")], { origin: { kind: "task-notification" } }),
  user(side, [result("a")], { isMeta: true }),
  user(side, [result("a"), { type: "text", text: "<command-message>a</command-message>" }]),
  user(side, [{ type: "text", text: "go" }, result("a")]),
  user(side, [{ type: "image", source: {} }, result("a")]),
  user(side, [result("a")], { message: { role: "user", content: [result("b")] } }),
  user(side, "plain prompt"),
  user(side, []),
  user(side, [result("é")]),
  // An Agent call's answer in a subagent's transcript.
  user(side, [
    result("s", {
      content: [{ type: "text", text: "done\nagentId: a1b2c3d4e5f6 (x)\n<usage>x</usage>" }],
    }),
  ]),
  assistant(side, [{ type: "tool_result", tool_use_id: "a" }]),
  JSON.stringify({ type: "user", isSidechain: side, message: { content: [result("a")] }, ...at }),
  JSON.stringify({ message: { content: [result("a")] }, type: "user", isSidechain: side, ...at }),
]);
// Lines written with escapes, duplicate keys, or not as JSON, by hand.
const ok = user(false, [result("a")]);
const HAND = [
  ok.replace('"tool_use_id":"a"', '"tool_use_id":"\\u0061"'),
  ok.replace('"tool_use_id":"a"', '"tool_use_id":"a","is_\\u0065rror":true'),
  ok.replace('"tool_use_id":"a"', '"tool_use_id":"a","is_error":true,"is_error":false'),
  ok.replace('"tool_use_id":"a"', '"tool_use_id":"a","is_error":false,"is_error":true'),
  ok.replace('"tool_use_id":"a"', '"tool_use_id":"b","tool_use_id":"a"'),
  ok.replace('"tool_use_id":"a"', '"tool_use_id":"a","type":"text"'),
  ok.replace('"type":"tool_result"', '"type":"tool_\\u0072esult"'),
  ok.replace('"type":"user"', '"type":"user","type":"assistant"'),
  ok.replace('"type":"user"', '"t\\u0079pe":"assistant","type":"user"'),
  ok.replace('"isSidechain":false', '"isSidechain":true,"isSidechain":false'),
  ok.replace('"isSidechain":false', '"isSidechain":false,"isSidechain":true'),
  ok.replace('"role":"user"', '"content":[],"role":"user"'),
  ok.replace('"uuid":"u"', '"uuid":"u","message":{"content":[]}'),
  ok.replace('"uuid":"u"', '"uuid":"u","\\u006frigin":1'),
  ok.replace('"uuid":"u"', '"uuid":"u","toolUseResult":{"interrupted":true},"toolUseResult":1'),
  ok.replace(
    '"uuid":"u"',
    '"uuid":"u","n":-1.5e3,"z":0,"t":true,"f":false,"x":null,"s":"\\"\\\\\\/\\b\\f\\n\\r\\t\\u00e9"',
  ),
  // Not JSON: a raw control byte, a bad escape, a bad number, trailing bytes, cut short.
  ok.replace('"uuid":"u"', '"uuid":"u\t"'),
  ok.replace('"uuid":"u"', '"uuid":"\\x"'),
  ok.replace('"uuid":"u"', '"uuid":01'),
  ok.replace('"uuid":"u"', '"uuid":tru'),
  `${ok}x`,
  `${ok},`,
  ok.slice(0, -1),
  ok.slice(0, ok.indexOf('"uuid"')),
  `﻿${ok}`,
  `[${ok}]`,
  ok.replace('"text":"x', `"text":${"[".repeat(300)}${"]".repeat(300)},"t":"x`),
  "",
  // Long strings, read four bytes at a time, with a quote, an escape or a control byte at each
  // place within four bytes.
  ...Array.from({ length: 8 }, (_, shift) => {
    const run = "x".repeat(16 + shift);
    return [
      `"${run}\\"é${run}"`,
      `"${run}\\\\"`,
      `"${run}\\u00e9\\/${run}"`,
      `"${run}\n${run}"`,
      `"${run}\\u12G4"`,
      `"${run}\\q"`,
      `"${run}${String.fromCharCode(0x7f)}"`,
    ].map((value) => ok.replace('"uuid":"u"', `"uuid":${value}`));
  }).flat(),
];

describe("claudeTranscripts.quick", () => {
  it("reads a line of tools' results as parse does, or leaves it to parse", () => {
    let read = 0;
    let all = 0;
    for (const line of [
      ...LINES,
      ...LINES.map(spaced),
      ...LINES.map((line) => ` ${line}\t`),
      ...HAND,
    ]) {
      for (const state of Object.values(STATES)) {
        all += 1;
        if (both(line, state).read) read += 1;
      }
    }
    expect(read).toBeGreaterThan(all / 8);
  });

  it("retires calls, counts errors and names unlisted tools across a transcript", () => {
    let state = STATES["main, calls waiting"]!;
    const facts: Fact[] = [];
    let read = 0;
    for (const line of [
      user(false, [result("a")]),
      user(false, [result("b", { is_error: true })]),
      user(false, [result("m")]),
      assistant(false, [call("m2", "mcp__srv__go")]),
      user(false, [result("m2", { is_error: true }), result("r")]),
    ]) {
      const step = both(line, state);
      if (step.read) read += 1;
      facts.push(...step.facts);
      state = step.state;
    }
    expect(read).toBe(4);
    expect(state.calls).toBeUndefined();
    expect(state.listedMcpTools).toEqual({ "mcp:srv/go": true });
    expect(
      facts.flatMap((fact) =>
        fact.type === "usage-tool" && fact.calls === 0
          ? [[fact.tool, fact.errors ?? 0, fact.named ?? fact.threadTool ?? ""]]
          : [],
      ),
    ).toEqual([
      ["Bash", 1, ""],
      ["mcp:srv", 0, "mcp:srv/go"],
      ["mcp:srv", 1, "mcp:srv/go"],
    ]);
  });

  it("leaves prompts, stops and an Agent call's answer to parse", () => {
    const main = STATES["main, calls waiting"]!;
    expect(both(user(false, [result("a")]), main).read).toBe(true);
    expect(both(user(false, "go"), main).read).toBe(false);
    expect(
      both(user(false, [result("a")], { toolUseResult: { interrupted: true } }), main).read,
    ).toBe(false);
    expect(both(user(false, [result("a")], { toolUseResult: { agentId: "x" } }), main).read).toBe(
      false,
    );
    expect(both(user(true, [result("s")]), STATES["subagent, an Agent call waiting"]!).read).toBe(
      false,
    );
    expect(both(user(false, [result("a")]), STATES["pending listing"]!).read).toBe(false);
  });
});
