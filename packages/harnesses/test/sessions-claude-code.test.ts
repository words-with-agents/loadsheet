import { describe, expect, it } from "vite-plus/test";
import { readClaudeCodeSession, sumUsage } from "../src/sessions.ts";

const jsonl = (...lines: unknown[]) =>
  `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`;

const base = { sessionId: "claude-1", cwd: "/work/app", version: "2.1.0" };
const usage = {
  input_tokens: 10,
  cache_read_input_tokens: 500,
  cache_creation_input_tokens: 90,
  output_tokens: 40,
};

const transcript = jsonl(
  { ...base, type: "summary", summary: "Health route" },
  {
    ...base,
    type: "user",
    timestamp: "2026-11-01T10:00:00.000Z",
    message: { role: "user", content: "Add a health route." },
  },
  {
    ...base,
    type: "user",
    isMeta: true,
    timestamp: "2026-11-01T10:00:00.100Z",
    message: { role: "user", content: "<command-name>/init</command-name>" },
  },
  {
    ...base,
    type: "assistant",
    timestamp: "2026-11-01T10:00:01.000Z",
    message: {
      id: "msg-1",
      model: "claude-opus-5-5",
      content: [{ type: "thinking", thinking: "Check the routes." }],
      usage,
    },
  },
  {
    ...base,
    type: "assistant",
    timestamp: "2026-11-01T10:00:01.100Z",
    message: {
      id: "msg-1",
      model: "claude-opus-5-5",
      content: [{ type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "ls server" } }],
      usage,
    },
  },
  {
    ...base,
    type: "user",
    timestamp: "2026-11-01T10:00:02.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tu-bash", content: "api" }],
    },
    toolUseResult: { stdout: "api", stderr: "" },
  },
  {
    ...base,
    type: "assistant",
    timestamp: "2026-11-01T10:00:03.000Z",
    message: {
      id: "msg-2",
      model: "claude-opus-5-5",
      content: [{ type: "tool_use", id: "tu-fail", name: "Read", input: { file_path: "/nope" } }],
      usage: { input_tokens: 5, output_tokens: 30 },
    },
  },
  {
    ...base,
    type: "user",
    timestamp: "2026-11-01T10:00:04.000Z",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tu-fail", content: "Not found", is_error: true },
      ],
    },
  },
  {
    ...base,
    type: "assistant",
    timestamp: "2026-11-01T10:00:07.000Z",
    message: {
      id: "msg-4",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "Added /health." }],
      usage: { input_tokens: 5, output_tokens: 10 },
    },
  },
  '{"type":"assistant","partial',
);

