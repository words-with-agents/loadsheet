// `usage query` and `usage thread` read only the transcripts their days can come from, and answer
// as a read of every transcript does.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { threadHash } from "@loadsheet/kit";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { T3_SCHEMA } from "../../harnesses/test/t3-schema.ts";

const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const DAY_MS = 86_400_000;
const sql = it.runIf(typeof DatabaseSync.prototype.setAuthorizer === "function");
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "loadsheet-window-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Ten minutes past the start of the UTC day `days` days ago. */
const ago = (days: number) => Math.floor(Date.now() / DAY_MS - days) * DAY_MS + 600_000;
const dayAgo = (days: number) => new Date(ago(days)).toISOString().slice(0, 10);

const usage = (command: string[], env: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, [cli, "usage", ...command, "--json"], {
    cwd: home,
    encoding: "utf8",
    env: { HOME: home, XDG_CACHE_HOME: join(home, ".cache"), PATH: process.env.PATH ?? "", ...env },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return JSON.parse(result.stdout);
};
const select = (text: string, ...args: string[]) => usage(["query", "--sql", text, ...args]).rows;

/** How many of `harness`'s transcripts any run so far has read: those the cache holds. */
const filesRead = (harness: string) =>
  readFileSync(join(home, ".cache", "loadsheet", `${harness}.cache`), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("F\t")).length;

/** Writes a transcript that last changed at its last line's time. */
const write = (path: string, lines: { timestamp: string }[]) => {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const changed = new Date(lines.at(-1)!.timestamp);
  utimesSync(file, changed, changed);
};

type Line = { timestamp: string } & Record<string, unknown>;
let messages = 0;
/** The lines of one Claude Code session, or of its subagent `agentId`. */
const claude = (sessionId: string, agentId?: string) => {
  const line = (days: number, more: Record<string, unknown>): Line => ({
    entrypoint: "cli",
    sessionId,
    cwd: home,
    isSidechain: agentId !== undefined,
    ...(agentId === undefined ? {} : { agentId }),
    timestamp: new Date(ago(days)).toISOString(),
    ...more,
  });
  return {
    request: (days: number, ...content: unknown[]) => {
      const id = `msg-${messages++}`;
      const counts = { input_tokens: 10, output_tokens: 5 };
      return line(days, {
        type: "assistant",
        requestId: id,
        message: { id, role: "assistant", model: "claude-opus-5-5", content, usage: counts },
      });
    },
    title: (days: number, customTitle: string) => line(days, { type: "custom-title", customTitle }),
    lists: (days: number, attachment: Record<string, unknown>) =>
      line(days, { type: "attachment", attachment }),
    opened: (days: number, call: string, agent: string) =>
      line(days, {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: call, content: launched(agent) }],
        },
        ...(agentId === undefined ? { toolUseResult: { agentId: agent } } : {}),
      }),
  };
};
const tool = (id: string, name: string, input: Record<string, unknown> = {}) => ({
  type: "tool_use",
  id,
  name,
  input,
});
/** What Claude Code answers an Agent call with, which is all a subagent's transcript has of it. */
const launched = (agent: string) =>
  `Async agent launched successfully.\nagentId: ${agent} (internal ID - do not mention to user.)`;
const projects = join(".claude", "projects", "app");

sql(
  "skips transcripts for inventory and store tables and for excluded harnesses",
  () => {
    write(join(projects, "now.jsonl"), [claude("now").request(1)]);
    const skill = join(home, ".claude", "skills", "brew", "SKILL.md");
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, "---\nname: brew\ndescription: Brew tea\n---\n");
    usage(["query", "memory-weight"]);
    expect(
      select("SELECT name FROM items WHERE kind = 'skill'", "--harness", "claude-code"),
    ).toEqual([["brew"]]);
    expect(select("SELECT * FROM pulls")).toEqual([]);
    expect(select("SELECT * FROM thread_links")).toEqual([]);
    expect(select("SELECT * FROM tokens", "--harness", "codex")).toEqual([]);
    expect(existsSync(join(home, ".cache", "loadsheet", "claude-code.cache"))).toBe(false);
    expect(select("SELECT harness FROM tokens")).toEqual([["claude-code"]]);
    expect(filesRead("claude-code")).toBe(1);
  },
  20_000,
);

sql("keeps the driver of a selected harness, including a custom Pi session folder", () => {
  const timestamp = new Date(ago(1)).toISOString();
  const path = join("elsewhere", "--app--", `${timestamp.replace(/[:.]/gu, "-")}_one.jsonl`);
  const header = { type: "session", version: 3, id: "one", timestamp, cwd: home };
  write(path, [header]);
  mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
  const db = new DatabaseSync(join(home, ".t3", "userdata", "statev2.sqlite"));
  db.exec(T3_SCHEMA);
  const nativeThreadRef = { driver: "pi", nativeId: join(home, path) };
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES ('a', NULL, 'pi', ?, '{}', 'Work', ?)",
  ).run(timestamp, timestamp);
  db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES ('a', 'a', 'pi', ?)",
  ).run(JSON.stringify({ nativeThreadRef, createdAt: timestamp }));
  db.close();
  const query = "SELECT harness, via FROM conversations";
  expect(
    usage(["query", "--sql", query, "--harness", "pi"], {
      PI_CODING_AGENT_SESSION_DIR: "elsewhere",
    }).rows,
  ).toEqual([["pi", "t3-code"]]);

  write(join(projects, "now.jsonl"), [claude("now").request(1)]);
  const agents = join(home, ".paseo", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(
    join(agents, "a.json"),
    JSON.stringify({
      provider: "claude",
      createdAt: timestamp,
      persistence: { sessionId: "now" },
    }),
  );
  expect(select(query, "--harness", "claude-code")).toEqual([["claude-code", "paseo"]]);
});

