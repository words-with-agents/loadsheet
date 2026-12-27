// The files a harness names as its sources, as one Files, and whether the harness is installed.
import { lstatSync, type Dirent, type Stats } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Files, MachineReader, Place } from "../index.ts";
import { diskReads, MAX_FILE_BYTES } from "./files.ts";
import { limiter } from "./limit.ts";

const FS_CONCURRENCY = 64;
const fsLimit = limiter(FS_CONCURRENCY);
/** `path` by its spelling alone, without a trailing `/`, as the adapters' `normalPath` spells it. */
const normal = (path: string) => posix.normalize(path).replace(/(?<=.)\/+$/u, "");

/** `path` keyed `~/...` under `home`, and absolute elsewhere. */
const homeKey = (path: string, home: string) => {
  const windows = /^[A-Za-z]:[\\/]/u.test(home);
  const root = normal(windows ? home.replaceAll("\\", "/") : home);
  const at = normal(windows ? path.replaceAll("\\", "/") : path);
  const base = windows ? root.toLowerCase() : root;
  const key = windows ? at.toLowerCase() : at;
  if (key === base) return "~";
  return key.startsWith(`${base}/`) ? `~/${at.slice(base.length + 1)}` : at;
};

/** A source file a harness names, such as `~/.claude.json`, which grows with use past MAX_FILE_BYTES. */
const MAX_SOURCE_FILE_BYTES = 64 * 1024 * 1024;

interface SourceFile {
  real: string;
  max: number;
  direct: boolean | undefined;
}

type ExpandedSource =
  | { source: string; glob?: undefined }
  | {
      source: string;
      glob: {
        root: string;
        entryName: string;
        restSegments: readonly string[];
        cleanRest: boolean;
        entryDirect: boolean | undefined;
        parentReal: string | undefined;
      };
    };

const linkInfo = (path: string) => {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
};

const isNonTraversable = (entry: Dirent) =>
  !entry.isDirectory() &&
  !entry.isSymbolicLink() &&
  (entry.isFile() ||
    entry.isFIFO() ||
    entry.isSocket() ||
    entry.isBlockDevice() ||
    entry.isCharacterDevice());

/**
 * The paths a source names: itself, or with a `*` segment, such as Claude Code's
 * `projects/*` + `/memory`, every folder at that level that holds the rest of the path.
 */
const expandSource = async (source: string): Promise<ExpandedSource[]> => {
  const star = source.indexOf("/*/");
  if (star === -1) return [{ source }];
  const parent = source.slice(0, star);
  const rest = source.slice(star + 2);
  const entries = await fsLimit(() => readdir(parent, { withFileTypes: true })).catch(
    () => undefined,
  );
  if (!entries || entries.length === 0) return [];
  const kept = entries.filter((entry) => !isNonTraversable(entry));
  if (kept.length === 0) return [];
  kept.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const restSegments = rest.slice(1).split("/");
  const cleanRest =
    restSegments.length > 0 &&
    restSegments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
  const hasDirect = kept.some((entry) => entry.isDirectory());
  const parentReal =
    cleanRest && hasDirect
      ? await fsLimit(() => realpath(parent)).catch(() => undefined)
      : undefined;
  return kept.map((entry) => ({
    source: `${parent}/${entry.name}${rest}`,
    glob: {
      root: parent,
      entryName: entry.name,
      restSegments,
      cleanRest,
      entryDirect: entry.isDirectory() ? true : entry.isSymbolicLink() ? false : undefined,
      parentReal,
    },
  }));
};

/** Each scan starts with empty caches so it sees edits since the previous scan. */
export const scanReads = () => {
  const worked = new Map<(text: string) => unknown, Map<string, unknown>>();
  const once: NonNullable<Files["once"]> = <T>(work: (text: string) => T, text: string) => {
    let results = worked.get(work);
    if (!results) worked.set(work, (results = new Map()));
    if (!results.has(text)) results.set(text, work(text));
    return results.get(text) as T;
  };
  return {
    ...diskReads(),
    worked,
    once,
  };
};
export type ScanReads = ReturnType<typeof scanReads>;

/**
 * A harness's sources as one Files; a source that is missing or unreadable is left out. A source
 * may hold one `*` folder segment, which matches every folder at that level.
 */
