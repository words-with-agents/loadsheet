import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { threadHash, type Place } from "@loadsheet/kit";
import { readMessages } from "@loadsheet/kit/messages";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { piMessages, hostThreads } from "../src/messages.ts";
import { hostLineage } from "../src/index.ts";

// Every thread below is invented for these tests; nothing comes from a real machine.

// The columns of T3 Code's tables the lookup reads, and a message's text it must not.
const SCHEMA = `
CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT,
  default_provider TEXT, updated_at TEXT, payload_json TEXT);
CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY,
  thread_id TEXT, provider TEXT, payload_json TEXT);
CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY,
  thread_id TEXT, provider_thread_id TEXT, payload_json TEXT);
CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, provider_name TEXT,
  resume_cursor_json TEXT, runtime_payload_json TEXT);`;
const SECRET = "a private message canary";

let tmp: string;
let place: Place;
let path: string;

beforeEach(async () => {
  tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-t3-threads-"));
  place = { home: NodePath.join(tmp, "home"), env: {} };
  path = NodePath.join(place.home, ".t3/userdata/statev2.sqlite");
});

afterEach(async () => {
  await NodeFSP.rm(tmp, { recursive: true, force: true });
});

interface Thread {
  readonly id: string;
  readonly provider: string;
  readonly title: string;
  readonly lineage?: object;
  /** Its provider threads: the instance, native session id, and optional driver of each. */
  readonly sessions: readonly (readonly [
    provider: string,
    nativeId: string | null,
    driver?: string,
  ])[];
}

const makeT3 = async (threads: readonly Thread[], resumed: Record<string, string> = {}) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const thread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?)");
  const session = db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,?,?,?)",
  );
  for (const [index, { id, provider, title, lineage, sessions }] of threads.entries()) {
    const at = new Date(Date.UTC(2026, 10, 20, 10, index)).toISOString();
    thread.run(id, title, provider, at, JSON.stringify({ text: SECRET, lineage }));
    for (const [number, [sessionProvider, nativeId, driver]] of sessions.entries()) {
      session.run(
        `${id}-pt${number}`,
        id,
        sessionProvider,
        JSON.stringify({
          text: SECRET,
          ...(nativeId ? { nativeThreadRef: { nativeId, driver } } : {}),
        }),
      );
    }
  }
  const runtime = db.prepare("INSERT INTO provider_session_runtime VALUES (?,?,?,?)");
  for (const [id, resume] of Object.entries(resumed)) {
    runtime.run(id, "claudeAgent", JSON.stringify({ resume }), JSON.stringify({ text: SECRET }));
  }
  db.close();
};

/** Every file under the home, with its size and when it was last written. */
const files = async () => {
  const names = await NodeFSP.readdir(place.home, { recursive: true });
  return Promise.all(
    names.sort().map(async (name) => {
      const info = await NodeFSP.stat(NodePath.join(place.home, name));
      return [name, info.size, info.mtimeMs];
    }),
  );
};

