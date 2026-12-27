import { hash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  type Dirent,
  type Stats,
} from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { MAX_FILE_BYTES } from "@loadsheet/schema/helpers";
import type { Files } from "../index.ts";
import { setSyncSha256 } from "../sha256.ts";
import { limiter } from "./limit.ts";

setSyncSha256((text) => hash("sha256", text, "hex"));

export { MAX_FILE_BYTES };

/** Where the cache lives by default: `$XDG_CACHE_HOME/loadsheet`, else `~/.cache/loadsheet`. */
export const defaultCacheDir = (place: {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
}): string => join(place.env.XDG_CACHE_HOME || join(place.home, ".cache"), "loadsheet");

const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  ".nuxt",
  ".output",
  ".next",
  ".turbo",
  ".cache",
  ".gradle",
  ".svelte-kit",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".terraform",
  ".parcel-cache",
  ".vite",
  ".angular",
  ".zig-cache",
  ".pnpm-store",
  "bower_components",
]);
const MAX_SYMLINK_REVISITS = 32;
const fsLimit = limiter(64);
const joinChild = (dir: string, name: string) =>
  dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;

/** Whether anything is at an absolute path. */
export const onDisk = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

// Reads never overlap on this thread. Keep one extra byte to detect growth past the limit.
const small = Buffer.allocUnsafe(64 * 1024);
const bounded = (path: string, max: number, stats: Map<string, Stats | undefined>) => {
  const fd = openSync(path, "r");
  try {
    const info = fstatSync(fd);
    if (!stats.has(path)) stats.set(path, info);
    if (!info.isFile() || info.size > max) return undefined;
    let bytes = info.size < small.length ? small : Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset <= max) {
      if (offset === bytes.length) {
        const larger = Buffer.allocUnsafe(Math.min(max + 1, bytes.length * 2));
        bytes.copy(larger);
        bytes = larger;
      }
      const n = readSync(fd, bytes, offset, Math.min(bytes.length, max + 1) - offset, offset);
      offset += n;
      if (!n || (offset === info.size && offset < bytes.length)) {
        return bytes.toString("utf8", 0, offset);
      }
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
};

/** @internal Disk state shared only within one inventory. */
export const diskReads = (dirCache = new Map<string, Dirent[] | Promise<Dirent[]>>()) => {
  const stats = new Map<string, Stats | undefined>();
  const texts = new Map<string, string | undefined>();
  const links = new Map<string, string>();
  let shortestAlias = Infinity;
  let longestAlias = 0;
  const resolvedDirs = new Map<string, string>();
  const targets = new Map<string, string>();
  const preReadDirs = new Map<string, Dirent[]>();
  const preReadLinks = new Map<string, string>();
  let shortestPreRead = Infinity;
  const byName = new Map<Dirent[], Map<string, Dirent>>();
  let reads = 0;
  let folders = 0;

  const info = (path: string) => {
    if (!stats.has(path)) {
      try {
        stats.set(path, statSync(path, { throwIfNoEntry: false }));
      } catch {
        stats.set(path, undefined);
      }
    }
    return stats.get(path);
  };

  const resolveDir = (dir: string): string => {
    const cached = resolvedDirs.get(dir);
    if (cached !== undefined) return cached;
    let resolved = dir;
    // Only registered aliases can redirect a prefix, regardless of destination depth.
    let end = dir.length <= longestAlias ? dir.length : dir.lastIndexOf("/", longestAlias);
    while (end >= shortestAlias) {
      const target = links.get(dir.slice(0, end));
      if (target !== undefined) {
        resolved = target + dir.slice(end);
        break;
      }
      end = dir.lastIndexOf("/", end - 1);
    }
    resolvedDirs.set(dir, resolved);
    return resolved;
  };

  const entryOf = (entries: Dirent[], name: string) => {
    if (entries.length <= 16) return entries.find((entry) => entry.name === name);
    let index = byName.get(entries);
    if (!index) {
      index = new Map(entries.map((entry) => [entry.name, entry]));
      byName.set(entries, index);
    }
    return index.get(name);
  };

  // Only the filesystem can decide whether a different spelling resolves.
  const spellings = new Map<Dirent[], Set<string>>();
  const fold = (name: string) => name.normalize("NFD").toUpperCase();
  const ambiguous = (entries: Dirent[], name: string) => {
    let names = spellings.get(entries);
    if (!names) {
      names = new Set(entries.map((entry) => fold(entry.name)));
      spellings.set(entries, names);
    }
    return names.has(fold(name));
  };

  const exists = (path: string) => {
    const slash = path.lastIndexOf("/");
    if (slash <= 0) return !!info(path);
    const dir = path.slice(0, slash);
    const resolved = dir.length < shortestAlias ? dir : resolveDir(dir);
    const target = resolved === dir ? path : resolved + path.slice(slash);
    if (stats.has(target)) return !!stats.get(target);
    if (resolved.length < shortestPreRead) return !!info(target);
    const name = path.slice(slash + 1);
    if (
      !name ||
      name === "." ||
      name === ".." ||
      path.includes("/../") ||
      path.includes("//") ||
      path.includes("/./")
    )
      return !!info(target);
    const entries = preReadDirs.get(resolved);
    if (entries) {
      const entry = entryOf(entries, name);
      if (!entry) return ambiguous(entries, name) && !!info(target);
      return !entry.isSymbolicLink() || !!info(target);
    }
    // A listing can rule out a whole subtree, but an unvisited directory needs a stat.
    let end = resolved.length;
    while (end > shortestPreRead) {
      const start = resolved.lastIndexOf("/", end - 1);
      if (start < shortestPreRead) break;
      const parent = preReadDirs.get(resolved.slice(0, start));
      if (parent) {
        const part = resolved.slice(start + 1, end);
        const child = entryOf(parent, part);
        if (!child) return ambiguous(parent, part) && !!info(target);
        if (!child.isDirectory() && !child.isSymbolicLink()) return false;
        break;
      }
      end = start;
    }
    return !!info(target);
  };

  const targetOf = (path: string) => {
    try {
      const raw = readlinkSync(path);
      preReadLinks.set(path, raw);
      // Resolve .. on disk when it follows a component that could itself be a link.
      const target = isAbsolute(raw)
        ? raw
        : raw.replace(/^(?:\.\.\/)+/u, "").includes("..")
          ? path
          : resolve(dirname(path), raw);
      if (dirCache.has(target)) return target;
      let real = targets.get(target);
      if (!real) {
        real = realpathSync.native(path);
        targets.set(target, real);
      }
      return real;
    } catch {
      return undefined;
    }
  };

  const remember = (dir: string, entries: Dirent[]) => {
    dirCache.set(dir, entries);
    preReadDirs.set(dir, entries);
    shortestPreRead = Math.min(shortestPreRead, dir.length);
    return entries;
  };

  const walkFolder = async (real: string, stopAtSkillMd?: boolean | "plugin") => {
    const aliases = new Map<string, string>();
    let cycle = false;
    const files = new Map<string, { real: string; direct: boolean }>();
    const ancestors = new Set<string>();
    const linkVisits = new Map<string, number>();

    const walkEntries = (
      dir: string,
      prefix: string,
      direct: boolean,
      entries: Dirent[],
    ): void | Promise<void> => {
      if (
        prefix &&
        entries.some((e) => (e.name === "CACHEDIR.TAG" || e.name === "pyvenv.cfg") && e.isFile()) &&
        !entries.some((e) => e.name === "SKILL.md")
      )
        return;
      ancestors.add(dir);
      if (!prefix) {
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const path = joinChild(dir, entry.name);
          targets.set(path, path);
        }
      }
      const skill =
        stopAtSkillMd === true &&
        prefix &&
        entries.some((e) => e.name === "SKILL.md" && e.isFile());

      const step = (index: number): void | Promise<void> => {
        for (let i = index; i < entries.length; i++) {
          const entry = entries[i]!;
          const { name } = entry;
          if (!entry.isFile() && SKIPPED_DIRS.has(name)) continue;
          if (stopAtSkillMd === false && prefix && !entry.isFile() && name.startsWith("."))
            continue;
          if (skill && name !== "SKILL.md" && name !== "agents") continue;
          // A recursive skills reader still needs nested definitions and policies. Asset references
          // use exists() directly, so avoid indexing the bodies of all the other files under a skill.
          if ((stopAtSkillMd === false || stopAtSkillMd === "plugin") && prefix && entry.isFile()) {
            const definition =
              name === "SKILL.md" || name === "openai.yaml" || name.startsWith(".");
            // A plugin can install commands and agents. Keep one file even in an asset-only
            // version so the inventory never falls through to a different version.
            const pluginFile =
              stopAtSkillMd === "plugin" &&
              (files.size === 0 ||
                name === "plugin.json" ||
                ((prefix === "commands/" || prefix === "agents/") && name.endsWith(".md")));
            if (!definition && !pluginFile) continue;
          }
          const path = prefix + name;
          const child = joinChild(dir, name);
          const link = entry.isSymbolicLink();
          const target = link ? targetOf(child) : child;
          if (!target) continue;
          const kind = link ? info(target) : entry;
          if (kind?.isDirectory()) {
            if (link) {
              // Keep ordinary aliases, but bound the number of paths through a chain of diamonds.
              const visits = linkVisits.get(target) ?? 0;
              if (visits >= MAX_SYMLINK_REVISITS) continue;
              linkVisits.set(target, visits + 1);
              aliases.set(path, target);
            }
            if (skill) {
              const policy = join(target, "openai.yaml");
              if (!ancestors.has(target) && info(policy)?.isFile()) {
                files.set(`${path}/openai.yaml`, { real: policy, direct: direct && !link });
              }
            } else {
              const sub = walk(target, `${path}/`, direct && !link);
              if (sub !== undefined) return sub.then(() => step(i + 1));
            }
          } else if (kind?.isFile()) {
            files.set(path, { real: target, direct: direct && !link });
          }
        }
        ancestors.delete(dir);
      };
      return step(0);
    };

    const walk = (dir: string, prefix: string, direct: boolean): void | Promise<void> => {
      if (ancestors.has(dir)) {
        cycle = true;
        return;
      }
      const cached = dirCache.get(dir);
      if (cached !== undefined) {
        if (Array.isArray(cached)) return walkEntries(dir, prefix, direct, cached);
        return cached.then((entries) => walkEntries(dir, prefix, direct, entries));
      }
      if (prefix && ++folders % 128 !== 0) {
        const entries = remember(dir, readdirSync(dir, { withFileTypes: true }));
        return walkEntries(dir, prefix, direct, entries);
      }
      const pending = fsLimit(() => readdir(dir, { withFileTypes: true })).then((entries) =>
        remember(dir, entries),
      );
      dirCache.set(dir, pending);
      return pending.then((entries) => walkEntries(dir, prefix, direct, entries));
    };

    await walk(real, "", true);
    return { files, aliases, cycle };
  };

  const addAlias = (path: string, target: string) => {
    if (links.get(path) === target) return false;
    links.set(path, target);
    shortestAlias = Math.min(shortestAlias, path.length);
    longestAlias = Math.max(longestAlias, path.length);
    return true;
  };

  // A cut at a cycle depends on the ancestors. Share complete roots, and only listings below them.
  const roots = new Map<string, ReturnType<typeof walkFolder>>();
  const folder = async (source: string, real: string, stopAtSkillMd?: boolean | "plugin") => {
    const key = `${stopAtSkillMd}:${real}`;
    let pending = roots.get(key);
    if (!pending) {
      pending = walkFolder(real, stopAtSkillMd);
      roots.set(key, pending);
    }
    const { files, aliases, cycle } = await pending;
    if (cycle) roots.delete(key);
    let changed = source !== real && addAlias(source, real);
    for (const [path, target] of aliases) {
      if (addAlias(joinChild(source, path), target)) changed = true;
    }
    if (changed) resolvedDirs.clear();
    return files;
  };

  const text = async (path: string, max: number) => {
    const key = max === MAX_FILE_BYTES ? path : `${max}:${path}`;
    if (!texts.has(key)) {
      try {
        texts.set(key, bounded(path, max, stats));
      } catch {
        texts.set(key, undefined);
      }
      // Let concurrent transcript planning make progress during large inventories.
      if (++reads % 128 === 0) await setImmediate();
    }
    return texts.get(key);
  };

  return { folder, info, exists, text, stats, preReadDirs, preReadLinks };
};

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
    dirCache?: Map<string, Dirent[] | Promise<Dirent[]>>;
  } = {},
): Promise<Files & Required<Pick<Files, "size" | "modified" | "isDirect">>> => {
  const root = resolve(dir);
  if (knownReal === undefined && !(await fsLimit(() => stat(root))).isDirectory())
    throw new Error(`${dir} is not a directory`);
  const reads = diskReads(dirCache);
  const files = await reads.folder(root, knownReal ?? (await fsLimit(() => realpath(root))));
  const metadata = (path: string) => {
    const file = files.get(path);
    return file && reads.info(file.real);
  };
  return {
    name: basename(root),
    paths: [...files.keys()].sort(),
    text: async (path) => {
      const file = files.get(path);
      return file && bounded(file.real, maxBytes, reads.stats);
    },
    modified: async (path) => metadata(path)?.mtimeMs,
    exists: (path) => onDisk(join(root, path)),
    size: async (path) => {
      const info = metadata(path);
      return info?.isFile() ? info.size : undefined;
    },
    isDirect: async (path) => files.get(path)?.direct,
  };
};
