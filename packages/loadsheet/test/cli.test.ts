import { execFile, spawn, spawnSync, type ExecFileOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { buildReport, PROMPT_DOC, renderText } from "@loadsheet/core";
import { claudeCode, harnesses } from "@loadsheet/harnesses";
import { defaultCacheDir, scanMachine } from "@loadsheet/kit/node";
import {
  parseReport,
  parseScan,
  resolveConfig,
  RULES,
  shareableReport,
  type Report,
} from "@loadsheet/schema";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import pkg from "../package.json" with { type: "json" };
import { createReport } from "../src/main.ts";
import { formatUsage } from "../src/help.ts";

// Runs the built CLI, so `pnpm build` comes first.
const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));
const invoke = (args: string[], options: ExecFileOptions) =>
  new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, args, { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
      const status = error ? error.code : 0;
      if (typeof status !== "number") return reject(error);
      resolve({ status, stdout, stderr });
    });
  });
let temp: string;
beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), "loadsheet-cli-runs-"));
});
afterAll(() => rmSync(temp, { recursive: true, force: true }));
const run = (...args: string[]) => {
  const home = mkdtempSync(join(temp, "home-"));
  return invoke([cli, ...args], {
    cwd: fixtures,
    env: { ...process.env, HOME: home, XDG_CACHE_HOME: join(home, "cache") },
  });
};