describe("readClaudeCodeSession", () => {
  const session = readClaudeCodeSession(transcript);

  it("reads consecutive UTC instants, offsets and sub-millisecond fractions in file order", () => {
    const timestamps = [
      "2026-11-01T23:59:58.002Z",
      "2026-11-01T23:59:59.987Z",
      "2026-11-01T23:59:59.98xZ",
      "2026-11-02T00:00:00.000Z",
      "2026-11-02T00:00:00.123456789Z",
      "2026-11-02T02:00:01+02:00",
      "2026-11-02T00:00:02Z",
    ];
    const lines = timestamps.map((timestamp) => ({
      type: "user",
      timestamp,
      message: { content: "Go." },
    }));
    const read = readClaudeCodeSession(jsonl(...lines));
    const midnight = Date.UTC(2026, 10, 2);
    expect(read.steps.map((step) => step.at)).toEqual([
      midnight - 1998,
      midnight - 13,
      undefined,
      midnight,
      midnight + 123,
      midnight + 1000,
      midnight + 2000,
    ]);
  });

  it("uses the last usage and conversation for each request and clears a recovered error", () => {
    const first = {
      type: "assistant",
      isSidechain: true,
      agentId: "child",
      message: {
        id: "m",
        model: "first",
        usage: { ...usage, output_tokens_details: { thinking_tokens: 7 } },
      },
    };
    const refusal = { type: "assistant", message: { stop_reason: "refusal" } };
    const reply = {
      type: "assistant",
      message: { id: "m", model: "last", usage: { output_tokens: 3 } },
    };
    expect(readClaudeCodeSession(jsonl(refusal, first)).error).toEqual({ kind: "refused" });
    const read = readClaudeCodeSession(jsonl(refusal, first, reply));
    expect(read).not.toHaveProperty("error");
    expect(read.usage).toStrictEqual([
      {
        model: "last",
        thread: "main",
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 3,
        reasoning: 0,
      },
    ]);
  });

  it("reads the metadata, times and unread lines, and leaves the answer unset", () => {
    expect(session).toMatchObject({
      harness: "claude-code",
      id: "claude-1",
      cwd: "/work/app",
      version: "2.1.0",
      thread: "main",
      models: ["claude-opus-5-5"],
      startedAt: Date.parse("2026-11-01T10:00:00.000Z"),
      endedAt: Date.parse("2026-11-01T10:00:07.000Z"),
      unreadLines: 1,
    });
    expect(session.answer).toBeUndefined();
    expect(session.error).toBeUndefined();
  });

  it("keeps prompts, reasoning, replies and tool calls as recorded, in order, without meta lines", () => {
    expect(
      session.steps.map((step) => [step.type, "text" in step ? step.text : step.name]),
    ).toEqual([
      ["user", "Add a health route."],
      ["reasoning", "Check the routes."],
      ["tool", "Bash"],
      ["tool", "Read"],
      ["assistant", "Added /health."],
    ]);
    expect(session.steps[2]).toMatchObject({
      id: "tu-bash",
      input: { command: "ls server" },
      output: "api",
      details: { stdout: "api", stderr: "" },
      endedAt: Date.parse("2026-11-01T10:00:02.000Z"),
    });
    expect(session.steps[3]).toMatchObject({ output: "Not found", failed: true });
  });

  it("counts a request once, with cache reads and writes apart from input", () => {
    expect(sumUsage(session.usage)).toEqual({
      input: 20,
      cacheRead: 500,
      cacheWrite: 90,
      output: 80,
      reasoning: 0,
    });
  });

  it("keeps delivered queued prompts in file order and ignores queue operations and notifications", () => {
    const delivery = (prompt: unknown, commandMode = "prompt") => ({
      ...base,
      type: "attachment",
      attachment: { type: "queued_command", prompt, commandMode },
    });
    const lines = [
      { ...base, type: "user", message: { content: "Start." } },
      { ...base, type: "user", message: { content: "[Request interrupted by user]" } },
      { ...base, type: "queue-operation", operation: "enqueue", content: "Never delivered." },
      delivery("Task complete.", "task-notification"),
      delivery("<task-notification>Task complete.</task-notification>"),
      delivery(undefined),
    ];
    expect(readClaudeCodeSession(jsonl(...lines)).error).toEqual({ kind: "aborted" });
    const read = readClaudeCodeSession(
      jsonl(
        ...lines,
        delivery("Try again."),
        delivery([
          { type: "text", text: "Use this image." },
          { type: "image" },
          { type: "text", text: "Describe it in one sentence." },
        ]),
      ),
    );
    expect(read.steps).toEqual([
      { type: "user", thread: "main", text: "Start." },
      { type: "user", thread: "main", text: "Try again." },
      { type: "user", thread: "main", text: "Use this image.\nDescribe it in one sentence." },
    ]);
    expect(read.error).toBeUndefined();
  });

  it("clears an interrupted turn on image-only queued delivery without emitting a text step", () => {
    const read = readClaudeCodeSession(
      jsonl(
        { ...base, type: "user", message: { content: "[Request interrupted by user]" } },
        {
          ...base,
          type: "attachment",
          attachment: {
            type: "queued_command",
            prompt: [{ type: "image" }],
            commandMode: "prompt",
          },
        },
      ),
    );
    expect(read.error).toBeUndefined();
    expect(read.steps).toEqual([]);
  });

  it("preserves every text block of a user prompt", () => {
    const read = readClaudeCodeSession(
      jsonl({
        ...base,
        type: "user",
        message: {
          content: [
            { type: "text", text: "First." },
            { type: "text", text: "Second." },
          ],
        },
      }),
    );
    expect(read.steps).toEqual([{ type: "user", thread: "main", text: "First.\nSecond." }]);
  });

  it("excludes marked branch copies from steps and usage", () => {
    const copied = (uuid: string) => ({
      ...base,
      uuid,
      forkedFrom: { sessionId: "parent", uuid },
    });
    const read = readClaudeCodeSession(
      jsonl(
        { ...copied("u"), type: "user", message: { content: "Parent prompt." } },
        {
          ...copied("a"),
          type: "assistant",
          message: {
            id: "parent-request",
            model: "claude-haiku-5",
            content: [{ type: "text", text: "Parent reply." }],
            usage: { input_tokens: 100 },
          },
        },
        { ...base, type: "user", message: { content: "Branch prompt." } },
        {
          ...base,
          type: "assistant",
          message: {
            id: "branch-request",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "Branch reply." }],
            usage: { input_tokens: 3 },
          },
        },
      ),
    );
    expect(read.steps).toEqual([
      { type: "user", thread: "main", text: "Branch prompt." },
      { type: "assistant", thread: "main", id: "branch-request", text: "Branch reply." },
    ]);
    expect(read.models).toEqual(["claude-opus-5-5"]);
    expect(sumUsage(read.usage).input).toBe(3);
  });

  it("keeps per-tool output without assigning ambiguous structured results", () => {
    const read = readClaudeCodeSession(
      jsonl(
        {
          ...base,
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "bash", name: "Bash" },
              { type: "tool_use", id: "agent", name: "Agent" },
            ],
          },
        },
        {
          ...base,
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "bash", content: "ok" },
              { type: "tool_result", tool_use_id: "agent", content: "done" },
            ],
          },
          toolUseResult: { status: "completed", agentId: "child" },
        },
      ),
    );
    expect(read.steps).toMatchObject([
      { id: "bash", output: "ok" },
      { id: "agent", output: "done" },
    ]);
    for (const step of read.steps) expect(step).not.toHaveProperty("details");
  });

  it("reads a refusal, an API error and a stopped turn as the last turn's error", () => {
    const last = (...lines: unknown[]) => readClaudeCodeSession(jsonl(...lines)).error;
    const prompt = { ...base, type: "user", message: { role: "user", content: "go" } };
    expect(
      last(prompt, {
        ...base,
        type: "assistant",
        message: { id: "m", model: "claude-opus-5-5", stop_reason: "refusal", content: [] },
      }),
    ).toEqual({ kind: "refused" });
    expect(
      last(prompt, {
        ...base,
        type: "assistant",
        isApiErrorMessage: true,
        message: { model: "<synthetic>", content: [{ type: "text", text: "Overloaded" }] },
      }),
    ).toEqual({ kind: "error", message: "Overloaded" });
    expect(
      last(prompt, {
        ...base,
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: "[Request interrupted by user]" }],
        },
      }),
    ).toEqual({ kind: "aborted" });
    expect(
      last(prompt, { ...base, type: "user", message: { role: "user", content: "again" } }),
    ).toBeUndefined();
  });

  it("keeps a subagent's lines as steps and its usage under the subagent", () => {
    const read = readClaudeCodeSession(
      jsonl(
        { ...base, type: "user", message: { role: "user", content: "go" } },
        {
          ...base,
          type: "assistant",
          message: {
            id: "m-main",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "Delegating." }],
            usage: { input_tokens: 1, output_tokens: 2 },
          },
        },
        {
          ...base,
          type: "assistant",
          isSidechain: true,
          agentId: "a1",
          message: {
            id: "m-side",
            model: "claude-haiku-5",
            content: [{ type: "text", text: "Subagent text." }],
            usage: { input_tokens: 9, output_tokens: 8 },
          },
        },
      ),
    );
    expect(read.steps.map((step) => [step.thread, step.agent])).toEqual([
      ["main", undefined],
      ["main", undefined],
      ["subagent", "a1"],
    ]);
    expect(read.usage).toEqual([
      {
        model: "claude-opus-5-5",
        thread: "main",
        input: 1,
        cacheRead: 0,
        cacheWrite: 0,
        output: 2,
        reasoning: 0,
      },
      {
        model: "claude-haiku-5",
        thread: "subagent",
        agent: "a1",
        input: 9,
        cacheRead: 0,
        cacheWrite: 0,
        output: 8,
        reasoning: 0,
      },
    ]);
  });

  it("records every model and the usage of each", () => {
    const read = readClaudeCodeSession(
      jsonl(
        {
          ...base,
          type: "assistant",
          message: {
            id: "a",
            model: "claude-opus-5-5",
            content: [],
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        },
        {
          ...base,
          type: "assistant",
          message: {
            id: "b",
            model: "claude-sonnet-5-5",
            content: [],
            usage: { input_tokens: 2, output_tokens: 2 },
          },
        },
      ),
    );
    expect(read.models).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(read.usage.map((entry) => [entry.model, entry.input])).toEqual([
      ["claude-opus-5-5", 1],
      ["claude-sonnet-5-5", 2],
    ]);
  });

  it("keeps an interrupt over a synthetic notice that follows it", () => {
    const read = readClaudeCodeSession(
      jsonl(
        { ...base, type: "user", message: { role: "user", content: "go" } },
        {
          ...base,
          type: "user",
          message: {
            role: "user",
            content: [{ type: "text", text: "[Request interrupted by user]" }],
          },
        },
        {
          ...base,
          type: "assistant",
          message: {
            id: "n",
            model: "<synthetic>",
            content: [{ type: "text", text: "No response requested." }],
          },
        },
      ),
    );
    expect(read.error).toEqual({ kind: "aborted" });
    expect(read.steps.map((step) => step.type)).toEqual(["user"]);
  });

  it("marks the file a subagent's only when it holds no main conversation", () => {
    const side = {
      ...base,
      type: "assistant",
      isSidechain: true,
      agentId: "a1",
      message: { id: "s", model: "claude-opus-5-5", content: [] },
    };
    const prompt = { ...base, type: "user", message: { role: "user", content: "go" } };
    expect(readClaudeCodeSession(jsonl(side, prompt)).thread).toBe("main");
    expect(readClaudeCodeSession(jsonl(side)).thread).toBe("subagent");
  });

  it("handles CRLF, empty lines, malformed lines, large discarded records and 100 subagents", () => {
    const lines: string[] = [
      "",
      JSON.stringify({
        ...base,
        type: "progress",
        timestamp: "2026-11-01T09:59:59.000Z",
        data: { chunk: "x".repeat(4000) },
      }),
      "   \t",
      JSON.stringify({
        ...base,
        type: "user",
        timestamp: "2026-11-01T10:00:00.000Z",
        message: { role: "user", content: "Fan out." },
      }),
      '{"type":"assistant","truncated',
      "[1,2,3]",
      JSON.stringify({
        ...base,
        type: "attachment",
        timestamp: "2026-11-01T10:00:00.500Z",
        attachment: { type: "file_context", body: "y".repeat(4000) },
      }),
      JSON.stringify({
        ...base,
        forkedFrom: { sessionId: "parent", uuid: "f1" },
        type: "assistant",
        timestamp: "2026-11-01T09:00:00.000Z",
        message: {
          id: "forked-msg",
          model: "claude-haiku-5",
          content: [{ type: "text", text: "Copied." }],
          usage: { input_tokens: 999 },
        },
      }),
    ];
    for (let i = 0; i < 100; i += 1) {
      const agentId = `sub-${i}`;
      lines.push(
        JSON.stringify({
          ...base,
          type: "assistant",
          isSidechain: true,
          agentId,
          timestamp: `2026-11-01T10:01:${String(i % 60).padStart(2, "0")}.000Z`,
          message: {
            id: `msg-${i}`,
            model: "claude-haiku-5",
            content: [{ type: "tool_use", id: `call-${i}`, name: "Read", input: { i } }],
            usage: { input_tokens: 2, output_tokens: 3 },
          },
        }),
        JSON.stringify({
          ...base,
          type: "user",
          isSidechain: true,
          agentId,
          timestamp: `2026-11-01T10:02:${String(i % 60).padStart(2, "0")}.000Z`,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: `call-${i}`, content: `ok-${i}` }],
          },
          toolUseResult: { lines: i },
        }),
      );
    }
    lines.push(
      JSON.stringify({
        ...base,
        type: "file-history-snapshot",
        timestamp: "2026-11-01T10:05:00.000Z",
        snapshot: {},
      }),
    );

    const read = readClaudeCodeSession(`${lines.join("\r\n")}\r\n`);
    expect(read.id).toBe("claude-1");
    expect(read.cwd).toBe("/work/app");
    expect(read.version).toBe("2.1.0");
    expect(read.startedAt).toBe(Date.parse("2026-11-01T09:59:59.000Z"));
    expect(read.endedAt).toBe(Date.parse("2026-11-01T10:05:00.000Z"));
    expect(read.unreadLines).toBe(2);
    expect(read.models).toEqual(["claude-haiku-5"]);
    expect(read.steps).toHaveLength(101);
    expect(read.steps[1]).toMatchObject({
      type: "tool",
      id: "call-0",
      agent: "sub-0",
      output: "ok-0",
      details: { lines: 0 },
    });
    expect(read.usage).toHaveLength(100);
    expect(read.usage[0]?.agent).toBe("sub-0");
    expect(read.usage[99]?.agent).toBe("sub-99");
    expect(sumUsage(read.usage)).toEqual({
      input: 200,
      cacheRead: 0,
      cacheWrite: 0,
      output: 300,
      reasoning: 0,
    });
  });
});
