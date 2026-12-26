import { Buffer } from "node:buffer";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import type { LineBytes, Place } from "@loadsheet/kit";
import {
  readMessages,
  type MessageFormat,
  type MessageWindow,
  type SessionMessages,
} from "@loadsheet/kit/messages";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { claudeMessages, codexMessages, piMessages } from "../src/messages.ts";
import { parseUtcIsoBytes } from "../src/written-messages.ts";

const FIXTURES = NodePath.join(import.meta.dirname, "fixtures/messages");
const CLAUDE_PLACE: Place = { home: "/home/user", env: { CLAUDE_CONFIG_DIR: FIXTURES } };
const CODEX_PLACE: Place = {
  home: "/home/user",
  env: { CODEX_HOME: NodePath.join(FIXTURES, "codex") },
};
const PI_PLACE: Place = {
  home: "/home/user",
  env: { PI_CODING_AGENT_DIR: NodePath.join(FIXTURES, "pi") },
};

const bytesOf = (line: string): LineBytes => {
  const buffer = Buffer.from(line);
  return {
    length: buffer.length,
    bytes: buffer,
    includes: (ascii) => buffer.includes(ascii, 0, "latin1"),
    slice: (start, end) => buffer.toString("latin1", start, end ?? buffer.length),
  };
};

const withoutSkip = <State>(format: MessageFormat<State>): MessageFormat<State> => ({
  ...format,
  skip: undefined,
});

const drain = async (
  place: Place,
  formats: readonly MessageFormat[],
  since: number,
  until: number,
  maxLineBytes?: number,
) => {
  const walk = readMessages({
    place,
    formats,
    since,
    until,
    ...(maxLineBytes === undefined ? {} : { maxLineBytes }),
  });
  const sessions: SessionMessages[] = [];
  for (;;) {
    const step = await walk.next();
    if (step.done) return { sessions, summary: step.value };
    sessions.push(step.value);
  }
};

const expectParity = async (
  place: Place,
  formats: readonly MessageFormat[],
  since: number,
  until: number,
  maxLineBytes?: number,
) => {
  const withSkip = await drain(place, formats, since, until, maxLineBytes);
  const noSkip = await drain(place, formats.map(withoutSkip), since, until, maxLineBytes);
  expect(withSkip).toEqual(noSkip);
  return withSkip;
};

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

const mulberry32 = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

describe("parseUtcIsoBytes", () => {
  it("matches Date.parse for valid UTC ISO-8601 timestamps across edge dates", () => {
    const samples = [
      "1970-01-01T00:00:00Z",
      "1970-01-01T00:00:00.000Z",
      "2000-02-29T23:59:59.999Z",
      "2024-02-29T12:34:56.7Z",
      "2024-02-29T12:34:56.78Z",
      "2026-01-10T10:00:00.123456Z",
      "2026-12-31T23:59:59.001000999Z",
      "2099-06-15T00:00:00Z",
      "2100-02-28T23:59:59Z",
      "2400-02-29T00:00:00Z",
    ];
    for (const sample of samples) {
      const buf = Buffer.from(sample);
      expect(parseUtcIsoBytes(buf, 0, buf.length), sample).toBe(Date.parse(sample));
    }
  });

  it("returns undefined for non-UTC offsets, invalid dates, and non-standard formats", () => {
    const rejected = [
      "2026-01-10T10:00:00+02:00",
      "2026-01-10T10:00:00.000-05:00",
      "2026-01-10T10:00:00+00:00",
      "2026-01-10 10:00:00Z",
      "2026-01-10T10:00:00z",
      "2026-02-29T10:00:00Z",
      "2100-02-29T10:00:00Z",
      "2026-02-30T10:00:00Z",
      "2026-13-01T10:00:00Z",
      "2026-01-10T24:00:00Z",
      "2026-01-10T10:60:00Z",
      "2026-01-10T10:00:60Z",
      "2026-01-10T10:00:00.Z",
      "1969-12-31T23:59:59Z",
      "",
      "not-a-date",
    ];
    for (const sample of rejected) {
      const buf = Buffer.from(sample);
      expect(parseUtcIsoBytes(buf, 0, buf.length), sample).toBeUndefined();
    }
  });
});