describe("hostThreads", () => {
  it("maps every provider thread of a T3 thread to it, with its title", async () => {
    await makeT3([
      {
        id: "t3-switched",
        provider: "codex",
        title: "  Fix the\n build ",
        sessions: [
          ["claudeAgent", "claude-session-1"],
          ["codex", "codex-rollout-1"],
          // One that never started a session names none.
          ["codex", null],
        ],
      },
    ]);

    const threads = await hostThreads(place);

    expect([...threads]).toEqual([
      [
        threadHash("claude-session-1"),
        { harness: "claude-code", thread: threadHash("t3-switched"), title: "Fix the build" },
      ],
      [
        threadHash("codex-rollout-1"),
        { harness: "codex", thread: threadHash("t3-switched"), title: "Fix the build" },
      ],
    ]);
  });

  it("joins the Pi message walk to the T3 thread that recorded its session file", async () => {
    const agentDir = NodePath.join(import.meta.dirname, "fixtures/messages/pi");
    const sessionId = "00000000-0000-4000-8000-00000000000a";
    const sessionFile = NodePath.join(
      agentDir,
      "sessions/--home-user-site--",
      `2026-02-10T10-00-00-000Z_${sessionId}.jsonl`,
    );
    await makeT3([
      { id: "t3-pi", provider: "pi", title: "A Pi thread", sessions: [["pi", sessionFile]] },
    ]);

    const threads = await hostThreads(place);
    const joined: unknown[] = [];
    for await (const session of readMessages({
      place: { ...place, env: { PI_CODING_AGENT_DIR: agentDir } },
      formats: [piMessages],
      since: Date.parse("2026-02-10T00:00:00.000Z"),
      until: Date.parse("2026-02-11T00:00:00.000Z"),
    })) {
      const thread = threads.get(session.thread);
      if (thread) joined.push({ session: session.thread, harness: session.harness, thread });
    }
    expect(joined).toEqual([
      {
        session: threadHash(sessionId),
        harness: "pi",
        thread: { harness: "pi", thread: threadHash("t3-pi"), title: "A Pi thread" },
      },
    ]);
  });

  it("names the thread that opened a child on another harness", async () => {
    await makeT3([
      {
        id: "t3-parent",
        provider: "claude-work",
        title: "Ship the lookup",
        sessions: [["claude-work", "claude-session-2", "claudeAgent"]],
      },
      {
        id: "t3-child",
        provider: "codex-work",
        title: "Review the lookup",
        lineage: { parentThreadId: "t3-parent", relationshipToParent: "subagent" },
        sessions: [["codex-work", "codex-rollout-2", "codex"]],
      },
      {
        id: "t3-fork",
        provider: "claudeAgent",
        title: "Another try",
        lineage: { parentThreadId: "t3-parent", relationshipToParent: "fork" },
        sessions: [["claudeAgent", "claude-session-3"]],
      },
      // A lineage older than the relationship names only the parent.
      {
        id: "t3-legacy",
        provider: "codex",
        title: "An old child",
        lineage: { parentThreadId: "t3-child" },
        sessions: [["codex", "codex-rollout-3"]],
      },
    ]);

    const threads = await hostThreads(place);
    const parent = threads.get(threadHash("claude-session-2"))!;
    const child = threads.get(threadHash("codex-rollout-2"))!;

    expect(child).toEqual({
      harness: "codex",
      thread: threadHash("t3-child"),
      title: "Review the lookup",
      opener: parent.thread,
      relation: "subagent",
    });
    expect(parent.harness).toBe("claude-code");
    expect(threads.get(threadHash("claude-session-3"))).toMatchObject({
      opener: parent.thread,
      relation: "fork",
    });
    expect(threads.get(threadHash("codex-rollout-3"))).toMatchObject({
      opener: child.thread,
      relation: "subagent",
    });
  });

  it("gives a thread no one opened no opener", async () => {
    await makeT3([
      {
        id: "t3-root",
        provider: "claudeAgent",
        title: "",
        lineage: { rootThreadId: "t3-root", parentThreadId: null },
        sessions: [["claudeAgent", "claude-session-4"]],
      },
    ]);

    const threads = await hostThreads(place);

    expect(threads.get(threadHash("claude-session-4"))).toEqual({
      harness: "claude-code",
      thread: threadHash("t3-root"),
    });
  });

  it("maps the Claude session a thread's runtime resumed when no provider thread names it", async () => {
    await makeT3(
      [
        {
          id: "t3-resumed",
          provider: "claudeAgent",
          title: "Resumed",
          sessions: [["claudeAgent", "claude-session-5"]],
        },
        {
          id: "t3-other",
          provider: "claudeAgent",
          title: "Other",
          sessions: [["claudeAgent", "claude-session-6"]],
        },
      ],
      // The second runtime names a session that is another thread's provider thread, which wins.
      { "t3-resumed": "claude-session-5b", "t3-other": "claude-session-5" },
    );

    const threads = await hostThreads(place);

    expect(threads.get(threadHash("claude-session-5b"))).toEqual({
      harness: "claude-code",
      thread: threadHash("t3-resumed"),
      title: "Resumed",
    });
    expect(threads.get(threadHash("claude-session-5"))?.thread).toBe(threadHash("t3-resumed"));
  });

  it("returns ids hashed and no text but the title", async () => {
    await makeT3([
      {
        id: "t3-private",
        provider: "claudeAgent",
        title: "Titled",
        lineage: { parentThreadId: "t3-private-parent" },
        sessions: [["claudeAgent", "claude-session-7"]],
      },
    ]);

    const out = JSON.stringify([...(await hostThreads(place))]);

    for (const text of [SECRET, "t3-private", "claude-session-7"]) expect(out).not.toContain(text);
  });

  it("is empty when T3 Code has no database", async () => {
    expect((await hostThreads(place)).size).toBe(0);
  });

  it("throws, naming the path, when the database cannot be read", async () => {
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFSP.writeFile(path, "not a database\n");

    await expect(hostThreads(place)).rejects.toThrow(`cannot read ${path}`);
  });

  it("writes nothing: no file appears beside the database, and none changes", async () => {
    await makeT3([
      {
        id: "t3-read-only",
        provider: "codex",
        title: "Read only",
        sessions: [["codex", "codex-rollout-8"]],
      },
    ]);
    const before = await files();

    expect((await hostThreads(place)).size).toBe(1);

    expect(await files()).toEqual(before);
    expect(before.map(([name]) => name)).toContain(".t3/userdata/statev2.sqlite");
  });
});

