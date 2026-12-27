import { execFile, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { parseReport, type Report } from "@loadsheet/schema";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import pkg from "../package.json" with { type: "json" };
import { MAX_FILES, readSkillFolder } from "../src/skill-files.ts";
import { injectReport, MARKER, writeBuild } from "../src/ui.ts";
import { remoteShellPath } from "./fleet-host.ts";

// Runs the built CLI, so `pnpm build` comes first. The web UI is a stub with one module script and
// one asset, named by LOADSHEET_WEB_DIR.
const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));
const stub = join(fixtures, "web");

/** The Report in a page's `<script id="report">`, read up to the first `</script` as a browser does. */
const reportIn = (html: string): { text: string; report: Report } => {
  const match = /<script type="application\/json" id="report">([\s\S]*?)<\/script/iu.exec(html);
  if (!match) throw new Error("no report element");
  return { text: match[1]!, report: parseReport(JSON.parse(match[1]!)) };
};

/** Every entry under `dir`, with a regular file's text: a folder to compare before and after. */
const snapshot = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return `${path}\n${entry.isFile() ? readFileSync(path, "utf8") : ""}`;
    })
    .sort();

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "loadsheet-ui-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function workspace() {
  const root = mkdtempSync(join(tmp, "case-"));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: join(root, "home"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, "config"),
  };
  mkdirSync(join(root, "home"));
  cpSync(join(fixtures, "pack"), join(root, "pack"), { recursive: true });
  const run = (
    args: string[],
    options: { cwd?: string; web?: string; timeout?: number; home?: string } = {},
  ) =>
    new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, ...args],
        {
          encoding: "utf8",
          cwd: options.cwd ?? root,
          env: {
            ...env,
            LOADSHEET_WEB_DIR: options.web ?? stub,
            HOME: options.home ?? env.HOME!,
            USERPROFILE: options.home ?? env.HOME!,
          },
          timeout: options.timeout,
        },
        (error, stdout, stderr) => {
          const status = error ? error.code : 0;
          if (typeof status !== "number") return reject(error);
          resolve({ status, stdout, stderr });
        },
      );
    });

  /** Starts `loadsheet --ui` and resolves with its port once it prints the URL. */
  const startUi = (
    args: string[],
    cwd: string,
    word = "--ui",
    home = env.HOME!,
    extra: Record<string, string> = {},
  ) => {
    const child = spawn(process.execPath, [cli, word, ...args], {
      cwd,
      env: { ...env, LOADSHEET_WEB_DIR: stub, HOME: home, ...extra },
    });
    let out = "";
    const port = new Promise<number>((done, failed) => {
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        const match = /http:\/\/127\.0\.0\.1:(\d+)\//u.exec(out);
        if (match) done(Number(match[1]));
      });
      child.on("exit", (code) => failed(new Error(`exited ${code}`)));
    });
    const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
    return { child, port, exited, output: () => out };
  };

  return { root, env, run, startUi };
}

