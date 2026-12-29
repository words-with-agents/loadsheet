import { valueEnd } from "../src/json-bytes.ts";
import { plainEnd, stringEnd } from "../src/transcript-usage.ts";
import { Buffer } from "node:buffer";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { LineBytes, TranscriptFormat } from "@loadsheet/kit";
import { expect, it } from "vite-plus/test";
import {
  claudeTranscripts,
  codexTranscripts,
  copilotChatTranscripts,
  copilotTranscripts,
  piTranscripts,
} from "../src/index.ts";

const bytesOf = (text: string): LineBytes => {
  const bytes = Buffer.from(text);
  return {
    bytes,
    length: bytes.length,
    includes: (ascii) => bytes.includes(ascii),
    slice: (start, end) => bytes.toString("latin1", start, end),
  };
};

// Compare after every line, including changes that only affect later events.
const compare = <State>(format: TranscriptFormat<State>, lines: string[]) => {
  const full = format.initial();
  const fast = format.initial();
  let skipped = 0;
  let quick = 0;
  for (const text of lines) {
    const line = bytesOf(text);
    const skip = format.skip?.(line, fast);
    if (skip) skipped++;
    const keep = !skip && format.markers.some((marker) => line.includes(marker));
    const facts = keep ? format.quick?.(line, fast) : [];
    if (keep && facts !== undefined) quick++;
    const label = text.slice(0, 130);
    expect(facts ?? format.parse(text, fast), label).toStrictEqual(format.parse(text, full));
    expect(fast, label).toStrictEqual(full);
  }
  expect(format.provisional?.(fast)).toStrictEqual(format.provisional?.(full));
  return { skipped, quick };
};

const fixtures = <State>(name: string, format: TranscriptFormat<State>) => {
  it(
    "matches full parsing across " + name + " fixtures, including reordered and spaced keys",
    async () => {
      const root = NodePath.join(import.meta.dirname, "fixtures");
      let files = 0;
      for await (const path of NodeFSP.glob("**/" + name + "/**/*.jsonl", { cwd: root })) {
        const lines = (await NodeFSP.readFile(NodePath.join(root, path), "utf8"))
          .split("\n")
          .filter(Boolean);
        compare(format, lines);
        compare(
          format,
          lines.map((text) =>
            JSON.stringify(
              Object.fromEntries(Object.entries(JSON.parse(text)).reverse()),
              null,
              1,
            ).replaceAll("\n", " "),
          ),
        );
        files++;
      }
      expect(files).toBeGreaterThan(0);
    },
  );
};
fixtures("copilot-chat", copilotChatTranscripts);
fixtures("copilot", copilotTranscripts);
fixtures("pi", piTranscripts);
fixtures("codex", codexTranscripts);

const timestamp = "2026-12-01T10:00:00Z";
const large = 'é🧪\n"\\'.repeat(2000);
const variants = (line: string) => [
  line.slice(0, -1),
  line.slice(0, 5000),
  line + "!",
  line.replace("é", "\\x"),
  line.replace("é", "\\u123z"),
  line.replace("é", "\t"),
  line,
];

