import { plainEnd, stringEnd } from "../src/transcript-usage.ts";
import { Buffer } from "node:buffer";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { LineBytes, TranscriptFormat } from "@loadsheet/kit";
import { expect, it } from "vite-plus/test";
import {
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

  // With listed skills & MCP server: safe calls hit quick; SKILL.md, \u, exec, mcp__, numeric ts, malformed bail cleanly.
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
    numericTs,
    ...variants(execCmd),
    execCmd.replace('"c1"', '"c1","n":01'),
    execCmd.replace('"payload":{', '"payload":{"type":"function_call"},"payload":{'),
  ]);
  // tcDup + execCmd + spawnCall + namespacedCall + patchWithSkill + valid variant of execCmd = 6
  expect(listed.quick).toBe(6);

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
