import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findCanary } from "@loadsheet/fixtures";
import { memoryFiles, sha256, type Fact, type TranscriptFormat } from "@loadsheet/kit";
import { readTranscript, type ReadPosition } from "@loadsheet/kit/node";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  codex,
  codexDescription,
  codexListedChars,
  codexTranscripts,
  readCodexConfig,
  type CodexState,
} from "../src/index.ts";
import { readTomlFlags } from "../src/codex-toml.ts";

const FIXTURE = NodePath.join(import.meta.dirname, "fixtures/codex/session.jsonl");
const machine = codex.machine;

/** Runs lines through the format the way readTranscript does, markers included. */
const parseAll = (lines: unknown[], format: TranscriptFormat<CodexState> = codexTranscripts) => {
  const state = format.initial();
  const facts: Fact[] = [];
  for (const value of lines) {
    const line = typeof value === "string" ? value : JSON.stringify(value);
    if (!format.markers.some((marker) => line.includes(marker))) continue;
    facts.push(...format.parse(line, state));
  }
  return { facts, state };
};

const meta = (payload: Record<string, unknown> = {}) => ({
  timestamp: "2026-11-09T23:59:00.000Z",
  type: "session_meta",
  payload: {
    timestamp: "2026-11-09T23:58:59.000Z",
    originator: "codex_cli_rs",
    cli_version: "0.171.0",
    source: "cli",
    ...payload,
  },
});
const developer = (text: string) => ({
  type: "response_item",
  payload: { type: "message", role: "developer", content: [{ type: "input_text", text }] },
});
const user = (text: string) => ({
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
});
const exec = (input: string) => ({
  type: "response_item",
  payload: { type: "custom_tool_call", name: "exec", input },
});
const turn = { type: "turn_context", payload: {} };
/** A task that started in the second `meta()` says the session began, as every real one says when. */
const taskStarted = {
  type: "event_msg",
  payload: { type: "task_started", started_at: Date.parse("2026-11-09T23:58:59.000Z") / 1000 },
};
/** The fragment Codex injects for a `$name` mention. */
const skillMention = (name: string, path = `/home/u/.agents/skills/${name}/SKILL.md`) =>
  user(`<skill>\n<name>${name}</name>\n<path>${path}</path>\nBody\n</skill>`);
const tokenCount = (input_tokens: number, model_context_window?: number) => ({
  type: "event_msg",
  payload: {
    type: "token_count",
    info: { last_token_usage: { input_tokens }, model_context_window },
  },
});

const skillsSection = (lines: string[], roots: string[]) =>
  [
    "<skills_instructions>",
    "## Skills",
    "A skill is a set of local instructions to follow that is stored in a `SKILL.md` file.",
    "### Skill roots",
    ...roots.map((root, index) => `- \`r${index}\` = \`${root}\``),
    "### Available skills",
    ...lines,
    "- 2 additional skills omitted from this bounded skills list.",
    "### How to use skills",
    "- Discovery: The list above is the skills available in this session.",
    "</skills_instructions>",
  ].join("\n");