it("keeps the first chat object and changes to a whole request, a field or a tool", () => {
  const start = JSON.stringify({
    kind: 0,
    v: {
      version: 3,
      creationDate: timestamp,
      sessionId: "s",
      requests: [{ requestId: "r", timestamp }],
    },
  });
  compare(copilotChatTranscripts, ['{"kind":3,"k":["message"]}', start]);
  compare(copilotChatTranscripts, [
    start.slice(0, -1),
    start,
    ...variants(
      JSON.stringify({
        kind: 1,
        k: ["requests", 0, "response"],
        v: [{ kind: "toolInvocationSerialized", toolCallId: large }],
      }),
    ),
  ]);
  const { skipped } = compare(copilotChatTranscripts, [
    start,
    '{"kind":1,"k":["workingDirectory","path"],"v":"file:///app"}',
    '{"kind":1,"k":["requests",0,"completionTokens"],"v":3}',
    '{"kind":1,"k":["requests",0,"model\\u0049d"],"v":"m"}',
    '{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"tool\\u0049nvocationSerialized","toolCallId":"a"}]}',
    '{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"markdownContent"}]}',
    '{"kind":1,"k":["requests",0,"response",2,"output"],"v":"toolInvocationSerialized"}',
    '{"kind":3,"k":["requests"]}',
    '{"kind":1,"k":["message"]}',
    ...["message", "variableData", "editedFileEvents"].map((field) =>
      JSON.stringify({ kind: 1, k: ["requests", 0, field], v: large }),
    ),
  ]);
  expect(skipped).toBe(7);

  // Long markdown with ANSI/unicode escapes skips, while short escaped toolInvocationSerialized falls back.
  const longAnsiStart = `\u001b[32mok\u001b[0m ${"markdown line\n".repeat(40)}`;
  const longAnsiEnd = `${"markdown line\n".repeat(40)} \u001b[0m`;
  const longQuotedUnicode = `${"code line\n".repeat(40)} const a = "\\u2192"; ${"code line\n".repeat(40)}`;
  const fullyEscapedTool = "toolInvocationSerialized"
    .split("")
    .map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");
  const unicodeResult = compare(copilotChatTranscripts, [
    start,
    JSON.stringify({
      kind: 2,
      k: ["requests", 0, "response"],
      v: [{ kind: "markdownContent", value: longAnsiStart }],
    }),
    JSON.stringify({
      kind: 2,
      k: ["requests", 0, "response"],
      v: [{ kind: "markdownContent", value: longAnsiEnd }],
    }),
    JSON.stringify({
      kind: 2,
      k: ["requests", 0, "response"],
      v: [{ kind: "markdownContent", value: longQuotedUnicode }],
    }),
    '{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"tool\\u0049nvocationSerialized","toolCallId":"u1"}]}',
    `{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"${fullyEscapedTool}","toolCallId":"u2"}]}`,
    // Repeated full request-list rewrites exercise requestId hash memoization without altering state.
    JSON.stringify({
      kind: 1,
      k: ["requests"],
      v: [
        { requestId: "r", timestamp, completionTokens: 10 },
        { requestId: "r2", timestamp, completionTokens: 20 },
      ],
    }),
    JSON.stringify({
      kind: 1,
      k: ["requests"],
      v: [
        { requestId: "r", timestamp, completionTokens: 15 },
        { requestId: "r2", timestamp, completionTokens: 25 },
      ],
    }),
  ]);
  expect(unicodeResult.skipped).toBe(3);
});

it("checks Copilot arguments and the event tail before counting a tool", () => {
  const call = JSON.stringify({
    type: "tool.execution_start",
    data: { toolName: "read", arguments: { command: large }, mcpServerName: "servidor" },
    timestamp,
  });
  const result = compare(copilotTranscripts, [
    JSON.stringify({ type: "session.start", data: { sessionId: "s" }, timestamp }),
    JSON.stringify({ type: "user.message", data: {}, timestamp }).replace("user", "\\u0075ser"),
    JSON.stringify({
      type: "system.message",
      data: { role: "system", content: "<available_skills>\n</available_skills>" },
      timestamp,
    }),
    '{"type":"system.message","data":{}}',
    '{"type":"assistant.message","data":{"type":"user.message"}}',
    '{"type":"tool.execution_complete","data":{"message":"abort"}}',
    call.replace("servidor", "café"),
    ...variants(call),
    call.replace('"timestamp"', '"agentId":"子","timestamp"'),
    call.replace('"timestamp"', '"ephemeral":true,"timestamp"'),
    call.replace('"timestamp"', '"checkpoint":true,"timestamp"'),
  ]);
  expect(result.skipped).toBe(3);
  expect(result.quick).toBeGreaterThan(0);

  // Reordered keys skip only on top-level non-kept type, never on nested or escaped type.
  const reordered = compare(copilotTranscripts, [
    JSON.stringify({ id: "e0", timestamp, type: "session.start", data: { sessionId: "s2" } }),
    JSON.stringify({
      id: "e1",
      parentId: null,
      timestamp,
      type: "tool.execution_complete",
      data: { result: large },
    }),
    JSON.stringify({
      id: 'x"type":"user.message"',
      checkpoint: false,
      type: "assistant.message",
      data: { content: large },
    }),
    JSON.stringify({
      id: "e2",
      timestamp,
      type: "system.message",
      data: { role: "system", content: "<available_skills>\n</available_skills>" },
    }),
    JSON.stringify({ id: "e3", timestamp, type: "system.message", data: { content: large } }),
    JSON.stringify({
      data: { type: "tool.execution_complete" },
      type: "user.message",
      timestamp,
    }),
    JSON.stringify({
      items: [{ type: "tool.execution_complete" }],
      type: "user.message",
      timestamp,
    }),
    '{"id":"e4","t\\u0079pe":"tool.execution_complete","data":{}}',
    '{"id":"e5","type":"user.\\u006dessage","data":{},"timestamp":"2026-12-01T10:00:00Z"}',
    '{"id":"e6","type":"tool.execution_complete","data":',
  ]);
  // e1, assistant.message, e3 (listed system.message), and malformed e6 skip.
  expect(reordered.skipped).toBe(4);
});

