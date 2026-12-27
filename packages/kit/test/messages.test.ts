import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { Place } from "../src/index.ts";
import { threadHash } from "../src/index.ts";
import {
  readDatabase,
  readMessages,
  type Message,
  type MessageFormat,
  type MessageLine,
  type MessagesSummary,
  type SessionMessages,
  type TurnMark,
} from "../src/node/messages.ts";

let root: string;
let sessions: string;
let place: Place;
/** A minute ago, so a file written now is newer than any window that starts here. */
let t0: number;

beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-messages-"));
  sessions = NodePath.join(root, "sessions");
  await NodeFSP.mkdir(NodePath.join(sessions, "subagents"), { recursive: true });
  place = { home: root, env: { XDG_CACHE_HOME: NodePath.join(root, "cache") } };
  t0 = Date.now() - 60_000;
});
afterEach(async () => {
  // A test may have taken a folder's or a file's read permission away.
  for (const name of await NodeFSP.readdir(root, { recursive: true }).catch(() => [])) {
    await NodeFSP.chmod(NodePath.join(root, name), 0o700).catch(() => undefined);
  }
  await NodeFSP.rm(root, { recursive: true, force: true });
});

type Row = {
  n: number;
  by?: "user" | "reply" | "harness" | TurnMark["state"];
  thread?: string;
  pad?: number;
};

describe("readDatabase", () => {
  it("reads a parameterized SELECT with a CTE", async () => {
    const path = NodePath.join(root, "lookup.sqlite");
    new DatabaseSync(path).close();
    const query = "WITH lookup AS (SELECT $value AS value) SELECT value FROM lookup;";
    expect(await readDatabase(path, query, { $value: "found" })).toEqual([{ value: "found" }]);
  });

  it.each(["CREATE TEMP TABLE extra (value)", "SELECT 1; SELECT 2", "SELECT 1); SELECT 2; --"])(
    "rejects non-SELECT or trailing SQL: %s",
    async (query) => {
      const path = NodePath.join(root, "lookup.sqlite");
      new DatabaseSync(path).close();
      await expect(readDatabase(path, query)).rejects.toThrow(`cannot read ${path}`);
    },
  );
});

const row = ({ n, by = "user", thread = "one", pad = 0 }: Row) =>
  JSON.stringify({ k: "msg", at: t0 + n, by, thread, text: `text ${n}`, pad: "x".repeat(pad) });
const TURN = ["open", "done", "interrupted", "error"];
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

/** One message or reply a line, `at` in epoch ms; `onLine` runs as each line is parsed. */
const format = (onLine?: (n: number) => void): MessageFormat<{ lines: number }> => ({
  harness: "invented",
  roots: () => [sessions],
  fromPath: (path) => ({ child: path.includes(`${NodePath.sep}subagents${NodePath.sep}`) }),
  markers: ['"k":"msg"'],
  initial: () => ({ lines: 0 }),
  parse(line, state, context): MessageLine[] {
    let value: { at: number; by: string; thread: string; text: string };
    const isTurn = (by: string): by is TurnMark["state"] => TURN.includes(by);
    try {
      value = JSON.parse(line);
    } catch {
      return [];
    }
    state.lines += 1;
    onLine?.(state.lines);
    const where = {
      via: "cli",
      project: "~/site",
      child: context.source?.child === true,
      thread: value.thread,
    };
    if (isTurn(value.by)) return [{ ...where, turn: { at: value.at, state: value.by } }];
    const said = { id: threadHash(`${value.thread}/${value.at}`), at: value.at };
    if (value.by === "reply") return [{ ...where, reply: { ...said, text: value.text } }];
    if (value.by === "harness") {
      return [{ ...where, message: { by: "harness", reason: "other", ...said } }];
    }
    return [{ ...where, message: { by: "user", kind: "prompt", ...said, text: value.text } }];
  },
});

type WalkOptions = {
  since: number;
  until?: number;
  format?: MessageFormat<{ lines: number }>;
  maxLineBytes?: number;
  filter?: (
    source: { child: boolean; thread?: string; agent?: string } | undefined,
    path: string,
  ) => boolean;
};
/** Every session of a walk, and what the walk returned once it had yielded them. */
const drain = async (options: WalkOptions) => {
  const walk = readMessages({
    place,
    formats: [options.format ?? format()],
    since: options.since,
    ...(options.until === undefined ? {} : { until: options.until }),
    ...(options.maxLineBytes === undefined ? {} : { maxLineBytes: options.maxLineBytes }),
    ...(options.filter === undefined ? {} : { filter: options.filter }),
  });
  const found: SessionMessages[] = [];
  for (;;) {
    const next = await walk.next();
    if (next.done) return { found, summary: next.value satisfies MessagesSummary };
    found.push(next.value);
  }
};
const walk = async (options: WalkOptions) => (await drain(options)).found;
const textOf = (message: Message) => (message.by === "harness" ? undefined : message.text);
const texts = (found: readonly SessionMessages[]) =>
  found.flatMap((session) => session.messages.map(textOf));