const skillMd = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nBody.\n`;

/** Turns, hours, tool calls, skill invocations and rate limits are tested on their own. */
const ACTIVITY = new Set(["usage-turn", "usage-hour", "usage-tool", "usage-skill", "usage-limit"]);
const count = (facts: readonly Fact[]) => {
  const out: Record<string, number> = {};
  for (const fact of facts) {
    if (ACTIVITY.has(fact.type)) continue;
    const key = fact.type === "used" ? `used:${fact.by}` : fact.type;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
};

describe("codex listing", () => {
  const reviewPath = "/home/u/.agents/skills/review/SKILL.md";
  const roots = ["/home/u/.agents/skills", "/home/u/.codex/plugins/cache/m/p/1.0.0/skills"];
  const lines = [
    "- review: Reviews a branch. (file: r0/review/SKILL.md)",
    "- p:lint: (file: r1/lint/SKILL.md)",
    "- notes: Keeps notes: one per day. (file: r0/nested/notes/SKILL.md)",
  ];

  it("counts each listed line and its newline, bare when it has no description", () => {
    const { facts } = parseAll([meta(), developer(skillsSection(lines, roots))]);
    expect(facts.filter((fact) => fact.type === "listed")).toEqual([
      {
        type: "listed",
        day: "2026-11-09",
        via: "codex_cli_rs",
        item: "skill:review",
        chars: codexListedChars("review", "Reviews a branch.", "r0/review/SKILL.md"),
        bare: false,
      },
      {
        type: "listed",
        day: "2026-11-09",
        via: "codex_cli_rs",
        item: "skill:p:lint",
        chars: "- p:lint: (file: r1/lint/SKILL.md)\n".length,
        bare: true,
      },
      {
        type: "listed",
        day: "2026-11-09",
        via: "codex_cli_rs",
        item: "skill:notes",
        chars: lines[2]!.length + 1,
        bare: false,
      },
    ]);
  });

  it("gives an installed skill the chars of the line Codex lists for it", async () => {
    const files = memoryFiles({
      "~/.agents/skills/review/SKILL.md": skillMd("review", "Reviews\n  a branch."),
    });
    const [item] = await machine.inventory(files);
    const { facts } = parseAll([meta(), developer(skillsSection([lines[0]!], roots))]);
    expect(item?.chars.listed).toBe(lines[0]!.length + 1);
    expect(facts.find((fact) => fact.type === "listed")).toMatchObject({
      item: item?.id,
      chars: item?.chars.listed,
    });
  });

  it("reads a section only up to its closing tag, and none without one", () => {
    const listedItems = (...messages: string[]) =>
      parseAll([meta(), ...messages.map(developer)])
        .facts.filter((fact) => fact.type === "listed")
        .map((fact) => (fact.type === "listed" ? fact.item : ""));
    expect(
      listedItems(
        `${skillsSection([lines[0]!], roots)}\n- after: example (file: /invented/example/SKILL.md)`,
        "<tools>\n- mcp__docs\n</tools>\n- mcp__after",
      ),
    ).toEqual(["skill:review", "mcp:docs"]);
    expect(
      listedItems(
        skillsSection([lines[0]!], roots).replace("</skills_instructions>", ""),
        "<tools>\n- mcp__docs",
      ),
    ).toEqual([]);
  });

  it("lists no entry whose name is not shaped like a skill's or a server's", () => {
    const listedItems = (...messages: string[]) =>
      parseAll([meta(), ...messages.map(developer)])
        .facts.filter((fact) => fact.type === "listed")
        .map((fact) => (fact.type === "listed" ? fact.item : ""));
    expect(
      listedItems(
        skillsSection(
          [lines[0]!, "- /home/u/PRIVATE/notes: more of a description (file: r0/review/SKILL.md)"],
          roots,
        ),
        "<tools>\nDeferred tool namespaces:\n- mcp__docs: Reads docs.\n- mcp__/home/u/PRIVATE\n</tools>",
      ),
    ).toEqual(["skill:review", "mcp:docs"]);
  });

  it("reads the listing once, from world_state when it comes first", () => {
    const body = skillsSection(lines, roots).replace(
      /^<skills_instructions>|<\/skills_instructions>$/gu,
      "",
    );
    const world = {
      type: "world_state",
      payload: { full: true, state: { host_skills: { body } } },
    };
    const { facts } = parseAll([meta(), world, developer(skillsSection(lines, roots))]);
    expect(facts.filter((fact) => fact.type === "listed")).toHaveLength(3);
  });

  it("infers a model use from a read of a listed SKILL.md, once per turn", () => {
    const { facts } = parseAll([
      meta(),
      developer(skillsSection(lines, roots)),
      turn,
      exec(
        'await tools.exec_command({ cmd: "sed -n 1,200p /home/u/.agents/skills/review/SKILL.md" })',
      ),
      exec("cat /home/u/.agents/skills/review/SKILL.md ~/x/{lint,other}/SKILL.md"),
      exec("cat nested/notes/SKILL.md /elsewhere/unknown/SKILL.md"),
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          input: "/home/u/.agents/skills/review/SKILL.md",
        },
      },
      turn,
      exec("cat /home/u/.agents/skills/review/SKILL.md"),
    ]);
    expect(
      facts.flatMap((fact) => (fact.type === "used" ? [`${fact.item} ${fact.by}`] : [])),
    ).toEqual([
      "skill:review model",
      "skill:p:lint model",
      "skill:notes model",
      "skill:review model",
    ]);
  });

  it("counts no use for a search, listing, count or diff that names a SKILL.md", () => {
    const review = reviewPath;
    const call = (name: string, cmd: unknown) => ({
      type: "response_item",
      payload: { type: "function_call", name, arguments: JSON.stringify(cmd) },
    });
    const used = (calls: object[]) =>
      parseAll([meta(), developer(skillsSection(lines, roots)), turn, ...calls]).facts.flatMap(
        (fact) => (fact.type === "used" ? [fact.item] : []),
      );
    expect(
      used([
        exec(`rg -n "description:" ${review} ~/x/lint/SKILL.md`),
        exec(`ls -la ${review}; wc -c ${review} && git diff -- ${review}`),
        call("exec_command", { cmd: `grep -l review ${review} | head` }),
        exec(`await tools.exec_command({cmd:"rg -n x ${review}"})`),
      ]),
    ).toEqual([]);
    expect(used([exec(`rg -n x ${review} && sed -n '1,120p' ${review}`)])).toEqual([
      "skill:review",
    ]);
    expect(used([call("exec_command", { cmd: ["bash", "-lc", `cat ${review}`] })])).toEqual([
      "skill:review",
    ]);
    expect(used([call("read_file", { path: review })])).toEqual(["skill:review"]);
    expect(used([call("shell", { command: ["sed", "-n", "1,80p", review] })])).toEqual([
      "skill:review",
    ]);
    expect(used([call("shell", { command: ["rg", "-n", "x", review] })])).toEqual([]);
    expect(
      used([exec(`await tools.exec_command({ cmd: "awk 'NR <= 2 { print }' ${review}" })`)]),
    ).toEqual(["skill:review"]);
  });

  it.each([
    ["static template", "await tools.exec_command({ cmd: `cat PATH` })", true],
    [
      "multiline template after another argument",
      'await tools.exec_command({ workdir: "/tmp", cmd: `rg -n x PATH\ncat PATH` })',
      true,
    ],
    ["template search", "await tools.exec_command({ cmd: `rg -n x PATH` })", false],
    ["interpolated template", "await tools.exec_command({ cmd: `${reader} PATH` })", false],
    [
      "quoted call text",
      'const note = "tools.exec_command({ cmd: `cat PATH` })"; await tools.exec_command({ cmd: "ls PATH" })',
      false,
    ],
    [
      "unrelated command property",
      'const note = { cmd: `cat PATH` }; await tools.exec_command({ cmd: "ls PATH" })',
      false,
    ],
  ])("attributes code-mode SKILL.md reads correctly for %s", (_label, code, expected) => {
    const { facts } = parseAll([
      meta(),
      developer(skillsSection(lines, roots)),
      turn,
      exec(code.replaceAll("PATH", reviewPath)),
    ]);
    const count = expected ? 1 : 0;
    expect(facts.filter((fact) => fact.type === "used")).toHaveLength(count);
    expect(facts.filter((fact) => fact.type === "usage-skill")).toHaveLength(count);
  });

  it.each([
    ["quoted awk comparison", { cmd: `awk 'NR <= 120 { print }' ${reviewPath}` }, true],
    ["quoted sed separators", { cmd: `sed -n '1,20p;30,40p' ${reviewPath}` }, true],
    [
      "wrapped quoted sed script",
      { cmd: ["bash", "-lc", `sed -n '/"x"/p;1p' ${reviewPath}`] },
      true,
    ],
    ["escaped argv script", { command: ["sed", "-n", '/"description"/p', reviewPath] }, true],
    ["quoted fake command", { cmd: `echo 'ignore; cat ${reviewPath}'` }, false],
    ["here-document output", { cmd: `cat <<'EOF' > ${reviewPath}\ncat ${reviewPath}\nEOF` }, false],
    ["append output", { cmd: `cat other.md >>"${reviewPath}"` }, false],
    ["input redirection", { cmd: `cat <${reviewPath} > other.md` }, true],
  ])("attributes SKILL.md reads correctly for %s", (_label, args, expected) => {
    const { facts } = parseAll([
      meta(),
      developer(skillsSection(lines, roots)),
      turn,
      {
        type: "response_item",
        payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify(args) },
      },
    ]);
    const count = expected ? 1 : 0;
    expect(facts.filter((fact) => fact.type === "used")).toHaveLength(count);
    expect(facts.filter((fact) => fact.type === "usage-skill")).toHaveLength(count);
  });

  it("counts a `<skill>` message as the user's use, and no model use of it in that turn", () => {
    const { facts } = parseAll([
      meta(),
      developer(skillsSection(lines, roots)),
      turn,
      skillMention("review"),
      exec("cat /home/u/.agents/skills/review/SKILL.md"),
    ]);
    expect(facts.filter((fact) => fact.type === "used")).toEqual([
      { type: "used", day: "2026-11-09", via: "codex_cli_rs", item: "skill:review", by: "user" },
    ]);
  });

  it("counts each skill invocation under the session's project and thread", () => {
    const { facts } = parseAll([
      meta({ git: { repository_url: "https://github.com/acme/web.git" } }),
      developer(skillsSection(lines, roots)),
      turn,
      skillMention("review"),
      developer("<tools>\nDeferred tool namespaces:\n- mcp__linear\n</tools>"),
      exec("cat nested/notes/SKILL.md; await tools.mcp__linear__list_issues({});"),
    ]);
    expect(facts.flatMap((fact) => (fact.type === "used" ? [fact.item] : []))).toEqual([
      "skill:review",
      "skill:notes",
      "mcp:linear",
    ]);
    const at = { day: "2026-11-09", via: "codex_cli_rs", project: "acme/web", thread: "main" };
    expect(facts.filter((fact) => fact.type === "usage-skill")).toEqual([
      { type: "usage-skill", ...at, item: "skill:review" },
      { type: "usage-skill", ...at, item: "skill:notes" },
    ]);
  });

  it("counts only a whole `<skill>` fragment whose name is a skill name", () => {
    const { facts } = parseAll([
      meta(),
      turn,
      skillMention("/home/x/private"),
      user("<skill>\n<name>review</name>\nwhat the user typed"),
      skillMention("review"),
      skillMention("team's-review"),
    ]);
    expect(facts.flatMap((fact) => (fact.type === "used" ? [fact.item] : []))).toEqual([
      "skill:review",
      "skill:team's-review",
    ]);
  });

  it("matches an absolute SKILL.md path by its root only, a relative one by suffix too", () => {
    const { facts } = parseAll([
      meta(),
      developer(skillsSection(lines, roots)),
      turn,
      exec("cat /other/review/SKILL.md"),
      turn,
      exec("cat review/SKILL.md"),
    ]);
    expect(facts.flatMap((fact) => (fact.type === "used" ? [fact.item] : []))).toEqual([
      "skill:review",
    ]);
  });

  it("keeps a skill's path in its root out of State, as a hash", () => {
    const { facts, state } = parseAll([
      meta(),
      developer(skillsSection(lines, roots)),
      turn,
      exec("cat nested/notes/SKILL.md"),
    ]);
    expect(facts.some((fact) => fact.type === "used" && fact.item === "skill:notes")).toBe(true);
    expect(JSON.stringify(state)).not.toContain("nested");
  });
});

describe("codex sessions", () => {
  it("emits the session once, from the first session_meta, with its UTC day", () => {
    const { facts } = parseAll([
      meta({ timestamp: "2026-11-10T01:00:00+02:00" }),
      meta({ originator: "other" }),
    ]);
    expect(facts).toEqual([
      { type: "session", day: "2026-11-09", via: "codex_cli_rs", version: "0.171.0" },
      {
        type: "usage-session",
        day: "2026-11-09",
        via: "codex_cli_rs",
        project: "unknown",
        thread: "main",
      },
    ]);
  });

  it("falls back to the source for via, and to subagent", () => {
    const via = (payload: Record<string, unknown>) =>
      parseAll([meta({ originator: undefined, ...payload })]).facts[0];
    expect(via({ source: "exec" })).toMatchObject({ via: "exec" });
    expect(via({ source: { subagent: { thread_spawn: {} } } })).toMatchObject({ via: "subagent" });
  });

  it("keeps an originator or version only when it is a short identifier", () => {
    const session = (payload: Record<string, unknown>) => parseAll([meta(payload)]).facts[0];
    expect(session({ originator: "T3 Code" })).toMatchObject({ via: "T3 Code" });
    expect(session({ originator: "/home/u/private", cli_version: "1.0 /home/u" })).toEqual({
      type: "session",
      day: "2026-11-09",
      via: "cli",
    });
    expect(session({ originator: "x".repeat(65), source: "/home/u" })).toMatchObject({
      via: "unknown",
    });
  });

  describe("AGENTS.md", () => {
    const folder = "/work/zebra-orchard-42";
    const fragment = (header: string, text: string) =>
      user(`# AGENTS.md instructions${header}\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`);
    const world = (text: string, directory?: string) => ({
      type: "world_state",
      payload: { full: true, state: { agents_md: { text, ...(directory ? { directory } : {}) } } },
    });
    const instructions = (lines: object[]) =>
      parseAll([meta(), ...lines]).facts.flatMap((fact) =>
        fact.type === "listed" ? [[fact.item, fact.chars, fact.bare]] : [],
      );
    const both = "Mine.\n\n--- project-doc ---\n\nRoot doc.\n\nNested doc.";
    const mine = ["instructions:~/.codex/AGENTS.md", 5, false];
    const project = ["instructions:project/AGENTS.md", "Root doc.\n\nNested doc.".length, false];

    it("counts the user's part and the project's part of a `for <dir>` fragment", () => {
      expect(instructions([fragment(` for ${folder}`, both)])).toEqual([mine, project]);
      expect(instructions([world(both, folder)])).toEqual([mine, project]);
    });

    it("counts only the project's part when a `for <dir>` fragment has no separator", () => {
      const only = ["instructions:project/AGENTS.md", "Only the project's.".length, false];
      expect(instructions([fragment(` for ${folder}`, "Only the project's.")])).toEqual([only]);
      expect(instructions([world("Only the project's.", folder)])).toEqual([only]);
    });

    it("counts all of a bare fragment as the user's", () => {
      expect(instructions([fragment("", "Mine.")])).toEqual([mine]);
      expect(instructions([world("Mine.")])).toEqual([mine]);
    });

    it("emits nothing for an empty part", () => {
      expect(
        instructions([fragment(` for ${folder}`, "\n\n--- project-doc ---\n\nRoot doc.")]),
      ).toEqual([["instructions:project/AGENTS.md", 9, false]]);
      expect(
        instructions([fragment(` for ${folder}`, "Mine.\n\n--- project-doc ---\n\n")]),
      ).toEqual([mine]);
    });

    it("reads the first fragment of a session only", () => {
      expect(
        instructions([
          world(both, folder),
          fragment(` for ${folder}`, both),
          turn,
          fragment(" for /other", "Other doc."),
        ]),
      ).toEqual([mine, project]);
    });

    it("keeps a fork's copied fragment, once", () => {
      const facts = parseAll([
        meta({ forked_from_id: "parent" }),
        fragment(` for ${folder}`, both),
        taskStarted,
        turn,
        fragment(` for ${folder}`, both),
      ]).facts;
      expect(count(facts)).toEqual({ session: 1, "usage-session": 1, listed: 2 });
    });

    it("keeps the header's folder out of every Fact", () => {
      const facts = [
        world(both, folder),
        world("Only the project's.", folder),
        fragment(` for ${folder}`, both),
        fragment(` for ${folder}`, "Only the project's."),
      ].flatMap((line) => parseAll([meta(), line]).facts);
      expect(facts.filter((fact) => fact.type === "listed")).toHaveLength(6);
      expect(JSON.stringify(facts)).not.toContain("zebra-orchard");
      expect(JSON.stringify(facts)).not.toContain("/work");
    });
  });

  it("lists MCP servers from the deferred namespaces and finds their uses in tool calls", () => {
    const { facts } = parseAll([
      meta(),
      developer(
        "<tools>\nDeferred tool namespaces:\n- mcp__exe_cutor: # Executor\n- mcp__exe\n- clock\n</tools>",
      ),
      turn,
      exec("await tools.mcp__exe_cutor__search({}); await tools.mcp__exe_cutor__call({});"),
      {
        type: "response_item",
        payload: { type: "function_call", name: "ping", namespace: "mcp__exe", arguments: "{}" },
      },
      exec("tools.mcp__unlisted__x()"),
    ]);
    expect(
      facts.filter(
        (fact) =>
          fact.type !== "session" && fact.type !== "usage-session" && !ACTIVITY.has(fact.type),
      ),
    ).toEqual([
      {
        type: "listed",
        day: "2026-11-09",
        via: "codex_cli_rs",
        item: "mcp:exe_cutor",
        chars: 29,
        bare: false,
      },
      {
        type: "listed",
        day: "2026-11-09",
        via: "codex_cli_rs",
        item: "mcp:exe",
        chars: 11,
        bare: false,
      },
      { type: "used", day: "2026-11-09", via: "codex_cli_rs", item: "mcp:exe_cutor", by: "model" },
      { type: "used", day: "2026-11-09", via: "codex_cli_rs", item: "mcp:exe", by: "model" },
    ]);
  });

  it("does not count an `mcp__` name in a shell command as a use", () => {
    const shell = (name: string, cmd: string) => ({
      type: "response_item",
      payload: { type: "function_call", name, arguments: JSON.stringify({ cmd }) },
    });
    const { facts } = parseAll([
      meta(),
      developer("<tools>\nDeferred tool namespaces:\n- mcp__search\n</tools>"),
      turn,
      shell("exec_command", "echo mcp__search__lookup"),
      shell("shell", "grep -r mcp__search__lookup ."),
    ]);
    expect(facts.filter((fact) => fact.type === "used")).toEqual([]);
  });

  it("skips the history a fork copied until its own first task, but keeps its listing", () => {
    const { facts } = parseAll([
      meta({ forked_from_id: "parent" }),
      meta({ originator: "parent" }),
      developer(skillsSection(["- a: A. (file: r0/a/SKILL.md)"], ["/s"])),
      turn,
      skillMention("a"),
      exec("cat /s/a/SKILL.md"),
      tokenCount(900),
      taskStarted,
      turn,
      exec("cat /s/a/SKILL.md"),
      tokenCount(1000),
    ]);
    expect(count(facts)).toEqual({
      session: 1,
      "usage-session": 1,
      listed: 1,
      "used:model": 1,
      tokens: 1,
    });
    expect(facts.find((fact) => fact.type === "tokens")).toMatchObject({ tokens: 1000 });
  });

  it("skips a fork's copied task_started, which started before the fork", () => {
    // The fork began at 23:58:59.000Z; `started_at` is in whole seconds.
    const startedAt = (iso: string) => ({
      type: "event_msg",
      payload: { type: "task_started", started_at: Math.floor(Date.parse(iso) / 1000) },
    });
    const { facts } = parseAll([
      meta({ forked_from_id: "parent", source: { subagent: { thread_spawn: {} } } }),
      meta({ originator: "parent" }),
      developer(skillsSection(["- a: A. (file: r0/a/SKILL.md)"], ["/s"])),
      { type: "event_msg", payload: { type: "task_started" } },
      tokenCount(800),
      startedAt("2026-11-09T23:50:00.000Z"),
      turn,
      skillMention("a", "/s/a/SKILL.md"),
      exec("cat /s/a/SKILL.md"),
      tokenCount(900),
      startedAt("2026-11-09T23:58:59.000Z"),
      turn,
      exec("cat /s/a/SKILL.md"),
      tokenCount(1000),
    ]);
    expect(count(facts)).toEqual({
      session: 1,
      "usage-session": 1,
      listed: 1,
      "used:model": 1,
      tokens: 1,
    });
    expect(facts.find((fact) => fact.type === "tokens")).toMatchObject({ tokens: 1000 });
  });
  it("reads the model's context window from the first token count", () => {
    const { facts } = parseAll([
      meta(),
      taskStarted,
      turn,
      tokenCount(900, 258_400),
      tokenCount(1000, 400_000),
    ]);
    expect(facts.filter((fact) => fact.type === "window")).toEqual([
      { type: "window", day: "2026-11-09", via: "codex_cli_rs", tokens: 258_400 },
    ]);
    expect(
      parseAll([meta(), taskStarted, turn, tokenCount(900)]).facts.map((f) => f.type),
    ).not.toContain("window");
  });
});

