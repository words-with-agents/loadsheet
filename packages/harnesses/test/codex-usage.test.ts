import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findCanary } from "@loadsheet/fixtures";
import { foldFacts, memoryFiles, threadHash, type Fact, type Place } from "@loadsheet/kit";
import { readTranscript, scanMachine, type ReadPosition } from "@loadsheet/kit/node";
import { parseScan } from "@loadsheet/schema";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { codex, codexTranscripts, readCodexConfig } from "../src/index.ts";

const place: Place = { home: "/home/u", env: {} };
const at = (time: string, day = "2026-11-10") => `${day}T${time}.000Z`;

/** Runs lines through the format the way readTranscript does, markers and place included. */
const parseAll = (lines: unknown[]) => {
  const state = codexTranscripts.initial();
  const facts: Fact[] = [];
  for (const value of lines) {
    const line = typeof value === "string" ? value : JSON.stringify(value);
    if (!codexTranscripts.markers.some((marker) => line.includes(marker))) continue;
    facts.push(...codexTranscripts.parse(line, state, place));
  }
  return { facts, state };
};

const meta = (payload: Record<string, unknown> = {}) => ({
  timestamp: at("09:59:00"),
  type: "session_meta",
  payload: {
    id: "session-id-1234",
    timestamp: at("09:59:00"),
    cwd: "/home/u/work/app",
    originator: "codex_cli_rs",
    cli_version: "0.171.0",
    source: "cli",
    ...payload,
  },
});
const started = (iso: string) => ({
  timestamp: iso,
  type: "event_msg",
  payload: { type: "task_started", turn_id: "t", started_at: Math.floor(Date.parse(iso) / 1000) },
});
const context = (model: string, time = "10:00:00") => ({
  timestamp: at(time),
  type: "turn_context",
  payload: { cwd: "/home/u/work/app", model, user_instructions: "Secret instructions." },
});
const usage = (input: number, cached: number, output: number, reasoning = 0, write?: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  ...(write === undefined ? {} : { cache_write_input_tokens: write }),
  output_tokens: output,
  reasoning_output_tokens: reasoning,
  total_tokens: input + output,
});
type Usage = ReturnType<typeof usage>;
const tokens = (timestamp: string, total: Usage | undefined, last?: Usage) => ({
  timestamp,
  type: "event_msg",
  payload: {
    type: "token_count",
    info: { total_token_usage: total, last_token_usage: last, model_context_window: 258_400 },
    rate_limits: {},
  },
});
const compacted = (time: string, day?: string) => ({
  timestamp: at(time, day),
  type: "compacted",
  payload: { message: "Summary of secret work.", replacement_history: [meta().payload] },
});

const usageOf = (facts: readonly Fact[]) =>
  facts.flatMap((fact) => (fact.type === "usage-tokens" ? [fact] : []));
const sum = (facts: readonly Fact[]) => {
  const out = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  for (const fact of usageOf(facts)) {
    out.input += fact.input;
    out.cacheRead += fact.cacheRead;
    out.cacheWrite += fact.cacheWrite;
    out.output += fact.output;
    out.reasoning += fact.reasoning;
  }
  return out;
};

/**
 * A main session over two UTC days, counted by hand: 1,000 then 2,000 then 500 input tokens, of
 * them 200, 1,000 and 400 read from the cache and 100 written to it; a repeated event; a model
 * switch; two compactions.
 */
const SESSION = [
  meta({ git: { repository_url: "https://user:token@github.com/Owner/Repo.git" } }),
  started(at("10:00:00")),
  tokens(at("10:00:01"), undefined),
  context("gpt-6"),
  tokens(at("10:00:05"), usage(1000, 200, 50, 10), usage(1000, 200, 50, 10)),
  tokens(at("10:00:09"), usage(3000, 1200, 120, 30), usage(2000, 1000, 70, 20)),
  // Codex writes the same totals again after a turn ends.
  tokens(at("10:00:09"), usage(3000, 1200, 120, 30), usage(2000, 1000, 70, 20)),
  compacted("23:00:00"),
  context("gpt-6-mini", "23:59:59"),
  context("not a model name"),
  tokens(
    at("00:00:05", "2026-11-11"),
    usage(3500, 1600, 150, 30, 100),
    usage(500, 400, 30, 0, 100),
  ),
  compacted("00:10:00", "2026-11-11"),
];

const base = { via: "codex_cli_rs", project: "owner/repo@~/work/app", thread: "main" };
const zero = { cacheWrite5m: 0, cacheWrite1h: 0, cacheRewrite: 0 };

const call = (time: string, payload: Record<string, unknown>) => ({
  timestamp: at(time),
  type: "response_item",
  payload: {
    type: "function_call",
    arguments: '{"cmd":"cat secret.txt"}',
    call_id: "c",
    ...payload,
  },
});
const ended = (iso: string, type: string, extra: Record<string, unknown> = {}) => ({
  timestamp: iso,
  type: "event_msg",
  payload: { type, turn_id: "t", ...extra },
});
const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const limits = (
  timestamp: string,
  total: Usage,
  last: Usage,
  rateLimits: Record<string, unknown>,
) => ({
  timestamp,
  type: "event_msg",
  payload: {
    type: "token_count",
    info: { total_token_usage: total, last_token_usage: last, model_context_window: 258_400 },
    rate_limits: {
      plan_type: "secret-plan",
      credits: { balance: "secret-credits" },
      ...rateLimits,
    },
  },
});
const window = (used: number, minutes: number, resets: string) => ({
  used_percent: used,
  window_minutes: minutes,
  resets_at: seconds(resets),
});

/**
 * Two tasks: the first completes after 65 s with seven tool calls (two MCP tools, one name that is
 * not a tool's, two subagent starts and a local shell); the second starts before midnight, reaches
 * the five-hour limit after it, and is stopped by the user.
 */
