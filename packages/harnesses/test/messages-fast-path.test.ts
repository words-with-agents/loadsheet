import { Buffer } from "node:buffer";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { LineBytes, Place } from "@loadsheet/kit";
import { readMessages, type MessageFormat, type SessionMessages } from "@loadsheet/kit/messages";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { jsonRecord } from "../src/json.ts";
import {
  claudeMessages,
  codexMessages,
  piMessages,
  type ClaudeMessagesState,
  type CodexMessagesState,
  type RecordMessageFormat,
} from "../src/messages.ts";

const bytes = (buffer: Buffer): LineBytes => ({
  length: buffer.length,
  bytes: buffer,
  includes: (ascii) => buffer.includes(ascii, 0, "latin1"),
  slice: (start, end) => buffer.toString("latin1", start, end ?? buffer.length),
});

const FIXTURES = NodePath.join(import.meta.dirname, "fixtures/messages");
const PLACE: Place = { home: "/home/user", env: { CLAUDE_CONFIG_DIR: FIXTURES } };
const CODEX_PLACE: Place = {
  home: "/home/user",
  env: { CODEX_HOME: NodePath.join(FIXTURES, "codex") },
};

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const withoutFastPath = <State>(format: MessageFormat<State>): MessageFormat<State> => ({
  harness: format.harness,
  roots: (place) => format.roots(place),
  ...(format.fromPath ? { fromPath: (path) => format.fromPath!(path) } : {}),
  markers: format.markers,
  initial: () => format.initial(),
  parse: (line, state, context) => format.parse(line, state, context),
});

