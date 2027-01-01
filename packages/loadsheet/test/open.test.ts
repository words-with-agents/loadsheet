import { execFile, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompressSync, gunzipSync } from "node:zlib";
import { parseReport, resolveConfig, type Report } from "@loadsheet/schema";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import {
  injectReport,
  openPage,
  pruneSnapshots,
  readWebTemplate,
  shouldOpen,
  webDir,
  writePage,
} from "../src/page.ts";
import { writeReportJson } from "../src/main.ts";

const person = { reader: "terminal", format: "text", env: {} };

describe("shouldOpen", () => {
  it("opens for a person at a terminal", () => {
    expect(shouldOpen(person)).toBe(true);
  });

  it.each([
    ["an agent", { reader: "agent", format: "agent" }],
    ["CI", { reader: "ci", format: "text" }],
    ["a pipe", { reader: "pipe", format: "text" }],
    ["--json", { reader: "terminal", format: "json" }],
    ["--no-open", { noOpen: true }],
    ["ssh (SSH_CONNECTION)", { env: { SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22" } }],
    ["ssh (SSH_TTY)", { env: { SSH_TTY: "/dev/pts/0" } }],
  ])("does not open for %s", (_, change) => {
    expect(shouldOpen({ ...person, ...change })).toBe(false);
  });
});

describe("openPage", () => {
  const start = (error?: Error) => {
    const child = { on: vi.fn(), unref: vi.fn() };
    const spawn = vi.fn(() => child);
    return { child, spawn: spawn as never, calls: spawn.mock.calls, error };
  };

  it.each([
    ["linux", "xdg-open", ["/r/page.html"]],
    ["darwin", "open", ["/r/page.html"]],
    ["win32", "rundll32", ["url.dll,FileProtocolHandler", "/r/page.html"]],
  ] as const)("runs the %s opener without a shell", (platform, program, args) => {
    const { spawn, calls } = start();
    openPage("/r/page.html", platform, spawn);
    expect(calls).toEqual([[program, args, { stdio: "ignore", detached: true }]]);
  });

  it("swallows an opener that is missing", () => {
    const { child, spawn } = start();
    openPage("/r/page.html", "linux", spawn);
    const [event, onError] = child.on.mock.calls[0]!;
    expect(event).toBe("error");
    expect(() => onError(new Error("spawn xdg-open ENOENT"))).not.toThrow();
  });
});

describe("loadsheet browser launch", () => {
  const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
  const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));
  const home = join(fixtures, "home");
  let root: string;
  let marker: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "loadsheet-open-"));
    marker = join(root, "opened");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const run = async (isTTY: boolean, args: string[]) => {
    rmSync(marker, { force: true });
    const cache = mkdtempSync(join(root, "cache-"));
    const preload = `
      import childProcess from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      process.stdout.isTTY = ${isTTY};
      const { spawn } = childProcess;
      childProcess.spawn = (command, ...args) => {
        if (!["open", "xdg-open", "rundll32"].includes(command)) return spawn(command, ...args);
        writeFileSync(${JSON.stringify(marker)}, "opened");
        return { on() {}, unref() {} };
      };
      syncBuiltinESMExports();
    `;
    await promisify(execFile)(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, cli, ...args],
      {
        encoding: "utf8",
        cwd: home,
        env: {
          HOME: home,
          USERPROFILE: home,
          XDG_CACHE_HOME: cache,
          LOADSHEET_WEB_DIR: join(fixtures, "web"),
        },
      },
    );
    if (isTTY) {
      expect(readdirSync(join(cache, "loadsheet", "reports"))).toContainEqual(
        expect.stringMatching(/\.html$/u),
      );
    }
  };

  it.each([[[]], [["--no-open"]], [["--json"]]])("does not open with %j piped", async (args) => {
    await run(false, args);
    expect(existsSync(marker)).toBe(false);
  });

  it("opens by default at a terminal", async () => {
    await run(true, []);
    expect(existsSync(marker)).toBe(true);
  });

  it.each([[["--no-open"]], [["--json", "--format", "text"]]])(
    "does not open with %j at a terminal",
    async (args) => {
      await run(true, args);
      expect(existsSync(marker)).toBe(false);
    },
  );
});

