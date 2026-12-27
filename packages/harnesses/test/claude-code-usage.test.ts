import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findCanary } from "@loadsheet/fixtures";
import type { Fact, Place, Tally, UsageTokensFact } from "@loadsheet/kit";
import { foldFacts, memoryFiles, threadHash } from "@loadsheet/kit";
import { readTranscript, scanMachine, type ReadPosition } from "@loadsheet/kit/node";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { CLAUDE_CODE_RETENTION_DAYS, claudeCode, claudeTranscripts } from "../src/index.ts";

const FIXTURES = NodePath.join(import.meta.dirname, "fixtures/claude-code");
/** A session's main transcript and one of its subagents', sanitized together from one real session. */
const MAIN = NodePath.join(FIXTURES, "usage.jsonl");
const AGENT = NodePath.join(FIXTURES, "usage-agent.jsonl");
/** The fixtures' sanitized cwd is under this home. */
const PLACE: Place = { home: "/home/user", env: {} };
const machine = claudeCode.machine!;

const USAGE_TYPES = new Set(["usage-session", "compaction", "usage-tokens"]);
const usageOf = (facts: readonly Fact[]) => facts.filter((fact) => USAGE_TYPES.has(fact.type));

const parseLines = (lines: readonly string[], place: Place | null = PLACE) => {
  const state = claudeTranscripts.initial();
  const facts: Fact[] = [];
  for (const line of lines) {
    if (claudeTranscripts.markers.some((marker) => line.includes(marker))) {
      facts.push(...claudeTranscripts.parse(line, state, place ?? undefined));
    }
  }
  return { facts, state };
};

type Totals = {
  -readonly [
    Key in keyof Omit<
      UsageTokensFact,
      | "type"
      | "via"
      | "project"
      | "thread"
      | "threadId"
      | "agent"
      | "at"
      | "offTimeline"
      | "model"
      | "day"
    >
  ]: UsageTokensFact[Key];
};
/** Each day's token Facts summed, with the number of requests. */
const byDay = (facts: readonly Fact[]) => {
  const days: Record<string, Totals> = {};
  for (const fact of facts) {
    if (fact.type !== "usage-tokens") continue;
    const sum = (days[fact.day] ??= {
      requests: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      cacheRewrite: 0,
    });
    sum.requests! += fact.requests ?? 1;
    for (const key of Object.keys(sum) as (keyof Totals)[]) {
      if (key !== "requests") sum[key] += fact[key] as number;
    }
  }
  return days;
};

const read = async (path: string) =>
  (await NodeFSP.readFile(path, "utf8")).split("\n").filter(Boolean);

// Counted by hand from the fixtures with jq: assistant lines grouped by consecutive message.id,
// `<synthetic>` dropped. The main transcript has 33 assistant lines for 15 messages, one of them
// synthetic; the subagent's 13 lines for 5. Main writes its cache for 1 hour, the subagent for 5
// minutes. The main transcript compacted once, by hand, and no two requests in either file are 5
// to 60 minutes apart: 14:54 to 15:54 is exactly 60.
describe("a sanitized Claude Code session's usage", () => {
  it("counts each request once, by the UTC day it was made", async () => {
    const { facts } = parseLines(await read(MAIN));
    const at = { via: "t3-code", project: "~/dir-1/file-1" };
    expect(facts.filter((fact) => fact.type === "usage-session")).toEqual([
      { type: "usage-session", day: "2026-11-18", ...at, thread: "main" },
    ]);
    expect(facts.filter((fact) => fact.type === "compaction")).toEqual([
      // Two days after the session started, dated by its start.
      { type: "compaction", day: "2026-11-18", ...at, thread: "main", manual: true, first: true },
    ]);
    const tokens = facts.filter((fact) => fact.type === "usage-tokens");
    expect(tokens).toHaveLength(14);
    expect(new Set(tokens.map((fact) => `${fact.model} ${fact.thread} ${fact.project}`))).toEqual(
      new Set(["claude-opus-5-5 main ~/dir-1/file-1"]),
    );
    expect(byDay(facts)).toEqual({
      "2026-11-18": {
        requests: 11,
        input: 24,
        output: 7058,
        reasoning: 1037,
        cacheRead: 704316,
        cacheWrite: 158653,
        cacheWrite5m: 0,
        cacheWrite1h: 158653,
        cacheRewrite: 0,
      },
      "2026-11-19": {
        requests: 3,
        input: 6,
        output: 2160,
        reasoning: 514,
        cacheRead: 354016,
        cacheWrite: 93493,
        cacheWrite5m: 0,
        cacheWrite1h: 93493,
        cacheRewrite: 0,
      },
    });
    // The first request, as before: 2 input, 24,755 cache creation, 28,300 cache read.
    expect(facts.filter((fact) => fact.type === "tokens")).toEqual([
      { type: "tokens", day: "2026-11-18", via: "t3-code", tokens: 53057 },
    ]);
  });

  it("counts a subagent's file as one subagent conversation, and only its tokens", async () => {
    const { facts } = parseLines(await read(AGENT));
    const at = { via: "t3-code", project: "~/dir-1/file-1", thread: "subagent" };
    expect(facts.filter((fact) => fact.type === "usage-session")).toEqual([
      { type: "usage-session", day: "2026-11-20", ...at },
    ]);
    // Its parent counts the session, its listing and its first tokens.
    expect(facts.filter((fact) => ["session", "tokens", "listed"].includes(fact.type))).toEqual([]);
    expect(facts.filter((fact) => fact.type === "compaction")).toEqual([]);
    expect(byDay(facts)).toEqual({
      "2026-11-20": {
        requests: 5,
        input: 10,
        output: 2700,
        reasoning: 563,
        cacheRead: 152219,
        cacheWrite: 49103,
        cacheWrite5m: 49103,
        cacheWrite1h: 0,
        cacheRewrite: 0,
      },
    });
  });

  it("names no home directory without a Place to tell it", async () => {
    const { facts } = parseLines(await read(MAIN), null);
    expect(new Set(usageOf(facts).map((fact) => (fact as { project: string }).project))).toEqual(
      new Set(["unknown"]),
    );
  });

  it("lets no fixture text, id or home path into its Facts or its State", async () => {
    for (const path of [MAIN, AGENT]) {
      const lines = await read(path);
      const { facts, state } = parseLines(lines);
      const ids = lines.flatMap((line) => {
        const id = (JSON.parse(line) as { message?: { id?: unknown } }).message?.id;
        return typeof id === "string" ? [id] : [];
      });
      expect(ids.length).toBeGreaterThan(0);
      const forbidden = ["/home/user", ...new Set(ids)];
      expect(findCanary(facts, forbidden)).toEqual([]);
      expect(findCanary(JSON.parse(JSON.stringify(state)), forbidden)).toEqual([]);
    }
  });

  describe("read through readTranscript", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-claude-usage-"));
    });
    afterEach(async () => {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    });

    const batches = 8;
    const cases = [MAIN, AGENT].flatMap((fixture) =>
      Array.from({ length: batches }, (_, batch) => ({
        fixture,
        batch,
        name: NodePath.basename(fixture),
      })),
    );
    it.each(cases)(
      "gives the same Facts resumed as read whole ($name, batch $batch)",
      async ({ fixture, batch }) => {
        const whole = await readTranscript(fixture, claudeTranscripts, undefined, { place: PLACE });
        expect(usageOf(whole!.records).length).toBeGreaterThan(0);
        const lines = await read(fixture);
        // readTranscript skips lines the parser would not change anything for; it counts the same.
        if (batch === 0) expect(whole!.records).toEqual(parseLines(lines).facts);
        const cuts = lines.length + 1;
        const start = Math.floor((batch * cuts) / batches);
        const end = Math.floor(((batch + 1) * cuts) / batches);
        const chunks = lines.map((line) => `${line}\n`);
        async function check(cut: number) {
          const path = NodePath.join(dir, `session-${cut}.jsonl`);
          await NodeFSP.writeFile(path, chunks.slice(0, cut).join(""));
          const first = await readTranscript(path, claudeTranscripts, undefined, { place: PLACE });
          // The cache holds the position as JSON.
          const saved = JSON.parse(JSON.stringify(first!.position)) as ReadPosition;
          await NodeFSP.appendFile(path, chunks.slice(cut).join(""));
          const second = await readTranscript(path, claudeTranscripts, saved, { place: PLACE });
          expect(second!.resumed || cut === 0).toBe(true);
          expect([...first!.records, ...second!.records], `cut at ${cut}`).toEqual(whole!.records);
        }
        for (let i = start; i < end; i += 16) {
          await Promise.all(Array.from({ length: Math.min(16, end - i) }, (_, j) => check(i + j)));
        }
      },
    );
  });
});

