import { execFile, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findCanary, findCanaryInDir } from "@loadsheet/fixtures";
import { parseReport, parseScan, shareableReport } from "@loadsheet/schema";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

// The whole CLI on an invented home where every text that must stay on the machine carries its own
// canary: transcript prompts and replies, tool input and output, skill and instruction bodies,
// session ids, environment values and the home path itself. None may reach the text report, the
// JSON Report, the Scan a fleet host prints, the page `build` writes, or the cache. Runs the built
// CLI, so `pnpm build` comes first.
const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const stub = fileURLToPath(new URL("fixtures/web/", import.meta.url));
const sqlite = await import("node:sqlite").catch(() => undefined);
const hasSqlAuthorizer = typeof sqlite?.DatabaseSync.prototype.setAuthorizer === "function";

const C = {
  home: "CANARY-LS-home-path",
  sessionId: "CANARY-LS-session-id",
  codexSessionId: "CANARY-LS-codex-session-id",
  prompt: "CANARY-LS-prompt",
  reply: "CANARY-LS-reply",
  toolInput: "CANARY-LS-tool-input",
  toolOutput: "CANARY-LS-tool-output",
  skillBody: "CANARY-LS-skill-body",
  // Not a canary: findCanary always looks for CANARY-LS, and a local Report carries this one.
  skillDescription: "MARK-LS-skill-description",
  instructionBody: "CANARY-LS-instruction-body",
  codexInstructionBody: "CANARY-LS-codex-instruction-body",
  mcpEnv: "CANARY-LS-mcp-env",
  mcpArg: "CANARY-LS-mcp-arg",
  mcpCommand: "CANARY-LS-mcp-command",
  mcpHeader: "CANARY-LS-mcp-header",
  settingsEnv: "CANARY-LS-settings-env",
  processEnv: "CANARY-LS-process-env",
  hook: "CANARY-LS-hook-command",
  codexReply: "CANARY-LS-codex-reply",
  codexToolOutput: "CANARY-LS-codex-tool-output",
  mcpInstructions: "CANARY-LS-mcp-instructions",
  agentLine: "CANARY-LS-agent-line",
  agentBody: "CANARY-LS-agent-body",
  wakeText: "CANARY-LS-wake-text",
  memoryIndex: "CANARY-LS-memory-index",
  memoryFile: "CANARY-LS-memory-file",
  memoryBody: "CANARY-LS-memory-body",
} as const;
/** Every canary. The cache and a shared Report hold none of them. */
const all = Object.values(C);
// A skill's description is what the harness lists for it: a Report on the user's own machines
// carries it, and only a Report shared through loadsheet.dev must not.
const canaries = all.filter((c) => c !== C.skillDescription);

/** The canaries in `text`, raw or JSON-escaped. */
const leaks = (text: string) =>
  canaries.filter((c) => text.includes(c) || text.includes(JSON.stringify(c).slice(1, -1)));

