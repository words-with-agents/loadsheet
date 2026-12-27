import { Buffer } from "node:buffer";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { pathToFileURL } from "node:url";
import { findCanary } from "@loadsheet/fixtures";
import { memoryFiles, threadHash, type Fact, type Place } from "@loadsheet/kit";
import { machineItems, readTranscript, scanMachine, type ReadPosition } from "@loadsheet/kit/node";
import { parseScan, type Item } from "@loadsheet/schema";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  copilot,
  copilotChat,
  copilotChatListedChars,
  copilotChatTranscripts,
  NO_USAGE,
} from "../src/index.ts";

// `fixtures/copilot-chat/session.jsonl` is invented, in the shape VS Code's
// `chatSessionOperationLog.ts` writes: the session, then each change to it. Every text in it says
// `secret`.
const FIXTURE = NodePath.join(import.meta.dirname, "fixtures", "copilot-chat", "session.jsonl");
const place: Place = { home: "/home/u", env: {} };
const SESSION_ID = "5e551011-0000-4000-8000-00000000c0de";
const FORBIDDEN = ["secret", "Secret", "/home/u", "request_", "call_", SESSION_ID];

const ofType = <T extends Fact["type"]>(facts: readonly Fact[], type: T) =>
  facts.filter((fact): fact is Extract<Fact, { type: T }> => fact.type === type);

/**
 * Runs the full parser with the marker gate and place.
 */
const parseAll = (lines: readonly string[], on = place) => {
  const state = copilotChatTranscripts.initial();
  const facts: Fact[] = [];
  for (const line of lines) {
    if (!line || !copilotChatTranscripts.markers.some((marker) => line.includes(marker))) continue;
    facts.push(...copilotChatTranscripts.parse(line, state, on));
  }
  facts.push(...(copilotChatTranscripts.provisional?.(state) ?? []));
  return { facts, state };
};

const fixtureLines = async () =>
  (await NodeFSP.readFile(FIXTURE, "utf8")).split("\n").filter(Boolean);
const entry = (value: unknown) => JSON.stringify(value);
const T0 = Date.parse("2026-11-29T11:00:00.000Z");
const opening = (fields: Record<string, unknown> = {}) =>
  entry({
    kind: 0,
    v: { version: 3, creationDate: T0, sessionId: "secret-session", requests: [], ...fields },
  });
const request = (id: string, at: number, fields: Record<string, unknown> = {}) => ({
  requestId: id,
  timestamp: at,
  modelId: "copilot/claude-sonnet-5",
  modelState: { value: 0 },
  response: [],
  message: { text: "secret", parts: [] },
  ...fields,
});

/** The usage-tokens Facts' sums, per model. */
const tokensByModel = (facts: readonly Fact[]) => {
  const out: Record<
    string,
    { requests: number; input: number; cacheRead: number; output: number }
  > = {};
  for (const fact of ofType(facts, "usage-tokens")) {
    const sum = (out[fact.model] ??= { requests: 0, input: 0, cacheRead: 0, output: 0 });
    sum.requests += fact.requests ?? 1;
    sum.input += fact.input;
    sum.cacheRead += fact.cacheRead;
    sum.output += fact.output;
  }
  return out;
};

const turnsOf = (facts: readonly Fact[]) =>
  ofType(facts, "usage-turn").map(
    ({ type: _type, day: _day, via: _via, project: _project, thread: _thread, ...rest }) => rest,
  );

