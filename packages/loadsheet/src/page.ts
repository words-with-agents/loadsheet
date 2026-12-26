// After a text report, the same Report as the web UI's single HTML file, written to loadsheet's cache,
// and a box that links to it: the person opens the web view without running anything else.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Style } from "@loadsheet/core";
import type { Report } from "@loadsheet/schema";

/**
 * The Report as the body of `<script type="application/json" id="report">`. A name comes from the
 * user's disk, so every `<` is escaped: no `</script` or `<!--` in it can end the element. U+2028
 * and U+2029 are escaped too, for any reader that takes the text as JavaScript.
 */
const reportJson = (report: Report): string =>
  JSON.stringify(report)
    .replaceAll("<", String.raw`\u003c`)
    .replaceAll("\u2028", String.raw`\u2028`)
    .replaceAll("\u2029", String.raw`\u2029`);

/** The page with the Report element before its first script, so the app finds it when it runs. */
export const injectReport = (html: string, report: Report, route?: string): string => {
  const initial = route === undefined ? "" : ` data-route="${encodeURIComponent(route)}"`;
  const element = `<script type="application/json" id="report"${initial}>${reportJson(report)}</script>`;
  const at = html.search(/<script/iu);
  if (at !== -1) return html.slice(0, at) + element + html.slice(at);
  const end = html.search(/<\/body/iu);
  return end === -1 ? html + element : html.slice(0, end) + element + html.slice(end);
};

/**
 * The web UI's folder: dist/web, where loadsheet's build copies it, or LOADSHEET_WEB_DIR. Undefined
 * when it holds no page; one that is a link is not copied, so it is no page to put the Report into.
 */
export const webDir = (): string | undefined => {
  const web = resolve(
    process.env.LOADSHEET_WEB_DIR || fileURLToPath(new URL("./web/", import.meta.url)),
  );
  return lstatSync(join(web, "index.html"), { throwIfNoEntry: false })?.isFile() ? web : undefined;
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
  const htmlPromise = readFile(join(web, "index.html"), "utf8").then((template) =>
    injectReport(template, report, route),
  );
  const dirPromise = import("@loadsheet/kit/node").then(async ({ defaultCacheDir }) => {
    const dir = join(defaultCacheDir({ home: homedir(), env: process.env }), "reports");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  });
  const [html, dir] = await Promise.all([htmlPromise, dirPromise]);
  // Through a temporary file, so a browser that opens the page never reads half of it.
  const id = randomBytes(13).toString("hex");
  const temporary = join(dir, `${id}.tmp`);
  const file = join(dir, `${Date.now()}-${id}.html`);
  try {
    await writeFile(temporary, html, { flag: "wx", mode: 0o600 });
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