let root: string;
let home: string;
let cache: string;
let env: Record<string, string>;
const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const jsonl = (lines: unknown[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
const run = (...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: home, env });

// A read still populates the scan cache. Keep concurrent writers apart and include each
// cache in the final privacy check.
function isolatedRun() {
  const dir = mkdtempSync(join(home, ".cache-"));
  return (...args: string[]) =>
    new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, ...args],
        { cwd: home, env: { ...env, XDG_CACHE_HOME: dir } },
        (error, stdout, stderr) => {
          const status = error ? error.code : 0;
          if (typeof status !== "number") return reject(error);
          resolve({ status, stdout, stderr });
        },
      );
    });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "loadsheet-canary-"));
  home = join(root, `${C.home}-josé`);
  // Under the home, as by default, so the box a text report ends with writes its page's path with ~.
  cache = join(home, ".cache");
  env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_CACHE_HOME: cache,
    XDG_CONFIG_HOME: join(root, "config"),
    LOADSHEET_WEB_DIR: stub,
    LOADSHEET_SECRET: C.processEnv,
  };
  const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString();

  // Claude Code: two skills, one used; the user's CLAUDE.md; an MCP server it calls; a hook.
  const skill = (dir: string, name: string) =>
    write(
      join(home, dir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Use when the ${name} task comes up, ${C.skillDescription}.\n---\n\n${C.skillBody} for ${name}.\n`,
    );
  skill(".claude/skills", "brew-notes");
  skill(".claude/skills", "kettle-log");
  skill(".agents/skills", "tide-table");
  write(
    join(home, ".claude", "agents", "dock-hand.md"),
    `---\nname: dock-hand\ndescription: Use when a boat ties up.\n---\n\n${C.agentBody}\n`,
  );
  write(join(home, ".claude", "CLAUDE.md"), `# House rules\n\n${C.instructionBody}\n`);
  // A project's auto memory: an index and a memory that names a pull request, untouched for 40 days.
  const memory = join(
    home,
    ".claude",
    "projects",
    `${home.replace(/[^A-Za-z0-9]/gu, "-")}-site`,
    "memory",
  );
  write(join(memory, "MEMORY.md"), `- [${C.memoryIndex}](${C.memoryFile}.md)\n`);
  write(
    join(memory, `${C.memoryFile}.md`),
    `---\nname: x\n---\nWaiting on PR #41. ${C.memoryBody}\n`,
  );
  const old = new Date(Date.now() - 40 * 86_400_000);
  utimesSync(join(memory, `${C.memoryFile}.md`), old, old);
  write(
    join(home, ".claude", "settings.json"),
    JSON.stringify({
      env: { HARBOR_TOKEN: C.settingsEnv },
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: `echo ${C.hook}` }] }],
      },
    }),
  );
  write(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        harbor: {
          command: join(home, "bin", C.mcpCommand),
          args: [join(home, "servers", `${C.mcpArg}.js`)],
          env: { HARBOR_TOKEN: C.mcpEnv },
        },
        quay: { command: "node", args: ["quay.js"] },
        beacon: {
          type: "http",
          url: "https://beacon.invalid/mcp",
          headers: { Authorization: `Bearer ${C.mcpHeader}` },
        },
      },
    }),
  );
  const at = { entrypoint: "cli", version: "2.1.322", sessionId: C.sessionId, cwd: home };
  write(
    join(home, ".claude", "projects", home.replaceAll("/", "-"), `${C.sessionId}.jsonl`),
    jsonl([
      {
        ...at,
        type: "user",
        timestamp: day(2),
        message: { role: "user", content: [{ type: "text", text: `${C.prompt} brew it` }] },
      },
      {
        ...at,
        type: "attachment",
        timestamp: day(2),
        attachment: {
          type: "skill_listing",
          names: ["brew-notes", "kettle-log"],
          content: `- brew-notes: Use when the brew-notes task comes up, ${C.skillDescription}.\n- kettle-log: Use when the kettle-log task comes up, ${C.skillDescription}.`,
        },
      },
      {
        ...at,
        type: "attachment",
        timestamp: day(2),
        attachment: {
          type: "instructions",
          files: [
            {
              path: join(home, ".claude", "CLAUDE.md"),
              type: "User",
              content: `# House rules\n\n${C.instructionBody}\n`,
            },
          ],
        },
      },
      {
        ...at,
        type: "attachment",
        timestamp: day(2),
        attachment: {
          type: "deferred_tools_delta",
          addedNames: ["mcp__harbor__lookup"],
          addedLines: [`mcp__harbor__lookup: ${C.toolInput} description`],
        },
      },
      {
        ...at,
        type: "attachment",
        timestamp: day(2),
        attachment: {
          type: "mcp_instructions_delta",
          addedNames: ["quay"],
          addedBlocks: [`## quay\n${C.mcpInstructions}`],
        },
      },
      {
        ...at,
        type: "attachment",
        timestamp: day(2),
        attachment: {
          type: "agent_listing_delta",
          addedTypes: ["dock-hand"],
          addedLines: [`- dock-hand: ${C.agentLine}`],
        },
      },
      {
        ...at,
        type: "assistant",
        timestamp: day(2),
        message: {
          model: "claude-opus",
          usage: { input_tokens: 1200, cache_read_input_tokens: 800 },
          content: [
            { type: "text", text: C.reply },
            {
              type: "tool_use",
              id: "t1",
              name: "Skill",
              input: { skill: "brew-notes", args: C.toolInput },
            },
            {
              type: "tool_use",
              id: "t2",
              name: "mcp__harbor__lookup",
              input: { query: C.toolInput },
            },
          ],
        },
      },
      {
        ...at,
        type: "user",
        timestamp: day(2),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t2", content: C.toolOutput }],
        },
      },
      // A pull request's update T3 Code wrote: a wake, kept as its kind alone.
      {
        ...at,
        type: "user",
        timestamp: day(2),
        promptSource: "sdk",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: `Update on pull request #7 (https://github.com/acme/${C.wakeText}/pull/7), which T3 Code is watching for you: ${C.wakeText}`,
            },
          ],
        },
      },
      {
        ...at,
        type: "assistant",
        timestamp: day(2),
        message: {
          id: "m2",
          model: "claude-opus",
          usage: { input_tokens: 300, output_tokens: 20 },
          content: [{ type: "text", text: C.reply }],
        },
      },
    ]),
  );

  // Codex: its AGENTS.md, an MCP server in config.toml, a listed skill it opens.
  write(join(home, ".codex", "AGENTS.md"), `${C.codexInstructionBody}\n`);
  write(
    join(home, ".codex", "config.toml"),
    [
      "[mcp_servers.harbor]",
      `command = "${C.mcpCommand}"`,
      `args = ["${C.mcpArg}"]`,
      "",
      "[mcp_servers.harbor.env]",
      `HARBOR_TOKEN = "${C.mcpEnv}"`,
      "",
      "[mcp_servers.beacon]",
      'url = "https://beacon.invalid/mcp"',
      `http_headers = { Authorization = "Bearer ${C.mcpHeader}" }`,
      "",
    ].join("\n"),
  );
  const skillPath = join(home, ".agents", "skills", "tide-table", "SKILL.md");
  const codexDay = day(1);
  write(
    join(home, ".codex", "sessions", "2026", "11", "20", `rollout-${C.codexSessionId}.jsonl`),
    jsonl([
      {
        timestamp: codexDay,
        type: "session_meta",
        payload: {
          id: C.codexSessionId,
          timestamp: codexDay,
          cwd: home,
          originator: "codex_cli_rs",
          cli_version: "0.167.0",
          base_instructions: { text: C.codexInstructionBody },
        },
      },
      {
        timestamp: codexDay,
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [
            {
              type: "input_text",
              text: `<skills_instructions>\n## Skills\n- tide-table: Use when the tide-table task comes up. (file: ${skillPath})\n</skills_instructions>`,
            },
          ],
        },
      },
      {
        timestamp: codexDay,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `# AGENTS.md instructions\n\n<INSTRUCTIONS>\n${C.codexInstructionBody}\n</INSTRUCTIONS>`,
            },
            { type: "input_text", text: `${C.prompt} tides please` },
          ],
        },
      },
      {
        timestamp: codexDay,
        type: "event_msg",
        payload: { type: "token_count", info: { last_token_usage: { input_tokens: 900 } } },
      },
      {
        timestamp: codexDay,
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell",
          arguments: JSON.stringify({ command: ["cat", skillPath], note: C.toolInput }),
        },
      },
      {
        timestamp: codexDay,
        type: "response_item",
        payload: { type: "function_call_output", output: C.codexToolOutput },
      },
      {
        timestamp: codexDay,
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: C.codexReply }],
        },
      },
    ]),
  );
  // A long window, so the fixture's days count whenever the test runs.
  write(join(root, "config", "loadsheet", "config.json"), JSON.stringify({ window: 3650 }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("no canary leaves the machine", { timeout: 20_000 }, () => {
  it("the fixture home holds every canary and reads as real sessions", () => {
    const files = readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    const text = files.map((file) => `${file}\n${readFileSync(file, "utf8")}`).join("\n");
    expect(canaries.filter((c) => !text.includes(c) && c !== C.processEnv)).toEqual([]);

    const result = run("--json");
    expect(result.stderr).toBe("");
    const report = parseReport(JSON.parse(result.stdout));
    expect(Object.fromEntries(report.sheet.map((s) => [s.harness, s.sessions]))).toEqual({
      "claude-code": 1,
      codex: 1,
    });
    const lines = report.sheet.flatMap((s) => s.lines);
    const items = lines.map((line) => line.item);
    // The session listed both, so the attachments that carry their canaries were read.
    expect(
      ["mcp:quay", "subagent:dock-hand"].map(
        (id) => lines.find((line) => line.item === id)?.exposure.sessions,
      ),
    ).toEqual([1, 1]);
    expect(items).toEqual(
      expect.arrayContaining([
        "skill:brew-notes",
        "skill:kettle-log",
        "skill:tide-table",
        "mcp:harbor",
        "mcp:quay",
        "subagent:dock-hand",
        "instructions:CLAUDE.md",
        "instructions:~/.codex/AGENTS.md",
      ]),
    );
  });

  it.concurrent.each([
    { args: [] as string[], shows: "Claude Code" },
    { args: ["claude-code", "--all"], shows: "brew-notes" },
    { args: ["--full"], shows: "brew-notes" },
    // Sessions in the home itself count under no repository.
    { args: ["usage", "--days", "3650"], shows: "no repository" },
  ])("the text report, $args", async ({ args, shows }) => {
    const run = isolatedRun();
    const result = await run(...args);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(shows);
    expect(leaks(result.stdout + result.stderr)).toEqual([]);
    expect(result.stdout).not.toContain(root);
  });

  it.concurrent("--json", async () => {
    const run = isolatedRun();
    const result = await run("--json");
    expect(result.status).toBe(0);
    expect(leaks(result.stdout + result.stderr)).toEqual([]);
    const report = parseReport(JSON.parse(result.stdout));
    expect(findCanary(report, canaries)).toEqual([]);
    expect(result.stdout).not.toContain(root);
    // The descriptions are there, and a shared Report drops them.
    expect(findCanary(report, [C.skillDescription])).not.toEqual([]);
    expect(findCanary(shareableReport(report), all)).toEqual([]);
  });

  const since = ["--since", new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)];

  it.concurrent.each([
    "spend-share",
    "skill-weight",
    "first-turn-context",
    "subagent-cost",
    "wakes",
    "spend-after-pull",
    "cost-per-merged-pull",
    "memory-weight",
  ])("usage query %s, as text and --json", async (id) => {
    const run = isolatedRun();
    for (const args of [[], ["--json"]]) {
      const result = await run("usage", "query", id, ...since, ...args);
      expect(result.status).toBe(0);
      expect(leaks(result.stdout + result.stderr)).toEqual([]);
      expect(result.stdout).not.toContain(root);
    }
    const answer = JSON.parse((await run("usage", "query", id, ...since, "--json")).stdout);
    expect(answer.query).toBe(id);
    expect(answer.coverage.length).toBeGreaterThan(0);
    expect(findCanary(answer, canaries)).toEqual([]);
  });

  it.concurrent("usage query memory-weight counts the project's memory, and names it by ~", async () => {
    const run = isolatedRun();
    const answer = JSON.parse((await run("usage", "query", "memory-weight", "--json")).stdout);
    expect(answer.sections[0].rows).toEqual([
      { project: "~-site", files: 2, lines: 1, bytes: expect.any(Number), stale: 1 },
    ]);
  });

  it.skipIf(process.platform === "win32").each(["project", "memory", "index"])(
    "inventories a symlinked %s without offering memory fixes",
    (part) => {
      const project = join(home, ".claude", "projects", "linked-memory");
      const memory = join(project, "memory");
      const index = join(memory, "MEMORY.md");
      const link = part === "project" ? project : part === "memory" ? memory : index;
      const target = join(root, `linked-memory-${part}`);
      const text = "entry\n".repeat(40);
      const targetIndex =
        part === "project"
          ? join(target, "memory", "MEMORY.md")
          : part === "memory"
            ? join(target, "MEMORY.md")
            : target;
      write(targetIndex, text);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(target, link);
      const old = new Date(Date.now() - 40 * 86_400_000);
      const note = join(memory, "old.md");
      write(note, "See PR #123\n");
      utimesSync(note, old, old);
      try {
        const query = JSON.parse(run("usage", "query", "memory-weight", "--json").stdout);
        expect(query.sections[0].rows).toContainEqual(
          expect.objectContaining({ project: "linked-memory", lines: 40, stale: 1 }),
        );
        const report = parseReport(JSON.parse(run("--json").stdout));
        expect(
          report.findings.filter((finding) => finding.item === "memory:linked-memory"),
        ).toEqual([]);
      } finally {
        rmSync(project, { recursive: true, force: true });
        rmSync(target, { recursive: true, force: true });
      }
    },
  );

  it.concurrent("usage audit runs every named query from one scan, as text and --json", async () => {
    const run = isolatedRun();
    const text = await run("usage", "audit", ...since);
    expect(text.status).toBe(0);
    for (const title of ["Spend by model and thread", "Skill weight", "Memory weight"])
      expect(text.stdout).toContain(title);
    expect(text.stdout).toContain("Coverage");
    const json = await run("usage", "audit", ...since, "--json");
    expect(json.status).toBe(0);
    for (const result of [text, json]) {
      expect(leaks(result.stdout + result.stderr)).toEqual([]);
      expect(result.stdout).not.toContain(root);
    }
    const answer = JSON.parse(json.stdout);
    expect(answer.queries.map((each: { query: string }) => each.query)).toEqual([
      "spend-share",
      "skill-weight",
      "first-turn-context",
      "subagent-cost",
      "wakes",
      "spend-after-pull",
      "cost-per-merged-pull",
      "memory-weight",
    ]);
    for (const each of answer.queries) expect(each.coverage.length).toBeGreaterThan(0);
    expect(findCanary(answer, canaries)).toEqual([]);
    expect((await run("usage", "audit", "spend-share")).status).toBe(2);
  });

  it.concurrent("stale-memory archives the memory with a command that holds no home path", async () => {
    const run = isolatedRun();
    const report = parseReport(JSON.parse((await run("--json")).stdout));
    const finding = report.findings.find((each) => each.rule === "stale-memory");
    expect(finding).toMatchObject({ item: "memory:~-site", evidence: { stale: 1, files: 2 } });
    expect(finding!.fixes[0]!.run).toContain('cd "$memory_dir"');
    expect(JSON.stringify(finding)).not.toContain(C.home);
  });

  it.skipIf(process.platform === "win32")(
    "opens both shorten targets from $HOME as the agent prompt says, and archives only dated notes",
    () => {
      const folder = `${home.replace(/[^A-Za-z0-9]/gu, "-")}-site`;
      const memory = join(home, ".claude", "projects", folder, "memory");
      const index = join(memory, "MEMORY.md");
      const original = readFileSync(index, "utf8");
      const dated = join(memory, `${C.memoryFile}.md`);
      const archived = join(memory, "archive", `${C.memoryFile}.md`);
      const retained = join(memory, "standing-guidance.md");
      const multiline = join(memory, "multiline-guidance.md");
      const oversized = join(memory, "oversized.md");
      const linked = join(memory, "linked.md");
      const collision = join(memory, "collision.md");
      const archivedCollision = join(memory, "archive", "collision.md");
      const newlineNote = "dated\nnote.md";
      const old = new Date(Date.now() - 40 * 86_400_000);
      write(index, `${original}${"one line of memory\n".repeat(40)}`);
      write(
        retained,
        '---\r\ntype: "feedback" # Standing convention\r\n---\r\nAlways create a branch before editing, as agreed in PR #41.\r\n',
      );
      utimesSync(retained, old, old);
      const guidance =
        "---\ntype:\n  feedback\n---\nAlways create a branch, as agreed in PR #41.\n";
      write(multiline, guidance);
      utimesSync(multiline, old, old);
      write(archivedCollision, "Earlier version\n");
      write(collision, "Waiting on PR #42\n");
      utimesSync(collision, old, old);
      write(oversized, `Waiting on PR #12\n${"a".repeat(1024 * 1024)}`);
      utimesSync(oversized, old, old);
      symlinkSync(dated, linked);
      write(join(memory, newlineNote), "Waiting on PR #13\n");
      utimesSync(join(memory, newlineNote), old, old);
      try {
        const scan = run("--json");
        expect(scan.status, scan.stderr).toBe(0);
        const report = parseReport(JSON.parse(scan.stdout));
        const shorten = report.findings
          .filter((finding) => finding.item === "memory:~-site")
          .flatMap((finding) => finding.fixes.filter((fix) => fix.action === "shorten"));
        expect(shorten.map((fix) => fix.path)).toEqual([
          "~/.claude/projects/~-site/memory/MEMORY.md",
          "~/.claude/projects/~-site/memory/MEMORY.md",
        ]);
        for (const fix of shorten) {
          const target = spawnSync("sh", ["-c", fix.run!], { env, encoding: "utf8" });
          expect(target.status).toBe(0);
          expect(target.stdout.trimEnd()).toBe(index);
        }
        const stale = report.findings.find((finding) => finding.rule === "stale-memory")!;
        const result = spawnSync("sh", ["-c", stale.fixes[0]!.run!], { env, encoding: "utf8" });
        expect(stale.evidence.stale).toBe(3);
        expect(readFileSync(multiline, "utf8")).toBe(guidance);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Not archived (destination exists): "collision.md"');
        expect(result.stdout).toContain(`Archived: ${JSON.stringify(newlineNote)}`);
        expect(result.stdout).not.toContain("collision.md");
        expect(readFileSync(collision, "utf8")).toBe("Waiting on PR #42\n");
        expect(readFileSync(archivedCollision, "utf8")).toBe("Earlier version\n");
        expect(readdirSync(join(memory, "archive")).sort()).toEqual([
          `${C.memoryFile}.md`,
          "collision.md",
          newlineNote,
        ]);
        expect(readdirSync(memory)).toContain("linked.md");
        expect(existsSync(oversized)).toBe(true);
        expect(readFileSync(archived, "utf8")).toContain(C.memoryBody);
        expect(readFileSync(retained, "utf8")).toContain("Always create a branch");
      } finally {
        write(index, original);
        rmSync(retained, { force: true });
        rmSync(multiline, { force: true });
        rmSync(oversized, { force: true });
        rmSync(linked, { force: true });
        rmSync(collision, { force: true });
        rmSync(join(memory, newlineNote), { force: true });
        if (existsSync(archived)) {
          write(dated, readFileSync(archived, "utf8"));
          utimesSync(dated, old, old);
        }
        rmSync(join(memory, "archive"), { recursive: true, force: true });
      }
    },
  );

  it.each(["-home-", "-var-home-", "-root-", "C--Documents-and-Settings-"])(
    "keeps copied memories under %s opaque and inventory-only",
    (prefix) => {
      const copiedName = `${prefix}copied-private-user-site`;
      const copied = join(home, ".claude", "projects", copiedName, "memory");
      const live = join(
        home,
        ".claude",
        "projects",
        `${home.replace(/[^A-Za-z0-9]/gu, "-")}-site`,
        "memory",
      );
      write(join(copied, "MEMORY.md"), "notebook\n".repeat(40));
      const old = new Date(Date.now() - 40 * 86_400_000);
      const note = join(copied, "old.md");
      write(note, "Waiting on PR #41\n");
      utimesSync(note, old, old);
      try {
        const scan = run("--scan");
        const json = run("--json");
        const query = run("usage", "query", "memory-weight", "--json");
        for (const result of [scan, json, query]) {
          expect(result.status).toBe(0);
          expect(result.stdout).not.toContain(copiedName);
        }
        expect(scan.stdout).toContain("memory:~unknown-");
        const { sections } = JSON.parse(query.stdout);
        expect(sections[0].rows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ project: expect.stringMatching(/^~unknown-/u), stale: 1 }),
            expect.objectContaining({ project: "~-site", stale: 1 }),
          ]),
        );
        const { findings } = parseReport(JSON.parse(json.stdout));
        expect(
          findings
            .filter((finding) => /^(?:heavy|stale)-memory$/u.test(finding.rule))
            .map((finding) => finding.item),
        ).toEqual(["memory:~-site"]);
        expect(existsSync(join(live, `${C.memoryFile}.md`))).toBe(true);
      } finally {
        rmSync(copied, { recursive: true, force: true });
      }
    },
  );

  it("reports an oversized index with no transcripts or other setup", () => {
    const isolated = mkdtempSync(join(root, "only-memory-"));
    const runOnly = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], {
        encoding: "utf8",
        cwd: isolated,
        env: {
          ...env,
          HOME: isolated,
          USERPROFILE: isolated,
          XDG_CACHE_HOME: join(isolated, ".cache"),
        },
      });
    const folder = isolated.replace(/[^A-Za-z0-9]/gu, "-");
    const bytes = 1024 * 1024 + 1;
    write(join(isolated, ".claude", "projects", folder, "memory", "MEMORY.md"), "x".repeat(bytes));
    const text = runOnly();
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("Long memory index: ~");
    expect(text.stdout).not.toContain("nothing to measure");
    const report = parseReport(JSON.parse(runOnly("--json").stdout));
    expect(report.sheet.flatMap((sheet) => sheet.lines)).toHaveLength(0);
    const heavy = report.findings.find((finding) => finding.rule === "heavy-memory");
    expect(heavy?.evidence).toMatchObject({ oversizedBytes: bytes });
    expect(heavy?.evidence).not.toHaveProperty("chars");
    const result = JSON.parse(runOnly("usage", "query", "memory-weight", "--json").stdout);
    expect(result.sections[0].rows).toEqual([
      { project: "~", files: 1, bytes, lines: null, stale: 0 },
    ]);
    expect(result.coverage[0]).toMatchObject({ matched: 0, total: 1 });
    expect(result.notes.join(" ")).toContain("Line counts were not measured");
  });

  it("names a command that works when a home has no chats", () => {
    const empty = mkdtempSync(join(root, "no-chats-"));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], {
        encoding: "utf8",
        cwd: empty,
        env: {
          ...env,
          HOME: empty,
          USERPROFILE: empty,
          XDG_CACHE_HOME: join(empty, ".cache"),
          XDG_CONFIG_HOME: join(empty, ".config"),
        },
      });
    for (const flags of [[], ["--full"]]) {
      const command = /`npx loadsheet ([^`]+)`/u.exec(run(...flags).stdout)![1]!;
      const followed = run(...command.split(" "));
      expect(followed.status).toBe(0);
      expect(followed.stdout).toContain("Come back after your next one.");
    }
  });

  it.skipIf(process.platform === "win32")(
    "uses launch-local settings in a home Git repository",
    () => {
      const repoHome = mkdtempSync(join(root, "repo-home-"));
      const cwd = join(repoHome, "src");
      const repoEnv = { ...env, HOME: repoHome, XDG_CACHE_HOME: join(repoHome, ".cache") };
      try {
        write(join(repoHome, ".claude", "settings.local.json"), '{"autoMemoryEnabled":true}');
        const local = join(cwd, ".claude", "settings.local.json");
        write(local, '{"autoMemoryEnabled":false}');
        const project = repoHome.replace(/[^A-Za-z0-9]/gu, "-");
        write(join(repoHome, ".claude", "projects", project, "memory", "MEMORY.md"), "one\n");
        const git = spawnSync("git", ["init"], { cwd: repoHome, env: repoEnv, encoding: "utf8" });
        expect(git.status, git.stderr).toBe(0);
        const rows = () => {
          const result = spawnSync(
            process.execPath,
            [cli, "usage", "query", "memory-weight", "--json"],
            {
              cwd,
              env: repoEnv,
              encoding: "utf8",
            },
          );
          expect(result.error).toBeUndefined();
          expect(result.status, result.stderr).toBe(0);
          return JSON.parse(result.stdout).sections[0].rows;
        };
        expect(rows()).toEqual([]);
        write(local, '{"autoMemoryEnabled":true}');
        expect(rows()).toContainEqual(expect.objectContaining({ project: "~" }));
      } finally {
        rmSync(repoHome, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "uses the main checkout's local memory setting from subdirectories and worktrees",
    () => {
      const main = join(home, "main-checkout");
      const linked = join(home, "linked-checkout");
      const subdir = join(main, "src");
      mkdirSync(subdir, { recursive: true });
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: main, env, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
      };
      git("init");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "seed",
      );
      git("worktree", "add", "--detach", linked);
      write(join(main, ".claude", "settings.local.json"), '{"autoMemoryEnabled":false}');
      const memory = join(
        home,
        ".claude",
        "projects",
        main.replace(/[^A-Za-z0-9]/gu, "-"),
        "memory",
      );
      write(join(memory, "MEMORY.md"), "one\n");
      const query = (cwd: string) => {
        const result = spawnSync(
          process.execPath,
          [cli, "usage", "query", "memory-weight", "--json"],
          {
            cwd,
            env,
            encoding: "utf8",
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("~-site");
        return result.stdout;
      };
      try {
        for (const cwd of [main, subdir, linked])
          expect(query(cwd)).not.toContain("~-main-checkout");

        const launchLocal = join(subdir, ".claude", "settings.local.json");
        write(launchLocal, '{"autoMemoryEnabled":true}');
        expect(query(subdir)).not.toContain("~-main-checkout");
        rmSync(join(main, ".claude", "settings.local.json"));
        write(launchLocal, '{"autoMemoryEnabled":false}');
        expect(query(subdir)).not.toContain("~-main-checkout");
        rmSync(launchLocal);
        for (const enabled of [true, false]) {
          write(
            join(main, ".claude", "settings.json"),
            JSON.stringify({ autoMemoryEnabled: !enabled }),
          );
          write(
            join(subdir, ".claude", "settings.json"),
            JSON.stringify({ autoMemoryEnabled: enabled }),
          );
          const output = query(subdir);
          expect(output.includes("~-main-checkout")).toBe(enabled);
        }
      } finally {
        rmSync(memory, { recursive: true, force: true });
      }
    },
  );

  it.concurrent("usage query skill-weight counts the skills the sessions loaded", async () => {
    const run = isolatedRun();
    const answer = JSON.parse(
      (await run("usage", "query", "skill-weight", ...since, "--json")).stdout,
    );
    expect(answer.sections[0].rows).toEqual([
      expect.objectContaining({ skill: "brew-notes", loads: 1 }),
      expect.objectContaining({ skill: "tide-table", loads: 1 }),
    ]);
  });

  it("usage query preserves cache entries outside its date range", () => {
    const path = join(home, ".claude", "projects", home.replaceAll("/", "-"), "older.jsonl");
    const timestamp = new Date(Date.now() - 61 * 86_400_000);
    write(
      path,
      jsonl([
        {
          type: "user",
          entrypoint: "cli",
          sessionId: "older",
          timestamp: timestamp.toISOString(),
          cwd: home,
          message: { role: "user", content: [{ type: "text", text: "hello" }] },
        },
      ]),
    );
    utimesSync(path, timestamp, timestamp);
    const cacheFile = join(cache, "loadsheet", "claude-code.cache");
    /** The files the append-only cache holds: the last `F` line per key wins, and `D F` removes one. */
    const cachedFiles = (text: string) => {
      const files = new Set<string>();
      for (const line of text.split("\n").slice(1, -1)) {
        const [kind, first, second] = line.split("\t");
        if (kind === "F") files.add(first!);
        if (kind === "D" && first === "F") files.delete(second!);
      }
      return files;
    };
    try {
      expect(run("usage").status).toBe(0);
      const warm = readFileSync(cacheFile, "utf8");
      expect(cachedFiles(warm).size).toBe(2);
      expect(run("usage", "query", "spend-share", ...since).status).toBe(0);
      expect(readFileSync(cacheFile, "utf8")).toBe(warm);
    } finally {
      rmSync(path);
    }
  });

  it.concurrent.each([
    ["--sql", "select 1"],
    ["--split-at", "2026-12-01"],
  ])("usage thread rejects %s", async (flag, value) => {
    const run = isolatedRun();
    const result = await run("usage", "thread", "missing", flag, value);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(flag);
    expect(result.stderr).toContain("loadsheet usage thread");
  });

  it.concurrent.each(["since", "until", "split-at"])(
    "usage query rejects a nonexistent --%s day",
    async (flag) => {
      const run = isolatedRun();
      const result = await run("usage", "query", "spend-share", `--${flag}`, "2026-02-31");
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`--${flag} takes a day as YYYY-MM-DD`);
    },
  );

  it("usage query labels Codex main and subagent first turns as recorded sessions", () => {
    const timestamp = new Date().toISOString();
    const path = join(home, ".codex", "sessions", "2026", "11", "20", "rollout-subagent.jsonl");
    write(
      path,
      jsonl([
        {
          type: "session_meta",
          timestamp,
          payload: {
            id: "subagent",
            timestamp,
            cwd: home,
            originator: "codex_cli_rs",
            thread_source: "subagent",
          },
        },
        {
          type: "event_msg",
          timestamp,
          payload: { type: "token_count", info: { last_token_usage: { input_tokens: 9100 } } },
        },
      ]),
    );
    try {
      const result = run(
        "usage",
        "query",
        "first-turn-context",
        "--harness",
        "codex",
        ...since,
        "--json",
      );
      expect(result.status).toBe(0);
      const answer = JSON.parse(result.stdout);
      expect(answer.sections[0]).toMatchObject({
        title: "Recorded sessions",
        rows: [expect.objectContaining({ sessions: 2, measured: 2, mean: 5000 })],
      });
      expect(answer.coverage[0].join).toContain("recorded sessions");
    } finally {
      rmSync(path);
    }
  });

  it.concurrent("usage query wakes counts the pull request's update by its kind alone", async () => {
    const run = isolatedRun();
    const answer = JSON.parse((await run("usage", "query", "wakes", ...since, "--json")).stdout);
    expect(answer.sections[0].rows).toEqual([{ kind: "pull", wakes: 1, threads: 1 }]);
  });

  it.skipIf(hasSqlAuthorizer).concurrent(
    "usage query --sql explains the missing runtime capability",
    async () => {
      const run = isolatedRun();
      const result = await run("usage", "query", ...since, "--sql", "select 1");
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(
        /--sql: .*needs node:sqlite|--sql: node:sqlite with setAuthorizer is required/u,
      );
    },
  );

  it("usage query --sql explains when SQLite is disabled", () => {
    const result = spawnSync(
      process.execPath,
      ["--no-experimental-sqlite", cli, "usage", "query", ...since, "--sql", "select 1"],
      { encoding: "utf8", cwd: home, env },
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "--sql: needs node:sqlite; remove --no-experimental-sqlite if set",
    );
  });

  it.runIf(hasSqlAuthorizer).concurrent("usage query --sql, every row of every table", async () => {
    const run = isolatedRun();
    for (const table of [
      "tokens",
      "conversations",
      "sessions",
      "skill_calls",
      "items",
      "runs",
      "first_turns",
      "wakes",
    ]) {
      const result = await run(
        "usage",
        "query",
        ...since,
        "--sql",
        `select * from ${table}`,
        "--json",
      );
      expect(result.status).toBe(0);
      expect(leaks(result.stdout + result.stderr)).toEqual([]);
      expect(result.stdout).not.toContain(root);
      const answer = JSON.parse(result.stdout);
      expect(answer.experimental).toBe(true);
      expect(answer.rows.length).toBeGreaterThan(0);
      expect(findCanary(answer, canaries)).toEqual([]);
    }
    const text = await run(
      "usage",
      "query",
      ...since,
      "--sql",
      "select model, sum(requests) from tokens group by model",
    );
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("model\tsum(requests)");
    expect(text.stdout).toContain("claude-opus");
    expect(leaks(text.stdout + text.stderr)).toEqual([]);
  });

  it.runIf(hasSqlAuthorizer).concurrent(
    "usage query --sql preserves a single column's heading and full values",
    async () => {
      const run = isolatedRun();
      const label = "full project name";
      const prefix = "a-long-shared-project-name-prefix";
      const result = await run(
        "usage",
        "query",
        ...since,
        "--sql",
        `select '${prefix}-one' as "${label}" union all select '${prefix}-two'`,
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`\n${label}\n${prefix}-one\n${prefix}-two\n`);
    },
  );

  it
    .runIf(hasSqlAuthorizer)
    .concurrent.each([
      "drop table tokens",
      "select 1; drop table tokens",
      "insert into items (id) values ('x')",
      "attach database 'x.db' as x",
      "pragma table_info(tokens)",
      "select * from pragma_table_info('tokens')",
    ])("usage query --sql refuses %s", async (sql) => {
    const run = isolatedRun();
    const result = await run("usage", "query", ...since, "--sql", sql);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/not authorized|prohibited|takes one SELECT statement/u);
    expect(readdirSync(home)).not.toContain("x.db");
  });

  it.concurrent("the Scan a fleet host prints for --scan", async () => {
    const run = isolatedRun();
    const result = await run("--scan", "--days", "3650");
    expect(result.status).toBe(0);
    expect(leaks(result.stdout + result.stderr)).toEqual([]);
    expect(findCanary(parseScan(JSON.parse(result.stdout)), canaries)).toEqual([]);
    expect(result.stdout).not.toContain(root);
  });

  it.concurrent("the page loadsheet build writes", async () => {
    const run = isolatedRun();
    const out = join(root, "site");
    const result = await run("build", "--out", out);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(leaks(readFileSync(join(out, "index.html"), "utf8"))).toEqual([]);
    expect(await findCanaryInDir(out, canaries)).toEqual([]);
  });

  it("the page loadsheet --ui serves", async () => {
    const child = spawn(process.execPath, [cli, "--ui"], { cwd: home, env });
    try {
      const port = await new Promise<number>((done, failed) => {
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString();
          const match = /http:\/\/127\.0\.0\.1:(\d+)\//u.exec(out);
          if (match) done(Number(match[1]));
        });
        child.on("exit", (code) => failed(new Error(`exited ${code}`)));
      });
      const page = await fetch(`http://127.0.0.1:${port}/`);
      expect(page.status).toBe(200);
      const body = await page.text();
      expect(body).toContain("brew-notes");
      expect(leaks(body)).toEqual([]);
      expect(body).not.toContain(root);
    } finally {
      child.kill("SIGINT");
    }
  });

  it("the page a text report writes to the cache folder", () => {
    expect(run().status).toBe(0);
    const reports = join(cache, "loadsheet", "reports");
    const [name] = readdirSync(reports);
    const page = readFileSync(join(reports, name!), "utf8");
    expect(page).toContain("brew-notes");
    expect(leaks(page)).toEqual([]);
    expect(page).not.toContain(root);
  });

  it("the cache folder's files", async () => {
    // The page holds the Report on the user's own machine, with the skills' descriptions; the scan
    // cache holds none of them.
    rmSync(join(cache, "loadsheet", "reports"), { force: true, recursive: true });
    expect(run("--json").status).toBe(0);
    const files = readdirSync(cache, { recursive: true, withFileTypes: true }).filter((entry) =>
      entry.isFile(),
    );
    expect(files.length).toBeGreaterThan(0);
    expect(await findCanaryInDir(cache, [...all, root])).toEqual([]);
    for (const name of readdirSync(home).filter((entry) => entry.startsWith(".cache-"))) {
      const dir = join(home, name);
      rmSync(join(dir, "loadsheet", "reports"), { force: true, recursive: true });
      expect(await findCanaryInDir(dir, [...all, root])).toEqual([]);
    }
  });
});
