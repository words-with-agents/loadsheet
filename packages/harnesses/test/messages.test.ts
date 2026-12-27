import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { CANARY } from "@loadsheet/fixtures";
import type { Place } from "@loadsheet/kit";
import { threadHash } from "@loadsheet/kit";
import { readMessages, type Message, type SessionMessages } from "@loadsheet/kit/messages";
import { readTranscript } from "@loadsheet/kit/node";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { claudeTranscripts } from "../src/index.ts";
import { claudeMessages, codexMessages, piMessages } from "../src/messages.ts";

// An invented session, written by hand: one line of each kind in a main transcript, the subagent
// it started, a second session T3 Code drove, and a third with Claude Code's queue records. No
// line comes from a real transcript.
const CONFIG = NodePath.join(import.meta.dirname, "fixtures/messages");
const PROJECT = NodePath.join(CONFIG, "projects/-home-user-site");
const SESSION = "5e55a000-0000-4000-8000-00000000000a";
const DRIVEN = "5e55b000-0000-4000-8000-00000000000b";
const QUEUED = "5e55c000-0000-4000-8000-00000000000c";
const AGENT = "a1b2c3d4e5f60718";
const QUEUE_FILE = NodePath.join(PROJECT, `${QUEUED}.jsonl`);
const FILES = [
  NodePath.join(PROJECT, `${SESSION}.jsonl`),
  NodePath.join(PROJECT, SESSION, "subagents", `agent-${AGENT}.jsonl`),
  NodePath.join(PROJECT, `${DRIVEN}.jsonl`),
];
const PLACE: Place = { home: "/home/user", env: { CLAUDE_CONFIG_DIR: CONFIG } };
const SINCE = Date.parse("2026-01-10T00:00:00.000Z");
const UNTIL = Date.parse("2026-01-11T00:00:00.000Z");

const walk = async (since = SINCE, until = UNTIL, place = PLACE, maxLineBytes?: number) => {
  const sessions: SessionMessages[] = [];
  for await (const session of readMessages({
    place,
    formats: [claudeMessages],
    since,
    until,
    ...(maxLineBytes === undefined ? {} : { maxLineBytes }),
  })) {
    sessions.push(session);
  }
  return sessions;
};
/**
 * Writes invented transcripts, a file per name under `projects/`, and returns a walk over them
 * that gives every message of every session, in the order the walk yields them.
 */
const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) NodeFS.rmSync(dir, { recursive: true, force: true });
});
const placed = (files: Record<string, readonly object[]>): Place => {
  const config = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loadsheet-messages-"));
  scratch.push(config);
  for (const [name, records] of Object.entries(files)) {
    const path = NodePath.join(config, "projects", name);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  }
  return { home: "/home/user", env: { CLAUDE_CONFIG_DIR: config } };
};
const written = (files: Record<string, readonly object[]>) => {
  const place = placed(files);
  return async (
    since: number | string = SINCE,
    until: number | string = UNTIL,
    maxLineBytes?: number,
  ) =>
    (await walk(Number(new Date(since)), Number(new Date(until)), place, maxLineBytes)).flatMap(
      (session) => session.messages,
    );
};
const textOf = (message: Message) => (message.by === "harness" ? undefined : message.text);
/** Who wrote a message, and its text: all of it for what the user typed, else how it starts. */
const told = (message: Message) => {
  const { id: _id, at: _at, ...rest } = message;
  if (rest.by === "harness") return [rest] as const;
  const { text, ...by } = rest;
  return [by, by.by === "user" && by.kind !== "prompt" ? text : text.split(" ")[0]] as const;
};
const find = (sessions: readonly SessionMessages[], thread: string, child: boolean) =>
  sessions.find((session) => session.thread === threadHash(thread) && session.child === child)!;
const parse = (record: object, path = FILES[0]!) =>
  claudeMessages.parse(JSON.stringify(record), claudeMessages.initial(), {
    place: PLACE,
    source: claudeMessages.fromPath!(path),
    lineIndex: 0,
  });
/** Parses one line after another of the same file, as the walk does. */
const reader = (path = FILES[0]!) => {
  const state = claudeMessages.initial();
  const context = { place: PLACE, source: claudeMessages.fromPath!(path) };
  let lineIndex = 0;
  return (record: object) =>
    claudeMessages.parse(JSON.stringify(record), state, {
      ...context,
      lineIndex: lineIndex++,
    });
};
const USER = { by: "user", kind: "prompt" } as const;
const HARNESS_KEYS = ["at", "by", "id", "reason"];
const harness = (reason: string) => [{ by: "harness", reason }] as const;

