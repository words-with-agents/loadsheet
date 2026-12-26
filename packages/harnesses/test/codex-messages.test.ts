import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { CANARY } from "@loadsheet/fixtures";
import type { Place } from "@loadsheet/kit";
import { threadHash } from "@loadsheet/kit";
import { readMessages, type Message, type SessionMessages } from "@loadsheet/kit/messages";
import { readTranscript } from "@loadsheet/kit/node";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { codexTranscripts } from "../src/index.ts";
import { codexMessages } from "../src/messages.ts";

// Invented rollouts, written by hand: a main session with one line of each kind, the subagent it
// started with a copy of its turns, a fork, a session T3 Code drove, a task T3 Code delegated, a
// subagent of an older Codex whose brief is a user message, and a session of a Codex that wrote no
// ids. No line comes from a real rollout.
const HOME = NodePath.join(import.meta.dirname, "fixtures/messages/codex");
const DAY = NodePath.join(HOME, "sessions/2026/01/10");
const MAIN = "019b0000-0000-7000-8000-00000000000a";
const DRIVEN = "019b0000-0000-7000-8000-00000000000b";
const CHILD = "019b0000-0000-7000-8000-00000000000c";
const FORK = "019b0000-0000-7000-8000-00000000000d";
const OLD_CHILD = "019b0000-0000-7000-8000-00000000000e";
const DELEGATE = "019b0000-0000-7000-8000-00000000000f";
const LEGACY = "019b0000-0000-7000-8000-000000000010";
const rollout = (time: string, id: string, dir = DAY) =>
  NodePath.join(dir, `rollout-2026-01-10T${time}-${id}.jsonl`);
const LEGACY_FILE = rollout("11-40-00", LEGACY);
// Every file where each turn has one prompt, so the walk and usage can be compared.
const FILES = [
  rollout("10-00-00", MAIN),
  rollout("10-00-06", CHILD),
  rollout("10-40-00", FORK),
  rollout("11-00-00", DRIVEN),
  rollout("11-30-00", OLD_CHILD),
  rollout("11-20-00", DELEGATE, NodePath.join(HOME, "archived_sessions")),
];
const PLACE: Place = { home: "/home/user", env: { CODEX_HOME: HOME } };
const SINCE = Date.parse("2026-01-10T00:00:00.000Z");
const UNTIL = Date.parse("2026-01-11T00:00:00.000Z");

const walk = async (since = SINCE, until = UNTIL, place = PLACE) => {
  const sessions: SessionMessages[] = [];
  for await (const session of readMessages({
    place,
    formats: [codexMessages],
    since,
    until,
  })) {
    sessions.push(session);
  }
  return sessions;
};
/** Who wrote a message, and how its text starts. */
const told = (message: Message) => {
  const { id: _id, at: _at, ...rest } = message;
  if (rest.by === "harness") return [rest] as const;
  const { text, ...by } = rest;
  return [by, text.split(" ")[0]] as const;
};
const main = (sessions: readonly SessionMessages[], thread: string) =>
  sessions.find((session) => session.thread === threadHash(thread) && !session.child)!;
const child = (sessions: readonly SessionMessages[], agent: string) =>
  sessions.find(
    (session) => session.child && (session.agent ?? session.thread) === threadHash(agent),
  )!;
/** Parses one line after another of the same file, as the walk does. */
const reader = (path = FILES[0]!) => {
  const state = codexMessages.initial();
  const context = { place: PLACE, source: codexMessages.fromPath!(path) };
  let lineIndex = 0;
  const parse = (line: string) =>
    codexMessages.parse(line, state, { ...context, lineIndex: lineIndex++ });
  return Object.assign((record: object) => parse(JSON.stringify(record)), { parse });
};
const at = (time: string) => `2026-01-10T${time}.000Z`;
const meta = (payload: Record<string, unknown> = {}) => ({
  timestamp: at("09:00:00"),
  type: "session_meta",
  payload: {
    id: MAIN,
    timestamp: at("09:00:00"),
    cwd: "/home/user/site",
    source: "cli",
    ...payload,
  },
});
const started = (time: string, startedAt: string | undefined = time) => ({
  timestamp: at(time),
  type: "event_msg",
  payload: {
    type: "task_started",
    ...(startedAt === undefined ? {} : { started_at: Date.parse(at(startedAt)) / 1000 }),
  },
});
const user = (time: string, text: string, more: Record<string, unknown> = {}) => ({
  timestamp: at(time),
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }], ...more },
});
const spawn = (args: object, namespace?: string) => ({
  timestamp: at("09:00:01"),
  type: "response_item",
  payload: {
    type: "function_call",
    name: "spawn_agent",
    namespace,
    call_id: "call_spawn",
    arguments: JSON.stringify(args),
  },
});
const USER = { by: "user", kind: "prompt" } as const;
const HARNESS_KEYS = ["at", "by", "id", "reason"];
const harness = (reason: string) => [{ by: "harness", reason }] as const;