it("uses only the Pi message's own role", () => {
  const result = compare(piTranscripts, [
    JSON.stringify({ type: "session", version: 3, id: "s", timestamp }),
    JSON.stringify({ type: "message", timestamp, message: { role: "user" } }),
    JSON.stringify({ type: "message", timestamp, message: { role: "toolResult", content: large } }),
    '{"type":"label"}',
    '{"type":"custom"}',
    JSON.stringify({
      type: "message",
      timestamp,
      message: {
        role: "assistant",
        model: "\u00a0m\u00a0",
        content: [{ type: "text", text: large }],
        usage: { input: 7 },
      },
    }),
    ...variants(
      JSON.stringify({
        type: "message",
        timestamp,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: large },
            { type: "toolCall", name: "read" },
          ],
          usage: { input: 7 },
        },
      }),
    ),
    JSON.stringify({
      type: "message",
      extra: { message: { role: "toolResult" } },
      timestamp,
      message: { role: "user" },
    }),
    JSON.stringify({
      type: "message",
      timestamp,
      message: { role: "assistant", stopReason: "aborted" },
    }).replace("assistant", "\\u0061ssistant"),
  ]);
  expect(result.skipped).toBe(3);
  expect(result.quick).toBeGreaterThan(0);

  // Byte-level SWAR quick path covers large assistant, user, compaction, and branch_summary lines
  // while bailing cleanly on escaped fields, duplicates, or malformed JSON.
  const bigUser = JSON.stringify({
    type: "message",
    id: "u1",
    parentId: null,
    timestamp,
    message: {
      role: "user",
      content: [
        { type: "image", mimeType: "image/png", data: "A".repeat(6000) },
        { type: "text", text: "What is this?" },
      ],
    },
  });
  const bigAssistant = JSON.stringify({
    type: "message",
    id: "a1",
    parentId: "u1",
    timestamp,
    message: {
      role: "assistant",
      model: "claude-opus-4-6",
      stopReason: "aborted",
      timestamp: Date.parse(timestamp) + 500,
      content: [
        { type: "thinking", thinking: large, thinkingSignature: "sig_" + "B".repeat(2000) },
        { type: "toolCall", id: "tc1", name: "write", arguments: { path: "a.ts", content: large } },
        { type: "toolCall", id: "tc2", name: "custom_ext", arguments: {} },
        { type: "toolCall", id: "tc3" },
      ],
      usage: {
        input: 100,
        output: 50,
        reasoning: 20,
        cacheRead: 300,
        cacheWrite: 40,
        cacheWrite1h: 10,
      },
    },
  });
  const bigCompaction = JSON.stringify({
    type: "compaction",
    id: "c1",
    timestamp,
    summary: large,
    model: "claude-sonnet-4-6",
    usage: { input: 200, output: 80, cacheRead: 500, cacheWrite: 0 },
  });
  const bigBranch = JSON.stringify({
    type: "branch_summary",
    id: "b1",
    timestamp,
    summary: large,
    model: "claude-sonnet-4-6",
    usage: { input: 50, output: 20 },
  });
  const reorderedAssistant = JSON.stringify({
    message: {
      content: [
        { name: "read", type: "toolCall", arguments: { path: "x.ts", pad: "C".repeat(5000) } },
      ],
      usage: { input: 10, output: 5 },
      role: "assistant",
    },
    timestamp,
    type: "message",
  });
  const swarResult = compare(piTranscripts, [
    JSON.stringify({ type: "session", version: 3, id: "s2", timestamp }),
    bigUser,
    bigAssistant,
    bigCompaction,
    bigBranch,
    reorderedAssistant,
    // Escaped fields must bail cleanly to parse with exact parity.
    bigAssistant.replace('"toolCall"', '"tool\\u0043all"'),
    bigAssistant.replace('"write"', '"w\\u0072ite"'),
    bigAssistant.replace('"aborted"', '"\\u0061borted"'),
    // Malformed variants must bail cleanly with zero state mutation.
    ...variants(bigCompaction),
    bigUser.replace('"u1"', '"u1","n":01'),
    bigAssistant.replace('"message":{', '"message":{"role":"user"},"message":{'),
  ]);
  // bigUser + bigAssistant + bigCompaction + bigBranch + reorderedAssistant + valid variant of bigCompaction = 6
  expect(swarResult.quick).toBe(6);

  const basePiState = piTranscripts.initial();
  piTranscripts.parse(
    JSON.stringify({ type: "session", version: 3, id: "s3", timestamp }),
    basePiState,
  );
  for (const bad of [
    bigAssistant.slice(0, -5),
    `${bigAssistant}trailing`,
    bigAssistant.replace('"a1"', '"a1","n":01'),
    bigAssistant.replace("sig_", "sig_\\q"),
    bigAssistant.replace("sig_", "sig_\t"),
  ]) {
    const copy = structuredClone(basePiState);
    expect(piTranscripts.quick!(bytesOf(bad), copy)).toBeUndefined();
    expect(copy).toStrictEqual(basePiState);
  }
});