const TURNS = [
  meta(),
  {
    timestamp: at("09:59:01"),
    type: "world_state",
    payload: { state: { tools: { mcp__executor: "", mcp__linear: "" } } },
  },
  context("gpt-6"),
  started(at("10:00:00")),
  call("10:00:01", { name: "exec_command" }),
  call("10:00:02", { name: "search", namespace: "mcp__executor" }),
  call("10:00:03", { name: "mcp__linear__list_issues" }),
  call("10:00:04", { name: "cat ~/secret" }),
  call("10:00:05", { name: "spawn_agent" }),
  call("10:00:06", { name: "spawn_agent" }),
  {
    timestamp: at("10:00:06"),
    type: "response_item",
    payload: { type: "local_shell_call", call_id: "c", action: { command: ["ls", "secret"] } },
  },
  limits(at("10:00:07"), usage(100, 0, 10), usage(100, 0, 10), {
    primary: window(40, 300, at("14:00:00")),
    secondary: window(10, 10_080, at("00:00:00", "2026-11-14")),
    rate_limit_reached_type: null,
  }),
  ended(at("10:01:05"), "task_complete", { duration_ms: 65_000 }),
  started(at("23:59:30")),
  limits(at("00:00:10", "2026-11-11"), usage(300, 0, 30), usage(200, 0, 20), {
    primary: window(100, 300, at("04:00:00", "2026-11-11")),
    secondary: window(12, 10_080, at("00:00:00", "2026-11-14")),
    rate_limit_reached_type: "primary",
  }),
  // The limit still holds: the same totals and the same reach, read again.
  limits(at("00:00:20", "2026-11-11"), usage(300, 0, 30), usage(200, 0, 20), {
    primary: window(100, 300, at("04:00:00", "2026-11-11")),
    secondary: window(12, 10_080, at("00:00:00", "2026-11-14")),
    rate_limit_reached_type: "primary",
  }),
  ended(at("00:00:30", "2026-11-11"), "turn_aborted", { reason: "interrupted" }),
];

const ofType = <T extends Fact["type"]>(facts: readonly Fact[], type: T) =>
  facts.filter((fact): fact is Extract<Fact, { type: T }> => fact.type === type);

/** Adds the counters of Facts that share a key, as the Accumulator does. */
const summed = (facts: readonly Fact[], key: (fact: Fact) => string) => {
  const out: Record<string, Record<string, number>> = {};
  for (const fact of facts) {
    const cell = (out[key(fact)] ??= {});
    for (const [name, value] of Object.entries(fact)) {
      if (typeof value === "number" && name !== "hour" && name !== "windowMinutes")
        cell[name] = (cell[name] ?? 0) + value;
    }
  }
  return out;
};

