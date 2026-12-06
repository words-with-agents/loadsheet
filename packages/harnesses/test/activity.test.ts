import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findCanary } from "@loadsheet/fixtures";
import { foldFacts, threadHash, type Fact, type Place } from "@loadsheet/kit";
import { readTranscript, scanMachine } from "@loadsheet/kit/node";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { claudeCode, claudeTranscripts, codex, codexTranscripts } from "../src/index.ts";

const place: Place = { home: "/home/jo", env: {} };
const SESSION_ID = "0b6f2d3e-secret-session";
const at = (iso: string) => Date.parse(iso) / 1000;
const footer = (id: string) =>
  `agentId: ${id} (for resuming to continue this agent's work if needed)\n<usage>total_tokens: 123\ntool_uses: 2\nduration_ms: 450\n</usage>`;
const sendMessageFooter = (id: string) =>
  `agentId: ${id} (use SendMessage with to: '${id}', summary: '<5-10 word recap>' to continue this agent)\n<usage>subagent_tokens: 123\ntool_uses: 2\nduration_ms: 450\n</usage>`;
const launch = (id: string, notice = "") =>
  `Async agent launched successfully.${notice}\nagentId: ${id} (internal ID - do not mention to user. Keep for later.)\noutput_file: /home/jo/private-launch.jsonl`;

let dir: string;
beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-activity-"));
});
afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

const read = async (
  lines: unknown[],
  format: typeof claudeTranscripts | typeof codexTranscripts,
): Promise<Fact[]> => {
  const path = NodePath.join(dir, "transcript.jsonl");
  await NodeFSP.writeFile(path, lines.map((value) => `${JSON.stringify(value)}\n`).join(""));
  const result = await readTranscript(path, format as typeof claudeTranscripts, undefined, {
    place,
  });
  return result!.records;
};

const writeTranscript = (path: string, lines: unknown[]) =>
  NodeFSP.writeFile(path, lines.map((value) => `${JSON.stringify(value)}\n`).join(""));

const scan = (harness: typeof claudeCode | typeof codex, time: string, usageDays?: number) =>
  scanMachine({
    harnesses: [harness],
    place: { home: dir, env: {} },
    cacheDir: NodePath.join(dir, "cache"),
    days: 1,
    ...(usageDays === undefined ? {} : { usageDays }),
    tool: "loadsheet@test",
    now: new Date(time),
  });