it("validates the whole Codex patch and context before counting a call or changing models", () => {
  const row = (type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload });
  const patch = row("response_item", {
    type: "custom_tool_call",
    name: "apply_patch",
    input: large,
  });
  const result = compare(codexTranscripts, [
    row("session_meta", { timestamp, id: "s", source: "cli" }),
    row("event_msg", { type: "task_started", started_at: Date.parse(timestamp) / 1000 }),
    ...variants(row("turn_context", { model: "gpt-6", instructions: large })),
    ...variants(patch),
    patch.replace("apply_patch", "apply_\\u0070atch"),
    row("event_msg", { type: "task_complete" }).replace("task_complete", "task_\\u0063omplete"),
  ]);
  expect(result.quick).toBeGreaterThanOrEqual(2);
});

it("uses byte-level quick parsing for Codex turn_context, apply_patch and safe tool calls", () => {
  const row = (type: string, payload: unknown, ts: unknown = timestamp) =>
    JSON.stringify({ timestamp: ts, type, payload });
  const pad = "é" + "a".repeat(5500);
  const skillPath = "/home/u/.agents/skills/review/SKILL.md";
  const listedWorld = row("world_state", {
    state: {
      host_skills: { body: `- review: Reviews PRs. (file: ${skillPath})` },
      tools: { mcp__srv: "Server" },
    },
  });
  const tcDup = row("turn_context", { model: "gpt-6", instructions: pad }).replace(
    '"gpt-6"',
    '"gpt-6","model":"o4-mini"',
  );
  const execCmd = row("response_item", {
    type: "function_call",
    name: "exec_command",
    arguments: JSON.stringify({ cmd: `echo ${pad}` }),
    call_id: "c1",
  });
  const spawnCall = row("response_item", {
    type: "function_call",
    name: "spawn_agent",
    arguments: JSON.stringify({ prompt: pad }),
    call_id: "c2",
  });
  const namespacedCall = row("response_item", {
    type: "function_call",
    name: "sleep",
    namespace: "clock",
    arguments: JSON.stringify({ seconds: 1, note: pad }),
    call_id: "c3",
  });
  const patchWithSkill = row("response_item", {
    type: "custom_tool_call",
    name: "apply_patch",
    input: `*** ${skillPath} \\u0041 ${pad}`,
    call_id: "c4",
  });
  const skillRead = row("response_item", {
    type: "function_call",
    name: "exec_command",
    arguments: JSON.stringify({ cmd: `cat ${skillPath} # ${pad}` }),
    call_id: "c5",
  });
  const escapedSkill = row("response_item", {
    type: "function_call",
    name: "exec_command",
    arguments: `{"cmd":"cat /home/u/.agents/skills/review/\\u0053KILL.md # ${pad}"}`,
    call_id: "c6",
  });
  const codeExec = row("response_item", {
    type: "custom_tool_call",
    name: "exec",
    input: `await tools.mcp__srv__go(); // ${pad}`,
    call_id: "c7",
  });
  const mcpCall = row("response_item", {
    type: "function_call",
    name: "mcp__srv__go",
    arguments: JSON.stringify({ body: pad }),
    call_id: "c8",
  });
  const numericTs = row(
    "response_item",
    { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: pad }) },
    Date.parse(timestamp) / 1000,
  );

  // Without listed skills, even SKILL.md / \u function_call takes quick path.
  const unlisted = compare(codexTranscripts, [
    row("session_meta", { timestamp, id: "s0", source: "cli" }),
    row("event_msg", { type: "task_started", started_at: Date.parse(timestamp) / 1000 }),
    skillRead,
    escapedSkill,
  ]);
  expect(unlisted.quick).toBe(2);

  // Escapes that can spell SKILL.md require the argument text. ANSI escapes do not.
  const listed = compare(codexTranscripts, [
    row("session_meta", { timestamp, id: "s1", source: "cli" }),
    listedWorld,
    row("event_msg", { type: "task_started", started_at: Date.parse(timestamp) / 1000 }),
    tcDup,
    execCmd,
    spawnCall,
    namespacedCall,
    patchWithSkill,
    skillRead,
    escapedSkill,
    codeExec,
    mcpCall,
    execCmd.replace("echo", "\\u001becho"),
    skillRead.replace("SKILL.md", "\\u0053KILL.md"),
    numericTs,
    ...variants(execCmd),
    execCmd.replace('"c1"', '"c1","n":01'),
    execCmd.replace('"payload":{', '"payload":{"type":"function_call"},"payload":{'),
  ]);
  expect(listed.quick).toBe(8);

  // Verify quick bails with zero state mutation on malformed lines and copying state.
  const baseState = codexTranscripts.initial();
  codexTranscripts.parse(row("session_meta", { timestamp, id: "s2", source: "cli" }), baseState);
  for (const bad of [
    execCmd.replace('"c1"', '"c1","n":01'),
    execCmd.replace(pad, `${pad}\t`),
    execCmd.replace(pad, `${pad}\\q`),
    execCmd.slice(0, -5),
    `${execCmd}trailing`,
  ]) {
    const copy = structuredClone(baseState);
    expect(codexTranscripts.quick!(bytesOf(bad), copy)).toBeUndefined();
    expect(copy).toStrictEqual(baseState);
  }
  const copyingState = structuredClone(baseState);
  copyingState.copying = true;
  expect(codexTranscripts.quick!(bytesOf(execCmd), copyingState)).toBeUndefined();
});