describe("codex fixture", () => {
  // Counted by hand from fixtures/codex/session.jsonl: a T3 Code session of Codex 0.167.0 that
  // lists 134 skills (19,526 chars, 56 of them a plugin's), loads 6,586 chars of the user's AGENTS.md
  // and 3,627 of project docs after it, lists two MCP namespaces (28 and 15 chars), starts with 20,326 input
  // tokens, and reads four listed SKILL.md files in three exec calls. No `<skill>` message.
  const hand = {
    session: { type: "session", day: "2026-11-09", via: "T3 Code", version: "0.167.0" },
    skills: 134,
    skillChars: 19_526,
    instructions: {
      "instructions:~/.codex/AGENTS.md": 6586,
      "instructions:project/AGENTS.md": 3627,
    },
    mcp: { "mcp:executor": 28, "mcp:t3_code": 15 },
    tokens: 20_326,
    used: [
      "skill:skill-3",
      "skill:skill-119",
      "skill:plugin-1:skill-107",
      "skill:plugin-1:skill-96",
    ],
  };

  const readFixture = async () => {
    const result = await readTranscript(FIXTURE, codexTranscripts);
    expect(result).not.toBeNull();
    return result!;
  };

  it("parses to the Facts counted by hand", async () => {
    const { records, skippedLines } = await readFixture();
    const listed = records.filter((fact) => fact.type === "listed");
    const skills = listed.filter((fact) => fact.item.startsWith("skill:"));
    expect(skippedLines).toBe(0);
    expect(records[0]).toEqual(hand.session);
    expect(count(records)).toEqual({
      session: 1,
      "usage-session": 1,
      "usage-spoke": 1,
      listed: 138,
      tokens: 1,
      "usage-tokens": 5,
      "used:model": 4,
    });
    // Five requests whose steps add up to the last running totals: 127,613 input tokens, 79,488
    // of them cached, 521 output, 72 of them reasoning. The fixture's model and folder are canary text.
    const usage = records.flatMap((fact) => (fact.type === "usage-tokens" ? [fact] : []));
    const total = (key: "input" | "cacheRead" | "cacheWrite" | "output" | "reasoning") =>
      usage.reduce((sum, fact) => sum + fact[key], 0);
    expect([total("input"), total("cacheRead"), total("cacheWrite")]).toEqual([
      127_613 - 79_488,
      79_488,
      0,
    ]);
    expect([total("output"), total("reasoning")]).toEqual([521, 72]);
    expect(
      usage.every(
        (fact) => fact.model === "unknown" && fact.project === "unknown" && fact.thread === "main",
      ),
    ).toBe(true);
    expect(skills).toHaveLength(hand.skills);
    expect(skills.reduce((sum, fact) => sum + fact.chars, 0)).toBe(hand.skillChars);
    expect(skills.every((fact) => !fact.bare)).toBe(true);
    expect(
      Object.fromEntries(
        listed
          .filter((fact) => fact.item.startsWith("instructions:"))
          .map((fact) => [fact.item, fact.chars]),
      ),
    ).toEqual(hand.instructions);
    expect(
      Object.fromEntries(
        listed
          .filter((fact) => fact.item.startsWith("mcp:"))
          .map((fact) => [fact.item, fact.chars]),
      ),
    ).toEqual(hand.mcp);
    expect(records.find((fact) => fact.type === "tokens")).toMatchObject({ tokens: hand.tokens });
    expect(records.flatMap((fact) => (fact.type === "used" ? [fact.item] : []))).toEqual(hand.used);
    expect(records.some((fact) => fact.type === "used" && fact.by === "user")).toBe(false);
  });

  it("keeps the fixture's text, paths and names out of the Facts and the final State", async () => {
    const { records, position } = await readFixture();
    expect(findCanary(records, ["dir-", "file-", "SKILL.md"])).toEqual([]);
    expect(findCanary(position.state, ["/", "~", "dir-", "file-"])).toEqual([]);
  });

  it("catches a format that keeps text in its State", async () => {
    const leaky: TranscriptFormat<CodexState & { last?: string }> = {
      ...codexTranscripts,
      parse(line, state) {
        state.last = line;
        return codexTranscripts.parse(line, state);
      },
    };
    const result = await readTranscript(FIXTURE, leaky);
    expect(findCanary(result!.position.state).length).toBeGreaterThan(0);
  });

  describe("read in two parts", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-codex-"));
    });
    afterEach(async () => {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    });

    it("gives the same Facts as one read when it resumes from the saved position", async () => {
      const content = await NodeFSP.readFile(FIXTURE);
      const whole = await readFixture();
      // Split after the first exec call, mid-session, between a listing and the later uses.
      const lines = content.toString("utf8").split("\n");
      const split = Buffer.byteLength(lines.slice(0, 24).join("\n") + "\n");
      const path = NodePath.join(dir, "rollout.jsonl");
      await NodeFSP.writeFile(path, content.subarray(0, split));
      const first = await readTranscript(path, codexTranscripts);
      await NodeFSP.appendFile(path, content.subarray(split));
      const saved = JSON.parse(JSON.stringify(first!.position)) as ReadPosition;
      const second = await readTranscript(path, codexTranscripts, saved);
      expect(second!.resumed).toBe(true);
      expect(first!.records.length).toBeGreaterThan(0);
      expect(second!.records.length).toBeGreaterThan(0);
      expect([...first!.records, ...second!.records]).toEqual(whole.records);
      expect(second!.position).toEqual(whole.position);
    });
  });
});

