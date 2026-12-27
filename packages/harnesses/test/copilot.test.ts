import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findCanary } from "@loadsheet/fixtures";
import { memoryFiles, threadHash, type Fact, type Place } from "@loadsheet/kit";
import { readTranscript, scanMachine, type ReadPosition } from "@loadsheet/kit/node";
import { parseScan, type Item } from "@loadsheet/schema";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { copilot, copilotListedChars, copilotTranscripts } from "../src/index.ts";

// `session.jsonl` and `failed.jsonl` copy two real Copilot CLI 1.0.117 sessions event by event,
// with every id replaced, the folder moved under `/home/u` and all other text stripped. The
// system prompt is invented; the tokens, models and times are the real ones.
const FIXTURES = NodePath.join(import.meta.dirname, "fixtures", "copilot");
const place: Place = { home: "/home/u", env: {} };
const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const FORBIDDEN = ["stripped", "00000000-0000", "11111111-1111", "/home/u", "invented"];

const ofType = <T extends Fact["type"]>(facts: readonly Fact[], type: T) =>
  facts.filter((fact): fact is Extract<Fact, { type: T }> => fact.type === type);

const fixture = (name: string) => NodeFSP.readFile(NodePath.join(FIXTURES, name), "utf8");

/** Runs lines through the format the way readTranscript does, markers and place included. */
const parseAll = (lines: readonly string[]) => {
  const state = copilotTranscripts.initial();
  const facts: Fact[] = [];
  for (const line of lines) {
    if (!line || !copilotTranscripts.markers.some((marker) => line.includes(marker))) continue;
    facts.push(...copilotTranscripts.parse(line, state, place));
  }
  return { facts, state };
};

const linesOf = async (name: string) => (await fixture(name)).split("\n").filter(Boolean);

