// Claude Code's auto memory: `<config>/projects/<project>/memory/`, a MEMORY.md index that loads at
// the start of every session in that project, and one file per memory, read on demand. Claude Code
// names `<project>` after the git repository's root, so every worktree and subfolder of a repository
// shares one folder; outside a repository, after the folder the session started in. Each folder's
// index is one Item, with counts only: no memory's text or file name leaves this file.
import type { Files, Place } from "@loadsheet/kit";
import { sha256 } from "@loadsheet/kit";
import { pathsWithPrefix } from "./inventory.ts";
import { normalPath } from "./path.ts";
import type { Item, MemoryStats } from "@loadsheet/schema";
import {
  DATED_STATE,
  MAX_FILE_BYTES,
  MEMORY_ARCHIVABLE_FRONTMATTER,
  MEMORY_FRONTMATTER,
  MEMORY_FRONTMATTER_START,
  STALE_MEMORY_DAYS,
} from "@loadsheet/schema/helpers";

/** How Claude Code names a project's folder under `projects/`: each character but a letter or digit becomes `-`. */
export const claudeProjectFolder = (path: string) => path.replace(/[^A-Za-z0-9]/gu, "-");

const DATED = new RegExp(DATED_STATE, "u");
const FRONTMATTER_START = new RegExp(MEMORY_FRONTMATTER_START, "u");
const FRONTMATTER = new RegExp(MEMORY_FRONTMATTER, "u");
const ARCHIVABLE_FRONTMATTER = new RegExp(MEMORY_ARCHIVABLE_FRONTMATTER, "iu");

/** The most of MEMORY.md a session loads, as Claude Code documents it: the first 200 lines or 25KB. */
const LOADED_LINES = 200;
const LOADED_BYTES = 25 * 1024;

/**
 * Walks UTF-16 code units in `text.slice(0, end)` up to `maxBytes` UTF-8 bytes (matching
 * `TextEncoder`, including surrogate pairs and lone surrogates), never splitting a surrogate pair.
 */
const utf8Prefix = (text: string, end: number, maxBytes: number) => {
  let bytes = 0;
  let i = 0;
  while (i < end) {
    const code = text.charCodeAt(i);
    let charBytes: number;
    let step = 1;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < end) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += step;
  }
  return { length: i, bytes };
};

const utf8ByteLength = (text: string) =>
  utf8Prefix(text, text.length, Number.POSITIVE_INFINITY).bytes;

/** Lines as `wc -l` counts them: newline characters. */
const linesOf = (text: string) => {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count += 1;
  return count;
};

/** The characters of MEMORY.md a session loads: up to 200 lines and 25KB UTF-8, without splitting a surrogate pair. */
const loadedChars = (text: string) => {
  let end = text.length;
  let lines = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
    lines += 1;
    if (lines === LOADED_LINES) {
      end = at + 1;
      break;
    }
  }
  return utf8Prefix(text, end, LOADED_BYTES).length;
};

const DIR_CONCURRENCY = 32;
const FILE_CONCURRENCY = 8;

const mapLimit = async <T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

/**
 * Whether a note looks like dated state rather than durable guidance.
 * @internal
 */
export const looksDated = (text: string) => {
  const frontmatter = FRONTMATTER.exec(text);
  if (!frontmatter) return !FRONTMATTER_START.test(text) && DATED.test(text);
  return (
    ARCHIVABLE_FRONTMATTER.test(frontmatter[1]!) && DATED.test(text.slice(frontmatter[0].length))
  );
};

const MEMORY = /^(.*)\/projects\/([^/]+)\/memory\/(.+)$/su;

/** A home folder's own name, as Claude Code spells it in a folder name when no home is known. */
const SOME_HOME =
  /^(?:-+(?:home-+|users-+|var-+home-+|root(?:-|$))|[a-z]--+(?:users|documents-and-settings)-+)/iu;

/**
 * The name of a project's memory: its folder, with the part that spells the home directory written
 * `~`, so neither a name nor a path holds the home's own path. The folder of the home itself is `~`.
 * A Windows home (`C:\Users\jo`, folder `C--Users-jo`) matches in any letter case, as Windows
 * paths do. Copied or unknown homes get a separate opaque name rather than reusing a local alias.
 */
const homeAlias = (folder: string, place: Place | undefined) => {
  const home = place ? normalPath(place.home.replaceAll("\\", "/")) : "";
  if (!home || home === "/" || /^[A-Za-z]:\/?$/u.test(home)) return undefined;
  const prefix = claudeProjectFolder(home);
  const windows = /^[A-Za-z]:/u.test(home);
  const at = windows ? folder.toLowerCase() : folder;
  const base = windows ? prefix.toLowerCase() : prefix;
  if (at === base || at.startsWith(`${base}-`)) return `~${folder.slice(prefix.length)}`;
  return undefined;
};