describe("codexMessages", () => {
  it("ignores a same-named MCP tool call", () => {
    const read = reader();
    read(meta());
    expect(read(spawn({ message: `${CANARY}-tool arguments` }, "mcp__jobs"))).toEqual([]);
  });

  it.each([undefined, "collaboration", "multi_agent_v1"])(
    "reads a built-in spawn brief with namespace %s",
    (namespace) => {
      const read = reader();
      read(meta());
      expect(read(spawn({ message: "Review the diff" }, namespace))[0]?.message).toMatchObject({
        by: "agent",
        kind: "brief",
        call: threadHash("call_spawn"),
        text: "Review the diff",
      });
    },
  );

  it("reads the text items of a structured spawn brief in order", () => {
    const read = reader();
    read(meta());
    const items = [
      { type: "text", text: "Check the screenshot" },
      { type: "local_image", path: "/home/user/screenshot.png" },
      { type: "text", text: "Then check the diff" },
    ];
    expect(read(spawn({ items }))[0]?.message).toMatchObject({
      by: "agent",
      kind: "brief",
      call: threadHash("call_spawn"),
      text: "Check the screenshot\nThen check the diff",
    });
  });

  it("keeps a reference-backed fork's own pre-turn reply but suppresses marked copies", () => {
    const read = reader();
    read(
      meta({
        id: FORK,
        forked_from_id: MAIN,
        history_base: { thread_id: MAIN, end_ordinal_exclusive: 12 },
      }),
    );
    const reply = {
      timestamp: at("09:00:01"),
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Injected in this fork" }],
      },
    };
    expect(read(reply)[0]).toMatchObject({
      thread: threadHash(FORK),
      reply: { text: "Injected in this fork" },
    });
    const copied = { ...user("09:00:02", "Inherited"), metadata: { inherited_user_message: true } };
    expect(told(read(copied)[0]!.message!)).toEqual(harness("other"));
  });

  it("says who wrote each line of the main conversation", async () => {
    const session = main(await walk(), MAIN);
    expect(session).toMatchObject({ harness: "codex", via: "codex_cli_rs", project: "~/site" });
    expect(session.agent).toBeUndefined();
    expect(session.messages.map(told)).toEqual([
      harness("meta"),
      harness("meta"),
      [USER, "CANARY-LS-prompt"],
      [{ by: "agent", kind: "brief", call: threadHash("call_spawn") }, "CANARY-LS-brief"],
      harness("peer"),
      [
        {
          by: "agent",
          kind: "result",
          call: threadHash("call_spawn"),
          agent: threadHash(CHILD),
        },
        "CANARY-LS-result",
      ],
      // A finished subagent returns one answer, and an author no event named returned none.
      [{ by: "agent", kind: "prompt" }, "CANARY-LS-late"],
      [{ by: "agent", kind: "prompt" }, "CANARY-LS-stray"],
      [USER, "CANARY-LS-request"],
      harness("interrupt"),
      [USER, ""],
      harness("wrapper"),
      harness("meta"),
      [
        { by: "wake", kind: "other" },
        '<subagent_notification>\n{"agent_id":"x","status":{"completed":"CANARY-LS-notified',
      ],
      harness("empty"),
      // A notification's tag is the user's own text where T3 Code did not start the session.
      [USER, "<task-notification>CANARY-LS-typed"],
    ]);
    expect(session.lastReply?.text).toBe(`${CANARY}-reply the footer links are renamed`);
  });

  it("hands out the request, without the IDE's state before it", async () => {
    const texts = main(await walk(), MAIN).messages.map((message) =>
      message.by === "harness" ? undefined : message.text,
    );
    expect(texts).toContain(`${CANARY}-request fix the header`);
    expect(texts).toContain(`${CANARY}-prompt rename the footer links`);
  });

  it("hands out no text for a line Codex wrote", async () => {
    const written = (await walk())
      .flatMap((session) => session.messages)
      .filter((message) => message.by === "harness");
    expect(written.length).toBeGreaterThan(8);
    for (const message of written) expect(Object.keys(message).sort()).toEqual(HARNESS_KEYS);
  });

  it("reads no tool's input or output but a spawn's brief, no event's echo and no compaction", async () => {
    const all = JSON.stringify(await walk());
    for (const kept of ["tool-input", "tool-output", "sent", "header", "compacted", "world"]) {
      expect(all).not.toContain(`${CANARY}-${kept}`);
    }
    expect(all).not.toContain(`${CANARY}-developer`);
    expect(all.split(`${CANARY}-prompt`)).toHaveLength(2);
  });

  it("gives a subagent a session of its own, and none of the history it copied", async () => {
    const session = child(await walk(), CHILD);
    expect(session).toMatchObject({
      child: true,
      thread: threadHash(MAIN),
      agent: threadHash(CHILD),
      via: "codex_cli_rs",
    });
    // Its parent's prompt, copied twice; the brief and a later message, their bodies encrypted.
    expect(session.messages.map(told)).toEqual([
      harness("other"),
      harness("peer"),
      harness("meta"),
      harness("other"),
      harness("peer"),
    ]);
    expect(session.lastReply?.text).toBe(`${CANARY}-answer three links are dead`);
  });

  it("calls a subagent's user message its brief, whoever started it", async () => {
    const sessions = await walk();
    const old = child(sessions, OLD_CHILD);
    expect(old).toMatchObject({ thread: threadHash(MAIN), agent: threadHash(OLD_CHILD) });
    expect(old.messages.map(told)).toEqual([
      [{ by: "agent", kind: "brief" }, "CANARY-LS-old-brief"],
    ]);
    // A task T3 Code delegated names no parent: its thread is its own, as usage keys it.
    const delegate = child(sessions, DELEGATE);
    expect(delegate).toMatchObject({ thread: threadHash(DELEGATE), via: "T3 Code" });
    expect(delegate.agent).toBeUndefined();
    expect(delegate.messages.map(told)).toEqual([
      harness("meta"),
      [{ by: "agent", kind: "brief" }, "CANARY-LS-delegated"],
    ]);
    for (const session of sessions.filter((session) => session.child)) {
      expect(session.messages.filter((message) => message.by === "user")).toEqual([]);
    }
  });

  it("does not repeat a parent's prompts in a fork", async () => {
    const fork = main(await walk(), FORK);
    expect(fork.messages.map(told)).toEqual([
      harness("other"),
      harness("meta"),
      [USER, "CANARY-LS-forked"],
    ]);
    expect(fork.lastReply?.text).toBe(`${CANARY}-fork-reply the links are teal`);
    // The copy alone: no message with text, and no reply.
    const copy = main(await walk(SINCE, Date.parse(at("10:40:01"))), FORK);
    expect(copy.messages.map(told)).toEqual([harness("other")]);
    expect(copy.lastReply).toBeUndefined();
  });

  it("ends a copy at a task that does not say when it started, where usage keeps skipping", () => {
    const read = reader();
    read(meta({ forked_from_id: FORK }));
    expect(read(user("09:00:00", "an old prompt"))[0]!.message).toMatchObject({ by: "harness" });
    read(started("09:00:01", undefined));
    expect(read(user("09:00:02", "a new prompt"))[0]!.message).toMatchObject(USER);
  });

  it("tells a brief and a notification from a prompt in a session T3 Code drove", async () => {
    const driven = main(await walk(), DRIVEN);
    expect(driven.via).toBe("T3 Code");
    expect(driven.messages.map(told)).toEqual([
      [{ by: "agent", kind: "prompt" }, "Act"],
      [{ by: "wake", kind: "pull" }, "Update"],
      [USER, "CANARY-LS-driven"],
    ]);
  });

  it("counts the prompts the user wrote as the usage reader does", async () => {
    let spoke = 0;
    for (const path of FILES) {
      const read = await readTranscript(path, codexTranscripts, undefined, { place: PLACE });
      for (const fact of [...read!.records, ...read!.tail]) {
        if (fact.type === "usage-turn" && fact.spoke) spoke += fact.spoke;
      }
    }
    const written = (await walk())
      // Usage counts a turn's first prompt; the walk hands out a second sent while the agent
      // worked too. That session has one, so it is not compared.
      .filter((session) => session.thread !== threadHash(LEGACY))
      .flatMap((session) => session.messages)
      // An image alone is the user's too, and usage counts no prompt with no text as written.
      .filter((message) => message.by === "user" && message.text);
    expect(spoke).toBe(5);
    expect(written).toHaveLength(spoke);
  });

  it("gives every message and reply an id of its own, the same in every walk", async () => {
    const ids = (sessions: readonly SessionMessages[]) =>
      sessions.flatMap((session) => [
        ...session.messages.map((message) => message.id),
        ...(session.lastReply === undefined ? [] : [session.lastReply.id]),
      ]);
    const first = ids(await walk());
    expect(first.length).toBeGreaterThan(30);
    expect(new Set(first).size).toBe(first.length);
    for (const id of first) expect(id).toMatch(/^[0-9a-f]{16}$/u);
    expect(ids(await walk())).toEqual(first);
    // A narrower window gives the same lines the same ids.
    const late = ids(await walk(Date.parse(at("10:10:00"))));
    expect(late.length).toBeLessThan(first.length);
    expect(first).toEqual(expect.arrayContaining(late));
  });

  it("hashes the session's id with the item's, so a copied line has another id than its source", () => {
    const line = user("09:00:05", "a prompt", { id: "msg_1" });
    const own = reader();
    own(meta());
    const fork = reader();
    fork(meta({ id: FORK, forked_from_id: MAIN }));
    expect(own(line)[0]!.message!.id).toBe(threadHash(`${threadHash(MAIN)}|message|msg_1`));
    expect(fork(line)[0]!.message!.id).toBe(threadHash(`${threadHash(FORK)}|message|msg_1`));
  });

  it("falls back to the call's id, then to the line's ordinal", () => {
    const read = reader();
    read(meta());
    const spawn = {
      timestamp: at("09:00:05"),
      type: "response_item",
      ordinal: 7,
      payload: {
        type: "function_call",
        name: "spawn_agent",
        call_id: "call_1",
        arguments: JSON.stringify({ message: "a brief" }),
      },
    };
    expect(read(spawn)[0]!.message).toMatchObject({
      id: threadHash(`${threadHash(MAIN)}|call|call_1`),
      by: "agent",
      kind: "brief",
      call: threadHash("call_1"),
      text: "a brief",
    });
    expect(read({ ...user("09:00:06", "a prompt"), ordinal: 8 })[0]!.message!.id).toBe(
      threadHash(`${threadHash(MAIN)}|#8`),
    );
  });

  it("gives two lines with no id of their own, written in one millisecond, an id each", async () => {
    const legacy = main(await walk(), LEGACY);
    expect(legacy.messages.map(told)).toEqual([
      [USER, "CANARY-LS-legacy"],
      [USER, "CANARY-LS-legacy"],
    ]);
    const [one, two] = legacy.messages;
    expect(one!.at).toBe(two!.at);
    expect(one!.id).not.toBe(two!.id);
    expect(legacy.lastReply!.id).not.toBe(two!.id);
    expect(main(await walk(), LEGACY)).toEqual(legacy);
  });

  it("calls a line no rule recognises the user's, before any session line too", () => {
    const read = reader();
    const [line] = read(user("09:00:05", "a prompt with no session"));
    expect(line).toMatchObject({
      via: "unknown",
      project: "unknown",
      child: false,
      thread: threadHash(MAIN),
      message: { ...USER, text: "a prompt with no session" },
    });
  });

  it("puts a line with no time in no window, and skips what is not JSON", () => {
    const read = reader();
    read(meta());
    const { timestamp: _timestamp, ...undated } = user("09:00:05", "a prompt");
    expect(read(undated)).toEqual([]);
    expect(read.parse('{"type":"response_item","payload":')).toEqual([]);
  });

  it("does not decode a compaction, and reads a prompt that only names one", () => {
    const read = reader();
    read(meta());
    expect(
      read.parse(`{"timestamp":"${at("09:00:05")}","type":"compacted","payload":{not json`),
    ).toEqual([]);
    expect(read(user("09:00:06", '"type":"compacted"'))[0]!.message).toMatchObject(USER);
  });

  it("calls an answer a result only after its subagent finished, and once", () => {
    const read = reader();
    read(meta());
    const event = (kind: string, id: string) => ({
      timestamp: at("09:00:10"),
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "SubAgentActivity", kind, id, agent_thread_id: CHILD, agent_path: "/root/a" },
      },
    });
    let sent = 0;
    const answer = () => ({
      timestamp: at("09:00:11"),
      type: "response_item",
      payload: {
        type: "agent_message",
        id: `amsg_${(sent += 1)}`,
        author: "/root/a",
        recipient: "/root",
        content: [{ type: "input_text", text: "an answer" }],
      },
    });
    const AGENT = { by: "agent", kind: "prompt" };
    const RESULT = {
      by: "agent",
      kind: "result",
      call: threadHash("call_a"),
      agent: threadHash(CHILD),
    };
    // Finished, but no event said which call started it.
    read(event("completed", "item_1"));
    expect(read(answer())[0]!.message).toMatchObject(AGENT);
    read(event("started", "call_a"));
    expect(read(answer())[0]!.message).toMatchObject(RESULT);
    expect(read(answer())[0]!.message).toMatchObject(AGENT);
    // Written to after it finished, it runs again.
    read(event("completed", "item_2"));
    read(event("interacted", "call_b"));
    expect(read(answer())[0]!.message).toMatchObject(AGENT);
    read(event("completed", "item_3"));
    expect(read(answer())[0]!.message).toMatchObject(RESULT);
  });

  it("names a file by the thread id in its path", () => {
    expect(codexMessages.fromPath!(FILES[0]!)).toEqual({ child: false, thread: threadHash(MAIN) });
    expect(codexMessages.fromPath!("/x/notes.jsonl")).toEqual({ child: false });
    expect(codexMessages.roots(PLACE)).toEqual([`${HOME}/sessions`, `${HOME}/archived_sessions`]);
  });

  it("hands the caller the text of a prompt", async () => {
    const prompts = (await walk())
      .flatMap((session) => session.messages)
      .flatMap((message) => (message.by === "user" ? [message.text] : []));
    expect(prompts).toContain(`${CANARY}-prompt rename the footer links`);
  });

  it("holds no text in its state", () => {
    for (const path of [...FILES, LEGACY_FILE]) {
      const state = codexMessages.initial();
      const context = { place: PLACE, source: codexMessages.fromPath!(path) };
      for (const [lineIndex, line] of NodeFS.readFileSync(path, "utf8").split("\n").entries()) {
        if (line) codexMessages.parse(line, state, { ...context, lineIndex });
        expect(JSON.stringify(state)).not.toContain(CANARY);
      }
      if (path === FILES[0]) {
        expect(state).toEqual({
          started: true,
          via: "codex_cli_rs",
          project: "~/site",
          child: false,
          copying: false,
          recordsTurnErrors: true,
          since: Date.parse(at("10:00:00")) / 1000,
          thread: threadHash(MAIN),
          own: threadHash(MAIN),
          // The file ends inside its last task.
          task: true,
          agents: { [threadHash("/root/audit")]: [threadHash("call_spawn"), threadHash(CHILD)] },
        });
      }
      if (path === LEGACY_FILE) expect(state.bare).toBe(3);
    }
  });

  it("handles 3,000 concurrent subagents with started, completed, interacted and agent_message", () => {
    const N = 3000;
    const state = codexMessages.initial();
    const context = { place: PLACE, source: codexMessages.fromPath!(FILES[0]!) };
    let lineIndex = 0;
    const send = (record: object) =>
      codexMessages.parse(JSON.stringify(record), state, { ...context, lineIndex: lineIndex++ });
    send(meta());
    const evt = (kind: string, i: number) => ({
      timestamp: at("09:00:10"),
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "SubAgentActivity",
          kind,
          id: `call_${i}`,
          agent_thread_id: `child_${i}`,
          agent_path: `/root/a_${i}`,
        },
      },
    });
    for (let i = 0; i < N; i++) send(evt("started", i));
    for (let i = 0; i < N; i++) send(evt("completed", i));
    // Interact with even-indexed subagents, then complete them again.
    for (let i = 0; i < N; i += 2) send(evt("interacted", i));
    expect(state.done?.size).toBe(N / 2);
    for (let i = 0; i < N; i += 2) send(evt("completed", i));
    expect(state.done?.size).toBe(N);
    let results = 0;
    for (let i = 0; i < N; i++) {
      const [line] = send({
        timestamp: at("09:00:11"),
        type: "response_item",
        payload: {
          type: "agent_message",
          id: `amsg_${i}`,
          author: `/root/a_${i}`,
          recipient: "/root",
          content: [{ type: "input_text", text: `answer ${i}` }],
        },
      });
      if (
        line?.message?.by === "agent" &&
        line.message.kind === "result" &&
        line.message.call === threadHash(`call_${i}`) &&
        line.message.agent === threadHash(`child_${i}`)
      ) {
        results += 1;
      }
    }
    expect(results).toBe(N);
    expect(state.done).toBeUndefined();
  });
});