describe("Claude Code usage", () => {
  const line = (value: Record<string, unknown>) =>
    JSON.stringify({
      timestamp: "2026-03-01T23:30:00.000-02:00",
      entrypoint: "cli",
      version: "2.1.0",
      cwd: "/home/jo/work/app",
      ...value,
    });
  const request = (
    id: string | undefined,
    timestamp: string,
    usage: Record<string, unknown>,
    extra: Record<string, unknown> = {},
    model = "claude-opus-5-5",
  ) =>
    line({
      type: "assistant",
      timestamp,
      message: { model, ...(id === undefined ? {} : { id }), content: [], usage },
      ...extra,
    });
  const compact = (trigger: string, extra: Record<string, unknown> = {}) =>
    line({
      type: "system",
      subtype: "compact_boundary",
      content: "Conversation compacted",
      compactMetadata: { trigger, preTokens: 180000 },
      ...extra,
    });
  const jo: Place = { home: "/home/jo", env: {} };
  const tokens = (facts: readonly Fact[]) =>
    facts.filter((fact): fact is UsageTokensFact => fact.type === "usage-tokens");

  it("keeps supported native tool labels", () => {
    const names = ["Monitor", "PushNotification", "WaitForMcpServers", "private.canary"];
    const { facts } = parseLines([
      line({
        type: "assistant",
        message: { content: names.map((name) => ({ type: "tool_use", name })) },
      }),
    ]);
    expect(facts.flatMap((fact) => (fact.type === "usage-tool" ? [fact.tool] : []))).toEqual([
      "Monitor",
      "PushNotification",
      "WaitForMcpServers",
      "other",
    ]);
  });

  it("verifies MCP calls in a separate subagent transcript against its parent", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "claude-parent-"));
    try {
      const projects = NodePath.join(dir, ".claude", "projects", "project");
      const subagents = NodePath.join(projects, "session", "subagents");
      await NodeFSP.mkdir(subagents, { recursive: true });
      const parent = NodePath.join(projects, "session.jsonl");
      const child = NodePath.join(subagents, "agent-test.jsonl");
      const parentLines = [
        line({
          type: "attachment",
          attachment: { type: "mcp_instructions_delta", addedNames: ["listed__server"] },
        }),
        line({ type: "user", message: { content: "hi" } }),
      ];
      const childLine = line({
        type: "assistant",
        isSidechain: true,
        message: {
          content: ["mcp__listed__server__read", "mcp__private__read"].map((name) => ({
            type: "tool_use",
            name,
          })),
        },
      });
      await NodeFSP.writeFile(parent, `${parentLines.join("\n")}\n`);
      await NodeFSP.writeFile(child, `${childLine}\n`);
      await NodeFSP.writeFile(NodePath.join(subagents, "agent-sibling.jsonl"), `${childLine}\n`);
      const read = await readTranscript(child, claudeTranscripts);
      const facts = read!.records;
      expect(facts.flatMap((fact) => (fact.type === "usage-tool" ? [fact.tool] : []))).toEqual([
        "mcp:listed__server",
        "other",
      ]);
      expect(facts.flatMap((fact) => (fact.type === "used" ? [fact.item] : []))).toEqual([
        "mcp:listed__server",
      ]);
      expect(findCanary(read, ["private", "agent-test", "session.jsonl"])).toEqual([]);
      let parentReads = 0;
      const parentFormat = claudeTranscripts.parent!;
      const instrumented = {
        ...claudeCode,
        machine: {
          ...machine,
          transcripts: {
            ...claudeTranscripts,
            parent: {
              ...parentFormat,
              collect(source: string, names: Set<string>) {
                parentReads += 1;
                parentFormat.collect(source, names);
              },
            },
          },
        },
      };
      const scan = (onProgress?: (progress: { done: number }) => void) =>
        scanMachine({
          harnesses: [instrumented],
          place: { home: dir, env: {} },
          now: new Date("2026-03-02T12:00:00Z"),
          days: 2,
          tool: "test",
          cacheDir: NodePath.join(dir, "cache"),
          ...(onProgress ? { onProgress } : {}),
        });
      const cold = await scan();
      expect(cold.usage?.tools?.map((cell) => cell.tool)).toEqual(["mcp:listed__server", "other"]);
      expect(cold.cells.find((cell) => cell.item === "mcp:listed__server")).toMatchObject({
        sessions: 1,
        byModel: 2,
      });
      expect(parentReads).toBe(1);
      expect(await scan()).toEqual(cold);
      expect(parentReads).toBe(1);
      await NodeFSP.appendFile(parent, `${line({ type: "progress" })}\n`);
      const done: number[] = [];
      expect(await scan((progress) => done.push(progress.done))).toEqual(cold);
      // The subagents wait on their parent, which resumes and finds no new names.
      expect(done).toEqual([0, 1, 2, 3]);
      expect(parentReads).toBe(1);
      expect(await scan()).toEqual(cold);
      expect(parentReads).toBe(1);
      await NodeFSP.rm(parent);
      const after = await scan();
      expect(
        after.usage?.tools?.map(({ tool, calls, unattributedMcp }) => [
          tool,
          calls,
          unattributedMcp,
        ]),
      ).toEqual([["other", 4, 4]]);
      expect(after.cells.some((cell) => cell.item === "mcp:listed__server")).toBe(false);
      const resumed = await readTranscript(child, claudeTranscripts, read!.position);
      expect(resumed!.resumed).toBe(false);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("counts a message written once per content block as one request", () => {
    const usage = { input_tokens: 3, output_tokens: 10, cache_creation_input_tokens: 7 };
    const { facts } = parseLines(
      [
        request("a", "2026-03-02T10:00:00Z", usage),
        request("a", "2026-03-02T10:00:01Z", usage),
        line({ type: "user", message: { content: [{ type: "tool_result", content: "x" }] } }),
        request("a", "2026-03-02T10:00:02Z", usage),
        request("b", "2026-03-02T10:00:03Z", usage),
        // Ids come back only next to each other; one that comes back later is a new request.
        request("a", "2026-03-02T10:00:04Z", usage),
        // Without an id, each line counts.
        request(undefined, "2026-03-02T10:00:05Z", usage),
        request(undefined, "2026-03-02T10:00:06Z", usage),
      ],
      jo,
    );
    expect(tokens(facts).map((fact) => fact.output)).toEqual([10, 10, 10, 10, 10]);
    expect(tokens(facts)[0]).toEqual({
      type: "usage-tokens",
      day: "2026-03-02",
      via: "cli",
      project: "~/work/app",
      thread: "main",
      model: "claude-opus-5-5",
      input: 3,
      output: 10,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 7,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      cacheRewrite: 0,
      at: Date.parse("2026-03-02T10:00:00Z") / 1000,
      activeSeconds: 0,
      // No user prompt before it.
      since: 0,
    });
  });

  it("counts the seconds since the request before when at most 300", () => {
    const { facts, state } = parseLines(
      [
        request("a", "2026-03-02T10:58:00Z", { input_tokens: 1 }),
        request("b", "2026-03-02T11:00:30Z", { input_tokens: 1 }),
        // A gap over 300 seconds is a pause, not work.
        request("c", "2026-03-02T11:05:31Z", { input_tokens: 1 }),
        request("d", "2026-03-02T11:10:31Z", { input_tokens: 1 }),
      ],
      jo,
    );
    expect(tokens(facts).map(({ activeSeconds }) => activeSeconds)).toEqual([0, 150, 0, 300]);
    expect(state.at).toBe(Date.parse("2026-03-02T11:10:31Z"));
  });

  it("skips <synthetic> messages, which never reached the API", () => {
    const usage = { input_tokens: 0, output_tokens: 0 };
    const { facts, state } = parseLines(
      [
        request("a", "2026-03-02T10:00:00Z", { input_tokens: 1 }),
        request("s", "2026-03-02T10:30:00Z", usage, {}, "<synthetic>"),
        // The synthetic message moved neither the last id nor the last request's minute.
        request("a", "2026-03-02T10:31:00Z", { input_tokens: 2 }),
        request("b", "2026-03-02T10:32:00Z", {
          cache_creation_input_tokens: 5,
          cache_creation: { ephemeral_5m_input_tokens: 5 },
        }),
      ],
      jo,
    );
    expect(tokens(facts).map(({ input, cacheRewrite }) => [input, cacheRewrite])).toEqual([
      [1, 0],
      [0, 5],
    ]);
    expect(state.minute).toBe(Date.parse("2026-03-02T10:32:00Z") / 60_000);
  });

  it("dates each request by its own UTC day, and the session by its start", () => {
    const { facts } = parseLines(
      [
        line({ type: "user", message: { content: "hi" } }),
        request("a", "2026-03-02T23:59:59.999Z", { input_tokens: 1 }),
        request("b", "2026-03-03T00:00:00.000Z", { input_tokens: 2 }),
      ],
      jo,
    );
    expect(facts.find((fact) => fact.type === "usage-session")?.day).toBe("2026-03-02");
    expect(tokens(facts).map(({ day, input }) => [day, input])).toEqual([
      ["2026-03-02", 1],
      ["2026-03-03", 2],
    ]);
  });

  it("splits cache writes by lifetime and counts reasoning inside output", () => {
    const { facts } = parseLines(
      [
        request("a", "2026-03-02T10:00:00Z", {
          input_tokens: 2,
          output_tokens: 300,
          output_tokens_details: { thinking_tokens: 120 },
          cache_read_input_tokens: 5000,
          cache_creation_input_tokens: 900,
          cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 300 },
        }),
        // An older line has no split: it stays unsplit.
        request("b", "2026-03-02T10:01:00Z", { cache_creation_input_tokens: 40 }),
      ],
      jo,
    );
    expect(
      tokens(facts).map((fact) => [
        fact.output,
        fact.reasoning,
        fact.cacheRead,
        fact.cacheWrite,
        fact.cacheWrite5m,
        fact.cacheWrite1h,
      ]),
    ).toEqual([
      [300, 120, 5000, 900, 600, 300],
      [0, 0, 0, 40, 0, 0],
    ]);
  });

  it("counts as rewritten the cache writes of a request 5 to 60 minutes after the one before", () => {
    const write = (tokens: number) => ({
      cache_creation_input_tokens: tokens,
      cache_creation: { ephemeral_5m_input_tokens: tokens },
    });
    const { facts } = parseLines(
      [
        request("a", "2026-03-02T10:00:59Z", write(1)),
        // 4 minutes by the clock's minutes: the 5-minute cache was still there.
        request("b", "2026-03-02T10:04:00Z", write(2)),
        request("c", "2026-03-02T10:09:00Z", write(4)),
        request("d", "2026-03-02T11:08:59Z", write(8)),
        // 60 minutes: a 1-hour cache is gone too.
        request("e", "2026-03-02T12:08:00Z", write(16)),
        // A subagent's line in the same file follows the file's last request.
        request("f", "2026-03-02T12:20:00Z", write(32), { isSidechain: true }),
        request("f", "2026-03-02T12:40:00Z", write(32), { isSidechain: true }),
        request("g", "2026-03-02T12:35:00Z", write(64), {}, "different-model"),
        request(
          "h",
          "2026-03-02T12:50:00Z",
          { cache_creation_input_tokens: 128, cache_creation: { ephemeral_1h_input_tokens: 128 } },
          {},
          "different-model",
        ),
      ],
      jo,
    );
    expect(tokens(facts).map(({ cacheWrite, cacheRewrite }) => [cacheWrite, cacheRewrite])).toEqual(
      [
        [1, 0],
        [2, 0],
        [4, 4],
        [8, 8],
        [16, 0],
        [32, 32],
        [64, 0],
        [128, 0],
      ],
    );
    expect(tokens(facts).find((cell) => cell.cacheWrite === 32)?.thread).toBe("subagent");
  });

  it("measures a request's cache gap from the latest request, not from a line written out of order", () => {
    const write = (tokens: number) => ({
      cache_creation_input_tokens: tokens,
      cache_creation: { ephemeral_5m_input_tokens: tokens },
    });
    const { facts } = parseLines(
      [
        request("a", "2026-03-02T11:00:00Z", write(1)),
        request("b", "2026-03-02T10:54:00Z", write(2)),
        request("c", "2026-03-02T11:01:00Z", write(4)),
      ],
      jo,
    );
    expect(tokens(facts).map(({ cacheRewrite }) => cacheRewrite)).toEqual([0, 0, 0]);
  });

  it("counts automatic and manual compactions, the first one marked", () => {
    const { facts, state } = parseLines(
      [
        line({ type: "user", message: { content: "hi" } }),
        compact("auto"),
        compact("manual"),
        line({ type: "system", subtype: "turn_duration" }),
        compact("auto", { timestamp: "2026-03-05T10:00:00Z" }),
      ],
      jo,
    );
    const at = { day: "2026-03-02", via: "cli", project: "~/work/app", thread: "main" };
    expect(facts.filter((fact) => fact.type === "compaction")).toEqual([
      { type: "compaction", ...at, manual: false, first: true },
      { type: "compaction", ...at, manual: true, first: false },
      { type: "compaction", ...at, manual: false, first: false },
    ]);
    expect(state.compacted).toBe(true);

    const side = parseLines(
      [compact("auto", { isSidechain: true, agentId: "a1", sessionId: "session-one" })],
      jo,
    );
    expect(side.facts.filter((fact) => fact.type !== "usage-session")).toEqual([
      {
        type: "compaction",
        ...at,
        thread: "subagent",
        threadId: threadHash("session-one"),
        agent: threadHash("a1"),
        manual: false,
        first: true,
      },
    ]);
  });

  it("keys the project by the cwd the file starts in, never a home directory in full", () => {
    const project = (cwd: unknown, place: Place | null = jo) =>
      parseLines([line({ type: "user", cwd, message: { content: "hi" } })], place).facts.find(
        (fact) => fact.type === "usage-session",
      )?.project;
    expect(project("/home/jo/work/app")).toBe("~/work/app");
    expect(project("/home/jo/work/app/")).toBe("~/work/app");
    expect(project("/home/jo")).toBe("~");
    expect(project("/srv/build/app")).toBe("/srv/build/app");
    expect(project("/home/other/app")).toBe("unknown");
    expect(project("/Users/jo/app")).toBe("unknown");
    expect(project("/root/app")).toBe("unknown");
    expect(project("C:\\Users\\jo\\app")).toBe("unknown");
    expect(project("relative/app")).toBe("unknown");
    expect(project("/srv/a\nb")).toBe("unknown");
    expect(project(undefined)).toBe("unknown");
    expect(project("/home/jo/work/app", null)).toBe("unknown");
    expect(project("/srv/build/app", null)).toBe("/srv/build/app");
    expect(project("C:\\Users\\jo\\app", { home: "C:\\Users\\jo", env: {} })).toBe("~/app");
    // A folder made by joining the home with its own path is keyed under the home once.
    expect(project("/home/jo/home/jo/.t3/scratch/a/app")).toBe("~/.t3/scratch/a/app");
    expect(project("/home/jo/home/jo/home/jo/work")).toBe("~/work");
    expect(project("/home/jo/home/jo")).toBe("~");
    expect(project("/home/jo/home/joe/app")).toBe("~/home/joe/app");
    expect(project("C:\\Users\\jo\\Users\\jo\\app", { home: "C:\\Users\\jo", env: {} })).toBe(
      "~/app",
    );

    // A later cd does not move the session.
    const moved = parseLines(
      [
        line({ type: "user", message: { content: "hi" } }),
        request("a", "2026-03-02T10:00:00Z", { input_tokens: 1 }, { cwd: "/home/jo/elsewhere" }),
      ],
      jo,
    );
    expect(tokens(moved.facts)[0]?.project).toBe("~/work/app");
  });

  it("puts no model name with a path or markup in a Fact", () => {
    const { facts } = parseLines(
      [
        request("a", "2026-03-02T10:00:00Z", {}, {}, "arn:aws:bedrock:x/claude"),
        request("b", "2026-03-02T10:00:01Z", {}, {}, "<b>"),
        request("c", "2026-03-02T10:00:02Z", {}, {}, "us.anthropic.claude-opus-5-5"),
      ],
      jo,
    );
    expect(tokens(facts).map((fact) => fact.model)).toEqual([
      "unknown",
      "unknown",
      "us.anthropic.claude-opus-5-5",
    ]);
    expect(findCanary(facts, ["/home/jo"])).toEqual([]);
  });
});

