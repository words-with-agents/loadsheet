// `loadsheet build`, `loadsheet --ui` and `loadsheet wrapped`: the Report the default command prints, put
// into the web UI's page, written to a folder or served from memory on 127.0.0.1.
import { printAndExit } from "./stdout.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import type { Report } from "@loadsheet/schema";
import pkg from "../package.json" with { type: "json" };
import { answer, exit, fieldsOf, messageOf, reader, usageError } from "./common.ts";
import { injectReport, readWebTemplate, tildify, webDir, writeInjectedReport } from "./page.ts";
import type { LocalSkills, SkillMains } from "./skill-files.ts";

const gzipAsync = promisify(gzipCallback);

/** @internal */
export { injectReport };

/**
 * The file `build` leaves in its folder: the files it wrote, so a later build replaces only those.
 * @internal
 */
export const MARKER = ".loadsheet-build";

const usage = `Usage: loadsheet build [--out <dir>] [options]  Write the report as a web page to <dir>
                                                (default ./loadsheet-report)
       loadsheet --ui [--port <n>] [options]     Serve the report as a web page on 127.0.0.1
       loadsheet wrapped [--port <n>] [options]  Serve it open at Wrapped: your last days with
                                                your agents, as a story

The options are the default command's (\`loadsheet --help\`); the Report is the one it prints.
build writes only into a folder that is missing, empty or one it wrote before.
`;

const fail: (message: string) => never = usageError("loadsheet build");

const buildLocation = (path: string) => {
  if (!isAbsolute(path)) return { path };
  const fromHome = relative(homedir(), path);
  if (isAbsolute(fromHome) || fromHome === ".." || fromHome.startsWith(`..${sep}`)) return { path };
  const fromCwd = relative(process.cwd(), path);
  return isAbsolute(fromCwd) ? { path: fromHome, relativeTo: "home" } : { path: fromCwd };
};

/** The web UI's built files, relative to `dir`, with `/` separators. */
const distFiles = (dir: string): string[] =>
  [
    ...new Set(
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const file = relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/");
          return file === "index.html.br" ? "index.html" : file;
        }),
    ),
  ].sort();

/**
 * Splits this command's own flags from the ones the default command takes. After `--` every word is
 * the default command's: a pack may be named `--ui`.
 */
const parse = (argv: string[]) => {
  const build = argv[0] === "build";
  const wrapped = argv[0] === "wrapped";
  const rest = build || wrapped ? argv.slice(1) : argv;
  let out: string | undefined;
  let port: string | undefined;
  let ui = wrapped;
  let help = false;
  let version = false;
  let scan = false;
  const forward: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--") {
      forward.push(...rest.slice(index));
      break;
    }
    const value = (flag: string) => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      const next = rest[(index += 1)];
      // A value that starts with a dash goes after `=`, so a forgotten value takes no option for one.
      if (next === undefined || next.startsWith("-"))
        fail(`${flag} takes a value; write one that starts with - as ${flag}=<value>`);
      return next;
    };
    if (arg === "--out" || arg.startsWith("--out=")) out = value("--out");
    else if (arg === "--port" || arg.startsWith("--port=")) port = value("--port");
    else if (arg === "--ui") ui = true;
    else if (arg === "--help") help = true;
    else if (arg === "--version") version = true;
    // The default command's two short options, alone or together as in `-vh`.
    else if (/^-[hv]+$/u.test(arg)) {
      help ||= arg.includes("h");
      version ||= arg.includes("v");
    } else if (arg === "--scan") scan = true;
    else if (arg === "--json") continue;
    // The child must print JSON whatever format this run was asked for.
    else if (arg === "--format" || arg.startsWith("--format=")) value("--format");
    else if (arg === "--max-chars" || arg.startsWith("--max-chars=")) value("--max-chars");
    else forward.push(arg);
  }
  return { build, wrapped, ui, out, port, help, version, scan, forward };
};

/** The Report the default command builds for these flags, in-process. */
const buildReport = async (forward: string[], installed: Set<string>): Promise<Report> => {
  const { createReport } = await import("./main.ts");
  const note = (message: string) => {
    process.stderr.write(`${message}\n`);
  };
  return createReport(forward, { log: note, warn: note, installed });
};