describe("claudeMessages", () => {
  it("says who wrote each line of the main conversation", async () => {
    const main = find(await walk(), SESSION, false);
    expect(main).toMatchObject({ harness: "claude-code", via: "cli", project: "~/site" });
    expect(main.agent).toBeUndefined();
    expect(main.messages.map(told)).toEqual([
      [USER, "CANARY-LS-prompt"],
      [USER, ""],
      harness("compaction"),
      harness("meta"),
      harness("origin"),
      harness("tool-result"),
      harness("empty"),
      harness("wrapper"),
      harness("peer"),
      harness("interrupt"),
      [{ by: "wake", kind: "task" }, "<task-notification>CANARY-LS-wake"],
      [{ by: "agent", kind: "brief", call: threadHash("toolu_02") }, "CANARY-LS-brief"],
      [
        { by: "agent", kind: "result", call: threadHash("toolu_02"), agent: threadHash(AGENT) },
        "CANARY-LS-result",
      ],
      [{ by: "agent", kind: "prompt" }, "Delegated"],
      // A line no rule recognises is the user's.
      [USER, "CANARY-LS-unknown"],
      // Typed while the agent worked: an attachment, the second with an image beside its text.
      [{ by: "user", kind: "queued" }, "CANARY-LS-queued also update the changelog"],
      [{ by: "user", kind: "queued" }, "CANARY-LS-queued and match this screenshot"],
      // A notification Claude Code queued the same way.
      [{ by: "wake", kind: "task" }, "<task-notification>CANARY-LS-wake"],
      // A slash command with arguments, the expansion Claude Code wrote for it, one with none
      // and its output, then a shell line and its output.
      [{ by: "user", kind: "command" }, "/deploy CANARY-LS-args staging --dry-run"],
      harness("meta"),
      [{ by: "user", kind: "command" }, "/clear"],
      harness("wrapper"),
      [{ by: "user", kind: "command" }, "!ls CANARY-LS-shell"],
      harness("wrapper"),
      // Two subagents with the same brief, and each one's result.
      [{ by: "agent", kind: "brief", call: threadHash("toolu_04") }, "CANARY-LS-brief"],
      [{ by: "agent", kind: "brief", call: threadHash("toolu_05") }, "CANARY-LS-brief"],
      [
        {
          by: "agent",
          kind: "result",
          call: threadHash("toolu_04"),
          agent: threadHash("b1b2c3d4e5f60718"),
        },
        "CANARY-LS-result",
      ],
      [
        {
          by: "agent",
          kind: "result",
          call: threadHash("toolu_05"),
          agent: threadHash("c1b2c3d4e5f60718"),
        },
        "CANARY-LS-result",
      ],
      // A background subagent: its brief, and the notice that it started, which is no result.
      [{ by: "agent", kind: "brief", call: threadHash("toolu_07") }, "CANARY-LS-brief"],
      harness("tool-result"),
      // A tool result that names a subagent and answers no Agent call of this transcript.
      harness("tool-result"),
    ]);
    expect(main.lastReply?.text).toBe("CANARY-LS-reply Done for now.");
  });

  it("hands out no text for a line Claude Code wrote", async () => {
    const sessions = await walk();
    for (const message of sessions.flatMap((session) => session.messages)) {
      if (message.by === "harness") expect(Object.keys(message).sort()).toEqual(HARNESS_KEYS);
    }
    const text = JSON.stringify(sessions);
    for (const kind of ["summary", "meta", "origin", "wrapper", "peer", "stdout"]) {
      expect(text, kind).not.toContain(`${CANARY}-${kind}`);
    }
    expect(text).not.toContain("Request interrupted");
  });

  it("reads a tool's input and output from no line", async () => {
    const text = JSON.stringify(await walk());
    expect(text).not.toContain("CANARY-LS-tool-input");
    expect(text).not.toContain("CANARY-LS-tool-output");
    expect(text).not.toContain("CANARY-LS-synthetic");
  });

  it("takes of a line with two tool results only the one that answers the Agent call", async () => {
    const results = find(await walk(), SESSION, false).messages.filter(
      (message) => message.by === "agent" && message.kind === "result",
    );
    expect(results.map(textOf)).toEqual([
      "CANARY-LS-result There are 12 pages under docs.",
      "CANARY-LS-result Every link resolves.",
      "CANARY-LS-result Two links are broken.",
    ]);
  });

  it("tells two subagents with the same brief apart, and joins each to its result", async () => {
    const messages = find(await walk(), SESSION, false).messages;
    const briefs = messages.filter(
      (message) =>
        message.by === "agent" &&
        message.kind === "brief" &&
        message.text === "CANARY-LS-brief Check that every link on the page resolves.",
    );
    expect(briefs).toHaveLength(2);
    expect(new Set(briefs.map((brief) => brief.id)).size).toBe(2);
    const answers = briefs.map((brief) => {
      const call = brief.by === "agent" && brief.kind === "brief" ? brief.call : undefined;
      const result = messages.find(
        (message) => message.by === "agent" && message.kind === "result" && message.call === call,
      );
      return result?.by === "agent" && result.kind === "result"
        ? [result.agent, result.text]
        : undefined;
    });
    expect(answers).toEqual([
      [threadHash("b1b2c3d4e5f60718"), "CANARY-LS-result Every link resolves."],
      [threadHash("c1b2c3d4e5f60718"), "CANARY-LS-result Two links are broken."],
    ]);
  });

  it("gives every message and reply an id of its own, the same in every walk", async () => {
    const ids = (sessions: readonly SessionMessages[]) =>
      sessions.flatMap((session) => [
        ...session.messages.map((message) => message.id),
        ...(session.lastReply ? [session.lastReply.id] : []),
      ]);
    const first = ids(await walk());
    // 31 messages and a reply in the main conversation, 2 and 1 in its subagent's, 3 and 1 in the
    // driven one, 4 and 1 in the one with queue records.
    expect(first).toHaveLength(44);
    expect(new Set(first).size).toBe(first.length);
    expect(ids(await walk())).toEqual(first);
    for (const id of first) expect(id).toMatch(/^[0-9a-f]{16}$/u);
    // A narrower window gives the lines it holds the ids the wider one gave them.
    const late = ids(await walk(Date.parse("2026-01-10T10:14:41.000Z")));
    expect(late.length).toBeGreaterThan(0);
    expect(first).toEqual(expect.arrayContaining(late));
  });

  it("matches a fresh read when a session repeats, changes or falls back to the file", () => {
    const state = claudeMessages.initial();
    const source = claudeMessages.fromPath!(FILES[0]!);
    const sessions = [DRIVEN, DRIVEN, QUEUED, QUEUED, undefined, DRIVEN];
    for (const [lineIndex, sessionId] of sessions.entries()) {
      const line = {
        type: "user",
        uuid: `prompt-${lineIndex}`,
        sessionId,
        entrypoint: "cli",
        timestamp: "2026-01-10T10:00:00.000Z",
        message: { role: "user", content: "a prompt" },
      };
      const lines = claudeMessages.parseRecord(line, state, { place: PLACE, source, lineIndex });
      expect(lines).toEqual(parse(line));
      expect(lines[0]?.thread).toBe(threadHash(sessionId ?? SESSION));
      expect(JSON.stringify(state)).not.toContain(sessionId ?? SESSION);
    }
  });

  it("hashes a line's own id, and the block's index where a line holds several briefs", () => {
    const line = {
      type: "assistant",
      uuid: "0d000000-0000-4000-8000-000000000001",
      sessionId: SESSION,
      entrypoint: "cli",
      timestamp: "2026-01-10T10:00:00.000Z",
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        content: [
          { type: "text", text: "On it." },
          { type: "tool_use", id: "toolu_a", name: "Agent", input: { prompt: "one" } },
          { type: "tool_use", id: "toolu_b", name: "Agent", input: { prompt: "two" } },
        ],
      },
    };
    const said = parse(line).filter((each) => each.turn === undefined);
    expect(said.map((each) => (each.message ?? each.reply)!.id)).toEqual([
      threadHash(line.uuid),
      threadHash(`${line.uuid}#1`),
      threadHash(`${line.uuid}#2`),
    ]);
    // A line with no id of its own still gets one, the same each time.
    const { uuid: _uuid, ...bare } = line;
    const ids = () => parse(bare).flatMap((each) => (each.message ?? each.reply)?.id ?? []);
    expect(ids()).toHaveLength(3);
    expect(ids()).toEqual(ids());
  });

  it("gives a subagent a session of its own, with its brief and its result", async () => {
    const child = find(await walk(), SESSION, true);
    expect(child).toMatchObject({ via: "cli", project: "~/site", agent: threadHash(AGENT) });
    expect(child.messages.map(told)).toEqual([
      [{ by: "agent", kind: "brief" }, "CANARY-LS-brief"],
      harness("tool-result"),
    ]);
    expect(child.lastReply?.text).toBe("CANARY-LS-result There are 12 pages under docs.");
  });

  it("knows a child by its path when its lines do not say so", () => {
    const sub = NodePath.join(PROJECT, SESSION, "subagents", `agent-${AGENT}.jsonl`);
    expect(claudeMessages.fromPath!(sub)).toEqual({
      child: true,
      thread: threadHash(SESSION),
      agent: threadHash(AGENT),
    });
    expect(claudeMessages.fromPath!(FILES[0]!)).toEqual({
      child: false,
      thread: threadHash(SESSION),
    });
    // Its first message reads like any prompt: `isSidechain` alone makes it a brief, and so does
    // the path alone, on a line that names neither its session nor its subagent.
    const line = {
      type: "user",
      entrypoint: "cli",
      timestamp: "2026-01-10T10:00:00.000Z",
      message: { role: "user", content: "please fix the build" },
    };
    const [marked] = parse({ ...line, isSidechain: true, agentId: AGENT, sessionId: SESSION });
    expect(marked).toMatchObject({ child: true, message: { by: "agent", kind: "brief" } });
    const [placed] = parse(line, sub);
    expect(placed).toMatchObject({
      child: true,
      thread: threadHash(SESSION),
      agent: threadHash(AGENT),
      message: { by: "agent", kind: "brief", text: "please fix the build" },
    });
    expect(parse(line)[0]).toMatchObject({ child: false, message: USER });
  });

  it("calls no line of a subagent's file the user's", () => {
    const sub = NodePath.join(PROJECT, SESSION, "subagents", `agent-${AGENT}.jsonl`);
    const line = { entrypoint: "cli", timestamp: "2026-01-10T10:00:00.000Z" };
    const [command] = parse(
      { ...line, type: "user", message: { content: "<command-name>/clear</command-name>" } },
      sub,
    );
    expect(command!.message).toMatchObject({ by: "harness", reason: "wrapper" });
    const [queued] = parse(
      {
        ...line,
        type: "attachment",
        attachment: { type: "queued_command", prompt: "keep going", commandMode: "prompt" },
      },
      sub,
    );
    expect(queued!.message).toMatchObject({ by: "agent", kind: "prompt", text: "keep going" });
  });

  it("puts a line with no time in no window", () => {
    const line = {
      type: "user",
      sessionId: SESSION,
      entrypoint: "cli",
      message: { role: "user", content: "a prompt with no time" },
    };
    expect(parse(line)).toEqual([]);
    const dated = parse({ ...line, timestamp: "2026-01-10T10:00:00.000Z" });
    expect(dated.filter((each) => each.message !== undefined)).toHaveLength(1);
    expect(parse({ ...line, type: "assistant", message: { stop_reason: "end_turn" } })).toEqual([]);
  });

  it("tells a brief and a notification from a prompt in a session T3 Code drove", async () => {
    const driven = find(await walk(), DRIVEN, false);
    expect(driven.via).toBe("t3-code");
    expect(driven.messages.map(told)).toEqual([
      [{ by: "agent", kind: "prompt" }, "Act"],
      [{ by: "wake", kind: "pull" }, "Update"],
      [USER, "CANARY-LS-prompt"],
    ]);
  });

  it("counts the prompts the user wrote as the usage reader does", async () => {
    let spoke = 0;
    for (const path of FILES) {
      const read = await readTranscript(path, claudeTranscripts, undefined, { place: PLACE });
      for (const fact of [...read!.records, ...read!.tail]) {
        if (fact.type === "usage-turn" && fact.spoke) spoke += fact.spoke;
      }
    }
    const written = (await walk())
      // The session with queue records is not among the files usage read above.
      .filter((session) => session.thread !== threadHash(QUEUED))
      .flatMap((session) => session.messages)
      // An image alone is the user's too, and usage counts no prompt with no text as written. A
      // command and a queued message are the user's, and usage counts neither as a prompt.
      .filter((message) => message.by === "user" && message.kind === "prompt" && message.text);
    expect(spoke).toBe(3);
    expect(written).toHaveLength(spoke);
  });

  it("hands the caller the text of a prompt", async () => {
    const prompts = (await walk())
      .flatMap((session) => session.messages)
      .filter((message) => message.by === "user")
      .map(textOf);
    expect(prompts).toContain(`${CANARY}-prompt rename the helper in the sidebar`);
  });

  it("holds no text in its state", () => {
    const state = claudeMessages.initial();
    for (const path of [...FILES, QUEUE_FILE]) {
      const context = { place: PLACE, source: claudeMessages.fromPath!(path) };
      for (const [lineIndex, line] of NodeFS.readFileSync(path, "utf8").split("\n").entries()) {
        if (line) claudeMessages.parse(line, state, { ...context, lineIndex });
        expect(JSON.stringify(state)).not.toContain(CANARY);
      }
    }
    // Of a prompt it keeps nothing, not a hash: no line is matched to another by its text.
    expect(state).toEqual({ via: "cli", folder: "~/site" });
  });
});

