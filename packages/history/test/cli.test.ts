import { spawn, spawnSync } from "node:child_process";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { beforeEach, expect, it, onTestFinished } from "vite-plus/test";
import { readHistory } from "../src/index.ts";

const CLI = NodePath.join(import.meta.dirname, "../dist/cli.mjs");
const CONFIG = NodePath.join(import.meta.dirname, "../../harnesses/test/fixtures/messages");
let home: string;
let out: string;

beforeEach(async () => {
  home = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-history-cli-"));
  const temp = home;
  onTestFinished(() => NodeFS.rm(temp, { recursive: true, force: true }));
  out = NodePath.join(home, "history.jsonl");
});

const run = (env = process.env, output = out, flags: string[] = []) =>
  spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript,if(process.platform!=='win32')process.umask(0o022)",
      CLI,
      "--since",
      "2026-01-10",
      "--until",
      "2026-01-11",
      "--out",
      output,
      ...flags,
    ],
    {
      encoding: "utf8",
      env: {
        ...env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: CONFIG,
        CODEX_HOME: home,
        PI_CODING_AGENT_DIR: home,
        PI_CODING_AGENT_SESSION_DIR: NodePath.join(home, "sessions"),
      },
    },
  );

it.skipIf(process.platform === "win32")(
  "writes new export files with owner-only permissions",
  async () => {
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect((await NodeFS.stat(out)).mode & 0o777).toBe(0o600);
    expect(await NodeFS.readFile(out, "utf8")).toContain("CANARY-LS-prompt");
  },
);

it("keeps JSON diagnostics separate from the JSONL export", () => {
  const baseline = run(process.env, "-", ["--format=text"]);
  const json = run(process.env, "-", ["--json"]);
  expect(baseline.status, baseline.stderr).toBe(0);
  expect(json.status, json.stderr).toBe(0);
  expect(json.stdout).toBe(baseline.stdout);
  const rows = json.stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(rows).toHaveLength(15);
  expect(rows[0]).toMatchObject({
    kind: "prompt",
    text: "CANARY-LS-prompt rename the helper in the sidebar",
  });
  expect(JSON.parse(json.stderr)).toMatchObject({
    status: "ok",
    result: { prompts: 12, replies: 3 },
  });
});

it("accepts readerly's --full rerun without truncating the note", () => {
  const flags = ["--format=agent", "--max-chars=1"];
  const limited = run(process.env, "-", flags);
  expect(limited.status, limited.stderr).toBe(0);
  expect(limited.stderr).toContain("--full");
  expect(limited.stderr).not.toContain("Wrote 12 prompts and 3 replies.");

  const full = run(process.env, "-", [...flags, "--full"]);
  expect(full.status, full.stderr).toBe(0);
  expect(full.stderr).toContain("Wrote 12 prompts and 3 replies.");
  expect(full.stdout).toBe(limited.stdout);
});

it("refuses to overwrite a file", async () => {
  await NodeFS.writeFile(out, "keep this\n");
  const result = run();
  expect(result.status, result.stderr).toBe(1);
  expect(await NodeFS.readFile(out, "utf8")).toBe("keep this\n");
});

it("isolates Pi sessions from an inherited session directory", async () => {
  const override = NodePath.join(home, "not-a-directory");
  await NodeFS.writeFile(override, "");
  const result = run({ ...process.env, PI_CODING_AGENT_SESSION_DIR: override });
  expect(result.status, result.stderr).toBe(0);
});