describe("message format skip invariants", () => {
  const SINCE = Date.parse("2026-01-10T10:05:00.000Z");
  const UNTIL = Date.parse("2026-01-10T10:15:00.000Z");
  const WIN: MessageWindow = { since: SINCE, until: UNTIL, source: { child: false } };
  const BEFORE = "2026-01-10T09:00:00.000Z";
  const INSIDE = "2026-01-10T10:10:00.000Z";
  const AFTER = "2026-01-10T11:00:00.000Z";

  it("claudeMessages.skip drops noise and out-of-window lines while preserving stateful lines", () => {
    const fresh = claudeMessages.initial();
    const settled = { via: "cli", folder: "~/site" };
    const withCall = { via: "cli", folder: "~/site", calls: new Set(["abc"]) };
    const base = {
      parentUuid: null,
      isSidechain: false,
      entrypoint: "cli",
      cwd: "/home/user/site",
    };
    const big = "x".repeat(70_000);

    // Hot-path lines skipped even inside window:
    expect(
      claudeMessages.skip!(
        bytesOf(JSON.stringify({ ...base, type: "progress", timestamp: INSIDE })),
        fresh,
        WIN,
      ),
    ).toBe(true);
    expect(
      claudeMessages.skip!(
        bytesOf(JSON.stringify({ ...base, type: "file-history-snapshot", timestamp: INSIDE })),
        settled,
        WIN,
      ),
    ).toBe(true);
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({ ...base, type: "system", subtype: "turn_duration", timestamp: INSIDE }),
        ),
        settled,
        WIN,
      ),
    ).toBe(true);
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({
            ...base,
            attachment: { type: "prompt_snapshot", content: big },
            type: "attachment",
            timestamp: INSIDE,
          }),
        ),
        settled,
        WIN,
      ),
    ).toBe(true);
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: INSIDE }),
        ),
        settled,
        WIN,
      ),
    ).toBe(true);
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "queue-operation",
            operation: "remove",
            reason: "absorbed_mid_turn",
            content: "hi",
            timestamp: INSIDE,
          }),
        ),
        settled,
        WIN,
      ),
    ).toBe(true);
    // Out-of-window >64 KB user tool_result with toolUseResult AFTER timestamp:
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({
            ...base,
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "t", content: big }],
            },
            timestamp: BEFORE,
            toolUseResult: { stdout: big },
          }),
        ),
        settled,
        WIN,
      ),
    ).toBe(true);
    // Out-of-window assistant without Agent/Task:
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({
            ...base,
            message: { role: "assistant", content: [{ type: "text", text: big }] },
            type: "assistant",
            timestamp: AFTER,
          }),
        ),
        settled,
        WIN,
      ),
    ).toBe(true);

    // Must NOT skip: first dated line before via is set
    expect(
      claudeMessages.skip!(
        bytesOf(JSON.stringify({ ...base, type: "system", timestamp: BEFORE })),
        fresh,
        WIN,
      ),
    ).toBe(false);
    // Must NOT skip: out-of-window Agent tool_use (populates state.calls)
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({
            ...base,
            message: {
              role: "assistant",
              content: [{ type: "tool_use", id: "t1", name: "Agent", input: { prompt: "hi" } }],
            },
            type: "assistant",
            timestamp: BEFORE,
          }),
        ),
        settled,
        WIN,
      ),
    ).toBe(false);
    // Must NOT skip: out-of-window user tool_result with agentId while state.calls is open
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({
            ...base,
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
            },
            timestamp: BEFORE,
            toolUseResult: { agentId: "a1", status: "completed" },
          }),
        ),
        withCall,
        WIN,
      ),
    ).toBe(false);
    // Must NOT skip: out-of-window plain slash command wrapper (sets state.command for next line)
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({
            ...base,
            type: "user",
            message: { role: "user", content: "<command-name>/deploy</command-name>" },
            timestamp: BEFORE,
          }),
        ),
        settled,
        WIN,
      ),
    ).toBe(false);
    // Must NOT skip: non-UTC timestamp
    expect(
      claudeMessages.skip!(
        bytesOf(
          JSON.stringify({
            ...base,
            type: "user",
            message: { role: "user", content: "hi" },
            timestamp: "2026-01-10T12:10:00.000+02:00",
          }),
        ),
        settled,
        WIN,
      ),
    ).toBe(false);
  });

  it("codexMessages.skip drops compacted/output/reasoning/developer and keeps stateful lines", () => {
    const fresh = codexMessages.initial();
    const started = { started: true, copying: false, task: true as const };
    const withDone = { started: true, copying: false, done: new Set(["p1"]) };
    const big = "y".repeat(70_000);

    // Hot-path skips:
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: INSIDE,
            type: "compacted",
            ordinal: 1,
            payload: { replacement_history: [big] },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: INSIDE,
            type: "response_item",
            ordinal: 2,
            payload: { type: "function_call_output", output: `"user" ${big}` },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: INSIDE,
            type: "response_item",
            ordinal: 3,
            payload: { type: "reasoning", encrypted_content: `"assistant" ${big}` },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: INSIDE,
            type: "response_item",
            ordinal: 4,
            payload: {
              type: "message",
              role: "developer",
              content: [{ type: "input_text", text: "user" }],
            },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: INSIDE,
            type: "response_item",
            ordinal: 5,
            payload: { type: "function_call", name: "shell", arguments: "{}" },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: BEFORE,
            type: "response_item",
            ordinal: 6,
            payload: {
              type: "message",
              id: "m1",
              role: "user",
              content: [{ type: "input_text", text: "old" }],
            },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);

    // Must NOT skip: first session_meta, task_started, task_complete (when task open), SubAgentActivity,
    // legacy out-of-window message with no ordinal/id/call_id (increments state.bare), out-of-window
    // agent_message while state.done is non-empty, non-UTC timestamp.
    expect(
      codexMessages.skip!(
        bytesOf(JSON.stringify({ timestamp: BEFORE, type: "session_meta", payload: { id: "s1" } })),
        fresh,
        WIN,
      ),
    ).toBe(false);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: BEFORE,
            type: "event_msg",
            ordinal: 1,
            payload: { type: "task_started", started_at: 1 },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: BEFORE,
            type: "event_msg",
            ordinal: 2,
            payload: { type: "task_complete", error: null },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: BEFORE,
            type: "event_msg",
            ordinal: 3,
            payload: {
              type: "item_completed",
              item: { type: "SubAgentActivity", kind: "started" },
            },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: BEFORE,
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "legacy" }],
            },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: BEFORE,
            type: "response_item",
            ordinal: 7,
            payload: {
              type: "agent_message",
              id: "a1",
              author: "/a",
              content: [{ type: "input_text", text: "done" }],
            },
          }),
        ),
        withDone,
        WIN,
      ),
    ).toBe(false);
    expect(
      codexMessages.skip!(
        bytesOf(
          JSON.stringify({
            timestamp: "2026-01-10T12:10:00+02:00",
            type: "response_item",
            ordinal: 8,
            payload: {
              type: "message",
              id: "m2",
              role: "user",
              content: [{ type: "input_text", text: "tz" }],
            },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
  });

  it("piMessages.skip drops toolResult/system/model_change/out-of-window and keeps session/in-window", () => {
    const fresh = piMessages.initial();
    const started = { started: true, project: "~/site", thread: "t1", since: SINCE };
    const big = "z".repeat(70_000);

    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            id: "1",
            timestamp: INSIDE,
            message: { role: "toolResult", content: big },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);
    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            id: "2",
            timestamp: INSIDE,
            message: { role: "system", content: big },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);
    expect(
      piMessages.skip!(
        bytesOf(JSON.stringify({ type: "model_change", id: "3", timestamp: INSIDE, modelId: "m" })),
        started,
        WIN,
      ),
    ).toBe(true);
    expect(
      piMessages.skip!(
        bytesOf(JSON.stringify({ type: "session", id: "s", timestamp: INSIDE })),
        started,
        WIN,
      ),
    ).toBe(true);
    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            id: "4",
            timestamp: BEFORE,
            message: { role: "user", content: "old" },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);

    // Must NOT skip first session header, in-window user/assistant/bashExecution, or non-UTC timestamp
    expect(
      piMessages.skip!(
        bytesOf(JSON.stringify({ type: "session", id: "s", timestamp: BEFORE })),
        fresh,
        WIN,
      ),
    ).toBe(false);
    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            id: "5",
            timestamp: INSIDE,
            message: { role: "user", content: "hi" },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            id: "6",
            timestamp: "2026-01-10T12:10:00+02:00",
            message: { role: "user", content: "tz" },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);

    // In-window tool-only assistant with non-empty id and array content skips.
    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            id: "a1",
            timestamp: INSIDE,
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: big },
                { type: "toolCall", name: "write", arguments: { path: "a.ts", content: big } },
              ],
            },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(true);
    // Must NOT skip when assistant has text block, spaced text block, escaped text type, string content, or missing/empty id (tail.retry).
    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            id: "a2",
            timestamp: INSIDE,
            message: {
              role: "assistant",
              content: [{ type: "text", text: "done" }],
            },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      piMessages.skip!(
        bytesOf(
          `{"type":"message","id":"a3","timestamp":"${INSIDE}","message":{"role":"assistant","content":[{"type": "text", "text": "done"}]}}`,
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      piMessages.skip!(
        bytesOf(
          `{"type":"message","id":"a4","timestamp":"${INSIDE}","message":{"role":"assistant","content":[{"type":"t\\u0065xt","text":"done"}]}}`,
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            id: "a5",
            timestamp: INSIDE,
            message: { role: "assistant", content: "plain string reply" },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            timestamp: INSIDE,
            message: {
              role: "assistant",
              content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }],
            },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
    expect(
      piMessages.skip!(
        bytesOf(
          JSON.stringify({
            type: "message",
            id: "",
            timestamp: INSIDE,
            message: {
              role: "assistant",
              content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }],
            },
          }),
        ),
        started,
        WIN,
      ),
    ).toBe(false);
  });

  it("piMessages.skip preserves tail.retry when an in-window tool-only assistant lacks an id", async () => {
    const dir = tempDir("loadsheet-pi-skip-");
    const sessionsDir = NodePath.join(dir, "sessions", "--home-user-app--");
    NodeFS.mkdirSync(sessionsDir, { recursive: true });
    const file = NodePath.join(sessionsDir, "2026-01-10T10-00-00-000Z_s1.jsonl");
    const pad = "x".repeat(4000);
    const lines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "s1",
        timestamp: "2026-01-10T10:00:00.000Z",
        cwd: "/home/user/app",
      }),
      JSON.stringify({
        type: "message",
        id: "u1",
        timestamp: "2026-01-10T10:01:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "hi" }] },
      }),
      // Large enough to trigger seek, then an in-window tool-only assistant WITHOUT id.
      ...Array.from({ length: 10 }, (_, i) =>
        JSON.stringify({
          type: "message",
          id: `t${i}`,
          timestamp: `2026-01-10T10:02:0${i}.000Z`,
          message: { role: "assistant", content: [{ type: "thinking", thinking: pad }] },
        }),
      ),
      JSON.stringify({
        type: "message",
        timestamp: INSIDE,
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }],
        },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-01-10T10:11:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "legacy prompt" }] },
      }),
    ];
    NodeFS.writeFileSync(file, `${lines.join("\n")}\n`);
    const place: Place = { home: "/home/user", env: { PI_CODING_AGENT_DIR: dir } };
    await expectParity(place, [piMessages], SINCE, UNTIL);
  });
});