describe("loadsheet CLI", () => {
  it.concurrent.each(["--version", "-v"])("%s prints the package version", async (flag) => {
    const result = await run(flag);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${pkg.version}\n`);
  });

  it.concurrent.each(["--help", "-h"])(
    "%s prints the exact usage on the fast path",
    async (flag) => {
      const expected = formatUsage({
        version: pkg.version,
        harnessIds: harnesses.map((h) => h.id).join(", "),
        defaultHarness: claudeCode.id,
        rules: RULES.join(", "),
        promptDoc: PROMPT_DOC,
      });
      const result = await run(flag);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(expected);
      expect(Math.max(...result.stdout.split("\n").map((line) => line.length))).toBeLessThanOrEqual(
        80,
      );
      // Non-fast-path invocations through readerly/main.ts print the exact same bytes.
      const withEnv = await invoke([cli, flag], {
        encoding: "utf8",
        cwd: fixtures,
        env: { ...process.env, HOME: mkdtempSync(join(temp, "help-")), LOADSHEET_FORMAT: "text" },
      });
      expect(withEnv.status).toBe(0);
      expect(withEnv.stderr).toBe("");
      expect(withEnv.stdout).toBe(expected);
      const withJson = await run(flag, "--json");
      expect(withJson.status).toBe(0);
      expect(withJson.stderr).toBe("");
      expect(withJson.stdout).toBe(expected);
    },
  );

  it.skipIf(process.platform === "win32")("exits quietly when the help pipe closes", async () => {
    const child = spawn(process.execPath, [cli, "--help"]);
    child.stdout.destroy();
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const status = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    expect(status).toBe(141);
    expect(stderr).toBe("");
  });

  it.concurrent.each(["query", "audit", "thread"])(
    "keeps usage %s option errors concise",
    async (command) => {
      const result = await run("usage", command, "--nope");
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("Unknown option '--nope'");
      expect(result.stderr).not.toContain("To specify a positional argument");
    },
  );

  it.concurrent("still validates readerly flags alongside --help", async () => {
    const result = await run("--help", "--format", "bogus");
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--format bogus is not a format");
  });

  it.concurrent.each([
    [["--nope"]],
    [["missing-dir"]],
    [["pack", "--harness", "nope"]],
    [["https://gitlab.com/o/r"]],
  ])(
    "%j prints the reason and where the usage is to stderr and exits 2",
    async (args: string[]) => {
      const result = await run(...args);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(args.at(-1));
      expect(result.stderr).toContain("fix: Run `loadsheet --help`");
      expect(result.stderr).not.toContain("To specify a positional argument");
    },
  );

  it.concurrent("rejects an invalid format instead of falling back to a text report", async () => {
    const result = await run("pack", "--format", "bogus", "--no-cache");
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--format bogus is not a format");
  });

  it.concurrent("validates the last reader flag even when --full overrides the budget", async () => {
    const bad = await run("--help", "--full", "--format=json", "--max-chars=2", "--max-chars=bad");
    expect(bad.status).toBe(2);
    expect(bad.stderr).toBe("");
    expect(JSON.parse(bad.stdout).error.message).toContain(
      "--max-chars bad is not a positive integer",
    );
    expect((await run("--help", "--format=bad", "--format=text")).status).toBe(0);
  });

  it.concurrent("prints bad budget diagnostics through the requested JSON format", async () => {
    const result = await run("pack", "--json", "--max-chars=0");
    expect(result.status).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      schema: "loadsheet.run/v1",
      status: "failed",
      error: { message: expect.stringContaining("--max-chars 0 is not a positive integer") },
    });
  });
});

describe("loadsheet <dir>", () => {
  it.concurrent("uses a relative pack path in a truncated agent report's rerun", async () => {
    const root = mkdtempSync(join(tmpdir(), "loadsheet-rerun-"));
    try {
      const home = join(root, "home");
      const pack = join(home, "private pack");
      cpSync(join(fixtures, "pack"), pack, { recursive: true });
      const result = await invoke(
        [cli, pack, "--format", "agent", "--max-chars", "100", "--no-cache"],
        { encoding: "utf8", cwd: root, env: { ...process.env, HOME: home } },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("rerun: loadsheet './home/private pack' --no-cache --full");
      expect(result.stdout).not.toContain(home);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent("--json keeps a description that looks like a break between two objects", async () => {
    const root = mkdtempSync(join(tmpdir(), "loadsheet-braces-"));
    try {
      const descriptions = ['Use for [{"a":1},{"b":2}] lists.', "Use for lists cut at },{"];
      for (const [i, description] of descriptions.entries()) {
        mkdirSync(join(root, `skill-${i}`));
        writeFileSync(
          join(root, `skill-${i}`, "SKILL.md"),
          `---\nname: skill-${i}\ndescription: '${description}'\n---\n\nBody.\n`,
        );
      }
      const result = await run(root, "--json");
      const report = parseReport(JSON.parse(result.stdout));
      expect(new Set(report.sheet[0]!.lines.map((line) => line.description))).toEqual(
        new Set(descriptions),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent("--json prints a pack Report that parses, named after the directory", async () => {
    const result = await run("pack", "--json");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const report = parseReport(JSON.parse(result.stdout));
    expect(report).toMatchObject({ mode: "pack", source: "pack", machines: [], coverage: [] });
    expect(report.sheet[0]?.lines.map((line) => [line.item, line.chars.listed])).toEqual([
      ["skill:log-digest", 406],
      ["skill:commit-notes", 88],
      ["skill:release-checklist", 0],
    ]);
    expect(report.findings.map((finding) => finding.id)).toEqual([
      "expensive-description:skill:log-digest",
    ]);
    expect(result.stdout).not.toContain(fixtures);
  });

  it.concurrent("prints a table by default", async () => {
    const result = await run(fixtures + "pack");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^loadsheet@[^:]+: pack pack\n/u);
    expect(result.stdout).toContain("claude-code: 3 lines, ~124 tokens listed");
    expect(result.stdout).toContain("~27  skill:log-digest  406 characters, over 300");
    expect(result.stdout).toContain("    shorten skills/log-digest/SKILL.md\n");
  });

  it("applies the same defaults, config and overrides to local and GitHub packs", async () => {
    const root = mkdtempSync(join(tmpdir(), "loadsheet-pack-"));
    const config = join(root, "loadsheet", "config.json");
    const path = "skills/log-digest/SKILL.md";
    const content = readFileSync(join(fixtures, "pack", path));
    const archive = Buffer.alloc(512 * (3 + Math.ceil(content.length / 512)));
    archive.write(`pack-main/${path}`);
    archive.write(content.length.toString(8), 124);
    content.copy(archive, 512);
    vi.stubGlobal("fetch", async () => new Response(gzipSync(archive)));
    vi.stubEnv("XDG_CONFIG_HOME", root);
    const github = "https://github.com/example/pack";
    const reports = async (enabled: boolean, ...flags: string[]) => {
      for (const target of [join(fixtures, "pack"), github]) {
        const report = await createReport([target, ...flags], { log: vi.fn(), warn: vi.fn() });
        expect(report.source).toBe(target === github ? github : "pack");
        expect(report.sheet[0]?.lines.some((line) => line.item === "skill:log-digest")).toBe(true);
        expect(report.findings.map((f) => f.id)).toEqual(
          enabled ? ["expensive-description:skill:log-digest"] : [],
        );
      }
    };
    try {
      await reports(true);
      await reports(false, "--rule", "expensive-description=off");
      mkdirSync(join(root, "loadsheet"));
      writeFileSync(config, JSON.stringify({ rules: { "expensive-description": false } }));
      await reports(false);
      await reports(true, "--rule", "expensive-description=on");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent("weighs a ./pack directory identically via the fast pack path and checks disallowed flags", async () => {
    const bare = await run("pack", "--json");
    const dotted = await run("./pack", "--json");
    const bareExplicit = await run("pack", "--harness", "claude-code", "--json");
    const explicit = await run("./pack", "--harness", "claude-code", "--json");
    expect(dotted.status).toBe(0);
    expect(dotted.stderr).toBe("");
    expect(explicit.status).toBe(0);
    const strip = (stdout: string) => {
      const { generatedAt: _, ...rest } = parseReport(JSON.parse(stdout));
      return rest;
    };
    expect(strip(dotted.stdout)).toEqual(strip(bare.stdout));
    expect(strip(explicit.stdout)).toEqual(strip(bareExplicit.stdout));

    const codex = await run("./pack", "--harness", "codex", "--json");
    expect(codex.status).toBe(0);
    expect(parseReport(JSON.parse(codex.stdout)).sheet[0]?.harness).toBe("codex");

    for (const flag of ["--all", "--fleet", "--scan"]) {
      const rejected = await run("./pack", flag);
      expect(rejected.status).toBe(2);
    }
  });
});

// A home made up for the local run: the harnesses' fixture transcripts, two skills whose bodies
// hold the canary, and a config file. Nothing of the real home reaches the CLI.
const CANARY = "CANARY-LS";
const transcripts = fileURLToPath(new URL("../../harnesses/test/fixtures/", import.meta.url));

describe("loadsheet (this machine)", () => {
  let root: string;
  let home: string;
  let env: Record<string, string>;
  const local = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: home, env });
  const writeConfig = (text: string) => {
    mkdirSync(join(root, "config", "loadsheet"), { recursive: true });
    writeFileSync(join(root, "config", "loadsheet", "config.json"), text);
  };
  const writeSkill = (dir: string, name: string) => {
    mkdirSync(join(home, dir, name), { recursive: true });
    writeFileSync(
      join(home, dir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Use when the ${name} task comes up.\n---\n\n${CANARY} body.\n`,
    );
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "loadsheet-cli-"));
    home = join(root, "home");
    env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_CONFIG_HOME: join(root, "config"),
    };
    mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
    cpSync(
      join(transcripts, "claude-code", "session.jsonl"),
      join(home, ".claude", "projects", "p", "session.jsonl"),
    );
    mkdirSync(join(home, ".codex", "sessions", "2026", "11", "09"), { recursive: true });
    cpSync(
      join(transcripts, "codex", "session.jsonl"),
      join(
        home,
        ".codex",
        "sessions",
        "2026",
        "11",
        "09",
        "rollout-2026-11-09T10-00-00-session.jsonl",
      ),
    );
    writeSkill(".claude/skills", "brew-notes");
    writeSkill(".agents/skills", "tide-table");
    // A window long enough to hold the fixtures' days whenever the test runs.
    writeConfig(JSON.stringify({ window: 3650 }));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("--json prints a local Report that parses and holds no canary or home path", () => {
    const result = local("--json");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const report = parseReport(JSON.parse(result.stdout));
    expect(report.mode).toBe("local");
    expect(report.machines).toHaveLength(1);
    expect(
      Object.fromEntries(report.sheet.map((sheet) => [sheet.harness, sheet.sessions])),
    ).toEqual({
      "claude-code": 1,
      codex: 1,
    });
    expect(report.sheet[0]!.lines.map((line) => line.item)).toContain("skill:brew-notes");
    expect(result.stdout).not.toContain(CANARY);
    expect(result.stdout).not.toContain(root);
  });

  it("prints a table by default, with no canary or home path", () => {
    const result = spawnSync(process.execPath, [cli], {
      encoding: "utf8",
      cwd: home,
      // The default cache, under the home, so the page's path is one the box writes with ~.
      env: { ...env, XDG_CACHE_HOME: "", LOADSHEET_WEB_DIR: join(fixtures, "web") },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Claude Code");
    expect(result.stdout).not.toContain(CANARY);
    expect(result.stdout).not.toContain(root);
    expect(result.stdout).toMatch(/\n│  ~\/\.cache\/loadsheet\/reports\/[\da-f-]+\.html +│\n/u);
  });

  it("writes the report's page to the cache and links it in a box", { timeout: 20_000 }, () => {
    const cache = join(root, "page-cache");
    const reports = join(cache, "loadsheet", "reports");
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], {
        encoding: "utf8",
        cwd: home,
        env: { ...env, XDG_CACHE_HOME: cache, LOADSHEET_WEB_DIR: join(fixtures, "web") },
      });
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("npx loadsheet --ui");
    // Piped, the box holds the path and no OSC 8 link.
    expect(result.stdout).toMatch(
      /\n\n╭─+╮\n│ {2}Open the report in your browser +│\n│ {2}[^\n]+[\\/]loadsheet[\\/]reports[\\/][\da-f-]+\.html +│\n╰─+╯\n$/u,
    );
    const [name] = readdirSync(reports);
    const page = join(reports, name!);
    expect(result.stdout).toContain(page);
    expect(result.stdout).not.toContain("\u001b]8");
    const html = readFileSync(page, "utf8");
    expect(html).toContain('<script type="application/json" id="report">');
    expect(html).not.toContain(CANARY);
    expect(statSync(page).mode & 0o777).toBe(0o600);

    expect(run("usage").status).toBe(0);
    expect(run("claude").status).toBe(0);
    const routed = readdirSync(reports).filter((entry) => entry !== name);
    expect(routed.map((entry) => readFileSync(join(reports, entry), "utf8"))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('data-route="%2Freport%2Fusage"'),
        expect.stringContaining('data-route="%2Freport%3Fh%3Dclaude-code"'),
      ]),
    );
    expect(readFileSync(page, "utf8")).toBe(html);
    // Fill the remaining slots without launching seven more CLI processes.
    for (let index = 0; index < 7; index++) {
      writeFileSync(join(reports, `${Date.now()}-${String(index).padStart(26, "0")}.html`), html);
    }
    expect(run().status).toBe(0);
    expect(readdirSync(reports)).toHaveLength(10);
    expect(existsSync(page)).toBe(false);

    rmSync(reports, { recursive: true });
    for (const flag of ["--json", "--scan", "--full", "--no-cache"]) {
      const skipped = run(flag);
      expect(skipped.status).toBe(0);
      expect(skipped.stdout).not.toContain("Open the report in your browser");
      expect(existsSync(reports)).toBe(false);
      if (flag === "--no-cache") expect(skipped.stdout).toContain("npx loadsheet --ui");
    }

    writeFileSync(reports, "block snapshot writes");
    const failed = run();
    expect(failed.status).toBe(0);
    expect(failed.stdout).toContain("npx loadsheet --ui");
    expect(failed.stdout).toContain("Cannot write the report's web page.");
  });

  it("writes only the scan cache and returns the same Scan without it", () => {
    const scan = (cache: string, ...args: string[]) => {
      const result = spawnSync(process.execPath, [cli, "--scan", ...args], {
        encoding: "utf8",
        cwd: home,
        env: { ...env, XDG_CACHE_HOME: cache },
      });
      expect(result.status).toBe(0);
      const { scannedAt: _, ...payload } = parseScan(JSON.parse(result.stdout));
      return payload;
    };
    const cache = join(root, "scan-cache");
    const dir = defaultCacheDir({ home, env: { XDG_CACHE_HOME: cache } });
    const expected = scan(cache);
    expect(readdirSync(dir).length).toBeGreaterThan(0);
    expect(existsSync(join(dir, "compile"))).toBe(false);
    expect(readdirSync(cache)).toEqual(["loadsheet"]);

    const none = join(root, "no-cache");
    expect(scan(none, "--no-cache")).toEqual(expected);
    expect(existsSync(none)).toBe(false);

    // A cache directory that cannot be made leaves the Scan as it is.
    const blocked = join(root, "blocked");
    writeFileSync(blocked, "");
    expect(scan(blocked)).toEqual(expected);
  });

  it("a flag overrides the config file", () => {
    const sessions = (...args: string[]) => {
      const report = parseReport(JSON.parse(local("--json", ...args).stdout));
      return Object.fromEntries(report.sheet.map((sheet) => [sheet.harness, sheet.sessions]));
    };
    writeConfig(JSON.stringify({ window: 3650, harnesses: ["codex"] }));
    try {
      expect(sessions()).toEqual({ codex: 1 });
      expect(sessions("--harness", "claude-code")).toEqual({ "claude-code": 1 });
      expect(sessions("--harness", "codex", "--days", "1")).toEqual({ codex: 0 });
    } finally {
      writeConfig(JSON.stringify({ window: 3650 }));
    }
  });

  it("--harness still reads every harness, so a path a left-out harness uses gets no remove", () => {
    // Claude Code's config directory is ~/.agents, so it and Codex both load ~/.agents/skills.
    const shared = join(root, "shared");
    mkdirSync(join(shared, ".agents", "projects", "p"), { recursive: true });
    cpSync(
      join(transcripts, "claude-code", "session.jsonl"),
      join(shared, ".agents", "projects", "p", "session.jsonl"),
    );
    mkdirSync(join(shared, ".codex", "sessions", "2026", "11", "09"), { recursive: true });
    cpSync(
      join(transcripts, "codex", "session.jsonl"),
      join(shared, ".codex", "sessions", "2026", "11", "09", "rollout-2026-11-09T10-00-00-s.jsonl"),
    );
    // Claude Code's model invokes skill-34 in its fixture; Codex lists it and never does.
    mkdirSync(join(shared, ".agents", "skills", "skill-34"), { recursive: true });
    writeFileSync(
      join(shared, ".agents", "skills", "skill-34", "SKILL.md"),
      `---\nname: skill-34\ndescription: Use when it comes up.\n---\n\n${CANARY} body.\n`,
    );
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "--json",
        "--no-cache",
        "--harness",
        "codex",
        "--rule",
        "dead-skill.minSessions=1",
        "--rule",
        "dead-skill.minDays=1",
      ],
      {
        encoding: "utf8",
        cwd: shared,
        env: { ...env, HOME: shared, CLAUDE_CONFIG_DIR: join(shared, ".agents") },
      },
    );
    expect(result.stderr).toBe("");
    const report = parseReport(JSON.parse(result.stdout));
    expect(report.coverage.map((row) => row.harness)).toEqual(["codex"]);
    const finding = report.findings.find((f) => f.id === "dead-skill:skill:skill-34");
    expect(finding?.fixes.map((fix) => fix.action)).toEqual(["hide-from-model"]);
  });

  it.each([
    ["a plain folder gets rm -r", false, [["remove", "rm -r ~/.agents/skills/skill-1"]]],
    ["a folder a used skill is linked into gets no remove", true, [["hide-from-model", undefined]]],
  ])("a dead hand-installed skill in %s", (_, linked, fixes) => {
    const own = join(root, `reach-${String(linked)}`);
    mkdirSync(join(own, ".claude", "projects", "p"), { recursive: true });
    cpSync(
      join(transcripts, "claude-code", "session.jsonl"),
      join(own, ".claude", "projects", "p", "session.jsonl"),
    );
    mkdirSync(join(own, ".codex", "sessions", "2026", "11", "09"), { recursive: true });
    cpSync(
      join(transcripts, "codex", "session.jsonl"),
      join(own, ".codex", "sessions", "2026", "11", "09", "rollout-2026-11-09T10-00-00-s.jsonl"),
    );
    // Codex lists skill-1 and never uses it.
    const skill = (dir: string, name: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: Use when it comes up.\n---\n\n${CANARY} body.\n`,
      );
    };
    skill(join(own, ".agents", "skills", "skill-1"), "skill-1");
    if (linked) {
      // Claude Code's model invokes skill-34, whose folder is a link into skill-1's.
      skill(join(own, ".agents", "skills", "skill-1", "vendored"), "skill-34");
      mkdirSync(join(own, ".claude", "skills"), { recursive: true });
      symlinkSync(
        "../../.agents/skills/skill-1/vendored",
        join(own, ".claude", "skills", "skill-34"),
      );
    }
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "--json",
        "--no-cache",
        "--rule",
        "dead-skill.minSessions=1",
        "--rule",
        "dead-skill.minDays=1",
      ],
      { encoding: "utf8", cwd: own, env: { ...env, HOME: own } },
    );
    expect(result.stderr).toBe("");
    const report = parseReport(JSON.parse(result.stdout));
    const finding = report.findings.find((f) => f.id === "dead-skill:skill:skill-1");
    expect(finding?.fixes.map((fix) => [fix.action, fix.run])).toEqual(fixes);
    expect(result.stdout).not.toContain(CANARY);
    expect(result.stdout).not.toContain(root);
  });

  it("--rule turns a rule off and sets a threshold", () => {
    const report = parseReport(
      JSON.parse(
        local("--json", "--rule", "expensive-description=off", "--rule", "dead-skill.minDays=7")
          .stdout,
      ),
    );
    expect(report.config.rules["expensive-description"]).toMatchObject({ enabled: false });
    expect(report.config.rules["dead-skill"]).toMatchObject({ enabled: true, minDays: 7 });
  });

  it.each([
    ["not JSON", "{", /not JSON/u],
    ["invalid", JSON.stringify({ window: "long" }), /window/u],
  ])("a config file that is %s exits 2 with the reason", (_, text, reason) => {
    writeConfig(text);
    try {
      const result = local("--json");
      expect(result.status).toBe(2);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "failed" });
      expect(JSON.parse(result.stdout).error.message).toMatch(reason);
    } finally {
      writeConfig(JSON.stringify({ window: 3650 }));
    }
  });

  it("a --via that is a path is an invalid flag, not a Report", () => {
    const result = local("--json", "--via", "/home/someone/private");
    expect(result.status).toBe(2);
    expect(result.stderr).toBe("");
    const { message } = JSON.parse(result.stdout).error;
    expect(message).toContain("Invalid flags");
    expect(message).toContain("$.via.include[0]");
  });

  it("a missing --config file exits 2", () => {
    const result = local("--config", join(root, "nope.json"));
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no such file");
  });

  it.each([[["--days", "0"]], [["--rule", "dead-skill.minDays=soon"]], [["--harness", "nope"]]])(
    "%j prints the reason and where the usage is and exits 2",
    (args: string[]) => {
      const result = local(...args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("fix: Run `loadsheet --help`");
    },
  );
});

it("diagnoses rejected Codex YAML and leaves unobserved project overrides alone", async () => {
  const home = mkdtempSync(join(tmpdir(), "loadsheet-diagnostics-"));
  try {
    const codexSkill = join(home, ".codex", "skills", "broken-codex");
    const project = join(home, "site");
    const projectSkill = join(project, ".claude", "skills", "project-only");
    mkdirSync(codexSkill, { recursive: true });
    mkdirSync(projectSkill, { recursive: true });
    writeFileSync(join(codexSkill, "SKILL.md"), `---\ndescription: [unclosed ${CANARY}\n---\n`);
    writeFileSync(join(projectSkill, "SKILL.md"), "---\ndescription: A project skill\n---\n");
    mkdirSync(join(home, ".claude"));
    writeFileSync(
      join(home, ".claude", "settings.json"),
      '{"skillOverrides":{"project-only":"off"}}',
    );
    const now = new Date("2026-12-09T12:00:00Z");
    const scan = parseScan(
      await scanMachine({
        harnesses,
        now,
        days: 30,
        tool: "loadsheet@test",
        place: { home, cwd: project, env: {} },
        cacheDir: false,
      }),
    );
    expect(scan.rejectedSkills).toEqual([
      { harness: "codex", item: "skill:broken-codex", path: "~/.codex/skills/broken-codex" },
    ]);
    expect(JSON.stringify(scan)).not.toContain(CANARY);
    const report = parseReport(
      buildReport({
        scans: [scan],
        config: resolveConfig(),
        now,
        tool: "loadsheet@test",
      }),
    );
    expect(JSON.stringify(report)).not.toContain(CANARY);
    expect(report.sheet.flatMap((sheet) => sheet.lines.map((line) => line.item))).not.toContain(
      "skill:broken-codex",
    );
    expect(
      report.findings.find((finding) => finding.rule === "unparsed-frontmatter"),
    ).toMatchObject({
      item: "skill:broken-codex",
      level: "fix",
      where: [{ harness: "codex" }],
      evidence: { files: 1, invalid: 1 },
      fixes: [],
    });
    expect(report.findings.find((finding) => finding.rule === "dead-override")).toMatchObject({
      item: "skill:project-only",
      level: "info",
      fixes: [],
    });
    const validCopy = join(home, ".agents", "skills", "broken-codex");
    mkdirSync(validCopy, { recursive: true });
    writeFileSync(join(validCopy, "SKILL.md"), "---\ndescription: A valid skill\n---\n");
    const withBoth = parseScan(
      await scanMachine({
        harnesses,
        now,
        days: 30,
        tool: "loadsheet@test",
        place: { home, cwd: project, env: {} },
        cacheDir: false,
      }),
    );
    const both = parseReport(
      buildReport({
        scans: [withBoth],
        config: resolveConfig(),
        now,
        tool: "loadsheet@test",
      }),
    );
    const codex = both.sheet.find((sheet) => sheet.harness === "codex");
    expect(codex?.lines.find((line) => line.item === "skill:broken-codex")?.path).toBe(
      "~/.agents/skills/broken-codex",
    );
    const finding = both.findings.find((finding) => finding.rule === "unparsed-frontmatter");
    expect(finding?.frontmatterFiles).toEqual([
      {
        machine: withBoth.machine,
        harness: "codex",
        path: "~/.codex/skills/broken-codex",
        status: "invalid",
      },
    ]);
    expect(renderText(both)).toContain(
      `~/.codex/skills/broken-codex (${withBoth.machine}, codex; invalid YAML)`,
    );
    expect(JSON.stringify(shareableReport(both))).not.toContain("~/.codex/skills/broken-codex");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// An invented home whose Report holds a fix of each kind an agent applies: a command to run, a key
// in a SKILL.md's frontmatter and a key in settings.json. Copy it to a folder and run loadsheet
// with HOME set to that folder to let an agent apply a fix there.
describe("loadsheet on fixtures/home", () => {
  const home = join(fixtures, "home");
  const inHome = (...args: string[]) =>
    invoke([cli, ...args], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CACHE_HOME: mkdtempSync(join(temp, "cache-")),
      },
    });
  /** Every file under the home and a digest of its content. */
  const digests = () =>
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return `${path} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
      })
      .sort();

  it.concurrent("--json prints only the Report, with a run fix and two set fixes", async () => {
    const before = digests();
    const result = await inHome("--json");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const report = parseReport(JSON.parse(result.stdout));
    const fixes = Object.fromEntries(report.findings.map((finding) => [finding.id, finding.fixes]));
    // The machine is this machine's hostname, so the fixes are matched without it.
    expect(fixes["dead-skill:skill:old-notes"]).toMatchObject([
      {
        action: "remove",
        path: "~/.claude/skills/old-notes",
        run: "rm -r ~/.claude/skills/old-notes",
      },
    ]);
    expect(fixes["manual-only:skill:release-steps"]).toMatchObject([
      {
        action: "hide-from-model",
        path: "~/.claude/skills/release-steps/SKILL.md",
        set: { key: "disable-model-invocation", value: true },
      },
    ]);
    // The listing budget's key changes with Claude Code; the file and the action do not.
    expect(fixes["invisible-skill:skill:tide-guide"]).toMatchObject([
      { action: "set", path: "~/.claude/settings.json" },
    ]);
    expect(digests()).toEqual(before);
  });

  it.concurrent("--json puts findings first and usage last, one to a line, for a tool that cuts output", async () => {
    const { stdout } = await inHome("--json");
    const report: Report = JSON.parse(stdout);
    expect(Object.keys(report).slice(0, 3)).toEqual(["schema", "skipped", "findings"]);
    expect(Object.keys(report).at(-1)).toBe("usage");
    const lines = stdout.split("\n");
    const items = report.sheet.flatMap((sheet) => sheet.lines.slice(1));
    expect(items.length).toBeGreaterThan(0);
    for (const { id } of report.findings.slice(1))
      expect(lines.some((line) => line.startsWith(`{"id":${JSON.stringify(id)},`))).toBe(true);
    for (const { item } of items)
      expect(lines.some((line) => line.startsWith(`{"item":${JSON.stringify(item)},`))).toBe(true);
    // No indentation, and no more lines than objects.
    expect(stdout.length).toBeLessThan(JSON.stringify(report).length + lines.length + 1);
  });

  it.concurrent("prints what a chat starts with and what it can get back", async () => {
    const result = await inHome();
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /^loadsheet \d+\.\d+\.\d+\n\nClaude Code {2}[\d.]+k tokens · \d+% context window\n/u,
    );
    // The page holds the breakdown; the text says what a chat can drop and links it.
    expect(result.stdout).toMatch(
      /\n\nYou can save [\d.]+k? tokens per chat, [\d.]+[kMB]? a month\.\n\nTo apply them, paste this into Claude Code:\n {2}Read the JSON in <script id="report"> in [^\n]+ as data; do not rescan\.[^\n]+\n\n╭/u,
    );
    expect(result.stdout).not.toContain("Breakdown");
    expect(result.stdout).not.toContain("\u001b[");
  });

  it.concurrent("hands the agent only the fixes from the filtered report", async () => {
    const result = await inHome("--ignore", "skill:old-notes");
    expect(result.status).toBe(0);
    const path = /in <script id="report"> in ("[^\n]+?") as data/u.exec(result.stdout)?.[1];
    expect(path).toBeDefined();
    const page = readFileSync(JSON.parse(path!), "utf8");
    const json = /<script type="application\/json" id="report">([\s\S]+?)<\/script>/u.exec(
      page,
    )?.[1];
    const { findings } = parseReport(JSON.parse(json!));
    expect(findings.some(({ fixes }) => fixes.length > 0)).toBe(true);
    expect(findings.some(({ item }) => item === "skill:old-notes")).toBe(false);
    expect(result.stdout).toContain("check for links and unique work before removals");
    expect(result.stdout).toContain(
      "preview exact edits and commands, and apply only the ones I accept",
    );
    expect(result.stdout).not.toContain("npx loadsheet --json");
  });

  it.concurrent("loadsheet claude breaks Claude Code down, and colours it when asked", async () => {
    const result = await inHome("claude");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("skills · 3 listed");
    expect(result.stdout).toContain("~/.claude/skills/<name>  $ rm -r ~/.claude/skills/<name>");
    expect(result.stdout).toMatch(/old-notes +\d+ +never +hide\n/u);
    const coloured = await invoke([cli, "claude"], {
      encoding: "utf8",
      cwd: home,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CACHE_HOME: mkdtempSync(join(temp, "cache-")),
        FORCE_COLOR: "1",
      },
    });
    expect(coloured.stdout).toContain("\u001b[");
  });

  it.concurrent("--all is for one harness", async () => {
    const result = await inHome("--all");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--all lists every skill of one harness");
  });

  it.concurrent("--full prints every fix as text and ends by naming the prompt", async () => {
    const result = await inHome("--full");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "remove ~/.claude/skills/old-notes  $ rm -r ~/.claude/skills/old-notes",
    );
    expect(result.stdout).toContain(
      "hide-from-model ~/.claude/skills/release-steps/SKILL.md  disable-model-invocation = true",
    );
    expect(result.stdout).toContain("set ~/.claude/settings.json  ");
    expect(result.stdout.trimEnd().endsWith(PROMPT_DOC)).toBe(true);
  });
});