const file = (name = "a.jsonl") => NodePath.join(sessions, name);
/** Whether taking a permission away stops this process reading: it does not stop root. */
const permissions = process.platform !== "win32" && process.getuid?.() !== 0;

describe("a session's turnEnd", () => {
  const write = (rows: readonly Row[]) =>
    NodeFSP.writeFile(file(), rows.map((each) => `${row(each)}\n`).join(""));
  const turn: Row[] = [{ n: 1 }, { n: 2, by: "open" }, { n: 3, by: "reply" }];

  it("says the agent finished, and the session waits while the user has not written", async () => {
    await write([...turn, { n: 4, by: "done" }]);
    const [session] = await walk({ since: t0 });
    expect(session!.turnEnd).toEqual({ at: t0 + 4, how: "done" });
    expect(waits(session!)).toBe(true);
  });

  it("no longer waits once a message answers the turn, with or without a mark that says so", async () => {
    await write([...turn, { n: 4, by: "done" }, { n: 5 }]);
    const [answered] = await walk({ since: t0 });
    expect(answered!.turnEnd).toEqual({ at: t0 + 4, how: "done" });
    expect(waits(answered!)).toBe(false);
    await write([...turn, { n: 4, by: "done" }, { n: 5, by: "open" }, { n: 5 }]);
    const [working] = await walk({ since: t0 });
    expect(working).not.toHaveProperty("turnEnd");
    expect(waits(working!)).toBe(false);
  });

  it("is absent while the agent works", async () => {
    await write(turn);
    const [session] = await walk({ since: t0 });
    expect(session!.lastReply?.text).toBe("text 3");
    expect(session).not.toHaveProperty("turnEnd");
  });

  it.each(["interrupted", "error"] as const)(
    "says a turn was %s, which is not waiting",
    async (how) => {
      await write([...turn, { n: 4, by: how }]);
      const [session] = await walk({ since: t0 });
      expect(session!.turnEnd).toEqual({ at: t0 + 4, how });
      expect(waits(session!)).toBe(false);
    },
  );

  it("is the last end in the window, by the mark's own time", async () => {
    await write([
      ...turn,
      { n: 4, by: "done" },
      { n: 5 },
      { n: 6, by: "open" },
      { n: 7, by: "interrupted" },
    ]);
    expect((await walk({ since: t0 }))[0]!.turnEnd).toEqual({ at: t0 + 7, how: "interrupted" });
    // A window that ends before the stop holds the first turn's end, and the prompt that answers it.
    const [earlier] = await walk({ since: t0, until: t0 + 6 });
    expect(earlier!.turnEnd).toEqual({ at: t0 + 4, how: "done" });
    expect(waits(earlier!)).toBe(false);
  });

  it("is absent in the window that holds a turn's start, and present in the one that holds its end", async () => {
    await write([...turn, { n: 4, by: "done" }]);
    const [first] = await walk({ since: t0, until: t0 + 4 });
    expect(first!.messages).toHaveLength(1);
    expect(first).not.toHaveProperty("turnEnd");
    // The end alone is a session, with no message: nothing in the window answers it.
    const [second, ...rest] = await walk({ since: t0 + 4 });
    expect(rest).toEqual([]);
    expect(second).toMatchObject({ thread: "one", messages: [], turnEnd: { how: "done" } });
    expect(second).not.toHaveProperty("lastReply");
    expect(waits(second!)).toBe(true);
  });

  it("reports an open-only window so a caller can clear the preceding end", async () => {
    await write([
      { n: 1, by: "done" },
      { n: 3, by: "open" },
    ]);
    expect(await walk({ since: t0, until: t0 + 2 })).toMatchObject([
      { thread: "one", turnAt: t0 + 1, turnEnd: { how: "done" } },
    ]);
    expect(await walk({ since: t0 + 2, until: t0 + 3 })).toEqual([]);
    const [opened] = await walk({ since: t0 + 3 });
    expect(opened).toMatchObject({ thread: "one", messages: [], turnAt: t0 + 3 });
    expect(opened).not.toHaveProperty("turnEnd");
  });

  it("keeps each session's own", async () => {
    await write([
      { n: 1 },
      { n: 2, by: "done" },
      { n: 3, thread: "two" },
      { n: 4, by: "open", thread: "two" },
    ]);
    const found = await walk({ since: t0 });
    expect(found.map((session) => [session.thread, session.turnEnd?.how])).toEqual([
      ["one", "done"],
      ["two", undefined],
    ]);
  });
});

