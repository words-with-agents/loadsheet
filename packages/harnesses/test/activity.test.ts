import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { findCanary } from "@loadsheet/fixtures";
import { foldFacts, threadHash } from "@loadsheet/kit";
import { scanMachine } from "@loadsheet/kit/node";
import { describe, expect, it } from "vite-plus/test";
import { claudeCode, codex } from "../src/index.ts";
import {
  SESSION_ID,
  codexSession,
  prompt,
  readClaude,
  readCodex,
  reply,
  side,
  toolResult,
  transcriptDir,
  writeTranscript,
} from "./transcript-fixtures.ts";

const at = (iso: string) => Date.parse(iso) / 1000;
const footer = (id: string) =>
  `agentId: ${id} (for resuming to continue this agent's work if needed)\n<usage>total_tokens: 123\ntool_uses: 2\nduration_ms: 450\n</usage>`;
const sendMessageFooter = (id: string) =>
  `agentId: ${id} (use SendMessage with to: '${id}', summary: '<5-10 word recap>' to continue this agent)\n<usage>subagent_tokens: 123\ntool_uses: 2\nduration_ms: 450\n</usage>`;
const launch = (id: string, notice = "") =>
  `Async agent launched successfully.${notice}\nagentId: ${id} (internal ID - do not mention to user. Keep for later.)\noutput_file: /home/jo/private-launch.jsonl`;