it("reads the sessions changed in the range, a day more, and none older", () => {
  const now = claude("now");
  write(join(projects, "now.jsonl"), [now.request(1)]);
  for (const days of [40, 60, 90])
    write(join(projects, `old-${days}.jsonl`), [claude(`old-${days}`).request(days)]);
  expect(usage(["thread", "now"]).id).toBe(threadHash("now"));
  usage(["query", "spend-after-pull"]);
  usage(["audit"]);
  expect(filesRead("claude-code")).toBe(1);

  // A longer range reads what it adds, wherever the clock of the user is.
  const since = ["--since", dayAgo(60)];
  for (const TZ of ["Pacific/Auckland", "Pacific/Honolulu"])
    expect(usage(["thread", "old-60", ...since], { TZ }).id).toBe(threadHash("old-60"));
  expect(filesRead("claude-code")).toBe(3);
}, 20_000);

sql("counts a thread that began before the range as begun then", () => {
  const long = claude("long");
  write(join(projects, "long.jsonl"), [long.request(45), long.request(1)]);
  // A session resumed in another folder goes on in a second file of the same name.
  const moved = claude("moved");
  write(join(projects, "moved.jsonl"), [moved.title(45, "Move the shop"), moved.request(45)]);
  write(join(".claude", "projects", "shop", "moved.jsonl"), [moved.request(1)]);
  write(join(projects, "new.jsonl"), [claude("new").request(1)]);
  expect(select("SELECT id FROM first_turns")).toEqual([[threadHash("new")]]);
  expect(usage(["thread", "move the shop"]).id).toBe(threadHash("moved"));
  expect(filesRead("claude-code")).toBe(4);
});

sql("names a subagent whose parents last changed before the range", () => {
  const main = claude("main");
  write(join(projects, "main.jsonl"), [
    main.title(50, "Paint the fence"),
    main.lists(50, { type: "deferred_tools_delta", addedNames: ["mcp__docs__search"] }),
    main.request(50, tool("call-1", "Agent", { subagent_type: "planner" })),
    main.opened(50, "call-1", "a1"),
  ]);
  const child = claude("main", "a1");
  write(join(projects, "main", "subagents", "agent-a1.jsonl"), [
    child.request(45, tool("call-2", "Agent", { subagent_type: "painter" })),
    child.opened(45, "call-2", "b2"),
  ]);
  write(join(projects, "main", "subagents", "agent-b2.jsonl"), [
    claude("main", "b2").request(1, tool("call-3", "mcp__docs__search")),
  ]);
  write(join(projects, "old.jsonl"), [claude("old").request(40)]);

  expect(select("SELECT id, agent, agentType, parent FROM thread_tokens")).toEqual([
    [threadHash("main"), threadHash("b2"), "painter", threadHash("a1")],
  ]);
  expect(select("SELECT tool, calls FROM thread_tools")).toEqual([["mcp:docs/search", 1]]);
  expect(usage(["thread", "paint the fence"]).id).toBe(threadHash("main"));
  expect(filesRead("claude-code")).toBe(3);
});

sql("names a Codex subagent whose parents last changed before the range", () => {
  const rollout = (id: string, days: number, parent?: string, depth = 1, role?: string) => {
    const timestamp = new Date(ago(days)).toISOString();
    const started_at = ago(days) / 1000;
    const thread_spawn = { parent_thread_id: parent, depth, agent_role: role };
    const source = parent ? { subagent: { thread_spawn } } : "cli";
    const total_token_usage = { input_tokens: 100, output_tokens: 10, total_tokens: 110 };
    write(join(".codex", "sessions", `rollout-${timestamp.slice(0, 10)}T00-10-00-${id}.jsonl`), [
      {
        timestamp,
        type: "session_meta",
        payload: { id, session_id: "root", timestamp, cwd: home, source },
      },
      { timestamp, type: "event_msg", payload: { type: "task_started", started_at } },
      {
        timestamp,
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage } },
      },
    ] as Line[]);
  };
  rollout("root", 60);
  rollout("child", 50, "root", 1, "planner");
  rollout("grandchild", 1, "child", 2, "painter");
  expect(select("SELECT id, agent, agentType, parent FROM thread_tokens")).toEqual([
    [threadHash("root"), threadHash("grandchild"), "painter", threadHash("child")],
  ]);
  expect(usage(["thread", "root"]).id).toBe(threadHash("root"));
  expect(filesRead("codex")).toBe(1);
});

