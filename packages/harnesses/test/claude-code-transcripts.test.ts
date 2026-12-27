import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findCanary } from "@loadsheet/fixtures";
import type { Fact, ListedFact, TranscriptFormat } from "@loadsheet/kit";
import { readTranscript, type ReadPosition } from "@loadsheet/kit/node";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { claudeTranscripts, instructionName, type ClaudeState } from "../src/index.ts";
import { AGENT_SIDECAR } from "../src/claude-code-transcripts/agents.ts";
import { momentOf, skillEntries } from "../src/claude-code-transcripts/records.ts";

it("skips project memory and session tool results while keeping nested workflows", () => {
  const descend = claudeTranscripts.shouldDescend!;
  expect(descend("memory", 0)).toBe(true);
  expect(descend("memory", 1)).toBe(false);
  expect(descend("tool-results", 2)).toBe(false);
  expect(descend("subagents", 2)).toBe(true);
  expect(descend("workflows", 3)).toBe(true);
  expect(descend("run", 4)).toBe(true);
});

it("recognizes sidecars only for Claude subagent files", () => {
  const sidecar = claudeTranscripts.sidecar!;
  for (const name of [
    "session.jsonl",
    "session/agent-a.jsonl",
    "session/subagents-other/agent-a.jsonl",
  ])
    expect(sidecar.path(name)).toBeUndefined();
  for (const separator of ["/", "\\"]) {
    const stem = ["session", "subagents", "agent-a"].join(separator);
    for (const suffix of [".jsonl", ".jsonl.zst"])
      expect(sidecar.path(stem + suffix)).toBe(stem + ".meta.json");
  }
});

it("keeps Claude timestamps in their UTC hour across offsets, invalid dates and rollovers", () => {
  for (const timestamp of [
    "1969-12-31T23:59:59.999Z",
    "1970-01-01T00:00:00Z",
    "2024-02-29T23:00:00.001Z",
    "2024-03-01T00:59:59.999+01:00",
    "invalid",
    "2024-02-29T19:00:00-05:00",
    "2024-02-29T23:59:59.999Z",
    "2024-03-01T00:00:00Z",
    "2024-03-01T01:00:00Z",
  ]) {
    const ms = Date.parse(timestamp);
    const date = new Date(ms);
    expect(momentOf(ms)).toEqual(
      Number.isNaN(ms)
        ? undefined
        : { day: date.toISOString().slice(0, 10), hour: date.getUTCHours() },
    );
  }
});

const FIXTURE = NodePath.join(import.meta.dirname, "fixtures/claude-code/session.jsonl");

/** The Facts that fill sessions and items; usage Facts are tested in claude-code-usage.test.ts. */
const isItemFact = (fact: Fact) => fact.type !== "compaction" && !fact.type.startsWith("usage-");

/**
 * Facts from every line, the way readTranscript feeds them: only lines carrying a marker. `facts`
 * leaves the usage Facts out, `all` keeps them.
 */
const parseAll = (lines: readonly string[], state = claudeTranscripts.initial()) => {
  const all: Fact[] = [];
  for (const line of lines) {
    if (claudeTranscripts.markers.some((marker) => line.includes(marker))) {
      all.push(...claudeTranscripts.parse(line, state));
    }
  }
  return { facts: all.filter(isItemFact), all, state };
};

const fixtureLines = async () =>
  (await NodeFSP.readFile(FIXTURE, "utf8")).split("\n").filter(Boolean);

const at = { day: "2026-11-10", via: "sdk-ts" } as const;
const listedOf = (facts: readonly Fact[], prefix: string) =>
  facts.filter(
    (fact): fact is ListedFact => fact.type === "listed" && fact.item.startsWith(prefix),
  );