/** A name loadsheet puts in an id: the folder's characters as Claude Code writes them, or `~` before them. */
const MEMORY_NAME = /^~?[A-Za-z0-9._-]{0,200}$/u;

/**
 * One Item per project memory folder under `config` that holds a MEMORY.md, none when auto memory
 * is off. A folder of memories with no index loads nothing, so it has no Item.
 */
export const claudeMemoryItems = async (
  files: Files,
  config: string | undefined,
  place: Place | undefined,
  enabled: (folder: string) => boolean = () => true,
  now = Date.now(),
): Promise<Item[]> => {
  const folders = new Map<string, { root: string; files: string[] }>();
  const paths = config === undefined ? files.paths : pathsWithPrefix(files, `${config}/projects/`);
  for (const path of paths) {
    if (!path.includes("/memory/")) continue;
    const match = MEMORY.exec(path);
    if (!match || (config !== undefined && match[1] !== config)) continue;
    const [root, folder, rest] = [match[1]!, match[2]!, match[3]!];
    if (!enabled(folder)) continue;
    if (rest === "archive" || rest.startsWith("archive/")) continue;
    const key = `${root}/projects/${folder}`;
    const entry = folders.get(key) ?? { root, files: [] };
    entry.files.push(rest);
    folders.set(key, entry);
  }
  const entries = [...folders.entries()].filter(([, { files: names }]) =>
    names.includes("MEMORY.md"),
  );
  const hasModified = files.modified !== undefined;
  const staleCutoff = STALE_MEMORY_DAYS * 86_400_000;
  const resolved = await mapLimit(
    entries,
    DIR_CONCURRENCY,
    async ([key, { root, files: names }]): Promise<Item | undefined> => {
      const folder = key.slice(`${root}/projects/`.length);
      const alias = homeAlias(folder, place);
      const unknownHome = alias === undefined && SOME_HOME.test(folder);
      const candidate = unknownHome ? undefined : (alias ?? folder);
      if (candidate !== undefined && (!MEMORY_NAME.test(candidate) || candidate === "")) {
        return undefined;
      }
      const indexPath = `${key}/memory/MEMORY.md`;
      const [folderDigest, index, directIndexRaw] = await Promise.all([
        sha256(folder),
        files.text(indexPath),
        files.isDirect?.(indexPath),
      ]);
      const name = candidate ?? `~unknown-${folderDigest}`;
      const size = index === undefined ? await files.size?.(indexPath) : utf8ByteLength(index);
      if (size === undefined || (index === undefined && size <= MAX_FILE_BYTES)) return undefined;
      const directIndex = directIndexRaw !== false;
      const [fileStats, digest] = await Promise.all([
        hasModified
          ? mapLimit(names, FILE_CONCURRENCY, async (file) => {
              const path = `${key}/memory/${file}`;
              const modified = await files.modified?.(path);
              if (
                modified === undefined ||
                file === "MEMORY.md" ||
                file.includes("/") ||
                !file.endsWith(".md") ||
                now - modified <= staleCutoff
              ) {
                return { modified, stale: false };
              }
              if (directIndex && (await files.isDirect?.(path)) === false) {
                return { modified, stale: false };
              }
              const text = await files.text(path);
              return { modified, stale: text !== undefined && looksDated(text) };
            })
          : Promise.resolve([]),
        sha256(index ?? `oversized-memory:${folderDigest}:${size}`),
      ]);
      let latest: number | undefined;
      let stale = 0;
      for (const stat of fileStats) {
        if (stat.modified !== undefined) latest = Math.max(latest ?? 0, stat.modified);
        if (stat.stale) stale += 1;
      }
      const memory: MemoryStats = {
        lines: index === undefined ? null : linesOf(index),
        bytes: size,
        files: names.length,
        stale,
        ...(place && !unknownHome && directIndex ? { folderDigest } : {}),
      };
      if (latest !== undefined) memory.modified = new Date(latest).toISOString().slice(0, 10);
      return {
        id: `memory:${name}`,
        ref: { kind: "memory", name },
        harnesses: ["claude-code"],
        scope: "project",
        managedBy: "hand",
        path: `${root}/projects/${name}/memory/MEMORY.md`,
        digest,
        chars:
          index === undefined
            ? { listed: 0, body: 0 }
            : { listed: loadedChars(index), body: index.length },
        modelInvocable: true,
        memory,
      };
    },
  );
  return resolved.filter((item): item is Item => item !== undefined);
};
