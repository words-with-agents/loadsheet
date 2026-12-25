// The files a harness names as its sources, as one Files, and whether the harness is installed.
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { posix } from "node:path";
import type { Files, MachineReader, Place } from "../index.ts";
import { dirFiles, onDisk } from "./files.ts";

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
  isDirect?: () => Promise<boolean>;
}

/**
 * The paths a source names: itself, or with a `*` segment, such as Claude Code's
 * `projects/*` + `/memory`, every folder at that level that holds the rest of the path.
 */
const expandSource = async (source: string): Promise<{ source: string; globRoot?: string }[]> => {
  const star = source.indexOf("/*/");
  if (star === -1) return [{ source }];
  const parent = source.slice(0, star);
  const rest = source.slice(star + 2);
  const names = await readdir(parent).catch((): string[] => []);
  return names.sort().map((name) => ({ source: `${parent}/${name}${rest}`, globRoot: parent }));
};

const directFrom = async (root: string, file: string): Promise<boolean> => {
  const segments = file.slice(root.length + 1).split("/");
  let at = root;
  for (const [index, segment] of segments.entries()) {
    at += `/${segment}`;
    const info = await lstat(at).catch(() => undefined);
    if (!(index === segments.length - 1 ? info?.isFile() : info?.isDirectory())) return false;
  }
  return true;
};

type Folder = Awaited<ReturnType<typeof dirFiles>>;

/**
 * What one scan has read and worked out. Most harnesses name `~/.agents/skills`, some through a
 * link, so a scan walks each real folder once, reads each of its files once and works each text
 * out once for all of them. The next scan starts empty, so it sees what changed on disk.
 */
export interface ScanReads {
  folders: Map<string, Promise<Folder>>;
  worked: Map<(text: string) => unknown, Map<string, unknown>>;
}

export const scanReads = (): ScanReads => ({ folders: new Map(), worked: new Map() });

const folderOnce = async (source: string, { folders }: ScanReads): Promise<Folder> => {
  const real = await realpath(source);
  let folder = folders.get(real);
  if (!folder) {
    folder = dirFiles(real).then((files) => {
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
    expanded.map(async ({ source, globRoot }): Promise<[string, SourceFile][]> => {
      const info = await stat(source).catch(() => undefined);
      const key = homeKey(source, home);
      if (info?.isDirectory()) {
        const files = await folderOnce(source, reads).catch(() => undefined);
        if (!files) return [];
        return files.paths.map((path) => [
          `${key}/${path}`,
          {
            text: () => files.text(path),
            size: () => files.size(path).catch(() => undefined),
            modified: () => files.modified(path).catch(() => undefined),
            ...(globRoot === undefined
              ? {}
              : { isDirect: () => directFrom(globRoot, `${source}/${path}`) }),
          },
        ]);
      }
      if (info?.isFile()) {
        return [
          [
            key,
            {
              text: async () =>
                info.size > MAX_SOURCE_FILE_BYTES
                  ? undefined
                  : readFile(source, "utf8").catch(() => undefined),
              modified: async () => info.mtimeMs,
              size: async () => info.size,
              ...(globRoot === undefined ? {} : { isDirect: () => directFrom(globRoot, source) }),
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