// Counted by hand from session.jsonl with jq: the skill_listing attachment has 103 names and 103
// lines, 36 of them a bare `- name` of 650 characters in all, of 28,941 characters with their newlines; the subagent
// listing adds two plugin subagents beside its five built-ins; server-1 has a 2,134-character
// instructions block and six deferred tool lines of 133 characters, server-2 69 lines of 2,222.
describe("a sanitized Claude Code session", () => {
  it("parses to the Facts counted by hand", async () => {
    const { facts } = parseAll(await fixtureLines());

    expect(facts.filter((fact) => fact.type === "session")).toEqual([
      { type: "session", ...at, version: "2.1.322" },
    ]);
    // The first assistant line's usage: 2 input, 31,690 cache creation, 18,594 cache read.
    expect(facts.filter((fact) => fact.type === "tokens")).toEqual([
      { type: "tokens", ...at, tokens: 50286 },
    ]);

    const skills = listedOf(facts, "skill:");
    expect(skills).toHaveLength(103);
    expect(skills.filter((fact) => fact.bare)).toHaveLength(36);
    expect(skills.filter((fact) => fact.bare).reduce((sum, fact) => sum + fact.chars, 0)).toBe(650);
    expect(skills.reduce((sum, fact) => sum + fact.chars, 0)).toBe(28941);
    const chars = Object.fromEntries(skills.map((fact) => [fact.item, fact.chars]));
    expect(chars).toMatchObject({
      "skill:skill-34": 208,
      "skill:skill-39": 139,
      "skill:skill-42": 47,
      "skill:skill-45": 151,
    });
    expect(chars["skill:pack-1:skill-47"]).toBeGreaterThan(0);

    expect(listedOf(facts, "subagent:")).toEqual([
      { type: "listed", ...at, item: "subagent:pack-1:agent-2", chars: 113, bare: false },
      { type: "listed", ...at, item: "subagent:pack-1:agent-3", chars: 487, bare: false },
    ]);
    expect(listedOf(facts, "mcp:")).toEqual([
      { type: "listed", ...at, item: "mcp:server-1", chars: 2134 + 133, bare: false },
      { type: "listed", ...at, item: "mcp:server-2", chars: 2222, bare: false },
    ]);
    expect(listedOf(facts, "instructions:")).toEqual([
      { type: "listed", ...at, item: "instructions:CLAUDE.md", chars: 6586, bare: false },
      { type: "listed", ...at, item: "instructions:file-1.md", chars: 1167, bare: false },
      { type: "listed", ...at, item: "instructions:file-2.md", chars: 2782, bare: false },
      { type: "listed", ...at, item: "instructions:memory/MEMORY.md", chars: 703, bare: false },
      // A project's file is counted when the turn starts, under one id for every project.
      { type: "listed", ...at, item: "instructions:project/AGENTS.md", chars: 20155, bare: false },
    ]);

    // Two Skill calls, two slash commands, one general-purpose Agent (built in, so not counted)
    // and three calls to server-2's tools.
    expect(facts.filter((fact) => fact.type === "used")).toEqual([
      { type: "used", ...at, item: "skill:skill-45", by: "model" },
      { type: "used", ...at, item: "skill:skill-39", by: "user" },
      { type: "used", ...at, item: "skill:skill-34", by: "model" },
      { type: "used", ...at, item: "mcp:server-2", by: "model" },
      { type: "used", ...at, item: "skill:skill-42", by: "user" },
      { type: "used", ...at, item: "mcp:server-2", by: "model" },
      { type: "used", ...at, item: "mcp:server-2", by: "model" },
    ]);
    expect(facts).toHaveLength(1 + 1 + 103 + 2 + 2 + 5 + 7);
  });

  it("lets no fixture text into its Facts or its State", async () => {
    const { all, state } = parseAll(await fixtureLines());
    expect(findCanary(all)).toEqual([]);
    expect(findCanary(JSON.parse(JSON.stringify(state)))).toEqual([]);
  });

  it("would catch a parser that copies text from a line", async () => {
    const leaky: TranscriptFormat<ClaudeState> = {
      ...claudeTranscripts,
      parse: (line, state) =>
        claudeTranscripts.parse(line, state).map((fact) => ({ ...fact, via: line.slice(0, 2000) })),
    };
    const lines = await fixtureLines();
    const facts = lines.flatMap((line) => leaky.parse(line, claudeTranscripts.initial()));
    expect(findCanary(facts).length).toBeGreaterThan(0);
  });

  describe("read through readTranscript", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-claude-"));
    });
    afterEach(async () => {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    });

    it("gives the same Facts in two reads, resumed from the saved position, as in one", async () => {
      const text = await NodeFSP.readFile(FIXTURE, "utf8");
      const whole = await readTranscript(FIXTURE, claudeTranscripts);
      expect(whole?.records.filter(isItemFact)).toHaveLength(121);

      const lines = text.split("\n");
      // Split after the skill listing and before the turn that flushes the MCP servers.
      const cut = lines.findIndex((line) => line.includes('"skill_listing"')) + 1;
      const path = NodePath.join(dir, "session.jsonl");
      await NodeFSP.writeFile(path, `${lines.slice(0, cut).join("\n")}\n`);
      const first = await readTranscript(path, claudeTranscripts);
      // The cache holds the position as JSON.
      const saved = JSON.parse(JSON.stringify(first!.position)) as ReadPosition;
      await NodeFSP.appendFile(path, lines.slice(cut).join("\n"));
      const second = await readTranscript(path, claudeTranscripts, saved);

      expect(second?.resumed).toBe(true);
      expect([...first!.records, ...second!.records]).toEqual(whole!.records);
    });
  });
});