describe("VS Code chat sessions", () => {
  it("decodes retained Unicode fields in large operations without reading response bodies", () => {
    const initial = parseAll([opening({ requests: [request("one", T0)] })]).state;
    const check = (line: string, fast: boolean) => {
      const bytes = Buffer.from(line);
      const state = structuredClone(initial);
      const expected = structuredClone(initial);
      const facts = copilotChatTranscripts.quick!(
        {
          bytes,
          length: bytes.length,
          slice: (start, end) => bytes.toString("latin1", start, end),
          includes: (ascii) => bytes.includes(ascii),
        },
        state,
      );
      expect(facts !== undefined).toBe(fast);
      if (!fast) expect(state).toEqual(initial);
      expect(facts ?? copilotChatTranscripts.parse(line, state)).toEqual(
        copilotChatTranscripts.parse(line, expected),
      );
      expect(state).toEqual(expected);
    };
    const text = "日本語".repeat(500);
    const tool = { kind: "toolInvocationSerialized", toolCallId: "first", toolId: "read", text };
    const response = (extra: object) =>
      entry({
        kind: 2,
        k: ["requests", 0, "response"],
        v: [tool, { ...tool, toolCallId: "second", ...extra }],
      });
    const result = (model: string, timestamp: unknown = T0) =>
      entry({
        kind: 1,
        k: ["requests", 0, "result"],
        v: { metadata: { resolvedModel: model, toolCallRounds: [{ timestamp, text }] } },
      });
    check(
      response({ source: { type: "mcp", label: "server" }, subAgentInvocationId: "agent" }),
      true,
    );
    check(result("copilot/model"), true);
    for (const extra of [
      { toolCallId: "café" },
      { toolId: "工具" },
      { subAgentInvocationId: "á" },
      { source: { type: "mcp", label: "café" } },
      { startedAt: "é" },
    ])
      check(response(extra), true);
    check(result("módèle"), true);
    check(result("model", "é"), true);
    check(response({}).slice(0, -1), false);
    check(response({}).replace('"kind":2', '"kind":1'), true);
    check(response({}).replace('"kind":2', '"kind":3'), false);
    const small = entry({
      kind: 1,
      k: ["requests", 0, "result"],
      v: { metadata: { resolvedModel: "model" } },
    });
    check(small.padEnd(4095), false);
    check(small.padEnd(4096), true);
    check(entry({ kind: 2, k: ["requests", 0, "response"], v: [] }), false);
  });

  it("projects kind:0 snapshots, kind:1/2 requests and kind:1 responses with exact parse parity", () => {
    const big = "Markdown body with code and unicode 日本語.\n".repeat(120);
    const req = (id: string, at: number, extra: Record<string, unknown> = {}) => ({
      ...request(id, at),
      message: { text: big, parts: [{ text: big }] },
      variableData: { variables: [{ value: big }] },
      modelState: { value: 1, completedAt: at + 3000 },
      result: {
        metadata: {
          resolvedModel: "copilot/gpt-5-mini-2026",
          toolCallRounds: [{ timestamp: at + 1000, response: big }],
        },
      },
      modelTotals: [
        { model: "copilot/gpt-5-mini", inputTokens: 2000, cachedTokens: 500, outputTokens: 80 },
      ],
      response: [
        { value: big },
        {
          kind: "toolInvocationSerialized",
          toolCallId: `${id}-c1`,
          toolId: "copilot_readFile",
          startedAt: at + 1500,
          resultDetails: { output: [{ value: big }] },
        },
        {
          kind: "toolInvocationSerialized",
          toolCallId: `${id}-c2`,
          toolId: "docs",
          source: { type: "mcp", label: "docs.srv" },
          subAgentInvocationId: `${id}-sub`,
        },
        { kind: "textEditGroup", edits: [[{ text: big }]] },
      ],
      ...extra,
    });

    const runQuick = (
      line: string,
      base: ReturnType<typeof copilotChatTranscripts.initial>,
      fast: boolean,
      on: Place = place,
    ) => {
      const bytes = Buffer.from(line);
      const state = structuredClone(base);
      const expected = structuredClone(base);
      const facts = copilotChatTranscripts.quick!(
        {
          bytes,
          length: bytes.length,
          slice: (start, end) => bytes.toString("latin1", start, end),
          includes: (ascii) => bytes.includes(ascii),
        },
        state,
        undefined,
        on,
      );
      expect(facts !== undefined).toBe(fast);
      if (!fast) expect(state).toStrictEqual(base);
      const actualFacts = facts ?? copilotChatTranscripts.parse(line, state, on);
      const expectedFacts = copilotChatTranscripts.parse(line, expected, on);
      expect(actualFacts).toStrictEqual(expectedFacts);
      expect(state).toStrictEqual(expected);
      return state;
    };

    const empty = copilotChatTranscripts.initial();
    // 1. Rewritten multi-KB kind:0 snapshot with Windows workingDirectory resolved via place
    const snap = opening({
      workingDirectory: "file:///c%3A/Users/Synthetic/my%20app",
      requests: [req("r0", T0)],
    });
    const afterSnap = runQuick(snap, empty, true, { home: "C:\\Users\\Synthetic", env: {} });
    expect(afterSnap.project).toBe("~/my app");

    // 2. kind:1 ["requests"] full replacement
    const reqs1 = entry({ kind: 1, k: ["requests"], v: [req("r0", T0), req("r1", T0 + 10_000)] });
    const afterReqs1 = runQuick(reqs1, afterSnap, true);

    // 3. kind:2 ["requests"] splice append (with `i` before and after `v`)
    const reqs2 = entry({ kind: 2, k: ["requests"], i: 2, v: [req("r2", T0 + 20_000)] });
    const afterReqs2 = runQuick(reqs2, afterReqs1, true);
    const reqs2AfterV = entry({ kind: 2, k: ["requests"], v: [req("r3", T0 + 30_000)], i: 3 });
    const afterReqs2b = runQuick(reqs2AfterV, afterReqs2, true);

    // 4. kind:1 ["requests", N] single-request replacement
    const reqOne = entry({
      kind: 1,
      k: ["requests", 3],
      v: req("r3", T0 + 30_000, {
        response: [
          ...req("r3", T0 + 30_000).response,
          { kind: "toolInvocationSerialized", toolCallId: "r3-c3", toolId: "edit", text: big },
        ],
      }),
    });
    const afterReqOne = runQuick(reqOne, afterReqs2b, true);

    // 5. kind:1 ["requests", N, "response"] rewrite
    const resp1 = entry({
      kind: 1,
      k: ["requests", 3, "response"],
      v: [{ value: big }, { kind: "toolInvocationSerialized", toolCallId: "r3-c4", toolId: "run" }],
    });
    runQuick(resp1, afterReqOne, true);

    // 6. Bailouts & edge cases: escaped key, out-of-order top-level keys, duplicate kind,
    // malformed JSON, invalid kind:0 version
    runQuick(snap.replace('"requests"', '"\\u0072equests"'), empty, false);
    runQuick(
      JSON.stringify({
        v: { version: 3, creationDate: T0, sessionId: "s", requests: [req("r0", T0)] },
        kind: 0,
      }),
      empty,
      false,
    );
    runQuick(`${snap.slice(0, -1)},"kind":1}`, empty, false);
    runQuick(`${reqs1.slice(0, -1)},}`, afterSnap, false);
    runQuick(opening({ version: 4, requests: [req("r0", T0)] }), empty, true);
  });

  it("matches full parse on disk via readTranscript with place forwarded to quick()", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-copilot-quick-"));
    try {
      const big = "Long markdown text.\n".repeat(250);
      const line0 = opening({
        workingDirectory: "file:///home/u/work/my%20app",
        requests: [
          request("r0", T0, {
            message: { text: big },
            response: [
              { value: big },
              { kind: "toolInvocationSerialized", toolCallId: "c0", toolId: "read" },
            ],
          }),
        ],
      });
      const line1 = entry({
        kind: 1,
        k: ["requests", 0, "response"],
        v: [
          { value: big },
          { kind: "toolInvocationSerialized", toolCallId: "c0", toolId: "read" },
          { kind: "toolInvocationSerialized", toolCallId: "c1", toolId: "write" },
        ],
      });
      const file = NodePath.join(dir, "session.jsonl");
      await NodeFSP.writeFile(file, `${line0}\n${line1}\n`);
      const fast = await readTranscript(file, copilotChatTranscripts, undefined, { place });
      const full = await readTranscript(
        file,
        { ...copilotChatTranscripts, quick: undefined },
        undefined,
        { place },
      );
      expect(fast).toStrictEqual(full);
      expect(fast?.position.state).toMatchObject({ project: "~/work/my app" });
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("counts the session once, each request as a turn, and its output per model", async () => {
    const { facts } = parseAll(await fixtureLines());
    expect(ofType(facts, "session")).toEqual([
      { type: "session", day: "2026-11-29", via: "vscode" },
    ]);
    expect(ofType(facts, "usage-session")).toEqual([
      {
        type: "usage-session",
        day: "2026-11-29",
        via: "vscode",
        project: "unknown",
        thread: "main",
      },
      {
        type: "usage-session",
        day: "2026-11-29",
        via: "vscode",
        project: "unknown",
        thread: "subagent",
      },
    ]);
    // The first request's two model calls go under the model its result resolved; the second's
    // call, before any result, under the model it asked for. The prompt tokens are the last
    // call's only, so no input counts. Removing the first request writes the second again, which
    // adds nothing.
    expect(tokensByModel(facts)).toEqual({
      "gpt-5-mini-2026-08-07": { requests: 2, input: 0, cacheRead: 0, output: 120 },
      "gpt-5-mini": { requests: 2, input: 0, cacheRead: 0, output: 40 },
    });
    expect(
      ofType(facts, "usage-tokens").every((fact) => fact.threadId === threadHash(SESSION_ID)),
    ).toBe(true);
    // The second request starts 59 s after the first, the third (VS Code's) 60 s after that.
    expect(
      ofType(facts, "usage-tokens")
        .filter((fact) => (fact.requests ?? 1) > 0)
        .map((fact) => fact.activeSeconds ?? 0),
    ).toEqual([0, 59, 60]);
    // A model call counts in the hour its round started.
    expect(ofType(facts, "usage-hour")).toEqual([
      { type: "usage-hour", day: "2026-11-29", hour: 11, thread: "main", turns: 1 },
      { type: "usage-hour", day: "2026-11-29", hour: 11, thread: "main", requests: 1 },
      { type: "usage-hour", day: "2026-11-29", hour: 12, thread: "main", requests: 1 },
      { type: "usage-hour", day: "2026-11-29", hour: 11, thread: "main", turns: 1 },
      { type: "usage-hour", day: "2026-11-29", hour: 11, thread: "main", requests: 1 },
      { type: "usage-hour", day: "2026-11-29", hour: 11, thread: "main", requests: 1 },
    ]);
  });

  it("counts tool calls once, an MCP server's by its name, and the subagent's apart", async () => {
    const { facts } = parseAll(await fixtureLines());
    expect(ofType(facts, "usage-tool").map(({ tool, thread }) => [tool, thread])).toEqual([
      ["copilot_readFile", "main"],
      ["mcp:docs_server", "main"],
      ["runSubagent", "main"],
      ["copilot_findFiles", "subagent"],
      ["copilot_runInTerminal", "main"],
    ]);
    // The request VS Code started is no turn, and its tool call adds to none.
    expect(turnsOf(facts)).toEqual([
      { turns: 1 },
      { toolCalls: 1 },
      { toolCalls: 1 },
      { timed: 1, durationMs: 5000 },
      { turns: 1 },
      { toolCalls: 1 },
      { withSubagents: 1 },
      { interrupted: 1, timed: 1, durationMs: 5000 },
    ]);
  });

  it("takes whole-turn totals over the summed output, without counting output twice", () => {
    const { facts } = parseAll([
      opening(),
      entry({ kind: 2, k: ["requests"], v: [request("r1", T0 + 1000)] }),
      entry({ kind: 1, k: ["requests", 0, "completionTokens"], v: 50 }),
      entry({
        kind: 1,
        k: ["requests", 0, "modelTotals"],
        v: [
          {
            model: "copilot/claude-sonnet-5",
            inputTokens: 9000,
            cachedTokens: 4000,
            outputTokens: 80,
          },
          { model: "gpt-5-mini", inputTokens: 300, cachedTokens: 0, outputTokens: 20 },
        ],
      }),
      // Later totals add only what grew; the output count after them is ignored.
      entry({
        kind: 1,
        k: ["requests", 0, "modelTotals"],
        v: [
          {
            model: "copilot/claude-sonnet-5",
            inputTokens: 12000,
            cachedTokens: 6000,
            outputTokens: 90,
          },
          { model: "gpt-5-mini", inputTokens: 300, cachedTokens: 0, outputTokens: 20 },
        ],
      }),
      entry({ kind: 1, k: ["requests", 0, "completionTokens"], v: 110 }),
    ]);
    // `tokensOf` takes the cached tokens out of the input.
    expect(tokensByModel(facts)).toEqual({
      "claude-sonnet-5": { requests: 1, input: 6000, cacheRead: 6000, output: 90 },
      "gpt-5-mini": { requests: 0, input: 300, cacheRead: 0, output: 20 },
    });
  });

  it("uses a snapshot's model split instead of assigning its aggregate to one model", () => {
    const { facts } = parseAll([
      opening({
        requests: [
          request("r1", T0, {
            completionTokens: 100,
            modelTotals: [
              { model: "claude-sonnet-5", outputTokens: 80 },
              { model: "gpt-5-mini", outputTokens: 20 },
            ],
          }),
        ],
      }),
    ]);
    expect(tokensByModel(facts)).toEqual({
      "claude-sonnet-5": { requests: 1, input: 0, cacheRead: 0, output: 80 },
      "gpt-5-mini": { requests: 0, input: 0, cacheRead: 0, output: 20 },
    });
  });

  it("counts no session for a chat VS Code opened that never got a request", () => {
    expect(parseAll([opening()]).facts).toEqual([]);
    const later = Date.parse("2026-12-03T09:00:00.000Z");
    const { facts } = parseAll([
      opening(),
      entry({ kind: 2, k: ["requests"], v: [request("r1", later)] }),
    ]);
    expect(ofType(facts, "session")).toEqual([
      { type: "session", day: "2026-12-03", via: "vscode" },
    ]);
    expect(ofType(facts, "usage-session").map((fact) => fact.day)).toEqual(["2026-12-03"]);
  });

  it("redacts the home in a Windows working-directory URI", () => {
    const { facts, state } = parseAll(
      [
        opening({
          workingDirectory: "file:///c%3A/Users/Synthetic/my%20app",
          requests: [request("r1", T0 + 1000)],
        }),
        entry({ kind: 1, k: ["workingDirectory"], v: "file:///C:/Users/Synthetic/other" }),
      ],
      { home: "C:\\Users\\Synthetic", env: {} },
    );
    expect(ofType(facts, "usage-session")[0]?.project).toBe("~/my app");
    expect(state.project).toBe("~/other");
    expect(findCanary({ facts, state }, ["Synthetic"])).toEqual([]);
  });

  it("follows a working directory, and reads nothing from another log", () => {
    const moved = parseAll([
      opening({ workingDirectory: "file:///home/u/work/my%20app" }),
      entry({ kind: 2, k: ["requests"], v: [request("r1", T0 + 1000)] }),
      entry({ kind: 1, k: ["workingDirectory"], v: "file:///srv/site" }),
      entry({ kind: 2, k: ["requests"], v: [request("r2", T0 + 2000)] }),
    ]);
    expect(ofType(moved.facts, "usage-turn").map((fact) => fact.project)).toEqual([
      "~/work/my app",
      "/srv/site",
    ]);
    // Another extension's JSONL in the same folders, or a session of an unknown version.
    for (const first of [
      entry({ kind: 0, level: "info", message: "secret" }),
      opening({ version: 4 }),
      entry({ kind: 1, k: ["requests"], v: [request("r1", T0)] }),
    ]) {
      const { facts, state } = parseAll([
        first,
        opening(),
        entry({ kind: 2, k: ["requests"], v: [request("r1", T0 + 1000)] }),
      ]);
      expect(facts).toEqual([]);
      expect(state.valid).toBe(false);
    }
  });

  it("keeps ids, paths and every text out of the Facts and the State", async () => {
    const { facts, state } = parseAll(await fixtureLines());
    expect(findCanary({ facts, state }, FORBIDDEN)).toEqual([]);
  });

  describe("on disk", () => {
    let home: string;
    beforeEach(async () => {
      home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-copilot-chat-"));
    });
    afterEach(async () => {
      await NodeFSP.rm(home, { recursive: true, force: true });
    });

    it("does not mistake Chat's shared Copilot skills for the standalone CLI", async () => {
      const profile = NodePath.join(home, "profile", "user-data", "User");
      const skill = NodePath.join(home, ".copilot", "skills", "review");
      await NodeFSP.mkdir(profile, { recursive: true });
      await NodeFSP.mkdir(skill, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(skill, "SKILL.md"),
        skillMd({ name: "review", description: "Review changes." }, "Review.\n"),
      );
      const options = {
        harnesses: [copilot, copilotChat],
        place: { home, env: { VSCODE_PORTABLE: NodePath.join(home, "profile") } },
        cacheDir: false as const,
        days: 1,
        tool: "loadsheet@test",
      };
      const skillHarnesses = async () =>
        (await scanMachine(options)).items.find((item) => item.id === "skill:review")?.harnesses;
      const inventoryHarnesses = async () =>
        (await machineItems(options.harnesses, options.place))
          .filter((item) => item.id === "skill:review")
          .flatMap((item) => item.harnesses);
      expect(await skillHarnesses()).toEqual(["copilot-chat"]);
      expect(await inventoryHarnesses()).toEqual(["copilot-chat"]);
      await NodeFSP.writeFile(NodePath.join(home, ".copilot", "config.json"), "{}");
      expect(await skillHarnesses()).toEqual(["copilot", "copilot-chat"]);
      expect(await inventoryHarnesses()).toEqual(["copilot", "copilot-chat"]);
    });

    it("replaces a cached inferred request's model and hour when result arrives", async () => {
      const chats = NodePath.join(
        home,
        ".config",
        "Code",
        "User",
        "globalStorage",
        "emptyWindowChatSessions",
      );
      await NodeFSP.mkdir(chats, { recursive: true });
      const path = NodePath.join(chats, "session.jsonl");
      const before = request("r1", T0, { modelId: "copilot/gpt-5-mini" });
      const result = {
        metadata: {
          resolvedModel: "gpt-5-mini-2026-08-07",
          toolCallRounds: [{ timestamp: T0 + 3_600_000 }],
        },
      };
      await NodeFSP.writeFile(
        path,
        `${opening({ requests: [before] })}\n${entry({ kind: 1, k: ["requests", 0, "completionTokens"], v: 100 })}\n`,
      );
      const options = {
        harnesses: [copilotChat],
        place: { home, env: { VSCODE_APPDATA: NodePath.join(home, ".config") } },
        cacheDir: NodePath.join(home, "cache"),
        days: 1,
        tool: "loadsheet@test",
        now: new Date("2026-11-29T23:00:00.000Z"),
      };
      const first = await scanMachine(options);
      expect(first.usage?.tokens).toMatchObject([
        { model: "gpt-5-mini", output: 100, requests: 1 },
      ]);
      await NodeFSP.appendFile(
        path,
        `${entry({ kind: 1, k: ["requests", 0, "result"], v: result })}\n`,
      );
      const resumed = await scanMachine(options);
      await NodeFSP.writeFile(
        path,
        `${opening({ requests: [{ ...before, completionTokens: 100, result }] })}\n`,
      );
      const snapshot = await scanMachine({ ...options, cacheDir: false });
      expect(resumed.usage).toEqual(snapshot.usage);
      expect(resumed.usage?.tokens).toMatchObject([
        { model: "gpt-5-mini-2026-08-07", output: 100, requests: 1 },
      ]);
      expect(resumed.usage?.hours?.filter((cell) => cell.requests > 0)).toMatchObject([
        { hour: 12, requests: 1 },
      ]);
    });

    it("gives the same Facts and State when it resumes after any line", async () => {
      const lines = (await fixtureLines()).map((line) => `${line}\n`);
      const path = NodePath.join(home, "session.jsonl");
      await NodeFSP.writeFile(path, lines.join(""));
      const whole = await readTranscript(path, copilotChatTranscripts, undefined, { place });
      expect(ofType(whole!.records, "usage-turn").length).toBeGreaterThan(0);
      for (let split = 1; split < lines.length; split++) {
        await NodeFSP.writeFile(path, lines.slice(0, split).join(""));
        const first = await readTranscript(path, copilotChatTranscripts, undefined, { place });
        await NodeFSP.appendFile(path, lines.slice(split).join(""));
        const saved = JSON.parse(JSON.stringify(first!.position)) as ReadPosition;
        const second = await readTranscript(path, copilotChatTranscripts, saved, { place });
        expect(second!.resumed, `split ${split}`).toBe(true);
        expect([...first!.records, ...second!.records], `split ${split}`).toEqual(whole!.records);
        expect(second!.tail, `split ${split}`).toEqual(whole!.tail);
      }
    });

    it("replaces cached provisional output when per-model mutations arrive", async () => {
      const user = NodePath.join(home, ".config", "Code - Insiders", "User");
      const chats = NodePath.join(user, "globalStorage", "emptyWindowChatSessions");
      await NodeFSP.mkdir(chats, { recursive: true });
      await NodeFSP.mkdir(NodePath.join(home, ".agents", "skills", "review"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(home, ".agents", "skills", "review", "SKILL.md"),
        skillMd({ name: "review", description: "Review changes." }, "Review.\n"),
      );
      const path = NodePath.join(chats, "session.jsonl");
      await NodeFSP.writeFile(
        path,
        `${opening({
          workingDirectory: pathToFileURL(NodePath.join(home, "original")).href,
          requests: [
            request("r1", T0, {
              completionTokens: 100,
            }),
          ],
        })}\n`,
      );
      const options = {
        harnesses: [copilotChat],
        place: { home, env: {} },
        cacheDir: NodePath.join(home, "cache"),
        days: 1,
        tool: "loadsheet@test",
        now: new Date("2026-11-29T23:00:00.000Z"),
      };
      const first = await scanMachine(options);
      expect(first.items.map((item) => item.id)).toContain("skill:review");
      const output = (scan: typeof first) =>
        Object.fromEntries(scan.usage?.tokens.map((cell) => [cell.model, cell.output]) ?? []);
      expect(output(first)).toEqual({ "claude-sonnet-5": 100 });
      expect(output(await scanMachine(options))).toEqual(output(first));
      await NodeFSP.appendFile(
        path,
        `${entry({
          kind: 1,
          k: ["requests", 0, "modelTotals"],
          v: [
            { model: "claude-sonnet-5", outputTokens: 80 },
            { model: "gpt-5-mini", outputTokens: 20 },
          ],
        })}\n`,
      );
      const resumed = await scanMachine(options);
      expect(output(resumed)).toEqual({ "claude-sonnet-5": 80, "gpt-5-mini": 20 });
      expect(resumed.usage?.tokens).toMatchObject([
        { model: "claude-sonnet-5", project: "~/original", requests: 1, output: 80 },
        { model: "gpt-5-mini", project: "~/original", requests: 0, output: 20 },
      ]);
      await NodeFSP.appendFile(
        path,
        `${entry({ kind: 1, k: ["workingDirectory"], v: pathToFileURL(NodePath.join(home, "other")).href })}\n`,
      );
      for (const cacheDir of [options.cacheDir, false] as const) {
        expect((await scanMachine({ ...options, cacheDir })).usage?.tokens).toEqual(
          resumed.usage?.tokens,
        );
      }
    });

    it("scans workspace and empty-window sessions from VS Code's user data", async () => {
      const user = NodePath.join(home, ".config", "Code", "User");
      const workspace = NodePath.join(user, "workspaceStorage", "0123abcd", "chatSessions");
      const empty = NodePath.join(user, "globalStorage", "emptyWindowChatSessions");
      await NodeFSP.mkdir(workspace, { recursive: true });
      await NodeFSP.mkdir(empty, { recursive: true });
      await NodeFSP.copyFile(FIXTURE, NodePath.join(workspace, `${SESSION_ID}.jsonl`));
      await NodeFSP.writeFile(
        NodePath.join(empty, "other.jsonl"),
        `${opening({ sessionId: "secret-other", requests: [request("r1", T0 + 1000)] })}\n`,
      );
      // Another extension's log beside them counts nothing.
      await NodeFSP.writeFile(
        NodePath.join(user, "workspaceStorage", "0123abcd", "secret.jsonl"),
        `${entry({ kind: 0, message: "secret" })}\n`,
      );
      const extension = NodePath.join(user, "workspaceStorage", "0123abcd", "otherExtension");
      await NodeFSP.mkdir(extension);
      await NodeFSP.copyFile(FIXTURE, NodePath.join(extension, "unrelated.jsonl"));
      const cacheDir = NodePath.join(home, "cache");
      const scan = parseScan(
        await scanMachine({
          harnesses: [copilotChat],
          place: { home, env: {} },
          cacheDir,
          days: 1,
          tool: "loadsheet@test",
          now: new Date("2026-11-29T23:00:00.000Z"),
        }),
      );
      expect(scan.usage?.sessions).toContainEqual(
        expect.objectContaining({
          harness: "copilot-chat",
          via: "vscode",
          thread: "main",
          sessions: 2,
        }),
      );
      expect(scan.usage?.tokens.reduce((sum, cell) => sum + cell.output, 0)).toBe(160);
      expect(findCanary(scan, [...FORBIDDEN, home])).toEqual([]);
      for (const file of await NodeFSP.readdir(cacheDir)) {
        const text = await NodeFSP.readFile(NodePath.join(cacheDir, file), "utf8");
        for (const secret of [home, SESSION_ID, "secret"]) expect(text).not.toContain(secret);
      }
    });
  });
});

// Every file below is invented for these tests.
const skillMd = (fields: Record<string, string>, body: string) =>
  `---\n${Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n---\n${body}`;

const summary = (items: readonly Item[]) =>
  items
    .map(({ id, path, chars, modelInvocable }) => ({ id, path, chars, modelInvocable }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

const USER = "~/.config/Code/User";

describe("Copilot Chat inventory", () => {
  it("declares only the usage its session logs hold", () => {
    expect(copilotChat.signals).toEqual({
      ...NO_USAGE,
      usage: "inferred",
      turns: "exact",
      hours: "inferred",
      tools: "exact",
    });
  });

  it("reads skills, prompt files, agents, instructions and MCP servers, as the settings say", async () => {
    const items = await copilotChat.machine!.inventory(
      memoryFiles({
        [`${USER}/settings.json`]: `// VS Code writes JSONC\n${JSON.stringify({
          "chat.agentSkillsLocations": { "~/.claude/skills": false },
          "chat.mcp.discovery.enabled": { "cursor-global": true },
          mcp: { servers: { tasks: { command: "tasks" } } },
        })}`,
        [`${USER}/mcp.json`]: JSON.stringify({ servers: { docs: { command: "docs" } } }),
        [`${USER}/prompts/review.prompt.md`]: skillMd({ description: "Reviews." }, "Review it.\n"),
        [`${USER}/prompts/plan.agent.md`]: skillMd({ description: "Plans." }, "Plan.\n"),
        [`${USER}/prompts/old.chatmode.md`]: "Old mode.\n",
        [`${USER}/prompts/style.instructions.md`]: "Use tabs.\n",
        "~/.agents/skills/tidy/SKILL.md": skillMd(
          { name: "tidy", description: "Tidies." },
          "Tidy.\n",
        ),
        // The first of a name wins, and a skill without a description is not listed.
        "~/.copilot/skills/tidy/SKILL.md": skillMd(
          { name: "tidy", description: "Other." },
          "No.\n",
        ),
        "~/.copilot/skills/bare/SKILL.md": skillMd({ name: "bare" }, "Bare.\n"),
        // The settings turn `~/.claude/skills` off.
        "~/.claude/skills/off/SKILL.md": skillMd({ name: "off", description: "Off." }, "Off.\n"),
        "~/.copilot/agents/reviewer.md": skillMd({ name: "reviewer" }, "Review.\n"),
        "~/.claude/CLAUDE.md": "Be kind.\n",
        "~/.claude/rules/tests.md": "Test it.\n",
        "~/.copilot/copilot-instructions.md": "Be brief.\n",
        "~/.copilot/instructions/ts.instructions.md": "Strict.\n",
        "~/.copilot/instructions/notes.md": "Not loaded.\n",
        "~/.copilot/mcp-config.json": JSON.stringify({
          mcpServers: { docs: { command: "dup" }, cli: { command: "cli" } },
        }),
        "~/.cursor/mcp.json": JSON.stringify({ mcpServers: { cursorish: { command: "c" } } }),
        "~/.codeium/windsurf/mcp_config.json": JSON.stringify({
          mcpServers: { wind: { command: "w" } },
        }),
      }),
      place,
    );
    const instruction = (id: string, path: string, text: string) => ({
      id,
      path,
      chars: { listed: text.length, body: 0 },
      modelInvocable: true,
    });
    const server = (name: string, path: string) => ({
      id: `mcp:${name}`,
      path,
      chars: { listed: 0, body: 0 },
      modelInvocable: true,
    });
    expect(summary(items)).toEqual([
      instruction("instructions:CLAUDE.md", "~/.claude/CLAUDE.md", "Be kind.\n"),
      instruction("instructions:rules/tests.md", "~/.claude/rules/tests.md", "Test it.\n"),
      instruction(
        `instructions:${USER}/prompts/style.instructions.md`,
        `${USER}/prompts/style.instructions.md`,
        "Use tabs.\n",
      ),
      instruction(
        "instructions:~/.copilot/copilot-instructions.md",
        "~/.copilot/copilot-instructions.md",
        "Be brief.\n",
      ),
      instruction(
        "instructions:~/.copilot/instructions/ts.instructions.md",
        "~/.copilot/instructions/ts.instructions.md",
        "Strict.\n",
      ),
      server("cli", "~/.copilot/mcp-config.json"),
      server("cursorish", "~/.cursor/mcp.json"),
      server("docs", `${USER}/mcp.json`),
      server("tasks", `${USER}/settings.json`),
      {
        id: "skill:bare",
        path: "~/.copilot/skills/bare",
        chars: { listed: 0, body: 6 },
        modelInvocable: false,
      },
      {
        id: "skill:review",
        path: `${USER}/prompts/review.prompt.md`,
        chars: { listed: 0, body: 11 },
        modelInvocable: false,
      },
      {
        id: "skill:tidy",
        path: "~/.agents/skills/tidy",
        chars: {
          listed: copilotChatListedChars("tidy", "Tidies.", "/home/u/.agents/skills/tidy/SKILL.md"),
          body: 6,
        },
        modelInvocable: true,
      },
      expect.objectContaining({ id: "subagent:old", path: `${USER}/prompts/old.chatmode.md` }),
      expect.objectContaining({ id: "subagent:plan", path: `${USER}/prompts/plan.agent.md` }),
      expect.objectContaining({ id: "subagent:reviewer", path: "~/.copilot/agents/reviewer.md" }),
    ]);
    expect(items.every((item) => item.harnesses.join() === "copilot-chat")).toBe(true);
  });

  it("turns MCP off with chat.mcp.access, and escapes a skill's listing", async () => {
    const items = await copilotChat.machine!.inventory(
      memoryFiles({
        [`${USER}/settings.json`]: JSON.stringify({ "chat.mcp.access": "none" }),
        [`${USER}/mcp.json`]: JSON.stringify({ servers: { docs: { command: "docs" } } }),
      }),
      place,
    );
    expect(items).toEqual([]);
    expect(copilotChatListedChars("a&b", "<x>", "/f")).toBe(
      "<skill>\n<name>a&amp;b</name>\n<description>&lt;x&gt;</description>\n<file>/f</file>\n</skill>\n"
        .length,
    );
  });

  it("finds Insiders, VSCodium, a moved config folder and a portable install", async () => {
    const insiders = await copilotChat.machine!.inventory(
      memoryFiles({
        "~/.config/Code - Insiders/User/mcp.json": JSON.stringify({ servers: { ins: {} } }),
      }),
      place,
    );
    expect(insiders.map((item) => item.path)).toEqual(["~/.config/Code - Insiders/User/mcp.json"]);
    expect(
      copilotChat.machine!.roots!({ home: "/home/u", env: { XDG_CONFIG_HOME: "/cfg" } }),
    ).toEqual([
      "/cfg/Code/User/workspaceStorage",
      "/cfg/Code/User/globalStorage/emptyWindowChatSessions",
      "/cfg/Code - Insiders/User/workspaceStorage",
      "/cfg/Code - Insiders/User/globalStorage/emptyWindowChatSessions",
      "/cfg/VSCodium/User/workspaceStorage",
      "/cfg/VSCodium/User/globalStorage/emptyWindowChatSessions",
      "/home/u/Library/Application Support/Code/User/workspaceStorage",
      "/home/u/Library/Application Support/Code/User/globalStorage/emptyWindowChatSessions",
      "/home/u/Library/Application Support/Code - Insiders/User/workspaceStorage",
      "/home/u/Library/Application Support/Code - Insiders/User/globalStorage/emptyWindowChatSessions",
      "/home/u/Library/Application Support/VSCodium/User/workspaceStorage",
      "/home/u/Library/Application Support/VSCodium/User/globalStorage/emptyWindowChatSessions",
    ]);
    const portable = { home: "/home/u", env: { VSCODE_PORTABLE: "/opt/code/data" } };
    expect(copilotChat.machine!.home(portable)).toBe("/opt/code/data/user-data");
    expect(copilotChat.machine!.roots!(portable)).toEqual([
      "/opt/code/data/user-data/User/workspaceStorage",
      "/opt/code/data/user-data/User/globalStorage/emptyWindowChatSessions",
    ]);
    expect(copilotChat.machine!.home(place)).toBe("/home/u/.vscode");
  });

  it("discovers Windows APPDATA and honors VS Code overrides", async () => {
    const windows = {
      home: "C:\\Users\\Synthetic",
      env: { APPDATA: "c:\\Users\\Synthetic\\AppData\\Roaming" },
    };
    const machine = copilotChat.machine!;
    expect(machine.roots!(windows)).toContain(
      "c:/Users/Synthetic/AppData/Roaming/Code/User/workspaceStorage",
    );
    const path = "~/AppData/Roaming/Code/User/mcp.json";
    const items = await machine.inventory(
      memoryFiles({ [path]: JSON.stringify({ servers: { win: {} } }) }),
      windows,
    );
    expect(items).toMatchObject([{ id: "mcp:win", path }]);
    expect(
      machine.roots!({ ...windows, env: { ...windows.env, VSCODE_APPDATA: "D:\\custom" } })[0],
    ).toBe("D:/custom/Code/User/workspaceStorage");
  });
});

it("counts only new calls and subagents on a response rewrite, including after resume", () => {
  const tool = (toolCallId: string, subAgentInvocationId: string) => ({
    kind: "toolInvocationSerialized",
    toolCallId,
    toolId: "read",
    subAgentInvocationId,
  });
  const rewrite = (...v: ReturnType<typeof tool>[]) =>
    entry({ kind: 1, k: ["requests", 0, "response"], v });
  const first = tool("call_one", "agent_one");
  const { state } = parseAll([opening({ requests: [request("one", T0)] }), rewrite(first)]);
  const saved = JSON.stringify(state);
  expect(saved).not.toContain("call_one");
  expect(saved).not.toContain("agent_one");
  const resumed: typeof state = JSON.parse(saved);
  const next = rewrite(
    first,
    tool("call_two", "agent_one"),
    tool("call_three", "agent_two"),
    first,
  );
  const facts = copilotChatTranscripts.parse(next, state);
  expect(ofType(facts, "usage-tool")).toHaveLength(2);
  expect(ofType(facts, "usage-session")).toHaveLength(1);
  expect(copilotChatTranscripts.parse(next, resumed)).toEqual(facts);
  expect(resumed).toEqual(state);
  expect(copilotChatTranscripts.parse(next, resumed)).toEqual([]);
  expect(JSON.stringify(resumed)).toBe(JSON.stringify(state));
});

it("handles 70k+ tool invocations in a single request without stack overflow", () => {
  const response = Array.from({ length: 70_000 }, (_, i) => ({
    kind: "toolInvocationSerialized",
    toolCallId: `t${i}`,
    toolId: "read_file",
  }));
  const state = copilotChatTranscripts.initial();
  const facts = copilotChatTranscripts.parse(
    opening({ requests: [request("r1", T0, { response })] }),
    state,
    place,
  );
  expect(ofType(facts, "usage-tool")).toHaveLength(70_000);
});
