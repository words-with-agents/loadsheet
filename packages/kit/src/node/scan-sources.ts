// The files a harness names as its sources, as one Files, and whether the harness is installed.
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import type { Files, MachineReader, Place } from "../index.ts";
import { dirFiles, onDisk } from "./files.ts";
import { limiter } from "./limit.ts";

const FS_CONCURRENCY = 64;
const fsLimit = limiter(FS_CONCURRENCY);
const IS_DIRECT = async () => true;
const NOT_DIRECT = async () => false;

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
  text: () => Promise<string | undefined>;
  size: () => Promise<number | undefined>;
  modified: () => Promise<number | undefined>;
  isDirect?: () => Promise<boolean | undefined>;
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

type Folder = Awaited<ReturnType<typeof dirFiles>>;

/**
 * What one scan has read and worked out. Most harnesses name `~/.agents/skills`, some through a
 * link, so a scan walks each real folder once, reads each of its files once and works each text
 * out once for all of them. The next scan starts empty, so it sees what changed on disk.
 */
export interface ScanReads {
  dirCache: Map<string, Promise<Dirent[]>>;
  folders: Map<string, Promise<Folder>>;
  worked: Map<(text: string) => unknown, Map<string, unknown>>;
}

export const scanReads = (): ScanReads => ({
  dirCache: new Map(),
  folders: new Map(),
  worked: new Map(),
});

const folderOnce = async (
  source: string,
  { folders, dirCache }: ScanReads,
  knownReal?: string,
): Promise<Folder> => {
  const real = knownReal ?? (await fsLimit(() => realpath(source)));
  let folder = folders.get(real);
  if (!folder) {
    folder = dirFiles(real, { real, dirCache }).then((files) => {
      const texts = new Map<string, Promise<string | undefined>>();
      const text = (path: string) => {
        let read = texts.get(path);
        if (!read) texts.set(path, (read = files.text(path).catch(() => undefined)));
        return read;
      };
      return { ...files, text };
    });
    folders.set(real, folder);
  }
  return folder;
};

const workOnce =
  ({ worked }: ScanReads): NonNullable<Files["once"]> =>
  <T>(work: (text: string) => T, text: string) => {
    let results = worked.get(work);
    if (!results) worked.set(work, (results = new Map()));
    if (!results.has(text)) results.set(text, work(text));
    return results.get(text) as T;
  };

/**
 * A harness's sources as one Files; a source that is missing or unreadable is left out. A source
 * may hold one `*` folder segment, which matches every folder at that level.
 */
const sourceFiles = async (
  sources: readonly string[],
  home: string,
  reads: ScanReads,
): Promise<Files> => {
  // Every source is looked at once, and their files are keyed in the sources' order.
  const expanded = (await Promise.all(sources.map(expandSource))).flat();
  const found = await Promise.all(
    expanded.map(async ({ source, glob }): Promise<[string, SourceFile][]> => {
      const key = homeKey(source, home);
      let info: Stats | undefined;
      let prefixDirect = false;
      let knownReal: string | undefined;

      if (!glob) {
        info = await fsLimit(() => stat(source)).catch(() => undefined);
      } else {
        const linfo = await fsLimit(() => lstat(source)).catch(() => undefined);
        if (!linfo) return [];
        const isLink = linfo.isSymbolicLink();
        info = isLink ? await fsLimit(() => stat(source)).catch(() => undefined) : linfo;
        if (!info) return [];
        prefixDirect = !isLink && glob.entryDirect !== false;
        if (prefixDirect && glob.entryDirect === undefined) {
          const entryInfo = await fsLimit(() => lstat(`${glob.root}/${glob.entryName}`)).catch(
            () => undefined,
          );
          if (!entryInfo?.isDirectory()) prefixDirect = false;
        }
        if (prefixDirect && glob.restSegments.length > 1) {
          let at = `${glob.root}/${glob.entryName}`;
          for (const segment of glob.restSegments.slice(0, -1)) {
            at += `/${segment}`;
            const segInfo = await fsLimit(() => lstat(at)).catch(() => undefined);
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
        const files = await folderOnce(source, reads, knownReal).catch(() => undefined);
        if (!files) return [];
        return files.paths.map((path) => [
          `${key}/${path}`,
          {
            text: () => files.text(path),
            size: () => files.size(path).catch(() => undefined),
            modified: () => files.modified(path).catch(() => undefined),
            ...(glob ? { isDirect: prefixDirect ? () => files.isDirect(path) : NOT_DIRECT } : {}),
          },
        ]);
      }
      if (info?.isFile()) {
        const fileInfo = info;
        return [
          [
            key,
            {
              text: async () =>
                fileInfo.size > MAX_SOURCE_FILE_BYTES
                  ? undefined
                  : fsLimit(() => readFile(source, "utf8")).catch(() => undefined),
              modified: async () => fileInfo.mtimeMs,
              size: async () => fileInfo.size,
              ...(glob ? { isDirect: prefixDirect ? IS_DIRECT : NOT_DIRECT } : {}),
            },
          ],
        ];
      }
      return [];
    }),
  );
  const readers = new Map(found.flat());
  return {
    paths: [...readers.keys()].sort(),
    text: async (path) => readers.get(path)?.text(),
    size: async (path) => readers.get(path)?.size(),
    modified: async (path) => readers.get(path)?.modified(),
    isDirect: async (path) => readers.get(path)?.isDirect?.(),
    once: workOnce(reads),
    exists: (path) =>
      onDisk(path === "~" || path.startsWith("~/") ? `${home}${path.slice(1)}` : path),
  };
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
  const installed = roots
    ? (await Promise.all(roots.map(onDisk))).some(Boolean)
    : await onDisk(machine.home(place));
  const files =
    installed || (roots === undefined && machine.transcripts)
      ? await sourceFiles(machine.sources(place), place.home, reads)
      : undefined;
  return { installed, files };
};