describe("claudeTranscripts", () => {
  const line = (value: Record<string, unknown>) =>
    JSON.stringify({
      timestamp: "2026-03-01T23:30:00.000-02:00",
      entrypoint: "cli",
      version: "2.1.0",
      ...value,
    });
  const attachment = (value: Record<string, unknown>) =>
    line({ type: "attachment", attachment: value });
  const assistant = (content: unknown[], extra: Record<string, unknown> = {}) =>
    line({
      type: "assistant",
      message: { model: "m", content, usage: { input_tokens: 3 } },
      ...extra,
    });
  const skillCall = (skill: string) => ({ type: "tool_use", name: "Skill", input: { skill } });

  it("keeps a notification's turn as its wake kind alone, and no prompt", () => {
    const user = (content: unknown[], timestamp: string) =>
      line({ type: "user", sessionId: "s1", timestamp, message: { role: "user", content } });
    const said = (text: string, timestamp: string) => user([{ type: "text", text }], timestamp);
    const usage = (timestamp: string) =>
      line({
        type: "assistant",
        sessionId: "s1",
        timestamp,
        message: { id: timestamp, model: "m", content: [], usage: { input_tokens: 3 } },
      });
    const { all } = parseAll([
      said("fix the build", "2026-03-02T10:00:00.000Z"),
      usage("2026-03-02T10:00:05.000Z"),
      said(
        "Update on pull request #7 (https://github.com/acme/secret-wake-text/pull/7), which T3 Code is watching for you:\nsecret-wake-text",
        "2026-03-02T11:00:00.000Z",
      ),
      usage("2026-03-02T11:00:05.000Z"),
      said(
        "Pull request #7 (https://github.com/acme/secret-wake-text/pull/7) was merged into main by someone as abc1234, so T3 Code stopped watching it.",
        "2026-03-02T11:30:00.000Z",
      ),
      usage("2026-03-02T11:30:05.000Z"),
      // A person's words that start the same way are a prompt.
      said("Update on pull request #12 please", "2026-03-02T12:00:00.000Z"),
      usage("2026-03-02T12:00:05.000Z"),
      // So is an image alone.
      user([{ type: "image", source: { type: "base64", data: "" } }], "2026-03-02T13:00:00.000Z"),
      usage("2026-03-02T13:00:05.000Z"),
    ]);
    const wakes = all.filter((fact) => fact.type === "usage-wake");
    expect(wakes).toEqual([
      expect.objectContaining({ kind: "pull", day: "2026-03-02" }),
      expect.objectContaining({ kind: "pull", day: "2026-03-02" }),
    ]);
    expect(JSON.stringify(all)).not.toContain("secret-wake-text");
    // Each request dates its run from the user's latest prompt; a wake starts none.
    const at = (time: string) => Date.parse(`2026-03-02T${time}Z`) / 1000;
    expect(all.flatMap((fact) => (fact.type === "usage-tokens" ? [fact.since] : []))).toEqual([
      at("10:00:00"),
      at("10:00:00"),
      at("10:00:00"),
      at("12:00:00"),
      at("13:00:00"),
    ]);
  });

  it("dates a session by its UTC start day and counts a bare listing entry", () => {
    const { facts } = parseAll([
      attachment({
        type: "skill_listing",
        names: ["a", "b", "ab"],
        content: "- a: Does a.\n- b\n- ab: Does\nab.",
      }),
    ]);
    expect(facts).toEqual([
      { type: "session", day: "2026-03-02", via: "cli", version: "2.1.0" },
      {
        type: "listed",
        day: "2026-03-02",
        via: "cli",
        item: "skill:a",
        chars: "- a: Does a.\n".length,
        bare: false,
      },
      {
        type: "listed",
        day: "2026-03-02",
        via: "cli",
        item: "skill:b",
        chars: "- b\n".length,
        bare: true,
      },
      {
        type: "listed",
        day: "2026-03-02",
        via: "cli",
        item: "skill:ab",
        chars: "- ab: Does\nab.\n".length,
        bare: false,
      },
    ]);
  });

  it("counts a skill command only when its expansion follows, and never a built-in command", () => {
    const { facts } = parseAll([
      line({ type: "user", message: { content: "<command-name>/compact</command-name>" } }),
      line({
        type: "user",
        message: {
          content: "<command-message>x</command-message>\n<command-name>/x</command-name>",
        },
      }),
      line({ type: "user", isMeta: true, message: { content: [{ type: "text", text: "body" }] } }),
      line({
        type: "user",
        message: {
          content: "<command-message>model</command-message>\n<command-name>/model</command-name>",
        },
      }),
      line({ type: "user", message: { content: "next prompt" } }),
    ]);
    expect(facts.filter((fact) => fact.type === "used")).toEqual([
      { type: "used", day: "2026-03-02", via: "cli", item: "skill:x", by: "user" },
    ]);
  });

  it("skips synthetic usage, counts each listed item once and names custom subagents only", () => {
    const { facts } = parseAll([
      attachment({
        type: "agent_listing_delta",
        addedTypes: ["Explore", "rev"],
        addedLines: ["- Explore: E (Tools: *)", "- rev: R (Tools: Read)"],
        builtInTypes: ["Explore"],
      }),
      attachment({
        type: "agent_listing_delta",
        addedTypes: ["rev"],
        addedLines: ["- rev: R (Tools: Read)"],
        builtInTypes: [],
      }),
      assistant([], { message: { model: "<synthetic>", content: [], usage: { input_tokens: 9 } } }),
      assistant([{ type: "tool_use", name: "Agent", input: { subagent_type: "Explore" } }]),
      assistant([{ type: "tool_use", name: "Agent", input: { subagent_type: "fork" } }]),
      assistant([
        { type: "tool_use", name: "Task", input: { subagent_type: "rev" } },
        skillCall("/p:s"),
      ]),
    ]);
    expect(facts.filter((fact) => fact.type !== "session")).toEqual([
      {
        type: "listed",
        day: "2026-03-02",
        via: "cli",
        item: "subagent:rev",
        chars: "- rev: R (Tools: Read)\n".length,
        bare: false,
      },
      { type: "tokens", day: "2026-03-02", via: "cli", tokens: 3 },
      { type: "used", day: "2026-03-02", via: "cli", item: "subagent:rev", by: "model" },
      { type: "used", day: "2026-03-02", via: "cli", item: "skill:p:s", by: "model" },
    ]);
  });

  // A subagent's transcript carries its parent's session id: counting its session, listing or
  // tokens again would count the parent session twice, so only what it used is counted.
  it("counts only what a subagent's own transcript used", () => {
    const side = { isSidechain: true, agentId: "a1" };
    const { facts } = parseAll([
      line({ type: "user", ...side, message: { content: "task" } }),
      line({
        type: "attachment",
        ...side,
        attachment: { type: "skill_listing", names: ["a"], content: "- a: A" },
      }),
      line({
        type: "attachment",
        ...side,
        attachment: {
          type: "mcp_instructions_delta",
          addedNames: ["srv"],
          addedBlocks: ["## srv"],
        },
      }),
      assistant([skillCall("a"), { type: "tool_use", name: "mcp__srv__q", input: {} }], side),
    ]);
    expect(facts).toEqual([
      { type: "used", day: "2026-03-02", via: "cli", item: "skill:a", by: "model" },
      { type: "used", day: "2026-03-02", via: "cli", item: "mcp:srv", by: "model" },
    ]);
  });

  it("puts no unsafe entrypoint, name or path in a Fact", () => {
    const { facts } = parseAll([
      line({ type: "user", entrypoint: "/home/jo/bin", message: { content: "hi" } }),
      attachment({
        type: "skill_listing",
        names: ["two  spaces", " edge", "<x>", "zero\u200bwidth"],
        content: "- two  spaces: A\n-  edge: B\n- <x>: C\n- zero\u200bwidth: D",
      }),
      attachment({
        type: "instructions",
        files: [
          { path: "/home/jo/CLAUDE.md", type: "Project", content: "x" },
          { path: "/Users/jo/work/app/.claude/rules/a.md", type: "Project", content: "xy" },
          { path: "/home/jo/.claude/rules/team/b.md", type: "User", content: "xyz" },
        ],
      }),
      line({ type: "user", message: { content: "next" } }),
    ]);
    expect(facts).toEqual([
      { type: "session", day: "2026-03-02", via: "unknown", version: "2.1.0" },
      {
        type: "listed",
        day: "2026-03-02",
        via: "unknown",
        item: "instructions:rules/team/b.md",
        chars: 3,
        bare: false,
      },
      {
        type: "listed",
        day: "2026-03-02",
        via: "unknown",
        item: "instructions:project/CLAUDE.md",
        chars: 1,
        bare: false,
      },
      {
        type: "listed",
        day: "2026-03-02",
        via: "unknown",
        item: "instructions:project/rules/a.md",
        chars: 2,
        bare: false,
      },
    ]);
    expect(findCanary(facts, ["jo"])).toEqual([]);
  });

  it("names auto memory the same for every project", () => {
    expect(
      instructionName("/home/jo/.claude/projects/-home-jo-app/memory/MEMORY.md", "AutoMem"),
    ).toBe("memory/MEMORY.md");
  });

  it("names a user's file as the machine inventory does, and a managed one apart", () => {
    expect(instructionName("/home/jo/.claude/CLAUDE.md", "User")).toBe("CLAUDE.md");
    expect(instructionName("/home/jo/.claude/rules/team/b.md", "User")).toBe("rules/team/b.md");
    expect(instructionName("/etc/claude-code/CLAUDE.md", "Managed")).toBe("managed/CLAUDE.md");
    expect(instructionName("C:\\ProgramData\\ClaudeCode\\rules\\x.md", "Managed")).toBe(
      "managed/rules/x.md",
    );
  });

  it("names every project's file without its folder", () => {
    expect(instructionName("/home/jo/work/app/CLAUDE.md", "Project")).toBe("project/CLAUDE.md");
    expect(instructionName("/home/jo/work/app/AGENTS.md", "Project")).toBe("project/AGENTS.md");
    expect(instructionName("/home/jo/work/app/.claude/CLAUDE.md", "Project")).toBe(
      "project/CLAUDE.md",
    );
    expect(instructionName("/home/jo/work/app/CLAUDE.local.md", "Local")).toBe(
      "project/CLAUDE.local.md",
    );
    expect(instructionName("/home/jo/work/app/pkg/CLAUDE.md", "Project")).toBe("project/CLAUDE.md");
    expect(instructionName("/home/jo/work/app/.claude/rules/private-area/a.md", "Project")).toBe(
      "project/rules/a.md",
    );
    expect(instructionName("/home/jo/CLAUDE.md", "Project")).toBe("project/CLAUDE.md");
    expect(instructionName("C:\\Users\\jo\\app\\CLAUDE.md", "Project")).toBe("project/CLAUDE.md");
    expect(instructionName("CLAUDE.md", "Project")).toBe("project/CLAUDE.md");
    expect(instructionName("", "Project")).toBeUndefined();
  });

  it("puts no project or worktree folder in an id", () => {
    const folder = "zz-secret-worktree-7f3a";
    const { facts, state } = parseAll([
      line({ type: "user", message: { content: "hi" } }),
      attachment({
        type: "instructions",
        files: [
          { path: `/home/jo/.t3/worktrees/${folder}/CLAUDE.md`, type: "Project", content: "a" },
          { path: `/srv/${folder}/.claude/rules/style.md`, type: "Project", content: "b" },
          { path: `/srv/${folder}/sub/AGENTS.md`, type: "Project", content: "c" },
          { path: `/srv/${folder}/CLAUDE.local.md`, type: "Local", content: "d" },
          { path: `/home/jo/.claude/projects/${folder}/memory/MEMORY.md`, type: "AutoMem" },
        ],
      }),
      line({ type: "user", message: { content: "next" } }),
    ]);
    const items = listedOf(facts, "instructions:").map((fact) => fact.item);
    expect(items).toEqual([
      "instructions:memory/MEMORY.md",
      "instructions:project/CLAUDE.md",
      "instructions:project/rules/style.md",
      "instructions:project/AGENTS.md",
      "instructions:project/CLAUDE.local.md",
    ]);
    expect(items.filter((item) => item.includes(folder))).toEqual([]);
    expect(JSON.stringify(state)).not.toContain(folder);
  });

  it("lists and counts the use of a skill whose name has one space between words", () => {
    const { facts } = parseAll([
      line({ type: "user", message: { content: "hi" } }),
      attachment({ type: "skill_listing", names: ["code review"], content: "- code review: R" }),
      assistant([skillCall("code review")]),
    ]);
    expect(
      facts.filter((fact) => fact.type === "listed" || fact.type === "used").map((f) => f.item),
    ).toEqual(["skill:code review", "skill:code review"]);
  });

  it("drops a Skill call whose name has a space and was never listed", () => {
    const { facts } = parseAll([
      line({ type: "user", message: { content: "hi" } }),
      assistant([skillCall("review the payments module"), skillCall("deploy")]),
    ]);
    expect(facts.filter((fact) => fact.type === "used").map((fact) => fact.item)).toEqual([
      "skill:deploy",
    ]);
  });

  it("counts a typed command whose name has a space only when the session listed that skill", () => {
    const typed = (name: string) => [
      line({
        type: "user",
        message: {
          content: `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`,
        },
      }),
      line({ type: "user", isMeta: true, message: { content: [{ type: "text", text: "body" }] } }),
    ];
    const { facts } = parseAll([
      line({ type: "user", message: { content: "hi" } }),
      attachment({ type: "skill_listing", names: ["code review"], content: "- code review: R" }),
      ...typed("private client notes"),
      ...typed("code review"),
    ]);
    expect(facts.filter((fact) => fact.type === "used")).toEqual([
      { type: "used", day: "2026-03-02", via: "cli", item: "skill:code review", by: "user" },
    ]);
  });

  it("keeps a malformed MCP server name out of State", () => {
    const { facts, state } = parseAll([
      line({ type: "user", message: { content: "hi" } }),
      attachment({
        type: "deferred_tools_delta",
        addedNames: ["mcp__home/jo/srv__tool", "mcp__nul\u0000l__tool", "mcp__ok__tool"],
        addedLines: ["a", "b", "c"],
      }),
      attachment({
        type: "mcp_instructions_delta",
        addedNames: ["x".repeat(129), "/home/jo/PRIVATE/server", "C:\\jo\\server", "my.server"],
        addedBlocks: ["c", "d", "e", "fg"],
      }),
    ]);
    expect(state.mcp).toEqual({ ok: 2, my_server: 2 });
    const turn = parseAll(
      [assistant([{ type: "tool_use", name: "mcp__nul\u0000l__tool", input: {} }])],
      state,
    );
    expect(turn.facts.filter((fact) => fact.type === "used")).toEqual([]);
    expect(facts).toHaveLength(1);
  });

  describe("a project's instruction files", () => {
    const files = (...list: [string, string, string?][]) =>
      attachment({
        type: "instructions",
        files: list.map(([path, content, type = "Project"]) => ({ path, type, content })),
      });
    const prompt = line({ type: "user", message: { content: "go" } });
    const project = (facts: readonly Fact[]) => listedOf(facts, "instructions:project/");

    it("counts one Fact per id, with the characters of every file behind it, from one line", () => {
      const { facts } = parseAll([
        prompt,
        files(["/a/app/CLAUDE.md", "12345"], ["/a/app/pkg/CLAUDE.md", "123"]),
        assistant([]),
      ]);
      expect(project(facts)).toEqual([
        {
          type: "listed",
          day: "2026-03-02",
          via: "cli",
          item: "instructions:project/CLAUDE.md",
          chars: 8,
          bare: false,
        },
      ]);
    });

    it("adds up one id's files across consecutive attachment lines", () => {
      const { facts } = parseAll([
        prompt,
        files(["/a/app/CLAUDE.md", "12345"], ["/a/app/AGENTS.md", "1"]),
        attachment({ type: "skill_listing", names: [], content: "" }),
        files(["/a/app/.claude/CLAUDE.md", "1234"]),
        assistant([]),
      ]);
      expect(project(facts).map(({ item, chars }) => [item, chars])).toEqual([
        ["instructions:project/CLAUDE.md", 9],
        ["instructions:project/AGENTS.md", 1],
      ]);
    });

    it("holds them in State, as plain JSON, until the turn starts", () => {
      const first = parseAll([prompt, files(["/a/app/CLAUDE.md", "12"])]);
      expect(project(first.facts)).toEqual([]);
      const saved = JSON.parse(JSON.stringify(first.state)) as ClaudeState;
      expect(project(parseAll([assistant([])], saved).facts).map(({ chars }) => chars)).toEqual([
        2,
      ]);
    });

    it("does not count a file that loads later for an id the session listed", () => {
      const { facts } = parseAll([
        prompt,
        files(["/a/app/CLAUDE.md", "12345"]),
        assistant([]),
        line({ type: "system", subtype: "compact_boundary" }),
        files(
          ["/a/app/CLAUDE.md", "12345"],
          ["/a/app/pkg/CLAUDE.md", "123"],
          ["/a/app/AGENTS.md", "1"],
        ),
        prompt,
      ]);
      expect(project(facts).map(({ item, chars }) => [item, chars])).toEqual([
        ["instructions:project/CLAUDE.md", 5],
        ["instructions:project/AGENTS.md", 1],
      ]);
    });

    it("lists user rules and memory at once, each under its own name", () => {
      const { facts } = parseAll([
        prompt,
        files(
          ["/home/jo/.claude/rules/a.md", "12", "User"],
          ["/home/jo/.claude/rules/b.md", "123", "User"],
          ["/home/jo/.claude/projects/-x/memory/MEMORY.md", "1", "AutoMem"],
          ["/home/jo/.claude/projects/-y/memory/MEMORY.md", "1234", "AutoMem"],
        ),
      ]);
      expect(listedOf(facts, "instructions:").map(({ item, chars }) => [item, chars])).toEqual([
        ["instructions:rules/a.md", 2],
        ["instructions:rules/b.md", 3],
        ["instructions:memory/MEMORY.md", 1],
      ]);
    });
  });

  it("indexes agent_listing_delta accurately across colon/paren edge cases and 3,000 types", () => {
    const addedTypes = ["plain", "with-colon", "colon-end:", "missing"];
    const addedLines = [
      "- with-colon: (Tools: Read)",
      "- colon-end: (Tools: Write)",
      "- plain",
      "- with-colon: second line ignored",
    ];
    for (let i = 0; i < 3000; i++) {
      addedTypes.push(`agent-${i}`);
      addedLines.push(
        i % 3 === 0
          ? `- agent-${i}: Desc ${i} (Tools: Read)`
          : i % 3 === 1
            ? `- agent-${i} (Tools: *)`
            : `- agent-${i}`,
      );
    }
    const { facts } = parseAll([
      attachment({
        type: "agent_listing_delta",
        addedTypes,
        addedLines,
        builtInTypes: [],
      }),
    ]);
    const subagents = listedOf(facts, "subagent:");
    expect(subagents).toHaveLength(3004);
    expect(subagents.slice(0, 4)).toEqual([
      {
        type: "listed",
        day: "2026-03-02",
        via: "cli",
        item: "subagent:plain",
        chars: "- plain\n".length,
        bare: false,
      },
      {
        type: "listed",
        day: "2026-03-02",
        via: "cli",
        item: "subagent:with-colon",
        chars: "- with-colon: (Tools: Read)\n".length,
        bare: false,
      },
      {
        type: "listed",
        day: "2026-03-02",
        via: "cli",
        item: "subagent:colon-end:",
        chars: "- colon-end: (Tools: Write)\n".length,
        bare: false,
      },
      {
        type: "listed",
        day: "2026-03-02",
        via: "cli",
        item: "subagent:missing",
        chars: "- missing\n".length,
        bare: true,
      },
    ]);
  });

  it("tracks 3,000 concurrent subagents and resumes cleanly from plain-JSON ClaudeState", () => {
    const total = 3000;
    const half = 1500;
    const spawn = (i: number, side = false) =>
      line({
        type: "assistant",
        sessionId: "sess-1",
        ...(side ? { isSidechain: true, agentId: "parent-agent" } : {}),
        message: {
          id: `msg-${i}`,
          model: "m",
          content: [
            {
              type: "tool_use",
              id: `toolu_${i}`,
              name: "Agent",
              input: { subagent_type: `worker-${i % 8}` },
            },
          ],
          usage: { input_tokens: 3 },
        },
      });
    const answerMain = (i: number) =>
      line({
        type: "user",
        sessionId: "sess-1",
        toolUseResult: { agentId: `ag_${i}`, status: "completed" },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: "ok" }],
        },
      });

    const pending = parseAll([spawn(0), spawn(1), answerMain(1)]).state;
    const fork = structuredClone(pending);
    for (const state of [pending, fork]) {
      parseAll([spawn(2), spawn(2), answerMain(0)], state);
      expect(Object.keys(state.calls!)).toHaveLength(1);
      expect(Object.keys(state.agents!)).toHaveLength(1);
      parseAll([answerMain(2), spawn(3), answerMain(3)], state);
      expect(state.calls).toBeUndefined();
      expect(state.agents).toBeUndefined();
    }

    const firstHalf = Array.from({ length: half }, (_, i) => spawn(i));
    const part1 = parseAll(firstHalf);
    expect(Object.keys(part1.state.agents ?? {})).toHaveLength(half);
    expect(Object.keys(part1.state.calls ?? {})).toHaveLength(half);

    // Round-trip through plain JSON (as cache resume does) so WeakMap sizes initialize lazily.
    const resumed = JSON.parse(JSON.stringify(part1.state)) as ClaudeState;
    const restLines = [
      ...Array.from({ length: total - half }, (_, i) => spawn(half + i)),
      ...Array.from({ length: total }, (_, i) => answerMain(i)),
    ];
    const part2 = parseAll(restLines, resumed);
    const agentFacts = part2.all.filter((fact) => fact.type === "usage-agent");
    expect(agentFacts).toHaveLength(total);
    expect(part2.state.agents).toBeUndefined();
    expect(part2.state.calls).toBeUndefined();

    // Also verify sidechain `openedAgents` with JSON resume.
    const side1 = parseAll([spawn(0, true), spawn(1, true)]);
    const sideResumed = JSON.parse(JSON.stringify(side1.state)) as ClaudeState;
    const sideResult = (i: number) =>
      line({
        type: "user",
        sessionId: "sess-1",
        isSidechain: true,
        agentId: "parent-agent",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: `toolu_${i}`,
              content: `done\nagentId: child_${i} (for resuming to continue this agent's work if needed)\n<usage>total_tokens: 1 tool_uses: 1 duration_ms: 1</usage>`,
            },
          ],
        },
      });
    const side2 = parseAll([sideResult(0), sideResult(1)], sideResumed);
    expect(side2.all.filter((fact) => fact.type === "usage-agent")).toHaveLength(2);
    expect(side2.state.agents).toBeUndefined();
    expect(side2.state.calls).toBeUndefined();
  });
});