describe("a prompt in Claude Code's queue", () => {
  const AT = Date.parse("2026-01-10T11:00:10.000Z");
  const queued = async (since?: number, until?: number) =>
    find(await walk(since, until), QUEUED, false)?.messages ?? [];
  const S = "5e55e000-0000-4000-8000-00000000000e";
  const FILE = `-home-user-site/${S}.jsonl`;
  const base = { sessionId: S, entrypoint: "cli", cwd: "/home/user/site" };
  let lines = 0;
  const user = (timestamp: string, content: unknown, more: object = {}) => ({
    ...base,
    type: "user",
    uuid: `1e000000-0000-4000-8000-${String((lines += 1)).padStart(12, "0")}`,
    timestamp,
    message: { role: "user", content },
    ...more,
  });
  const reply = (timestamp: string) => ({
    ...base,
    type: "assistant",
    uuid: `1e000000-0000-4000-8000-${String((lines += 1)).padStart(12, "0")}`,
    timestamp,
    message: {
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "On it." }],
    },
  });
  const queue = (timestamp: string, operation: string, more: object = {}) => ({
    type: "queue-operation",
    operation,
    timestamp,
    sessionId: S,
    ...more,
  });
  const delivery = (timestamp: string, prompt: unknown, name: string, more: object = {}) => ({
    ...base,
    type: "attachment",
    uuid: `1e000000-0000-4000-8000-${String((lines += 1)).padStart(12, "0")}`,
    timestamp,
    attachment: {
      type: "queued_command",
      prompt,
      commandMode: "prompt",
      source_uuid: name,
      delivery_id: `${name}-delivery`,
      ...more,
    },
  });
  const START = user("2026-01-10T11:00:00.000Z", "start");
  const ONE = "5e55f000-0000-4000-8000-000000000001";
  const TWO = "5e55f000-0000-4000-8000-000000000002";
  const QUEUED_BY_USER = { by: "user", kind: "queued" } as const;

  it("comes out where it is delivered: its user line, or the attachment", async () => {
    expect((await queued()).map((message) => [message.by, textOf(message), message.at])).toEqual([
      ["user", `${CANARY}-prompt write the parser`, Date.parse("2026-01-10T11:00:00.020Z")],
      // Typed while the agent worked, and delivered four minutes later by an attachment that
      // carries the time it was queued. The one queued beside it was never delivered: only its
      // enqueue holds it, which names nothing, and it does not come out.
      ["user", `${CANARY}-queued and update the changelog`, AT],
      ["user", `${CANARY}-prompt now run the build`, Date.parse("2026-01-10T11:05:00.020Z")],
      // A notification is a wake.
      [
        "wake",
        `<task-notification>${CANARY}-wake the build finished</task-notification>`,
        Date.parse("2026-01-10T11:06:00.000Z"),
      ],
    ]);
    expect((await queued()).map(({ id: _id, at: _at, ...by }) => by)).toMatchObject([
      USER,
      QUEUED_BY_USER,
      USER,
      { by: "wake", kind: "task" },
    ]);
  });

  it("gives a delivery the same id in every window that holds it", async () => {
    const all = await queued();
    const late = await queued(AT, Date.parse("2026-01-10T11:05:00.000Z"));
    expect(late.map(textOf)).toEqual([`${CANARY}-queued and update the changelog`]);
    expect(all.map((message) => message.id)).toContain(late[0]!.id);
    // The attachment reached the disk at 11:04 with the time the prompt was queued, 11:00:10: a
    // window that starts between the two does not hold it, so a caller overlaps its windows.
    expect(await queued(Date.parse("2026-01-10T11:03:00.000Z"), AT + 4 * 60_000)).toEqual([]);
  });

  it("does not let a prompt that left the queue swallow a later one with the same text (1a)", async () => {
    const read = written({
      [FILE]: [
        START,
        reply("2026-01-10T11:00:05.000Z"),
        // Queued, then dropped from the queue undelivered.
        queue("2026-01-10T11:00:10.000Z", "enqueue", { content: "run checks" }),
        queue("2026-01-10T11:00:20.000Z", "remove", {
          content: "run checks",
          reason: "cleared_on_cancel",
          commandUuid: ONE,
        }),
        // A screenshot with the same caption: its enqueue holds blocks, and an attachment delivers it.
        queue("2026-01-10T11:01:00.000Z", "enqueue", {
          content: [{ type: "image" }, { type: "text", text: "run checks" }],
        }),
        queue("2026-01-10T11:02:00.000Z", "remove", {
          content: "run checks",
          reason: "absorbed_mid_turn",
          commandUuid: TWO,
          deliveryId: `${TWO}-delivery`,
        }),
        delivery(
          "2026-01-10T11:01:00.000Z",
          [{ type: "image" }, { type: "text", text: "run checks" }],
          TWO,
        ),
      ],
    });
    const messages = await read();
    expect(messages.map(told)).toEqual([
      [USER, "start"],
      [{ ...QUEUED_BY_USER, undelivered: true }, "run checks"],
      [QUEUED_BY_USER, "run checks"],
    ]);
    expect(messages.map((message) => message.at).slice(1)).toEqual([
      Date.parse("2026-01-10T11:00:20.000Z"),
      Date.parse("2026-01-10T11:01:00.000Z"),
    ]);
    expect(messages[1]!.id).not.toBe(messages[2]!.id);
  });

  it("hands out a delivery whose enqueue is stamped before the window (1b)", async () => {
    const read = written({
      [FILE]: [
        user("2026-01-10T10:00:00.000Z", "start"),
        queue("2026-01-10T10:59:59.990Z", "enqueue", { content: "ship it" }),
        queue("2026-01-10T10:59:59.991Z", "dequeue"),
        user("2026-01-10T11:00:00.010Z", "ship it"),
      ],
    });
    // Two walks back to back: the mark falls between the enqueue and its delivery.
    expect(await read("2026-01-10T10:30:00.000Z", "2026-01-10T11:00:00.000Z")).toEqual([]);
    const second = await read("2026-01-10T11:00:00.000Z", "2026-01-10T12:00:00.000Z");
    expect(second.map(told)).toEqual([[USER, "ship"]]);
    // Two that overlap: the prompt is in both, under one id.
    const early = await read("2026-01-10T10:30:00.000Z", "2026-01-10T11:00:00.020Z");
    const late = await read("2026-01-10T10:59:00.000Z", "2026-01-10T12:00:00.000Z");
    expect(early.map(told)).toEqual([[USER, "ship"]]);
    expect(late.map((message) => message.id)).toEqual([second[0]!.id]);
    expect(early[0]!.id).toBe(second[0]!.id);
  });

  it("loses no prompt whose enqueue is the file's first dated line (1c)", async () => {
    const read = written({
      [FILE]: [
        queue("2026-01-10T11:00:00.000Z", "enqueue", { content: "write the parser" }),
        queue("2026-01-10T11:00:00.001Z", "dequeue"),
        user("2026-01-10T11:00:00.020Z", "write the parser"),
      ],
    });
    // A window that holds the enqueue and ends before the delivery has nothing, and the next has it.
    expect(await read("2026-01-10T10:00:00.000Z", "2026-01-10T11:00:00.010Z")).toEqual([]);
    const next = await read("2026-01-10T11:00:00.010Z", "2026-01-10T12:00:00.000Z");
    expect(next.map((message) => [message.by, textOf(message)])).toEqual([
      ["user", "write the parser"],
    ]);
  });

  it("hands out once a prompt the queue names both where it was dropped and where it was delivered", async () => {
    const read = written({
      [FILE]: [
        START,
        queue("2026-01-10T11:00:10.000Z", "enqueue", { content: "also fix the typo" }),
        // Dropped at 11:02, under the name its attachment carries, which is stamped 11:00:10.
        queue("2026-01-10T11:02:00.000Z", "remove", {
          content: "also fix the typo",
          reason: "not_carried_to_background",
          commandUuid: ONE,
        }),
        delivery("2026-01-10T11:00:10.000Z", "also fix the typo", ONE),
      ],
    });
    const both = await read("2026-01-10T11:00:05.000Z", "2026-01-10T12:00:00.000Z");
    expect(both.map(told)).toEqual([[QUEUED_BY_USER, "also fix the typo"]]);
    // Split across two windows, each hands it out, under the same id.
    const first = await read("2026-01-10T11:00:05.000Z", "2026-01-10T11:01:00.000Z");
    const second = await read("2026-01-10T11:01:00.000Z", "2026-01-10T12:00:00.000Z");
    expect(first.map(told)).toEqual([[QUEUED_BY_USER, "also fix the typo"]]);
    expect(second.map(told)).toEqual([
      [{ ...QUEUED_BY_USER, undelivered: true }, "also fix the typo"],
    ]);
    expect(first[0]!.at).toBe(Date.parse("2026-01-10T11:00:10.000Z"));
    expect(second[0]!.at).toBe(Date.parse("2026-01-10T11:02:00.000Z"));
    expect(new Set([both[0]!.id, first[0]!.id, second[0]!.id]).size).toBe(1);
  });

  it("hands out a prompt dropped from the queue, from the record that says so", () => {
    const read = reader();
    read(START);
    const remove = (more: object) =>
      read(queue("2026-01-10T11:00:20.000Z", "remove", { commandUuid: ONE, ...more }));
    const [dropped] = remove({ content: "never mind this", reason: "cleared_on_cancel" });
    expect(dropped!.message).toMatchObject({ ...QUEUED_BY_USER, text: "never mind this" });
    expect(dropped!.message!.at).toBe(Date.parse("2026-01-10T11:00:20.000Z"));
    // Its id is its name in the queue, the one an attachment for it would have.
    expect(read(delivery("2026-01-10T11:00:10.000Z", "never mind this", ONE))[0]!.message!.id).toBe(
      dropped!.message!.id,
    );
    // With no reason it was dropped too, and with no name it still has an id, the same each time.
    const bare = queue("2026-01-10T11:00:21.000Z", "remove", { content: "nor this" });
    const again = reader();
    again(START);
    expect(read(bare)[0]!.message).toMatchObject({ ...QUEUED_BY_USER, text: "nor this" });
    expect(again(bare)[0]!.message!.id).toMatch(/^[0-9a-f]{16}$/u);
    // One that was delivered is read where it was delivered, and one a hook dropped holds no text.
    for (const reason of ["absorbed_mid_turn", "delivered_to_agent", "stored_at_idle"]) {
      expect(remove({ content: "keep going", reason }), reason).toEqual([]);
    }
    expect(remove({ reason: "dropped_by_hook" })).toEqual([]);
    // A notification or a wrapped line that was dropped is no one's message.
    for (const content of [
      "<task-notification>done</task-notification>",
      "<local-command-stdout>ok</local-command-stdout>",
      '<teammate-message teammate_id="a">hello</teammate-message>',
      "",
    ]) {
      expect(remove({ content, reason: "cleared_on_cancel" }), content).toEqual([]);
    }
  });

  it("recovers a background handoff without a delivery and prefers a matching delivery", async () => {
    const handoff = queue("2026-01-10T11:02:00.000Z", "remove", {
      reason: "carried_to_background",
      content: "keep working",
      commandUuid: ONE,
    });
    const attachment = delivery("2026-01-10T11:00:10.000Z", "keep working", ONE);
    const since = "2026-01-10T11:00:05.000Z";
    const [recovered] = await written({ [FILE]: [START, handoff] })(since);
    expect(recovered).toMatchObject({ ...QUEUED_BY_USER, text: "keep working", undelivered: true });
    const both = await written({ [FILE]: [START, handoff, attachment] })(since);
    expect(both).toEqual([{ ...QUEUED_BY_USER, text: "keep working", id: recovered!.id, at: AT }]);
  });

  it("identifies a background replay and its foreground fallback as the same prompt", async () => {
    const stamp = "2026-01-10T11:00:10.000Z";
    const sessionId = "5e55e000-0000-4000-8000-00000000000f";
    const worker = `-home-user-site/${sessionId}.jsonl`;
    const handoff = queue("2026-01-10T11:02:00.000Z", "remove", {
      reason: "carried_to_background",
      content: "keep working",
      commandUuid: ONE,
    });
    const metadata = {
      ...delivery(stamp, "keep working", ONE, { origin: { kind: "human" } }),
      sessionId,
    };
    const replay = user(stamp, "keep working", { sessionId, uuid: ONE });
    const since = "2026-01-10T11:00:05.000Z";
    const [recovered] = await written({ [FILE]: [START, handoff] })(since);
    expect(recovered).toMatchObject({ ...QUEUED_BY_USER, text: "keep working" });
    const [delivered] = await written({ [worker]: [replay] })(since);
    expect(delivered).toMatchObject({ ...USER, text: "keep working", id: recovered!.id });

    const both = await written({ [FILE]: [START, handoff], [worker]: [metadata, replay] })(since);
    expect(both.filter((message) => message.id === recovered!.id)).toEqual(
      expect.arrayContaining([recovered, delivered]),
    );
    const breadcrumb = both.find((message) => message.by === "harness");
    expect(breadcrumb).toMatchObject({ reason: "origin" });
    expect(breadcrumb!.id).not.toBe(recovered!.id);
    const unique = [...new Map(both.map((message) => [message.id, message])).values()];
    expect(unique.flatMap((message) => textOf(message) ?? [])).toEqual(["keep working"]);
  });

  it("keeps the handoff prompt when first-seen deduplication sees a textless replay first", async () => {
    const sessionId = "5e55d000-0000-4000-8000-00000000000d";
    const worker = `-home-user-site/${sessionId}.jsonl`;
    const replay = user("2026-01-10T11:00:10.000Z", "keep working", {
      sessionId,
      uuid: ONE,
      origin: { kind: "human" },
    });
    const handoff = queue("2026-01-10T11:02:00.000Z", "remove", {
      reason: "carried_to_background",
      content: "keep working",
      commandUuid: ONE,
    });
    const messages = await written({ [FILE]: [START, handoff], [worker]: [replay] })(
      "2026-01-10T11:00:05.000Z",
    );
    expect(messages[0]).toMatchObject({ by: "harness", reason: "origin" });
    expect(Object.keys(messages[0]!).sort()).toEqual(HARNESS_KEYS);
    const seen = new Set<string>();
    const unique = messages.filter((message) => {
      if (seen.has(message.id)) return false;
      seen.add(message.id);
      return true;
    });
    expect(unique.flatMap((message) => textOf(message) ?? [])).toEqual(["keep working"]);
  });

  it("keeps UUID-less removal IDs stable after recovering an oversized row", async () => {
    const stamp = "2026-01-10T11:00:10.000Z";
    const read = written({
      [FILE]: [
        START,
        queue(stamp, "remove", { content: "x".repeat(1024) }),
        queue(stamp, "remove", { content: "keep working" }),
      ],
    });
    const since = "2026-01-10T11:00:05.000Z";
    const limited = await read(since, UNTIL, 512);
    const complete = await read(since, UNTIL, 2048);
    expect(limited.map(textOf)).toEqual(["keep working"]);
    expect(complete).toHaveLength(2);
    expect(complete[1]).toEqual(limited[0]);
    expect(complete[0]!.id).not.toBe(limited[0]!.id);
  });

  it("reads no enqueue and no dequeue, and no queue record in a subagent's file", () => {
    const main = reader();
    main(START);
    for (const content of [
      "keep going",
      "<task-notification>done</task-notification>",
      undefined,
    ]) {
      expect(main(queue("2026-01-10T11:00:10.000Z", "enqueue", { content }))).toEqual([]);
    }
    expect(main(queue("2026-01-10T11:00:11.000Z", "dequeue"))).toEqual([]);
    const sub = reader(NodePath.join(PROJECT, SESSION, "subagents", `agent-${AGENT}.jsonl`));
    sub(START);
    expect(
      sub(queue("2026-01-10T11:00:20.000Z", "remove", { content: "keep going", commandUuid: ONE })),
    ).toEqual([]);
  });

  it("tells an attachment as it tells a user line (2)", () => {
    const read = reader();
    read(START);
    // A command's output that was queued: its enqueue is not read, and its attachment is the harness's.
    const stdout = "<local-command-stdout>12 files changed</local-command-stdout>";
    expect(read(queue("2026-01-10T11:00:10.000Z", "enqueue", { content: stdout }))).toEqual([]);
    const [output] = read(delivery("2026-01-10T11:00:10.000Z", stdout, ONE));
    expect(output!.message).toMatchObject({ by: "harness", reason: "wrapper" });
    expect(Object.keys(output!.message!).sort()).toEqual(HARNESS_KEYS);
    // A notification with no tag around it: what the attachment says it is decides.
    const plain = "The build finished with exit code 0";
    expect(read(queue("2026-01-10T11:01:00.000Z", "enqueue", { content: plain }))).toEqual([]);
    const [notice] = read(
      delivery("2026-01-10T11:01:00.000Z", plain, TWO, {
        commandMode: "task-notification",
        origin: { kind: "task-notification" },
      }),
    );
    expect(notice!.message).toMatchObject({ by: "wake", kind: "task", text: plain });
    // A peer's message, one that names where it came from, and a slash command typed meanwhile.
    const told = (prompt: unknown, more: object = {}) =>
      read(delivery("2026-01-10T11:02:00.000Z", prompt, ONE, more))[0]!.message;
    expect(told('<teammate-message teammate_id="a">hello</teammate-message>')).toMatchObject({
      by: "harness",
      reason: "peer",
    });
    expect(told("hello", { origin: { kind: "peer" }, isMeta: true })).toMatchObject({
      by: "harness",
      reason: "meta",
    });
    expect(told("hello", { origin: { kind: "peer" } })).toMatchObject({
      by: "harness",
      reason: "origin",
    });
    expect(told("<command-name>/compact</command-name>")).toMatchObject({
      by: "user",
      kind: "command",
      text: "/compact",
    });
    expect(told("keep going")).toMatchObject({ ...QUEUED_BY_USER, text: "keep going" });
  });

  it("gives two lines with no id of their own, in two files of one thread, an id each (3)", async () => {
    // Neither line names its session, so both files' thread is the one their name gives.
    const bare = {
      type: "user",
      entrypoint: "cli",
      timestamp: "2026-01-10T11:00:00.000Z",
      message: { role: "user", content: "start" },
    };
    const read = written({
      [`-home-user-site/${S}.jsonl`]: [bare],
      [`-home-user-docs/${S}.jsonl`]: [bare],
    });
    const sessions = await read();
    expect(sessions.map(told)).toEqual([
      [USER, "start"],
      [USER, "start"],
    ]);
    expect(sessions[0]!.id).not.toBe(sessions[1]!.id);
    expect((await read()).map((message) => message.id)).toEqual(sessions.map(({ id }) => id));
  });

  it("tells apart two files that name their session only by path", () => {
    const bare = {
      type: "user",
      entrypoint: "cli",
      timestamp: "2026-01-10T10:00:00.000Z",
      message: { role: "user", content: "start" },
    };
    const [one] = reader(NodePath.join(PROJECT, `${SESSION}.jsonl`))(bare);
    const [two] = reader(NodePath.join(PROJECT, `${DRIVEN}.jsonl`))(bare);
    expect(one!.thread).not.toBe(two!.thread);
    expect(one!.message!.id).not.toBe(two!.message!.id);
    // The same file read again gives the same id.
    expect(reader(NodePath.join(PROJECT, `${SESSION}.jsonl`))(bare)[0]!.message!.id).toBe(
      one!.message!.id,
    );
  });
});