const sourceFiles = async (
  machine: MachineReader<unknown>,
  place: Place,
  reads: ScanReads,
): Promise<Files> => {
  const { home } = place;
  const { sources } = machine;
  const readers = new Map<string, SourceFile>();
  const load = async ({ source, glob }: ExpandedSource, stopAtSkillMd?: boolean | "plugin") => {
    const key = homeKey(source, home);
    let info: Stats | undefined;
    let prefixDirect = false;
    let knownReal: string | undefined;

    if (!glob) {
      info = reads.info(source);
    } else {
      const linfo = linkInfo(source);
      if (!linfo) return;
      const isLink = linfo.isSymbolicLink();
      info = isLink ? reads.info(source) : linfo;
      if (!info) return;
      prefixDirect = !isLink && glob.entryDirect !== false;
      if (prefixDirect && glob.entryDirect === undefined) {
        const entryInfo = linkInfo(`${glob.root}/${glob.entryName}`);
        if (!entryInfo?.isDirectory()) prefixDirect = false;
      }
      if (prefixDirect && glob.restSegments.length > 1) {
        let at = `${glob.root}/${glob.entryName}`;
        for (const segment of glob.restSegments.slice(0, -1)) {
          at += `/${segment}`;
          const segInfo = linkInfo(at);
          if (!segInfo?.isDirectory()) {
            prefixDirect = false;
            break;
          }
        }
      }
      if (prefixDirect && glob.cleanRest && glob.parentReal !== undefined) {
        knownReal = join(glob.parentReal, glob.entryName, ...glob.restSegments);
      }
    }

    if (info?.isDirectory()) {
      const real = knownReal ?? (await fsLimit(() => realpath(source)).catch(() => undefined));
      if (!real) return;
      const entries = await reads.folder(source, real, stopAtSkillMd).catch(() => undefined);
      if (entries?.size) return { key, entries, glob, prefixDirect };
    } else if (info?.isFile()) {
      const real = await fsLimit(() => realpath(source)).catch(() => undefined);
      if (!real) return;
      reads.stats.set(real, info);
      return { key, real, glob, prefixDirect };
    }
  };
  const add = (found: Awaited<ReturnType<typeof load>>) => {
    if (!found) return;
    const { key, glob, prefixDirect } = found;
    if (found.entries) {
      for (const [path, file] of found.entries) {
        readers.set(`${key}/${path}`, {
          real: file.real,
          max: MAX_FILE_BYTES,
          direct: glob ? prefixDirect && file.direct : undefined,
        });
      }
    } else {
      readers.set(key, {
        real: found.real,
        max: MAX_SOURCE_FILE_BYTES,
        direct: glob ? prefixDirect : undefined,
      });
    }
  };

  const expanded = (await Promise.all(machine.sources(place).map(expandSource))).flat();
  for (let i = 0; i < expanded.length; i += 128) {
    if (i) await setImmediate();
    const found = await Promise.all(
      expanded
        .slice(i, i + 128)
        .map((entry) =>
          load(
            entry,
            !entry.glob && entry.source.endsWith("/skills")
              ? (sources.stopAtSkillMd ?? true)
              : undefined,
          ),
        ),
    );
    for (const entry of found) add(entry);
  }

  const metadata = (path: string) => {
    const file = readers.get(path);
    return file && reads.info(file.real);
  };
  const files: Files = {
    paths: [...readers.keys()].sort(),
    text: async (path) => {
      const file = readers.get(path);
      return file && reads.text(file.real, file.max);
    },
    size: async (path) => metadata(path)?.size,
    modified: async (path) => metadata(path)?.mtimeMs,
    isDirect: async (path) => readers.get(path)?.direct,
    once: reads.once,
    exists: async (path) =>
      reads.exists(path === "~" || path.startsWith("~/") ? `${home}${path.slice(1)}` : path),
  };
  if (!sources.extraSources) return files;
  const groups = await sources.extraSources(files, place, (dir) =>
    fsLimit(() => readdir(dir)).catch(() => []),
  );
  if (!groups.length) return files;
  const extra = await Promise.all(
    groups.map(async (group) => {
      for (const source of group) {
        // Claude and Codex both install nested plugin skills, even below another SKILL.md.
        const root = await load({ source }, "plugin");
        if (root?.entries) return root;
      }
    }),
  );
  for (const entry of extra) add(entry);
  return { ...files, paths: [...readers.keys()].sort() };
};

/**
 * Whether a harness is installed here, and the files of its sources. A harness with explicit
 * install roots must have one before it can claim shared files. Without explicit roots, only
 * transcript-capable harnesses may inventory files when the default home is missing.
 */
export const harnessFiles = async (
  machine: MachineReader<unknown>,
  place: Place,
  reads: ScanReads,
) => {
  const roots = machine.installRoots?.(place);
  const installed = roots ? roots.some(reads.exists) : reads.exists(machine.home(place));
  const files =
    installed || (roots === undefined && machine.transcripts)
      ? await sourceFiles(machine, place, reads)
      : undefined;
  return { installed, files };
};
