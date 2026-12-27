import { deepStrictEqual } from "node:assert";
import { Buffer } from "node:buffer";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { zstdCompressSync } from "node:zlib";
import { readMessages, type MessageFormat, type SessionMessages } from "@loadsheet/kit/messages";
import { afterAll, expect, it } from "vite-plus/test";
import { claudeMessages, codexMessages, piMessages } from "../src/messages.ts";

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "messages-seek-"));
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));
const start = Date.UTC(2026, 0, 1);
const time = (i: number) => start + i * 10 * 60_000;
const iso = (i: number) => new Date(time(i)).toISOString();
const since = time(150);
const until = time(180);
const limit = 256 * 1024;

const compare = async (
  reader: MessageFormat,
  text: string,
  compressed = false,
  maxLineBytes = limit,
) => {
  const path = NodePath.join(root, compressed ? "test.jsonl.zst" : "test.jsonl");
  NodeFS.writeFileSync(path, compressed ? zstdCompressSync(Buffer.from(text)) : text);
  let attempts = 0;
  let tail = false;
  const format: MessageFormat = {
    ...reader,
    roots: () => [root],
    initial() {
      attempts++;
      return reader.initial();
    },
    quick(line, state, context) {
      if (context.tail) tail = true;
      return reader.quick?.(line, state, context);
    },
    parse(line, state, context) {
      if (context.tail) tail = true;
      return reader.parse(line, state, context);
    },
  };
  const walk = async (minSeekBytes: number) => {
    const iterator = readMessages({
      formats: [minSeekBytes === Infinity ? { ...format, quick: () => undefined } : format],
      place: { home: root, env: {} },
      since,
      until,
      minSeekBytes,
      maxLineBytes,
    });
    const sessions: SessionMessages[] = [];
    for (;;) {
      const result = await iterator.next();
      if (result.done) return { sessions, summary: result.value };
      sessions.push(result.value);
    }
  };
  const expected = await walk(Infinity);
  attempts = 0;
  tail = false;
  const actual = await walk(0);
  NodeFS.unlinkSync(path);
  deepStrictEqual(actual, expected);
  expect(actual.summary.files).toBe(1);
  return { ...actual, sought: tail && attempts === 1, retried: attempts > 1 };
};

const readers = [claudeMessages, codexMessages, piMessages];
it("reads successive escaped timestamps beyond the seek header after a malformed line", () => {
  for (const reader of readers) {
    const seek = reader.seek!;
    expect(seek.timestamp(Buffer.from("{"))).toBeUndefined();
    for (const i of [1, 2]) {
      const row = JSON.stringify({ padding: "é".repeat(4096), timestamp: iso(i) });
      expect(seek.timestamp(Buffer.from(row.replace("T", "\\u0054")))?.at).toBe(time(i));
    }
  }
});