sql(
  "answers summary queries from a warm rollup just as from a bounded cold scan",
  () => {
    const recent = claude("recent");
    write(join(projects, "recent.jsonl"), [
      recent.lists(1, { type: "skill_listing", names: ["brew"], content: "- brew: Brews tea" }),
      recent.request(1, tool("call-1", "Skill", { skill: "brew" })),
    ]);
    write(join(projects, "old.jsonl"), [claude("old").request(60)]);
    const commands = [
      ["spend-share"],
      ["skill-weight"],
      ["--sql", "SELECT item, calls FROM skill_calls"],
    ];
    const answers = () =>
      commands.map((args) => usage(["query", ...args, "--harness", "claude-code"]));
    const cold = answers();
    expect(cold[2].rows).toStrictEqual([["skill:brew", 1]]);
    expect(filesRead("claude-code")).toBe(1);
    usage(["--scan"]);
    expect(filesRead("claude-code")).toBe(2);
    expect(existsSync(join(home, ".cache", "loadsheet", "claude-code.rollup2"))).toBe(true);
    expect(answers()).toStrictEqual(cold);
  },
  20_000,
);

sql(
  "answers rules-compatible queries from a warm rules rollup identically to --no-cache",
  () => {
    const main = claude("rules-main");
    write(join(projects, "rules-main.jsonl"), [
      main.request(1, tool("call-1", "Agent", { subagent_type: "Explore" })),
      main.opened(1, "call-1", "sub1"),
      {
        entrypoint: "cli",
        sessionId: "rules-main",
        cwd: home,
        isSidechain: false,
        timestamp: new Date(ago(1) + 60_000).toISOString(),
        type: "user",
        message: { role: "user", content: "<task-notification>done</task-notification>" },
      },
      main.request(1, tool("call-2", "Read")),
    ]);
    write(join(projects, "rules-main", "subagents", "agent-sub1.jsonl"), [
      claude("rules-main", "sub1").request(1, tool("call-3", "Read")),
    ]);
    write(join(projects, "old.jsonl"), [claude("old").request(60)]);

    const rulesQueries = [
      ["subagent-cost"],
      ["wakes"],
      ["spend-after-pull"],
      ["cost-per-merged-pull"],
      ["--sql", "SELECT harness, count(*), sum(tokens) FROM runs GROUP BY harness"],
      ["--sql", "SELECT kind, sum(wakes) FROM wakes GROUP BY kind"],
    ];
    const fullQueries = [
      ["first-turn-context"],
      ["--sql", "SELECT count(*) FROM first_turns"],
      ["--sql", "SELECT count(*) FROM thread_tokens"],
      ["--sql", "SELECT tool, sum(calls) FROM thread_tools GROUP BY tool ORDER BY tool"],
    ];
    const runAll = (extra: string[]) =>
      [...rulesQueries, ...fullQueries].map((args) =>
        usage(["query", ...args, "--harness", "claude-code", ...extra]),
      );

    // Baseline with --no-cache (reads every file directly without rollup)
    const uncached = runAll(["--no-cache"]);
    // Build warm cache + rules rollups via `loadsheet --scan` (the default scan path)
    const scanResult = spawnSync(process.execPath, [cli, "--scan", "--json"], {
      cwd: home,
      encoding: "utf8",
      env: { HOME: home, XDG_CACHE_HOME: join(home, ".cache"), PATH: process.env.PATH ?? "" },
    });
    expect(scanResult.status, scanResult.stdout + scanResult.stderr).toBe(0);
    expect(existsSync(join(home, ".cache", "loadsheet", "claude-code.rollup2"))).toBe(true);

    // Warm rules-rollup results must match uncached 100% across rules-mode and full-mode queries.
    expect(runAll([])).toStrictEqual(uncached);
    expect(uncached[4]!.rows[0]![1]).toBeGreaterThan(0);
    expect(uncached[5]!.rows).toStrictEqual([["task", 1]]);
  },
  20_000,
);

sql(
  "reads older sessions for a skill only they list, and for every title",
  () => {
    const old = claude("old");
    write(join(projects, "old.jsonl"), [
      old.title(50, "Bake the bread"),
      old.lists(50, { type: "skill_listing", names: ["brew"], content: "- brew: Brews tea" }),
      old.request(50),
    ]);
    write(join(projects, "now.jsonl"), [
      claude("now").request(1, tool("call-1", "Skill", { skill: "brew" })),
    ]);
    usage(["query", "spend-after-pull"]);
    usage(["query", "skill-weight", "--harness", "codex"]);
    expect(filesRead("claude-code")).toBe(1);
    expect(select("SELECT item, calls FROM Skill_Calls")).toEqual([["skill:brew", 1]]);
    expect(JSON.stringify(usage(["query", "skill-weight"]))).toContain("brew");
    expect(select("SELECT title FROM titles")).toEqual([["Bake the bread"]]);
  },
  20_000,
);