/** What `SessionMessages.turnEnd` tells a caller to do, to the letter. */
const waits = ({ turnEnd, messages }: SessionMessages) =>
  turnEnd?.how === "done" &&
  !messages.some(
    (message) =>
      message.at >= turnEnd.at &&
      !("undelivered" in message && message.undelivered) &&
      (message.by === "wake" ||
        (message.by === "user" && message.kind !== "command") ||
        (message.by === "agent" && message.kind === "prompt")),
  );

describe("the end of Claude Code's turn", () => {
  const ID = "5e55d000-0000-4000-8000-00000000000d";
  const at = (time: string) => `2026-01-10T${time}.000Z`;
  let lines = 0;
  const line = (type: string, time: string, more: object) => ({
    type,
    uuid: `0f000000-0000-4000-8000-${String(++lines).padStart(12, "0")}`,
    sessionId: ID,
    entrypoint: "cli",
    cwd: "/home/user/site",
    timestamp: at(time),
    ...more,
  });
  const says = (time: string, content: unknown, more: object = {}) =>
    line("user", time, { message: { role: "user", content }, ...more });
  const model = (time: string, stop: string | null | undefined, content: object[]) =>
    line("assistant", time, {
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        ...(stop === undefined ? {} : { stop_reason: stop }),
        content,
      },
    });
  const calls = (time: string) =>
    model(time, "tool_use", [{ type: "tool_use", id: "toolu_read", name: "Read", input: {} }]);
  const result = (time: string, more: object = {}) =>
    says(time, [{ type: "tool_result", tool_use_id: "toolu_read", content: "invented output" }], {
      toolUseResult: { ...more },
    });
  const replies = (time: string, stop: string | null | undefined = "end_turn") =>
    model(time, stop, [{ type: "text", text: "The footer links are renamed." }]);
  const working = [
    says("10:00:00", "rename the footer links"),
    calls("10:00:01"),
    result("10:00:02"),
  ];
  const finished = [...working, replies("10:00:03")];
  const DONE = { at: Date.parse(at("10:00:03")), how: "done" };
  const session = async (records: readonly object[], since = "00:00:00", until = "23:59:59") => {
    const found = await walk(
      Date.parse(at(since)),
      Date.parse(at(until)),
      placed({ [`-home-user-site/${ID}.jsonl`]: records }),
    );
    expect(found.length).toBeLessThan(2);
    return found[0];
  };

  it("is done at a reply the model ended its turn with, and the session waits on the user", async () => {
    const found = await session(finished);
    expect(found!.turnEnd).toEqual(DONE);
    expect(found!.lastReply?.at).toBe(DONE.at);
    expect(waits(found!)).toBe(true);
  });

  it("is gone once the user answers, and the session waits no longer", async () => {
    const found = await session([...finished, says("10:05:00", "now the header too")]);
    expect(found).not.toHaveProperty("turnEnd");
    expect(found!.messages.at(-1)).toMatchObject({ by: "user", kind: "prompt" });
    expect(waits(found!)).toBe(false);
  });

  it.each([
    ["after a tool call", working.slice(0, 2)],
    ["after a tool's result", working],
    ["after text with a tool call to come", [...working, replies("10:00:03", "tool_use")]],
    [
      "after a second turn's prompt and tool call",
      [...finished, says("10:05:00", "and the header"), calls("10:05:01")],
    ],
  ])("is absent while the agent works: %s", async (_name, records) => {
    const found = await session(records);
    expect(found).not.toHaveProperty("turnEnd");
    expect(waits(found!)).toBe(false);
  });

  it.each([
    [
      "Claude Code's marker",
      says("10:00:03", [{ type: "text", text: "[Request interrupted by user]" }]),
    ],
    ["a tool's result that says so", result("10:00:03", { interrupted: true })],
  ])("is interrupted where the user stopped the turn: %s", async (_name, stop) => {
    const found = await session([...working, stop]);
    expect(found!.turnEnd).toEqual({ at: DONE.at, how: "interrupted" });
    expect(waits(found!)).toBe(false);
  });

  it("is an error where a request failed for good", async () => {
    const failed = line("assistant", "10:00:03", {
      isApiErrorMessage: true,
      error: "invalid_request",
      message: {
        role: "assistant",
        model: "<synthetic>",
        stop_reason: "stop_sequence",
        content: [{ type: "text", text: "API Error: invented" }],
      },
    });
    const found = await session([...working, failed]);
    expect(found!.turnEnd).toEqual({ at: DONE.at, how: "error" });
    expect(found).not.toHaveProperty("lastReply");
    expect(waits(found!)).toBe(false);
  });

  it("is gone when a notification is the last line: the agent was woken, not left waiting", async () => {
    const notice = says(
      "10:05:00",
      "<task-notification>\n<status>completed</status>\n</task-notification>",
    );
    const found = await session([...finished, notice]);
    expect(found!.messages.at(-1)).toMatchObject({ by: "wake", kind: "task" });
    expect(found).not.toHaveProperty("turnEnd");
    expect(waits(found!)).toBe(false);
    // Delivered from the queue, it reads the same.
    const queued = line("attachment", "10:05:00", {
      attachment: {
        type: "queued_command",
        commandMode: "task-notification",
        prompt: "invented notice",
      },
    });
    const delivered = await session([...finished, queued]);
    expect(delivered!.messages.at(-1)).toMatchObject({ by: "wake", kind: "task" });
    expect(delivered).not.toHaveProperty("turnEnd");
  });

  it("stays done through what starts no turn: a command, its output, a prompt dropped from the queue", async () => {
    const found = await session([
      ...finished,
      says("10:05:00", "<command-name>/model</command-name>\n<command-args></command-args>"),
      says("10:05:01", "<local-command-stdout>invented output</local-command-stdout>"),
      line("queue-operation", "10:05:02", {
        operation: "remove",
        reason: "cleared",
        content: "never mind",
      }),
    ]);
    expect(found!.messages.map((message) => message.by)).toEqual([
      "user",
      "harness",
      "user",
      "harness",
      "user",
    ]);
    expect(found!.turnEnd).toEqual(DONE);
    expect(found!.messages.at(-1)).toMatchObject({ undelivered: true });
    expect(waits(found!)).toBe(true);
  });

  it("is absent in the window that cuts a turn before its end, and present in the one after", async () => {
    const first = await session(finished, "00:00:00", "10:00:03");
    expect(first!.messages).toHaveLength(2);
    expect(first).not.toHaveProperty("turnEnd");
    const second = await session(finished, "10:00:03");
    expect(second).toMatchObject({ messages: [], turnEnd: DONE });
    expect(waits(second!)).toBe(true);
    // A window that holds the tool's result alone says nothing of the turn.
    expect(await session(finished, "10:00:02", "10:00:03")).toMatchObject({
      messages: [{ by: "harness" }],
    });
    expect(await session(finished, "10:00:02", "10:00:03")).not.toHaveProperty("turnEnd");
  });

  it.each([null, undefined, "max_tokens"])(
    "is absent where the reply does not say the turn ended: stop_reason %s",
    async (stop) => {
      const reply = model("10:00:03", stop, [
        { type: "text", text: "The footer links are renamed." },
      ]);
      const found = await session([...working, reply]);
      expect(found!.lastReply?.at).toBe(DONE.at);
      expect(found).not.toHaveProperty("turnEnd");
    },
  );

  it("is a subagent's own in its file", async () => {
    const found = await walk(
      SINCE,
      UNTIL,
      placed({
        [`-home-user-site/${ID}.jsonl`]: working,
        [`-home-user-site/${ID}/subagents/agent-${AGENT}.jsonl`]: [
          says("10:00:01", "look for the footer", { isSidechain: true, agentId: AGENT }),
          { ...replies("10:00:02"), isSidechain: true, agentId: AGENT },
        ],
      }),
    );
    expect(found.map((each) => [each.child, each.turnEnd?.how])).toEqual([
      [false, undefined],
      [true, "done"],
    ]);
  });

  it("stops a turn where the usage reader counts it interrupted", () => {
    const read = (records: readonly object[]) => {
      const state = claudeTranscripts.initial();
      return records.flatMap((record) =>
        claudeTranscripts.parse(JSON.stringify(record), state, PLACE),
      );
    };
    const stopped = [...working, result("10:00:03", { interrupted: true })];
    const count = (records: readonly object[]) =>
      read(records).filter((fact) => fact.type === "usage-turn" && fact.interrupted === 1).length;
    expect(count(stopped)).toBe(1);
    expect(count(finished)).toBe(0);
  });
});

