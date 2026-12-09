import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { MAX_FILE_BYTES } from "@loadsheet/schema";
import type { Files } from "../index.ts";

export { MAX_FILE_BYTES };

const SKIPPED_DIRS = new Set([".git", "node_modules"]);

/** Whether anything is at an absolute path. */
export const onDisk = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/**
 * A directory as Files, named after the directory. Paths are listed up front; text is read on demand.
 * Symlinks are followed; a link back into a folder being walked is skipped. Throws when the directory cannot be read.
 */
export const dirFiles = async (
  dir: string,
  { maxBytes = MAX_FILE_BYTES }: { maxBytes?: number } = {},
): Promise<Files & Required<Pick<Files, "size" | "modified">>> => {
  const root = resolve(dir);
  const paths: string[] = [];

  const walk = async (absolute: string, relative: string, ancestors: string[]): Promise<void> => {
    const real = await realpath(absolute);
    if (ancestors.includes(real)) return;
    // Entries are looked at and folders walked at once; the paths are sorted after.
    const entries = await readdir(absolute, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        if (SKIPPED_DIRS.has(entry.name)) return;
        const child = join(absolute, entry.name);
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (entry.isSymbolicLink()) {
          const target = await stat(child).catch(() => undefined);
          isDir = target?.isDirectory() ?? false;
          isFile = target?.isFile() ?? false;
        }
        if (isDir) await walk(child, path, [...ancestors, real]);
        else if (isFile) paths.push(path);
      }),
    );
  };

  if (!(await stat(root)).isDirectory()) throw new Error(`${dir} is not a directory`);
  await walk(root, "", []);
  paths.sort();
  const known = new Set(paths);

  return {
    name: basename(root),
    paths,
    text: async (path) => {
      if (!known.has(path)) return undefined;
      const absolute = join(root, path);
      if ((await stat(absolute)).size > maxBytes) return undefined;
      return readFile(absolute, "utf8");
    },
    modified: async (path) =>
      known.has(path) ? (await stat(join(root, path))).mtimeMs : undefined,
    exists: (path) => onDisk(join(root, path)),
    size: async (path) => {
      const info = known.has(path) ? await stat(join(root, path)) : undefined;
      return info?.isFile() ? info.size : undefined;
    },
  };
};