describe("Claude Code activity", () => {
  const line = (value: Record<string, unknown>) => ({
    entrypoint: "cli",
    version: "2.1.0",
    cwd: "/home/jo/work/app",
    sessionId: SESSION_ID,
    ...value,
  });
  const reply = (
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
  const prompt = line({
    type: "user",
    timestamp: "2026-03-02T10:00:00Z",
    message: { role: "user", content: "hi" },
  });
  const call = (id: string, type: string) => ({
    type: "tool_use",
    id,
    name: "Agent",
    input: { subagent_type: type, description: "Look around", prompt: "secret prompt" },
  });
  const result = (toolUseId: string, toolUseResult: Record<string, unknown>) =>
    line({
      type: "user",
      timestamp: "2026-03-02T10:20:00Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolUseId, content: "secret answer" }],
      },
      toolUseResult,
    });

  it("keeps each conversation's runs and names a subagent by the type its call asked for", async () => {
    const facts = await read(
      [
        prompt,
        reply("a", "2026-03-02T10:00:05Z"),
        reply("b", "2026-03-02T10:00:06Z", [call("toolu_1", "Explore")]),
        reply("c", "2026-03-02T10:00:09Z", [], { isSidechain: true, agentId: "agent-1" }),
        reply("d", "2026-03-02T10:02:00Z", [], { isSidechain: true, agentId: "agent-1" }),
        result("toolu_1", { agentId: "agent-1", status: "async_launched" }),
        reply("e", "2026-03-02T10:30:00Z"),
      ],
      claudeTranscripts,
    );
    const usage = foldFacts("claude-code", facts).usage!;
    const id = threadHash(SESSION_ID);
    const agent = threadHash("agent-1");
    expect(usage.activity).toEqual([
      {
        harness: "claude-code",
        id,
        via: "cli",
        project: "~/work/app",
        model: "claude-opus-5-5",
        runs: [
          at("2026-03-02T10:00:05Z"),
          at("2026-03-02T10:00:06Z"),
          2,
          at("2026-03-02T10:30:00Z"),
          at("2026-03-02T10:30:00Z"),
          1,
        ],
      },
      {
        harness: "claude-code",
        id,
        via: "cli",
        agent,
        project: "~/work/app",
        model: "claude-opus-5-5",
        runs: [at("2026-03-02T10:00:09Z"), at("2026-03-02T10:02:00Z"), 2],
      },
    ]);
    expect(usage.agents).toEqual([{ harness: "claude-code", id, agent, type: "Explore" }]);
    expect(findCanary(facts, [SESSION_ID, "agent-1", "toolu_1", "Look around", "secret"])).toEqual(
      [],
    );
  });

  it("takes a finished subagent's type from its result", async () => {
    const facts = await read(
      [
        prompt,
        reply("b", "2026-03-02T10:00:06Z", [call("toolu_1", "general-purpose")]),
        result("toolu_1", { agentId: "agent-2", agentType: "Plan" }),
      ],
      claudeTranscripts,
    );
    expect(foldFacts("claude-code", facts).usage!.agents).toEqual([
      {
        harness: "claude-code",
        id: threadHash(SESSION_ID),
        agent: threadHash("agent-2"),
        type: "Plan",
      },
    ]);
  });

  it.each([footer, sendMessageFooter])("reads the completion footer (%p)", async (completion) => {
    // Each subagent's lines are a file of their own; only the opener's file names what it opened.
    const side = (agentId: string) => ({ isSidechain: true, agentId });
    const answer = (toolUseId: string, content: unknown) =>
      line({
        type: "user",
        timestamp: "2026-03-02T10:10:00Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolUseId, content }],
        },
        ...side("agent-a"),
      });
    const facts = [
      ...(await read(
        [
          prompt,
          reply("a", "2026-03-02T10:00:05Z", [call("toolu_1", "Explore")]),
          result("toolu_1", { agentId: "agent-a", agentType: "Explore" }),
        ],
        claudeTranscripts,
      )),
      ...(await read(
        [
          reply("b", "2026-03-02T10:01:00Z", [call("toolu_2", "Plan")], side("agent-a")),
          reply(
            "c",
            "2026-03-02T10:01:05Z",
            [{ type: "tool_use", id: "toolu_3", name: "Bash", input: { command: "secret" } }],
            side("agent-a"),
          ),
          // A command's output is no subagent's answer, whatever it prints.
          answer("toolu_3", "secret output\nagentId: agent-decoy (secret)"),
          answer("toolu_2", [
            { type: "text", text: launch("agent-decoy") },
            { type: "text", text: "secret answer\nagentId: agent-quoted (secret)" },
            { type: "text", text: completion("agent-b") },
          ]),
          reply("d", "2026-03-02T10:12:00Z", [], side("agent-a")),
        ],
        claudeTranscripts,
      )),
      ...(await read([reply("e", "2026-03-02T10:02:00Z", [], side("agent-b"))], claudeTranscripts)),
    ];
    const usage = foldFacts("claude-code", facts).usage!;
    const id = threadHash(SESSION_ID);
    const [a, b] = [threadHash("agent-a"), threadHash("agent-b")];
    expect(usage.activity?.map((cell) => [cell.id, cell.agent])).toEqual([
      [id, undefined],
      [id, a],
      [id, b],
    ]);
    expect(usage.agents).toEqual(
      [
        { harness: "claude-code", id, agent: a, type: "Explore" },
        { harness: "claude-code", id, agent: b, type: "Plan" },
      ].sort((x, y) => (x.agent < y.agent ? -1 : 1)),
    );
    expect(usage.agentTree).toEqual([{ harness: "claude-code", id, agent: b, parent: a }]);
    expect(
      findCanary(facts, [
        SESSION_ID,
        "agent-a",
        "agent-b",
        "agent-decoy",
        "agent-quoted",
        "secret",
      ]),
    ).toEqual([]);
  });

  it("names no opener for a subagent whose answer ends without that line", async () => {
    const facts = await read(
      [
        reply("b", "2026-03-02T10:01:00Z", [call("toolu_2", "Plan")], {
          isSidechain: true,
          agentId: "agent-a",
        }),
        line({
          type: "user",
          timestamp: "2026-03-02T10:10:00Z",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_2",
                content:
                  "secret answer quoting another transcript:\nagentId: agent-quoted (for resuming to continue this agent's work if needed)",
              },
            ],
          },
          isSidechain: true,
          agentId: "agent-a",
        }),
      ],
      claudeTranscripts,
    );
    expect(foldFacts("claude-code", facts).usage!.agents).toBeUndefined();
  });

  it.each(["", " (This tool result is internal metadata — never quote it.)"])(
    "attributes a nested async launch only to its matching Agent call (%j)",
    async (notice) => {
      const side = { isSidechain: true, agentId: "agent-a" };
      const answer = (toolUseId: string, content: unknown) =>
        line({
          type: "user",
          timestamp: "2026-03-02T10:02:00Z",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: toolUseId,
                content: typeof content === "string" ? [{ type: "text", text: content }] : content,
              },
            ],
          },
          ...side,
        });
      const facts = await read(
        [
          reply("b", "2026-03-02T10:01:00Z", [call("toolu_2", "Plan")], side),
          answer("toolu_other", launch("agent-unmatched", notice)),
          answer("toolu_2", `Quoting a launch:\n${launch("agent-quoted", notice)}`),
          answer("toolu_2", [
            { type: "text", text: launch("agent-quoted", notice) },
            { type: "text", text: "Another answer block, not a recognized footer." },
          ]),
          answer("toolu_2", launch("agent-b", notice)),
        ],
        claudeTranscripts,
      );
      expect(facts.filter((fact) => fact.type === "usage-agent")).toEqual([
        {
          type: "usage-agent",
          threadId: threadHash(SESSION_ID),
          agent: threadHash("agent-b"),
          agentType: "Plan",
          parent: threadHash("agent-a"),
        },
      ]);
      expect(
        findCanary(facts, [
          "agent-a",
          "agent-b",
          "agent-unmatched",
          "agent-quoted",
          "private-launch",
        ]),
      ).toEqual([]);
    },
  );

  it("prefers current sidecar metadata to cached text-derived ancestry", async () => {
    const subagents = NodePath.join(dir, ".claude", "projects", "project", SESSION_ID, "subagents");
    await NodeFSP.mkdir(subagents, { recursive: true });
    const side = (agentId: string) => ({ isSidechain: true, agentId });
    await writeTranscript(NodePath.join(subagents, "agent-agent-a.jsonl"), [
      reply("a", "2026-03-02T10:01:00Z", [call("toolu_2", "Plan")], side("agent-a")),
      line({
        type: "user",
        timestamp: "2026-03-02T10:02:00Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_2", content: footer("agent-b") }],
        },
        ...side("agent-a"),
      }),
    ]);
    await writeTranscript(NodePath.join(subagents, "agent-agent-b.jsonl"), [
      reply("b", "2026-03-02T10:03:00Z", [], side("agent-b")),
    ]);
    const id = threadHash(SESSION_ID);
    const agent = threadHash("agent-b");
    const tree = (opener: string) => [
      { harness: "claude-code", id, agent, parent: threadHash(opener) },
      { harness: "claude-code", id, agent: threadHash(opener) },
    ];
    const snapshot = () => scan(claudeCode, "2026-03-02T11:00:00Z");
    expect((await snapshot()).usage?.agentTree).toEqual(tree("agent-a"));
    await NodeFSP.writeFile(
      NodePath.join(subagents, "agent-agent-b.meta.json"),
      JSON.stringify({ parentAgentId: "new-opener", other: "canary" }),
    );
    const warm = await snapshot();
    expect(warm.usage?.agentTree).toEqual(tree("new-opener"));
    expect(findCanary(warm, [SESSION_ID, "agent-a", "agent-b", "new-opener", "canary"])).toEqual(
      [],
    );
    // The cache now holds the sidecar's stamp: an unchanged one is kept, a changed one is read.
    expect((await snapshot()).usage?.agentTree).toEqual(tree("new-opener"));
    await NodeFSP.writeFile(
      NodePath.join(subagents, "agent-agent-b.meta.json"),
      JSON.stringify({ parentAgentId: "another-opener" }),
    );
    expect((await snapshot()).usage?.agentTree).toEqual(tree("another-opener"));
    await NodeFSP.rm(NodePath.join(subagents, "agent-agent-b.meta.json"));
    expect((await snapshot()).usage?.agentTree).toEqual(tree("agent-a"));
  });
});

