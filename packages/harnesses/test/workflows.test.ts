import { createHmac } from "node:crypto";
import { toolName } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import {
  analyzeWorkflow,
  sessionSteps,
  summarizeWorkflows,
  hostSteps,
  type Step,
  type Input,
} from "@loadsheet/harnesses/workflows";

const options: Input = {
  source: "gateway",
  at: Date.parse("2026-01-02T00:00:00Z"),
  runId: "private thread and run",
  hash: (text) => createHmac("sha256", "workspace").update(text).digest("hex"),
  trusted: (server, tool) =>
    ["drop.publish", "drop.read_file", "everyplace.search", "everyplace.describe"].includes(
      `${server}.${tool}`,
    ),
  steps: [],
};
const publish: Step = { server: "drop", tool: "publish", status: "success" };
const analyze = (steps: Step[], overrides: Partial<Input> = {}) =>
  analyzeWorkflow({ ...options, steps, ...overrides });
const rows = (steps: Step[], overrides: Partial<Input> = {}) =>
  summarizeWorkflows([analyze(steps, overrides)]);

describe("one caller's workflow", () => {
  it("checks the tool alphabet and leading character before consulting the catalog", () => {
    const names = ["", "a".repeat(64), "a".repeat(65), "café", "a\n"];
    for (let code = 0; code < 128; code++) {
      const char = String.fromCharCode(code);
      names.push(char, "A" + char);
    }
    const checked: string[] = [];
    const run = analyze(
      names.map((tool) => ({ ...publish, tool })),
      {
        trusted: (_, tool) => {
          checked.push(tool);
          return true;
        },
      },
    );
    const valid = (name: string) => /^[A-Za-z0-9]/u.test(name) && toolName(name) === name;
    expect(checked).toEqual(names.filter(valid));
    expect(run.attempts.map(({ tool }) => tool)).toEqual(
      names.map((name) => (valid(name) ? name : "unknown")),
    );
  });
  it("hashes escaped ids and numeric positions as JSON pairs", () => {
    const ids = ["", "0", 'a"b\\c\n', "\ud800", undefined];
    const run = analyze(
      ids.map((id) => ({ ...publish, id })),
      {
        hash: (text) => text,
        runId: 'run"\n',
      },
    );
    expect(run.attempts.map(({ key }) => key)).toEqual(
      ids.map((id, index) => JSON.stringify([run.key, id || index])),
    );
  });
  it("counts dispatched steps, skipped steps and later success once per known tool and run", () => {
    const run = analyze(
      [
        { ...publish, status: "failure", durationMs: 42, errorClass: "transport" },
        { ...publish, status: "skipped" },
        { ...publish, clientStatus: "failure", durationMs: 8 },
        { ...publish, status: "unknown" },
      ],
      { prompt: "Please publish this private page." },
    );
    expect(run.day).toBe("2026-01-02");
    expect(run.attempts[2]?.clientStatus).toBe("failure");
    expect(summarizeWorkflows([run, run])).toEqual([
      {
        source: "gateway",
        actor: "user",
        intent: "publish",
        server: "drop",
        tool: "publish",
        runs: 1,
        attempts: 3,
        failures: 1,
        failedRuns: 1,
        recoveredRuns: 1,
        unknown: 1,
        skipped: 1,
        repeatedRuns: 1,
        confirmed: 0,
        pending: 0,
        unattributed: 0,
        emptySearches: 0,
        toolErrors: 0,
        transportErrors: 1,
        durationMs: 50,
      },
    ]);
    expect(JSON.stringify(run)).not.toContain("private");
  });
  it("replaces a revised run, without joining two sources or guessing a retry", () => {
    const unanswered = analyze([{ ...publish, status: "unknown" }]);
    const answered = analyze([publish]);
    expect(answered.key).toBe(unanswered.key);
    expect(answered.attempts[0]?.key).toBe(unanswered.attempts[0]?.key);
    const other = analyze([publish], { source: "host" });
    expect(other.key).not.toBe(answered.key);
    expect(summarizeWorkflows([unanswered, answered, other])).toMatchObject([
      { attempts: 1, unknown: 0 },
      { attempts: 1, unknown: 0 },
    ]);
    const orphan = rows([{ ...publish, status: "failure" }, publish], {
      runId: undefined,
      eventId: "opaque",
    });
    expect(orphan).toMatchObject([
      { unattributed: 1, attempts: 2, recoveredRuns: 0, repeatedRuns: 0 },
    ]);
    expect(() => analyze([publish], { runId: undefined })).toThrow();
  });
  it("keeps a prompt without a tool and abstains on ambiguous requests", () => {
    expect(rows([], { prompt: "Lee y publica este documento" })).toMatchObject([
      { intent: "unknown", actor: "user", tool: "unknown", attempts: 0, runs: 1 },
    ]);
    expect(analyze([], { prompt: "Limpia el disco" }).intent).toBe("cleanup");
    expect(analyze([], { actor: "automation" }).actor).toBe("automation");
    expect(analyze([], { prompt: "Do not publish this" }).intent).toBe("unknown");
    expect(
      rows(
        ["empty", "success"].map(
          (status) => ({ server: "everyplace", tool: "search", status }) as Step,
        ),
      ),
    ).toMatchObject([{ attempts: 0, emptySearches: 1 }]);
  });
  it.each(["search", "describe"])("counts explicit gateway %s failures", (tool) => {
    expect(rows([{ server: "everyplace", tool, status: "failure" }])).toMatchObject([
      { attempts: 1, failures: 1, failedRuns: 1 },
    ]);
  });
  it("drops arbitrary labels, free text and identifiers, never joining unknown tools", () => {
    const run = analyze([
      {
        server: "drop",
        tool: "private",
        status: "failure",
        id: "private",
        output: { error: "private" },
      },
      {
        server: "private",
        tool: "publish",
        status: "success",
        output: { id: "private", version: 1 },
      },
    ]);
    const summary = summarizeWorkflows([run]);
    expect(summary).toMatchObject([
      {
        server: "unknown",
        tool: "unknown",
        attempts: 2,
        confirmed: 0,
        recoveredRuns: 0,
        repeatedRuns: 0,
      },
    ]);
    expect(JSON.stringify({ run, summary })).not.toContain("private");
    expect(
      analyze([{ ...publish, tool: "private/path" }], { trusted: () => true }).attempts[0]?.tool,
    ).toBe("unknown");
  });
});