it("finds closing quotes after even runs of escapes and skips escaped quotes", () => {
  for (const text of [
    "",
    "café",
    "a".repeat(100_000),
    "a".repeat(60) + "\n",
    'a"b',
    "c\\",
    '\\"',
    "a\nb",
  ]) {
    const token = JSON.stringify(text);
    const bytes = new TextEncoder().encode(`x${token},"later\\n"`);
    const close = new TextEncoder().encode(token).length;
    expect(stringEnd(bytes, 1)).toBe(close);
    expect(plainEnd(bytes, 1)).toBe(token.includes("\\") ? -1 : close);
  }
  for (const text of ['"a', '"a\\', '"a\\"']) {
    const bytes = new TextEncoder().encode(text);
    expect(stringEnd(bytes, 0)).toBe(-1);
    expect(plainEnd(bytes, 0)).toBe(-1);
  }
});

it("validates controls, quotes and escapes at all word alignments", () => {
  for (let offset = 0; offset < 4; offset++) {
    for (const body of [
      "abc",
      "a\\u001b",
      "\\u00ff",
      "\\uFFFF",
      "\\u123z",
      "\\u00",
      "\\q",
      "\t",
      "\0",
      '\\"',
      "\\\\",
      "café🚀",
    ]) {
      const text = '"abcdefgh' + body + 'ijklmnop"';
      const encoded = Buffer.from(text);
      const bytes = new Uint8Array(offset + encoded.length).subarray(offset);
      bytes.set(encoded);
      if (["\\u123z", "\\u00", "\\q", "\t", "\0"].includes(body)) {
        expect(() => valueEnd(bytes, 0)).toThrow();
      } else {
        expect(valueEnd(bytes, 0)).toBe(encoded.length);
      }
    }
  }
});

it("validates large Copilot chat responses and results, including escaped tool names", () => {
  const start = JSON.stringify({
    kind: 0,
    v: {
      version: 3,
      creationDate: timestamp,
      sessionId: "s",
      requests: [{ requestId: "r", timestamp }],
    },
  });
  const data = "é" + "A".repeat(2 * 1024 * 1024);
  const response = JSON.stringify({
    kind: 2,
    k: ["requests", 0, "response"],
    v: [
      { kind: "markdownContent", value: data },
      {
        kind: "toolInvocationSerialized",
        toolCallId: "a",
        startedAt: timestamp,
        source: { type: "mcp", label: "café" },
        resultDetails: data,
      },
    ],
  }).replace("toolInvocationSerialized", "\\u0074oolInvocationSerialized");
  const result = JSON.stringify({
    kind: 1,
    k: ["requests", 0, "result"],
    v: { metadata: { resolvedModel: "test", toolCallRounds: [{ timestamp }] }, response: data },
  });
  const counts = compare(copilotChatTranscripts, [
    start,
    ...variants(response),
    ...variants(result),
  ]);
  expect(counts.quick).toBe(2);
});