describe("a subagent that started", () => {
  const call = {
    type: "assistant",
    uuid: "0e000000-0000-4000-8000-000000000001",
    sessionId: SESSION,
    entrypoint: "cli",
    timestamp: "2026-01-10T10:00:00.000Z",
    message: {
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "tool_use", id: "toolu_t", name: "Agent", input: { prompt: "look" } }],
    },
  };
  const answer = (status: string | undefined) => ({
    type: "user",
    uuid: "0e000000-0000-4000-8000-000000000002",
    sessionId: SESSION,
    entrypoint: "cli",
    timestamp: "2026-01-10T10:00:01.000Z",
    toolUseResult: { ...(status === undefined ? {} : { status }), agentId: "d1b2c3d4e5f60718" },
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_t",
          content: [{ type: "text", text: "Spawned successfully. agent_id: internal-7" }],
        },
      ],
    },
  });

  it.each(["teammate_spawned", "async_launched", "remote_launched", undefined])(
    "is not its result: status %s",
    (status) => {
      const read = reader();
      read(call);
      const [line] = read(answer(status));
      expect(line!.message).toMatchObject({ by: "harness", reason: "tool-result" });
      expect(Object.keys(line!.message!).sort()).toEqual(HARNESS_KEYS);
    },
  );

  it("has a result once it has finished", () => {
    const read = reader();
    read(call);
    expect(read(answer("completed"))[0]!.message).toMatchObject({
      by: "agent",
      kind: "result",
      call: threadHash("toolu_t"),
      agent: threadHash("d1b2c3d4e5f60718"),
    });
  });
});

