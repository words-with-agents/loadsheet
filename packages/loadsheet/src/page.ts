// After a text report, the same Report as the web UI's single HTML file, written to loadsheet's cache,
// and a box that links to it: the person opens the web view without running anything else.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import type { Style } from "@loadsheet/core";
import type { Report } from "@loadsheet/schema";

const HTML_JSON_ESCAPE = /[<\u2028\u2029]/gu;
const HTML_JSON_REPLACEMENTS: Record<string, string> = {
  "<": String.raw`\u003c`,
  "\u2028": String.raw`\u2028`,
  "\u2029": String.raw`\u2029`,
};

/**
 * Escapes `<`, U+2028, and U+2029 in a JSON string in a single pass. A name comes from the user's
 * disk, so every `<` is escaped: no `</script` or `<!--` in it can end the element. U+2028 and
 * U+2029 are escaped too, for any reader that takes the text as JavaScript.
 */
const escapeReportJson = (json: string): string =>
  json.includes("<") || json.includes("\u2028") || json.includes("\u2029")
    ? json.replace(HTML_JSON_ESCAPE, (ch) => HTML_JSON_REPLACEMENTS[ch]!)
    : json;

const LARGE_ARRAY_THRESHOLD = 512;
const LARGE_ARRAY_SLICE = 1024;
const OBJECT_BREAK = /\},\{(?="\w)/gu;
const OBJECT_START = /^\{"\w/u;
const CHUNK_CHARS = 256 * 1024;
const WRITEV_FLUSH_BYTES = 512 * 1024;
const WRITEV_MAX_BUFFERS = 128;

const hasLargeArray = (value: Record<string, unknown>, depth: number): boolean => {
  if (depth <= 0) return false;
  for (const key of Object.keys(value)) {
    const entry = value[key];
    if (Array.isArray(entry) && entry.length > LARGE_ARRAY_THRESHOLD) return true;
    if (
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof (entry as { toJSON?: unknown }).toJSON !== "function" &&
      hasLargeArray(entry as Record<string, unknown>, depth - 1)
    )
      return true;
  }
  return false;
};

/**
 * Serializes a JSON value in chunks by slicing large arrays (`>512` items) into batches of 1024,
 * avoiding a monolithic multi-megabyte string and full-string regex/replace passes.
 */
export const streamReportJson = async (
  value: unknown,
  emit: (chunk: string) => void | Promise<void>,
  options: { htmlEscape?: boolean; newlineObjects?: boolean } = {},
): Promise<void> => {
  const { htmlEscape = false, newlineObjects = false } = options;
  const transform = (text: string): string =>
    htmlEscape
      ? escapeReportJson(text)
      : newlineObjects
        ? text.replace(OBJECT_BREAK, "},\n{")
        : text;

  const writeValue = async (current: unknown, depth: number): Promise<void> => {
    if (Array.isArray(current) && current.length > LARGE_ARRAY_THRESHOLD) {
      await emit("[");
      let prevEndedWithBrace = false;
      for (let index = 0; index < current.length; index += LARGE_ARRAY_SLICE) {
        const slice = current.slice(index, index + LARGE_ARRAY_SLICE);
        const body = transform(JSON.stringify(slice).slice(1, -1));
        if (index > 0) {
          const separator =
            newlineObjects && prevEndedWithBrace && OBJECT_START.test(body) ? ",\n" : ",";
          await emit(separator + body);
        } else {
          await emit(body);
        }
        prevEndedWithBrace = body.endsWith("}");
      }
      await emit("]");
      return;
    }
    if (
      depth > 0 &&
      current !== null &&
      typeof current === "object" &&
      !Array.isArray(current) &&
      typeof (current as { toJSON?: unknown }).toJSON !== "function" &&
      hasLargeArray(current as Record<string, unknown>, depth)
    ) {
      const record = current as Record<string, unknown>;
      await emit("{");
      let first = true;
      for (const key of Object.keys(record)) {
        const entry = record[key];
        if (entry === undefined) continue;
        const keyJson = htmlEscape ? escapeReportJson(JSON.stringify(key)) : JSON.stringify(key);
        await emit(`${first ? "" : ","}${keyJson}:`);
        first = false;
        await writeValue(entry, depth - 1);
      }
      await emit("}");
      return;
    }
    await emit(transform(JSON.stringify(current)));
  };

  await writeValue(value, 2);
};

const reportParts = (html: string, route?: string): readonly [string, string] => {
  const initial = route === undefined ? "" : ` data-route="${encodeURIComponent(route)}"`;
  const openTag = `<script type="application/json" id="report"${initial}>`;
  const closeTag = "</script>";
  const at = html.search(/<script/iu);
  if (at !== -1) return [html.slice(0, at) + openTag, closeTag + html.slice(at)];
  const end = html.search(/<\/body/iu);
  if (end !== -1) return [html.slice(0, end) + openTag, closeTag + html.slice(end)];
  return [html + openTag, closeTag];
};

const writevAll = async (handle: FileHandle, buffers: Buffer[]): Promise<void> => {
  let index = 0;
  let offset = 0;
  while (index < buffers.length) {
    const pending =
      index === 0 && offset === 0
        ? buffers
        : offset === 0
          ? buffers.slice(index)
          : [buffers[index]!.subarray(offset), ...buffers.slice(index + 1)];
    const { bytesWritten } = await handle.writev(pending);
    if (bytesWritten === 0) throw new Error("Short write");
    let remaining = bytesWritten;
    while (index < buffers.length && remaining > 0) {
      const available = buffers[index]!.length - offset;
      if (remaining >= available) {
        remaining -= available;
        index += 1;
        offset = 0;
      } else {
        offset += remaining;
        remaining = 0;
      }
    }
  }
};

/** Streams the page template with the escaped Report directly to `path` via `writev`. */
export const writeInjectedReport = async (
  path: string,
  template: string,
  report: Report,
  options: { route?: string; flag?: string; mode?: number } = {},
): Promise<void> => {
  const [before, after] = reportParts(template, options.route);
  const handle = await open(path, options.flag ?? "w", options.mode);
  try {
    const buffers: Buffer[] = [];
    let bufferedBytes = 0;
    let pending = "";
    const sealPending = () => {
      if (!pending) return;
      const buffer = Buffer.from(pending, "utf8");
      pending = "";
      buffers.push(buffer);
      bufferedBytes += buffer.length;
    };
    const flush = async () => {
      sealPending();
      if (buffers.length === 0) return;
      await writevAll(handle, buffers);
      buffers.length = 0;
      bufferedBytes = 0;
    };
    const append = (chunk: string) => {
      if (!chunk) return;
      if (pending.length + chunk.length >= CHUNK_CHARS) {
        if (pending) sealPending();
        if (chunk.length >= CHUNK_CHARS) {
          const buffer = Buffer.from(chunk, "utf8");
          buffers.push(buffer);
          bufferedBytes += buffer.length;
          return;
        }
      }
      pending += chunk;
    };
    const writeValue = async (current: unknown, depth: number): Promise<void> => {
      if (Array.isArray(current) && current.length > LARGE_ARRAY_THRESHOLD) {
        append("[");
        for (let index = 0; index < current.length; index += LARGE_ARRAY_SLICE) {
          const slice = current.slice(index, index + LARGE_ARRAY_SLICE);
          const body = escapeReportJson(JSON.stringify(slice).slice(1, -1));
          if (index > 0) append(",");
          append(body);
          if (bufferedBytes >= WRITEV_FLUSH_BYTES || buffers.length >= WRITEV_MAX_BUFFERS)
            await flush();
        }
        append("]");
        return;
      }
      if (
        depth > 0 &&
        current !== null &&
        typeof current === "object" &&
        !Array.isArray(current) &&
        typeof (current as { toJSON?: unknown }).toJSON !== "function" &&
        hasLargeArray(current as Record<string, unknown>, depth)
      ) {
        const record = current as Record<string, unknown>;
        append("{");
        let first = true;
        for (const key of Object.keys(record)) {
          const entry = record[key];
          if (entry === undefined) continue;
          const keyJson = escapeReportJson(JSON.stringify(key));
          append(first ? `${keyJson}:` : `,${keyJson}:`);
          first = false;
          await writeValue(entry, depth - 1);
        }
        append("}");
        return;
      }
      append(escapeReportJson(JSON.stringify(current)));
      if (bufferedBytes >= WRITEV_FLUSH_BYTES || buffers.length >= WRITEV_MAX_BUFFERS)
        await flush();
    };
    append(before);
    await writeValue(report, 2);
    append(after);
    await flush();
  } finally {
    await handle.close();
  }
};

/** The page with the Report element before its first script, so the app finds it when it runs. */
export const injectReport = (html: string, report: Report, route?: string): string => {
  const [before, after] = reportParts(html, route);
  return before + escapeReportJson(JSON.stringify(report)) + after;
};

/**
 * The web UI's folder: dist/web, where loadsheet's build copies it, or LOADSHEET_WEB_DIR. Undefined
 * when it holds no page; one that is a link is not copied, so it is no page to put the Report into.
 */
export const webDir = (): string | undefined => {
  const web = resolve(
    process.env.LOADSHEET_WEB_DIR || fileURLToPath(new URL("./web/", import.meta.url)),
  );
  return lstatSync(join(web, "index.html.br"), { throwIfNoEntry: false })?.isFile() ||
    lstatSync(join(web, "index.html"), { throwIfNoEntry: false })?.isFile()
    ? web
    : undefined;
};

let cachedTemplate: { file: string; mtimeMs: number; size: number; html: string } | undefined;

/**
 * Reads the web UI's HTML template from `web`, decompressing `index.html.br` once and memoizing
 * the result, or reading an uncompressed `index.html` otherwise.
 */
export const readWebTemplate = (web: string): string => {
  const brPath = join(web, "index.html.br");
  const brStat = lstatSync(brPath, { throwIfNoEntry: false });
  if (brStat?.isFile()) {
    if (
      cachedTemplate !== undefined &&
      cachedTemplate.file === brPath &&
      cachedTemplate.mtimeMs === brStat.mtimeMs &&
      cachedTemplate.size === brStat.size
    )
      return cachedTemplate.html;
    const html = brotliDecompressSync(readFileSync(brPath)).toString("utf8");
    cachedTemplate = { file: brPath, mtimeMs: brStat.mtimeMs, size: brStat.size, html };
    return html;
  }
  return readFileSync(join(web, "index.html"), "utf8");
};

export interface WrittenPage {
  file: string;
  pruned: Promise<void>;
}

const SNAPSHOT_NAME = /^\d{13}-(?:[\da-f]{26}|[\da-f-]{36})\.html$/u;

/** @internal */
export const pruneSnapshots = async (dir: string): Promise<void> => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const snapshots = entries
    .filter((entry) => entry.isFile() && SNAPSHOT_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  if (snapshots.length <= 10) return;
  await Promise.all(
    snapshots.slice(10).map((name) => rm(join(dir, name), { force: true }).catch(() => undefined)),
  );
};

/**
 * Writes a private snapshot in loadsheet's cache. Undefined when this build has no web UI.
 * Resolves right after the atomic rename; `pruned` settles once older snapshots are removed.
 */
export const writePage = async (
  report: Report,
  route?: string,
): Promise<WrittenPage | undefined> => {
  const web = webDir();
  if (web === undefined) return undefined;
  const dirPromise = import("@loadsheet/kit/files").then(async ({ defaultCacheDir }) => {
    const dir = join(defaultCacheDir({ home: homedir(), env: process.env }), "reports");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  });
  const template = readWebTemplate(web);
  const dir = await dirPromise;
  // Through a temporary file, so a browser that opens the page never reads half of it.
  const id = randomBytes(13).toString("hex");
  const temporary = join(dir, `${id}.tmp`);
  const file = join(dir, `${Date.now()}-${id}.html`);
  try {
    await writeInjectedReport(temporary, template, report, {
      route,
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, file);
  } catch (error) {
    // The write's error is the one to report; a temporary file left behind is only litter.
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return { file, pruned: pruneSnapshots(dir) };
};

/** A path under the home as `~/…`: the home path stays out of text that may be pasted elsewhere. */
export const tildify = (path: string) => {
  const home = homedir();
  return path.startsWith(home + sep)
    ? `~/${path
        .slice(home.length + 1)
        .split(sep)
        .join("/")}`
    : path;
};

/**
 * A box that links to the page. The link's text is the path with `~`; with `link`, the text is an
 * OSC 8 hyperlink to the file's URL, so a terminal opens it on click while the copied text still
 * holds no home path.
 */
export const pageBox = (file: string, style: Style, link: boolean): string => {
  const title = "Open the report in your browser";
  const shown = tildify(file);
  const href = pathToFileURL(file).href;
  const anchor = link ? `\u001B]8;;${href}\u001B\\${shown}\u001B]8;;\u001B\\` : shown;
  const width = Math.max(title.length, shown.length) + 4;
  const row = (text: string, styled: string) =>
    `${style("dim", "│")}  ${styled}${" ".repeat(width - 2 - text.length)}${style("dim", "│")}`;
  return [
    style("dim", `╭${"─".repeat(width)}╮`),
    row(title, style("bold", title)),
    row(shown, style("cyan", anchor)),
    style("dim", `╰${"─".repeat(width)}╯`),
    "",
  ].join("\n");
};

/** Whether a run opens the report itself: a person at a terminal, on this machine, who did not opt out. */
export const shouldOpen = (run: {
  reader: string;
  format: string;
  env: NodeJS.ProcessEnv;
  noOpen?: boolean;
}): boolean =>
  !run.noOpen &&
  run.reader === "terminal" &&
  run.format === "text" &&
  !run.env.SSH_CONNECTION &&
  !run.env.SSH_TTY;

/** The platform's opener for a file, run without a shell. */
const openerFor = (file: string, platform: NodeJS.Platform): [string, string[]] =>
  platform === "darwin"
    ? ["open", [file]]
    : platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", file]]
      : ["xdg-open", [file]];

/** Opens the file in the default browser. A missing or failing opener leaves the box's path to click. */
export const openPage = (
  file: string,
  platform: NodeJS.Platform = process.platform,
  start: typeof spawn = spawn,
): void => {
  const [program, args] = openerFor(file, platform);
  const child = start(program, args, { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
};