it("handles large Copilot prompts, Codex images and numeric Pi entries", () => {
  const data = "A".repeat(2 * 1024 * 1024);
  const cli = compare(copilotTranscripts, [
    JSON.stringify({ type: "session.start", data: { sessionId: "s" }, timestamp }),
    JSON.stringify({
      type: "session.tool_baseline",
      data: { tools: [{ name: "read" }, { name: "read" }] },
      timestamp,
    }),
    JSON.stringify({ type: "user.message", data: { content: data }, timestamp }),
    JSON.stringify({
      type: "tool.execution_start",
      data: { toolName: "read", arguments: { data } },
      timestamp,
    }),
  ]);
  expect(cli.quick).toBe(2);
  const codex = compare(codexTranscripts, [
    JSON.stringify({
      timestamp,
      type: "session_meta",
      payload: { id: "s", source: "cli", timestamp },
    }),
    JSON.stringify({
      timestamp,
      type: "event_msg",
      payload: { type: "task_started", started_at: Date.parse(timestamp) / 1000 },
    }),
    JSON.stringify({
      timestamp,
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "café" },
          { type: "input_image", image_url: data },
        ],
      },
    }),
  ]);
  expect(codex.quick).toBe(1);
  const pi = compare(piTranscripts, [
    JSON.stringify({ type: "session", version: 3, id: "s", timestamp }),
    JSON.stringify({
      type: "message",
      timestamp: Date.parse(timestamp),
      message: { role: "toolResult", content: data },
    }),
    JSON.stringify({
      type: "message",
      timestamp: Date.parse(timestamp),
      message: { role: "user", content: "x".repeat(600) },
    }),
  ]);
  expect(pi).toStrictEqual({ skipped: 1, quick: 1 });
});

it("leaves ordinary Claude prompts and escaped tool results to the parser", () => {
  const base = { type: "user", entrypoint: "cli", sessionId: "s", timestamp };
  const lines = [
    JSON.stringify({ ...base, message: { content: "hi" } }),
    JSON.stringify({ ...base, message: { content: "ordinary prompt" } }),
    JSON.stringify({
      ...base,
      message: { content: [{ type: "tool_result", tool_use_id: "id", content: "ok" }] },
    }).replace("tool_result", "\\u0074ool_result"),
  ];
  expect(compare(claudeTranscripts, lines).quick).toBe(0);
});

it("finds escaped quotes and missing terminators on both sides of the scalar loop", () => {
  for (const n of [0, 29, 30, 31, 32, 33, 64]) {
    const bytes = Buffer.from(JSON.stringify("a".repeat(n) + '\\"\\'));
    expect(stringEnd(bytes, 0)).toBe(bytes.length - 1);
    expect(stringEnd(bytes.subarray(0, -1), 0)).toBe(-1);
  }
});

it("uses the Codex head only for the matching bytes and keeps open MCP calls plain", () => {
  const row = (type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload });
  const state = codexTranscripts.initial();
  codexTranscripts.parse(row("session_meta", { timestamp, id: "s", source: "cli" }), state);
  state.servers.push("srv");
  const small = bytesOf(row("turn_context", { model: "gpt-6" }));
  expect(codexTranscripts.skip!(small, state)).toBe(false);
  expect(
    codexTranscripts.quick!(
      {
        ...small,
        includes: () => {
          throw new Error("redundant scan");
        },
      },
      state,
    ),
  ).toBeUndefined();
  const compact = bytesOf(row("compacted", {}));
  expect(codexTranscripts.skip!(compact, state)).toBe(false);
  expect(codexTranscripts.quick!(small, state)).toBeUndefined();
  codexTranscripts.parse(
    row("response_item", {
      type: "function_call",
      name: "mcp__srv__read",
      call_id: "c",
      arguments: "{}",
    }),
    state,
  );
  expect(Object.keys(state.mcpCalls!)).toHaveLength(1);
  expect(Object.getPrototypeOf(state.mcpCalls!)).toBe(Object.prototype);
  expect(state.mcpCalls).toStrictEqual(structuredClone(state.mcpCalls));
});