describe("evidence from structured results", () => {
  const name = "tools.drop.publish";
  const executor = (toolCalls: unknown[], value?: unknown) =>
    hostSteps(
      {
        toolName: "mcp__executor__execute",
        input: { code: "throw new Error()" },
        output: JSON.stringify({ structuredContent: { execution: { toolCalls, value } } }),
      },
      "completed",
    );
  const receipt = { id: "private", version: 2 };
  it("only splits MCP names at a nonempty server and tool", () => {
    const longest = "a".repeat(128);
    const names = [
      "Read",
      "mcp____get",
      "mcp__a__",
      "mcp__x.y__get",
      "mcp__ü__get",
      "mcp__a__\nget",
      "mcp__a__\rget",
      "mcp__a__\u2028get",
      "mcp__a__\u2029get",
      `mcp__${longest}a__get`,
      `mcp__${longest}__get`,
      "mcp___B-9__read__more",
    ];
    const content = names.map((name) => ({ type: "tool_use", name }));
    expect(sessionSteps([{ type: "assistant", message: { content } }])).toStrictEqual([
      { server: longest, tool: "get", status: "unknown" },
      { server: "_B-9", tool: "read__more", status: "unknown" },
    ]);
  });
  it("uses only the final result for a repeated call and keeps its output private", () => {
    const call = { type: "tool_use", name: "mcp__drop__publish", id: "a" };
    const result = (content: unknown) => ({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "a", content }] },
    });
    const steps = sessionSteps([
      { type: "assistant", message: { content: [call] } },
      result(receipt),
      result({ uploadUrl: "private" }),
    ]);
    expect(steps).toStrictEqual([{ ...publish, delivery: "pending" }]);
  });
  it("uses the inner results alone and ignores submitted code and unexecuted inputs", () => {
    const result = executor(
      [{ name, outcome: "failure", durationMs: 5 }, { name, outcome: "success" }, { name }],
      { path: name, value: receipt },
    );
    expect(rows(result, { source: "executor" })).toMatchObject([
      {
        attempts: 3,
        failures: 1,
        toolErrors: 1,
        unknown: 1,
        recoveredRuns: 1,
        durationMs: 5,
        confirmed: 0,
      },
    ]);
    expect(executor([])).toEqual([]);
    expect(
      hostSteps({ toolName: "everyplace.call", input: { path: "drop.publish" } }, "failed"),
    ).toEqual([]);
  });
  it("requires a single matching successful receipt with no pending uploads", () => {
    const proof = (data: unknown, path = name) =>
      rows(
        executor([{ name, outcome: "success" }], { path, value: { structuredContent: data } }),
      )[0];
    expect(proof(receipt)).toMatchObject({ confirmed: 1, pending: 0 });
    expect(proof(receipt, "tools.other.publish")?.confirmed).toBe(0);
    expect(proof({ uploadUrl: "private" })).toMatchObject({ confirmed: 0, pending: 1 });
    expect(proof({ ...receipt, images: [{ uploadUrl: "private" }] })).toMatchObject({
      confirmed: 0,
      pending: 1,
    });
    expect(proof({ version: 2 })?.confirmed).toBe(0);
    expect(
      rows(
        hostSteps(
          { toolName: "mcp__drop__publish", output: { structuredContent: receipt } },
          "completed",
        ),
      ),
    ).toMatchObject([{ confirmed: 1 }]);
  });
  it("pairs Claude tool results by id and keeps unanswered calls unknown", () => {
    const call = (id: string) => ({ type: "tool_use", id, name: "mcp__drop__publish" });
    const result = sessionSteps([
      { type: "assistant", message: { content: [call("a"), call("b"), call("c")] } },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "b", is_error: true }] },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "a", content: "private" }] },
      },
    ]);
    expect(rows(result, { source: "claude" })).toMatchObject([
      { attempts: 3, failures: 1, unknown: 1, recoveredRuns: 0 },
    ]);
  });
  it("attributes unanswered flat Codex calls with known servers or structured begin records", () => {
    const call = {
      type: "response_item",
      payload: { type: "function_call", name: "mcp__my__server__read", call_id: "a" },
    };
    const begin = {
      type: "event_msg",
      payload: {
        type: "mcp_tool_call_begin",
        invocation: { server: "my__server", tool: "read" },
        call_id: "a",
      },
    };
    const expected = [{ server: "my__server", tool: "read", status: "unknown" }];
    expect(sessionSteps([call], new Set(["my", "my__server"]))).toEqual(expected);
    expect(sessionSteps([call, begin])).toEqual(expected);
  });
  it("uses Codex execution evidence once across call, output and completion formats", () => {
    const event = (payload: unknown) => ({ type: "event_msg", payload });
    const invocation = { server: "drop", tool: "publish" };
    const steps = sessionSteps([
      {
        type: "response_item",
        payload: { type: "function_call", name: "publish", namespace: "mcp__drop", call_id: "a" },
      },
      event({ type: "mcp_tool_call_begin", invocation, call_id: "a" }),
      event({ type: "mcp_tool_call_end", invocation, call_id: "a", result: { Err: "private" } }),
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "a", output: "private" },
      },
      event({
        type: "item_completed",
        item: {
          type: "McpToolCall",
          ...invocation,
          id: "b",
          status: "completed",
          result: { structuredContent: receipt },
        },
      }),
    ]);
    expect(rows(steps, { source: "codex" })).toMatchObject([
      { attempts: 2, transportErrors: 1, recoveredRuns: 1, confirmed: 1 },
    ]);
  });

  it("handles plain text, large JSON with and without error keys, executor batches and drop publish receipts in sessionSteps", () => {
    const bigPayload = JSON.stringify({
      ok: true,
      items: Array.from({ length: 50 }, (_, i) => ({ id: i, text: "payload".repeat(20) })),
    });
    const steps = sessionSteps([
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "plain", name: "mcp__github__get_issue" },
            { type: "tool_use", id: "ok-json", name: "mcp__github__list_issues" },
            { type: "tool_use", id: "err-camel", name: "mcp__github__create_issue" },
            { type: "tool_use", id: "err-snake", name: "mcp__github__close_issue" },
            { type: "tool_use", id: "override-ok", name: "mcp__github__update_issue" },
            { type: "tool_use", id: "fallback-err", name: "mcp__github__delete_issue" },
            { type: "tool_use", id: "drop-ok", name: "mcp__quiver-drop__publish" },
            { type: "tool_use", id: "drop-pending", name: "mcp__drop__publish" },
            { type: "tool_use", id: "exec", name: "mcp__executor__execute" },
            { type: "tool_use", id: "exec-err", name: "mcp__executor__call" },
            { type: "tool_use", id: "dropped", name: "mcp__everyplace__search" },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "plain", content: "Plain text output" },
            { type: "tool_result", tool_use_id: "ok-json", content: bigPayload },
            {
              type: "tool_result",
              tool_use_id: "err-camel",
              content: JSON.stringify({ isError: true, detail: "boom" }),
            },
            {
              type: "tool_result",
              tool_use_id: "err-snake",
              content: JSON.stringify({ is_error: true, detail: "boom" }),
            },
            { type: "tool_result", tool_use_id: "dropped", content: bigPayload },
          ],
        },
      },
      {
        type: "user",
        toolUseResult: JSON.stringify({ ok: true }),
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "override-ok",
              content: JSON.stringify({ isError: true }),
            },
          ],
        },
      },
      {
        type: "user",
        toolUseResult: "not json",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "fallback-err",
              content: JSON.stringify({ isError: true }),
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "drop-ok",
              content: JSON.stringify({ structuredContent: receipt }),
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "drop-pending",
              content: JSON.stringify({ uploadUrl: "https://upload.example" }),
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "exec",
              content: JSON.stringify({
                structuredContent: {
                  execution: {
                    toolCalls: [{ name, outcome: "success", durationMs: 7 }],
                    value: { path: name, value: receipt },
                  },
                },
              }),
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "exec-err",
              is_error: true,
              content: JSON.stringify({
                structuredContent: {
                  execution: {
                    toolCalls: [{ name: "tools.github.read", outcome: "failure", durationMs: 4 }],
                  },
                },
              }),
            },
          ],
        },
      },
    ]);
    expect(steps).toEqual([
      { server: "github", tool: "get_issue", status: "success" },
      { server: "github", tool: "list_issues", status: "success" },
      { server: "github", tool: "create_issue", status: "failure" },
      { server: "github", tool: "close_issue", status: "failure" },
      { server: "github", tool: "update_issue", status: "success" },
      { server: "github", tool: "delete_issue", status: "failure" },
      { server: "quiver-drop", tool: "publish", status: "success", delivery: "confirmed" },
      { server: "drop", tool: "publish", status: "success", delivery: "pending" },
      { server: "drop", tool: "publish", status: "success", durationMs: 7, delivery: "confirmed" },
      { server: "github", tool: "read", status: "failure", durationMs: 4 },
    ]);
  });

  it("ignores non-object strings and JSON arrays containing error keys in hostSteps and sessionSteps", () => {
    const plainWithKey =
      'Docs say tools return {"isError": true} or {"is_error": true} on failure.';
    const arrayWithKey = JSON.stringify([{ isError: true, is_error: true }]);
    const paddedObject = ' \n\t{"isError": true}\r\n ';
    const malformedObject = '{"isError": true';

    expect(hostSteps({ toolName: "mcp__github__get", output: plainWithKey }, "completed")).toEqual([
      { server: "github", tool: "get", status: "success" },
    ]);
    expect(hostSteps({ toolName: "mcp__github__get", output: arrayWithKey }, "completed")).toEqual([
      { server: "github", tool: "get", status: "success" },
    ]);
    expect(hostSteps({ toolName: "mcp__github__get", output: paddedObject }, "completed")).toEqual([
      { server: "github", tool: "get", status: "failure" },
    ]);
    expect(
      hostSteps({ toolName: "mcp__github__get", output: malformedObject }, "completed"),
    ).toEqual([{ server: "github", tool: "get", status: "success" }]);

    const steps = sessionSteps([
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "plain", name: "mcp__github__a" },
            { type: "tool_use", id: "arr", name: "mcp__github__b" },
            { type: "tool_use", id: "arr-fallback", name: "mcp__github__c" },
            { type: "tool_use", id: "padded", name: "mcp__github__d" },
          ],
        },
      },
      {
        type: "user",
        toolUseResult: plainWithKey,
        message: {
          content: [{ type: "tool_result", tool_use_id: "plain", content: plainWithKey }],
        },
      },
      {
        type: "user",
        toolUseResult: arrayWithKey,
        message: { content: [{ type: "tool_result", tool_use_id: "arr", content: arrayWithKey }] },
      },
      {
        type: "user",
        toolUseResult: arrayWithKey,
        message: {
          content: [{ type: "tool_result", tool_use_id: "arr-fallback", content: paddedObject }],
        },
      },
      {
        type: "user",
        toolUseResult: paddedObject,
        message: { content: [{ type: "tool_result", tool_use_id: "padded", content: "ok" }] },
      },
    ]);
    expect(steps).toEqual([
      { server: "github", tool: "a", status: "success" },
      { server: "github", tool: "b", status: "success" },
      { server: "github", tool: "c", status: "failure" },
      { server: "github", tool: "d", status: "failure" },
    ]);
  });
});
