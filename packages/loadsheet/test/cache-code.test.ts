import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { codePackages } from "../../kit/src/node/cache-key.ts";
import { ADAPTER_MODULES, SCAN_WORKER } from "../src/common.ts";

// Traces the source and built CLI, so `pnpm build` comes first.
const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const transcripts = fileURLToPath(new URL("../../harnesses/test/fixtures/", import.meta.url));

/** What loads every module the process and its worker threads load, in a file, a thread per line. */
const TRACE = `
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { threadId } from "node:worker_threads";
registerHooks({
  load(url, context, next) {
    if (url.startsWith("file:")) appendFileSync(process.env.LOADSHEET_TRACE, threadId + "\\t" + url + "\\n");
    return next(url, context);
  },
});
`;

/** Starts the scan worker, as `scanMachine` does, and stops it once its modules are loaded. */
const START_WORKER = `
import { Worker } from "node:worker_threads";
const worker = new Worker(new URL(process.env.LOADSHEET_WORKER));
worker.on("online", () => setTimeout(() => worker.terminate(), 500));
`;

const packageDir = (file: string) => {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return realpathSync(dir);
  }
  throw new Error(`no package holds ${file}`);
};

/** Where a package is installed for the one in `from`, as Node finds it. */
const installedFor = (from: string, name: string) => {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = join(dir, "node_modules", name);
    if (existsSync(join(found, "package.json"))) return realpathSync(found);
    if (dir === dirname(dir)) throw new Error(`${name} is not installed for ${from}`);
  }
};

/** The packages under the ones named, and those, as directories. */
const closure = (roots: readonly string[]) => {
  const seen = new Set<string>();
  const visit = (dir: string) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      visit(installedFor(dir, name));
    }
  };
  for (const root of roots) visit(root);
  return seen;
};

describe("the scan cache's key covers the code that reads transcripts", () => {
  let root: string;
  let traced: { thread: string; file: string }[];
  let worker: { thread: string; file: string }[];
  const keyed = new Set(codePackages(ADAPTER_MODULES));
  const workerFile = realpathSync(fileURLToPath(SCAN_WORKER));

  const run = (script: string[], trace: string, env: Record<string, string>) => {
    const result = spawnSync(process.execPath, ["--import", join(root, "trace.mjs"), ...script], {
      encoding: "utf8",
      cwd: join(root, "home"),
      env: {
        PATH: process.env.PATH ?? "",
        HOME: join(root, "home"),
        XDG_CACHE_HOME: join(root, "cache"),
        XDG_CONFIG_HOME: join(root, "config"),
        LOADSHEET_TRACE: trace,
        ...env,
      },
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return readFileSync(trace, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [thread, url] = line.split("\t");
        return { thread: thread!, file: realpathSync(fileURLToPath(url!)) };
      });
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "loadsheet-trace-"));
    const home = join(root, "home");
    writeFileSync(join(root, "trace.mjs"), TRACE);
    writeFileSync(join(root, "start-worker.mjs"), START_WORKER);
    mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
    cpSync(
      join(transcripts, "claude-code", "session.jsonl"),
      join(home, ".claude", "projects", "p", "session.jsonl"),
    );
    mkdirSync(join(home, ".codex", "sessions", "2026", "11", "09"), { recursive: true });
    cpSync(
      join(transcripts, "codex", "session.jsonl"),
      join(home, ".codex", "sessions", "2026", "11", "09", "rollout-2026-11-09T10-00-00-s.jsonl"),
    );
    mkdirSync(join(root, "config", "loadsheet"), { recursive: true });
    writeFileSync(join(root, "config", "loadsheet", "config.json"), '{"window":3650}');
    const source = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    traced = run([source, "--json"], join(root, "run.trace"), {});
    // The pool starts workers only for a large read, so one is started on its own.
    worker = run([join(root, "start-worker.mjs")], join(root, "worker.trace"), {
      LOADSHEET_WORKER: SCAN_WORKER.href,
    }).filter((entry) => entry.thread !== "0");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("covers every package loaded by the bundled CLI and its worker", () => {
    const main = run([cli, "--json"], join(root, "bundled.trace"), {});
    const bundledWorker = run(
      [join(root, "start-worker.mjs")],
      join(root, "bundled-worker.trace"),
      {
        LOADSHEET_WORKER: new URL("../dist/scan-worker.mjs", import.meta.url).href,
      },
    ).filter((entry) => entry.thread !== "0");
    const dir = packageDir(cli);
    const adapters = installedFor(dir, "whohosts");
    const packages = (entries: typeof main) => new Set(entries.map(({ file }) => packageDir(file)));
    expect(packages(main)).toEqual(new Set([dir, adapters, installedFor(dir, "readerly")]));
    expect(packages(bundledWorker)).toEqual(new Set([dir, adapters]));
  });

  it("ships the bundled readers and validators with their licenses", () => {
    const { dependencies } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    expect(Object.keys(dependencies).filter((name) => name.startsWith("@loadsheet/"))).toEqual([]);
    for (const name of ["tinyaml", "valibot"]) {
      expect(dependencies).not.toHaveProperty(name);
      const license = readFileSync(new URL(`../dist/${name}-LICENSE.md`, import.meta.url), "utf8");
      expect(license).toContain("MIT License");
    }
  });

  it("holds the package of every module the worker thread loads", () => {
    // Not a vacuous trace: the worker loaded the adapters, kit and what they parse with.
    const names = new Set(worker.map(({ file }) => packageDir(file)));
    expect(worker.length).toBeGreaterThan(10);
    expect(names.size).toBeGreaterThan(3);
    const outside = [...names].filter((dir) => !keyed.has(dir));
    // The worker's own file is hashed by `scanMachine`, as the `worker` it runs.
    expect(outside).toEqual([packageDir(workerFile)]);
    expect(worker.filter(({ file }) => outside.includes(packageDir(file)))).toEqual([
      expect.objectContaining({ file: workerFile }),
    ]);
  });

  it("holds the package of every module a run loads on its main thread, but the command's", () => {
    // What a run loads outside the key builds the command, the Report and its output from a Scan,
    // which the cache holds none of: the CLI, `@loadsheet/core`, `readerly`, `fleethosts` and what
    // only those use. A package a reader needs in the CLI's place would be outside this list.
    const cliDir = packageDir(fileURLToPath(new URL("../package.json", import.meta.url)));
    const outside = closure(
      ["@loadsheet/core", "readerly", "fleethosts"].map((name) => installedFor(cliDir, name)),
    );
    outside.add(cliDir);
    for (const dir of keyed) outside.delete(dir);
    const names = new Set(traced.map(({ file }) => packageDir(file)));
    expect(names.size).toBeGreaterThan(3);
    const stray = [...names].filter((dir) => !keyed.has(dir) && !outside.has(dir));
    expect(stray).toEqual([]);
    expect([...names].some((dir) => keyed.has(dir))).toBe(true);
  });
});