describe("codex turns, hours, tools and limits", () => {
  it("counts each task on the day it started, timed, interrupted, with its tool calls", () => {
    const turns = ofType(parseAll(TURNS).facts, "usage-turn");
    expect(turns.every((fact) => fact.day === "2026-11-10")).toBe(true);
    expect(turns.every((fact) => fact.project === "~/work/app" && fact.thread === "main")).toBe(
      true,
    );
    expect(summed(turns, (fact) => fact.type)).toEqual({
      "usage-turn": {
        turns: 2,
        timed: 1,
        durationMs: 65_000,
        interrupted: 1,
        toolCalls: 7,
        withSubagents: 1,
      },
    });
  });

  it("times a task by its start and end when it has no duration", () => {
    const turns = ofType(
      parseAll([
        meta(),
        started(at("10:00:00")),
        ended(at("10:00:09"), "task_complete", {
          started_at: seconds(at("10:00:00")),
          completed_at: seconds(at("10:00:09")),
        }),
        started(at("10:01:00")),
        ended(at("10:01:09"), "task_complete"),
      ]).facts,
      "usage-turn",
    );
    expect(summed(turns, () => "all")).toEqual({ all: { turns: 2, timed: 1, durationMs: 9000 } });
  });

  it("times non-interrupt aborts without counting them as user interruptions", () => {
    const { facts } = parseAll([
      meta(),
      ...["replaced", "review_ended", "budget_limited", "interrupted", undefined].flatMap(
        (reason) => [
          started(at("10:00:00")),
          ended(at("10:00:01"), "turn_aborted", { duration_ms: 1000, reason }),
        ],
      ),
    ]);
    expect(summed(ofType(facts, "usage-turn"), () => "all")).toEqual({
      all: { turns: 5, timed: 5, durationMs: 5000, interrupted: 1 },
    });
  });

  it("dates each main request's turn from the user's prompt, and not from an agent's brief", () => {
    const said = (time: string, text: string) => ({
      timestamp: at(time),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    const sinceOf = (originator: string) =>
      usageOf(
        parseAll([
          meta({ originator }),
          started(at("10:00:00")),
          said("10:00:01", "Act as the reviewer for this task. Please review the diff."),
          tokens(at("10:00:05"), usage(100, 0, 10)),
        ]).facts,
      ).map((fact) => fact.since);
    expect(sinceOf("codex_cli_rs")).toEqual([seconds(at("10:00:01"))]);
    // T3 Code wrote the brief: no prompt of the user's yet.
    expect(sinceOf("T3 Code")).toEqual([0]);
  });

  it("reads a role brief as an agent's only in a session T3 Code started", () => {
    const said = (time: string, text: string) => ({
      timestamp: at(time),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    const brief = "Act as the reviewer for this task. Please review the diff.";
    const spoke = (originator: string) =>
      summed(
        ofType(
          parseAll([meta({ originator }), started(at("10:00:00")), said("10:00:01", brief)]).facts,
          "usage-turn",
        ),
        () => "all",
      ).all?.spoke ?? 0;
    expect(spoke("codex_cli_rs")).toBe(1);
    expect(spoke("T3 Code")).toBe(0);
  });

  it("reads the tone of each task's first prompt past injected context, and the first yell once", () => {
    const said = (time: string, text: string) => ({
      timestamp: at(time),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    const { facts } = parseAll([
      meta(),
      started(at("10:00:00")),
      said("10:00:00", "<environment_context>damn</environment_context>"),
      said("10:00:00", "# Context from my IDE\n\nwtf.ts is open"),
      said("10:00:01", "seriously, the build is still red"),
      said("10:00:30", "and fuck the linter"),
      ended(at("10:02:00"), "task_complete", { duration_ms: 120_000 }),
      started(at("10:03:00")),
      said("10:03:01", "Thanks, now ship it"),
      ended(at("10:03:20"), "task_complete", { duration_ms: 20_000 }),
      started(at("10:04:00")),
      said("10:04:01", "come on, again"),
      ended(at("10:04:05"), "task_complete", { duration_ms: 5_000 }),
      // a brief an agent wrote is a turn with no tone
      started(at("10:05:00")),
      said("10:05:01", "Delegated task (from the parent thread): STOP AND FIX IT"),
      ended(at("10:05:02"), "task_complete", { duration_ms: 1_000 }),
    ]);
    const turns = ofType(facts, "usage-turn");
    expect(summed(turns, () => "all")).toEqual({
      all: { turns: 4, timed: 4, durationMs: 146_000, spoke: 3, yelled: 2, thanked: 1 },
    });
    const longer = Array.from({ length: 10 }, () => 0);
    for (const turn of turns) for (const index of turn.longer ?? []) longer[index]! += 1;
    expect(longer).toEqual([4, 1, 1, 1, 0, 0, 0, 0, 0, 0]);
    expect(ofType(facts, "usage-spoke")).toEqual([
      {
        type: "usage-spoke",
        day: "2026-11-10",
        via: "codex_cli_rs",
        project: "~/work/app",
        thread: "main",
      },
    ]);
    expect(ofType(facts, "usage-yelled")).toEqual([
      {
        type: "usage-yelled",
        day: "2026-11-10",
        via: "codex_cli_rs",
        project: "~/work/app",
        thread: "main",
      },
    ]);
  });

  it("reads the request past the IDE's state and Codex's own context, and a prompt that starts with markup", () => {
    const said = (time: string, text: string) => ({
      timestamp: at(time),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    const { facts } = parseAll([
      meta(),
      started(at("10:00:00")),
      said("10:00:01", "<skill>\nname: lint\n</skill>"),
      said(
        "10:00:01",
        "# Context from my IDE setup:\n\n## Active file: a.ts\n\n## My request for Codex:\nbro, it's red",
      ),
      ended(at("10:00:05"), "task_complete", { duration_ms: 4_000 }),
      started(at("10:01:00")),
      said("10:01:01", "<b>Ship it</b>, thanks"),
      ended(at("10:01:05"), "task_complete", { duration_ms: 4_000 }),
      // Codex adds what it knows of the browser as a user message before the prompt
      started(at("10:02:00")),
      said(
        "10:02:00",
        "<external_browser_info>\nurl: http://localhost:4000\n</external_browser_info>",
      ),
      said("10:02:01", "WHY IS THIS STILL BROKEN"),
      ended(at("10:02:05"), "task_complete", { duration_ms: 4_000 }),
      // a source id is any text: hyphens,
      started(at("10:03:00")),
      said("10:03:00", "<external_browser-info>\ntab: 2\n</external_browser-info>"),
      said("10:03:01", "come on, again"),
      ended(at("10:03:05"), "task_complete", { duration_ms: 4_000 }),
      // or a path
      started(at("10:04:00")),
      said("10:04:00", "<external_browser/tab 2>\nurl: /\n</external_browser/tab 2>"),
      said("10:04:01", "WHY IS THIS STILL BROKEN"),
      ended(at("10:04:05"), "task_complete", { duration_ms: 4_000 }),
      // or several blocks in one message
      started(at("10:05:00")),
      said(
        "10:05:00",
        "<external_browser_info>\nurl: /\n</external_browser_info>\n<external_tabs>\n2\n</external_tabs>",
      ),
      said("10:05:01", "WHY IS THIS STILL BROKEN"),
      ended(at("10:05:05"), "task_complete", { duration_ms: 4_000 }),
      // or before Codex's own context
      started(at("10:06:00")),
      said(
        "10:06:00",
        "<external_browser_info>\nurl: /\n</external_browser_info>\n<environment_context>\ncwd: /tmp\n</environment_context>",
      ),
      said("10:06:01", "WHY IS THIS STILL BROKEN"),
      ended(at("10:06:05"), "task_complete", { duration_ms: 4_000 }),
    ]);
    expect(summed(ofType(facts, "usage-turn"), () => "all").all).toMatchObject({
      turns: 7,
      spoke: 7,
      yelled: 6,
      shouted: 4,
      thanked: 1,
    });
  });

  it("counts requests and turns by the UTC hour they happened in", () => {
    const hours = ofType(parseAll(TURNS).facts, "usage-hour");
    expect(
      summed(hours, (fact) => {
        const hour = fact as { day: string; hour: number };
        return `${hour.day} ${hour.hour}`;
      }),
    ).toEqual({
      "2026-11-10 10": { turns: 1, requests: 1 },
      "2026-11-10 23": { turns: 1 },
      "2026-11-11 0": { requests: 1 },
    });
  });

  it("counts calls by tool, an MCP tool under its server and any other name as other", () => {
    const tools = ofType(parseAll(TURNS).facts, "usage-tool");
    expect(tools.every((fact) => fact.day === "2026-11-10" && fact.calls === undefined)).toBe(true);
    const calls: Record<string, number> = {};
    for (const fact of tools) calls[fact.tool] = (calls[fact.tool] ?? 0) + 1;
    expect(calls).toEqual({
      exec_command: 1,
      "mcp:executor": 1,
      "mcp:linear": 1,
      other: 1,
      spawn_agent: 2,
      local_shell: 1,
    });
    expect(tools.flatMap((fact) => fact.threadTool ?? [])).toEqual([]);
  });

  it.each(["legacy", "paginated"])(
    "only names matching %s MCP execution events",
    async (format) => {
      const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "codex-mcp-"));
      const path = NodePath.join(dir, "session.jsonl");
      const completion = (callId: string, tool: string, success = true, server = "my__server") => ({
        timestamp: at("10:00:04", "2026-11-11"),
        type: "event_msg",
        payload:
          format === "paginated"
            ? {
                type: "item_completed",
                item: {
                  type: "McpToolCall",
                  id: callId,
                  server,
                  tool,
                  status: success ? "completed" : "failed",
                  result: success ? result : null,
                  error: success ? null : "result_canary",
                },
              }
            : {
                type: "mcp_tool_call_end",
                call_id: callId,
                invocation: { server, tool },
                result: success ? { Ok: result } : { Err: "result_canary" },
              },
      });
      const result = { content: [{ type: "text", text: "result_canary" }] };
      try {
        const attempts = [
          meta(),
          {
            timestamp: at("10:00:00"),
            type: "response_item",
            payload: {
              type: "message",
              role: "developer",
              content: [{ type: "input_text", text: "<tools>\n- mcp__my__server: x\n</tools>" }],
            },
          },
          started(at("10:00:01")),
          call("10:00:02", { name: "mcp__my__server__read", call_id: "flat" }),
          call("10:00:02", { namespace: "mcp__my__server", name: "write", call_id: "namespace" }),
          call("10:00:02", { name: "mcp__my__server__unknown_canary", call_id: "pending" }),
          call("10:00:02", { name: "mcp__my__server__denied_canary", call_id: "denied" }),
          call("10:00:02", { name: "mcp__my__server__mismatch_canary", call_id: "mismatch" }),
          call("10:00:02", { name: "mcp__my__server__server_canary", call_id: "wrong-server" }),
        ];
        const answers = [
          completion("flat", "read"),
          completion("flat", "read"),
          completion("namespace", "write"),
          completion("denied", "denied_canary", false),
          completion("mismatch", "unexpected_canary"),
          completion("wrong-server", "server_canary", true, "different_server"),
          completion("wrong-id", "unknown_canary"),
        ];
        const lines = (entries: unknown[]) =>
          entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
        await NodeFSP.writeFile(path, lines(attempts));
        const first = (await readTranscript(path, codexTranscripts))!;
        const saved = JSON.stringify(first.position);
        expect(
          findCanary({ facts: first.records, saved }, [
            "unknown_canary",
            "denied_canary",
            "mismatch_canary",
            "server_canary",
          ]),
        ).toEqual([]);
        await NodeFSP.appendFile(path, lines(answers));
        const next = (await readTranscript(path, codexTranscripts, JSON.parse(saved)))!;
        expect(next.resumed).toBe(true);
        expect(
          findCanary(next, [
            "denied_canary",
            "unexpected_canary",
            "server_canary",
            "unknown_canary",
            "result_canary",
          ]),
        ).toEqual([]);
        const tally = foldFacts("codex", [...first.records, ...next.records]);
        const cold = (await readTranscript(path, codexTranscripts))!;
        expect(foldFacts("codex", cold.records)).toEqual(tally);
        expect(tally.threadTools?.map(({ tool, day, calls }) => [tool, day, calls])).toEqual([
          ["mcp:my__server", "2026-11-10", 4],
          ["mcp:my__server/read", "2026-11-10", 1],
          ["mcp:my__server/write", "2026-11-10", 1],
        ]);
        expect(tally.usage?.tools?.map(({ tool, calls }) => [tool, calls])).toEqual([
          ["mcp:my__server", 6],
        ]);
      } finally {
        await NodeFSP.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("reads each window's gauge, and the limit reached once, on the fuller window", () => {
    const facts = ofType(parseAll(TURNS).facts, "usage-limit");
    const five = { windowMinutes: 300, resetsAt: seconds(at("04:00:00", "2026-11-11")) };
    const week = { windowMinutes: 10_080, resetsAt: seconds(at("00:00:00", "2026-11-14")) };
    const next = { type: "usage-limit", day: "2026-11-11" } as const;
    expect(facts).toEqual([
      {
        type: "usage-limit",
        day: "2026-11-10",
        at: seconds(at("10:00:07")),
        usedPercent: 40,
        windowMinutes: 300,
        resetsAt: seconds(at("14:00:00")),
      },
      {
        type: "usage-limit",
        day: "2026-11-10",
        at: seconds(at("10:00:07")),
        usedPercent: 10,
        ...week,
      },
      { ...next, at: seconds(at("00:00:10", "2026-11-11")), usedPercent: 100, ...five, reached: 1 },
      { ...next, at: seconds(at("00:00:10", "2026-11-11")), usedPercent: 12, ...week },
      { ...next, at: seconds(at("00:00:20", "2026-11-11")), usedPercent: 100, ...five },
      { ...next, at: seconds(at("00:00:20", "2026-11-11")), usedPercent: 12, ...week },
    ]);
  });

  it("merges same-second default quota readings without mixing in other buckets", () => {
    const reading = (millis: string, used: number, fields: Record<string, unknown>) =>
      limits(`2026-11-10T10:00:07.${millis}Z`, usage(100, 0, 10), usage(100, 0, 10), {
        primary: window(used, 300, at("14:00:00")),
        ...fields,
      });
    const facts = ofType(
      parseAll([
        meta(),
        reading("010", 20, { limit_id: "codex_other", rate_limit_reached_type: "primary" }),
        reading("100", 100, { limit_id: "codex", rate_limit_reached_type: "primary" }),
        reading("200", 1, { limit_id: "codex_other" }),
        reading("300", 100, { rate_limit_reached_type: "primary" }),
        reading("800", 2, {}),
        reading("900", 110, { limit_id: "codex_other", rate_limit_reached_type: "primary" }),
      ]).facts,
      "usage-limit",
    );
    expect(facts).toHaveLength(3);
    const merged = foldFacts("codex", facts).usage?.limits;
    expect(merged).toEqual(foldFacts("codex", facts.toReversed()).usage?.limits);
    expect(merged).toEqual([
      {
        day: "2026-11-10",
        harness: "codex",
        windowMinutes: 300,
        at: seconds(at("10:00:07")) + 0.8,
        resetsAt: seconds(at("14:00:00")),
        usedPercent: 2,
        peakUsedPercent: 100,
        reached: 1,
      },
    ]);
  });

  it("counts none of a fork's copied tasks or calls", () => {
    const { facts } = parseAll([
      meta({ forked_from_id: "parent-id", thread_source: "subagent" }),
      started(at("09:00:00")),
      call("09:00:01", { name: "exec_command" }),
      ended(at("09:00:02"), "task_complete", { duration_ms: 2000 }),
      started(at("10:00:00")),
      call("10:00:01", { name: "apply_patch" }),
    ]);
    expect(summed(ofType(facts, "usage-turn"), () => "all")).toEqual({
      all: { turns: 1, toolCalls: 1 },
    });
    expect(ofType(facts, "usage-tool")).toEqual([
      {
        type: "usage-tool",
        day: "2026-11-10",
        thread: "subagent",
        tool: "apply_patch",
        threadId: threadHash("parent-id"),
        agent: expect.any(String),
      },
    ]);
  });

  it("keeps tool input, plan type and credits out of every Fact and the State", () => {
    const { facts, state } = parseAll(TURNS);
    const forbidden = ["secret", "/home/u", "session-id"];
    expect(findCanary(facts, forbidden)).toEqual([]);
    expect(findCanary(state, forbidden)).toEqual([]);
  });

  it("buckets identifier-shaped names from unverified tools and MCP servers", () => {
    const { facts, state } = parseAll([
      meta(),
      call("10:00:01", { name: "private.customer-reference" }),
      call("10:00:02", { name: "mcp__private__read" }),
      call("10:00:03", { name: "search", namespace: "mcp__private" }),
      call("10:00:04", { name: "sleep", namespace: "clock" }),
      call("10:00:05", { name: "sleep", namespace: "private" }),
      call("10:00:06", { name: "spawn_agent", namespace: "multi_agent_v1" }),
      call("10:00:07", { name: "spawn_agent", namespace: "collaboration" }),
      call("10:00:08", { name: "spawn_agent", namespace: "private" }),
      call("10:00:09", { name: "shell", namespace: "collaboration" }),
    ]);
    expect(ofType(facts, "usage-tool").map((fact) => fact.tool)).toEqual([
      "other",
      "other",
      "other",
      "clock.sleep",
      "other",
      "multi_agent_v1.spawn_agent",
      "collaboration.spawn_agent",
      "other",
      "other",
    ]);
    expect(findCanary({ facts, state }, ["private"])).toEqual([]);
  });
});

describe("codex usage", () => {
  it("counts each step of the running totals once, by the request's UTC day and model", () => {
    const { facts } = parseAll(SESSION);
    expect(facts.find((fact) => fact.type === "usage-session")).toEqual({
      type: "usage-session",
      day: "2026-11-10",
      ...base,
    });
    expect(usageOf(facts)).toEqual([
      {
        type: "usage-tokens",
        day: "2026-11-10",
        ...base,
        model: "gpt-6",
        input: 800,
        output: 50,
        reasoning: 10,
        cacheRead: 200,
        cacheWrite: 0,
        ...zero,
        threadId: threadHash("session-id-1234"),
        at: Date.parse(at("10:00:05")) / 1000,
        activeSeconds: 0,
        // No prompt was read: a turn the user never started.
        since: 0,
      },
      {
        type: "usage-tokens",
        day: "2026-11-10",
        ...base,
        model: "gpt-6",
        input: 1000,
        output: 70,
        reasoning: 20,
        cacheRead: 1000,
        cacheWrite: 0,
        ...zero,
        threadId: threadHash("session-id-1234"),
        at: Date.parse(at("10:00:09")) / 1000,
        // Four seconds after the request before.
        activeSeconds: 4,
        // No prompt was read: a turn the user never started.
        since: 0,
      },
      {
        type: "usage-tokens",
        day: "2026-11-11",
        ...base,
        model: "gpt-6-mini",
        input: 0,
        output: 30,
        reasoning: 0,
        cacheRead: 400,
        cacheWrite: 100,
        ...zero,
        threadId: threadHash("session-id-1234"),
        at: Date.parse(at("00:00:05", "2026-11-11")) / 1000,
        // Hours after the request before: a pause, not work.
        activeSeconds: 0,
        // No prompt was read: a turn the user never started.
        since: 0,
      },
    ]);
    // The steps add up to the last totals, uncached input apart from cached.
    expect(sum(facts)).toEqual({
      input: 3500 - 1600 - 100,
      cacheRead: 1600,
      cacheWrite: 100,
      output: 150,
      reasoning: 30,
    });
  });

  it("counts a compaction on the session's day, the first one flagged, none as the user's", () => {
    const { facts } = parseAll(SESSION);
    const { threadId } = usageOf(facts)[0]!;
    const id = { threadId };
    expect(facts.filter((fact) => fact.type === "compaction")).toEqual([
      { type: "compaction", day: "2026-11-10", ...base, ...id, manual: false, first: true },
      { type: "compaction", day: "2026-11-10", ...base, ...id, manual: false, first: false },
    ]);
  });

  it("names the model unknown before any turn_context", () => {
    const { facts } = parseAll([meta(), tokens(at("10:00:05"), usage(10, 0, 1), usage(10, 0, 1))]);
    expect(usageOf(facts)).toMatchObject([{ model: "unknown", input: 10, output: 1 }]);
  });

  it("counts totals that went back by the event's own last usage", () => {
    const { facts } = parseAll([
      meta(),
      context("gpt-6"),
      tokens(at("10:00:05"), usage(1000, 0, 10), usage(1000, 0, 10)),
      tokens(at("10:00:06"), usage(300, 100, 5), usage(300, 100, 5)),
      tokens(at("10:00:07"), usage(500, 100, 7), usage(200, 0, 2)),
    ]);
    expect(
      usageOf(facts).map(({ input, cacheRead, output }) => [input, cacheRead, output]),
    ).toEqual([
      [1000, 0, 10],
      [200, 100, 5],
      [200, 0, 2],
    ]);
  });

  it("counts no more cached or written tokens than the input, nor more reasoning than output", () => {
    const { facts } = parseAll([
      meta(),
      tokens(at("10:00:05"), usage(100, 150, 10, 40, 30), usage(100, 150, 10, 40, 30)),
      tokens(at("10:00:06"), usage(200, 210, 20, 40, 60), usage(100, 60, 10, 0, 30)),
    ]);
    expect(usageOf(facts)).toMatchObject([
      { input: 0, cacheRead: 100, cacheWrite: 0, output: 10, reasoning: 10 },
      { input: 10, cacheRead: 60, cacheWrite: 30, output: 10, reasoning: 0 },
    ]);
  });

  describe("a fork or subagent", () => {
    const copy = [
      started(at("09:00:00")),
      context("gpt-5"),
      tokens(at("09:00:05"), usage(5000, 1000, 200), usage(5000, 1000, 200)),
      compacted("09:30:00"),
      tokens(at("09:40:00"), usage(6000, 1500, 250), usage(1000, 500, 50)),
    ];
    const subagent = meta({
      forked_from_id: "parent-id",
      source: { subagent: { thread_spawn: { parent_thread_id: "parent-id" } } },
      thread_source: "subagent",
      timestamp: at("09:59:00"),
    });

    it("counts none of the parent's copied history, only the steps after its own first task", () => {
      const { facts } = parseAll([
        subagent,
        ...copy,
        started(at("10:00:00")),
        context("gpt-6"),
        tokens(at("10:00:05"), usage(6400, 1800, 260), usage(400, 300, 10)),
      ]);
      expect(facts.filter((fact) => fact.type === "compaction")).toEqual([]);
      expect(usageOf(facts)).toEqual([
        {
          type: "usage-tokens",
          day: "2026-11-10",
          via: "codex_cli_rs",
          project: "~/work/app",
          thread: "subagent",
          model: "gpt-6",
          input: 100,
          output: 10,
          reasoning: 0,
          cacheRead: 300,
          cacheWrite: 0,
          ...zero,
          threadId: threadHash("parent-id"),
          agent: threadHash("session-id-1234"),
          at: Date.parse(at("10:00:05")) / 1000,
          // The copied requests add no time before the subagent's first one.
          activeSeconds: 0,
        },
      ]);
    });

    it("counts its own totals when they start again from zero", () => {
      const { facts } = parseAll([
        subagent,
        ...copy,
        started(at("10:00:00")),
        tokens(at("10:00:05"), usage(400, 300, 10), usage(400, 300, 10)),
        compacted("10:10:00"),
      ]);
      expect(usageOf(facts)).toMatchObject([{ input: 100, cacheRead: 300, output: 10 }]);
      expect(facts.filter((fact) => fact.type === "compaction")).toMatchObject([
        {
          thread: "subagent",
          first: true,
          threadId: threadHash("parent-id"),
          agent: threadHash("session-id-1234"),
        },
      ]);
    });

    it("puts a fork-shaped subagent under the thread it was forked from", () => {
      const { facts } = parseAll([
        meta({ forked_from_id: "parent-id", thread_source: "subagent" }),
        started(at("10:00:00")),
        tokens(at("10:00:05"), usage(400, 300, 10), usage(400, 300, 10)),
      ]);
      expect(usageOf(facts)).toMatchObject([
        {
          thread: "subagent",
          threadId: threadHash("parent-id"),
          agent: threadHash("session-id-1234"),
          at: Date.parse(at("10:00:05")) / 1000,
        },
      ]);
    });

    it("keeps a subagent with no parent off the activity timeline, never as a main chat", () => {
      const { facts } = parseAll([
        meta({ thread_source: "subagent" }),
        started(at("10:00:00")),
        tokens(at("10:00:05"), usage(400, 300, 10), usage(400, 300, 10)),
      ]);
      const [cell] = usageOf(facts);
      // It has the request's time for its own thread's tokens, but no place on the timeline.
      expect(cell).toMatchObject({
        thread: "subagent",
        at: Date.parse(at("10:00:05")) / 1000,
        offTimeline: true,
      });
      expect(cell).not.toHaveProperty("agent");
    });

    it("is a subagent's conversation when only its thread source says so", () => {
      const { facts } = parseAll([meta({ thread_source: "subagent" })]);
      expect(facts.find((fact) => fact.type === "usage-session")).toMatchObject({
        thread: "subagent",
      });
    });
  });

  it("names the project by its folder keyed as Files keys it, with the remote Codex recorded", () => {
    const project = (payload: Record<string, unknown>) =>
      parseAll([meta(payload)]).facts.find((fact) => fact.type === "usage-session");
    expect(project({ git: { repository_url: "git@github.com:Owner/Repo.git" } })).toMatchObject({
      project: "owner/repo@~/work/app",
    });
    expect(
      project({ git: { repository_url: "git@github.com:Owner/Repo.git" }, cwd: "relative" }),
    ).toMatchObject({ project: "owner/repo" });
    expect(project({ git: { repository_url: "/srv/repos/app" } })).toMatchObject({
      project: "~/work/app",
    });
    expect(project({ git: { repository_url: "https://x/a/b?token=t" } })).toMatchObject({
      project: "a/b@~/work/app",
    });
    expect(project({ cwd: "/home/u" })).toMatchObject({ project: "~" });
    expect(project({ cwd: "/home/u/../u/work/./site/" })).toMatchObject({
      project: "~/work/site",
    });
    expect(project({ cwd: "/home/user2/app" })).toMatchObject({ project: "unknown" });
    expect(project({ cwd: "\\home\\u\\work\\app" })).toMatchObject({ project: "~/work/app" });
    expect(project({ cwd: "/srv/app" })).toMatchObject({ project: "/srv/app" });
    expect(project({ cwd: "relative/app" })).toMatchObject({ project: "unknown" });
    expect(project({ cwd: undefined })).toMatchObject({ project: "unknown" });
  });

  it("keeps remote credentials and foreign home paths out of a scan and its cache", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-project-"));
    try {
      const sessions = NodePath.join(home, ".codex", "sessions", "2026", "11", "10");
      const cacheDir = NodePath.join(home, "cache");
      const forbidden = ["query-secret", "/home/foreign-user"];
      await NodeFSP.mkdir(sessions, { recursive: true });
      for (const [index, payload] of [
        { git: { repository_url: "https://host/Good/Repo.git?token=query-secret#fragment" } },
        { git: { repository_url: "git@host:invalid_owner/repo" }, cwd: `${forbidden[1]}/app` },
      ].entries()) {
        await NodeFSP.writeFile(
          NodePath.join(sessions, `rollout-${index}.jsonl`),
          `${JSON.stringify(meta(payload))}\n`,
        );
      }
      const scan = parseScan(
        await scanMachine({
          harnesses: [codex],
          place: { home, env: {} },
          cacheDir,
          days: 1,
          tool: "loadsheet@test",
          now: new Date(at("23:00:00")),
        }),
      );
      expect(scan.usage?.sessions.map((cell) => cell.project).sort()).toEqual([
        "good/repo",
        "unknown",
      ]);
      expect(findCanary(scan, forbidden)).toEqual([]);
      const cacheFiles = await NodeFSP.readdir(cacheDir);
      expect(cacheFiles).not.toHaveLength(0);
      for (const file of cacheFiles) {
        const text = await NodeFSP.readFile(NodePath.join(cacheDir, file), "utf8");
        for (const secret of forbidden) expect(text).not.toContain(secret);
      }
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("keeps ids, the home folder, credentials and text out of every Fact and the State", () => {
    const { facts, state } = parseAll(SESSION);
    const forbidden = ["/home/u", "session-id", "user:token", "Secret", "secret", "Summary"];
    expect(findCanary(facts, forbidden)).toEqual([]);
    expect(findCanary(state, forbidden)).toEqual([]);
  });

  describe("read in parts", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-codex-usage-"));
    });
    afterEach(async () => {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    });

    it("counts a native tool search through the reader's marker gate", async () => {
      const path = NodePath.join(dir, "rollout.jsonl");
      const lines = [
        meta(),
        started(at("10:00:00")),
        {
          timestamp: at("10:00:01"),
          type: "response_item",
          payload: { type: "tool_search_call", arguments: { query: "secret" } },
        },
      ];
      await NodeFSP.writeFile(path, lines.map((value) => `${JSON.stringify(value)}\n`).join(""));
      const result = await readTranscript(path, codexTranscripts, undefined, { place });
      expect(ofType(result!.records, "usage-tool").map((fact) => fact.tool)).toEqual([
        "tool_search",
      ]);
      expect(summed(ofType(result!.records, "usage-turn"), () => "all")).toEqual({
        all: { turns: 1, toolCalls: 1 },
      });
      expect(findCanary(result!.records, ["secret"])).toEqual([]);
    });

    it.each([
      ["tokens and compactions", SESSION, 3],
      ["turns, tools and limits", TURNS, 2],
    ])("gives the same %s and State when it resumes after any line", async (_, session, steps) => {
      const lines = session.map((value) => `${JSON.stringify(value)}\n`);
      const path = NodePath.join(dir, "rollout.jsonl");
      await NodeFSP.writeFile(path, lines.join(""));
      const whole = await readTranscript(path, codexTranscripts, undefined, { place });
      expect(usageOf(whole!.records)).toHaveLength(steps);
      for (let split = 1; split < lines.length; split++) {
        await NodeFSP.writeFile(path, lines.slice(0, split).join(""));
        const first = await readTranscript(path, codexTranscripts, undefined, { place });
        await NodeFSP.appendFile(path, lines.slice(split).join(""));
        const saved = JSON.parse(JSON.stringify(first!.position)) as ReadPosition;
        const second = await readTranscript(path, codexTranscripts, saved, { place });
        expect(second!.resumed, `split ${split}`).toBe(true);
        expect([...first!.records, ...second!.records], `split ${split}`).toEqual(whole!.records);
        expect(second!.position, `split ${split}`).toEqual(whole!.position);
      }
    });
  });
});

describe("codex settings", () => {
  const settings = (config?: string) =>
    codex.machine!.settings!(
      memoryFiles(config === undefined ? {} : { "~/.codex/config.toml": config }),
    );

  it("records Codex's 32 KiB AGENTS.md limit when config.toml sets none", async () => {
    expect(await settings()).toEqual({ docMaxBytes: 32_768 });
    expect(await settings('model = "gpt-6"\n')).toEqual({ docMaxBytes: 32_768 });
  });

  it("reads the AGENTS.md limit and the auto-compact limit, and no other value", async () => {
    const config = [
      'model = "gpt-6"',
      "project_doc_max_bytes = 65_536 # bigger docs",
      "model_auto_compact_token_limit = 200000",
      'api_key = "SECRET-1"',
      "[mcp_servers.x]",
      'env = { TOKEN = "SECRET-2" }',
    ].join("\n");
    const read = await settings(config);
    expect(read).toEqual({ docMaxBytes: 65_536, autoCompactWindow: 200_000 });
    expect(findCanary(read, ["SECRET", "gpt-6"])).toEqual([]);
  });

  it("reads the limits only at the top of the file, as whole numbers", () => {
    const read = (source: string) => {
      const { projectDocMaxBytes, autoCompactTokenLimit } = readCodexConfig(source);
      return { projectDocMaxBytes, autoCompactTokenLimit };
    };
    expect(read("[profiles.big]\nproject_doc_max_bytes = 9\n")).toEqual({});
    expect(read('project_doc_max_bytes = "9"\nmodel_auto_compact_token_limit = 1.5\n')).toEqual({});
    expect(read('note = """\nproject_doc_max_bytes = 9\n"""\n')).toEqual({});
    expect(read("# project_doc_max_bytes = 9\n")).toEqual({});
    expect(read("  project_doc_max_bytes=+9\n")).toEqual({ projectDocMaxBytes: 9 });
  });
});

describe("codex fast-path parity", () => {
  it("matches full parse across 10k turns including short/long calls, compactions, resets and limits", () => {
    const makeLineBytes = (str: string) => {
      const bytes = Buffer.from(str, "utf8");
      return {
        bytes,
        length: bytes.length,
        includes: (needle: string) => bytes.includes(needle),
        slice: (start?: number, end?: number) => bytes.subarray(start, end).toString("utf8"),
        decode: () => str,
      };
    };

    const rawLines: string[] = [
      JSON.stringify(meta({ git: { repository_url: "https://github.com/acme/app.git" } })),
      JSON.stringify({
        timestamp: at("09:59:01"),
        type: "world_state",
        payload: {
          state: {
            host_skills: {
              body: "- `r1` = `/home/u/.codex/skills`\n- deploy: Deploy (file: r1/deploy/SKILL.md)\n",
            },
            tools: { mcp__gh: "GitHub" },
          },
        },
      }),
    ];
    const bigArg = "x".repeat(2200);
    const startMs = Date.parse(at("10:00:00"));
    let totalIn = 0;
    let totalOut = 0;
    for (let i = 0; i < 10_000; i += 1) {
      const iso = new Date(startMs + i * 2000).toISOString();
      const startedAt = Math.floor((startMs + i * 2000) / 1000);
      rawLines.push(
        JSON.stringify({
          timestamp: iso,
          type: "turn_context",
          payload: { model: i % 500 === 0 ? "gpt-6-mini" : "gpt-6" },
        }),
        JSON.stringify({
          timestamp: iso,
          type: "event_msg",
          payload: { type: "task_started", turn_id: `t-${i}`, started_at: startedAt },
        }),
        JSON.stringify({
          timestamp: iso,
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: `c-${i}`,
            name: i % 200 === 0 ? "mcp__gh__list" : "read_file",
            arguments:
              i % 500 === 0
                ? '{"path":"/home/u/.codex/skills/deploy/SKILL.md"}'
                : i % 50 === 0
                  ? JSON.stringify({ path: bigArg })
                  : '{"path":"README.md"}',
          },
        }),
      );
      // Periodically reset totals downward to exercise lazy last_token_usage fallback.
      if (i > 0 && i % 2500 === 0) {
        totalIn = 50;
        totalOut = 10;
      } else {
        totalIn += 100;
        totalOut += 20;
      }
      const primaryPct = i % 1000 === 0 ? 100 : 20;
      const secondaryPct = i % 1000 === 500 ? 100 : 30;
      rawLines.push(
        JSON.stringify({
          timestamp: iso,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: usage(totalIn, Math.floor(totalIn / 2), totalOut, 5),
              last_token_usage: usage(100, 50, 20, 5),
              model_context_window: 200_000,
            },
            rate_limits: {
              limit_id: "codex",
              primary: window(primaryPct, 300, iso),
              secondary: window(secondaryPct, 10080, iso),
              ...(primaryPct === 100 || secondaryPct === 100
                ? { rate_limit_reached_type: "primary" }
                : {}),
            },
          },
        }),
        // Repeated unchanged totals
        JSON.stringify({
          timestamp: iso,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: usage(totalIn, Math.floor(totalIn / 2), totalOut, 5),
              last_token_usage: usage(100, 50, 20, 5),
            },
          },
        }),
      );
      if (i % 3333 === 0) {
        rawLines.push(JSON.stringify(compacted("10:00:00")));
      }
    }

    const fastState = codexTranscripts.initial();
    const slowState = codexTranscripts.initial();
    const fastFacts: Fact[] = [];
    const slowFacts: Fact[] = [];
    for (const raw of rawLines) {
      const lb = makeLineBytes(raw);
      if (!codexTranscripts.skip!(lb, fastState)) {
        const quick = codexTranscripts.quick!(lb, fastState);
        fastFacts.push(
          ...(quick !== undefined ? quick : codexTranscripts.parse(raw, fastState, place)),
        );
      }
      slowFacts.push(...codexTranscripts.parse(raw, slowState, place));
    }
    expect(fastFacts).toEqual(slowFacts);
    expect(fastState).toEqual(slowState);
  });
});