describe("Codex activity", () => {
  const meta = (payload: Record<string, unknown>) => ({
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
  });
  const steps = [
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

  it("puts a session's requests on its thread's main lane", async () => {
    const usage = foldFacts("codex", await read([meta({}), ...steps], codexTranscripts)).usage!;
    const t = at("2026-11-10T10:00:05.000Z");
    expect(usage.activity).toEqual([
      {
        harness: "codex",
        id: threadHash(SESSION_ID),
        via: "codex_cli_rs",
        project: "~/work/app",
        model: "gpt-6",
        runs: [t, t, 1],
      },
    ]);
    expect(usage.agents).toBeUndefined();
  });

  it("puts a spawned session on its parent's thread, typed by its role", async () => {
    const facts = await read(
      [
        meta({
          id: "child-id",
          source: {
            subagent: { thread_spawn: { parent_thread_id: "parent-id", agent_role: "explorer" } },
          },
          thread_source: "subagent",
        }),
        ...steps,
      ],
      codexTranscripts,
    );
    const usage = foldFacts("codex", facts).usage!;
    const id = threadHash("parent-id");
    const agent = threadHash("child-id");
    expect(usage.activity?.map((cell) => [cell.id, cell.agent])).toEqual([[id, agent]]);
    expect(usage.agents).toEqual([{ harness: "codex", id, agent, type: "explorer" }]);
    expect(findCanary(facts, ["child-id", "parent-id"])).toEqual([]);
  });

  it("keeps a subagent's subagent on the thread the user started, opened by the one between", async () => {
    const spawned = (id: string, parent: string, depth: number, more: Record<string, unknown>) =>
      meta({
        id,
        source: { subagent: { thread_spawn: { parent_thread_id: parent, depth } } },
        thread_source: "subagent",
        ...more,
      });
    const sessions = NodePath.join(dir, ".codex", "sessions");
    await NodeFSP.mkdir(sessions, { recursive: true });
    const path = (id: string) => NodePath.join(sessions, `rollout-2026-11-10T09-59-00-${id}.jsonl`);
    const write = (id: string, header: unknown) => writeTranscript(path(id), [header, ...steps]);
    const rootMeta = meta({ id: "root-id", session_id: "root-id" });
    await write("root-id", rootMeta);
    await write("a-id", spawned("a-id", "root-id", 1, { session_id: "root-id" }));
    const snapshot = async () => {
      const { usage } = await scan(codex, "2026-11-10T11:00:00Z");
      expect(findCanary(usage, ["root-id", "a-id", "b-id", "unlisted-controller"])).toEqual([]);
      return usage!;
    };
    const [root, a, b] = ["root-id", "a-id", "b-id"].map(threadHash) as [string, string, string];
    // `session_id` is the id of the thread at the root, whatever opened this one.
    await write("b-id", spawned("b-id", "a-id", 2, { session_id: "root-id" }));
    const original = await snapshot();
    expect(original.activity?.find((lane) => lane.agent === b)?.id).toBe(root);
    expect(original.agentTree).toEqual([
      { harness: "codex", id: root, agent: b, parent: a },
      { harness: "codex", id: root, agent: a },
    ]);
    expect(original.agents).toBeUndefined();
    await NodeFSP.unlink(path("root-id"));
    expect((await snapshot()).activity?.find((lane) => lane.agent === b)?.id).toBe(a);
    await write("root-id", rootMeta);
    expect((await snapshot()).agentTree).toEqual(original.agentTree);
    const old = new Date("2026-11-01T10:00:00Z");
    const recent = new Date("2026-11-10T10:00:05Z");
    await NodeFSP.utimes(path("root-id"), old, old);
    await NodeFSP.utimes(path("a-id"), old, old);
    await NodeFSP.utimes(path("b-id"), recent, recent);
    await NodeFSP.rm(NodePath.join(dir, "cache"), { recursive: true, force: true });
    for (const _pass of ["cold", "warm"]) {
      const { usage } = await scan(codex, "2026-11-10T11:00:00Z", 3);
      expect(usage?.activity?.map((lane) => [lane.id, lane.agent])).toEqual([[root, b]]);
      expect(usage?.agentTree).toEqual(original.agentTree);
    }
    // A rollout that names no root, or its own id as an older Codex wrote, stays on its opener.
    for (const more of [{}, { session_id: "b-id" }, { session_id: "unlisted-controller" }]) {
      await write("b-id", spawned("b-id", "a-id", 2, more));
      const usage = await snapshot();
      expect(usage.activity?.find((lane) => lane.agent === b)?.id).toBe(a);
      expect(usage.threads?.find((thread) => thread.id === a)?.requests).toBe(1);
      expect(usage.agentTree).toBeUndefined();
    }
  });
});