/**
 * Writes the page into `out`, which must be missing, empty, or a folder this command wrote.
 * @internal
 */
export const writeBuild = async (
  out: string,
  web: string,
  html: string | { template: string; report: Report },
) => {
  // The page's files are read before `out` is looked at, so one that cannot be read changes nothing.
  let bodies: (readonly [string, string | Buffer | { template: string; report: Report }])[];
  try {
    bodies = distFiles(web).map(
      (file) => [file, file === "index.html" ? html : readFileSync(join(web, file))] as const,
    );
  } catch (error) {
    exit(`Cannot read the web UI: ${messageOf(error)}`, 1);
  }
  const files = bodies.map(([file]) => file);
  const unreadable = `${out} cannot be read; name an empty or missing folder with --out`;
  let previous: string[] = [];
  let folder;
  try {
    // Not through a link: one that leads nowhere is still in the way of a folder.
    folder = lstatSync(out, { throwIfNoEntry: false });
  } catch {
    exit(unreadable);
  }
  if (folder) {
    if (!folder.isDirectory()) exit(`${out} is not a folder; loadsheet build writes a folder`);
    let entries;
    try {
      entries = readdirSync(out);
    } catch {
      exit(unreadable);
    }
    if (entries.length > 0) {
      const marker = join(out, MARKER);
      let link = false;
      try {
        // Only a regular file is read: a pipe in its place would never end.
        const found = lstatSync(marker);
        link = found.isSymbolicLink();
        if (!found.isFile()) throw new Error("no marker file");
        const listed = fieldsOf(JSON.parse(readFileSync(marker, "utf8")))?.files;
        // A build lists relative paths inside its folder, and no path holds a NUL: a list with
        // anything else is not a build's, and none of it is replaced.
        const path = (file: unknown) =>
          typeof file === "string" &&
          !file.includes("\0") &&
          !isAbsolute(file) &&
          resolve(out, file).startsWith(out + sep);
        if (!Array.isArray(listed) || !listed.every(path)) throw new Error("no file list");
        previous = listed;
      } catch {
        exit(
          link
            ? `${marker} is a link; loadsheet build writes and deletes through no link`
            : `${out} holds files loadsheet build did not write; name an empty or missing folder with --out`,
        );
      }
    }
  }
  // A file the last build did not write is the user's: stop before touching anything.
  const mine = new Set([...previous, MARKER]);
  for (const file of files) {
    if (!mine.has(file) && existsSync(join(out, file)))
      exit(`${join(out, file)} is not loadsheet build's; it will not overwrite it`);
  }
  // Every path is looked at before any is changed, so a build that stops has changed nothing. A link
  // on the way to a file leads out of the folder, where nothing is loadsheet build's; a folder where
  // a file goes, or a file where a folder goes, is the user's change to the last build.
  const there = new Set<string>();
  for (const file of [...previous, ...files, MARKER]) {
    const parts = relative(out, resolve(out, file)).split(sep);
    let path = out;
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      let found;
      try {
        found = lstatSync(path, { throwIfNoEntry: false });
      } catch {
        exit(`${path} cannot be read; name an empty or missing folder with --out`);
      }
      if (!found) break;
      if (found.isSymbolicLink())
        exit(`${path} is a link; loadsheet build writes and deletes through no link`);
      const last = index === parts.length - 1;
      if (last ? !found.isFile() : !found.isDirectory())
        exit(
          `${path} is not the ${last ? "file" : "folder"} loadsheet build wrote; name an empty or missing folder with --out`,
        );
      if (last) there.add(path);
    }
  }
  // Only a file the loop above found is deleted: a listed path that is not there needs no removal.
  const marker = join(out, MARKER);
  for (const file of previous) {
    const path = resolve(out, file);
    if (path === marker || !there.has(path)) continue;
    rmSync(path, { force: true });
    // Folders the last build made go too, once nothing else is left in them.
    for (let dir = dirname(path); dir.startsWith(out + sep); dir = dirname(dir)) {
      try {
        rmdirSync(dir);
      } catch {
        break;
      }
    }
  }
  await mkdir(out, { recursive: true });
  if (there.has(marker)) rmSync(marker, { force: true });
  await writeFile(marker, `${JSON.stringify({ tool: `loadsheet@${pkg.version}`, files })}\n`, {
    flag: "wx",
  });
  for (const [file, body] of bodies) {
    const target = join(out, file);
    await mkdir(dirname(target), { recursive: true });
    if (typeof body === "string" || Buffer.isBuffer(body)) await writeFile(target, body);
    else await writeInjectedReport(target, body.template, body.report);
  }
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Where the served page asks for the files of each skill's folder. Only the page on 127.0.0.1 has
 * it: a `build` folder may be hosted, so it carries none.
 */