const scan = (
  dir: string,
  harness: typeof claudeCode | typeof codex,
  time: string,
  usageDays?: number,
) =>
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
  const call = (id: string, type: string) => ({
    type: "tool_use",
    id,
    name: "Agent",
    input: { subagent_type: type, description: "Look around", prompt: "secret prompt" },
  });
  const text = (text: string) => ({ type: "text", text });
  const answer = (toolUseId: string, timestamp: string, content: unknown) =>
    toolResult(toolUseId, timestamp, content, side("agent-a"));
  const result = (toolUseId: string, toolUseResult: Record<string, unknown>) =>
    toolResult(toolUseId, "2026-03-02T10:20:00Z", "secret answer", { toolUseResult });

  it("keeps each conversation's runs and names a subagent by the type its call asked for", async () => {
    const facts = await readClaude([
      prompt,
      reply("a", "2026-03-02T10:00:05Z"),
      reply("b", "2026-03-02T10:00:06Z", [call("toolu_1", "Explore")]),
      reply("c", "2026-03-02T10:00:09Z", [], side("agent-1")),
      reply("d", "2026-03-02T10:02:00Z", [], side("agent-1")),
      result("toolu_1", { agentId: "agent-1", status: "async_launched" }),
      reply("e", "2026-03-02T10:30:00Z"),
    ]);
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
    const facts = await readClaude([
      prompt,
      reply("b", "2026-03-02T10:00:06Z", [call("toolu_1", "general-purpose")]),
      result("toolu_1", { agentId: "agent-2", agentType: "Plan" }),
    ]);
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
    const facts = [
      ...(await readClaude([
        prompt,
        reply("a", "2026-03-02T10:00:05Z", [call("toolu_1", "Explore")]),
        result("toolu_1", { agentId: "agent-a", agentType: "Explore" }),
      ])),
      ...(await readClaude([
        reply("b", "2026-03-02T10:01:00Z", [call("toolu_2", "Plan")], side("agent-a")),
        reply(
          "c",
          "2026-03-02T10:01:05Z",
          [{ type: "tool_use", id: "toolu_3", name: "Bash", input: { command: "secret" } }],
          side("agent-a"),
        ),
        // A command's output is no subagent's answer, whatever it prints.
        answer("toolu_3", "2026-03-02T10:10:00Z", "secret output\nagentId: agent-decoy (secret)"),
        answer("toolu_2", "2026-03-02T10:10:00Z", [
          text(launch("agent-decoy")),
          text("secret answer\nagentId: agent-quoted (secret)"),
          text(completion("agent-b")),
        ]),
        reply("d", "2026-03-02T10:12:00Z", [], side("agent-a")),
      ])),
      ...(await readClaude([reply("e", "2026-03-02T10:02:00Z", [], side("agent-b"))])),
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
    const facts = await readClaude([
      reply("b", "2026-03-02T10:01:00Z", [call("toolu_2", "Plan")], side("agent-a")),
      answer(
        "toolu_2",
        "2026-03-02T10:10:00Z",
        "secret answer quoting another transcript:\nagentId: agent-quoted (for resuming to continue this agent's work if needed)",
      ),
    ]);
    expect(foldFacts("claude-code", facts).usage!.agents).toBeUndefined();
  });

  it.each(["", " (This tool result is internal metadata — never quote it.)"])(
    "attributes a nested async launch only to its matching Agent call (%j)",
    async (notice) => {
      const facts = await readClaude([
        reply("b", "2026-03-02T10:01:00Z", [call("toolu_2", "Plan")], side("agent-a")),
        answer("toolu_other", "2026-03-02T10:02:00Z", [text(launch("agent-unmatched", notice))]),
        answer("toolu_2", "2026-03-02T10:02:00Z", [
          text(`Quoting a launch:\n${launch("agent-quoted", notice)}`),
        ]),
        answer("toolu_2", "2026-03-02T10:02:00Z", [
          text(launch("agent-quoted", notice)),
          text("Another answer block, not a recognized footer."),
        ]),
        answer("toolu_2", "2026-03-02T10:02:00Z", [text(launch("agent-b", notice))]),
      ]);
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
    const dir = await transcriptDir();
    const subagents = NodePath.join(dir, ".claude", "projects", "project", SESSION_ID, "subagents");
    await NodeFSP.mkdir(subagents, { recursive: true });
    await writeTranscript(NodePath.join(subagents, "agent-agent-a.jsonl"), [
      reply("a", "2026-03-02T10:01:00Z", [call("toolu_2", "Plan")], side("agent-a")),
      answer("toolu_2", "2026-03-02T10:02:00Z", footer("agent-b")),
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
    const snapshot = () => scan(dir, claudeCode, "2026-03-02T11:00:00Z");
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
  it("puts a session's requests on its thread's main lane", async () => {
    const usage = foldFacts("codex", await readCodex()).usage!;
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
    const facts = await readCodex({
      id: "child-id",
      source: {
        subagent: { thread_spawn: { parent_thread_id: "parent-id", agent_role: "explorer" } },
      },
      thread_source: "subagent",
    });
    const usage = foldFacts("codex", facts).usage!;
    const id = threadHash("parent-id");
    const agent = threadHash("child-id");
    expect(usage.activity?.map((cell) => [cell.id, cell.agent])).toEqual([[id, agent]]);
    expect(usage.agents).toEqual([{ harness: "codex", id, agent, type: "explorer" }]);
    expect(findCanary(facts, ["child-id", "parent-id"])).toEqual([]);
  });

  it("keeps a subagent's subagent on the thread the user started, opened by the one between", async () => {
    const spawned = (parent: string, depth: number, more: Record<string, unknown>) => ({
      source: { subagent: { thread_spawn: { parent_thread_id: parent, depth } } },
      thread_source: "subagent",
      ...more,
    });
    const dir = await transcriptDir();
    const sessions = NodePath.join(dir, ".codex", "sessions");
    await NodeFSP.mkdir(sessions, { recursive: true });
    const path = (id: string) => NodePath.join(sessions, `rollout-2026-11-10T09-59-00-${id}.jsonl`);
    const write = (id: string, payload: Record<string, unknown>) =>
      writeTranscript(path(id), codexSession({ id, ...payload }));
    const rootMeta = { session_id: "root-id" };
    await write("root-id", rootMeta);
    await write("a-id", spawned("root-id", 1, { session_id: "root-id" }));
    const snapshot = async () => {
      const { usage } = await scan(dir, codex, "2026-11-10T11:00:00Z");
      expect(findCanary(usage, ["root-id", "a-id", "b-id", "unlisted-controller"])).toEqual([]);
      return usage!;
    };
    const [root, a, b] = ["root-id", "a-id", "b-id"].map(threadHash) as [string, string, string];
    // `session_id` is the id of the thread at the root, whatever opened this one.
    await write("b-id", spawned("a-id", 2, { session_id: "root-id" }));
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
      const { usage } = await scan(dir, codex, "2026-11-10T11:00:00Z", 3);
      expect(usage?.activity?.map((lane) => [lane.id, lane.agent])).toEqual([[root, b]]);
      expect(usage?.agentTree).toEqual(original.agentTree);
    }
    // A rollout that names no root, or its own id as an older Codex wrote, stays on its opener.
    for (const more of [{}, { session_id: "b-id" }, { session_id: "unlisted-controller" }]) {
      await write("b-id", spawned("a-id", 2, more));
      const usage = await snapshot();
      expect(usage.activity?.find((lane) => lane.agent === b)?.id).toBe(a);
      expect(usage.threads?.find((thread) => thread.id === a)?.requests).toBe(1);
      expect(usage.agentTree).toBeUndefined();
    }
  });
});