describe("Claude Code turns, hours, tools and limits", () => {
  const jo: Place = { home: "/home/jo", env: {} };
  const line = (value: Record<string, unknown>) =>
    JSON.stringify({ entrypoint: "cli", version: "2.1.0", cwd: "/home/jo/work/app", ...value });
  const prompt = (timestamp: string, content: unknown, extra: Record<string, unknown> = {}) =>
    line({ type: "user", timestamp, message: { role: "user", content }, ...extra });
  const reply = (
    id: string,
    timestamp: string,
    content: unknown[] = [],
    extra: Record<string, unknown> = {},
    model = "claude-opus-5-5",
  ) =>
    line({
      type: "assistant",
      timestamp,
      message: { model, id, content, usage: { input_tokens: 1, output_tokens: 1 } },
      ...extra,
    });
  const use = (name: string, input: Record<string, unknown> = {}) => ({
    type: "tool_use",
    id: "toolu_secret",
    name,
    input,
  });
  const result = (timestamp: string, extra: Record<string, unknown> = {}) =>
    line({
      type: "user",
      timestamp,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_secret", content: "secret output" }],
      },
      toolUseResult: { stdout: "secret output" },
      ...extra,
    });
  const apiError = (timestamp: string, status: number, retryAttempt: number) =>
    line({
      type: "system",
      subtype: "api_error",
      level: "error",
      timestamp,
      error: { status, message: "secret error" },
      retryAttempt,
      maxRetries: 10,
    });

  /**
   * Two prompts. The first runs 10 s over two replies with five tool calls (an MCP tool, two
   * subagent starts in one message and a name that is not a tool's), then a notification ends it
   * and its answer is no part of it. The second starts before midnight, hits the rate limit after
   * it (two retries, then the failed reply), runs 40 s until the user stops it, and hits the limit
   * again on the next request.
   */
  const SESSION = [
    line({
      type: "attachment",
      timestamp: "2026-03-02T10:00:00Z",
      attachment: { type: "mcp_instructions_delta", addedNames: ["linear"] },
    }),
    prompt("2026-03-02T10:00:00Z", "Fix the secret bug"),
    reply("a", "2026-03-02T10:00:05Z", [
      use("Bash", { command: "cat secret" }),
      use("mcp__linear__list_issues"),
    ]),
    result("2026-03-02T10:00:06Z"),
    reply("b", "2026-03-02T10:00:10Z", [
      use("Agent", { subagent_type: "general-purpose", prompt: "secret" }),
      use("Task", { prompt: "secret" }),
      use("cat ~/secret"),
    ]),
    prompt("2026-03-02T10:05:00Z", "<task-notification>secret</task-notification>"),
    reply("c", "2026-03-02T10:05:10Z"),
    prompt("2026-03-02T23:59:50Z", [{ type: "text", text: "Next secret" }]),
    reply("d", "2026-03-03T00:00:05Z"),
    apiError("2026-03-03T00:00:10Z", 429, 1),
    apiError("2026-03-03T00:00:15Z", 429, 2),
    apiError("2026-03-03T00:00:16Z", 500, 1),
    reply(
      "e",
      "2026-03-03T00:00:20Z",
      [{ type: "text", text: "secret limit text" }],
      { isApiErrorMessage: true, error: "rate_limit", apiErrorStatus: 429 },
      "<synthetic>",
    ),
    prompt("2026-03-03T00:00:30Z", [{ type: "text", text: "[Request interrupted by user]" }]),
    reply("f", "2026-03-03T00:00:45Z"),
    apiError("2026-03-03T00:01:00Z", 429, 1),
  ];

  const ofType = <T extends Fact["type"]>(facts: readonly Fact[], type: T) =>
    facts.filter((fact): fact is Extract<Fact, { type: T }> => fact.type === type);
  const summed = (facts: readonly Fact[], key: (fact: Fact) => string) => {
    const out: Record<string, Record<string, number>> = {};
    for (const fact of facts) {
      const cell = (out[key(fact)] ??= {});
      for (const [name, value] of Object.entries(fact)) {
        if (typeof value === "number" && name !== "hour" && name !== "windowMinutes")
          cell[name] = (cell[name] ?? 0) + value;
      }
    }
    return out;
  };

  it("counts each prompt as a turn on its day, timed to its last reply, stopped by the user", () => {
    const turns = ofType(parseLines(SESSION, jo).facts, "usage-turn");
    expect(
      turns.every(
        (fact) =>
          fact.day === "2026-03-02" &&
          fact.via === "cli" &&
          fact.project === "~/work/app" &&
          fact.thread === "main",
      ),
    ).toBe(true);
    expect(summed(turns, () => "all")).toEqual({
      all: {
        turns: 2,
        spoke: 2,
        timed: 2,
        durationMs: 10_000 + 40_000,
        interrupted: 1,
        toolCalls: 5,
        withSubagents: 1,
      },
    });
  });

  it("reads the tone of each prompt the user wrote and counts the session's first yell once", () => {
    const { facts } = parseLines(
      [
        // in a session T3 Code drove, a brief an agent wrote is a turn with no tone
        prompt("2026-03-02T09:59:00Z", "Act as the reviewer for this task. STOP AND FIX IT", {
          entrypoint: "t3-code",
        }),
        prompt("2026-03-02T10:00:00Z", "WHY IS THIS STILL BROKEN"),
        reply("a", "2026-03-02T10:00:40Z"),
        prompt("2026-03-02T10:01:00Z", "Thanks, now run `git commit -m 'damn'`"),
        reply("b", "2026-03-02T10:01:30Z"),
        reply("c", "2026-03-02T10:03:00Z"),
        prompt("2026-03-02T10:04:00Z", "bro, what the hell"),
        reply("d", "2026-03-02T10:04:10Z"),
      ],
      jo,
    );
    const turns = ofType(facts, "usage-turn");
    expect(summed(turns, () => "all")).toEqual({
      all: {
        turns: 4,
        spoke: 3,
        timed: 3,
        durationMs: 40_000 + 120_000 + 10_000,
        yelled: 2,
        shouted: 1,
        thanked: 1,
      },
    });
    // 40 s passes 0 and 30 s; 2 min passes 0, 30 s, 1 and 2 min over two replies; 10 s passes 0
    const longer = Array.from({ length: 10 }, () => 0);
    for (const turn of turns) for (const index of turn.longer ?? []) longer[index]! += 1;
    expect(longer).toEqual([3, 2, 1, 1, 0, 0, 0, 0, 0, 0]);
    const where = { day: "2026-03-02", via: "t3-code", project: "~/work/app", thread: "main" };
    expect(ofType(facts, "usage-spoke")).toEqual([{ type: "usage-spoke", ...where }]);
    expect(ofType(facts, "usage-yelled")).toEqual([{ type: "usage-yelled", ...where }]);
  });

  it("reads a role the user gave in a session they started themselves as their prompt", () => {
    const { facts } = parseLines(
      [
        prompt(
          "2026-03-02T10:00:00Z",
          "Act as the reviewer for this task. Please review the diff.",
        ),
      ],
      jo,
    );
    expect(summed(ofType(facts, "usage-turn"), () => "all")).toEqual({
      all: { turns: 1, spoke: 1, thanked: 1 },
    });
    expect(ofType(facts, "usage-spoke")).toHaveLength(1);
  });

  it("counts a session's tone only for the thread the file counted as a session", () => {
    const { facts } = parseLines(
      [
        prompt("2026-03-02T10:00:00Z", "Check the build", { isSidechain: true }),
        prompt("2026-03-02T10:01:00Z", "bro, it's still red"),
      ],
      jo,
    );
    expect(ofType(facts, "usage-session").map((fact) => fact.thread)).toEqual(["subagent"]);
    expect(ofType(facts, "usage-spoke")).toEqual([]);
    expect(ofType(facts, "usage-yelled")).toEqual([]);
    for (const cell of foldFacts("claude-code", facts).usage!.sessions) {
      expect(cell.spoke ?? 0).toBeLessThanOrEqual(cell.sessions);
      expect(cell.yelled ?? 0).toBeLessThanOrEqual(cell.spoke ?? 0);
    }
  });

  it("counts a tool stopped by the user as the turn's interruption", () => {
    const { facts } = parseLines(
      [
        prompt("2026-03-02T10:00:00Z", "Run it"),
        reply("a", "2026-03-02T10:00:02Z", [use("Bash")]),
        result("2026-03-02T10:00:09Z", { toolUseResult: { interrupted: true, stdout: "" } }),
        result("2026-03-02T10:00:10Z", { toolUseResult: { interrupted: true, stdout: "" } }),
        reply("b", "2026-03-02T10:00:15Z", [use("Read")]),
      ],
      jo,
    );
    const turns = ofType(facts, "usage-turn");
    expect(summed(turns, () => "all")).toEqual({
      all: { turns: 1, spoke: 1, timed: 1, durationMs: 9_000, interrupted: 1, toolCalls: 1 },
    });
    expect(ofType(facts, "usage-tool").map((fact) => fact.tool)).toEqual(["Bash", "Read"]);
    expect(ofType(facts, "usage-hour").filter((fact) => fact.requests)).toHaveLength(2);
  });

  it("names the thread of a tool call as the requests of its conversation do", () => {
    const { facts } = parseLines(
      [
        prompt("2026-03-02T10:00:00Z", "Run it", { sessionId: "session-one" }),
        reply("a", "2026-03-02T10:00:02Z", [use("Bash")], { sessionId: "session-one" }),
      ],
      jo,
    );
    const [request] = ofType(facts, "usage-tokens");
    const [call] = ofType(facts, "usage-tool");
    expect(request?.threadId).toBe(threadHash("session-one"));
    expect(call).toMatchObject({ tool: "Bash", threadId: request?.threadId });
    expect(call).not.toHaveProperty("agent");
  });

  const toolAnswer = (timestamp: string, id: string, error?: true) =>
    line({
      type: "user",
      timestamp,
      sessionId: "session-one",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: id, content: "secret output", is_error: error },
        ],
      },
      toolUseResult: "secret output",
    });
  it("counts a failed tool call on its call day, by hashed call id, once", () => {
    const { facts, state } = parseLines(
      [
        prompt("2026-03-02T10:00:00Z", "Run it", { sessionId: "session-one" }),
        reply(
          "a",
          "2026-03-02T23:59:59Z",
          [
            { ...use("Bash"), id: "toolu_one" },
            { ...use("Read"), id: "toolu_two" },
          ],
          { sessionId: "session-one" },
        ),
        toolAnswer("2026-03-03T00:00:01Z", "toolu_one", true),
        toolAnswer("2026-03-03T00:00:02Z", "toolu_two"),
        toolAnswer("2026-03-03T00:00:03Z", "toolu_two", true),
        toolAnswer("2026-03-03T00:00:04Z", "toolu_unknown", true),
        toolAnswer("2026-03-03T00:00:05Z", "toolu_one", true),
      ],
      jo,
    );
    const failed = ofType(facts, "usage-tool").filter((fact) => fact.errors);
    expect(failed).toMatchObject([
      { tool: "Bash", calls: 0, errors: 1, day: "2026-03-02", threadId: threadHash("session-one") },
    ]);
    expect(ofType(facts, "usage-tool").filter((fact) => fact.calls !== 0)).toHaveLength(2);
    expect(state.calls).toBeUndefined();
    expect(JSON.stringify(facts)).not.toContain("toolu_");
  });

  it("keeps only listed, safe MCP tool names and falls back to the server for calls and errors", () => {
    const listed = line({
      type: "attachment",
      timestamp: "2026-03-02T10:00:01Z",
      attachment: { type: "mcp_instructions_delta", addedNames: ["srv"] },
    });
    const tools = line({
      type: "attachment",
      timestamp: "2026-03-02T10:00:01Z",
      attachment: {
        type: "deferred_tools_delta",
        addedNames: ["mcp__srv__do_it", "mcp__srv__bad/name"],
      },
    });
    const { facts, state } = parseLines(
      [
        prompt("2026-03-02T10:00:00Z", "Run it", { sessionId: "session-one" }),
        listed,
        tools,
        reply(
          "a",
          "2026-03-02T10:00:02Z",
          [
            { ...use("mcp__srv__do_it"), id: "toolu_listed" },
            { ...use("mcp__srv__unlisted_canary"), id: "toolu_unlisted" },
            { ...use("mcp__srv__unlisted_canary"), id: "toolu_pending" },
            use("mcp__srv__bad/name"),
            use("mcp__stranger__do_it"),
          ],
          { sessionId: "session-one" },
        ),
        toolAnswer("2026-03-02T10:00:03Z", "toolu_listed", true),
        toolAnswer("2026-03-02T10:00:04Z", "toolu_unlisted", true),
      ],
      jo,
    );
    expect(ofType(facts, "usage-tool").map(({ tool, threadTool }) => [tool, threadTool])).toEqual([
      ["mcp:srv", "mcp:srv/do_it"],
      ["mcp:srv", undefined],
      ["mcp:srv", undefined],
      ["mcp:srv", undefined],
      ["other", undefined],
      ["mcp:srv", "mcp:srv/do_it"],
      ["mcp:srv", undefined],
    ]);
    expect(findCanary({ facts, state }, ["unlisted_canary", "bad/name", "toolu_"])).toEqual([]);
  });

  it("names an unlisted tool of a verified server once a call of it runs", () => {
    const { facts, state } = parseLines(
      [
        prompt("2026-03-02T10:00:00Z", "Run it", { sessionId: "session-one" }),
        line({
          type: "attachment",
          timestamp: "2026-03-02T10:00:01Z",
          attachment: { type: "mcp_instructions_delta", addedNames: ["srv"] },
        }),
        reply(
          "a",
          "2026-03-02T10:00:02Z",
          [
            { ...use("mcp__srv__up_front"), id: "toolu_ran" },
            { ...use("mcp__srv__failed_canary"), id: "toolu_failed" },
            { ...use("mcp__srv__pending_canary"), id: "toolu_pending" },
          ],
          { sessionId: "session-one" },
        ),
        toolAnswer("2026-03-02T10:00:03Z", "toolu_ran"),
        toolAnswer("2026-03-02T10:00:04Z", "toolu_failed", true),
        reply("b", "2026-03-02T10:00:05Z", [{ ...use("mcp__srv__up_front"), id: "toolu_again" }], {
          sessionId: "session-one",
        }),
      ],
      jo,
    );
    expect(
      ofType(facts, "usage-tool").map(({ threadTool, named, calls, errors }) => [
        threadTool ?? named,
        calls ?? 1,
        errors ?? 0,
      ]),
    ).toEqual([
      [undefined, 1, 0],
      [undefined, 1, 0],
      [undefined, 1, 0],
      ["mcp:srv/up_front", 0, 0],
      [undefined, 0, 1],
      ["mcp:srv/up_front", 1, 0],
    ]);
    const saved = JSON.parse(JSON.stringify(state));
    expect(findCanary({ facts, saved }, ["failed_canary", "pending_canary"])).toEqual([]);
  });

  it.each(["\n", ""])("names a tool after appending its result (ending %j)", async (ending) => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "claude-mcp-resume-"));
    try {
      const projects = NodePath.join(home, ".claude", "projects", "project");
      const path = NodePath.join(projects, "session-one.jsonl");
      const cacheDir = NodePath.join(home, "cache");
      const scan = async (cache: string | false) => {
        let rows: Tally["threadTools"];
        await scanMachine({
          harnesses: [claudeCode],
          place: { home, env: {} },
          now: new Date("2026-03-02T12:00:00Z"),
          days: 2,
          tool: "test",
          cacheDir: cache,
          onTallies: ([part]) => {
            rows = part?.tally.threadTools;
          },
        });
        return rows?.map(({ tool, calls, errors }) => [tool, calls, errors]);
      };
      await NodeFSP.mkdir(projects, { recursive: true });
      await NodeFSP.writeFile(
        path,
        [
          prompt("2026-03-02T10:00:00Z", "Run it", { sessionId: "session-one" }),
          line({
            type: "attachment",
            attachment: { type: "mcp_instructions_delta", addedNames: ["srv"] },
          }),
          reply(
            "a",
            "2026-03-02T10:00:02Z",
            [
              { ...use("mcp__srv__pending_canary"), id: "toolu_pending" },
              { ...use("mcp__srv__failed_canary"), id: "toolu_failed" },
            ],
            { sessionId: "session-one" },
          ),
          toolAnswer("2026-03-02T10:00:03Z", "toolu_failed", true),
          "",
        ].join("\n"),
      );
      expect(await scan(cacheDir)).toEqual([["mcp:srv", 2, 1]]);
      const cached = await NodeFSP.readdir(cacheDir);
      expect(cached.length).toBeGreaterThan(0);
      for (const file of cached) {
        const text = await NodeFSP.readFile(NodePath.join(cacheDir, file), "utf8");
        expect(findCanary(text, ["pending_canary", "failed_canary"])).toEqual([]);
      }
      await NodeFSP.appendFile(path, toolAnswer("2026-03-02T10:00:04Z", "toolu_pending") + ending);
      const expected = [
        ["mcp:srv", 1, 1],
        ["mcp:srv/pending_canary", 1, 0],
      ];
      expect(await scan(false)).toEqual(expected);
      expect(await scan(cacheDir)).toEqual(expected);
      expect(await scan(cacheDir)).toEqual(expected);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("resumes without replaying while an unlisted MCP tool is unanswered or fails, and replays only on non-error answer", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "claude-optimistic-resume-"));
    try {
      const path = NodePath.join(dir, "session-one.jsonl");
      await NodeFSP.writeFile(
        path,
        [
          prompt("2026-03-02T10:00:00Z", "Run it", { sessionId: "session-one" }),
          line({
            type: "attachment",
            attachment: { type: "mcp_instructions_delta", addedNames: ["srv"] },
          }),
          reply(
            "a",
            "2026-03-02T10:00:02Z",
            [
              { ...use("mcp__srv__never_answered"), id: "toolu_abandoned" },
              { ...use("mcp__srv__fails_later"), id: "toolu_fails" },
              { ...use("mcp__srv__succeeds_later"), id: "toolu_ok" },
            ],
            { sessionId: "session-one" },
          ),
          "",
        ].join("\n"),
      );
      const cold = (await readTranscript(path, claudeTranscripts, undefined, { place: jo }))!;
      expect(cold.resumed).toBe(false);
      const saved1 = JSON.parse(JSON.stringify(cold.position)) as ReadPosition;
      expect(findCanary(saved1, ["never_answered", "fails_later", "succeeds_later"])).toEqual([]);

      // Unrelated appends resume from the cached offset without replaying from byte 0.
      await NodeFSP.appendFile(
        path,
        [
          prompt("2026-03-02T10:01:00Z", "Continue", { sessionId: "session-one" }),
          reply("b", "2026-03-02T10:01:02Z", [use("Bash")], { sessionId: "session-one" }),
          "",
        ].join("\n"),
      );
      const afterAppend = (await readTranscript(path, claudeTranscripts, saved1, { place: jo }))!;
      expect(afterAppend.resumed).toBe(true);
      const saved2 = JSON.parse(JSON.stringify(afterAppend.position)) as ReadPosition;

      // An error result for an unlisted call retires it and counts the error without replaying.
      await NodeFSP.appendFile(
        path,
        toolAnswer("2026-03-02T10:01:05Z", "toolu_fails", true) + "\n",
      );
      const afterError = (await readTranscript(path, claudeTranscripts, saved2, { place: jo }))!;
      expect(afterError.resumed).toBe(true);
      expect(ofType(afterError.records, "usage-tool")).toEqual([
        {
          type: "usage-tool",
          day: "2026-03-02",
          thread: "main",
          tool: "mcp:srv",
          threadId: threadHash("session-one"),
          calls: 0,
          errors: 1,
        },
      ]);
      const saved3 = JSON.parse(JSON.stringify(afterError.position)) as ReadPosition;

      // A non-error result for an unlisted call triggers byte-0 replay and recovers its name.
      await NodeFSP.appendFile(path, toolAnswer("2026-03-02T10:01:06Z", "toolu_ok") + "\n");
      const afterOk = (await readTranscript(path, claudeTranscripts, saved3, { place: jo }))!;
      expect(afterOk.resumed).toBe(false);
      const whole = (await readTranscript(path, claudeTranscripts, undefined, { place: jo }))!;
      expect(afterOk.records).toEqual(whole.records);
      expect(ofType(afterOk.records, "usage-tool").filter((fact) => fact.named)).toEqual([
        {
          type: "usage-tool",
          day: "2026-03-02",
          thread: "main",
          tool: "mcp:srv",
          threadId: threadHash("session-one"),
          calls: 0,
          named: "mcp:srv/succeeds_later",
        },
      ]);
      // Candidate name of still-unanswered call still never leaks into cached state.
      expect(findCanary(afterOk.position, ["never_answered", "fails_later"])).toEqual([]);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("starts a fresh turn for a prompt that begins with markup", () => {
    const { facts } = parseLines(
      [
        prompt("2026-03-02T10:00:00Z", "First"),
        reply("a", "2026-03-02T10:00:02Z"),
        prompt("2026-03-02T11:00:00Z", "<div>Fix this</div>"),
        reply("b", "2026-03-02T11:00:03Z"),
      ],
      jo,
    );
    expect(summed(ofType(facts, "usage-turn"), () => "all")).toEqual({
      all: { turns: 2, spoke: 2, timed: 2, durationMs: 5_000 },
    });
    expect(
      ofType(facts, "usage-hour")
        .filter((fact) => fact.turns)
        .map((fact) => fact.hour),
    ).toEqual([10, 11]);
  });

  it("starts no turn for a meta line, a tool result or a command", () => {
    const turns = ofType(
      parseLines(
        [
          prompt("2026-03-02T10:00:00Z", "<system-reminder>x</system-reminder>"),
          prompt("2026-03-02T10:00:00Z", "Context", { isMeta: true }),
          prompt("2026-03-02T10:00:01Z", "<command-name>/clear</command-name>"),
          result("2026-03-02T10:00:02Z"),
        ],
        jo,
      ).facts,
      "usage-turn",
    );
    expect(turns).toEqual([]);
  });

  it("counts requests and prompts by the UTC hour they happened in", () => {
    const hours = ofType(parseLines(SESSION, jo).facts, "usage-hour");
    expect(
      summed(hours, (fact) => {
        const hour = fact as { day: string; hour: number };
        return `${hour.day} ${hour.hour}`;
      }),
    ).toEqual({
      "2026-03-02 10": { turns: 1, requests: 3, activeSeconds: 305 },
      "2026-03-02 23": { turns: 1 },
      "2026-03-03 0": { requests: 2, activeSeconds: 40 },
    });
  });

  it("counts calls by tool, an MCP tool under its server and any other name as other", () => {
    const tools = ofType(parseLines(SESSION, jo).facts, "usage-tool");
    expect(tools.every((fact) => fact.day === "2026-03-02" && fact.thread === "main")).toBe(true);
    expect(tools.map((fact) => fact.tool)).toEqual([
      "Bash",
      "mcp:linear",
      "Agent",
      "Task",
      "other",
    ]);
  });

  it("counts each skill invocation by project and thread, by the model or the user", () => {
    const facts = parseLines(
      [
        prompt(
          "2026-03-02T10:00:00Z",
          "<command-message>review</command-message>\n<command-name>/review</command-name>",
        ),
        prompt("2026-03-02T10:00:01Z", "secret skill body", { isMeta: true }),
        reply("a", "2026-03-02T10:00:05Z", [use("Skill", { skill: "/deploy" })]),
        reply("b", "2026-03-03T00:00:05Z", [use("Skill", { skill: "deploy" })], {
          isSidechain: true,
        }),
        reply("c", "2026-03-03T00:00:06Z", [use("Agent", { subagent_type: "explorer" })]),
      ],
      jo,
    ).facts;
    const at = { day: "2026-03-02", via: "cli", project: "~/work/app" };
    expect(ofType(facts, "usage-skill")).toEqual([
      { type: "usage-skill", ...at, thread: "main", item: "skill:review" },
      { type: "usage-skill", ...at, thread: "main", item: "skill:deploy" },
      { type: "usage-skill", ...at, thread: "subagent", item: "skill:deploy" },
    ]);
    expect(ofType(facts, "used").map((fact) => fact.item)).toEqual([
      "skill:review",
      "skill:deploy",
      "skill:deploy",
      "subagent:explorer",
    ]);
  });

  it("counts each run of rate-limit retries as the limit reached once, with no window", () => {
    expect(ofType(parseLines(SESSION, jo).facts, "usage-limit")).toEqual([
      { type: "usage-limit", day: "2026-03-03", windowMinutes: 0, reached: 1 },
      { type: "usage-limit", day: "2026-03-03", windowMinutes: 0, reached: 1 },
    ]);
  });

  it("counts a failed reply as the limit reached when no retry said so", () => {
    const limits = ofType(
      parseLines(
        [
          reply(
            "a",
            "2026-03-02T10:00:00Z",
            [],
            {
              isApiErrorMessage: true,
              error: "rate_limit",
              apiErrorStatus: 429,
            },
            "<synthetic>",
          ),
          reply(
            "b",
            "2026-03-02T10:00:01Z",
            [],
            {
              isApiErrorMessage: true,
              error: "rate_limit",
              apiErrorStatus: 429,
            },
            "<synthetic>",
          ),
          reply("c", "2026-03-02T11:00:00Z"),
          reply(
            "d",
            "2026-03-02T12:00:00Z",
            [],
            {
              isApiErrorMessage: true,
              error: "rate_limit",
              apiErrorStatus: 429,
            },
            "<synthetic>",
          ),
        ],
        jo,
      ).facts,
      "usage-limit",
    );
    expect(limits.map((fact) => fact.reached)).toEqual([1, 1]);
  });

  it("keeps prompts, tool input and output, and errors out of every Fact and the State", () => {
    const { facts, state } = parseLines(SESSION, jo);
    const forbidden = ["secret", "toolu", "/home/jo"];
    expect(findCanary(facts, forbidden)).toEqual([]);
    expect(findCanary(state, forbidden)).toEqual([]);
  });

  it("buckets identifier-shaped names from unverified tools and MCP servers", () => {
    const longServer = "s".repeat(62);
    const { facts, state } = parseLines(
      [
        prompt("2026-03-02T10:00:00Z", "Run it"),
        line({
          type: "attachment",
          attachment: { type: "mcp_instructions_delta", addedNames: [longServer] },
        }),
        reply("a", "2026-03-02T10:00:01Z", [
          use("private.customer-reference"),
          use("mcp__private__read"),
          use(`mcp__${longServer}__read`),
        ]),
      ],
      jo,
    );
    expect(
      ofType(facts, "usage-tool").map(({ tool, unattributedMcp }) => [tool, unattributedMcp]),
    ).toEqual([
      ["other", undefined],
      ["other", 1],
      ["other", undefined],
    ]);
    expect(ofType(facts, "used").map(({ item }) => item)).toEqual([`mcp:${longServer}`]);
    expect(findCanary({ facts, state }, ["private"])).toEqual([]);
  });

  describe("read through readTranscript", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-claude-turns-"));
    });
    afterEach(async () => {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    });

    it("matches the first call in a wide batch after resume and retires successes", async () => {
      const path = NodePath.join(dir, "wide.jsonl");
      const ids = Array.from({ length: 17 }, (_, index) => `toolu_batch_${index}`);
      const request = reply(
        "wide",
        "2026-03-02T10:00:02Z",
        ids.map((id) => ({ ...use("Bash"), id })),
        { sessionId: "session-one" },
      );
      await NodeFSP.writeFile(path, `${request}\n`);
      const first = (await readTranscript(path, claudeTranscripts))!;
      const saved = JSON.parse(JSON.stringify(first.position)) as ReadPosition;
      const replies = ids.map((id, index) =>
        toolAnswer("2026-03-02T10:00:03Z", id, index === 0 ? true : undefined),
      );
      await NodeFSP.appendFile(path, `${replies.join("\n")}\n`);
      const second = (await readTranscript(path, claudeTranscripts, saved))!;
      expect(second.resumed).toBe(true);
      expect(ofType(first.records, "usage-tool")).toHaveLength(17);
      expect(ofType(second.records, "usage-tool")).toMatchObject([
        { tool: "Bash", calls: 0, errors: 1, day: "2026-03-02" },
      ]);
      expect(second.position.state).not.toHaveProperty("calls");
    });

    it("gives the same Facts and State resumed after any line as read whole", async () => {
      const path = NodePath.join(dir, "session.jsonl");
      await NodeFSP.writeFile(path, SESSION.map((value) => `${value}\n`).join(""));
      const whole = await readTranscript(path, claudeTranscripts, undefined, { place: jo });
      expect(whole!.records).toEqual(parseLines(SESSION, jo).facts);
      for (let cut = 1; cut < SESSION.length; cut += 1) {
        await NodeFSP.writeFile(
          path,
          SESSION.slice(0, cut)
            .map((value) => `${value}\n`)
            .join(""),
        );
        const first = await readTranscript(path, claudeTranscripts, undefined, { place: jo });
        const saved = JSON.parse(JSON.stringify(first!.position)) as ReadPosition;
        await NodeFSP.appendFile(
          path,
          SESSION.slice(cut)
            .map((value) => `${value}\n`)
            .join(""),
        );
        const second = await readTranscript(path, claudeTranscripts, saved, { place: jo });
        expect(second!.resumed, `cut at ${cut}`).toBe(true);
        expect([...first!.records, ...second!.records], `cut at ${cut}`).toEqual(whole!.records);
        expect(second!.position, `cut at ${cut}`).toEqual(whole!.position);
      }
    });
  });
});