it("prints the package version for --version and -v", async () => {
  const { version } = JSON.parse(
    await NodeFS.readFile(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  for (const flag of ["--version", "-v"]) {
    const result = spawnSync(process.execPath, [CLI, flag], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(version);
  }
});

it("prints the same help with either spelling and still validates reader options", () => {
  const help = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  const full = help("--help", "--format=text");
  expect(full.stdout).toMatch(/^Usage: loadsheet-history /);
  for (const flag of ["-h", "--help"]) {
    const result = help(flag);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(full.stdout);
    expect(result.stderr).toBe("");
  }
  expect(help("--help", "--format=invalid").status).toBe(2);
});

it("reports unknown flags, extra arguments, bad times, and reversed ranges with exit 2", async () => {
  const runRaw = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });

  for (const [args, message] of [
    [["--bogus"], "Unknown option '--bogus'"],
    [["extra"], "Unexpected argument 'extra'"],
    [["--since", "nope"], "Not a time: nope"],
    [["--until", "nope"], "Not a time: nope"],
    [["--since", "2026-01-12", "--until", "2026-01-10", "--out", out], "is after --until"],
  ] as const) {
    const result = runRaw(...args);
    expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBe(2);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain("loadsheet-history --help");
  }
  await expect(NodeFS.stat(out)).rejects.toThrow();
});

it("produces byte-identical stdout and --out output for 0 rows, small rows, and multi-chunk >512 KB output", async () => {
  // 0 rows (empty window)
  const emptyOut = NodePath.join(home, "empty.jsonl");
  const emptyStdout = spawnSync(
    process.execPath,
    [CLI, "--since", "2020-01-01", "--until", "2020-01-02", "--out", "-"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: home,
        CODEX_HOME: home,
        PI_CODING_AGENT_DIR: home,
        PI_CODING_AGENT_SESSION_DIR: NodePath.join(home, "sessions"),
      },
    },
  );
  expect(emptyStdout.status, emptyStdout.stderr).toBe(0);
  expect(emptyStdout.stdout).toBe("");
  expect(emptyStdout.stderr).toContain("Wrote 0 prompts and 0 replies.");

  const emptyFile = spawnSync(
    process.execPath,
    [CLI, "--since", "2020-01-01", "--until", "2020-01-02", "--out", emptyOut],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: home,
        CODEX_HOME: home,
        PI_CODING_AGENT_DIR: home,
        PI_CODING_AGENT_SESSION_DIR: NodePath.join(home, "sessions"),
      },
    },
  );
  expect(emptyFile.status, emptyFile.stderr).toBe(0);
  expect(await NodeFS.readFile(emptyOut, "utf8")).toBe("");

  // Small rows (existing fixture)
  const smallStdout = run(process.env, "-");
  const smallFileRun = run(process.env, out);
  expect(smallStdout.status, smallStdout.stderr).toBe(0);
  expect(smallFileRun.status, smallFileRun.stderr).toBe(0);
  const smallDisk = await NodeFS.readFile(out, "utf8");
  expect(smallDisk).toBe(smallStdout.stdout);

  // Large multi-chunk output (>512 KiB with multi-byte UTF-8)
  const bigClaude = NodePath.join(home, "big-claude");
  const projectDir = NodePath.join(bigClaude, "projects", "-tmp-big");
  await NodeFS.mkdir(projectDir, { recursive: true });
  const sessionId = "5e55d000-0000-4000-8000-00000000000d";
  const baseMs = Date.parse("2026-01-10T10:00:00.000Z");
  const payload = "café 🚀 streaming payload ".repeat(24);
  const lines: string[] = [];
  for (let i = 0; i < 1200; i += 1) {
    lines.push(
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: "user",
        message: { role: "user", content: `${payload}#${i}` },
        timestamp: new Date(baseMs + i * 10).toISOString(),
        entrypoint: "cli",
        cwd: "/tmp/big",
        version: "2.1.0",
        sessionId,
        uuid: `0d000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      }),
    );
  }
  await NodeFS.writeFile(NodePath.join(projectDir, `${sessionId}.jsonl`), `${lines.join("\n")}\n`);

  const bigEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: bigClaude,
    CODEX_HOME: home,
    PI_CODING_AGENT_DIR: home,
    PI_CODING_AGENT_SESSION_DIR: NodePath.join(home, "sessions"),
  };
  const expectedRows = await readHistory({
    place: { home, env: bigEnv, cwd: process.cwd() },
    since: Date.parse("2026-01-10"),
    until: Date.parse("2026-01-11"),
  });
  const expected = expectedRows.map((row) => `${JSON.stringify(row)}\n`).join("");
  expect(Buffer.byteLength(expected, "utf8")).toBeGreaterThan(512 * 1024);

  const bigOut = NodePath.join(home, "big.jsonl");
  const bigFileRun = spawnSync(
    process.execPath,
    [CLI, "--since", "2026-01-10", "--until", "2026-01-11", "--out", bigOut],
    { encoding: "utf8", env: bigEnv },
  );
  expect(bigFileRun.status, bigFileRun.stderr).toBe(0);
  const bigDisk = await NodeFS.readFile(bigOut);
  expect(bigDisk.equals(Buffer.from(expected, "utf8"))).toBe(true);

  const bigStdoutRun = spawnSync(
    process.execPath,
    [CLI, "--since", "2026-01-10", "--until", "2026-01-11", "--out", "-"],
    { encoding: "utf8", env: bigEnv, maxBuffer: 10 * 1024 * 1024 },
  );
  expect(bigStdoutRun.status, bigStdoutRun.stderr).toBe(0);
  expect(bigStdoutRun.stdout).toBe(expected);

  // Early EPIPE on multi-chunk stdout exits cleanly (not a failure).
  const epipeExit = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [CLI, "--since", "2026-01-10", "--until", "2026-01-11", "--out", "-"],
      { env: bigEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.once("data", () => {
      child.stdout.destroy();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code));
  });
  expect(epipeExit).toBe(0);
});

it("prints formatted help with only readerly subpaths available", () => {
  const hook = `import { registerHooks } from "node:module";
    registerHooks({ resolve(name, context, next) {
      if (name === "readerly") throw new Error("loaded readerly root");
      return next(name, context);
    } });`;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(hook),
      CLI,
      "--help",
      "--format=text",
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Usage: loadsheet-history");
});