describe("writePage and pruneSnapshots", () => {
  const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));
  const sampleReport: Report = {
    schema: 1,
    mode: "pack",
    source: "pack",
    generatedAt: "2026-12-26T00:00:00.000Z",
    tool: "loadsheet@test",
    window: ["2026-11-27", "2026-12-26"],
    config: resolveConfig(),
    machines: [],
    coverage: [],
    sheet: [],
    findings: [],
    skipped: [],
  };

  it("resolves with the renamed file immediately and prunes older snapshots via pruned", async () => {
    const root = mkdtempSync(join(tmpdir(), "loadsheet-write-page-"));
    const prevCache = process.env.XDG_CACHE_HOME;
    const prevWeb = process.env.LOADSHEET_WEB_DIR;
    process.env.XDG_CACHE_HOME = root;
    process.env.LOADSHEET_WEB_DIR = join(fixtures, "web");
    try {
      const reports = join(root, "loadsheet", "reports");
      mkdirSync(reports, { recursive: true });
      const baseTs = 1_700_000_000_000;
      const oldNames: string[] = [];
      for (let i = 0; i < 15; i += 1) {
        const name = `${baseTs + i}-${String(i).padStart(26, "0")}.html`;
        oldNames.push(name);
        writeFileSync(join(reports, name), "old");
      }
      writeFileSync(join(reports, "keep-me.html"), "unrelated");

      const written = await writePage(sampleReport, "/report/usage");
      expect(written).toBeDefined();
      // The newly written snapshot is on disk and readable right when writePage resolves.
      expect(existsSync(written!.file)).toBe(true);
      expect(statSync(written!.file).mode & 0o777).toBe(0o600);
      const html = readFileSync(written!.file, "utf8");
      expect(html).toContain('data-route="%2Freport%2Fusage"');
      const inline = /<script type="application\/json" id="report"[^>]*>([\s\S]*?)<\/script/u.exec(
        html,
      );
      expect(parseReport(JSON.parse(inline![1]!)).tool).toBe("loadsheet@test");

      await written!.pruned;
      const remaining = readdirSync(reports).sort();
      // 10 newest snapshots (9 newest pre-existing + the new file) plus the unrelated file.
      expect(remaining).toHaveLength(11);
      expect(remaining).toContain("keep-me.html");
      for (const removed of oldNames.slice(0, 6)) {
        expect(existsSync(join(reports, removed))).toBe(false);
      }
      for (const kept of oldNames.slice(6)) {
        expect(existsSync(join(reports, kept))).toBe(true);
      }
    } finally {
      if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCache;
      if (prevWeb === undefined) delete process.env.LOADSHEET_WEB_DIR;
      else process.env.LOADSHEET_WEB_DIR = prevWeb;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles missing directories and unremovable snapshots cleanly in pruneSnapshots", async () => {
    const root = mkdtempSync(join(tmpdir(), "loadsheet-prune-err-"));
    try {
      await expect(pruneSnapshots(join(root, "does-not-exist"))).resolves.toBeUndefined();

      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const locked = join(root, "locked");
        mkdirSync(locked);
        const baseTs = 1_700_000_000_000;
        for (let i = 0; i < 12; i += 1) {
          writeFileSync(join(locked, `${baseTs + i}-${String(i).padStart(26, "0")}.html`), "old");
        }
        chmodSync(locked, 0o500);
        try {
          await expect(pruneSnapshots(locked)).resolves.toBeUndefined();
          expect(readdirSync(locked)).toHaveLength(12);
        } finally {
          chmodSync(locked, 0o700);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("streams large reports in writePage and writeReportJson with exact byte-for-byte parity", async () => {
    const count = 1300;
    const threads: NonNullable<NonNullable<Report["usage"]>["threads"]> = [];
    const titles: NonNullable<NonNullable<Report["usage"]>["titles"]> = [];
    const activity: NonNullable<NonNullable<Report["usage"]>["activity"]> = [];
    for (let i = 0; i < count; i += 1) {
      const id = `t${i.toString(16).padStart(8, "0")}`;
      threads.push({
        day: "2026-12-26",
        harness: "claude-code",
        via: "cli",
        project: "acme/app",
        id,
        requests: 2,
        tokens: 6300 + i,
      });
      titles.push({
        harness: "claude-code",
        id,
        title:
          i === 1023 || i === 1024
            ? `Edge </script><!-- ${i} },{"k":1}\u2028\u2029`
            : `Task ${i} <tag>`,
      });
      activity.push({
        harness: "claude-code",
        via: "cli",
        project: "acme/app",
        id,
        model: "claude-sonnet-4-6",
        runs: [1_798_000_000 + i, 1_798_000_060 + i, 2],
      });
    }
    const largeReport: Report = {
      ...sampleReport,
      mode: "local",
      source: undefined,
      usage: { sessions: [], tokens: [], threads, titles, activity },
    };

    const root = mkdtempSync(join(tmpdir(), "loadsheet-stream-parity-"));
    const prevCache = process.env.XDG_CACHE_HOME;
    const prevWeb = process.env.LOADSHEET_WEB_DIR;
    process.env.XDG_CACHE_HOME = root;
    process.env.LOADSHEET_WEB_DIR = join(fixtures, "web");
    try {
      const template = readFileSync(join(fixtures, "web", "index.html"), "utf8");
      const written = await writePage(largeReport, "/report/usage");
      expect(written).toBeDefined();
      const streamedHtml = readFileSync(written!.file, "utf8");
      const expectedHtml = injectReport(template, largeReport, "/report/usage");
      expect(streamedHtml).toBe(expectedHtml);
      await written!.pruned;
    } finally {
      if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCache;
      if (prevWeb === undefined) delete process.env.LOADSHEET_WEB_DIR;
      else process.env.LOADSHEET_WEB_DIR = prevWeb;
      rmSync(root, { recursive: true, force: true });
    }

    const chunks: string[] = [];
    await writeReportJson(largeReport, (chunk) => {
      chunks.push(chunk);
    });
    const { schema, skipped, findings, ...rest } = largeReport;
    const expectedJson = `${JSON.stringify({ schema, skipped, findings, ...rest }).replace(
      /\},\{(?="\w)/gu,
      "},\n{",
    )}\n`;
    expect(chunks.join("")).toBe(expectedJson);
  });

  it("reads Brotli-compressed index.html.br via webDir and readWebTemplate", () => {
    const dir = mkdtempSync(join(tmpdir(), "loadsheet-br-web-"));
    const prevWeb = process.env.LOADSHEET_WEB_DIR;
    try {
      const html = "<!doctype html><html><body><script></script></body></html>";
      writeFileSync(join(dir, "index.html.br"), brotliCompressSync(Buffer.from(html, "utf8")));
      process.env.LOADSHEET_WEB_DIR = dir;
      expect(webDir()).toBe(dir);
      expect(readWebTemplate(dir)).toBe(html);
      // Second read returns the memoized template with identical content.
      expect(readWebTemplate(dir)).toBe(html);
    } finally {
      if (prevWeb === undefined) delete process.env.LOADSHEET_WEB_DIR;
      else process.env.LOADSHEET_WEB_DIR = prevWeb;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("subcommand --help fast paths, narrow text subpath, and async --ui gzip", () => {
  const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
  const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));

  // Rolldown marks each bundled module with its original path.
  const chunks = (urls: string[]) =>
    urls.map((url) => readFileSync(new URL(url), "utf8")).join("\n");

  const traceModules = (args: string[], dir: string, entry = cli) => {
    const traceFile = join(dir, `trace-${Math.random().toString(16).slice(2)}.log`);
    const loader = `
      import { appendFileSync } from "node:fs";
      import { registerHooks } from "node:module";
      registerHooks({
        load(url, context, nextLoad) {
          if (url.startsWith("file://")) appendFileSync(${JSON.stringify(traceFile)}, url + "\\n");
          return nextLoad(url, context);
        },
      });
    `;
    const env = { ...process.env };
    delete env.LOADSHEET_FORMAT;
    const result = spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(loader)}`, entry, ...args],
      { encoding: "utf8", cwd: fixtures, env },
    );
    const loaded = existsSync(traceFile)
      ? [...new Set(readFileSync(traceFile, "utf8").split("\n").filter(Boolean))]
      : [];
    return { result, loaded };
  };

  it.each([
    [["usage", "--help"]],
    [["usage", "-h"]],
    [["usage", "query", "--help"]],
    [["usage", "query", "-h"]],
    [["usage", "audit", "--help"]],
    [["usage", "thread", "--help"]],
    [["build", "--help"]],
    [["build", "-h"]],
    [["wrapped", "--help"]],
    [["--ui", "--help"]],
  ])("%j matches full-path output byte-for-byte without loading core or readerly", (args) => {
    const dir = mkdtempSync(join(tmpdir(), "loadsheet-subhelp-"));
    try {
      const fast = traceModules(args, dir);
      const full = spawnSync(process.execPath, [cli, ...args], {
        encoding: "utf8",
        cwd: fixtures,
        env: { ...process.env, LOADSHEET_FORMAT: "text" },
      });
      expect(fast.result.status, fast.result.stderr).toBe(0);
      expect(full.status, full.stderr).toBe(0);
      expect(fast.result.stderr).toBe("");
      expect(chunks(fast.loaded)).not.toMatch(/\/\/ \.\.\/(core|harnesses)\/dist\//u);
      expect(fast.result.stdout).toBe(full.stdout);
      expect(fast.loaded.some((u) => u.includes("/packages/core/"))).toBe(false);
      expect(fast.loaded.some((u) => u.includes("/packages/harnesses/"))).toBe(false);
      expect(fast.loaded.some((u) => u.includes("readerly"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads @loadsheet/core/text instead of the full @loadsheet/core barrel on local pack runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "loadsheet-pack-subpath-"));
    try {
      const args = ["./pack", "--no-cache"];
      const source = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
      const { result, loaded } = traceModules(args, dir, source);
      expect(result.status, result.stderr).toBe(0);
      expect(loaded.some((u) => u.endsWith("/packages/core/dist/text.mjs"))).toBe(true);
      expect(loaded.some((u) => u.endsWith("/packages/core/dist/index.mjs"))).toBe(false);
      const built = traceModules(args, dir);
      expect(built.result.status, built.result.stderr).toBe(0);
      const code = chunks(built.loaded);
      expect(code).toContain("// ../core/dist/text.mjs");
      expect(code).not.toContain("// ../core/dist/index.mjs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves gzipped responses asynchronously on concurrent --ui requests", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loadsheet-ui-gzip-"));
    const web = join(dir, "web");
    mkdirSync(web, { recursive: true });
    const bigHtml = `<!doctype html><html><body><!-- ${"x".repeat(64 * 1024)} --><script></script></body></html>`;
    writeFileSync(join(web, "index.html.br"), brotliCompressSync(Buffer.from(bigHtml, "utf8")));

    const child = spawn(process.execPath, [cli, "pack", "--ui"], {
      cwd: fixtures,
      env: { ...process.env, LOADSHEET_WEB_DIR: web, HOME: dir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const port = await new Promise<number>((resolvePort, rejectPort) => {
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          const match = /http:\/\/127\.0\.0\.1:(\d+)\//u.exec(out);
          if (match) resolvePort(Number(match[1]));
        });
        child.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        child.once("exit", (code) => rejectPort(new Error(`ui exited ${code}: ${err || out}`)));
      });

      const fetchRaw = (path: string) =>
        new Promise<{ status: number; encoding: string | undefined; body: Buffer }>(
          (resolveReq, rejectReq) => {
            const req = request(
              {
                host: "127.0.0.1",
                port,
                path,
                headers: { host: `127.0.0.1:${port}`, "accept-encoding": "gzip" },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () =>
                  resolveReq({
                    status: res.statusCode ?? 0,
                    encoding: res.headers["content-encoding"],
                    body: Buffer.concat(chunks),
                  }),
                );
              },
            );
            req.on("error", rejectReq);
            req.end();
          },
        );

      // Concurrent cold-cache gzip requests for `/` plus `/skill-files.json` all succeed cleanly.
      const [page1, page2, skills] = await Promise.all([
        fetchRaw("/"),
        fetchRaw("/"),
        fetchRaw("/skill-files.json"),
      ]);
      expect(page1.status).toBe(200);
      expect(page1.encoding).toBe("gzip");
      expect(page2.status).toBe(200);
      expect(page2.encoding).toBe("gzip");
      expect(gunzipSync(page1.body).toString("utf8")).toBe(gunzipSync(page2.body).toString("utf8"));
      expect(gunzipSync(page1.body).toString("utf8")).toContain(
        '<script type="application/json" id="report">',
      );
      expect(skills.status).toBe(200);
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((done) => child.once("exit", () => done()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
