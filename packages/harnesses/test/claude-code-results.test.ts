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

  it("reads large assistant lines with tools, usage and UTF-8 payloads identically to parse", () => {
    const pad = `// ✓ Handle UTF-8 — résumé café naïve → fast path 日本語 "quoted" \\n\n`.repeat(
      80,
    );
    const usage = {
      input_tokens: 120,
      output_tokens: 45,
      cache_creation_input_tokens: 30,
      cache_read_input_tokens: 900,
      cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 },
      output_tokens_details: { thinking_tokens: 25 },
    };
    const listedMcp = JSON.stringify({
      ...head(false),
      attachment: {
        type: "deferred_tools_delta",
        addedNames: ["mcp__srv__listed"],
        addedLines: ["- mcp__srv__listed"],
      },
      type: "attachment",
      ...at,
    });
    const makeAssistant = (
      side: boolean,
      content: unknown[],
      extraMsg: object = {},
      extraTop: object = {},
    ) =>
      JSON.stringify({
        ...head(side),
        message: {
          model: "claude-opus-5-5",
          id: "msg_big",
          role: "assistant",
          content,
          usage,
          ...extraMsg,
        },
        type: "assistant",
        timestamp: "2026-11-10T10:00:15.000Z",
        entrypoint: "cli",
        version: "2.1.0",
        ...extraTop,
      });

    let state = after([user(false, "go"), listedMcp, user(false, "start")]);
    const lines = [
      // First large assistant line (emits tokens, usage-tokens, usage-turn duration, tool calls).
      makeAssistant(false, [
        { type: "thinking", thinking: pad },
        call("w1", "Write", { file_path: "a.ts", content: pad }),
        call("s1", "Skill", { skill: "/review" }),
        call("a1", "Agent", { subagent_type: "perf-hunter" }),
        call("m1", "mcp__srv__listed", { body: pad }),
      ]),
      // Same message id deduplicates usage-tokens, still tracks tool calls and open turn.
      makeAssistant(false, [
        { type: "text", text: pad },
        call("e1", "Edit", { old_string: pad, new_string: "ok" }),
      ]),
      // Retiring calls added by quickAssistant exercises pendingSizes accuracy.
      user(false, [result("w1"), result("e1", { is_error: true }), result("m1")]),
      // Next request with synthetic model emits no tokens.
      makeAssistant(false, [{ type: "text", text: pad }], {
        id: "msg_syn",
        model: "<synthetic>",
      }),
      // Float/exponent/negative/16+ digit usage counts match count() semantics.
      makeAssistant(false, [{ type: "thinking", thinking: pad }], {
        id: "msg_nums",
        usage: {
          input_tokens: 12.9,
          output_tokens: 1e3,
          cache_creation_input_tokens: -5,
          cache_read_input_tokens: 1,
        },
      }).replace('"cache_read_input_tokens":1', '"cache_read_input_tokens":9007199254740993'),
    ];
    let read = 0;
    for (const line of lines) {
      const step = both(line, state);
      if (step.read) read += 1;
      state = step.state;
    }
    expect(read).toBe(5);
    expect(Object.keys(state.calls ?? {})).toHaveLength(2);

    // Subagent large assistant line without mcp__ uses quick; with mcp__ bails for parentNames.
    const subState = after([assistant(true, [call("init")])]);
    expect(
      both(
        makeAssistant(true, [
          { type: "thinking", thinking: pad },
          call("sub1", "Read", { path: "x" }),
        ]),
        subState,
      ).read,
    ).toBe(true);
    expect(
      both(
        makeAssistant(true, [
          { type: "thinking", thinking: pad },
          call("sub2", "mcp__srv__listed", { x: 1 }),
        ]),
        subState,
      ).read,
    ).toBe(false);
  });

  it("bails cleanly on short, stateful, escaped and malformed assistant lines", () => {
    const pad = "x".repeat(3000);
    const valid = JSON.stringify({
      ...head(false),
      message: {
        model: "claude-opus-5-5",
        id: "msg_adv",
        role: "assistant",
        content: [
          { type: "thinking", thinking: pad },
          call("t1", "Write", { content: pad }),
          call("sk", "Skill", { skill: "/review" }),
          call("ag", "Agent", { subagent_type: "Plan" }),
        ],
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_creation: { ephemeral_5m_input_tokens: 10 },
          output_tokens_details: { thinking_tokens: 5 },
        },
      },
      type: "assistant",
      timestamp: "2026-11-10T10:00:10.000Z",
      entrypoint: "cli",
      version: "2.1.0",
    });
    const ready = STATES["main, calls waiting"]!;

    // Baseline valid line hits quick.
    expect(both(valid, ready).read).toBe(true);
    // Short assistant line stays on JSON.parse.
    expect(both(assistant(false, [call("short")]), ready).read).toBe(false);
    // First line / pending listing bail out.
    expect(both(valid, STATES["first line"]!).read).toBe(false);
    expect(both(valid, STATES["pending listing"]!).read).toBe(false);
    // Unlisted MCP call on main chain bails for replay tracking.
    expect(both(valid.replace('"Write"', '"mcp__srv__unlisted"'), ready).read).toBe(false);

    // Special, escaped, duplicate-key and malformed RFC 8259 variants.
    const adversarial = [
      valid.replace(
        '"type":"assistant"',
        '"type":"assistant","isApiErrorMessage":true,"error":"rate_limit"',
      ),
      valid.replace('"type":"assistant"', '"type":"assistant","type":"user"'),
      valid.replace('"Write"', '"W\\u0072ite"'),
      valid.replace('"claude-opus-5-5"', '"claude-opus-\\u0035-5"'),
      valid.replace('"/review"', '"/rev\\u0069ew"'),
      valid.replace('"skill":"/review"', '"sk\\u0069ll":"/review"'),
      valid.replace('"Plan"', '"Pl\\u0061n"'),
      valid.replace('"type":"tool_use"', '"type":"tool_\\u0075se"'),
      valid.replace('"usage":{', '"usage":{"input_tokens":999},"usage":{'),
      valid.replace(
        '"cache_creation":{"ephemeral_5m_input_tokens":10}',
        '"cache_creation":{"ephemeral_5m_input_tokens":10},"cache_creation":null',
      ),
      valid.replace('"message":{', '"message":null,"extra":{'),
      // Strict RFC 8259 rejections:
      valid.replace('"input_tokens":100', '"input_tokens":01'),
      valid.replace('"input_tokens":100', '"input_tokens":-01'),
      valid.replace('"input_tokens":100', '"input_tokens":1.'),
      valid.replace('"input_tokens":100', '"input_tokens":1e'),
      valid.replace(`"thinking":"${pad}"`, `"thinking":"${pad}\t"`),
      valid.replace(`"thinking":"${pad}"`, `"thinking":"${pad}\\q"`),
      valid.replace(`"thinking":"${pad}"`, `"thinking":"${pad}\\u12G4"`),
      valid.slice(0, -5),
      `${valid}garbage`,
      `${valid},`,
    ];
    for (const line of adversarial) {
      both(line, ready);
    }
    // Every malformed line must bail rather than return quick facts.
    for (const bad of adversarial.slice(-10)) {
      expect(both(bad, ready).read, bad.slice(0, 80)).toBe(false);
    }
  });
});