describe("hostLineage", () => {
  const read = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return hostLineage[0]!.facts(db.prepare(hostLineage[0]!.query).all() as never, place);
    } finally {
      db.close();
    }
  };

  it("gives each session its T3 thread, title and opener as hashes, as hostThreads does", async () => {
    await makeT3([
      {
        id: "t3-parent",
        provider: "claudeAgent",
        title: "Ship the lookup",
        sessions: [["claudeAgent", "claude-session-1", "claudeAgent"]],
      },
      {
        id: "t3-child",
        provider: "codex",
        title: "Review the lookup",
        lineage: { parentThreadId: "t3-parent", relationshipToParent: "subagent" },
        sessions: [
          ["codex", "codex-rollout-1", "codex"],
          ["codex", "codex-rollout-2", "codex"],
        ],
      },
      {
        id: "t3-fork",
        provider: "claudeAgent",
        title: "",
        // Older than the relationship, or one this version has no name for.
        lineage: { parentThreadId: "t3-parent", relationshipToParent: "mystery" },
        sessions: [["claudeAgent", "claude-session-2"]],
      },
      {
        id: "t3-legacy",
        provider: "codex",
        title: "An old child",
        lineage: { parentThreadId: "t3-child" },
        sessions: [["codex", "codex-rollout-3"]],
      },
    ]);

    const facts = read();
    const parent = threadHash("t3-parent");
    expect(facts).toEqual(
      expect.arrayContaining([
        {
          type: "usage-lineage",
          harness: "claude-code",
          threadId: threadHash("claude-session-1"),
          thread: parent,
          title: "Ship the lookup",
        },
        {
          type: "usage-lineage",
          harness: "codex",
          threadId: threadHash("codex-rollout-2"),
          thread: threadHash("t3-child"),
          title: "Review the lookup",
          opener: parent,
          relation: "subagent",
        },
        {
          type: "usage-lineage",
          harness: "claude-code",
          threadId: threadHash("claude-session-2"),
          thread: threadHash("t3-fork"),
          opener: parent,
          relation: "other",
        },
        {
          type: "usage-lineage",
          harness: "codex",
          threadId: threadHash("codex-rollout-3"),
          thread: threadHash("t3-legacy"),
          title: "An old child",
          opener: threadHash("t3-child"),
          relation: "subagent",
        },
      ]),
    );
    expect(facts).toHaveLength(5);
    // Hashes and titles only.
    expect(JSON.stringify(facts)).not.toMatch(/claude-session|codex-rollout|t3-|canary/u);
  });
});
