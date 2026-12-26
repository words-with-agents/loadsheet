import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { claudeMessages, piMessages } from "@loadsheet/harnesses/messages";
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
});
