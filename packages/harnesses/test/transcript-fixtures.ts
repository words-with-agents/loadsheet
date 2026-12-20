import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { TranscriptFormat } from "@loadsheet/kit";
import { readTranscript } from "@loadsheet/kit/node";
import { onTestFinished } from "vite-plus/test";
import { claudeTranscripts, codexTranscripts } from "../src/index.ts";

export const SESSION_ID = "0b6f2d3e-secret-session";

export const transcriptDir = async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-transcripts-"));
  onTestFinished(() => NodeFSP.rm(dir, { recursive: true, force: true }));
  return dir;
};

export const writeTranscript = (path: string, lines: unknown[]) =>
  NodeFSP.writeFile(path, lines.map((value) => `${JSON.stringify(value)}\n`).join(""));

const read = async <State>(lines: unknown[], format: TranscriptFormat<State>) => {
  const path = NodePath.join(await transcriptDir(), "transcript.jsonl");
  await writeTranscript(path, lines);
  const result = await readTranscript(path, format, undefined, {
    place: { home: "/home/jo", env: {} },
  });
  return result!.records;
};

export const readClaude = (lines: unknown[]) => read(lines, claudeTranscripts);

const line = (value: Record<string, unknown>) => ({
  entrypoint: "cli",
  version: "2.1.0",
  cwd: "/home/jo/work/app",
  sessionId: SESSION_ID,
  ...value,
});

export const toolResult = (
  toolUseId: string,
  timestamp: string,
  content: unknown,
  extra: Record<string, unknown>,
) =>
  line({
    type: "user",
    timestamp,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content }],
    },
    ...extra,
  });

export const reply = (
  id: string,
  timestamp: string,
  content: unknown[] = [],
  extra: Record<string, unknown> = {},
) =>
  line({
    type: "assistant",
    timestamp,
    message: {
      model: "claude-opus-5-5",
      id,
      content,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    ...extra,
  });

export const prompt = line({
  type: "user",
  timestamp: "2026-03-02T10:00:00Z",
  message: { role: "user", content: "hi" },
});

export const side = (agentId: string) => ({ isSidechain: true, agentId });

export const readCodex = (payload: Record<string, unknown> = {}) =>
  read(codexSession(payload), codexTranscripts);

export const codexSession = (payload: Record<string, unknown>) => [
  {
    timestamp: "2026-11-10T09:59:00.000Z",
    type: "session_meta",
    payload: {
      id: SESSION_ID,
      timestamp: "2026-11-10T09:59:00.000Z",
      cwd: "/home/jo/work/app",
      originator: "codex_cli_rs",
      cli_version: "0.171.0",
      source: "cli",
      ...payload,
    },
  },
  {
    timestamp: "2026-11-10T10:00:00.000Z",
    type: "event_msg",
    payload: { type: "task_started", turn_id: "t", started_at: 1_794_304_800 },
  },
  {
    timestamp: "2026-11-10T10:00:00.000Z",
    type: "turn_context",
    payload: { cwd: "/home/jo/work/app", model: "gpt-6" },
  },
  {
    timestamp: "2026-11-10T10:00:05.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 },
        last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 },
      },
    },
  },
];