const SKILL_FILES = "skill-files.json";

interface CachedBody {
  body: Buffer;
  etag: string;
  gzip?: Buffer | Promise<Buffer>;
}

const cacheBody = (text: string): CachedBody => {
  const body = Buffer.from(text);
  return { body, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
};

const acceptsGzip = (header: string | undefined) => {
  let wildcard = false;
  for (const part of header?.split(",") ?? []) {
    const [encoding, quality] = part
      .trim()
      .toLowerCase()
      .split(/\s*;\s*q\s*=\s*/u);
    const allowed = quality === undefined || Number(quality) > 0;
    if (encoding === "gzip") return allowed;
    if (encoding === "*") wildcard = allowed;
  }
  return wildcard;
};

/**
 * Serves the page and the UI's files from memory on 127.0.0.1 until the process is stopped, and the
 * files of the skills `local` holds at SKILL_FILES, read from disk on each request so an edited
 * skill shows.
 */
const serve = (
  web: string,
  page: CachedBody,
  local: LocalSkills,
  readSkillMains: typeof import("./skill-files.ts").readSkillMains,
  readSkillFolder: typeof import("./skill-files.ts").readSkillFolder,
  port: number,
  hash = "",
) => {
  let index: (CachedBody & { mains: SkillMains }) | undefined;
  // Only these paths are served, so no request reaches a file outside the UI's folder.
  const files = new Map<string, Buffer>(
    distFiles(web).map((file) => [
      file,
      file === "index.html" ? page.body : readFileSync(join(web, file)),
    ]),
  );
  // The port it listens on, once it does: no request comes before.
  let bound = port;
  const server = createServer(async (request, response) => {
    const send = async (
      status: number,
      body: string | Buffer,
      type = "text/plain; charset=utf-8",
      cached?: CachedBody,
    ) => {
      const etag = cached?.etag;
      const matches =
        etag &&
        request.headers["if-none-match"]?.split(",").some((value) => {
          const tag = value.trim();
          return tag === "*" || tag === etag || tag === `W/${etag}`;
        });
      const compress =
        Buffer.byteLength(body) >= 1024 && acceptsGzip(request.headers["accept-encoding"]);
      const headers = {
        "content-type": type,
        vary: "accept-encoding",
        ...(compress && { "content-encoding": "gzip" }),
        ...(etag
          ? { etag: compress ? `W/${etag}` : etag, "cache-control": "private, no-cache" }
          : { "cache-control": "no-store" }),
        "x-content-type-options": "nosniff",
      };
      if (matches || request.method === "HEAD") {
        response.writeHead(matches ? 304 : status, headers);
        response.end();
        return;
      }
      if (!compress) {
        response.writeHead(status, headers);
        response.end(body);
        return;
      }
      let compressed: Buffer;
      if (cached) {
        if (cached.gzip === undefined) {
          const pending = gzipAsync(body, { level: 1 }).then(
            (buffer) => {
              cached.gzip = buffer;
              return buffer;
            },
            (error) => {
              if (cached.gzip === pending) cached.gzip = undefined;
              throw error;
            },
          );
          cached.gzip = pending;
        }
        compressed = await cached.gzip;
      } else {
        compressed = await gzipAsync(body, { level: 1 });
      }
      response.writeHead(status, headers);
      response.end(compressed);
    };
    // A page on another site that resolves its name to 127.0.0.1 sends its own Host. One Host only:
    // of two, `headers.host` holds the first and a proxy may route on the second.
    const hosts = request.headersDistinct.host ?? [];
    if (
      hosts.length !== 1 ||
      (hosts[0] !== `127.0.0.1:${bound}` && hosts[0] !== `localhost:${bound}`)
    )
      return await send(421, "Misdirected request\n");
    if (request.method !== "GET" && request.method !== "HEAD")
      return await send(405, "Method not allowed\n");
    let path: string;
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://x");
      path = decodeURIComponent(url.pathname).slice(1);
    } catch {
      return await send(400, "Bad request\n");
    }
    if (path === SKILL_FILES) {
      // The browser already keeps another site from reading the answer; a browser that says the
      // request comes from another site does not get one at all.
      const site = request.headers["sec-fetch-site"];
      if (site !== undefined && site !== "same-origin" && site !== "none")
        return await send(403, "Forbidden\n");
      // Without `path`, every skill's SKILL.md; with it, the whole folder of the skill the Report
      // lists at that path, and nothing for a path it does not list or this machine has no skill at.
      const at = url.searchParams.get("path");
      if (at === null) {
        const mains = await readSkillMains(local, index?.mains);
        if (!index || mains !== index.mains) index = { mains, ...cacheBody(JSON.stringify(mains)) };
        return await send(200, index.body, TYPES[".json"], index);
      }
      const folder = await readSkillFolder(local, at);
      if (!folder) return await send(404, "Not found\n");
      return await send(200, JSON.stringify(folder), TYPES[".json"]);
    }
    const body = files.get(path === "" ? "index.html" : path);
    if (body === undefined) return await send(404, "Not found\n");
    await send(
      200,
      body,
      TYPES[extname(path || "index.html")] ?? "application/octet-stream",
      body === page.body ? page : undefined,
    );
  });
  server.on("error", (error: NodeJS.ErrnoException) =>
    exit(
      error.code === "EADDRINUSE"
        ? `Port ${port} is in use; pick another with --port`
        : `Cannot serve the report: ${error.message}`,
      1,
    ),
  );
  server.listen(port, "127.0.0.1", () => {
    // A server listening on a TCP port has an AddressInfo, not a pipe's name.
    ({ port: bound } = server.address() as AddressInfo);
    process.stdout.write(
      `Serving ${hash ? "your Wrapped" : "the report"} at http://127.0.0.1:${bound}/${hash} (Ctrl+C stops it)\n`,
    );
  });
  const stop = () => {
    server.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
};

export async function run(argv: string[]): Promise<void> {
  const { build, wrapped, ui, out, port, help, version, scan, forward } = parse(argv);
  // The version before the help, as the default command answers both.
  if (version) {
    return printAndExit(`${pkg.version}\n`);
  }
  if (help) {
    return printAndExit(usage);
  }
  if (build && ui) fail(`build writes the page and --ui serves it; pick one`);
  if (!build && out !== undefined) fail(`--out is for loadsheet build`);
  if (!ui && port !== undefined) fail(`--port is for loadsheet --ui and wrapped`);
  if (scan) fail(`--scan prints a Scan, not a Report to show`);
  const portNumber = port === undefined ? 0 : Number(port);
  if (port !== undefined && (!/^\d+$/u.test(port) || portNumber < 1 || portNumber > 65_535))
    exit(`--port takes a port from 1 to 65535, got ${port}`);

  const web = webDir();
  if (web === undefined)
    exit("This build of loadsheet has no web UI, so it cannot run build or --ui.", 1);

  const installed = new Set<string>();
  const report = await buildReport(forward, installed);
  const template = readWebTemplate(web);
  if (build) {
    const dir = out ?? "loadsheet-report";
    await writeBuild(resolve(dir), web, { template, report });
    const path = join(dir, "index.html");
    process.exitCode = answer(
      reader.profile.format === "json"
        ? `${JSON.stringify(buildLocation(path))}\n`
        : `Wrote the report to ${tildify(path)}\n`,
    );
  } else {
    // Convert to Buffer immediately so the multi-MB HTML string is not retained in serve()'s closure.
    const page = cacheBody(injectReport(template, report));
    const { localSkills, readSkillFolder, readSkillMains } = await import("./skill-files.ts");
    const local = await localSkills(report, undefined, installed);
    serve(
      web,
      page,
      local,
      readSkillMains,
      readSkillFolder,
      portNumber,
      wrapped ? "#/wrapped" : "",
    );
  }
}