const collect = async (
  place: Place,
  formats: readonly MessageFormat[],
): Promise<SessionMessages[]> => {
  const sessions: SessionMessages[] = [];
  for await (const session of readMessages({
    place,
    formats,
    since: 0,
    until: Date.parse("2030-01-01T00:00:00.000Z"),
  })) {
    sessions.push(session);
  }
  return sessions;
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

describe("messages fast path and parseRecord parity", () => {
  it("parseRecord matches parse across every Claude Code, Codex, and Pi line including malformed inputs", () => {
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

  it("claudeMessages.skip and quick match parse on valid, adversarial, malformed, and truncated lines", () => {
    const base = {
      parentUuid: "4f1c2d3e-0000-4000-8000-000000000000",
      isSidechain: false,
      userType: "external",
      cwd: "/home/user/site",
      sessionId: "5e55a000-0000-4000-8000-00000000000a",
      version: "2.1.0",
      entrypoint: "cli",
    };
    const at = "2026-01-10T10:05:00.000Z";
    const resultBlock = (extra: object = {}) => ({
      type: "tool_result",
      tool_use_id: "toolu_1",
      content: 'output with \\"quotes\\" and \\n newlines {"type":"text"}',
      ...extra,
    });
    const okToolResult = JSON.stringify({
      ...base,
      type: "user",
      message: { role: "user", content: [resultBlock()] },
      toolUseResult: { stdout: "ok", interrupted: false },
      uuid: "u-1",
      timestamp: at,
    });
    const cases = [
      okToolResult,
      `${okToolResult}\r`,
      JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: [resultBlock({ is_error: true })] },
        toolUseResult: "Error: failed",
        uuid: "u-2",
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: [resultBlock()] },
        toolUseResult: { stdout: "x", interrupted: true },
        uuid: "u-3",
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: [resultBlock()] },
        toolUseResult: { agentId: "a1b2c3", status: "completed" },
        uuid: "u-4",
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: [resultBlock()] },
        isMeta: true,
        uuid: "u-5",
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: [resultBlock()] },
        isCompactSummary: true,
        uuid: "u-6",
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: [resultBlock()] },
        origin: { kind: "task-notification" },
        uuid: "u-7",
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        type: "user",
        message: {
          role: "user",
          content: [resultBlock(), { type: "text", text: "[Request interrupted by user]" }],
        },
        uuid: "u-8",
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: [] },
        uuid: "u-9",
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: [resultBlock()] },
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        isSidechain: true,
        agentId: "a1b2c3",
        type: "user",
        message: { role: "user", content: [resultBlock()] },
        uuid: "u-side",
        timestamp: at,
      }),
      JSON.stringify({ ...base, type: "progress", data: { out: "x" }, timestamp: at }),
      JSON.stringify({ ...base, type: "system", subtype: "compact_boundary", timestamp: at }),
      JSON.stringify({
        ...base,
        attachment: { type: "skill_listing", names: ["a"], content: "- a" },
        type: "attachment",
        timestamp: at,
      }),
      JSON.stringify({
        ...base,
        attachment: { type: "queued_command", prompt: "hello", source_uuid: "q-1" },
        type: "attachment",
        timestamp: at,
      }),
      // Adversarial duplicate keys, escaped keys, non-ASCII, trailing garbage, truncated
      okToolResult.replace('"type":"tool_result"', '"type":"tool_result","type":"text"'),
      okToolResult.replace('"uuid":"u-1"', '"uuid":"u-1","uuid":"u-2"'),
      okToolResult.replace('"uuid":"u-1"', '"uuid":"u-\\u0031"'),
      okToolResult.replace('"uuid":"u-1"', '"uuid":"u-é"'),
      `${okToolResult} trailing`,
      okToolResult.slice(0, -10),
      '{"type":"user","broken":',
      "null",
    ];
    const states: ClaudeMessagesState[] = [
      {},
      { via: "cli", folder: "~/site" },
      { via: "cli", folder: "~/site", calls: ["some-call-hash"] },
      { via: "cli", folder: "~/site", command: { hash: "cmd", lineIndex: 4 } },
    ];
    let quickHits = 0;
    let skipHits = 0;
    for (const initial of states) {
      for (let i = 0; i < cases.length; i += 1) {
        const line = cases[i]!;
        const stripped = line.replace(/\r$/u, "");
        const view = bytes(Buffer.from(stripped));
        const context = {
          place: PLACE,
          source: { child: false, thread: "t1" },
          file: "f",
          lineIndex: 5,
        };
        const skipState = structuredClone(initial);
        const skipped = claudeMessages.skip!(view, skipState);
        expect(skipState).toEqual(initial);
        const parseState = structuredClone(initial);
        const expected = claudeMessages.parse(stripped, parseState, context);
        if (skipped) {
          skipHits += 1;
          expect(expected, `skipped mismatch: ${line.slice(0, 120)}`).toEqual([]);
          expect(parseState).toEqual(initial);
          continue;
        }
        const quickState = structuredClone(initial);
        const fast = claudeMessages.quick!(view, quickState, context);
        if (fast !== undefined) {
          quickHits += 1;
          expect(fast, `quick mismatch: ${line.slice(0, 120)}`).toEqual(expected);
          expect(quickState).toEqual(parseState);
        } else {
          expect(quickState).toEqual(initial);
        }
      }
    }
    expect(quickHits).toBeGreaterThan(0);
    expect(skipHits).toBeGreaterThan(0);
  });

  it("codexMessages.skip matches parse across line types and states", () => {
    const at = "2026-01-10T10:05:00.000Z";
    const lines = [
      JSON.stringify({ timestamp: at, type: "compacted", payload: { replacement_history: [] } }),
      JSON.stringify({
        timestamp: at,
        type: "turn_context",
        payload: { cwd: "/a", model: "gpt-5" },
      }),
      JSON.stringify({ timestamp: at, type: "world_state", payload: { host_skills: [] } }),
      JSON.stringify({
        timestamp: at,
        type: "event_msg",
        payload: { type: "token_count", info: {} },
      }),
      JSON.stringify({
        timestamp: at,
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "McpToolCall", server: "s", tool: "t" } },
      }),
      JSON.stringify({
        timestamp: at,
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "SubAgentActivity", kind: "completed", agent_path: "/a" },
        },
      }),
      JSON.stringify({
        timestamp: at,
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "c1",
          output: 'contains "user" and "assistant"',
        },
      }),
      JSON.stringify({
        timestamp: at,
        type: "response_item",
        payload: { type: "reasoning", summary: [{ type: "summary_text", text: '"user"' }] },
      }),
      JSON.stringify({
        timestamp: at,
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "hi" }],
        },
      }),
      JSON.stringify({
        timestamp: at,
        type: "response_item",
        payload: { type: "function_call", name: "shell", call_id: "c2", arguments: "{}" },
      }),
      JSON.stringify({
        timestamp: at,
        type: "response_item",
        payload: {
          type: "function_call",
          name: "spawn_agent",
          call_id: "c3",
          arguments: '{"message":"hi"}',
        },
      }),
      '{"timestamp":"2026-01-10T10:05:00.000Z","type":"response_item","payload":{"type":"function_call_output","bad',
    ];
    const states: CodexMessagesState[] = [
      { started: false, copying: false },
      { started: true, copying: false, via: "cli", project: "~/site" },
      { started: true, copying: true, via: "cli", project: "~/site" },
    ];
    let skipHits = 0;
    for (const initial of states) {
      for (const line of lines) {
        const view = bytes(Buffer.from(line));
        const skipState = structuredClone(initial);
        const skipped = codexMessages.skip!(view, skipState);
        expect(skipState).toEqual(initial);
        if (skipped) {
          skipHits += 1;
          const parseState = structuredClone(initial);
          expect(
            codexMessages.parse(line, parseState, { place: CODEX_PLACE, lineIndex: 0 }),
            line,
          ).toEqual([]);
          expect(parseState).toEqual(initial);
        }
      }
    }
    expect(skipHits).toBeGreaterThan(0);
  });

  it("readMessages yields identical output with and without skip/quick on a synthetic corpus with malformed and truncated lines", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loadsheet-parity-"));
    scratch.push(root);
    const claudeDir = NodePath.join(root, ".claude", "projects", "-home-user-app");
    const codexDir = NodePath.join(root, ".codex", "sessions", "2026", "01", "10");
    NodeFS.mkdirSync(claudeDir, { recursive: true });
    NodeFS.mkdirSync(codexDir, { recursive: true });

    const sid = "5e550000-0000-4000-8000-000000000099";
    const cbase = {
      parentUuid: null,
      isSidechain: false,
      cwd: "/home/user/app",
      sessionId: sid,
      entrypoint: "cli",
      version: "2.1.0",
    };
    const claudeLines = [
      JSON.stringify({
        ...cbase,
        type: "user",
        message: { role: "user", content: "Fix the bug" },
        uuid: "u1",
        timestamp: "2026-01-10T10:00:00.000Z",
      }),
      '{"type":"user","broken":',
      "42",
      JSON.stringify({
        ...cbase,
        type: "progress",
        data: { output: "x".repeat(5000) },
        timestamp: "2026-01-10T10:00:01.000Z",
      }),
      JSON.stringify({
        ...cbase,
        type: "assistant",
        message: {
          model: "claude-opus-4-6",
          id: "m1",
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Read", input: { path: "a.ts" } }],
        },
        uuid: "a1",
        timestamp: "2026-01-10T10:00:02.000Z",
      }),
      JSON.stringify({
        ...cbase,
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "file ".repeat(4000) }],
        },
        toolUseResult: { stdout: "ok", interrupted: false },
        uuid: "u2",
        timestamp: "2026-01-10T10:00:03.000Z",
      }),
      JSON.stringify({
        ...cbase,
        type: "assistant",
        message: {
          model: "claude-opus-4-6",
          id: "m2",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Fixed." }],
        },
        uuid: "a2",
        timestamp: "2026-01-10T10:00:04.000Z",
      }),
      '{"type":"user","entrypoint":"cli","timestamp":"2026-01-10T10:00:05.000Z","message":{"role":"user","content":"truncated',
    ];
    NodeFS.writeFileSync(NodePath.join(claudeDir, `${sid}.jsonl`), claudeLines.join("\n"));

    const xid = "019b0000-0000-7000-8000-000000000099";
    const codexLines = [
      JSON.stringify({
        timestamp: "2026-01-10T10:00:00.000Z",
        type: "session_meta",
        ordinal: 0,
        payload: {
          id: xid,
          timestamp: "2026-01-10T10:00:00.000Z",
          cwd: "/home/user/app",
          source: "cli",
          cli_version: "0.172.0",
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:01.000Z",
        type: "event_msg",
        ordinal: 1,
        payload: { type: "task_started", turn_id: "t1", started_at: 1768039201 },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:02.000Z",
        type: "response_item",
        ordinal: 2,
        payload: {
          type: "message",
          id: "m1",
          role: "user",
          content: [{ type: "input_text", text: "Check tests" }],
        },
      }),
      '{"type":"response_item","broken',
      JSON.stringify({
        timestamp: "2026-01-10T10:00:03.000Z",
        type: "response_item",
        ordinal: 3,
        payload: {
          type: "function_call_output",
          call_id: "c1",
          output: 'big "user" '.repeat(3000),
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:04.000Z",
        type: "response_item",
        ordinal: 4,
        payload: {
          type: "message",
          id: "m2",
          role: "assistant",
          content: [{ type: "output_text", text: "All green." }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:05.000Z",
        type: "event_msg",
        ordinal: 5,
        payload: { type: "task_complete", turn_id: "t1", error: null },
      }),
      '{"timestamp":"2026-01-10T10:00:06.000Z","type":"response_item","payload":{"type":"message","role":"user","trun',
    ];
    NodeFS.writeFileSync(
      NodePath.join(codexDir, `rollout-2026-01-10T10-00-00-${xid}.jsonl`),
      codexLines.join("\n"),
    );

    const place: Place = {
      home: root,
      env: {
        CLAUDE_CONFIG_DIR: NodePath.join(root, ".claude"),
        CODEX_HOME: NodePath.join(root, ".codex"),
      },
    };
    const fast = await collect(place, [claudeMessages, codexMessages]);
    const slow = await collect(place, [
      withoutFastPath(claudeMessages),
      withoutFastPath(codexMessages),
    ]);
    expect(fast).toEqual(slow);
    expect(fast.length).toBe(2);
  });
});