/** What `SessionMessages.turnEnd` tells a caller to do, to the letter. */
const waits = ({ turnEnd, messages }: SessionMessages) =>
  turnEnd?.how === "done" &&
  !messages.some(
    (message) =>
      message.at >= turnEnd.at &&
      (message.by === "wake" ||
        (message.by === "user" && message.kind !== "command") ||
        (message.by === "agent" && message.kind === "prompt")),
  );

describe("the end of Codex's turn", () => {
  const scratch: string[] = [];
  afterAll(() => {
    for (const dir of scratch) NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  const event = (time: string, payload: object) => ({
    timestamp: at(time),
    type: "event_msg",
    payload,
  });
  const complete = (time: string, more: object = {}) =>
    event(time, { type: "task_complete", last_agent_message: "invented", ...more });
  const aborted = (time: string, reason: string) => event(time, { type: "turn_aborted", reason });
  const replies = (time: string) => ({
    timestamp: at(time),
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "The footer links are renamed." }],
    },
  });
  const working = [
    meta({ cli_version: "0.160.0" }),
    started("10:00:00"),
    user("10:00:01", "rename the footer links"),
    replies("10:00:02"),
  ];
  const finished = [...working, complete("10:00:03")];
  const DONE = { at: Date.parse(at("10:00:03")), how: "done" };
  const session = async (records: readonly object[], since = "00:00:00", until = "23:59:59") => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loadsheet-messages-"));
    scratch.push(home);
    const path = NodePath.join(home, "sessions/2026/01/10", NodePath.basename(FILES[0]!));
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
    const found = await walk(Date.parse(at(since)), Date.parse(at(until)), {
      home: "/home/user",
      env: { CODEX_HOME: home },
    });
    expect(found.length).toBeLessThan(2);
    return found[0];
  };

  it("is done at the task's completion, and the session waits on the user", async () => {
    const found = await session(finished);
    expect(found!.turnEnd).toEqual(DONE);
    expect(found!.lastReply?.at).toBe(Date.parse(at("10:00:02")));
    expect(waits(found!)).toBe(true);
  });

  it("is gone once the user answers, and the session waits no longer", async () => {
    const answer = [started("10:05:00"), user("10:05:01", "now the header too")];
    const found = await session([...finished, ...answer]);
    expect(found).not.toHaveProperty("turnEnd");
    expect(told(found!.messages.at(-1)!)).toEqual([USER, "now"]);
    expect(waits(found!)).toBe(false);
  });

  it("is absent while the agent works, in a first task and in a later one", async () => {
    expect(await session(working)).not.toHaveProperty("turnEnd");
    const later = await session([...finished, started("10:05:00"), replies("10:05:02")]);
    expect(later!.lastReply?.at).toBe(Date.parse(at("10:05:02")));
    expect(later).not.toHaveProperty("turnEnd");
  });

  it("is interrupted where the user stopped the task", async () => {
    const found = await session([...working, aborted("10:00:03", "interrupted")]);
    expect(found!.turnEnd).toEqual({ at: DONE.at, how: "interrupted" });
    expect(waits(found!)).toBe(false);
  });

  it("is absent after an abort that names no stop of the user's, a done turn before it too", async () => {
    const replaced = [started("10:05:00"), aborted("10:05:01", "replaced")];
    expect(await session([...working, aborted("10:00:03", "replaced")])).not.toHaveProperty(
      "turnEnd",
    );
    expect(await session([...finished, ...replaced])).not.toHaveProperty("turnEnd");
  });

  it("is an error where the task's completion names the error that ended it", async () => {
    const failed = complete("10:00:03", {
      last_agent_message: null,
      error: { codex_error_info: "model_not_found", message: "invented" },
    });
    const found = await session([...working, failed]);
    expect(found!.turnEnd).toEqual({ at: DONE.at, how: "error" });
    expect(waits(found!)).toBe(false);
  });

  it.each(["0.145.0", "0.159.1"])(
    "distinguishes success from a terminal error in stable Codex %s",
    async (cli_version) => {
      const task = [meta({ cli_version }), ...working.slice(1)];
      const success = await session([...task, complete("10:00:03")]);
      expect(success?.turnEnd).toEqual(DONE);
      expect(waits(success!)).toBe(true);

      const failure = await session([
        ...task,
        complete("10:00:03", { error: { message: "invented" } }),
      ]);
      expect(failure?.turnEnd).toEqual({ at: DONE.at, how: "error" });
      expect(waits(failure!)).toBe(false);
    },
  );

  it.each(["0.140.0", "0.144.5", "0.145.0-alpha.1", "0.160.0-alpha.1", undefined])(
    "does not infer success from an ambiguous completion (version %s)",
    async (cli_version) => {
      const legacy = [meta({ cli_version }), ...working.slice(1)];
      const found = await session([...legacy, complete("10:00:03")]);
      expect(found).toMatchObject({ turnAt: DONE.at });
      expect(found).not.toHaveProperty("turnEnd");
      expect(waits(found!)).toBe(false);
    },
  );

  it("reports the next task's start even when it is the only record in the window", async () => {
    const records = [...finished, started("10:05:00")];
    expect((await session(records, "10:00:03", "10:04:59"))?.turnEnd).toEqual(DONE);
    expect(await session(records, "10:04:59", "10:05:00")).toBeUndefined();
    const next = await session(records, "10:05:00");
    expect(next).toMatchObject({ thread: threadHash(MAIN), turnAt: Date.parse(at("10:05:00")) });
    expect(next?.messages).toEqual([]);
    expect(next).not.toHaveProperty("turnEnd");
  });

  it("does not wait when a notification is the last line, with a task of its own or with none", async () => {
    const notice = user("10:05:01", "<subagent_notification>invented</subagent_notification>");
    const woken = await session([...finished, started("10:05:00"), notice]);
    expect(woken!.messages.at(-1)).toMatchObject({ by: "wake", kind: "other" });
    expect(woken).not.toHaveProperty("turnEnd");
    const bare = await session([...finished, notice]);
    expect(bare!.turnEnd).toEqual(DONE);
    expect(waits(bare!)).toBe(false);
  });

  it("is absent in the window that cuts a turn before its end, and present in the one after", async () => {
    const first = await session(finished, "00:00:00", "10:00:03");
    expect(first!.messages).toHaveLength(1);
    expect(first).not.toHaveProperty("turnEnd");
    const second = await session(finished, "10:00:03");
    expect(second).toMatchObject({ thread: threadHash(MAIN), messages: [], turnEnd: DONE });
    expect(second).not.toHaveProperty("lastReply");
    expect(waits(second!)).toBe(true);
  });

  it("takes an end only of a task of the session's own", () => {
    const read = reader();
    read(meta({ cli_version: "0.160.0" }));
    // An end with no task before it, as a resumed rollout can hold.
    expect(read(complete("10:00:00"))).toEqual([]);
    expect(read(started("10:00:01"))).toMatchObject([{ turn: { state: "open" } }]);
    expect(read(complete("10:00:02"))).toMatchObject([{ child: false, turn: { state: "done" } }]);
    expect(read(aborted("10:00:03", "interrupted"))).toEqual([]);
    // A fork's copy holds its parent's tasks, which started before the fork did.
    const fork = reader(FILES[2]);
    fork(meta({ id: FORK, timestamp: at("10:40:00"), forked_from_id: MAIN }));
    expect(fork(started("10:40:00", "10:00:00"))).toEqual([]);
    expect(fork(complete("10:40:00"))).toEqual([]);
    expect(fork(started("10:40:05"))).toMatchObject([{ turn: { state: "open" } }]);
  });

  it("ends a task where the usage reader does, and counts the user's stop alike", () => {
    const facts = (records: readonly object[]) => {
      const state = codexTranscripts.initial();
      return records.flatMap((record) =>
        codexTranscripts.parse(JSON.stringify(record), state, PLACE),
      );
    };
    const stopped = (reason: string) =>
      facts([...working, aborted("10:00:03", reason)]).filter(
        (fact) => fact.type === "usage-turn" && fact.interrupted === 1,
      ).length;
    expect(stopped("interrupted")).toBe(1);
    expect(stopped("replaced")).toBe(0);
  });
});