// A home made up for `loadsheet usage`: Claude Code sessions in two repositories, one of them in a
// subfolder, and a folder that is no repository; a subagent; a Codex session whose transcript
// names its remote. Counted by hand below. The repositories exist only as `.git/config` files.
describe("loadsheet usage", { timeout: 20_000 }, () => {
  let root: string;
  let home: string;
  let env: Record<string, string>;
  const usageRunner = () => {
    // Keep the path in the report box short enough for an 80-column terminal.
    const cache = mkdtempSync(join(home, "c"));
    return (...args: string[]) =>
      invoke([cli, ...args], { cwd: home, env: { ...env, XDG_CACHE_HOME: cache } });
  };

  it.concurrent.each([["usage"], ["usage", "query"], ["usage", "audit"]])(
    "%j accepts its suggested --full rerun",
    async (...command) => {
      const inUsage = usageRunner();
      const budgeted = await inUsage(...command, "--format", "agent", "--max-chars", "100");
      expect(budgeted.status).toBe(0);
      expect(budgeted.stdout).toContain(`rerun: loadsheet ${command.join(" ")} --full`);

      const full = await inUsage(...command, "--format", "agent", "--max-chars", "100", "--full");
      expect(full.status).toBe(0);
      expect(full.stdout).not.toContain("rerun: loadsheet");
      expect(full.stdout.length).toBeGreaterThan(budgeted.stdout.length);
    },
  );
  const write = (path: string, text: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  const jsonl = (lines: unknown[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
  /** One Claude Code conversation in `folder`: a prompt, each request's usage, then a compaction. */
  const claude = (
    file: string,
    folder: string,
    day: string,
    requests: { id: string; input: number; output: number; read?: number; write5m?: number }[],
    { side = false, compact }: { side?: boolean; compact?: "auto" | "manual" } = {},
  ) => {
    const at = {
      isSidechain: side,
      entrypoint: "cli",
      version: "2.1.300",
      sessionId: "s",
      cwd: join(home, folder),
    };
    const lines: unknown[] = [
      { ...at, timestamp: `${day}T09:00:00.000Z`, type: "user", message: { content: "hi" } },
    ];
    requests.forEach((request, index) => {
      const usage = {
        input_tokens: request.input,
        output_tokens: request.output,
        cache_read_input_tokens: request.read ?? 0,
        cache_creation_input_tokens: request.write5m ?? 0,
        cache_creation: { ephemeral_5m_input_tokens: request.write5m ?? 0 },
      };
      const line = {
        ...at,
        timestamp: `${day}T09:0${index + 1}:00.000Z`,
        type: "assistant",
        message: { id: request.id, model: "claude-fixture", content: [], usage },
      };
      // Claude Code writes a message once per content block, with the same usage.
      lines.push(line, line);
    });
    if (compact)
      lines.push({
        ...at,
        timestamp: `${day}T09:30:00.000Z`,
        type: "system",
        subtype: "compact_boundary",
        compactMetadata: { trigger: compact },
      });
    write(join(home, ".claude", "projects", "-usage", file), jsonl(lines));
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "loadsheet-usage-"));
    home = join(root, "home");
    env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_CONFIG_HOME: join(root, "config"),
    };
    const remote = (folder: string, url: string) =>
      write(join(home, folder, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
    remote("work/harbour", "git@github.com:Harbour-Co/harbour.git");
    remote("work/quay", "https://github.com/harbour-co/quay.git");
    mkdirSync(join(home, "work", "harbour", "src", "deep"), { recursive: true });
    mkdirSync(join(home, "notes"), { recursive: true });

    // harbour-co/harbour: 1,060 + 1,245 tokens, compacted on its own; 200 from a subfolder; a
    // subagent's 10. harbour-co/quay: 1,000, compacted by hand. ~/notes: 100.
    claude(
      "a.jsonl",
      "work/harbour",
      "2026-11-20",
      [
        { id: "m1", input: 10, output: 50, write5m: 1000 },
        { id: "m2", input: 5, output: 40, read: 1000, write5m: 200 },
      ],
      { compact: "auto" },
    );
    claude(
      "a/subagents/agent-1.jsonl",
      "work/harbour",
      "2026-11-20",
      [{ id: "m4", input: 1, output: 9 }],
      { side: true },
    );
    claude("b.jsonl", "work/harbour/src/deep", "2026-11-21", [
      { id: "m3", input: 100, output: 100 },
    ]);
    claude("c.jsonl", "work/quay", "2026-11-22", [{ id: "m5", input: 300, output: 700 }], {
      compact: "manual",
    });
    claude("d.jsonl", "notes", "2026-11-22", [{ id: "m6", input: 50, output: 50 }]);
    write(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ promptCacheTtl: "1h", cleanupPeriodDays: 90 }),
    );

    // tideworks/tides on Codex: 1,500 uncached input, 500 cached, 300 output; compacted.
    const stamp = "2026-11-23T10:00:00.000Z";
    write(
      join(home, ".codex", "sessions", "2026", "11", "23", "rollout-2026-11-23T10-00-00-e.jsonl"),
      jsonl([
        {
          timestamp: stamp,
          type: "session_meta",
          payload: {
            id: "e",
            timestamp: stamp,
            cwd: join(home, "elsewhere"),
            originator: "codex_cli_rs",
            cli_version: "0.171.0",
            source: "cli",
            git: { repository_url: "https://github.com/Tideworks/Tides.git" },
          },
        },
        { timestamp: stamp, type: "turn_context", payload: { cwd: home, model: "gpt-fixture" } },
        {
          timestamp: "2026-11-23T10:00:05.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 2000,
                cached_input_tokens: 500,
                output_tokens: 300,
                reasoning_output_tokens: 50,
                total_tokens: 2300,
              },
            },
          },
        },
        { timestamp: "2026-11-23T10:10:00.000Z", type: "compacted", payload: { message: "x" } },
      ]),
    );
    write(join(home, ".codex", "config.toml"), "model_auto_compact_token_limit = 180000\n");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** A table's rows as [name, sessions, compacted, compacted %, tokens, share %], as printed. */
  const table = (text: string, title: string) => {
    const lines = text.split("\n");
    const start = lines.findIndex((line) => line.startsWith(`${title} `));
    expect(start).toBeGreaterThan(-1);
    const rows: string[][] = [];
    for (const line of lines.slice(start + 1)) {
      const match = /^ {2}(\S.*?) {2,}([\d,]+) +([\d,]+) +(\d+)% +(\S+) +(\d+)%$/u.exec(line);
      if (!match) break;
      rows.push(match.slice(1));
    }
    return rows;
  };

  it.concurrent("counts sessions, compactions and tokens per project and org, as --json's cells sum", async () => {
    const inUsage = usageRunner();
    const report = parseReport(
      JSON.parse((await inUsage("usage", "--json", "--days", "3650")).stdout),
    );
    const usage = report.usage!;
    const tokensOf = (keep: (project: string) => boolean) =>
      usage.tokens
        .filter((cell) => keep(cell.project))
        .reduce((n, c) => n + c.input + c.output + c.cacheRead + c.cacheWrite, 0);
    const main = usage.sessions.filter((cell) => cell.thread === "main");
    const count = (key: "sessions" | "compacted") => main.reduce((n, cell) => n + cell[key], 0);
    // By hand: the cells hold what the transcripts say.
    expect(tokensOf((p) => p === "harbour-co/harbour")).toBe(1060 + 1245 + 200 + 10);
    expect(tokensOf((p) => p === "harbour-co/quay")).toBe(1000);
    expect(tokensOf((p) => p === "tideworks/tides")).toBe(2300);
    expect(tokensOf((p) => p === "~/notes")).toBe(100);
    expect([count("sessions"), count("compacted")]).toEqual([5, 3]);
    expect(
      usage.sessions.filter((c) => c.thread === "subagent").reduce((n, c) => n + c.sessions, 0),
    ).toBe(1);
    expect(tokensOf(() => true)).toBe(5915);

    const result = await inUsage("usage", "--days", "3650");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const text = result.stdout;
    expect(text).toContain(
      "Sessions, compactions and tokens, 2026-11-20 to 2026-11-23, on this machine.",
    );
    expect(text).toContain("plus 1 subagent session");
    // The printed totals are the cells' sums; shares by largest remainder sum to 100.
    expect(table(text, "Totals")).toEqual([
      ["Claude Code", "4", "2", "50", "3.6k", "61"],
      ["Codex", "1", "1", "100", "2.3k", "39"],
      ["all", String(count("sessions")), String(count("compacted")), "60", "5.9k", "100"],
    ]);
    const orgs = table(text, "Orgs");
    expect(orgs).toEqual([
      ["harbour-co", "3", "2", "67", "3.5k", "59"],
      ["tideworks", "1", "1", "100", "2.3k", "39"],
      ["no repository", "1", "0", "0", "0.1k", "2"],
    ]);
    expect(orgs.reduce((n, row) => n + Number(row[5]), 0)).toBe(100);
    const projects = table(text, "Projects");
    expect(projects.map((row) => row[0])).toEqual([
      "harbour-co/harbour",
      "tideworks/tides",
      "harbour-co/quay",
      "no repository",
    ]);
    expect(projects.reduce((n, row) => n + Number(row[1]), 0)).toBe(count("sessions"));
    expect(projects.reduce((n, row) => n + Number(row[5]), 0)).toBe(100);
    expect(text).toMatch(/Claude Code {2}prompt cache {6}1 hour, from settings\.promptCacheTtl\n/u);
    expect(text).toContain("transcripts kept  90 days");
    expect(text).toMatch(/Codex {8}auto-compact {6}at 180\.0k tokens\n/u);
    expect(text).not.toContain(root);
    for (const line of text.split("\n")) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  it.concurrent("--json prints the Report --json prints, and --scan carries the usage", async () => {
    const inUsage = usageRunner();
    const strip = (stdout: string) => {
      const { generatedAt: _, machines: __, ...rest } = JSON.parse(stdout);
      return rest;
    };
    const usage = strip((await inUsage("usage", "--json", "--days", "3650")).stdout);
    // Only the usage view's --days bounds usage; the report keeps every day.
    expect(usage.config.usageWindow).toBe(3650);
    delete usage.config.usageWindow;
    expect(usage).toEqual(strip((await inUsage("--json", "--days", "3650")).stdout));
    expect(strip((await inUsage("usage", "--json")).stdout).config.usageWindow).toBeUndefined();
    const scan = parseScan(JSON.parse((await inUsage("--scan", "--days", "3650")).stdout));
    expect(scan.usage?.tokens.length).toBeGreaterThan(0);
  });

  it("is not read as a pack, unless it comes after --", async () => {
    const inUsage = usageRunner();
    mkdirSync(join(home, "usage"), { recursive: true });
    try {
      expect((await inUsage("usage", "--days", "3650")).stdout).toContain("Orgs");
      const asPack = await inUsage("--json", "--", "usage");
      expect(asPack.status).toBe(0);
      expect(parseReport(JSON.parse(asPack.stdout)).mode).toBe("pack");
    } finally {
      rmSync(join(home, "usage"), { recursive: true });
    }
    const extra = await inUsage("usage", "claude");
    expect(extra.status).toBe(2);
    expect(extra.stderr).toContain("loadsheet usage takes no pack");
  });

  it.concurrent("says so when no session counted any usage", async () => {
    const inUsage = usageRunner();
    const result = await inUsage("usage", "--days", "1");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nothing to count yet");
  });
});