describe("readMessages parity with skip enabled vs disabled", () => {
  it("matches across all message fixtures and multiple window slices", async () => {
    const claudeWindows = [
      ["2026-01-10T00:00:00.000Z", "2026-01-11T00:00:00.000Z"],
      ["2026-01-10T10:05:00.000Z", "2026-01-10T10:15:00.000Z"],
      ["2026-01-10T11:00:05.000Z", "2026-01-10T11:07:00.000Z"],
      ["2026-01-10T10:12:00.000Z", "2026-01-10T10:14:46.000Z"],
    ] as const;
    for (const [s, u] of claudeWindows) {
      const res = await expectParity(CLAUDE_PLACE, [claudeMessages], Date.parse(s), Date.parse(u));
      expect(res.sessions.length).toBeGreaterThan(0);
    }

    const codexWindows = [
      ["2026-01-10T00:00:00.000Z", "2026-01-11T00:00:00.000Z"],
      ["2026-01-10T10:00:10.000Z", "2026-01-10T10:30:00.000Z"],
      ["2026-01-10T10:40:00.000Z", "2026-01-10T12:00:00.000Z"],
    ] as const;
    for (const [s, u] of codexWindows) {
      const res = await expectParity(CODEX_PLACE, [codexMessages], Date.parse(s), Date.parse(u));
      expect(res.sessions.length).toBeGreaterThan(0);
    }

    const piWindows = [
      ["2026-02-10T00:00:00.000Z", "2026-02-11T00:00:00.000Z"],
      ["2026-02-10T10:12:00.000Z", "2026-02-10T10:25:00.000Z"],
      ["2026-02-10T12:00:00.000Z", "2026-02-10T14:00:00.000Z"],
    ] as const;
    for (const [s, u] of piWindows) {
      const res = await expectParity(PI_PLACE, [piMessages], Date.parse(s), Date.parse(u));
      expect(res.sessions.length).toBeGreaterThan(0);
    }
  });

  it("matches on edge cases: non-UTC, malformed JSON, >64KB & >maxLineBytes, out-of-order queued_command, command boundary, .zst, truncated tails", async () => {
    const home = tempDir("loadsheet-skip-edges-");
    const t0 = Date.now() - 30 * 60_000;
    const iso = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();
    const tzOffset = (offsetMs: number) => {
      // Same instant as t0 + offsetMs, written with +02:00 offset
      const shifted = new Date(t0 + offsetMs + 2 * 3_600_000).toISOString().replace("Z", "+02:00");
      return shifted;
    };
    const big = "A".repeat(70_000);

    // Claude Code edge file (plain + .zst copy)
    const claudeDir = NodePath.join(home, ".claude/projects/-home-user-app");
    NodeFS.mkdirSync(NodePath.join(claudeDir, "s-edge/subagents"), { recursive: true });
    const claudeLines = [
      // Plain wrapper slash command 1ms BEFORE window start (offset 9_999)
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: "user",
        message: { role: "user", content: "<command-name>/deploy</command-name>" },
        timestamp: iso(9_999),
        entrypoint: "cli",
        cwd: "/home/user/app",
        sessionId: "s-edge",
        uuid: "u0",
      }),
      // Meta duplicate of /deploy AT window start (offset 10_000) — must stay harness:meta!
      JSON.stringify({
        parentUuid: "u0",
        isSidechain: false,
        type: "user",
        isMeta: true,
        message: { role: "user", content: "<command-name>/deploy</command-name>" },
        timestamp: iso(10_000),
        entrypoint: "cli",
        cwd: "/home/user/app",
        sessionId: "s-edge",
        uuid: "u1",
      }),
      // Out-of-window >64 KB tool_result
      JSON.stringify({
        parentUuid: "u1",
        isSidechain: false,
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu0", content: big }],
        },
        timestamp: iso(1_000),
        toolUseResult: { stdout: big },
        entrypoint: "cli",
        cwd: "/home/user/app",
        sessionId: "s-edge",
        uuid: "u2",
      }),
      // Non-UTC timestamp inside window
      JSON.stringify({
        parentUuid: "u2",
        isSidechain: false,
        type: "user",
        message: { role: "user", content: "non-utc prompt" },
        timestamp: tzOffset(12_000),
        entrypoint: "cli",
        cwd: "/home/user/app",
        sessionId: "s-edge",
        uuid: "u3",
      }),
      // Agent call BEFORE window, answered INSIDE window
      JSON.stringify({
        parentUuid: "u3",
        isSidechain: false,
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [
            { type: "tool_use", id: "tu-agent", name: "Agent", input: { prompt: "sub work" } },
          ],
        },
        type: "assistant",
        timestamp: iso(5_000),
        entrypoint: "cli",
        cwd: "/home/user/app",
        sessionId: "s-edge",
        uuid: "u4",
      }),
      JSON.stringify({
        parentUuid: "u4",
        isSidechain: false,
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-agent", content: "sub answer" }],
        },
        timestamp: iso(15_000),
        toolUseResult: { status: "completed", agentId: "ag-1" },
        entrypoint: "cli",
        cwd: "/home/user/app",
        sessionId: "s-edge",
        uuid: "u5",
      }),
      // Later line AFTER window, followed by out-of-order queued_command INSIDE window
      JSON.stringify({
        parentUuid: "u5",
        isSidechain: false,
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "after" }],
        },
        type: "assistant",
        timestamp: iso(50_000),
        entrypoint: "cli",
        cwd: "/home/user/app",
        sessionId: "s-edge",
        uuid: "u6",
      }),
      JSON.stringify({
        parentUuid: "u6",
        isSidechain: false,
        attachment: { type: "queued_command", prompt: "out of order queued", source_uuid: "q-ooo" },
        type: "attachment",
        timestamp: iso(14_000),
        entrypoint: "cli",
        cwd: "/home/user/app",
        sessionId: "s-edge",
        uuid: "u7",
      }),
      // Malformed JSON middle line
      '{"type":"user","timestamp":"broken',
      // Truncated tail without newline
      `{"parentUuid":"u7","type":"user","timestamp":"${iso(16_000)}","message":{"content":"cut`,
    ];
    const claudeContent = claudeLines.join("\n");
    await NodeFSP.writeFile(NodePath.join(claudeDir, "s-edge.jsonl"), claudeContent);
    await NodeFSP.writeFile(
      NodePath.join(claudeDir, "s-edge-zst.jsonl.zst"),
      NodeZlib.zstdCompressSync(Buffer.from(claudeContent)),
    );

    // Codex edge file (.jsonl + .jsonl.zst) with huge compacted, non-UTC, fork copy, legacy bare line, truncated tail
    const codexDir = NodePath.join(home, ".codex/sessions/2026/12/26");
    NodeFS.mkdirSync(codexDir, { recursive: true });
    const cid = "019b7777-0000-7000-8000-000000000001";
    const codexLines = [
      JSON.stringify({
        timestamp: iso(1_000),
        type: "session_meta",
        payload: {
          id: cid,
          timestamp: iso(1_000),
          cwd: "/home/user/app",
          source: "cli",
          cli_version: "0.172.0",
        },
      }),
      JSON.stringify({
        timestamp: iso(2_000),
        type: "event_msg",
        payload: { type: "task_started", started_at: Math.floor((t0 + 2_000) / 1000) },
      }),
      // Huge >64 KB compacted
      JSON.stringify({
        timestamp: iso(11_000),
        type: "compacted",
        ordinal: 2,
        payload: { message: "sum", replacement_history: [{ text: big }] },
      }),
      // Legacy bare user message BEFORE window (must increment state.bare!)
      JSON.stringify({
        timestamp: iso(3_000),
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "bare before" }],
        },
      }),
      // Legacy bare user message INSIDE window (its ID depends on state.bare === 2!)
      JSON.stringify({
        timestamp: iso(12_000),
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "bare inside" }],
        },
      }),
      // Non-UTC assistant reply inside window
      JSON.stringify({
        timestamp: tzOffset(13_000),
        type: "response_item",
        ordinal: 5,
        payload: {
          type: "message",
          id: "m-tz",
          role: "assistant",
          content: [{ type: "output_text", text: "codex tz reply" }],
        },
      }),
      // Truncated tail
      `{"timestamp":"${iso(14_000)}","type":"response_item","payload":{"type":"message","role":"user","content":"cut`,
    ];
    const codexContent = codexLines.join("\n");
    await NodeFSP.writeFile(
      NodePath.join(codexDir, `rollout-2026-12-26T00-00-00-${cid}.jsonl`),
      codexContent,
    );
    await NodeFSP.writeFile(
      NodePath.join(
        codexDir,
        `rollout-2026-12-26T00-00-00-019b7777-0000-7000-8000-000000000002.jsonl.zst`,
      ),
      NodeZlib.zstdCompressSync(Buffer.from(codexContent)),
    );

    // Pi edge file with huge toolResult, numeric ms timestamp, non-UTC timestamp, fork copy, truncated tail
    const piDir = NodePath.join(home, ".pi/agent/sessions/--home-user-app--");
    NodeFS.mkdirSync(piDir, { recursive: true });
    const pid = "77777777-0000-4000-8000-000000000001";
    const piLines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: pid,
        timestamp: iso(8_000),
        cwd: "/home/user/app",
      }),
      // Fork copy (before header timestamp 8_000, inside or outside window)
      JSON.stringify({
        type: "message",
        id: "p0",
        timestamp: iso(5_000),
        message: { role: "user", content: "copied" },
      }),
      // Huge >64 KB toolResult inside window
      JSON.stringify({
        type: "message",
        id: "p1",
        timestamp: iso(11_000),
        message: { role: "toolResult", content: big },
      }),
      // Numeric epoch ms timestamp inside window
      JSON.stringify({
        type: "message",
        id: "p2",
        timestamp: t0 + 12_000,
        message: { role: "user", content: "numeric ts" },
      }),
      // Non-UTC timestamp inside window
      JSON.stringify({
        type: "message",
        id: "p3",
        timestamp: tzOffset(13_000),
        message: { role: "assistant", content: [{ type: "text", text: "pi tz reply" }] },
      }),
      // Truncated tail
      `{"type":"message","id":"p4","timestamp":"${iso(14_000)}","message":{"role":"user","content":"cut`,
    ];
    await NodeFSP.writeFile(
      NodePath.join(piDir, `2026-12-26T00-00-00-000Z_${pid}.jsonl`),
      piLines.join("\n"),
    );

    const place: Place = { home, env: {} };
    const formats = [claudeMessages, codexMessages, piMessages];
    // Window [t0 + 10_000, t0 + 20_000)
    const full = await expectParity(place, formats, t0 + 10_000, t0 + 20_000);
    expect(full.sessions.length).toBeGreaterThanOrEqual(5);
    // Also verify parity when maxLineBytes skips the >64 KB lines (maxLineBytes = 32 KB)
    const capped = await expectParity(place, formats, t0 + 10_000, t0 + 20_000, 32 * 1024);
    expect(capped.summary.skippedLines).toBeGreaterThan(0);
  });

  it("matches across randomized synthetic sessions and multiple windows", async () => {
    const home = tempDir("loadsheet-skip-rand-");
    const rand = mulberry32(424242);
    const t0 = Date.now() - 2 * 3_600_000;
    const iso = (ms: number) => new Date(ms).toISOString();

    const claudeDir = NodePath.join(home, ".claude/projects/-home-user-rand");
    const codexDir = NodePath.join(home, ".codex/sessions/2026/12/26");
    const piDir = NodePath.join(home, ".pi/agent/sessions/--home-user-rand--");
    NodeFS.mkdirSync(claudeDir, { recursive: true });
    NodeFS.mkdirSync(codexDir, { recursive: true });
    NodeFS.mkdirSync(piDir, { recursive: true });

    // Generate 4 Claude, 4 Codex, 4 Pi randomized sessions
    for (let s = 0; s < 4; s += 1) {
      const sid = `rand-c-${s}`;
      const cLines: string[] = [];
      let callSeq = 0;
      for (let i = 0; i < 80; i += 1) {
        const ts = t0 + i * 60_000 + Math.floor((rand() - 0.5) * 10_000);
        const r = rand();
        const stamp =
          r > 0.95 ? new Date(ts + 3_600_000).toISOString().replace("Z", "+01:00") : iso(ts);
        if (r < 0.15) {
          cLines.push(
            JSON.stringify({
              type: "progress",
              timestamp: stamp,
              entrypoint: "cli",
              sessionId: sid,
            }),
          );
        } else if (r < 0.25) {
          cLines.push(
            JSON.stringify({
              type: "system",
              subtype: "turn_duration",
              timestamp: stamp,
              entrypoint: "cli",
              cwd: "/home/user/rand",
              sessionId: sid,
            }),
          );
        } else if (r < 0.35) {
          cLines.push(
            JSON.stringify({
              type: "queue-operation",
              operation: r < 0.3 ? "enqueue" : "remove",
              reason: r < 0.32 ? "absorbed_mid_turn" : "dropped",
              content: `q ${i}`,
              commandUuid: `q-${s}-${i}`,
              timestamp: stamp,
              sessionId: sid,
            }),
          );
        } else if (r < 0.45) {
          const attType = r < 0.4 ? "prompt_snapshot" : "queued_command";
          cLines.push(
            JSON.stringify({
              attachment: { type: attType, prompt: `att ${i}`, source_uuid: `q-${s}-${i - 1}` },
              type: "attachment",
              timestamp: stamp,
              entrypoint: "cli",
              cwd: "/home/user/rand",
              sessionId: sid,
              uuid: `u-${i}`,
            }),
          );
        } else if (r < 0.65) {
          const isAgent = r > 0.6;
          const cid = `call-${++callSeq}`;
          cLines.push(
            JSON.stringify({
              message: {
                role: "assistant",
                model: "claude-opus-5-5",
                stop_reason: isAgent ? "tool_use" : "end_turn",
                content: isAgent
                  ? [{ type: "tool_use", id: cid, name: "Agent", input: { prompt: `brief ${i}` } }]
                  : [{ type: "text", text: `reply ${i}` }],
              },
              type: "assistant",
              timestamp: stamp,
              entrypoint: "cli",
              cwd: "/home/user/rand",
              sessionId: sid,
              uuid: `u-${i}`,
            }),
          );
        } else if (r < 0.85) {
          const isCmd = r > 0.8;
          cLines.push(
            JSON.stringify({
              type: "user",
              isMeta: isCmd && i % 2 === 1,
              message: {
                role: "user",
                content: isCmd
                  ? "<command-name>/test</command-name>"
                  : callSeq > 0 && r < 0.72
                    ? [{ type: "tool_result", tool_use_id: `call-${callSeq}`, content: `res ${i}` }]
                    : `prompt ${i}`,
              },
              timestamp: stamp,
              ...(callSeq > 0 && r < 0.72
                ? { toolUseResult: { status: "completed", agentId: `ag-${callSeq}` } }
                : {}),
              entrypoint: "cli",
              cwd: "/home/user/rand",
              sessionId: sid,
              uuid: `u-${i}`,
            }),
          );
        } else {
          cLines.push('{"broken":');
        }
      }
      await NodeFSP.writeFile(NodePath.join(claudeDir, `${sid}.jsonl`), `${cLines.join("\n")}\n`);

      const xid = `019b5555-0000-7000-8000-00000000000${s}`;
      const xLines: string[] = [
        JSON.stringify({
          timestamp: iso(t0),
          type: "session_meta",
          ordinal: 0,
          payload: {
            id: xid,
            timestamp: iso(t0 + (s === 1 ? 600_000 : 0)),
            ...(s === 1 ? { forked_from_id: "parent-id" } : {}),
            cwd: "/home/user/rand",
            source: "cli",
            cli_version: "0.172.0",
          },
        }),
      ];
      for (let i = 1; i < 80; i += 1) {
        const ts = t0 + i * 60_000;
        const r = rand();
        const useOrd = s !== 2; // Session 2 tests legacy rollouts with no ordinal/id!
        const ord = useOrd ? { ordinal: i } : {};
        if (r < 0.12) {
          xLines.push(
            JSON.stringify({
              timestamp: iso(ts),
              type: "event_msg",
              ...ord,
              payload: { type: "task_started", started_at: Math.floor(ts / 1000) },
            }),
          );
        } else if (r < 0.22) {
          xLines.push(
            JSON.stringify({
              timestamp: iso(ts),
              type: "event_msg",
              ...ord,
              payload: { type: "task_complete", error: null },
            }),
          );
        } else if (r < 0.35) {
          xLines.push(
            JSON.stringify({
              timestamp: iso(ts),
              type: "response_item",
              ...ord,
              payload: { type: "function_call_output", output: `"user" out ${i}` },
            }),
          );
        } else if (r < 0.45) {
          xLines.push(
            JSON.stringify({
              timestamp: iso(ts),
              type: "compacted",
              ...ord,
              payload: { message: "c", replacement_history: [] },
            }),
          );
        } else if (r < 0.55) {
          xLines.push(
            JSON.stringify({
              timestamp: iso(ts),
              type: "event_msg",
              ...ord,
              payload: {
                type: "item_completed",
                item: {
                  type: "SubAgentActivity",
                  id: `c${i}`,
                  kind: r < 0.5 ? "started" : "completed",
                  agent_path: "/root/sub",
                  agent_thread_id: "child-1",
                },
              },
            }),
          );
        } else if (r < 0.65) {
          xLines.push(
            JSON.stringify({
              timestamp: iso(ts),
              type: "response_item",
              ...ord,
              payload: {
                type: "agent_message",
                ...(useOrd ? { id: `am-${i}` } : {}),
                author: "/root/sub",
                content: [{ type: "input_text", text: `sub msg ${i}` }],
              },
            }),
          );
        } else if (r < 0.8) {
          xLines.push(
            JSON.stringify({
              timestamp: iso(ts),
              type: "response_item",
              ...ord,
              payload: {
                type: "message",
                ...(useOrd ? { id: `u-${i}` } : {}),
                role: r < 0.72 ? "user" : "developer",
                content: [{ type: "input_text", text: `codex ${i}` }],
              },
            }),
          );
        } else {
          xLines.push(
            JSON.stringify({
              timestamp: iso(ts),
              type: "response_item",
              ...ord,
              payload: {
                type: "message",
                ...(useOrd ? { id: `a-${i}` } : {}),
                role: "assistant",
                content: [{ type: "output_text", text: `codex reply ${i}` }],
              },
            }),
          );
        }
      }
      await NodeFSP.writeFile(
        NodePath.join(codexDir, `rollout-2026-12-26T00-00-00-${xid}.jsonl`),
        `${xLines.join("\n")}\n`,
      );

      const pid = `55555555-0000-4000-8000-00000000000${s}`;
      const pLines: string[] = [
        JSON.stringify({
          type: "session",
          version: 3,
          id: pid,
          timestamp: iso(t0 + (s === 1 ? 900_000 : 0)),
          cwd: "/home/user/rand",
        }),
      ];
      for (let i = 1; i < 80; i += 1) {
        const ts = t0 + i * 60_000;
        const r = rand();
        const stamp = r > 0.9 ? ts : iso(ts);
        if (r < 0.35) {
          pLines.push(
            JSON.stringify({
              type: "message",
              id: `p-${i}`,
              timestamp: stamp,
              message: { role: "toolResult", content: `out ${i}` },
            }),
          );
        } else if (r < 0.5) {
          pLines.push(
            JSON.stringify({ type: "model_change", id: `p-${i}`, timestamp: stamp, modelId: "m" }),
          );
        } else if (r < 0.6) {
          pLines.push(
            JSON.stringify({ type: "compaction", id: `p-${i}`, timestamp: stamp, summary: "s" }),
          );
        } else if (r < 0.8) {
          pLines.push(
            JSON.stringify({
              type: "message",
              id: `p-${i}`,
              timestamp: stamp,
              message: { role: "user", content: `pi prompt ${i}` },
            }),
          );
        } else {
          pLines.push(
            JSON.stringify({
              type: "message",
              id: `p-${i}`,
              timestamp: stamp,
              message: { role: "assistant", content: [{ type: "text", text: `pi reply ${i}` }] },
            }),
          );
        }
      }
      await NodeFSP.writeFile(
        NodePath.join(piDir, `2026-12-26T00-00-00-000Z_${pid}.jsonl`),
        `${pLines.join("\n")}\n`,
      );
    }

    const place: Place = { home, env: {} };
    const formats = [claudeMessages, codexMessages, piMessages];
    for (const [startMin, endMin] of [
      [0, 120],
      [15, 45],
      [30, 60],
      [50, 75],
      [70, 90],
    ] as const) {
      await expectParity(place, formats, t0 + startMin * 60_000, t0 + endMin * 60_000);
    }
  });
});