describe("Copilot CLI sessions", () => {
  it("counts the real session's one model call with its exact tokens and model", async () => {
    const { facts } = parseAll(await linesOf("session.jsonl"));
    expect(ofType(facts, "session")).toEqual([
      { type: "session", day: "2026-11-29", via: "cli", version: "1.0.117" },
    ]);
    expect(ofType(facts, "usage-session")).toEqual([
      { type: "usage-session", day: "2026-11-29", via: "cli", project: "~/play", thread: "main" },
    ]);
    // The usage record's 20,239 input tokens hold the 9,728 read from the cache; the checkpoint and
    // the shutdown repeat them and count nothing.
    expect(ofType(facts, "usage-tokens")).toEqual([
      {
        type: "usage-tokens",
        day: "2026-11-29",
        via: "cli",
        project: "~/play",
        thread: "main",
        model: "mai-code-2-flash",
        input: 10_511,
        cacheRead: 9728,
        cacheWrite: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        cacheRewrite: 0,
        output: 5,
        reasoning: 0,
        activeSeconds: 0,
        threadId: threadHash(SESSION_ID),
      },
    ]);
    expect(ofType(facts, "usage-hour")).toEqual([
      { type: "usage-hour", day: "2026-11-29", hour: 13, thread: "main", turns: 1 },
      { type: "usage-hour", day: "2026-11-29", hour: 13, thread: "main", requests: 1 },
    ]);
    expect(ofType(facts, "tokens")).toEqual([
      { type: "tokens", day: "2026-11-29", via: "cli", tokens: 20_239 },
    ]);
    expect(ofType(facts, "window")).toEqual([
      { type: "window", day: "2026-11-29", via: "cli", tokens: 922_000 },
    ]);
    // One prompt, timed from the prompt to the end of its model turn.
    expect(ofType(facts, "usage-turn")).toEqual([
      {
        type: "usage-turn",
        day: "2026-11-29",
        via: "cli",
        project: "~/play",
        thread: "main",
        turns: 1,
      },
      {
        type: "usage-turn",
        day: "2026-11-29",
        via: "cli",
        project: "~/play",
        thread: "main",
        timed: 1,
        durationMs: 2437,
      },
    ]);
  });

  it("reads the skill listing from the system prompt, past its budget included", async () => {
    const { facts } = parseAll(await linesOf("session.jsonl"));
    const entry = (name: string, description: string) =>
      copilotListedChars(name, description, "user");
    expect(ofType(facts, "listed")).toEqual([
      {
        type: "listed",
        day: "2026-11-29",
        via: "cli",
        item: "skill:demo",
        chars: entry("demo", "A demo skill."),
        bare: false,
      },
      {
        type: "listed",
        day: "2026-11-29",
        via: "cli",
        item: "skill:notes",
        chars: entry("notes", "Takes notes."),
        bare: false,
      },
      {
        type: "listed",
        day: "2026-11-29",
        via: "cli",
        item: "skill:extra",
        chars: "Additional skills available (invoke by name): extra".length,
        bare: true,
      },
    ]);
  });

  it("counts a session that failed before calling a model with no tokens", async () => {
    const { facts } = parseAll(await linesOf("failed.jsonl"));
    expect(facts.map((fact) => fact.type)).toEqual(["session", "usage-session"]);
  });

  it("skips a fork's copied history and a rotated journal's replayed head", async () => {
    const lines = await linesOf("session.jsonl");
    const start = JSON.parse(lines[0]!) as { data: Record<string, unknown> };
    // A fork: a new session starts after the source's events, which it copies behind its start.
    const fork = JSON.stringify({
      ...start,
      data: { ...start.data, sessionId: "fork-id", startTime: "2026-11-29T14:00:00.000Z" },
      timestamp: "2026-11-29T14:00:00.000Z",
    });
    const forked = parseAll([fork, ...lines.slice(1)]);
    expect(ofType(forked.facts, "usage-tokens")).toEqual([]);
    expect(ofType(forked.facts, "usage-turn")).toEqual([]);
    // A usage record of another session, after the start, does not count either.
    const record = lines.find((line) => line.includes('"session.usage_record"'))!;
    const later = record.replace("2026-11-29T13:16:13.310Z", "2026-11-29T14:00:01.000Z");
    expect(ofType(parseAll([fork, later]).facts, "usage-tokens")).toEqual([]);
    // A replayed head (`checkpoint: true`) counts nothing.
    const replayed = lines.map((line) => line.replace(/\}$/u, ',"checkpoint":true}'));
    expect(parseAll(replayed).facts).toEqual([]);
  });

  it("counts each tool call, a skill use, subagents, an abort and a compaction", () => {
    const event = (type: string, timestamp: string, data: Record<string, unknown>, extra = {}) =>
      JSON.stringify({
        type,
        data,
        id: "e",
        timestamp: `2026-11-29T${timestamp}.000Z`,
        parentId: null,
        ...extra,
      });
    const { facts, state } = parseAll([
      event("session.start", "10:00:00", {
        sessionId: "secret-session",
        copilotVersion: "1.0.117",
        startTime: "2026-11-29T10:00:00.000Z",
        context: { cwd: "/home/u/work/app" },
      }),
      event("session.tool_baseline", "10:00:01", { tools: [{ name: "bash" }, { name: "view" }] }),
      event("user.message", "10:00:02", { content: "secret prompt" }),
      event("tool.execution_start", "10:00:03", {
        toolName: "bash",
        arguments: { command: "secret" },
      }),
      event("tool.execution_start", "10:00:04", { toolName: "secret_tool" }),
      event("tool.execution_start", "10:00:05", { toolName: "x", mcpServerName: "my.server" }),
      event("skill.invoked", "10:00:06", {
        name: "demo",
        trigger: "agent-invoked",
        content: "secret",
      }),
      event("skill.invoked", "10:00:07", {
        name: "fix",
        pluginName: "kit",
        trigger: "user-invoked",
      }),
      event("subagent.started", "10:00:08", { agentName: "secret" }),
      event("tool.execution_start", "10:00:09", { toolName: "view" }, { agentId: "secret-agent" }),
      event("assistant.turn_end", "10:00:10", {}),
      event("session.compaction_start", "10:00:11", { trigger: "manual" }),
      event("session.compaction_complete", "10:00:12", { success: true, summary: "secret" }),
      event("user.message", "10:00:13", { content: "secret" }),
      event("abort", "10:00:14", { reason: "secret" }),
      // A message the CLI sends for the user is no prompt.
      event("user.message", "10:00:15", { content: "secret", source: "system" }),
    ]);
    expect(ofType(facts, "usage-tool").map(({ tool, thread }) => [tool, thread])).toEqual([
      ["bash", "main"],
      ["other", "main"],
      ["mcp:my_server", "main"],
      ["view", "subagent"],
    ]);
    expect(ofType(facts, "used")).toEqual([
      { type: "used", day: "2026-11-29", via: "cli", item: "skill:demo", by: "model" },
      { type: "used", day: "2026-11-29", via: "cli", item: "skill:kit:fix", by: "user" },
    ]);
    expect(ofType(facts, "usage-session").map((fact) => fact.thread)).toEqual(["main", "subagent"]);
    expect(ofType(facts, "compaction")).toEqual([
      {
        type: "compaction",
        day: "2026-11-29",
        via: "cli",
        project: "~/work/app",
        thread: "main",
        manual: true,
        first: true,
      },
    ]);
    const turns = ofType(facts, "usage-turn").map(
      ({ type: _type, day: _day, via: _via, project: _project, thread: _thread, ...rest }) => rest,
    );
    expect(turns).toEqual([
      { turns: 1 },
      { toolCalls: 1 },
      { toolCalls: 1 },
      { toolCalls: 1 },
      { withSubagents: 1 },
      { timed: 1, durationMs: 8000 },
      { turns: 1 },
      { interrupted: 1 },
    ]);
    expect(findCanary({ facts, state }, ["secret", "/home/u"])).toEqual([]);
  });

  it("tracks compacted subagents across JSON-resumed CopilotState", () => {
    const start = JSON.stringify({
      type: "session.start",
      timestamp: "2026-11-29T10:00:00.000Z",
      data: {
        sessionId: "sess-1",
        copilotVersion: "1.0.117",
        startTime: "2026-11-29T10:00:00.000Z",
        context: { cwd: "/home/u/work/app" },
      },
    });
    const compact = (agentId: string) =>
      JSON.stringify({
        type: "session.compaction_complete",
        timestamp: "2026-11-29T10:00:01.000Z",
        agentId,
        data: { success: true },
      });
    const first = parseAll([start, compact("a1"), compact("a2"), compact("a1")]);
    expect(ofType(first.facts, "compaction").map((fact) => fact.first)).toEqual([
      true,
      true,
      false,
    ]);
    const resumed = JSON.parse(JSON.stringify(first.state));
    const after = [
      ...copilotTranscripts.parse(compact("a2"), resumed, place),
      ...copilotTranscripts.parse(compact("a3"), resumed, place),
    ];
    expect(ofType(after, "compaction").map((fact) => fact.first)).toEqual([false, true]);
    expect(resumed.compacted).toHaveLength(3);
  });

  it("keeps ids, the home folder and every text out of the Facts and the State", async () => {
    for (const name of ["session.jsonl", "failed.jsonl"]) {
      const { facts, state } = parseAll(await linesOf(name));
      expect(findCanary({ facts, state }, FORBIDDEN)).toEqual([]);
    }
  });

  describe("on disk", () => {
    let home: string;
    beforeEach(async () => {
      home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-copilot-"));
    });
    afterEach(async () => {
      await NodeFSP.rm(home, { recursive: true, force: true });
    });

    it("gives the same Facts and State when it resumes after any line", async () => {
      const lines = (await linesOf("session.jsonl")).map((line) => `${line}\n`);
      const path = NodePath.join(home, "events.jsonl");
      await NodeFSP.writeFile(path, lines.join(""));
      const whole = await readTranscript(path, copilotTranscripts, undefined, { place });
      expect(ofType(whole!.records, "usage-tokens")).toHaveLength(1);
      for (let split = 1; split < lines.length; split++) {
        await NodeFSP.writeFile(path, lines.slice(0, split).join(""));
        const first = await readTranscript(path, copilotTranscripts, undefined, { place });
        await NodeFSP.appendFile(path, lines.slice(split).join(""));
        const saved = JSON.parse(JSON.stringify(first!.position)) as ReadPosition;
        const second = await readTranscript(path, copilotTranscripts, saved, { place });
        expect(second!.resumed, `split ${split}`).toBe(true);
        expect([...first!.records, ...second!.records], `split ${split}`).toEqual(whole!.records);
      }
    });

    it.skipIf(process.platform === "win32")(
      "reads inventory from a //-prefixed profile",
      async () => {
        const profile = NodePath.join(home, "profile");
        const skill = NodePath.join(profile, "skills", "demo");
        await NodeFSP.mkdir(skill, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(skill, "SKILL.md"),
          "---\nname: demo\ndescription: A demo.\n---\n",
        );
        await NodeFSP.writeFile(NodePath.join(profile, "copilot-instructions.md"), "Be brief.\n");
        await NodeFSP.writeFile(NodePath.join(profile, "config.json"), "{}\n");
        const scan = await scanMachine({
          harnesses: [copilot],
          place: { home, env: { COPILOT_HOME: `/${profile}` } },
          cacheDir: false,
          days: 1,
          tool: "loadsheet@test",
        });
        expect(scan.items.map((item) => item.id)).toEqual(
          expect.arrayContaining(["skill:demo", "instructions:~/profile/copilot-instructions.md"]),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "redacts a //-prefixed cwd before caching",
      async () => {
        const session = NodePath.join(home, ".copilot", "session-state", SESSION_ID);
        await NodeFSP.mkdir(session, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(session, "events.jsonl"),
          (await fixture("session.jsonl")).replaceAll("/home/u", `/${home}`),
        );
        const cacheDir = NodePath.join(home, "cache");
        const scan = await scanMachine({
          harnesses: [copilot],
          place: { home, env: {} },
          cacheDir,
          days: 1,
          tool: "loadsheet@test",
          now: new Date("2026-11-29T23:00:00.000Z"),
        });
        const cache = await NodeFSP.readFile(NodePath.join(cacheDir, "copilot.cache"), "utf8");
        expect(cache).not.toContain(home);
        expect(cache).toContain("~/play");
        expect(scan.usage?.sessions).toEqual([expect.objectContaining({ project: "~/play" })]);
      },
    );

    it("scans both sessions from Copilot's home, the failed one with no tokens", async () => {
      const real = { home, env: {} };
      const states = NodePath.join(home, ".copilot", "session-state");
      for (const [id, name] of [
        [SESSION_ID, "session.jsonl"],
        ["11111111-1111-4111-8111-111111111101", "failed.jsonl"],
      ] as const) {
        await NodeFSP.mkdir(NodePath.join(states, id), { recursive: true });
        const text = (await fixture(name)).replaceAll("/home/u", home);
        await NodeFSP.writeFile(NodePath.join(states, id, "events.jsonl"), text);
      }
      const cacheDir = NodePath.join(home, "cache");
      const scan = parseScan(
        await scanMachine({
          harnesses: [copilot],
          place: real,
          cacheDir,
          days: 1,
          tool: "loadsheet@test",
          now: new Date("2026-11-29T23:00:00.000Z"),
        }),
      );
      expect(scan.usage?.sessions).toEqual([
        expect.objectContaining({ harness: "copilot", via: "cli", project: "~/play", sessions: 2 }),
      ]);
      expect(scan.usage?.tokens).toEqual([
        expect.objectContaining({
          harness: "copilot",
          model: "mai-code-2-flash",
          requests: 1,
          input: 10_511,
          cacheRead: 9728,
          output: 5,
        }),
      ]);
      expect(findCanary(scan, [...FORBIDDEN, home])).toEqual([]);
      for (const file of await NodeFSP.readdir(cacheDir)) {
        const text = await NodeFSP.readFile(NodePath.join(cacheDir, file), "utf8");
        for (const secret of [home, SESSION_ID, "stripped"]) expect(text).not.toContain(secret);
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
    .map(({ id, path, scope, managedBy, pack, chars, modelInvocable }) => ({
      id,
      path,
      scope,
      managedBy,
      ...(pack === undefined ? {} : { pack }),
      chars,
      modelInvocable,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

describe("Copilot CLI inventory", () => {
  it("reads personal and plugin skills, agents, instructions and MCP servers", async () => {
    const items = await copilot.machine!.inventory(
      memoryFiles({
        "~/.copilot/skills/tidy/SKILL.md": skillMd(
          { name: "tidy", description: "Tidies." },
          "Tidy.\n",
        ),
        "~/.copilot/skills/quiet/SKILL.md": skillMd(
          { name: "quiet", description: "Hush." },
          "Hush.\n",
        ),
        // The first of a name wins: Copilot's home before `~/.agents`.
        "~/.agents/skills/tidy/SKILL.md": skillMd({ name: "tidy", description: "Other." }, "No.\n"),
        "~/.agents/skills/plain/SKILL.md": skillMd({ name: "plain" }, "Plain.\n"),
        "~/.copilot/agents/reviewer.agent.md": skillMd({ description: "Reviews." }, "Review.\n"),
        "~/.copilot/copilot-instructions.md": "Be brief.\n",
        "~/.copilot/instructions/ts.instructions.md": "Use strict TypeScript.\n",
        "~/.copilot/instructions/notes.md": "Not an instructions file.\n",
        "~/.copilot/mcp-config.json": JSON.stringify({
          mcpServers: { docs: { command: "docs" }, off: { command: "off" } },
        }),
        "~/.copilot/settings.json": JSON.stringify({
          disabledSkills: ["quiet"],
          disabledMcpServers: ["off"],
        }),
        // JSONC, as the CLI writes it.
        "~/.copilot/config.json": `// written by the CLI\n${JSON.stringify({
          installedPlugins: [
            { name: "kit", marketplace: "acme", enabled: true },
            { name: "later", marketplace: "acme", enabled: true },
          ],
        })}`,
        "~/.copilot/installed-plugins/acme/kit/plugin.json": JSON.stringify({ name: "kit" }),
        "~/.copilot/installed-plugins/acme/kit/skills/fix/SKILL.md": skillMd(
          { name: "fix", description: "Fixes." },
          "Fix.\n",
        ),
        "~/.copilot/installed-plugins/acme/kit/agents/helper.md": skillMd({}, "Help.\n"),
        "~/.copilot/installed-plugins/acme/kit/.mcp.json": JSON.stringify({
          mcpServers: { docs: { command: "dup" }, kitmcp: { command: "kit" } },
        }),
        "~/.copilot/installed-plugins/acme/later/.mcp.json": JSON.stringify({
          mcpServers: { docs: { command: "winner" }, off: { command: "off" } },
        }),
      }),
      place,
    );
    const listed = (name: string, description: string | undefined, location = "user") =>
      copilotListedChars(name, description, location);
    expect(summary(items)).toEqual([
      {
        id: "instructions:~/.copilot/copilot-instructions.md",
        path: "~/.copilot/copilot-instructions.md",
        scope: "user",
        managedBy: "hand",
        chars: { listed: 10, body: 0 },
        modelInvocable: true,
      },
      {
        id: "instructions:~/.copilot/instructions/ts.instructions.md",
        path: "~/.copilot/instructions/ts.instructions.md",
        scope: "user",
        managedBy: "hand",
        chars: { listed: 23, body: 0 },
        modelInvocable: true,
      },
      expect.objectContaining({
        id: "mcp:docs",
        path: "~/.copilot/installed-plugins/acme/later/.mcp.json",
        scope: "plugin",
        pack: "later",
      }),
      expect.objectContaining({ id: "mcp:kitmcp", scope: "plugin", pack: "kit" }),
      expect.objectContaining({
        id: "skill:kit:fix",
        chars: { listed: listed("kit:fix", "Fixes.", "plugin"), body: 5 },
      }),
      expect.objectContaining({
        id: "skill:plain",
        chars: { listed: listed("plain", undefined), body: 7 },
      }),
      expect.objectContaining({
        id: "skill:quiet",
        chars: { listed: 0, body: 6 },
        modelInvocable: false,
      }),
      expect.objectContaining({
        id: "skill:tidy",
        path: "~/.copilot/skills/tidy",
        chars: { listed: listed("tidy", "Tidies."), body: 6 },
      }),
      expect.objectContaining({ id: "subagent:kit:helper", scope: "plugin", pack: "kit" }),
      expect.objectContaining({
        id: "subagent:reviewer",
        path: "~/.copilot/agents/reviewer.agent.md",
      }),
    ]);
    expect(items.every((item) => item.harnesses.join() === "copilot")).toBe(true);
  });

  it("follows COPILOT_HOME and reads no `~/.agents` skills then", async () => {
    const moved = { home: "/home/u", env: { COPILOT_HOME: "/home/u/cfg" } };
    expect(copilot.machine!.home(moved)).toBe("/home/u/cfg");
    expect(copilot.machine!.roots!(moved)).toEqual(["/home/u/cfg/session-state"]);
    const items = await copilot.machine!.inventory(
      memoryFiles({
        "~/cfg/skills/a/SKILL.md": skillMd({ name: "a", description: "A." }, "A.\n"),
        "~/.agents/skills/b/SKILL.md": skillMd({ name: "b", description: "B." }, "B.\n"),
      }),
      moved,
    );
    expect(items.map((item) => item.id)).toEqual(["skill:a"]);
  });
});

it("parses skill listings with malformed tags and unclosed blocks in linear time", () => {
  const start = JSON.stringify({
    type: "session.start",
    timestamp: "2026-11-29T10:00:00.000Z",
    data: { sessionId: "s1", startTime: "2026-11-29T10:00:00.000Z" },
  });
  const sys = (body: string) =>
    JSON.stringify({
      type: "system.message",
      timestamp: "2026-11-29T10:00:01.000Z",
      data: { role: "system", content: `<available_skills>\n${body}</available_skills>` },
    });

  const mixed = [
    "<skill>\n  <name>a</name>\n  <desc>hi</desc>\n</skill>\n",
    "<skill>\n  <name>bad<x</name>\n</skill>\n",
    "<skill>\n  <name>bad<skill>\n  <name>good</name>\n</skill>\n",
    "<skill>\n  <name>unclosed</name>\n  <desc>tail</desc>\n",
  ].join("");
  const { facts } = parseAll([start, sys(mixed)]);
  expect(ofType(facts, "listed").map(({ item, chars }) => [item, chars])).toEqual([
    ["skill:a", "<skill>\n  <name>a</name>\n  <desc>hi</desc>\n</skill>\n".length],
    ["skill:good", "<skill>\n  <name>good</name>\n</skill>\n".length],
  ]);

  // Adversarial unclosed blocks must finish linearly.
  const t0 = performance.now();
  expect(
    ofType(parseAll([start, sys("<skill>\n  <name>a</name>\n".repeat(4000))]).facts, "listed"),
  ).toEqual([]);
  expect(
    ofType(
      parseAll([start, sys(`${"<skill>\n  <name>".repeat(4000)}ok</name>\n`)]).facts,
      "listed",
    ),
  ).toEqual([]);
  expect(performance.now() - t0).toBeLessThan(100);
});