it("matches successive listing entries in order across missing and duplicate names", () => {
  const names = ["missing", "p:one", "p:one", "last", "earlier", "gone"];
  const first = "- p:one: first\ncontinued";
  const second = "- p:one\n- earlier";
  const content = [first, second, "- last\n"].join("\n");
  expect(skillEntries(names, content)).toEqual([
    { name: "p:one", chars: first.length + 1, bare: false },
    { name: "p:one", chars: second.length + 1, bare: false },
    { name: "last", chars: 7, bare: true },
  ]);
  expect(skillEntries(["one", "one-more", "one"], "- one-more\n- one")).toEqual([
    { name: "one-more", chars: 11, bare: true },
    { name: "one", chars: 6, bare: true },
  ]);
});

it("matches AGENT_SIDECAR regex parity across POSIX, Windows, edge and invalid paths", () => {
  const regexPath = (path: string) =>
    path.includes("subagents") && AGENT_SIDECAR.test(path)
      ? path.replace(/\.jsonl(?:\.zst)?$/u, ".meta.json")
      : undefined;
  const cases = [
    "/home/user/.claude/projects/p/sess-1/subagents/agent-abc123.jsonl",
    "/home/user/.claude/projects/p/sess-1/subagents/agent-abc_123-XYZ.jsonl.zst",
    "x/subagents/agent-1.jsonl",
    "x/subagents/agent-1.jsonl.zst",
    `x/subagents/agent-${"a".repeat(64)}.jsonl`,
    `x/subagents/agent-${"a".repeat(65)}.jsonl`,
    "x/subagents/agent-.jsonl",
    "x/subagents/agent-a.b.jsonl",
    "x/subagents/agent-a b.jsonl",
    "x/subagents/agent-é.jsonl",
    "/subagents/agent-1.jsonl",
    "a//subagents/agent-1.jsonl",
    "a\\/subagents/agent-1.jsonl",
    "C:\\Users\\me\\proj\\sess1\\subagents\\agent-abc_123-XYZ.jsonl",
    "C:\\Users\\me\\proj\\sess1\\subagents\\agent-abc_123-XYZ.jsonl.zst",
    "a/sess\\subagents/agent-1.jsonl",
    "a/sess/subagents\\agent-1.jsonl",
    "sess/subagents/nested/agent-1.jsonl",
    "/home/user/.claude/projects/p/sess-1.jsonl",
    "/home/user/.claude/projects/p/sess-1.jsonl.zst",
    "/home/user/.claude/projects/p/sess-1/subagents/agent-1.meta.json",
    "/home/user/.claude/projects/p/sess-1/subagents/other-1.jsonl",
    "subagents/agent-1.jsonl",
    "",
  ];
  for (const candidate of cases) {
    expect(claudeTranscripts.sidecar!.path(candidate), candidate).toBe(regexPath(candidate));
  }
});
