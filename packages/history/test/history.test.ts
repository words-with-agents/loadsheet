import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { claudeMessages, codexMessages, piMessages } from "@loadsheet/harnesses/messages";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { readHistory } from "../src/index.ts";

// The invented Claude Code sessions the readers' tests use: no line comes from a real transcript.
const CONFIG = NodePath.join(import.meta.dirname, "../../harnesses/test/fixtures/messages");

const history = (home = "/home/user", config = CONFIG) =>
  readHistory({
    place: { home, env: { CLAUDE_CONFIG_DIR: config } },
    since: Date.parse("2026-01-10T00:00:00.000Z"),
    until: Date.parse("2026-01-11T00:00:00.000Z"),
    formats: [claudeMessages],
  });

const tempHome = async () => {
  const home = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-history-"));
  onTestFinished(() => NodeFS.rm(home, { recursive: true, force: true }));
  return home;
};

describe("readHistory", () => {
  it("keeps what the user wrote and each session's last reply, oldest first", async () => {
    const rows = await history();
    // No subagent's brief or result, no notification, no other agent's message, no tool output,
    // and one reply per session: the last.
    expect(rows.map((row) => [row.kind, row.text])).toEqual([
      ["prompt", "CANARY-LS-prompt rename the helper in the sidebar"],
      ["prompt", ""], // An image with no text.
      ["prompt", "CANARY-LS-unknown a line no rule knows"],
      ["queued", "CANARY-LS-queued also update the changelog"],
      ["queued", "CANARY-LS-queued and match this screenshot"],
      ["command", "/deploy CANARY-LS-args staging --dry-run"],
      ["command", "/clear"],
      ["command", "!ls CANARY-LS-shell"],
      ["reply", "CANARY-LS-reply Done for now."],
      ["prompt", "CANARY-LS-prompt now check the footer links too"],
      ["reply", "CANARY-LS-reply The footer links are fine."],
      ["prompt", "CANARY-LS-prompt write the parser"],
      ["queued", "CANARY-LS-queued and update the changelog"],
      ["prompt", "CANARY-LS-prompt now run the build"],
      ["reply", "CANARY-LS-reply The build passes."],
    ]);
    expect(rows.map((row) => row.at)).toEqual(rows.map((row) => row.at).toSorted());
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    expect(rows[0]).toMatchObject({ harness: "claude-code", project: "~/site" });
  });

  it("keeps T3 parent and fork rows but excludes delegated sessions in top-level files", async () => {
    const home = await tempHome();
    const dir = NodePath.join(home, ".t3/userdata");
    await NodeFS.mkdir(dir, { recursive: true });
    using db = new DatabaseSync(NodePath.join(dir, "statev2.sqlite"));
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT,
        updated_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT,
        thread_id TEXT, provider TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_provider_turns (provider_thread_id TEXT, payload_json TEXT);
      CREATE TABLE provider_session_runtime (thread_id TEXT, provider_name TEXT, resume_cursor_json TEXT,
        runtime_payload_json TEXT);
    `);
    const thread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?)");
    const provider = db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,?,?,?)",
    );
    for (const [title, nativeId, relationshipToParent] of [
      ["Parent", "5e55a000-0000-4000-8000-00000000000a", undefined],
      ["Delegated", "5e55b000-0000-4000-8000-00000000000b", "subagent"],
      ["Fork", "5e55c000-0000-4000-8000-00000000000c", "fork"],
    ] as const) {
      const lineage = relationshipToParent
        ? { parentThreadId: "Parent", relationshipToParent }
        : undefined;
      thread.run(title, title, "2026-01-10", JSON.stringify({ lineage }));
      provider.run(
        `${title}-provider`,
        title,
        "claudeAgent",
        JSON.stringify({ nativeThreadRef: { nativeId } }),
      );
    }

    const rows = await history(home);
    expect(new Set(rows.map((row) => row.title))).toEqual(new Set(["Parent", "Fork"]));
    expect(rows.filter((row) => row.kind === "reply").map((row) => row.title)).toEqual([
      "Parent",
      "Fork",
    ]);
  });

  it("keeps the newest in-window reply when a session spans multiple files", async () => {
    const home = await tempHome();
    const dir = NodePath.join(home, "projects/site");
    await NodeFS.mkdir(dir, { recursive: true });
    const sessionId = "5e55a000-0000-4000-8000-00000000000a";
    for (const [file, entries] of [
      [
        "a",
        [
          ["10:00", "user", "First prompt"],
          ["10:10", "assistant", "Newest reply"],
        ],
      ],
      [
        "b",
        [
          ["10:02", "user", "Second prompt"],
          ["10:05", "assistant", "Older reply"],
        ],
      ],
    ] as const) {
      const lines = entries.map(([time, role, content]) =>
        JSON.stringify({
          type: role,
          entrypoint: "cli",
          sessionId,
          uuid: `${file}-${time}`,
          timestamp: `2026-01-10T${time}:00.000Z`,
          message: { role, content },
        }),
      );
      await NodeFS.writeFile(NodePath.join(dir, `${file}.jsonl`), `${lines.join("\n")}\n`);
    }

    expect((await history(home, home)).map((row) => [row.kind, row.text])).toEqual([
      ["prompt", "First prompt"],
      ["prompt", "Second prompt"],
      ["reply", "Newest reply"],
    ]);
  });

  it("keeps each reply when transcripts have no session identity", async () => {
    const home = await tempHome();
    for (const [file, minute] of [
      ["a", "01"],
      ["b", "02"],
    ]) {
      const line = JSON.stringify({
        type: "message",
        timestamp: `2026-01-10T10:${minute}:00.000Z`,
        message: { role: "assistant", content: [{ type: "text", text: `Reply ${file}` }] },
      });
      await NodeFS.writeFile(NodePath.join(home, `${file}.jsonl`), `${line}\n`);
    }

    const rows = await readHistory({
      place: { home, env: { PI_CODING_AGENT_SESSION_DIR: home } },
      since: Date.parse("2026-01-10T00:00:00.000Z"),
      until: Date.parse("2026-01-11T00:00:00.000Z"),
      formats: [piMessages],
    });
    expect(rows.map(({ thread, kind, text }) => [thread, kind, text])).toEqual([
      ["unknown", "reply", "Reply a"],
      ["unknown", "reply", "Reply b"],
    ]);
  });

  it("pre-filters native subagent and T3-delegated files before opening them", async () => {
    const permissions = process.platform !== "win32" && process.getuid?.() !== 0;
    const home = await tempHome();
    const project = NodePath.join(home, "projects/site");
    const mainId = "5e55a000-0000-4000-8000-00000000000a";
    const delegatedId = "5e55b000-0000-4000-8000-00000000000b";
    const subDir = NodePath.join(project, mainId, "subagents");
    await NodeFS.mkdir(subDir, { recursive: true });
    const makeLine = (sessionId: string, text: string, side = false) =>
      `${JSON.stringify({
        type: "user",
        isSidechain: side,
        entrypoint: "cli",
        sessionId,
        uuid: `${sessionId}-1`,
        timestamp: "2026-01-10T10:00:00.000Z",
        message: { role: "user", content: text },
      })}\n`;
    await NodeFS.writeFile(
      NodePath.join(project, `${mainId}.jsonl`),
      makeLine(mainId, "Main prompt"),
    );
    const subFile = NodePath.join(subDir, "agent-sub1.jsonl");
    const delegatedFile = NodePath.join(project, `${delegatedId}.jsonl`);
    await NodeFS.writeFile(subFile, makeLine(mainId, "Subagent brief", true));
    await NodeFS.writeFile(delegatedFile, makeLine(delegatedId, "Delegated brief"));

    const t3Dir = NodePath.join(home, ".t3/userdata");
    await NodeFS.mkdir(t3Dir, { recursive: true });
    using db = new DatabaseSync(NodePath.join(t3Dir, "statev2.sqlite"));
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT,
        updated_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT,
        thread_id TEXT, provider TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_provider_turns (provider_thread_id TEXT, payload_json TEXT);
      CREATE TABLE provider_session_runtime (thread_id TEXT, provider_name TEXT, resume_cursor_json TEXT,
        runtime_payload_json TEXT);
    `);
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?)").run(
      "Delegated",
      "Delegated",
      "2026-01-10",
      JSON.stringify({ lineage: { parentThreadId: "Parent", relationshipToParent: "subagent" } }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,?,?,?)").run(
      "Delegated-provider",
      "Delegated",
      "claudeAgent",
      JSON.stringify({ nativeThreadRef: { nativeId: delegatedId } }),
    );

    if (permissions) {
      await NodeFS.chmod(subFile, 0o000);
      await NodeFS.chmod(delegatedFile, 0o000);
      onTestFinished(async () => {
        await NodeFS.chmod(subFile, 0o600).catch(() => undefined);
        await NodeFS.chmod(delegatedFile, 0o600).catch(() => undefined);
      });
    }

    const rows = await history(home, home);
    expect(rows.map((row) => [row.kind, row.text])).toEqual([["prompt", "Main prompt"]]);
  });

  it("matches unwrapped formats across mixed tool_result, queue, unicode-escape, forked Codex, and large seek files", async () => {
    const home = await tempHome();
    const claudeProj = NodePath.join(home, ".claude", "projects", "-home-user-site");
    const codexDir = NodePath.join(home, ".codex", "sessions", "2026", "01");
    const piDir = NodePath.join(home, ".pi", "agent", "sessions", "--home-user-site--");
    await NodeFS.mkdir(claudeProj, { recursive: true });
    await NodeFS.mkdir(codexDir, { recursive: true });
    await NodeFS.mkdir(piDir, { recursive: true });

    const base = {
      parentUuid: null,
      isSidechain: false,
      userType: "external",
      cwd: "/home/user/site",
      sessionId: "5e55a000-0000-4000-8000-000000000099",
      version: "2.1.332",
      entrypoint: "cli",
    };
    const screenshot = "A".repeat(2 * 1024 * 1024);
    const ansi = "\x1b[31mred\x1b[0m".repeat(4096);
    const tool = {
      type: "tool_use",
      id: "tu-agent",
      name: "Agent",
      input: { prompt: ansi, nested: [{ quoted: '"}]\\' }] },
    };
    const claudeLines = [
      // Prompt containing tricky literal tokens that must NOT be skipped
      JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: 'fix "type":"queue-operation" and "tool_result" edge' },
        uuid: "c-1",
        timestamp: "2026-01-10T10:00:00.000Z",
      }),
      // Textless assistant tool_use (thinking + Read)
      JSON.stringify({
        ...base,
        type: "assistant",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            { type: "thinking", thinking: "checking" },
            { type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "a.ts" } },
          ],
          stop_reason: "tool_use",
        },
        uuid: "c-2",
        timestamp: "2026-01-10T10:00:01.000Z",
      }),
      // Mixed tool_result + text block in the same user message (notPrompt returns tool-result)
      JSON.stringify({
        ...base,
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-1",
              content: [
                { type: "text", text: 'file has "}]}' },
                { type: "image", source: { data: screenshot } },
              ],
            },
            { type: "text", text: "trailing note after tool_result" },
          ],
        },
        uuid: "c-3",
        timestamp: "2026-01-10T10:00:02.000Z",
      }),
      JSON.stringify({
        ...base,
        type: "assistant",
        uuid: "ansi-a",
        timestamp: "2026-01-10T10:00:02.100Z",
        message: { role: "assistant", content: [tool, { ...tool, name: "Task" }] },
      }),
      JSON.stringify({
        ...base,
        type: "user",
        uuid: "ansi-u",
        timestamp: "2026-01-10T10:00:02.200Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: tool.id, content: ansi }],
        },
        toolUseResult: { agentId: "example" },
      }),
      JSON.stringify({
        ...base,
        type: "user",
        uuid: "ansi-command",
        timestamp: "2026-01-10T10:00:02.300Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", content: ansi },
            { type: "text", text: "<command-name>/test</command-name>" },
          ],
        },
        isMeta: true,
      }),
      // Meta slash command with tool_result block (isMeta takes precedence -> user command!)
      JSON.stringify({
        ...base,
        isMeta: true,
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-x", content: "ignored" },
            { type: "text", text: "<command-name>/deploy</command-name>" },
          ],
        },
        uuid: "c-4",
        timestamp: "2026-01-10T10:00:03.000Z",
      }),
      // Queue removal (undelivered)
      JSON.stringify({
        type: "queue-operation",
        operation: "remove",
        reason: "user_cancelled",
        content: "dropped queued prompt",
        commandUuid: "q-1",
        timestamp: "2026-01-10T10:00:04.000Z",
      }),
      // Assistant reply with string content (NOT an array)
      JSON.stringify({
        ...base,
        type: "assistant",
        message: { role: "assistant", model: "claude-opus-4-6", content: "String reply ok." },
        uuid: "c-5",
        timestamp: "2026-01-10T10:00:05.000Z",
      }),
      // No literal "text" anywhere, including the key after a large nested input.
      JSON.stringify({
        ...base,
        type: "assistant",
        uuid: "c-6",
        timestamp: "2026-01-10T10:00:06.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [tool, { type: "text", text: "Escaped reply." }],
        },
      }).replaceAll('"text"', '"\\u0074ext"'),
    ];
    await NodeFS.writeFile(
      NodePath.join(claudeProj, `${base.sessionId}.jsonl`),
      `${claudeLines.join("\n")}\n`,
    );

    // Large (>1 MiB) Claude file to exercise readTail + history-mode skipping parity
    const bigSessionId = "5e55a000-0000-4000-8000-000000000100";
    const bigBase = { ...base, sessionId: bigSessionId };
    const bigPad = "x".repeat(4000);
    const bigLines: string[] = [];
    for (let i = 0; i < 220; i += 1) {
      const ts = new Date(Date.parse("2026-01-09T00:00:00.000Z") + i * 60_000).toISOString();
      bigLines.push(
        JSON.stringify({
          ...bigBase,
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: `bt-${i}`, content: bigPad }],
          },
          uuid: `big-u-${i}`,
          timestamp: ts,
        }),
      );
    }
    bigLines.push(
      JSON.stringify({
        ...bigBase,
        type: "user",
        message: { role: "user", content: "In-window tail prompt" },
        uuid: "big-in-u",
        timestamp: "2026-01-10T10:00:07.000Z",
      }),
      JSON.stringify({
        ...bigBase,
        type: "assistant",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [{ type: "text", text: "In-window tail reply." }],
          stop_reason: "end_turn",
        },
        uuid: "big-in-a",
        timestamp: "2026-01-10T10:00:08.000Z",
      }),
    );
    await NodeFS.writeFile(
      NodePath.join(claudeProj, `${bigSessionId}.jsonl`),
      `${bigLines.join("\n")}\n`,
    );

    // Forked Codex session: task_started MUST clear state.copying before user prompt!
    const codexLines = [
      JSON.stringify({
        timestamp: "2026-01-10T10:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "codex-fork-1",
          timestamp: "2026-01-10T10:00:00.000Z",
          cwd: "/home/user/site",
          originator: "codex_cli_rs",
          cli_version: "0.146.0",
          forked_from_id: "codex-parent-0",
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:00.500Z",
        type: "response_item",
        payload: {
          type: "message",
          id: "copied-u",
          role: "user",
          content: [{ type: "input_text", text: "Copied parent prompt" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "task_started",
          started_at: Math.floor(Date.parse("2026-01-10T10:00:01.000Z") / 1000),
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Own fork prompt" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:03.000Z",
        type: "event_msg",
        payload: { type: "task_complete", error: null },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:04.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Own fork reply." }],
        },
      }),
    ];
    await NodeFS.writeFile(
      NodePath.join(codexDir, "rollout-2026-01-10T10-00-00-codex-fork-1.jsonl"),
      `${codexLines.join("\n")}\n`,
    );

    // Pi session with compaction, branch_summary, custom_message, and reply
    const piLines = [
      JSON.stringify({
        type: "session",
        id: "pi-1",
        timestamp: "2026-01-10T10:00:00.000Z",
        cwd: "/home/user/site",
      }),
      JSON.stringify({ type: "compaction", id: "p-c", timestamp: "2026-01-10T10:00:01.000Z" }),
      JSON.stringify({ type: "branch_summary", id: "p-b", timestamp: "2026-01-10T10:00:02.000Z" }),
      JSON.stringify({ type: "custom_message", id: "p-m", timestamp: "2026-01-10T10:00:03.000Z" }),
      JSON.stringify({
        type: "message",
        id: "p-u",
        timestamp: "2026-01-10T10:00:04.000Z",
        message: {
          role: "user",
          content: [
            { type: "image", data: screenshot },
            { type: "text", text: "Pi prompt" },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "p-a",
        timestamp: "2026-01-10T10:00:05.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Pi reply." }] },
      }),
    ];
    await NodeFS.writeFile(
      NodePath.join(piDir, "2026-01-10T10-00-00-000Z_pi-1.jsonl"),
      `${piLines.join("\n")}\n`,
    );

    const place = {
      home,
      env: {
        CLAUDE_CONFIG_DIR: NodePath.join(home, ".claude"),
        CODEX_HOME: NodePath.join(home, ".codex"),
        PI_CODING_AGENT_DIR: NodePath.join(home, ".pi", "agent"),
      },
    };
    const opts = {
      place,
      since: Date.parse("2026-01-10T00:00:00.000Z"),
      until: Date.parse("2026-01-11T00:00:00.000Z"),
    };
    const fast = await readHistory(opts);
    // Cloned formats bypass identity wrapping so they run the original unoptimized skip/parse.
    const baseline = await readHistory({
      ...opts,
      formats: [claudeMessages, codexMessages, piMessages].map((format) => ({
        ...format,
        quick: () => undefined,
      })),
    });
    expect(fast).toEqual(baseline);
    expect(fast.map((row) => [row.harness, row.kind, row.text])).toEqual([
      ["claude-code", "prompt", 'fix "type":"queue-operation" and "tool_result" edge'],
      ["codex", "prompt", "Own fork prompt"],
      ["claude-code", "command", "/test"],
      ["claude-code", "command", "/deploy"],
      ["pi", "prompt", "Pi prompt"],
      ["codex", "reply", "Own fork reply."],
      ["pi", "reply", "Pi reply."],
      ["claude-code", "reply", "Escaped reply."],
      ["claude-code", "prompt", "In-window tail prompt"],
      ["claude-code", "reply", "In-window tail reply."],
    ]);
  });

  it("matches unwrapped codexMessages on tool-heavy rollouts, bare ids, reordered fields, and unicode escapes", async () => {
    const home = await tempHome();
    const codexDir = NodePath.join(home, ".codex", "sessions", "2026", "01");
    await NodeFS.mkdir(codexDir, { recursive: true });
    const hugeOutput = `${'{"user":"x","assistant":"y","ansi":"\\u001b[31m"}\n'.repeat(2000)}`;
    const lines = [
      // Pre-session_meta turn_context & reasoning (must be skipped cleanly before state.started)
      JSON.stringify({
        timestamp: "2026-01-10T09:59:59.000Z",
        type: "turn_context",
        payload: { cwd: "/home/user/site" },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "codex-tools-1",
          timestamp: "2026-01-10T10:00:00.000Z",
          cwd: "/home/user/site",
          originator: "codex_cli_rs",
          cli_version: "0.146.0",
        },
      }),
      // Duplicate session_meta after started
      JSON.stringify({
        timestamp: "2026-01-10T10:00:00.500Z",
        type: "session_meta",
        payload: { id: "ignored-dup", timestamp: "2026-01-10T10:00:00.500Z", cwd: "/other" },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "System instructions" }],
        },
      }),
      // Reordered role before type
      JSON.stringify({
        timestamp: "2026-01-10T10:00:01.500Z",
        type: "response_item",
        payload: {
          role: "developer",
          type: "message",
          content: [{ type: "input_text", text: "Reordered developer msg" }],
        },
      }),
      // Bare spawn_agent (NO id, NO call_id, NO ordinal) -> MUST increment state.bare just like unwrapped!
      JSON.stringify({
        timestamp: "2026-01-10T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "spawn_agent",
          arguments: JSON.stringify({ message: "subagent brief" }),
        },
      }),
      // Bare user prompt whose id depends on state.bare!
      JSON.stringify({
        timestamp: "2026-01-10T10:00:03.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "First bare prompt" }],
        },
      }),
      // Heavy tool lines with 100 KB+ payloads containing "user", "assistant", and \u escapes
      JSON.stringify({
        timestamp: "2026-01-10T10:00:04.000Z",
        type: "response_item",
        payload: {
          type: "reasoning",
          id: "rs-1",
          summary: [],
          encrypted_content: "R".repeat(8192),
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:05.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "cat big.log", pad: "P".repeat(4096) }),
          call_id: "fc-1",
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:06.000Z",
        type: "response_item",
        payload: { type: "function_call_output", call_id: "fc-1", output: hugeOutput },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:07.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "ctc-1",
          name: "apply_patch",
          input: "D".repeat(4096),
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-10T10:00:08.000Z",
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "ctc-1", output: hugeOutput },
      }),
      // spawn_agent WITH call_id -> skipped cleanly without affecting bare counter
      JSON.stringify({
        timestamp: "2026-01-10T10:00:09.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "spawn_agent",
          arguments: JSON.stringify({ message: "delegated task" }),
          call_id: "fc-spawn",
        },
      }),
      // agent_message WITH id -> skipped cleanly without affecting bare counter
      JSON.stringify({
        timestamp: "2026-01-10T10:00:10.000Z",
        type: "response_item",
        payload: {
          type: "agent_message",
          id: "am-1",
          author: "/root/sub",
          content: [{ type: "input_text", text: "subagent result" }],
        },
      }),
      // Unicode-escaped payload type -> must fail closed and emit assistant reply!
      '{"timestamp":"2026-01-10T10:00:11.000Z","type":"response_item","payload":{"type":"\\u006dessage","id":"a-esc","role":"assistant","content":[{"type":"output_text","text":"Escaped Codex reply."}]}}',
    ];
    await NodeFS.writeFile(
      NodePath.join(codexDir, "rollout-2026-01-10T10-00-00-codex-tools-1.jsonl"),
      `${lines.join("\n")}\n`,
    );

    const opts = {
      place: { home, env: { CODEX_HOME: NodePath.join(home, ".codex") } },
      since: Date.parse("2026-01-10T00:00:00.000Z"),
      until: Date.parse("2026-01-11T00:00:00.000Z"),
      formats: [codexMessages],
    };
    const fast = await readHistory(opts);
    const baseline = await readHistory({
      ...opts,
      formats: [{ ...codexMessages, skip: undefined, quick: undefined }],
    });
    expect(fast).toStrictEqual(baseline);
    expect(fast.map((row) => [row.kind, row.text])).toStrictEqual([
      ["prompt", "First bare prompt"],
      ["reply", "Escaped Codex reply."],
    ]);
  });
});