describe("readMessages", () => {
  it("takes a message written at `since` and leaves one written at `until`", async () => {
    await NodeFSP.writeFile(file(), [1, 2, 3, 4].map((n) => `${row({ n })}\n`).join(""));
    expect(texts(await walk({ since: t0 + 2, until: t0 + 4 }))).toEqual(["text 2", "text 3"]);
  });

  it("hands out once two records of a file that share an id, the first in the window", async () => {
    // A reader that says where each line is the same message as another: here, one named `0`.
    const twice: MessageFormat<{ lines: number }> = {
      ...format(),
      parse(line, state, context) {
        const [said] = format().parse(line, state, context);
        const { message } = said!;
        return message === undefined ? [] : [{ ...said!, message: { ...message, id: "0" } }];
      },
    };
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n${row({ n: 5 })}\n`);
    await NodeFSP.writeFile(file("b.jsonl"), `${row({ n: 2, thread: "two" })}\n`);
    // Both in the window: the first. One a window: each. Another file's is another message.
    expect(texts(await walk({ since: t0, until: t0 + 9, format: twice }))).toEqual([
      "text 1",
      "text 2",
    ]);
    expect(texts(await walk({ since: t0 + 3, until: t0 + 9, format: twice }))).toEqual(["text 5"]);
  });

  it("names each file to its reader, the same in every walk", async () => {
    const seen: (string | undefined)[] = [];
    const naming: MessageFormat<{ lines: number }> = {
      ...format(),
      parse(line, state, context) {
        seen.push(context.file);
        return format().parse(line, state, context);
      },
    };
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n`);
    const anotherRoot = NodePath.join(root, "another");
    await NodeFSP.mkdir(anotherRoot);
    await NodeFSP.writeFile(NodePath.join(anotherRoot, "a.jsonl"), `${row({ n: 1 })}\n`);
    naming.roots = () => [sessions, anotherRoot];
    await walk({ since: t0, format: naming });
    await walk({ since: t0, format: naming });
    expect(seen).toHaveLength(4);
    expect(seen[0]).toMatch(/^[a-f0-9]{16}$/u);
    expect(seen[1]).toMatch(/^[a-f0-9]{16}$/u);
    expect(seen[0]).not.toBe(seen[1]);
    expect(seen.slice(2)).toEqual(seen.slice(0, 2));
  });

  it("ends the window when the walk starts, unless told", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n${row({ n: 3_600_000 })}\n`);
    expect(texts(await walk({ since: t0 }))).toEqual(["text 1"]);
  });

  it("gives each session its messages in order and the last reply in the window", async () => {
    await NodeFSP.writeFile(
      file(),
      [
        row({ n: 1 }),
        row({ n: 2, by: "reply" }),
        row({ n: 3, thread: "two" }),
        row({ n: 4 }),
        row({ n: 5, by: "reply" }),
        row({ n: 9, by: "reply" }),
      ]
        .map((line) => `${line}\n`)
        .join(""),
    );
    const found = await walk({ since: t0, until: t0 + 9 });
    expect(found).toMatchObject([
      { harness: "invented", via: "cli", project: "~/site", child: false, thread: "one" },
      { thread: "two" },
    ]);
    expect(texts([found[0]!])).toEqual(["text 1", "text 4"]);
    expect(found[0]!.lastReply).toEqual({
      id: threadHash(`one/${t0 + 5}`),
      at: t0 + 5,
      text: "text 5",
    });
    expect(found[1]!.lastReply).toBeUndefined();
  });

  it("reads a file last written just before `since`, and filters its lines by their own time", async () => {
    // The harness stamped the second line after the first walk's mark, and the file's mtime sits before it.
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n${row({ n: 5 })}\n`);
    const since = t0 + 3;
    await NodeFSP.utimes(file(), new Date(since - 30_000), new Date(since - 30_000));
    expect(texts(await walk({ since, until: t0 + 10 }))).toEqual(["text 5"]);
  });

  it("does not open a file last written more than an hour before `since`", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 5 })}\n`);
    await NodeFSP.writeFile(file("b.jsonl"), `${row({ n: 6, thread: "two" })}\n`);
    const old = new Date(t0 - 2 * 3_600_000);
    await NodeFSP.utimes(file("b.jsonl"), old, old);
    const { found, summary } = await drain({ since: t0, until: t0 + 10 });
    expect(texts(found)).toEqual(["text 5"]);
    expect(summary.files).toBe(1);
  });

  it("yields no session for a file with nothing in the window", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n`);
    expect(await walk({ since: t0 + 2, until: t0 + 3 })).toEqual([]);
  });

  it("tells the format what the path says, and rewrites nothing the format said", async () => {
    await NodeFSP.writeFile(file("subagents/agent-1.jsonl"), `${row({ n: 1 })}\n`);
    const [child] = await walk({ since: t0 });
    expect(child).toMatchObject({ child: true, thread: "one" });
    // This format calls a child's line the user's, and the walk leaves it so.
    expect(child!.messages).toEqual([
      { by: "user", kind: "prompt", id: threadHash(`one/${t0 + 1}`), at: t0 + 1, text: "text 1" },
    ]);
  });

  it("hands out no text for a line the harness wrote", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1, by: "harness" })}\n`);
    const [session] = await walk({ since: t0 });
    expect(session!.messages).toEqual([
      { by: "harness", reason: "other", id: threadHash(`one/${t0 + 1}`), at: t0 + 1 },
    ]);
    expect(JSON.stringify(session)).not.toContain("text 1");
  });

  it("gives a line the same id in every walk", async () => {
    await NodeFSP.writeFile(file(), [1, 2, 3].map((n) => `${row({ n })}\n`).join(""));
    const ids = async (since: number) =>
      (await walk({ since })).flatMap((session) => session.messages.map((message) => message.id));
    const all = await ids(t0);
    expect(new Set(all).size).toBe(3);
    expect(await ids(t0 + 2)).toEqual(all.slice(1));
  });

  it("misses a line written late in back-to-back windows, and finds it when they overlap", async () => {
    const until = t0 + 10;
    await NodeFSP.writeFile(file(), [1, 2, 3].map((n) => `${row({ n })}\n`).join(""));
    const first = await walk({ since: t0, until });
    expect(texts(first)).toEqual(["text 1", "text 2", "text 3"]);
    // After the walk read the file, the harness writes a line it stamped inside that window (5)
    // and one it stamped after it (11).
    await NodeFSP.appendFile(file(), `${row({ n: 5 })}\n${row({ n: 11 })}\n`);
    // Back to back, the late line is in neither window.
    expect(texts(await walk({ since: until, until: t0 + 20 }))).toEqual(["text 11"]);
    // Overlapped, it is there, and the ids say which lines the caller has had.
    const seen = new Set(first.flatMap((session) => session.messages.map((message) => message.id)));
    const again = (await walk({ since: t0, until: t0 + 20 })).flatMap(
      (session) => session.messages,
    );
    expect(again.map(textOf)).toEqual(["text 1", "text 2", "text 3", "text 5", "text 11"]);
    expect(again.filter((message) => !seen.has(message.id)).map(textOf)).toEqual([
      "text 5",
      "text 11",
    ]);
  });

  it("skips a last line still being written, and takes it once it is whole", async () => {
    const whole = row({ n: 2 });
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n${whole.slice(0, whole.length - 9)}`);
    expect(texts(await walk({ since: t0 }))).toEqual(["text 1"]);
    await NodeFSP.appendFile(file(), whole.slice(whole.length - 9));
    expect(texts(await walk({ since: t0 }))).toEqual(["text 1", "text 2"]);
    await NodeFSP.appendFile(file(), "\n");
    expect(texts(await walk({ since: t0 }))).toEqual(["text 1", "text 2"]);
  });

  it("writes no file", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n`);
    await NodeFSP.writeFile(file("subagents/agent-1.jsonl"), `${row({ n: 2 })}\n`);
    const tree = async () =>
      Promise.all(
        (await NodeFSP.readdir(root, { recursive: true })).sort().map(async (name) => {
          const stats = await NodeFSP.stat(NodePath.join(root, name));
          return [name, stats.size, stats.mtimeMs];
        }),
      );
    const before = await tree();
    expect(texts(await walk({ since: t0 }))).toHaveLength(2);
    expect(await tree()).toEqual(before);
    expect(NodeFS.existsSync(NodePath.join(root, "cache"))).toBe(false);
  });

  it("refuses a window that is not a time", async () => {
    await expect(walk({ since: Number.NaN })).rejects.toThrow(TypeError);
  });

  it("calls format.skip with the window and source, preserving physical line indices", async () => {
    await NodeFSP.writeFile(
      file(),
      `${row({ n: 1 })}\n${row({ n: 2 })}\n${row({ n: 3 })}\n${row({ n: 4 })}`,
    );
    const seenWindows: { since: number; until: number; child?: boolean }[] = [];
    const parsedIndices: number[] = [];
    const skipping: MessageFormat<{ lines: number }> = {
      ...format(),
      skip(line, _state, window) {
        seenWindows.push({
          since: window.since,
          until: window.until,
          child: window.source?.child,
        });
        return line.includes(`"text":"text 2"`) || line.includes(`"text":"text 4"`);
      },
      parse(line, state, context) {
        parsedIndices.push(context.lineIndex);
        return format().parse(line, state, context);
      },
    };
    const found = await walk({ since: t0, until: t0 + 10, format: skipping });
    expect(texts(found)).toEqual(["text 1", "text 3"]);
    expect(parsedIndices).toEqual([0, 2]);
    expect(seenWindows).toHaveLength(4);
    expect(seenWindows[0]).toEqual({ since: t0, until: t0 + 10, child: false });
  });

  it.skipIf(process.platform === "win32")(
    "reports the first stat failure in listing order",
    async () => {
      await NodeFSP.symlink("missing", file("a.jsonl"));
      await NodeFSP.symlink("b.jsonl", file("b.jsonl"));
      await NodeFSP.symlink("c.jsonl", file("c.jsonl"));
      await expect(walk({ since: t0 })).rejects.toThrow(
        `readMessages: cannot read ${file("b.jsonl")}`,
      );
    },
  );

  it("filters in directory order and reads overlapping roots once in path order", async () => {
    await NodeFSP.writeFile(file("subagents/child.jsonl"), row({ n: 1 }));
    await NodeFSP.writeFile(file("subagents.jsonl"), row({ n: 2 }));
    const filtered: string[] = [];
    const { found, summary } = await drain({
      since: t0,
      format: { ...format(), roots: () => [sessions, file("subagents")] },
      filter: (_, path) => {
        filtered.push(NodePath.basename(path));
        return true;
      },
    });
    expect(filtered).toEqual(["child.jsonl", "subagents.jsonl"]);
    expect(texts(found)).toEqual(["text 2", "text 1"]);
    expect(summary.files).toBe(2);
  });

  it("skips files excluded by filter before opening them and omits them from summary", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n`);
    await NodeFSP.writeFile(file("subagents/agent-1.jsonl"), `${row({ n: 2, thread: "two" })}\n`);
    if (permissions) await NodeFSP.chmod(file("subagents/agent-1.jsonl"), 0o000);
    const { found, summary } = await drain({
      since: t0,
      until: t0 + 10,
      filter: (source) => source?.child !== true,
    });
    expect(texts(found)).toEqual(["text 1"]);
    expect(summary).toEqual({ files: 1, skippedLines: 0, skipped: [] });
  });

  it("distinguishes undefined and empty-string agent keys and null bytes in thread ids", async () => {
    const custom: MessageFormat<{ lines: number }> = {
      harness: "invented",
      roots: () => [sessions],
      markers: ['"k":"msg"'],
      initial: () => ({ lines: 0 }),
      parse(line): MessageLine[] {
        const parsed = JSON.parse(line) as {
          at: number;
          child: boolean;
          thread: string;
          agent?: string;
          text: string;
        };
        return [
          {
            via: "cli",
            project: "~/site",
            child: parsed.child,
            thread: parsed.thread,
            ...(parsed.agent === undefined ? {} : { agent: parsed.agent }),
            message: {
              by: "user",
              kind: "prompt",
              id: threadHash(`${parsed.text}/${parsed.at}`),
              at: parsed.at,
              text: parsed.text,
            },
          },
        ];
      },
    };
    const rows = [
      { k: "msg", at: t0 + 1, child: true, thread: "t", text: "no-agent" },
      { k: "msg", at: t0 + 2, child: true, thread: "t", agent: "", text: "empty-agent" },
      { k: "msg", at: t0 + 3, child: true, thread: "t", agent: "a", text: "named-agent" },
      { k: "msg", at: t0 + 4, child: true, thread: "t\u00001:a", text: "null-thread" },
      { k: "msg", at: t0 + 5, child: true, thread: "t", agent: "", text: "empty-agent-2" },
    ];
    await NodeFSP.writeFile(file(), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    const found = await walk({ since: t0, until: t0 + 10, format: custom });
    expect(found).toHaveLength(4);
    expect(found.map((s) => [s.thread, s.agent, s.messages.map(textOf)])).toEqual([
      ["t", undefined, ["no-agent"]],
      ["t", "", ["empty-agent", "empty-agent-2"]],
      ["t", "a", ["named-agent"]],
      ["t\u00001:a", undefined, ["null-thread"]],
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "walks deep nested subagent trees concurrently and preserves earlier stat errors over later listing errors",
    async () => {
      for (let i = 0; i < 8; i += 1) {
        const dir = NodePath.join(sessions, `proj-${i}`, `sess-${i}`, "subagents");
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(dir, `agent-${i}.jsonl`),
          `${row({ n: i + 1, thread: `t-${i}` })}\n`,
        );
      }
      const { found, summary } = await drain({ since: t0, until: t0 + 100 });
      expect(summary.files).toBe(8);
      expect(found).toHaveLength(8);

      // Earlier stat error precedes a later filter error in DFS order.
      await NodeFSP.symlink("bad.jsonl", file("bad.jsonl"));
      let seenBad = false;
      await expect(
        walk({
          since: t0,
          filter: (_, path) => {
            if (path === file("bad.jsonl")) {
              seenBad = true;
              return true;
            }
            if (seenBad) throw new Error("later filter error");
            return true;
          },
        }),
      ).rejects.toThrow(`readMessages: cannot read ${file("bad.jsonl")}`);
    },
  );
});

describe("a read that fails", () => {
  it("is an empty walk for a root that does not exist", async () => {
    await NodeFSP.rm(sessions, { recursive: true });
    expect(await drain({ since: t0 })).toEqual({
      found: [],
      summary: { files: 0, skippedLines: 0, skipped: [] },
    });
  });

  it("throws for a root that cannot be listed, naming it", async () => {
    await NodeFSP.rm(sessions, { recursive: true });
    await NodeFSP.writeFile(sessions, "not a folder");
    await expect(walk({ since: t0 })).rejects.toThrow(`readMessages: cannot list ${sessions}`);
  });

  it.runIf(permissions)("throws for a folder that cannot be listed, naming it", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n`);
    const closed = NodePath.join(sessions, "subagents");
    await NodeFSP.chmod(closed, 0o000);
    await expect(walk({ since: t0 })).rejects.toThrow(`readMessages: cannot list ${closed}`);
  });

  it.runIf(permissions)("throws for a file that cannot be read, naming it alone", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n`);
    await NodeFSP.writeFile(file("b.jsonl"), `${row({ n: 2 })}\n`);
    await NodeFSP.chmod(file("b.jsonl"), 0o000);
    const failed = await walk({ since: t0 }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toBe(`readMessages: cannot read ${file("b.jsonl")}`);
  });

  it("throws for a file its format cannot parse, with none of its text", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n`);
    const broken = format(() => {
      throw new Error("text 1");
    });
    const failed = await walk({ since: t0, format: broken }).catch((error: unknown) => error);
    expect((failed as Error).message).toBe(`readMessages: cannot read ${file()}`);
    expect((failed as Error).cause).toBeUndefined();
  });

  it("passes over a file deleted after it was listed", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n`);
    await NodeFSP.writeFile(file("b.jsonl"), `${row({ n: 2, thread: "two" })}\n`);
    // `a.jsonl` is read first, and `b.jsonl` goes while it is.
    const deleting = format(() => NodeFS.rmSync(file("b.jsonl"), { force: true }));
    const { found, summary } = await drain({ since: t0, format: deleting });
    expect(texts(found)).toEqual(["text 1"]);
    expect(summary).toEqual({ files: 1, skippedLines: 0, skipped: [] });
  });

  it("counts the lines too long to decode, and returns the count", async () => {
    await NodeFSP.writeFile(
      file(),
      `${row({ n: 1 })}\n${row({ n: 2, pad: 4096 })}\n${row({ n: 3 })}\n`,
    );
    const { found, summary } = await drain({ since: t0, maxLineBytes: 1024 });
    expect(texts(found)).toEqual(["text 1", "text 3"]);
    // This format's path names no thread, so the total is all there is.
    expect(summary).toEqual({ files: 1, skippedLines: 1, skipped: [] });
  });

  it("counts a last line too long to decode that has no newline, and says whose file it is in", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1 })}\n${row({ n: 2, pad: 4096 })}`);
    await NodeFSP.writeFile(file("b.jsonl"), `${row({ n: 3, thread: "two" })}\n`);
    const named: MessageFormat<{ lines: number }> = {
      ...format(),
      fromPath: (path) => ({ child: false, thread: NodePath.basename(path, ".jsonl") }),
    };
    const { found, summary } = await drain({ since: t0, format: named, maxLineBytes: 1024 });
    expect(texts(found)).toEqual(["text 1", "text 3"]);
    expect(summary).toEqual({
      files: 2,
      skippedLines: 1,
      skipped: [{ harness: "invented", child: false, thread: "a", lines: 1 }],
    });
  });

  it("decodes a line longer than a scan does, unless told a shorter one", async () => {
    await NodeFSP.writeFile(file(), `${row({ n: 1, pad: 8 * 1024 * 1024 })}\n`);
    const { found, summary } = await drain({ since: t0 });
    expect(texts(found)).toEqual(["text 1"]);
    expect(summary.skippedLines).toBe(0);
  });
});

describe("@loadsheet/kit/messages", () => {
  const dist = NodePath.join(import.meta.dirname, "../dist");
  /** Every built file `entry` loads, itself included. */
  const reach = (entry: string, reached = new Set<string>()) => {
    if (reached.has(entry)) return reached;
    reached.add(entry);
    const source = NodeFS.readFileSync(NodePath.join(dist, entry), "utf8");
    for (const [, from, dynamic] of source.matchAll(
      /from\s*"\.\/([^"]+)"|import\(\s*"\.\/([^"]+)"\s*\)/gu,
    )) {
      reach((from ?? dynamic)!, reached);
    }
    return reached;
  };

  // Runs on the built package, so `pnpm build` comes first.
  it("is in no chunk the root and `@loadsheet/kit/node` load", () => {
    const reached = reach("node.mjs", reach("index.mjs"));
    expect([...reached]).not.toContain("messages.mjs");
    for (const name of reached) {
      const source = NodeFS.readFileSync(NodePath.join(dist, name), "utf8");
      expect(source, name).not.toContain("readMessages");
      expect(source, name).not.toContain("readDatabase");
    }
    const entry = NodeFS.readFileSync(NodePath.join(dist, "messages.mjs"), "utf8");
    expect(entry).toContain("readMessages");
    expect(entry).toContain("readDatabase");
  });

  it("is exported by neither of them", async () => {
    expect(Object.keys(await import("../src/index.ts"))).not.toContain("readMessages");
    const node = Object.keys(await import("../src/node/index.ts"));
    expect(node).not.toContain("readMessages");
    expect(node).not.toContain("readDatabase");
  });
});

it.each(["success", "shrink", "error", "probe-error", "tail-error", "fallback"])(
  "wipes the seek buffer after %s",
  async (mode) => {
    const lines = Array.from({ length: 300 }, (_, i) =>
      row({ n: (i - 299) * 60_000, pad: i === 299 ? 600 * 1024 : 4000 }),
    );
    NodeFS.writeFileSync(file(), lines.join("\n") + "\n");
    const reader = format();
    const buffers = new Set<ArrayBufferLike>();
    let enteredTail = false;
    const result = await drain({
      since: t0 - 10 * 60_000,
      until: t0 + 1,
      format: {
        ...reader,
        seek: {
          prepare: () => (mode === "fallback" ? "scan" : "ready"),
          timestamp(bytes) {
            buffers.add(bytes.buffer);
            if (
              mode === "error" ||
              (bytes.length > 256 * 1024 && mode === (enteredTail ? "tail-error" : "probe-error"))
            )
              throw new Error("failed probe");
            const line: { at: number } = JSON.parse(new TextDecoder().decode(bytes));
            return { at: line.at };
          },
        },
        parse(line, state, context) {
          if (context.tail && !enteredTail) {
            enteredTail = true;
            if (mode === "shrink") NodeFS.truncateSync(file(), 0);
          }
          return reader.parse(line, state, context);
        },
      },
    });
    expect(enteredTail).toBe(mode === "shrink" || mode === "success" || mode === "tail-error");
    if (mode === "probe-error") expect(buffers.size).toBeGreaterThanOrEqual(2);
    if (mode === "success" || mode === "tail-error") expect(buffers.size).toBeGreaterThanOrEqual(3);
    for (const buffer of buffers)
      expect(new Uint8Array(buffer).every((byte) => byte === 0)).toBe(true);
    expect(texts(result.found)).toHaveLength(mode === "shrink" ? 0 : 11);
  },
);

it("reuses one seek buffer across mixed-length large files without stale bytes and wipes on completion or early return", async () => {
  const oldLines = (count: number, thread: string, pad = 4000) =>
    Array.from({ length: count }, (_, i) => row({ n: (i - count - 120) * 60_000, thread, pad }));
  // File a is longer with a large final line; file b is shorter with a tiny final line and no trailing newline.
  await NodeFSP.writeFile(
    file("a.jsonl"),
    `${[...oldLines(360, "t-a"), row({ n: -1000, thread: "t-a", pad: 9000 })].join("\n")}\n`,
  );
  await NodeFSP.writeFile(
    file("b.jsonl"),
    [...oldLines(270, "t-b"), row({ n: -500, thread: "t-b", pad: 0 })].join("\n"),
  );
  await NodeFSP.writeFile(
    file("c.jsonl"),
    `${[
      ...oldLines(310, "t-c"),
      row({ n: -300, thread: "t-c", pad: 100 }),
      row({ n: -100, thread: "t-c", pad: 20 }),
    ].join("\n")}\n`,
  );

  const buffers = new Set<ArrayBufferLike>();
  const reader = format();
  const seekable: MessageFormat<{ lines: number }> = {
    ...reader,
    seek: {
      prepare: () => "ready",
      timestamp(bytes) {
        buffers.add(bytes.buffer);
        const line: { at: number } = JSON.parse(new TextDecoder().decode(bytes));
        return { at: line.at };
      },
    },
  };

  const sought = await drain({ since: t0 - 60_000, until: t0 + 1, format: seekable });
  const full = [];
  for await (const session of readMessages({
    place,
    formats: [seekable],
    since: t0 - 60_000,
    until: t0 + 1,
    minSeekBytes: Number.POSITIVE_INFINITY,
  })) {
    full.push(session);
  }
  expect(sought.found).toEqual(full);
  expect(texts(sought.found)).toEqual(["text -1000", "text -500", "text -300", "text -100"]);
  expect(buffers.size).toBe(1);
  const [shared] = buffers;
  expect(new Uint8Array(shared!).every((byte) => byte === 0)).toBe(true);

  // Early break (.return()) must still wipe the reused seek buffer in finally.
  buffers.clear();
  for await (const session of readMessages({
    place,
    formats: [seekable],
    since: t0 - 60_000,
    until: t0 + 1,
  })) {
    expect(session.thread).toBe("t-a");
    break;
  }
  expect(buffers.size).toBe(1);
  const [early] = buffers;
  expect(new Uint8Array(early!).every((byte) => byte === 0)).toBe(true);
});

it("exposes context.file lazily and returns exact threadHash(path) on both full and sought reads", async () => {
  await NodeFSP.writeFile(file("small.jsonl"), `${row({ n: 1, thread: "small" })}\n`);
  const largeOld = Array.from({ length: 280 }, (_, i) =>
    row({ n: (i - 400) * 60_000, thread: "large", pad: 4000 }),
  );
  await NodeFSP.writeFile(
    file("large.jsonl"),
    `${[...largeOld, row({ n: 2, thread: "large" })].join("\n")}\n`,
  );

  const descriptors: boolean[] = [];
  const hashes = new Map<string, string>();
  const reader = format();
  const lazyFormat: MessageFormat<{ lines: number }> = {
    ...reader,
    seek: {
      prepare: () => "ready",
      timestamp(bytes) {
        const line: { at: number } = JSON.parse(new TextDecoder().decode(bytes));
        return { at: line.at };
      },
    },
    parse(line, state, context) {
      descriptors.push(typeof Object.getOwnPropertyDescriptor(context, "file")?.get === "function");
      const parsed = reader.parse(line, state, context);
      const thread = parsed[0]?.thread;
      if (thread && context.file) hashes.set(thread, context.file);
      return parsed;
    },
  };

  await drain({ since: t0, until: t0 + 10, format: lazyFormat });
  expect(descriptors.length).toBeGreaterThanOrEqual(2);
  expect(descriptors.every(Boolean)).toBe(true);
  expect(hashes.get("small")).toBe(threadHash(file("small.jsonl")));
  expect(hashes.get("large")).toBe(threadHash(file("large.jsonl")));
});

it("forwards freshInitialState and uses small-file sync fast path with exact parity", async () => {
  const f1 = file("s1.jsonl");
  const f2 = file("s2.jsonl");
  await NodeFSP.writeFile(
    f1,
    `${row({ n: 1, thread: "t1" })}\n${row({ n: 2, by: "reply", thread: "t1" })}\n`,
  );
  await NodeFSP.writeFile(f2, `${row({ n: 3, thread: "t2" })}\n`);

  const created: { lines: number }[] = [];
  const seen: { lines: number }[] = [];
  const base = format();
  const freshFormat: MessageFormat<{ lines: number }> = {
    ...base,
    freshInitialState: true,
    initial() {
      const state = { lines: 0 };
      created.push(state);
      return state;
    },
    parse(line, state, context) {
      seen.push(state);
      return base.parse(line, state, context);
    },
  };

  const withFresh = await drain({ since: t0, until: t0 + 10, format: freshFormat });
  const withClone = await drain({ since: t0, until: t0 + 10, format: base });
  expect(withFresh.found).toEqual(withClone.found);
  expect(withFresh.summary).toEqual(withClone.summary);
  expect(created).toHaveLength(2);
  // Each file's initial state object was used directly without structuredClone.
  expect(seen[0]).toBe(created[0]);
  expect(seen[1]).toBe(created[0]);
  expect(seen[2]).toBe(created[1]);
});