describe("codex machine", () => {
  const place = { home: "/home/u", env: {} };

  it("finds its home, sources and transcripts, moved by CODEX_HOME", () => {
    expect(machine.home(place)).toBe("/home/u/.codex");
    expect(machine.roots(place)).toEqual([
      "/home/u/.codex/sessions",
      "/home/u/.codex/archived_sessions",
    ]);
    const moved = { home: "/home/u", env: { CODEX_HOME: "/data/codex/" } };
    expect(machine.home(moved)).toBe("/data/codex");
    expect(machine.sources(moved)).toEqual([
      "/data/codex/skills",
      "/home/u/.agents/skills",
      "/data/codex/AGENTS.override.md",
      "/data/codex/AGENTS.md",
      "/data/codex/config.toml",
      "/home/u/.agents/.skill-lock.json",
    ]);
  });

  it("takes a relative CODEX_HOME under the working directory, as Codex does", () => {
    const at = (cwd: string | undefined, value: string) =>
      machine.home({ home: "/home/u", env: { CODEX_HOME: value }, ...(cwd ? { cwd } : {}) });
    expect(at("/home/u", ".")).toBe("/home/u");
    expect(at("/home/u/work", "./state/codex/")).toBe("/home/u/work/state/codex");
    expect(at("/home/u/work", "../codex")).toBe("/home/u/codex");
    expect(at("/home/u/work", "/data/codex")).toBe("/data/codex");
    expect(at(undefined, "codex")).toBe("/home/u/codex");
  });

  const config = [
    'model = "gpt-5"',
    'api_key = "sk-SECRET-KEY"',
    "",
    "[mcp_servers.docs]",
    'command = "npx"',
    'args = ["-y", "docs-mcp", "--token", "SECRET-ARG"]',
    "",
    "[mcp_servers.docs.env]",
    'DOCS_TOKEN = "SECRET-ENV"',
    "enabled = false",
    "",
    '[mcp_servers."off-server"]',
    'url = "https://SECRET-HOST.example/mcp"',
    "enabled = false",
    "",
    "[mcp_servers]",
    'inline = { command = "SECRET-CMD", env = { KEY = "SECRET-INLINE" } }',
    "",
    'description = """',
    "[mcp_servers.fake]",
    '"""',
    "",
    '[plugins."kit@market"]',
    "enabled = true",
    "",
    '[plugins."off@market"]',
    "enabled = false",
  ].join("\n");

  const files = memoryFiles({
    "~/.codex/config.toml": config,
    "~/.codex/AGENTS.md": "\n  Be brief.  \n",
    "~/.codex/skills/mine/SKILL.md": skillMd("mine", "Mine."),
    "~/.codex/skills/.system/imagegen/SKILL.md": skillMd("imagegen", "Makes images."),
    "~/.codex/skills/.system/hidden/SKILL.md": skillMd("hidden", "Hidden."),
    "~/.codex/skills/.system/hidden/agents/openai.yaml":
      "policy:\n  allow_implicit_invocation: false\n",
    "~/.codex/skills/.cache/x/SKILL.md": skillMd("x", "In a hidden folder."),
    "~/.agents/skills/shared/SKILL.md": skillMd("shared", "Shared\n   across agents."),
    "~/.agents/skills/nodesc/SKILL.md": "---\nname: nodesc\n---\nBody.\n",
    "~/.codex/plugins/cache/market/kit/1.2.0/.codex-plugin/plugin.json": '{"name":"kit"}',
    "~/.codex/plugins/cache/market/kit/1.2.0/skills/lint/SKILL.md": skillMd("lint", "Old."),
    "~/.codex/plugins/cache/market/kit/1.10.0/.codex-plugin/plugin.json": '{"name":"kit"}',
    "~/.codex/plugins/cache/market/kit/1.10.0/skills/lint/SKILL.md": skillMd("lint", "Lints."),
    "~/.codex/plugins/cache/market/off/1.0.0/skills/nope/SKILL.md": skillMd("nope", "Off."),
  });

  it("batches skill reads and reports invalid skills in source order", async () => {
    const names = Array.from({ length: 65 }, (_, i) => `s${String(i).padStart(2, "0")}`);
    const invalid = "---\nname: x\ndescription: [Use when\n  bad: : indent\n---\nBody\n";
    const source = memoryFiles(
      Object.fromEntries(
        names.map((name, i) => [
          `~/.codex/skills/${name}/SKILL.md`,
          i < 2 ? invalid : skillMd(name, name),
        ]),
      ),
    );
    let active = 0;
    let peak = 0;
    const rejected: string[] = [];
    const items = await machine.inventory(
      {
        ...source,
        async text(path) {
          if (!path.endsWith("SKILL.md")) return source.text(path);
          peak = Math.max(peak, ++active);
          if (path === source.paths[0]) await new Promise((resolve) => setTimeout(resolve, 5));
          const text = await source.text(path);
          active--;
          return text;
        },
      },
      undefined,
      (id) => rejected.push(id),
    );
    expect(peak).toBe(32);
    expect(rejected).toEqual(["skill:s00", "skill:s01"]);
    expect(items.map((item) => item.ref.name)).toEqual(names.slice(2));
  });

  it("reads skills, plugin skills, AGENTS.md and MCP servers", async () => {
    const items = await machine.inventory(files);
    const summary = items.map((item) => [
      item.id,
      item.scope,
      item.managedBy,
      item.path,
      item.chars.listed,
      item.modelInvocable,
    ]);
    expect(summary).toEqual([
      [
        "skill:mine",
        "user",
        "hand",
        "~/.codex/skills/mine",
        codexListedChars("mine", "Mine.", "r0/mine/SKILL.md"),
        true,
      ],
      [
        "skill:shared",
        "user",
        "hand",
        "~/.agents/skills/shared",
        codexListedChars("shared", "Shared across agents.", "r1/shared/SKILL.md"),
        true,
      ],
      ["skill:hidden", "user", "hand", "~/.codex/skills/.system/hidden", 0, false],
      [
        "skill:imagegen",
        "user",
        "hand",
        "~/.codex/skills/.system/imagegen",
        codexListedChars("imagegen", "Makes images.", "r2/imagegen/SKILL.md"),
        true,
      ],
      [
        "skill:kit:lint",
        "plugin",
        "plugin",
        "~/.codex/plugins/cache/market/kit/1.10.0/skills/lint",
        codexListedChars("kit:lint", "Lints.", "r3/lint/SKILL.md"),
        true,
      ],
      [
        "instructions:~/.codex/AGENTS.md",
        "user",
        "hand",
        "~/.codex/AGENTS.md",
        "Be brief.".length,
        true,
      ],
      ["mcp:docs", "user", "hand", "~/.codex/config.toml", "- mcp__docs\n".length, true],
      ["mcp:inline", "user", "hand", "~/.codex/config.toml", "- mcp__inline\n".length, true],
    ]);
    const described = Object.fromEntries(
      items
        .filter((item) => item.description !== undefined)
        .map((item) => [item.id, item.description]),
    );
    expect(described).toMatchObject({
      "skill:mine": "Mine.",
      "skill:imagegen": "Makes images.",
      "skill:kit:lint": "Lints.",
    });
    expect(Object.keys(described).every((id) => id.startsWith("skill:"))).toBe(true);
  });

  it("says what installed a skill, from fleetrc's manifest and the skills CLI's lock", async () => {
    const items = await machine.inventory(
      memoryFiles({
        "~/.agents/.skill-lock.json": JSON.stringify({
          version: 3,
          skills: { locked: { source: "acme/skills", sourceType: "github" } },
        }),
        "~/.agents/skills/.fleetrc-manifest.json": JSON.stringify({
          version: 1,
          links: { linked: { target: "/home/u/.agents/skills/linked", source: "onmax-skills" } },
        }),
        "~/.agents/skills/linked/SKILL.md": skillMd("linked", "Linked."),
        "~/.agents/skills/locked/SKILL.md": skillMd("locked", "Locked."),
        "~/.codex/skills/mine/SKILL.md": skillMd("mine", "Mine."),
        "~/.codex/plugins/cache/market/kit/1.0.0/skills/lint/SKILL.md": skillMd("lint", "Lints."),
        "~/.codex/config.toml": '[plugins."kit@market"]\nenabled = true\n',
      }),
    );
    expect(items.map((item) => [item.id, item.managedBy, item.pack])).toEqual([
      ["skill:mine", "hand", undefined],
      ["skill:linked", "fleetrc", "onmax-skills"],
      ["skill:locked", "skills", "acme/skills"],
      ["skill:kit:lint", "plugin", "kit"],
    ]);
  });

  it("keeps config.toml's values out of every Item", async () => {
    const items = await machine.inventory(files);
    expect(findCanary(items, ["SECRET", "npx", "gpt-5", "fake"])).toEqual([]);
  });

  it("reads only table names and enabled from config.toml", () => {
    const { mcpServers, plugins } = readCodexConfig(config);
    expect([...mcpServers]).toEqual([
      ["docs", true],
      ["off-server", false],
      ["inline", true],
    ]);
    expect([...plugins]).toEqual([
      ["kit@market", true],
      ["off@market", false],
    ]);
  });

  it("reads enabled only from the server's own table fields", () => {
    const { mcpServers } = readCodexConfig(
      [
        "[mcp_servers]",
        'nested_only.command = "node"',
        'with_args = { command = "node", args = ["--message enabled = false", ", }"] }',
        'with_env = { command = "node", env = { enabled = "false" } }',
        'off = { command = "node", args = ["a,b"], "enabled" = false }',
        'commented = { command = "node" } # , enabled = false',
        "[mcp_servers.nested.env]",
        'enabled = "false"',
        "[mcp_servers.nested]",
        'command = "node"',
        "[mcp_servers.nested_only.env]",
        'LOG_LEVEL = "info"',
      ].join("\n"),
    );
    expect([...mcpServers]).toEqual([
      ["with_args", true],
      ["with_env", true],
      ["off", false],
      ["commented", true],
      ["nested", true],
      ["nested_only", true],
    ]);
  });

  it("keeps a skill installed in two roots as two Items", async () => {
    const items = await machine.inventory(
      memoryFiles({
        "~/.codex/skills/review/SKILL.md": skillMd("review", "Reviews."),
        "~/.agents/skills/review/SKILL.md": skillMd("review", "Reviews."),
      }),
    );
    expect(items.map((item) => [item.id, item.path])).toEqual([
      ["skill:review", "~/.codex/skills/review"],
      ["skill:review", "~/.agents/skills/review"],
    ]);
  });

  it("lists nothing for a skill `[[skills.config]]` turns off, by name or by path", async () => {
    const items = await machine.inventory(
      memoryFiles({
        "~/.agents/skills/other/SKILL.md": skillMd("other", "Other."),
        "~/.codex/config.toml": [
          "[[skills.config]]",
          'name = "kit:lint"',
          "enabled = false",
          "",
          "[[skills.config]]",
          "path = '/home/u/.agents/skills/shared/SKILL.md'",
          "enabled = false",
          "",
          "[[skills.config]]",
          "path = '/work/project/.agents/skills/other/SKILL.md'",
          "enabled = false",
          "",
          "[[skills.config]]",
          'name = "mine"',
          "enabled = false",
          "[[skills.config]]",
          'name = "mine"',
          "enabled = true",
          "",
          '[plugins."kit@market"]',
          "enabled = true",
        ].join("\n"),
        "~/.codex/skills/mine/SKILL.md": skillMd("mine", "Mine."),
        "~/.agents/skills/shared/SKILL.md": skillMd("shared", "Shared."),
        "~/.codex/plugins/cache/market/kit/1.0.0/skills/lint/SKILL.md": skillMd("lint", "Lints."),
      }),
      { home: "/home/u", env: {} },
    );
    expect(items.map((item) => [item.id, item.chars.listed > 0, item.modelInvocable])).toEqual([
      ["skill:mine", true, true],
      // The project's skill of the same folder names is another file.
      ["skill:other", true, true],
      ["skill:shared", false, false],
      ["skill:kit:lint", false, false],
    ]);
    expect(JSON.stringify(items)).not.toContain("/home/u");
  });

  it("lets the last matching name or path rule win across dual [[skills.config]] selectors", async () => {
    const items = await machine.inventory(
      memoryFiles({
        "~/.codex/config.toml": [
          // a: name false -> path true => enabled
          "[[skills.config]]",
          'name = "a"',
          "enabled = false",
          "[[skills.config]]",
          'path = "/home/u/.agents/skills/a/SKILL.md"',
          "enabled = true",
          // b: path false -> name true => enabled
          "[[skills.config]]",
          'path = "/home/u/.agents/skills/b/SKILL.md"',
          "enabled = false",
          "[[skills.config]]",
          'name = "b"',
          "enabled = true",
          // c: name true -> path false => disabled
          "[[skills.config]]",
          'name = "c"',
          "enabled = true",
          "[[skills.config]]",
          'path = "~/.agents/skills/c/SKILL.md"',
          "enabled = false",
          // d: path true -> name false => disabled
          "[[skills.config]]",
          'path = "/home/u/.agents/skills/d/SKILL.md"',
          "enabled = true",
          "[[skills.config]]",
          'name = "d"',
          "enabled = false",
          // e: tilde path false -> absolute path true => enabled (trailing slashes on home)
          "[[skills.config]]",
          'path = "~/.agents/skills/e/SKILL.md"',
          "enabled = false",
          "[[skills.config]]",
          'path = "/home/u/.agents/skills/e/SKILL.md"',
          "enabled = true",
        ].join("\n"),
        "~/.agents/skills/a/SKILL.md": skillMd("a", "A."),
        "~/.agents/skills/b/SKILL.md": skillMd("b", "B."),
        "~/.agents/skills/c/SKILL.md": skillMd("c", "C."),
        "~/.agents/skills/d/SKILL.md": skillMd("d", "D."),
        "~/.agents/skills/e/SKILL.md": skillMd("e", "E."),
      }),
      { home: "/home/u///", env: {} },
    );
    expect(items.map((item) => [item.id, item.modelInvocable])).toEqual([
      ["skill:a", true],
      ["skill:b", true],
      ["skill:c", false],
      ["skill:d", false],
      ["skill:e", true],
    ]);
  });

  it("batches plugin manifest reads concurrently while preserving plugin order", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `plug-${String(i).padStart(2, "0")}`);
    const record: Record<string, string> = {
      "~/.codex/config.toml": names
        .map((n) => `[plugins."${n}@market"]\nenabled = true`)
        .join("\n"),
    };
    for (const name of names) {
      const base = `~/.codex/plugins/cache/market/${name}/1.0.0`;
      record[`${base}/.codex-plugin/plugin.json`] = JSON.stringify({ name });
      record[`${base}/skills/s/SKILL.md`] = skillMd("s", `Skill of ${name}.`);
    }
    const source = memoryFiles(record);
    let active = 0;
    let peak = 0;
    const items = await machine.inventory({
      ...source,
      async text(path) {
        if (!path.endsWith("plugin.json")) return source.text(path);
        active += 1;
        peak = Math.max(peak, active);
        if (path.includes("plug-00")) await new Promise((resolve) => setTimeout(resolve, 5));
        const text = await source.text(path);
        active -= 1;
        return text;
      },
    });
    expect(peak).toBeGreaterThan(1);
    expect(items.map((item) => item.id)).toEqual(names.map((name) => `skill:${name}:s`));
  });

  it("reads a plugin's skills from the roots its manifest declares, inside its folder", async () => {
    const base = "~/.codex/plugins/cache/market/kit/1.0.0";
    const items = await machine.inventory(
      memoryFiles({
        "~/.codex/config.toml": '[plugins."kit@market"]\nenabled = true\n',
        [`${base}/.codex-plugin/plugin.json`]: JSON.stringify({
          name: "kit",
          skills: ["./recipes/", "../outside", "/abs"],
        }),
        [`${base}/recipes/cook/SKILL.md`]: skillMd("cook", "Cooks."),
        [`${base}/skills/lint/SKILL.md`]: skillMd("lint", "Lints."),
        "~/.codex/plugins/cache/market/outside/SKILL.md": skillMd("outside", "Out."),
      }),
    );
    expect(items.map((item) => item.id)).toEqual(["skill:kit:cook"]);
  });

  it("skips a comment that holds a triple quote in config.toml", () => {
    const { mcpServers } = readCodexConfig(
      [
        '# a note with """ in it',
        "[mcp_servers.first]",
        'enabled = true # and """ here',
        "[mcp_servers.second]",
        'enabled = false # example: prompt = """',
        "[mcp_servers.third]",
        String.raw`args = ["'''", "# \" \"\"\""]`,
        "enabled = false",
        "[mcp_servers.fourth]",
        'prompt = """',
        "[mcp_servers.inside]",
        '""" # closed',
        "[mcp_servers.after]",
        'command = "x"',
      ].join("\n"),
    );
    expect([...mcpServers]).toEqual([
      ["first", true],
      ["second", false],
      ["third", false],
      ["fourth", true],
      ["after", true],
    ]);
  });

  it("reads no header, selector or flag inside a multi-line string, escaped quotes included", () => {
    const servers = (lines: string[]) => [...readCodexConfig(lines.join("\n")).mcpServers.keys()];
    expect(
      servers([
        "[mcp_servers.harbor]",
        "[mcp_servers.harbor.env]",
        String.raw`TOKEN = """start \"""`,
        "[mcp_servers.PRIVATE-ENV]",
        '"""',
      ]),
    ).toEqual(["harbor"]);
    expect(
      servers([
        "[mcp_servers.harbor]",
        "[mcp_servers.harbor.env]",
        'TOKEN = """',
        String.raw`start \"""`,
        "[mcp_servers.PRIVATE-ENV]",
        '"""',
      ]),
    ).toEqual(["harbor"]);
    // A backslash escapes nothing in a literal string, so `\'''` closes it.
    expect(
      servers(["[mcp_servers.harbor]", String.raw`note = '''start \'''`, "[mcp_servers.after]"]),
    ).toEqual(["harbor", "after"]);
    const config = readCodexConfig(
      [
        "[[skills.config]]",
        'path = "/home/u/.agents/skills/kept/SKILL.md"',
        'note = """',
        "[mcp_servers.PRIVATE-NOTE]",
        'name = "PRIVATE"',
        "enabled = true",
        '"""',
        "enabled = false",
      ].join("\n"),
    );
    expect([...config.mcpServers]).toEqual([]);
    expect(config.skills).toEqual([
      { path: "/home/u/.agents/skills/kept/SKILL.md", enabled: false },
    ]);
    const flags = readTomlFlags(
      [
        "[compat]",
        String.raw`note = """start \"""`,
        "PRIVATE = true",
        '"""',
        'other = """',
        String.raw`still \"""`,
        "SECRET = false",
        '"""',
        "kept = true",
      ].join("\n"),
    );
    expect([...flags]).toEqual([["compat.kept", true]]);
  });

  it("tracks a multi-line string that opens on the line where another closes", () => {
    const config = readCodexConfig(
      [
        "[mcp_servers.harbor]",
        'args = [ """first',
        'end""", """second',
        "[mcp_servers.PRIVATE-ARG]",
        'end""" ]',
        "note = '''one",
        "two''' # '''",
        "[mcp_servers.after]",
      ].join("\n"),
    );
    expect([...config.mcpServers.keys()]).toEqual(["harbor", "after"]);
    const flags = readTomlFlags(
      [
        "[compat]",
        'args = [ """first',
        'end""", """second',
        "PRIVATE = true",
        'end""" ]',
        "kept = true",
      ].join("\n"),
    );
    expect([...flags]).toEqual([["compat.kept", true]]);
  });

  it("reads a pack's skills with their descriptions, named after its Codex plugin", async () => {
    const items = await codex.inventory(
      memoryFiles(
        {
          ".codex-plugin/plugin.json": '{"name":"kit"}',
          "skills/lint/SKILL.md": skillMd("lint", "Lints."),
          "AGENTS.md": "Development notes.",
        },
        "owner/kit",
      ),
    );
    expect(items).toMatchObject([
      {
        id: "skill:kit:lint",
        scope: "plugin",
        managedBy: "plugin",
        pack: "owner/kit",
        path: "skills/lint",
        description: "Lints.",
      },
    ]);
  });
});

