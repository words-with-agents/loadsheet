import { createReadStream, type Dirent, type Stats } from "node:fs";
import { readdir, readlink, realpath, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { buffer } from "node:stream/consumers";
import { MAX_FILE_BYTES } from "@loadsheet/schema";
import type { Files } from "../index.ts";
import { limiter } from "./limit.ts";

export { MAX_FILE_BYTES };

const SKIPPED_DIRS = new Set([".git", "node_modules"]);
const FS_CONCURRENCY = 64;
const fsLimit = limiter(FS_CONCURRENCY);

const joinChild = (dir: string, name: string) =>
  dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;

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
  {
    maxBytes = MAX_FILE_BYTES,
    real: knownReal,
    dirCache,
  }: {
    maxBytes?: number;
    real?: string;
    dirCache?: Map<string, Promise<Dirent[]>>;
  } = {},
): Promise<Files & Required<Pick<Files, "size" | "modified" | "isDirect">>> => {
  const root = resolve(dir);
  let rootReal = knownReal;
  if (rootReal === undefined) {
    if (!(await fsLimit(() => stat(root))).isDirectory())
      throw new Error(`${dir} is not a directory`);
    rootReal = await fsLimit(() => realpath(root));
  }

  const paths: string[] = [];
  const indirect = new Set<string>();
  const stats = new Map<string, Promise<Stats>>();

  const walk = async (
    absolute: string,
    relative: string,
    real: string,
    ancestors: ReadonlySet<string>,
    direct: boolean,
  ): Promise<void> => {
    if (ancestors.has(real)) return;
    // Only share directory listings. A subtree's cycles and direct paths depend on its ancestors.
    let listing = dirCache?.get(real);
    if (!listing) {
      listing = fsLimit(() => readdir(absolute, { withFileTypes: true }));
      dirCache?.set(real, listing);
    }
    const entries = await listing;
    let childAncestors: Set<string> | undefined;
    const nextAncestors = () => {
      if (!childAncestors) {
        childAncestors = new Set(ancestors);
        childAncestors.add(real);
      }
      return childAncestors;
    };
    let pending: Promise<void>[] | undefined;
    const prefix = relative ? `${relative}/` : "";
    for (const entry of entries) {
      const { name } = entry;
      if (SKIPPED_DIRS.has(name)) continue;
      const path = `${prefix}${name}`;
      if (entry.isFile()) {
        paths.push(path);
        if (!direct) indirect.add(path);
        continue;
      }
      if (entry.isDirectory()) {
        const task = walk(
          joinChild(absolute, name),
          path,
          joinChild(real, name),
          nextAncestors(),
          direct,
        );
        if (pending) pending.push(task);
        else pending = [task];
        continue;
      }
      if (entry.isSymbolicLink()) {
        const child = joinChild(absolute, name);
        const task = (async () => {
          if (dirCache) {
            const raw = await fsLimit(() => readlink(child)).catch(() => undefined);
            // After a symlink component, ".." can lead somewhere other than resolve() predicts.
            if (raw && !raw.replace(/^(?:\.\.\/)+/u, "").includes("..")) {
              const resolved = resolve(real, raw);
              if (dirCache.has(resolved)) {
                await walk(child, path, resolved, nextAncestors(), false);
                return;
              }
            }
          }
          const target = await fsLimit(() => stat(child)).catch(() => undefined);
          if (target?.isDirectory()) {
            const targetReal = await fsLimit(() => realpath(child));
            await walk(child, path, targetReal, nextAncestors(), false);
          } else if (target?.isFile()) {
            paths.push(path);
            indirect.add(path);
            stats.set(path, Promise.resolve(target));
          }
        })();
        if (pending) pending.push(task);
        else pending = [task];
      }
    }
    if (pending) await Promise.all(pending);
  };

  await walk(root, "", rootReal, new Set(), true);
  paths.sort();
  const known = new Set(paths);

  const statOf = (path: string) => {
    let pending = stats.get(path);
    if (!pending) {
      pending = fsLimit(() => stat(join(root, path)));
      stats.set(path, pending);
    }
    return pending;
  };

  return {
    name: basename(root),
    paths,
    text: async (path) => {
      if (!known.has(path)) return undefined;
      if ((await statOf(path)).size > maxBytes) return undefined;
      return fsLimit(async () => {
        // The file may have grown since stat. The inclusive end allows one overflow byte.
        const bytes = await buffer(createReadStream(join(root, path), { end: maxBytes }));
        return bytes.length > maxBytes ? undefined : bytes.toString("utf8");
      });
    },
    modified: async (path) => (known.has(path) ? (await statOf(path)).mtimeMs : undefined),
    exists: (path) => onDisk(join(root, path)),
    size: async (path) => {
      if (!known.has(path)) return undefined;
      const info = await statOf(path);
      return info.isFile() ? info.size : undefined;
    },
    isDirect: async (path) => (known.has(path) ? !indirect.has(path) : undefined),
  };
};