describe("Claude Code settings", () => {
  const settingsFiles = (settings?: Record<string, unknown>, dir = "~/.claude") =>
    memoryFiles(
      settings === undefined ? {} : { [`${dir}/settings.json`]: JSON.stringify(settings) },
    );
  const read = (
    settings?: Record<string, unknown>,
    env: Record<string, string | undefined> = {},
    place: Partial<Place> = {},
  ) => machine.settings!(settingsFiles(settings), { home: "/home/jo", env, ...place });

  it("reads only the default retention when there is no settings.json and no variable", async () => {
    expect(await read(undefined, { HOME: "/home/jo", PATH: "/usr/bin" })).toEqual({
      retentionDays: 30,
      settingsPath: "~/.claude/settings.json",
    });
    expect(await read({})).toEqual({ retentionDays: 30, settingsPath: "~/.claude/settings.json" });
  });

  // Claude Code's documented precedence for the prompt cache's lifetime, highest first.
  it.each([
    [{}, {}, {}, undefined, undefined],
    [{ promptCacheTtl: "1h" }, {}, {}, "1h", "settings.promptCacheTtl"],
    [
      { promptCacheTtl: "5m" },
      {},
      { ENABLE_PROMPT_CACHING_1H: "1" },
      "5m",
      "settings.promptCacheTtl",
    ],
    [{}, {}, { ENABLE_PROMPT_CACHING_1H: "1" }, "1h", "env.ENABLE_PROMPT_CACHING_1H"],
    [{}, {}, { ENABLE_PROMPT_CACHING_1H: "0" }, undefined, undefined],
    [
      { promptCacheTtl: "1h" },
      {},
      { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" },
      "5m",
      "env.CLAUDE_CODE_PROMPT_CACHE_TTL",
    ],
    [
      { promptCacheTtl: "5m" },
      {},
      { CLAUDE_CODE_PROMPT_CACHE_TTL: "forever" },
      "5m",
      "settings.promptCacheTtl",
    ],
    [
      { promptCacheTtl: "1h" },
      {},
      { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h", FORCE_PROMPT_CACHING_5M: "1" },
      "5m",
      "env.FORCE_PROMPT_CACHING_5M",
    ],
    [
      { promptCacheTtl: "1h" },
      { FORCE_PROMPT_CACHING_5M: "true" },
      {},
      "5m",
      "settings.env.FORCE_PROMPT_CACHING_5M",
    ],
    // The settings' env block goes over the environment Claude Code starts in.
    [
      {},
      { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" },
      { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" },
      "1h",
      "settings.env.CLAUDE_CODE_PROMPT_CACHE_TTL",
    ],
    [{ promptCacheTtl: "2h" }, {}, {}, undefined, undefined],
  ])(
    "settings %j, env block %j, environment %j: %s from %s",
    async (settings, block, env, ttl, from) => {
      const result = await read(
        { ...settings, ...(Object.keys(block).length > 0 ? { env: block } : {}) },
        env,
      );
      expect(result?.cacheTtl).toBe(ttl);
      expect(result?.cacheTtlFrom).toBe(from);
    },
  );

  it("reads the subagents' lifetime with its own knobs", async () => {
    expect((await read({ subagentPromptCacheTtl: "1h" }))?.subagentCacheTtl).toBe("1h");
    expect(
      (
        await read(
          { subagentPromptCacheTtl: "1h" },
          { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "5m" },
        )
      )?.subagentCacheTtl,
    ).toBe("5m");
    expect(
      (await read({ subagentPromptCacheTtl: "1h" }, { FORCE_PROMPT_CACHING_5M: "1" }))
        ?.subagentCacheTtl,
    ).toBe("5m");
    const main = await read({ promptCacheTtl: "1h" });
    expect(main?.subagentCacheTtl).toBeUndefined();
  });

  it("tells when caching is off, for every model or one, and which variable turned it off", async () => {
    expect(await read({}, { DISABLE_PROMPT_CACHING: "1" })).toMatchObject({
      caching: "off",
      cachingFrom: "env.DISABLE_PROMPT_CACHING",
    });
    expect(await read({ env: { DISABLE_PROMPT_CACHING_OPUS: "yes" } })).toMatchObject({
      caching: "off",
      cachingFrom: "settings.env.DISABLE_PROMPT_CACHING_OPUS",
    });
    expect((await read({}, { DISABLE_PROMPT_CACHING_FABLE: "true" }))?.caching).toBe("off");
    const unset = await read({}, { DISABLE_PROMPT_CACHING: "0" });
    expect(unset?.caching).toBeUndefined();
    expect(unset?.cachingFrom).toBeUndefined();
    expect((await read({}, { DISABLE_PROMPT_CACHINGX: "1" }))?.caching).toBeUndefined();
  });

  it("reads retention and compaction", async () => {
    expect(CLAUDE_CODE_RETENTION_DAYS).toBe(30);
    expect(await read({ cleanupPeriodDays: 365 })).toEqual({
      retentionDays: 365,
      settingsPath: "~/.claude/settings.json",
    });
    expect((await read({ cleanupPeriodDays: "x" }))?.retentionDays).toBe(30);
    expect((await read({ autoCompactEnabled: false }))?.autoCompact).toBe(false);
    expect((await read({ autoCompactEnabled: true }))?.autoCompact).toBe(true);
    expect(
      (await read({ autoCompactEnabled: true }, { DISABLE_AUTO_COMPACT: "1" }))?.autoCompact,
    ).toBe(false);
    expect((await read({ env: { DISABLE_COMPACT: "1" } }))?.autoCompact).toBe(false);
    expect((await read({}))?.autoCompact).toBeUndefined();
    expect((await read({ autoCompactWindow: 220000 }))?.autoCompactWindow).toBe(220000);
    expect(
      (await read({ autoCompactWindow: 220000 }, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "150000" }))
        ?.autoCompactWindow,
    ).toBe(150000);
    expect((await read({ autoCompactWindow: -1 }))?.autoCompactWindow).toBeUndefined();
  });

  it("names the skills skillOverrides sets, and none when one value is unknown", async () => {
    const overrides = { zeta: "off", alpha: "user-invocable-only", "kit:helper": "name-only" };
    expect((await read({ skillOverrides: overrides }))?.skillOverrides).toEqual([
      "alpha",
      "kit:helper",
      "zeta",
    ]);
    expect(await read({ skillOverrides: { ...overrides, beta: "hidden" } })).not.toHaveProperty(
      "skillOverrides",
    );
  });

  it("follows CLAUDE_CONFIG_DIR to its settings.json", async () => {
    const files = settingsFiles({ promptCacheTtl: "1h" }, "/srv/claude");
    const place = { home: "/home/jo", env: { CLAUDE_CONFIG_DIR: "/srv/claude" } };
    expect(await machine.settings!(files, place)).toEqual({
      cacheTtl: "1h",
      cacheTtlFrom: "settings.promptCacheTtl",
      retentionDays: 30,
    });
    expect(
      await machine.settings!(settingsFiles({ promptCacheTtl: "5m" }, "~/custom"), {
        home: "/home/jo",
        env: { CLAUDE_CONFIG_DIR: "/home/jo/custom" },
      }),
    ).toMatchObject({ settingsPath: "~/custom/settings.json", cacheTtl: "5m" });
  });

  it("copies no value of a setting or variable it does not read", async () => {
    const result = await read(
      {
        promptCacheTtl: "1h",
        apiKeyHelper: "/home/jo/bin/sekrit",
        env: { ANTHROPIC_AUTH_TOKEN: "sekrit", ANTHROPIC_BASE_URL: "https://jo.example" },
      },
      { ANTHROPIC_API_KEY: "sekrit", HOME: "/home/jo" },
    );
    expect(result).toEqual({
      settingsPath: "~/.claude/settings.json",
      cacheTtl: "1h",
      cacheTtlFrom: "settings.promptCacheTtl",
      retentionDays: 30,
    });
    expect(findCanary(result, ["sekrit", "/home/jo", "jo.example"])).toEqual([]);
  });
});

describe("Claude Code project hints", () => {
  const hints = (
    config: unknown,
    place: Place = { home: "/home/jo", env: {} },
    key = "~/.claude.json",
  ) => machine.projects!(memoryFiles({ [key]: JSON.stringify(config) }), place);

  it("maps each folder githubRepoPaths remembers to its repository", async () => {
    expect(
      await hints({
        githubRepoPaths: {
          "acme/app": ["/home/jo/work/app", "/home/jo/.t3/worktrees/app/feat-x/"],
          "acme/site": ["/srv/site"],
        },
      }),
    ).toEqual([
      { prefix: "~/work/app", project: "acme/app" },
      { prefix: "~/.t3/worktrees/app/feat-x", project: "acme/app" },
      { prefix: "/srv/site", project: "acme/site" },
    ]);
  });

  it("drops what is not an owner/repo or an absolute folder", async () => {
    expect(
      await hints({
        githubRepoPaths: {
          "not a repo": ["/home/jo/x"],
          "a/b/c": ["/home/jo/y"],
          "acme/app": ["relative", 3, "/home/jo/app"],
          "acme/none": "/home/jo/none",
        },
      }),
    ).toEqual([{ prefix: "~/app", project: "acme/app" }]);
    expect(await hints({})).toEqual([]);
    expect(await hints("not an object")).toEqual([]);
  });

  it("reads .claude.json inside CLAUDE_CONFIG_DIR when it is set", async () => {
    const place = { home: "/home/jo", env: { CLAUDE_CONFIG_DIR: "/srv/claude" } };
    const config = { githubRepoPaths: { "acme/app": ["/home/jo/app"] } };
    expect(await hints(config, place, "/srv/claude/.claude.json")).toEqual([
      { prefix: "~/app", project: "acme/app" },
    ]);
    expect(await hints(config, place)).toEqual([]);
  });

  it("reads a file kit already reads", () => {
    const sources = machine.sources({ home: "/home/jo", env: {} });
    expect(sources).toContain("/home/jo/.claude.json");
    expect(sources).toContain("/home/jo/.claude/settings.json");
  });
});