describe("Codex's session ids", () => {
  it("names a rollout's thread, compressed or not", () => {
    const id = "01a1f8fe-d947-7011-bba1-af08e696f8af";
    const sessionId = codex.machine!.sessionId!;
    expect(
      sessionId(`/home/jo/.codex/sessions/2026/11/20/rollout-2026-11-20T13-46-53-${id}.jsonl`),
    ).toBe(id);
    expect(
      sessionId(`/home/jo/.codex/archived_sessions/rollout-2026-11-20T13-46-53-${id}.jsonl.zst`),
    ).toBe(id);
    expect(sessionId("/home/jo/.codex/sessions/notes.jsonl")).toBeUndefined();
  });
});

it("skips long incomplete TOML keys and trims spacing outside quoted keys", () => {
  const gap = " ".repeat(20_000);
  const flags = readTomlFlags(
    `broken${gap}line\ninvalid${gap}# = true\n"a=b" . 'flag'${gap}= true`,
  );
  expect([...flags]).toEqual([["a=b.flag", true]]);
});

it("hashes the Codex config once for all enabled servers", async () => {
  const source = "[mcp_servers.a]\n[mcp_servers.b]\nenabled = false\n[mcp_servers.c]";
  const digest = await sha256(source);
  let hashCalls = 0;
  const files = {
    ...memoryFiles({ "~/.codex/config.toml": source }),
    once: <T>(work: (text: string) => T, text: string): T => {
      if ((work as unknown) === sha256) hashCalls += 1;
      return work(text);
    },
  };
  const items = await machine.inventory(files);
  expect(items.map((item) => [item.id, item.digest])).toEqual([
    ["mcp:a", digest],
    ["mcp:c", digest],
  ]);
  expect(hashCalls).toBe(1);
});