describe("a command Claude Code marked meta", () => {
  const line = (content: string, isMeta: boolean) => ({
    type: "user",
    sessionId: SESSION,
    entrypoint: "cli",
    timestamp: "2026-01-10T10:00:00.000Z",
    ...(isMeta ? { isMeta } : {}),
    message: { role: "user", content },
  });
  const WRAPPER =
    "<command-message>ultrareview</command-message>\n<command-name>/ultrareview</command-name>\n<command-args>the diff</command-args>";
  const COMMAND = { by: "user", kind: "command", text: "/ultrareview the diff" };

  it("is the user's command, when the line itself is the command", () => {
    expect(reader()(line(WRAPPER, true))[0]!.message).toMatchObject(COMMAND);
  });

  it("comes out once when a plain line and a meta line both hold it", () => {
    const read = reader();
    expect(read(line(WRAPPER, false))[0]!.message).toMatchObject(COMMAND);
    const [twin] = read(line(WRAPPER, true));
    expect(twin!.message).toMatchObject({ by: "harness", reason: "meta" });
    expect(Object.keys(twin!.message!).sort()).toEqual(HARNESS_KEYS);
    // Typed again after another line, it is a command again.
    read(line("<local-command-stdout>done</local-command-stdout>", false));
    expect(read(line(WRAPPER, true))[0]!.message).toMatchObject(COMMAND);
  });

  it("is two commands when it is typed twice, with a reply between or with none (4)", () => {
    const REVIEW = "<command-name>/review</command-name>";
    const meta = (uuid: string) => ({ ...line(REVIEW, true), uuid });
    const answer = {
      type: "assistant",
      uuid: "0f000000-0000-4000-8000-000000000002",
      sessionId: SESSION,
      entrypoint: "cli",
      timestamp: "2026-01-10T10:00:01.000Z",
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "Reviewed." }],
      },
    };
    const read = reader();
    const [first] = read(meta("0f000000-0000-4000-8000-000000000001"));
    read(answer);
    const [second] = read(meta("0f000000-0000-4000-8000-000000000003"));
    const [third] = read(meta("0f000000-0000-4000-8000-000000000004"));
    for (const said of [first, second, third]) {
      expect(said!.message).toMatchObject({ by: "user", kind: "command", text: "/review" });
    }
    expect(new Set([first, second, third].map((said) => said!.message!.id)).size).toBe(3);
    // A plain line, a reply, then the meta line: the line before it is not its twin.
    read(line(REVIEW, false));
    read(answer);
    expect(read(meta("0f000000-0000-4000-8000-000000000005"))[0]!.message).toMatchObject({
      by: "user",
      kind: "command",
    });
  });

  it("leaves a skill's body, and a shell line marked meta, the harness's", () => {
    const read = reader();
    for (const body of ["# Review\nRead the diff and report.", "<bash-input>ls</bash-input>"]) {
      const [said] = read(line(body, true));
      expect(said!.message).toMatchObject({ by: "harness", reason: "meta" });
      expect(Object.keys(said!.message!).sort()).toEqual(HARNESS_KEYS);
    }
  });

  it("tracks 3,000 concurrent subagent calls and clears state.calls when answered", () => {
    const N = 3000;
    const state = claudeMessages.initial();
    const context = { place: PLACE, source: claudeMessages.fromPath!(FILES[0]!) };
    let lineIndex = 0;
    const send = (record: object) =>
      claudeMessages.parse(JSON.stringify(record), state, { ...context, lineIndex: lineIndex++ });
    for (let i = 0; i < N; i++) {
      send({
        type: "assistant",
        uuid: `a-${i}`,
        sessionId: SESSION,
        entrypoint: "cli",
        timestamp: "2026-01-10T10:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "tool_use", id: `toolu_${i}`, name: "Agent", input: { prompt: "go" } }],
        },
      });
    }
    expect(state.calls?.size).toBe(N);
    let results = 0;
    for (let i = 0; i < N; i++) {
      const [said] = send({
        type: "user",
        uuid: `u-${i}`,
        sessionId: SESSION,
        entrypoint: "cli",
        timestamp: "2026-01-10T10:00:01.000Z",
        toolUseResult: { agentId: `ag_${i}`, status: "completed" },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: `ok ${i}` }],
        },
      });
      if (
        said?.message?.by === "agent" &&
        said.message.kind === "result" &&
        said.message.call === threadHash(`toolu_${i}`) &&
        said.message.agent === threadHash(`ag_${i}`)
      ) {
        results += 1;
      }
    }
    expect(results).toBe(N);
    expect(state.calls).toBeUndefined();
  });

  it("caches agentId hashes per state without leaking raw ids and hashes ids lazily", () => {
    const sub = NodePath.join(PROJECT, SESSION, "subagents", `agent-${AGENT}.jsonl`);
    const state = claudeMessages.initial();
    const source = claudeMessages.fromPath!(sub);
    const agents = [AGENT, AGENT, "other-agent-1", "other-agent-1", undefined, AGENT];
    for (const [lineIndex, agentId] of agents.entries()) {
      const line = {
        type: "user",
        isSidechain: true,
        uuid: `sub-${lineIndex}`,
        sessionId: SESSION,
        ...(agentId === undefined ? {} : { agentId }),
        entrypoint: "cli",
        timestamp: "2026-01-10T10:00:00.000Z",
        message: { role: "user", content: "subagent brief" },
      };
      const lines = claudeMessages.parseRecord(line, state, { place: PLACE, source, lineIndex });
      expect(lines).toEqual(parse(line, sub));
      expect(lines[0]?.agent).toBe(threadHash(agentId ?? AGENT));
      expect(JSON.stringify(state)).not.toContain(agentId ?? AGENT);
    }

    // Harness user lines hash `user-metadata|<uuid>`; textless assistant lines emit only a turn mark.
    const next = reader();
    const toolResult = next({
      type: "user",
      uuid: "u-tr-1",
      sessionId: SESSION,
      entrypoint: "cli",
      timestamp: "2026-01-10T10:01:00.000Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok" }],
      },
      toolUseResult: { stdout: "ok" },
    });
    expect(toolResult).toEqual([
      {
        via: "cli",
        project: "unknown",
        child: false,
        thread: threadHash(SESSION),
        message: {
          by: "harness",
          reason: "tool-result",
          id: threadHash("user-metadata|u-tr-1"),
          at: Date.parse("2026-01-10T10:01:00.000Z"),
        },
      },
    ]);
    const toolUse = next({
      type: "assistant",
      uuid: "a-tu-1",
      sessionId: SESSION,
      entrypoint: "cli",
      timestamp: "2026-01-10T10:01:05.000Z",
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "tool_use", id: "tu-2", name: "Read", input: { file_path: "a.ts" } }],
        stop_reason: "tool_use",
      },
    });
    expect(toolUse).toEqual([
      {
        via: "cli",
        project: "unknown",
        child: false,
        thread: threadHash(SESSION),
        turn: { at: Date.parse("2026-01-10T10:01:05.000Z"), state: "open" },
      },
    ]);
  });

  it("extracts command names with whitespace and leading slashes in linear time", () => {
    const parseCmd = (content: string) => {
      const out = parse({
        type: "user",
        uuid: "u-cmd",
        sessionId: SESSION,
        entrypoint: "cli",
        timestamp: "2026-01-10T10:00:00.000Z",
        message: { role: "user", content },
      });
      const msg = out[0]?.message;
      return msg && msg.by === "user" && msg.kind === "command" ? msg.text : undefined;
    };

    expect(parseCmd("<command-name>/commit</command-name>")).toBe("/commit");
    expect(parseCmd("<command-name>  /commit  </command-name>")).toBe("/commit");
    expect(parseCmd("<command-name>  /  commit  </command-name>")).toBe("/  commit");
    expect(parseCmd("<command-name>///</command-name>")).toBe("///");
    expect(parseCmd("<command-name>   </command-name>")).toBeUndefined();
    expect(parseCmd("<command-name>/</command-name>")).toBeUndefined();
    expect(
      parseCmd("<command-message>hi</command-message><command-name> /foo </command-name>"),
    ).toBe("/foo");

    // Unclosed tag with thousands of spaces (cubic ReDoS previously) finishes linearly.
    const t0 = performance.now();
    expect(parseCmd(`<command-name>${" ".repeat(10_000)}x`)).toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("@loadsheet/harnesses/messages", () => {
  const dist = NodePath.join(import.meta.dirname, "../dist");

  // Runs on the built package, so `pnpm build` comes first.
  it("is in no chunk the package's other entries load", () => {
    const reached = new Set<string>();
    const reach = (file: string) => {
      if (reached.has(file)) return;
      reached.add(file);
      const source = NodeFS.readFileSync(NodePath.join(dist, file), "utf8");
      for (const [, next] of source.matchAll(/from\s*"\.\/([^"]+)"|import\("\.\/([^"]+)"\)/gu)) {
        if (next) reach(next);
      }
    };
    reach("index.mjs");
    expect([...reached]).not.toContain("messages.mjs");
    for (const file of reached) {
      const source = NodeFS.readFileSync(NodePath.join(dist, file), "utf8");
      expect(source, file).not.toContain("claudeMessages");
      expect(source, file).not.toContain("codexMessages");
      expect(source, file).not.toContain("piMessages");
      expect(source, file).not.toContain("hostThreads");
    }
    const entry = NodeFS.readFileSync(NodePath.join(dist, "messages.mjs"), "utf8");
    expect(entry).toContain("claudeMessages");
    expect(entry).toContain("codexMessages");
    expect(entry).toContain("piMessages");
    expect(entry).toContain("hostThreads");
  });

  it("marks built-in message formats freshInitialState with fresh unshared initial states", () => {
    for (const fmt of [claudeMessages, codexMessages, piMessages]) {
      expect(fmt.freshInitialState, fmt.harness).toBe(true);
      const a = fmt.initial();
      const b = fmt.initial();
      expect(a).toEqual(b);
      expect(a).not.toBe(b);
    }
  });
});