const header = (reader: MessageFormat, fork = false, legacy = false) => {
  const base = { id: "session", cwd: "/project", timestamp: iso(0) };
  if (reader === piMessages)
    return {
      type: "session",
      ...base,
      ...(fork ? { parentSession: "parent", timestamp: iso(80) } : {}),
    };
  if (reader === codexMessages)
    return {
      type: "session_meta",
      timestamp: iso(0),
      payload: {
        ...base,
        source: "cli",
        cli_version: "0.172.0",
        ...(fork ? { forked_from_id: "parent", ...(legacy ? {} : { history_base: {} }) } : {}),
      },
    };
  return { type: "system", entrypoint: "cli", ...base };
};
const prompt = (
  reader: MessageFormat,
  i: number,
  timestamp: string | number,
  length: number,
  bare = false,
) => {
  const id = bare ? undefined : String(i);
  const text = `prompt ${i} ${"x".repeat(length)}`;
  if (reader === codexMessages)
    return {
      timestamp,
      type: "response_item",
      payload: {
        id,
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    };
  const message = { role: "user", content: text };
  if (reader === piMessages) return { type: "message", id, timestamp, message };
  return { type: "user", uuid: id, entrypoint: "cli", sessionId: "session", message, timestamp };
};

for (const reader of readers) {
  it(`${reader.harness} matches complete scans of 80 seeded transcripts`, async () => {
    let seed = 0x752cab;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    let sought = 0;
    for (let run = 0; run < 80; run++) {
      const mode = run % 16;
      const lines: object[] = [header(reader, mode === 1 || mode === 2, mode === 2)];
      const index = 153 + Math.floor(random() * 15);
      for (let i = 1; i <= 180; i++) {
        const at = i === 150 || i === 180 ? i : i - random() * 2;
        let timestamp: string | number = iso(at);
        if (mode === 3)
          timestamp = reader === piMessages ? time(i) : iso(at + 6).replace("Z", "+01:00");
        if (mode === 4 && i === index) timestamp = iso(100);
        if (mode === 5 && i > 140) timestamp = iso(140);
        if (mode === 5 && i >= 49 && i < 80) timestamp = iso(155);
        if (mode === 6 && i > 130) timestamp = iso(130);
        if (mode === 7 && reader === claudeMessages && i % 5 === 0) {
          lines.push({
            type: "attachment",
            entrypoint: "cli",
            timestamp: iso(i - 40),
            attachment: { type: "queued_command", source_uuid: String(i), prompt: "queued" },
          });
          continue;
        }
        let length = 2400 + Math.floor(random() * 1200);
        if (mode === 8 && i === index) length = 80 * 1024;
        if ((mode === 9 && i === 30) || (mode === 10 && i === index)) length = limit + 5;
        lines.push(prompt(reader, i, timestamp, length, mode === 11 && (i === index || i === 3)));
      }
      if (mode === 12) lines[0] = { ...lines[0], timestamp: iso(151) };
      const nl = random() < 0.5 ? "\r\n" : "\n";
      const text =
        lines.map((line) => JSON.stringify(line)).join(nl) +
        (mode === 13 ? nl + '{"type":' : random() < 0.5 ? nl : "");
      const result = await compare(reader, text, mode === 14, mode === 15 ? 128 * 1024 : limit);
      if (result.sought) sought++;
      if (mode === 0 || mode === 1 || mode === 7) expect(result.sought).toBe(true);
      if (mode === 2 && reader === codexMessages) expect(result.retried).toBe(true);
      if ([4, 5, 9, 10, 11, 12].includes(mode)) expect(result.retried).toBe(true);
      if (mode === 9 || mode === 10) expect(result.summary.skippedLines).toBe(1);
      if (mode === 14 || mode === 15) expect(result.sought || result.retried).toBe(false);
      if (mode !== 6) expect(result.sessions.length).toBeGreaterThan(0);
    }
    expect(sought).toBeGreaterThanOrEqual(30);
  }, 30_000);
}

const acrossWindow = async (reader: MessageFormat, before: object[], after: object[]) => {
  const lines = [
    header(reader),
    ...before,
    ...Array.from({ length: 155 }, (_, i) => prompt(reader, i, iso(i), 3600)),
    ...after,
  ];
  const result = await compare(reader, lines.map((line) => JSON.stringify(line)).join("\n"));
  expect(result.retried).toBe(true);
  return result.sessions[0]!;
};

it("recovers a Claude Agent call before the lookback", async () => {
  const session = await acrossWindow(
    claudeMessages,
    [
      {
        type: "assistant",
        entrypoint: "cli",
        sessionId: "session",
        uuid: "a",
        timestamp: iso(0),
        message: {
          content: [{ type: "tool_use", name: "Agent", id: "call", input: { prompt: "brief" } }],
        },
      },
    ],
    [
      {
        type: "user",
        entrypoint: "cli",
        sessionId: "session",
        uuid: "b",
        timestamp: iso(155),
        toolUseResult: { agentId: "child", status: "completed" },
        message: { content: [{ type: "tool_result", tool_use_id: "call", content: "answer" }] },
      },
    ],
  );
  expect(session.messages.at(-1)).toMatchObject({ kind: "result", text: "answer" });
});

it("recovers a Codex spawn_agent and completion before the lookback", async () => {
  const session = await acrossWindow(
    codexMessages,
    [
      {
        type: "response_item",
        timestamp: iso(0),
        payload: {
          type: "function_call",
          name: "spawn_agent",
          call_id: "call",
          arguments: '{"message":"brief"}',
        },
      },
      ...["started", "completed"].map((kind) => ({
        type: "event_msg",
        timestamp: iso(0),
        payload: {
          type: "item_completed",
          item: {
            type: "SubAgentActivity",
            id: "call",
            kind,
            agent_path: "/child",
            agent_thread_id: "child",
          },
        },
      })),
    ],
    [
      {
        type: "response_item",
        timestamp: iso(155),
        payload: {
          type: "agent_message",
          author: "/child",
          id: "answer",
          content: [{ type: "input_text", text: "answer" }],
        },
      },
    ],
  );
  expect(session.messages.at(-1)).toMatchObject({ kind: "result", text: "answer" });
});

it.each(["task_complete", "turn_aborted"])("recovers an earlier task for %s", async (type) => {
  const session = await acrossWindow(
    codexMessages,
    [{ type: "event_msg", timestamp: iso(0), payload: { type: "task_started" } }],
    [
      {
        type: "event_msg",
        timestamp: iso(155),
        payload: type === "turn_aborted" ? { type, reason: "interrupted" } : { type, error: null },
      },
    ],
  );
  expect(session.turnEnd).toEqual({
    at: time(155),
    how: type === "turn_aborted" ? "interrupted" : "done",
  });
});

it("seeks across a large prefix line and reads a final screenshot without retrying", async () => {
  const image = "a".repeat(2 * 1024 * 1024);
  const lines: object[] = [header(claudeMessages)];
  for (let i = 1; i <= 175; i++) {
    const row = prompt(claudeMessages, i, iso(i), 16 * 1024);
    lines.push(
      i === 110 || i === 175
        ? {
            ...row,
            message: {
              role: "user",
              content: [
                { type: "text", text: "café" },
                { type: "image", source: { data: image } },
              ],
            },
          }
        : row,
    );
  }
  const text = lines.map((line) => JSON.stringify(line)).join("\r\n") + "\r\n";
  const result = await compare(claudeMessages, text, false, 3 * 1024 * 1024);
  expect(result.sought).toBe(true);
  expect(result.summary.skippedLines).toBe(0);
  const oversized = await compare(claudeMessages, text, false, 2 * 1024 * 1024);
  expect(oversized.retried).toBe(true);
  expect(oversized.summary.skippedLines).toBe(2);
});