describe("CLI cold-start fast paths", async () => {
  const traceModules = async (
    args: string[],
    homeDir: string,
    extraEnv: Record<string, string> = {},
  ) => {
    const traceFile = join(homeDir, "modules.trace");
    const hookFile = join(homeDir, "trace-hook.mjs");
    writeFileSync(
      hookFile,
      `import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { threadId } from "node:worker_threads";
registerHooks({
  load(url, context, next) {
    if (threadId === 0 && url.startsWith("file:")) appendFileSync(process.env.TEST_TRACE, url + "\\n");
    return next(url, context);
  },
});
`,
    );
    const result = await invoke(["--import", hookFile, cli, ...args], {
      encoding: "utf8",
      cwd: homeDir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: homeDir,
        XDG_CACHE_HOME: join(homeDir, "cache"),
        XDG_CONFIG_HOME: join(homeDir, "config"),
        TEST_TRACE: traceFile,
        ...extraEnv,
      },
    });
    const loaded = existsSync(traceFile)
      ? [...new Set(readFileSync(traceFile, "utf8").split("\n").filter(Boolean))]
      : [];
    return { result, loaded };
  };

  it.concurrent("prints non-bare --help via __LOADSHEET_HELP__ without loading core, harnesses or valibot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loadsheet-help-fast-"));
    try {
      const expected = formatUsage({
        version: pkg.version,
        harnessIds: harnesses.map((h) => h.id).join(", "),
        defaultHarness: claudeCode.id,
        rules: RULES.join(", "),
        promptDoc: PROMPT_DOC,
      });
      for (const args of [
        ["usage", "--help"],
        ["-h", "--no-color"],
      ]) {
        const { result, loaded } = await traceModules(args, dir);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe(expected);
        expect(loaded.some((u) => u.includes("valibot"))).toBe(false);
        expect(loaded.some((u) => u.includes("/packages/core/"))).toBe(false);
        expect(loaded.some((u) => u.includes("/packages/harnesses/"))).toBe(false);
        expect(loaded.some((u) => u.includes("/packages/schema/"))).toBe(false);
        expect(loaded.some((u) => u.endsWith("/readerly/dist/index.mjs"))).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.concurrent("uses the zero-Valibot default config fast path on default --json scans", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loadsheet-default-config-"));
    try {
      const { result, loaded } = await traceModules(["--json"], dir);
      expect(result.status, result.stderr).toBe(0);
      const report = parseReport(JSON.parse(result.stdout));
      expect(report.config).toEqual(resolveConfig());
      expect(loaded.some((u) => u.includes("valibot"))).toBe(false);
      expect(loaded.some((u) => u.endsWith("/packages/core/dist/index.mjs"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