it("skips ignored project tables cleanly and handles quoted headers and CRLF in readCodexConfig", () => {
  const lines = [
    "project_doc_max_bytes = 65536",
    ...Array.from(
      { length: 200 },
      (_, i) => `[projects."/home/u/repo-${i}"]\ntrust_level = "trusted"`,
    ),
    '["mcp_servers".quoted_srv]',
    "enabled = true",
    "['plugins'.\"kit@store\"]",
    "enabled = true",
    "[[skills.config]]",
    'name = "demo"',
    "enabled = false",
  ];
  const lf = readCodexConfig(lines.join("\n"));
  const crlf = readCodexConfig(lines.join("\r\n"));
  expect(lf).toEqual(crlf);
  expect(lf.projectDocMaxBytes).toBe(65536);
  expect([...lf.mcpServers]).toEqual([["quoted_srv", true]]);
  expect([...lf.plugins]).toEqual([["kit@store", true]]);
  expect(lf.skills).toEqual([{ name: "demo", enabled: false }]);
});

it("truncates codexDescription by Unicode scalar count past 1024 code units", () => {
  const exact = "a".repeat(1024);
  expect(
    codexDescription({ description: exact, bodyChars: 0, disableModelInvocation: false }),
  ).toBe(exact);
  // 600 emoji = 1200 UTF-16 code units, but only 600 Unicode scalar values (<= 1024).
  const emojis = "🚀".repeat(600);
  expect(
    codexDescription({ description: emojis, bodyChars: 0, disableModelInvocation: false }),
  ).toBe(emojis);
  const longEmojis = "🚀".repeat(1025);
  expect(
    codexDescription({ description: longEmojis, bodyChars: 0, disableModelInvocation: false }),
  ).toBe(`${"🚀".repeat(1021)}...`);
});