describe.concurrent("loadsheet build", () => {
  it("rejects an invalid reader budget before writing the page", async () => {
    const { root, run } = workspace();
    const out = join(root, "invalid-budget");
    const result = await run(["build", "pack", "--out", out, "--max-chars", "0"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--max-chars 0 is not a positive integer");
    expect(existsSync(out)).toBe(false);
  });

  it("prints a JSON confirmation with the report path when requested", async () => {
    const { root, run } = workspace();
    const result = await run(["build", "pack", "--out", "json-site", "--format", "json"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ path: join("json-site", "index.html") });
    expect(existsSync(join(root, "json-site", "index.html"))).toBe(true);
  });

  it("returns an openable path without the absolute home in JSON", async () => {
    const { root, env, run } = workspace();
    const out = join(env.HOME!, "json-home-site");
    const result = await run(["build", "pack", "--out", out, "--json"]);
    expect(result.status, result.stdout).toBe(0);
    expect(result.stderr).toBe("");
    const { path } = JSON.parse(result.stdout) as { path: string };
    expect(isAbsolute(path)).toBe(false);
    expect(readFileSync(resolve(root, path), "utf8")).toBe(
      readFileSync(join(out, "index.html"), "utf8"),
    );

    const text = await run(["build", "pack", "--out", out, "--format", "text"]);
    expect(text.status).toBe(0);
    expect(text.stdout).toBe("Wrote the report to ~/json-home-site/index.html\n");
  });

  it("writes the stub with the Report the default command prints, before the first script", async () => {
    const { root, run } = workspace();
    const out = join(root, "site");
    const result = await run(["build", "pack", "--out", out]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(readdirSync(out).sort()).toEqual([MARKER, "assets", "index.html"]);
    expect(readFileSync(join(out, "assets", "app.js"), "utf8")).toBe(
      readFileSync(join(stub, "assets", "app.js"), "utf8"),
    );
    const html = readFileSync(join(out, "index.html"), "utf8");
    expect(html.indexOf('id="report"')).toBeLessThan(html.indexOf('src="./assets/app.js"'));
    const { report } = reportIn(html);
    const printed = parseReport(JSON.parse((await run(["pack", "--json"])).stdout));
    expect({ ...report, generatedAt: "" }).toEqual({ ...printed, generatedAt: "" });
  });

  it("escapes a name that would end the script element, and the Report reads back the same", async () => {
    const { root, run } = workspace();
    // A folder name is the pack's source; it cannot hold a slash, so `<!--<script>` stands in.
    const name = "x<!--<script>y";
    cpSync(join(fixtures, "pack"), join(root, name), { recursive: true });
    const out = join(root, "escaped");
    expect((await run(["build", name, "--out", out])).status).toBe(0);
    const { text, report } = reportIn(readFileSync(join(out, "index.html"), "utf8"));
    expect(text).not.toContain("<");
    expect(report.source).toBe(name);

    // A skill name that closes the element and opens another, which no harness reads in today.
    const evil = "</script><script>alert(1)</script>";
    const original = structuredClone(report);
    const line = original.sheet[0]!.lines[0]!;
    line.ref.name = evil;
    line.item = `skill:${evil}`;
    original.source = "pack\u2028\u2029";
    const page = injectReport(readFileSync(join(stub, "index.html"), "utf8"), original);
    const back = reportIn(page);
    expect(back.text).not.toMatch(/[<\u2028\u2029]/u);
    expect(back.report).toEqual(original);
    expect(back.report.sheet[0]!.lines[0]!.item).toBe(`skill:${evil}`);
  });

  it("writes into a folder it wrote before, replacing only its own files", async () => {
    const { root, run } = workspace();
    const out = join(root, "again");
    expect((await run(["build", "pack", "--out", out])).status).toBe(0);
    writeFileSync(join(out, "notes.txt"), "mine");
    const result = await run(["build", "pack", "--out", out]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(readFileSync(join(out, "notes.txt"), "utf8")).toBe("mine");
    expect(JSON.parse(readFileSync(join(out, MARKER), "utf8")).files).toEqual([
      "assets/app.js",
      "index.html",
    ]);
  });

  it("defaults to ./loadsheet-report", async () => {
    const { root, run } = workspace();
    const cwd = join(root, "cwd");
    mkdirSync(cwd);
    expect((await run(["build", join(root, "pack")], { cwd })).status).toBe(0);
    expect(existsSync(join(cwd, "loadsheet-report", "index.html"))).toBe(true);
  });

  it.each([false, true])(
    "replaces a hard-linked marker without rewriting the other file (lists itself: %s)",
    async (listsItself) => {
      const { root } = workspace();
      const out = mkdtempSync(join(root, "hard-linked-marker-"));
      const other = join(mkdtempSync(join(root, "saved-marker-")), "marker.json");
      const files = ["assets/app.js", "index.html"];
      const original = JSON.stringify({ files: listsItself ? [...files, MARKER] : files });
      const marker = join(out, MARKER);
      writeFileSync(other, original);
      linkSync(other, marker);

      await writeBuild(out, stub, "<html></html>");
      expect(readFileSync(other, "utf8")).toBe(original);
      expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({
        tool: `loadsheet@${pkg.version}`,
        files,
      });
    },
  );

  it.each([
    [
      "a folder holding files it did not write",
      (dir: string) => writeFileSync(join(dir, "a"), "a"),
    ],
    ["a marker that is not its own", (dir: string) => writeFileSync(join(dir, MARKER), "hello")],
  ])("stops with exit 2 on %s and leaves it alone", async (_, prepare) => {
    const { root, run } = workspace();
    const out = mkdtempSync(join(root, "taken-"));
    prepare(out);
    const before = readdirSync(out).map((file) => [file, readFileSync(join(out, file), "utf8")]);
    const result = await run(["build", "pack", "--out", out]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("did not write");
    expect(readdirSync(out).map((file) => [file, readFileSync(join(out, file), "utf8")])).toEqual(
      before,
    );
  });

  it("stops with exit 2 rather than overwrite a file of the user's in its own folder", async () => {
    const { root, run } = workspace();
    const out = join(root, "collide");
    mkdirSync(out);
    writeFileSync(join(out, MARKER), JSON.stringify({ files: ["assets/app.js"] }));
    writeFileSync(join(out, "index.html"), "the user's page");
    const result = await run(["build", "pack", "--out", out]);
    expect(result.status).toBe(2);
    expect(readFileSync(join(out, "index.html"), "utf8")).toBe("the user's page");
  });

  it.each([
    ["a folder", "assets"],
    ["its page", "index.html"],
    ["its marker", MARKER],
  ])(
    "stops with exit 2 at a link in place of %s, and touches nothing behind it",
    async (_, name) => {
      const { root, run } = workspace();
      const out = mkdtempSync(join(root, "linked-"));
      const elsewhere = mkdtempSync(join(root, "elsewhere-"));
      writeFileSync(join(elsewhere, "app.js"), "the user's script");
      writeFileSync(join(elsewhere, "page"), "the user's page");
      const marker = JSON.stringify({ files: ["assets/app.js", "index.html"] });
      if (name === MARKER) {
        writeFileSync(join(elsewhere, "marker"), marker);
        symlinkSync(join(elsewhere, "marker"), join(out, MARKER));
      } else {
        writeFileSync(join(out, MARKER), marker);
        symlinkSync(join(elsewhere, name === "assets" ? "." : "page"), join(out, name));
      }
      const result = await run(["build", "pack", "--out", out]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("is a link");
      expect(readFileSync(join(elsewhere, "app.js"), "utf8")).toBe("the user's script");
      expect(readFileSync(join(elsewhere, "page"), "utf8")).toBe("the user's page");
      expect(readdirSync(elsewhere).sort()).toEqual(
        name === MARKER ? ["app.js", "marker", "page"] : ["app.js", "page"],
      );
      if (name === MARKER) expect(readFileSync(join(elsewhere, "marker"), "utf8")).toBe(marker);
    },
  );

  it.each([
    ["a folder in place of its page", "index.html", "assets/app.js"],
    ["a file in place of its folder", "assets", "index.html"],
  ])("stops with exit 2 at %s, with every other file as it was", async (_, name, other) => {
    const { root, run } = workspace();
    const out = mkdtempSync(join(root, "swapped-"));
    expect((await run(["build", "pack", "--out", out])).status).toBe(0);
    const kept = readFileSync(join(out, other), "utf8");
    const marker = readFileSync(join(out, MARKER), "utf8");
    rmSync(join(out, name), { recursive: true });
    if (name === "assets") writeFileSync(join(out, name), "the user's file");
    else mkdirSync(join(out, name));
    const result = await run(["build", "pack", "--out", out]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("loadsheet build wrote");
    expect(readFileSync(join(out, other), "utf8")).toBe(kept);
    expect(readFileSync(join(out, MARKER), "utf8")).toBe(marker);
    expect(readdirSync(out).sort()).toEqual([MARKER, "assets", "index.html"]);
  });

  it.each([
    ["a path no disk holds", () => "missing/bad\u0000name", 2],
    ["a name too long for a disk", () => "x".repeat(300), 2],
    ["a path outside the folder", () => "../outside.txt", 2],
    ["a path that leaves the folder on its way", () => "assets/../../outside.txt", 2],
    [
      "an absolute path, though it is inside the folder",
      (out: string) => join(out, "index.html"),
      2,
    ],
    ["a path that is not there", () => "missing/gone.js", 0],
  ])("changes nothing before it stops at a marker that lists %s", async (_, listed, status) => {
    const { root, run } = workspace();
    const out = mkdtempSync(join(root, "listed-"));
    expect((await run(["build", "pack", "--out", out])).status).toBe(0);
    const marker = JSON.parse(readFileSync(join(out, MARKER), "utf8")) as { files: string[] };
    writeFileSync(join(out, MARKER), JSON.stringify({ files: [...marker.files, listed(out)] }));
    writeFileSync(join(out, "index.html"), "the last build's page");
    // An empty folder of the user's, where the marker lists a file that is not there.
    mkdirSync(join(out, "missing"));
    writeFileSync(join(out, "..", "outside.txt"), "the user's file");
    const before = snapshot(out);
    const result = await run(["build", "pack", "--out", out]);
    expect(result.status).toBe(status);
    expect(readFileSync(join(out, "..", "outside.txt"), "utf8")).toBe("the user's file");
    expect(existsSync(join(out, "missing"))).toBe(true);
    if (status === 2) expect(snapshot(out)).toEqual(before);
    else expect(reportIn(readFileSync(join(out, "index.html"), "utf8")).report.source).toBe("pack");
  });

  it("stops with exit 2 at a link that leads nowhere in place of its folder", async () => {
    const { root, run } = workspace();
    const out = join(root, "dangling");
    symlinkSync(join(root, "nowhere"), out);
    const result = await run(["build", "pack", "--out", out]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("is not a folder");
    expect(existsSync(join(root, "nowhere"))).toBe(false);
  });

  it("stops with exit 2 at a pipe in place of its marker, without reading it", async () => {
    const { root, run } = workspace();
    const out = mkdtempSync(join(root, "pipe-"));
    expect(spawnSync("mkfifo", [join(out, MARKER)]).status).toBe(0);
    const result = await run(["build", "pack", "--out", out], { timeout: 20_000 });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("did not write");
    expect(readdirSync(out)).toEqual([MARKER]);
  });

  // Root reads a file whatever its mode.
  describe.skipIf(process.getuid?.() === 0)("what it cannot read", () => {
    it("stops with exit 2 at a folder it cannot list", async () => {
      const { root, run } = workspace();
      const out = mkdtempSync(join(root, "unlisted-"));
      writeFileSync(join(out, "a"), "a");
      chmodSync(out, 0o300);
      const result = await run(["build", "pack", "--out", out]);
      chmodSync(out, 0o700);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("cannot be read");
      expect(readdirSync(out)).toEqual(["a"]);
    });

    it("leaves the last build as it was when a file of the web UI cannot be read", async () => {
      const { root, run } = workspace();
      const out = mkdtempSync(join(root, "kept-"));
      expect((await run(["build", "pack", "--out", out])).status).toBe(0);
      const before = snapshot(out);
      const web = mkdtempSync(join(root, "unread-web-"));
      cpSync(stub, web, { recursive: true });
      chmodSync(join(web, "assets", "app.js"), 0o000);
      const result = await run(["build", "pack", "--out", out], { web });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Cannot read the web UI");
      expect(snapshot(out)).toEqual(before);
    });
  });

  it.each([[["build", "pack"]], [["pack", "--ui"]]])(
    "%j without a web UI stops with one line",
    async (args: string[]) => {
      const { root, run } = workspace();
      const result = await run(args, { web: join(root, "no-web") });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "This build of loadsheet has no web UI, so it cannot run build or --ui.",
      );
    },
  );

  it("takes a web UI whose page is a link for no web UI, and writes nothing", async () => {
    const { root, run } = workspace();
    const web = mkdtempSync(join(root, "linked-web-"));
    symlinkSync(join(stub, "index.html"), join(web, "index.html"));
    const out = join(root, "from-linked-web");
    const result = await run(["build", "pack", "--out", out], { web });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("has no web UI");
    expect(existsSync(out)).toBe(false);
  });

  it.each([[["pack", "--out", "x"]], [["build", "pack", "--ui"]], [["--ui", "--port", "http"]]])(
    "%j is a usage error",
    async (args: string[]) => {
      const { run } = workspace();
      expect((await run(args)).status).toBe(2);
    },
  );

  it("takes no option for the value of --out", async () => {
    const { root, run } = workspace();
    const cwd = mkdtempSync(join(root, "no-value-"));
    const result = await run(["build", join(root, "pack"), "--out", "--scan"], { cwd });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--out takes a value");
    expect(readdirSync(cwd)).toEqual([]);
    expect((await run(["build", join(root, "pack"), "--out=--dashed"], { cwd })).status).toBe(0);
    expect(readdirSync(cwd)).toEqual(["--dashed"]);
  });

  it.each(["--ui", "--scan", "fleet", "build"])(
    "reads %s as a pack where the default command would",
    async (name) => {
      const { root, run } = workspace();
      const cwd = mkdtempSync(join(root, "named-"));
      cpSync(join(fixtures, "pack"), join(cwd, name), { recursive: true });
      const dashed = name.startsWith("-");
      const printed = await run(["--json", ...(dashed ? ["--", name] : [name])], { cwd });
      expect(printed.status).toBe(0);
      expect(parseReport(JSON.parse(printed.stdout)).source).toBe(name);
      const result = await run(["build", "--out", "site", ...(dashed ? ["--", name] : [name])], {
        cwd,
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(reportIn(readFileSync(join(cwd, "site", "index.html"), "utf8")).report.source).toBe(
        name,
      );
    },
  );

  it.each([[["build", "--version"]], [["--ui", "-v"]], [["build", "-vh"]], [["--ui", "-h", "-v"]]])(
    "%j prints the version",
    async (args: string[]) => {
      const { run } = workspace();
      const result = await run(args);
      expect(result.stdout).toBe(`${pkg.version}\n`);
      expect(result.status).toBe(0);
    },
  );

  it("passes a usage error of the default command through", async () => {
    const { root, run } = workspace();
    const result = await run(["build", "--days", "0"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--days");

    const asJson = await run(["build", "--days", "0", "--json"]);
    expect(asJson.status).toBe(2);
    expect(asJson.stderr).toBe("");
    expect(JSON.parse(asJson.stdout)).toMatchObject({
      status: "failed",
      error: { message: expect.stringContaining("--days") },
    });

    const missing = await run(["build", "no-such-pack-dir", "--out", join(root, "never-written")]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("no-such-pack-dir");
    expect(existsSync(join(root, "never-written"))).toBe(false);
  });
});

interface UiResponse {
  status: number;
  type: string;
  body: string;
  headers: IncomingHttpHeaders;
}

/** A raw GET, so a path such as `/../x` reaches the server as written. */
const get = (
  port: number,
  path: string,
  host = `127.0.0.1:${port}`,
  headers: Record<string, string> = {},
) =>
  new Promise<UiResponse>((done, failed) => {
    const req = request(
      { host: "127.0.0.1", port, path, headers: { ...headers, host } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const raw = Buffer.concat(chunks);
          const body =
            raw.length && response.headers["content-encoding"] === "gzip"
              ? gunzipSync(raw).toString()
              : raw.toString();
          done({
            headers: response.headers,
            status: response.statusCode ?? 0,
            type: response.headers["content-type"] ?? "",
            body,
          });
        });
      },
    );
    req.on("error", failed);
    req.end();
  });

describe("loadsheet --ui", () => {
  it.concurrent("compresses the report on demand and sends no body for a matching tag", async () => {
    const { root, startUi } = workspace();
    const { child, port, exited } = startUi(["pack"], root);
    try {
      const bound = await port;
      const page = await get(bound, "/");
      const tag = page.headers.etag!;
      expect(tag).toMatch(/^"[a-f0-9]{64}"$/u);
      expect(page.headers["cache-control"]).toBe("private, no-cache");
      const reload = (path: string, value: string) =>
        get(bound, path, undefined, { "if-none-match": value });
      for (const value of [tag, `"old", W/${tag}`, "*"]) {
        expect(await reload("/index.html", value)).toMatchObject({
          status: 304,
          headers: { etag: tag, "cache-control": "private, no-cache" },
          body: "",
        });
      }
      expect(await reload("/", '"old"')).toMatchObject({ status: 200, body: page.body });
      const gzip = { "accept-encoding": "br, GZip;q=0.5" };
      for (const path of ["/", "/index.html"]) {
        expect(await get(bound, path, undefined, gzip)).toMatchObject({
          status: 200,
          body: page.body,
          headers: { "content-encoding": "gzip", vary: "accept-encoding" },
        });
      }
      const plain = await get(bound, "/", undefined, { "accept-encoding": "gzip;q=0, *" });
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(plain.headers.vary).toBe("accept-encoding");
      const asset = await get(bound, "/assets/app.js", undefined, gzip);
      expect(asset.headers["content-encoding"]).toBeUndefined();
      expect(asset.headers["cache-control"]).toBe("no-store");
      expect((await reload("/skill-files.json", tag)).status).toBe(200);
    } finally {
      child.kill("SIGINT");
      await exited;
    }
  });

  it.concurrent("serves the page and its asset on 127.0.0.1, nothing outside them, writes nothing, and stops on Ctrl+C", async () => {
    const { root, startUi } = workspace();
    const cwd = mkdtempSync(join(root, "serve-"));
    const { child, port: started, exited } = startUi([join(root, "pack")], cwd);
    const port = await started;

    const page = await get(port, "/");
    expect(page.status).toBe(200);
    expect(page.type).toContain("text/html");
    expect(reportIn(page.body).report.source).toBe("pack");
    expect(await get(port, "/skill-files.json")).toMatchObject({ status: 200, body: "{}" });
    const asset = await get(port, "/assets/app.js");
    expect(asset).toMatchObject({ status: 200, type: "text/javascript; charset=utf-8" });

    for (const path of [
      "/../ui.test.ts",
      "/%2e%2e/ui.test.ts",
      "/assets/%2e%2e/%2e%2e/pack/AGENTS.md",
      "/..%2fpack%2fAGENTS.md",
      "/%2e%2e%2f%2e%2e%2fpackage.json",
      "/nope.js",
    ]) {
      expect(await get(port, path), path).toMatchObject({ status: 404, body: "Not found\n" });
    }
    expect((await get(port, "/%E0%A4%A")).status).toBe(400);
    // A page elsewhere that resolves its own name to 127.0.0.1 is turned away.
    expect((await get(port, "/", "evil.example")).status).toBe(421);
    // So is a request with two Hosts, whichever comes first.
    for (const hosts of [
      [`127.0.0.1:${port}`, "evil.example"],
      ["evil.example", `127.0.0.1:${port}`],
    ]) {
      const head = await new Promise<string>((done, failed) => {
        const socket = connect(port, "127.0.0.1", () =>
          socket.end(
            `GET / HTTP/1.1\r\n${hosts.map((host) => `Host: ${host}\r\n`).join("")}Connection: close\r\n\r\n`,
          ),
        );
        let text = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => (text += chunk));
        socket.on("end", () => done(text));
        socket.on("error", failed);
      });
      expect(head.split("\r\n")[0], hosts.join(", ")).toBe("HTTP/1.1 421 Misdirected Request");
    }

    child.kill("SIGINT");
    expect(await exited).toBe(0);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it.concurrent("does not take a saved JSON report as a local inventory", async () => {
    const { root, run } = workspace();
    const saved = join(root, "saved.json");
    writeFileSync(saved, (await run(["--json"])).stdout);
    const result = await run(["--ui", saved], { timeout: 20_000 });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("is not a directory");
  });

  it.concurrent("sends a skill's files from disk to its own page only, and no other output carries them", async () => {
    const { root, run, startUi } = workspace();
    const home = join(root, "skill-home");
    const skill = join(home, ".claude", "skills", "brew-kit");
    mkdirSync(join(skill, "references"), { recursive: true });
    mkdirSync(join(skill, "node_modules", "x"), { recursive: true });
    const body = "Steep the leaves for four minutes.";
    writeFileSync(
      join(skill, "SKILL.md"),
      "---\nname: brew-kit\ndescription: Use when tea comes up.\n---\n\nSee [steeping](references/steep.md).\n",
    );
    writeFileSync(join(skill, "references", "steep.md"), `${body}\n`);
    writeFileSync(join(skill, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
    writeFileSync(join(skill, "big.txt"), "x".repeat(300 * 1024));
    writeFileSync(join(skill, ".env"), "TOKEN=1\n");
    writeFileSync(join(skill, "node_modules", "x", "index.js"), "1\n");
    writeFileSync(join(home, "outside.md"), "outside\n");
    symlinkSync(join(home, "outside.md"), join(skill, "out.md"));

    const cwd = mkdtempSync(join(root, "files-"));
    const { child, port: started, exited } = startUi([], cwd, "--ui", home);
    const port = await started;
    // First every skill's SKILL.md, for search; a folder's other files only when its row opens.
    const index = await get(port, "/skill-files.json");
    expect(index).toMatchObject({ status: 200, type: "application/json; charset=utf-8" });
    const mains = JSON.parse(index.body) as Record<string, string>;
    const at = Object.keys(mains).find((path) => path.endsWith("/brew-kit"))!;
    expect(mains[at]).toContain("See [steeping]");
    expect(index.body).not.toContain(body);
    expect(index.headers["cache-control"]).toBe("private, no-cache");
    const reload = (tag: string) =>
      get(port, "/skill-files.json", undefined, {
        "if-none-match": tag,
        "accept-encoding": "gzip",
      });
    expect(await reload(index.headers.etag!)).toMatchObject({ status: 304, body: "" });
    const sent = await get(port, `/skill-files.json?path=${encodeURIComponent(at)}`);
    expect(sent).toMatchObject({ status: 200, type: "application/json; charset=utf-8" });
    expect(sent.headers["cache-control"]).toBe("no-store");
    type Sent = { path: string; size: number; text?: string; binary?: true };
    const folder = JSON.parse(sent.body) as { files: Sent[]; more: number };
    // Only a path the Report lists as a skill is read.
    for (const path of [join(home, "outside.md"), `${at}/references`, "~/.claude"])
      expect(
        await get(port, `/skill-files.json?path=${encodeURIComponent(path)}`),
        path,
      ).toMatchObject({ status: 404 });
    // Hidden names, node_modules and a link out of the folder stay out.
    expect(folder.files.map((f) => f.path)).toEqual([
      "SKILL.md",
      "big.txt",
      "logo.png",
      "references/steep.md",
    ]);
    const by = new Map(folder.files.map((f) => [f.path, f]));
    expect(by.get("references/steep.md")?.text).toBe(`${body}\n`);
    expect(by.get("logo.png")).toEqual({ path: "logo.png", size: 8, binary: true });
    expect(by.get("big.txt")).toEqual({ path: "big.txt", size: 300 * 1024 });
    expect(folder.more).toBe(0);
    // The page the server sends carries no file, and a page on another site can't read them.
    expect((await get(port, "/")).body).not.toContain(body);
    for (const site of ["same-origin", "none"])
      expect(
        (await get(port, "/skill-files.json", undefined, { "sec-fetch-site": site })).status,
      ).toBe(200);
    for (const site of ["cross-site", "same-site"])
      expect(
        await get(port, "/skill-files.json", undefined, { "sec-fetch-site": site }),
        site,
      ).toMatchObject({ status: 403, body: "Forbidden\n" });
    const main = join(skill, "SKILL.md");
    const edit = "Edited.\n".repeat(256);
    writeFileSync(main, edit);
    const fresh = await reload(index.headers.etag!);
    expect(fresh.headers["content-encoding"]).toBe("gzip");
    expect(JSON.parse(fresh.body)).toEqual({ [at]: edit });
    expect(await reload(fresh.headers.etag!)).toMatchObject({ status: 304, body: "" });
    expect((await get(port, "/skill-files.json")).body).toBe(fresh.body);
    rmSync(main);
    symlinkSync(join(home, "outside.md"), main);
    expect(await reload(fresh.headers.etag!)).toMatchObject({ status: 200, body: "{}" });
    expect(
      (await get(port, `/skill-files.json?path=${encodeURIComponent(at)}`)).body,
    ).not.toContain("outside");
    child.kill("SIGINT");
    expect(await exited).toBe(0);
    rmSync(main);
    writeFileSync(main, mains[at]!);

    const printed = await run(["--json"], { cwd, home });
    expect(printed.status).toBe(0);
    expect(printed.stdout).toContain("brew-kit");
    expect(printed.stdout).not.toContain(body);
    const out = join(root, "files-site");
    expect((await run(["build", "--out", out], { cwd, home })).status).toBe(0);
    expect(readdirSync(out)).not.toContain("skill-files.json");
    expect(snapshot(out).join("\n")).not.toContain(body);
    if (existsSync(join(root, "cache")))
      expect(snapshot(join(root, "cache")).join("\n")).not.toContain(body);
  });

  it.concurrent("with --fleet reads only the skills this machine's scan finds, not a path only another machine lists", async () => {
    const { root, env, startUi } = workspace();
    const home = join(root, "fleet-home");
    const box = join(root, "fleet-box");
    const secret = "LOCAL-ONLY-SECRET";
    const skill = (at: string, name: string) => {
      mkdirSync(at, { recursive: true });
      writeFileSync(
        join(at, "SKILL.md"),
        `---\nname: ${name}\ndescription: Use when ${name} comes up.\n---\n\n${name} body.\n`,
      );
    };
    skill(join(home, ".claude", "skills", "desk-kit"), "desk-kit");
    skill(join(box, ".claude", "skills", "box-kit"), "box-kit");
    // Here, at the paths the other machine sends as its skills, are a folder and a file no harness
    // of this machine reads as a skill.
    skill(join(home, "private"), "private");
    writeFileSync(join(home, "private", "key.txt"), `${secret}\n`);
    writeFileSync(join(home, "notes.md"), `${secret}\n`);

    // A fake ssh that runs the command as host `box`, whose loadsheet sends its Scan with its skill
    // moved to `~/private` and a flat one at `~/notes.md`.
    const bin = join(root, "fleet-bin");
    const remotePath = remoteShellPath(join(bin, "remote"), "loadsheet-ui-peer");
    writeFileSync(
      join(bin, "ssh"),
      `#!${process.execPath}
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
while (args[0] === "-o") args.splice(0, 2);
if (args[0] === "--") args.shift();
const [host, command] = args;
if (host !== "box") process.exit(255);
const run = spawnSync("sh", ["-c", command], {
  stdio: "inherit",
  env: { ...process.env, PATH: ${JSON.stringify(remotePath)}, HOME: ${JSON.stringify(box)}, XDG_CACHE_HOME: ${JSON.stringify(join(box, ".cache"))} },
});
process.exit(run.status ?? 1);
`,
      { mode: 0o755 },
    );
    const remote = join(root, "fleet-remote.mjs");
    writeFileSync(
      remote,
      `import { spawnSync } from "node:child_process";
// It edits the Scan as JSON, so it does not pass on the ask for gzip.
const run = spawnSync(process.execPath, [${JSON.stringify(cli)}, ...process.argv.slice(2)], { encoding: "utf8", env: { ...process.env, LOADSHEET_SCAN_GZIP: "" } });
const scan = JSON.parse(run.stdout);
const item = scan.items.find((item) => item.id === "skill:box-kit");
item.path = "~/private";
scan.items.push({ ...item, id: "skill:box-notes", ref: { kind: "skill", name: "box-notes" }, path: "~/notes.md" });
process.stdout.write(JSON.stringify(scan));
`,
    );

    const cwd = mkdtempSync(join(root, "fleet-cwd-"));
    const {
      child,
      port: started,
      exited,
    } = startUi(["--fleet=box"], cwd, "--ui", home, {
      PATH: `${bin}:${env.PATH}`,
      LOADSHEET_FLEET_COMMAND: `${process.execPath} ${remote}`,
    });
    const port = await started;
    const report = reportIn((await get(port, "/")).body).report;
    expect(report.mode).toBe("fleet");
    const paths = report.sheet.flatMap((sheet) => sheet.lines.map((line) => line.path));
    expect(paths).toEqual(expect.arrayContaining(["~/private", "~/notes.md"]));

    const index = await get(port, "/skill-files.json");
    const mains = JSON.parse(index.body) as Record<string, string>;
    expect(Object.keys(mains)).toEqual(["~/.claude/skills/desk-kit"]);
    expect(index.body).not.toContain("private body");
    for (const at of ["~/private", "~/notes.md"])
      expect(await get(port, `/skill-files.json?path=${encodeURIComponent(at)}`), at).toMatchObject(
        { status: 404 },
      );
    const desk = await get(
      port,
      `/skill-files.json?path=${encodeURIComponent("~/.claude/skills/desk-kit")}`,
    );
    expect(desk.status).toBe(200);
    expect(desk.body).toContain("desk-kit body.");
    expect(desk.body).not.toContain(secret);
    child.kill("SIGINT");
    expect(await exited).toBe(0);
  });

  it.concurrent("wrapped serves the same page and prints its #/wrapped address", async () => {
    const { root, startUi } = workspace();
    const { child, port, exited, output } = startUi([join(root, "pack")], root, "wrapped");
    const bound = await port;
    expect(output()).toContain(`Serving your Wrapped at http://127.0.0.1:${bound}/#/wrapped`);
    expect(reportIn((await get(bound, "/")).body).report.source).toBe("pack");
    child.kill("SIGINT");
    expect(await exited).toBe(0);
  });

  it("--port serves on the port given", async () => {
    const { root, startUi } = workspace();
    const free = await new Promise<number>((done) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => done(port));
      });
    });
    const { child, port, exited } = startUi([join(root, "pack"), "--port", String(free)], root);
    expect(await port).toBe(free);
    child.kill("SIGINT");
    expect(await exited).toBe(0);
  });
});

describe("a skill's folder", () => {
  const kit = (dir: string) => new Map([["~/kit", { path: dir, folder: true }]]);

  it("walks each real folder once, so a link back to a real ancestor ends", async () => {
    const dir = mkdtempSync(join(tmp, "loop-"));
    mkdirSync(join(dir, "b"));
    writeFileSync(join(dir, "SKILL.md"), "kit\n");
    writeFileSync(join(dir, "b", "x.md"), "x\n");
    // `c` leads to `b`, and from inside it each link leads back up: shown under `c`, `b` is not
    // the folder that holds them, which a check on the shown path misses.
    symlinkSync(join(dir, "b"), join(dir, "c"));
    for (const name of ["self", "self2"]) symlinkSync(join(dir, "b"), join(dir, "b", name));
    symlinkSync(dir, join(dir, "b", "up"));
    expect(await readSkillFolder(kit(dir), "~/kit")).toEqual({
      files: [
        { path: "SKILL.md", size: 4, text: "kit\n" },
        { path: "b/x.md", size: 2, text: "x\n" },
      ],
      more: 0,
    });
  });

  it("stops at MAX_FILES and walks no folder past it", async () => {
    const dir = mkdtempSync(join(tmp, "many-"));
    const name = (n: number) => `f${String(n).padStart(4, "0")}.md`;
    for (let n = 0; n < MAX_FILES + 10; n += 1) writeFileSync(join(dir, name(n)), "");
    // After the cap in path order: a folder whose files are never counted.
    mkdirSync(join(dir, "zz"));
    for (let n = 0; n < 50; n += 1) writeFileSync(join(dir, "zz", name(n)), "");
    const folder = (await readSkillFolder(kit(dir), "~/kit"))!;
    expect(folder.files).toHaveLength(MAX_FILES);
    expect(folder.files.at(-1)!.path).toBe(name(MAX_FILES - 1));
    expect(folder.more).toBe(10);
  });
});
