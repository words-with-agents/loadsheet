// What removing an Item would take or break among the other Items of its machine, worked out on
// the disk. A directory entry is known by `lstat`'s device and inode, never by a path string, so
// two spellings of one place, a home behind a link, a doubled slash or letter case cannot matter.
//
// For an Item's path the walk goes from the filesystem root one component at a time, reading each
// link and walking its target the same way. `roots` are the entry at the path (the link itself
// when the last component is one) and the place it finally is; `way` is every entry visited on
// the way there; `needs` is the way plus, for a folder, every entry of its real tree, and for each
// link inside, the way to where it leads and, for a folder, that tree too. P reaches X when P's
// roots meet X's needs (X is, lies inside or leads through P), or X's roots meet P's way (P lies
// inside X, so removing it takes part of X). An Item whose needs cannot be worked out (a
// permission error, a link loop, a tree over MAX_REACH_ENTRIES, a name or link target that is not
// UTF-8, a path that is neither under the home nor absolute) gets no `reaches`, and every other
// Item lists it.
//
// What it does not see:
// - links into the folder from folders loadsheet does not read, such as a project or another
//   program;
// - harnesses loadsheet has no adapter for;
// - references by content: a hook, an MCP command or an import that points into the folder;
// - other data in the folder, such as an unpushed `.git`;
// - real `.git` and `node_modules` folders, which it skips; a link under either name is followed
//   as any other link;
// - homes shared or synced between machines;
// - hard links;
// - anything that changes between the scan and the fix;
// - what `npx skills remove` or `fleetrc remove` delete beyond the path named.
import { accessSync, constants, lstatSync, readdirSync, readlinkSync, type Dirent } from "node:fs";
import type { Item } from "@loadsheet/schema";
import { isMissing } from "./missing.ts";

/**
 * Entries walked per Item before its needs count as unknown.
 * @internal
 */
export const MAX_REACH_ENTRIES = 4000;

/** Links followed on one path before it counts as a loop, as Linux's `ELOOP`. */
const MAX_LINKS = 40;

/** Folders a tree walk skips, as kit's reader does. */
const SKIPPED = new Set([".git", "node_modules"]);

type Kind = "dir" | "link" | "other";
interface Entry {
  readonly id: string;
  readonly kind: Kind;
  readonly linkedFile: boolean;
  readonly ownerExec: boolean;
}

/** Thrown when an Item's needs cannot be worked out. */
class Unknown extends Error {}
const UNKNOWN = new Unknown();

const euid =
  process.platform !== "win32" && typeof process.geteuid === "function"
    ? BigInt(process.geteuid())
    : undefined;

const childOf = (dir: string, name: string) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 1));
const componentsOf = (path: string) => path.split("/").filter((part) => part && part !== ".");

/**
 * Whether Node put U+FFFD for bytes that are not UTF-8 when it read this name or link target: the
 * string then names another entry, or none. A name that holds the character itself counts too.
 */
const undecoded = (text: string) => text.includes("\uFFFD");

/** `lstat`, `readlink` and `readdir`, each asked once per path. */
const memoDisk = (
  preReadDirs?: ReadonlyMap<string, Dirent[]>,
  preReadLinks?: ReadonlyMap<string, string>,
) => {
  const memo = <T>(read: (path: string) => T) => {
    const known = new Map<string, T | Unknown>();
    return (path: string): T => {
      let result = known.get(path);
      if (result === undefined && !known.has(path)) {
        try {
          result = read(path);
        } catch (error) {
          if (error instanceof Unknown) {
            known.set(path, UNKNOWN);
            throw UNKNOWN;
          }
          throw error;
        }
        known.set(path, result);
      }
      if (result === UNKNOWN) throw UNKNOWN;
      return result as T;
    };
  };
  const wayDirs = new Set<string>();
  const dirWayCache = new Map<string, Prefix>();
  const lstat = memo((path): Entry | undefined => {
    try {
      const info = lstatSync(path, { bigint: true });
      const kind = info.isDirectory() ? "dir" : info.isSymbolicLink() ? "link" : "other";
      const ownerExec = euid !== undefined && info.uid === euid && (info.mode & 0o100n) !== 0n;
      return {
        id: `${info.dev}:${info.ino}`,
        kind,
        linkedFile: info.isFile() && info.nlink > 1n,
        ownerExec,
      };
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw UNKNOWN;
    }
  });
  const readlink = memo((path) => {
    let target;
    try {
      target = preReadLinks?.get(path) ?? readlinkSync(path);
    } catch {
      throw UNKNOWN;
    }
    if (undecoded(target)) throw UNKNOWN;
    return target;
  });
  const readdirCache = new Map<string, Dirent[] | Unknown>();
  const readdir = (path: string, ownerExec: boolean): Dirent[] => {
    let names = readdirCache.get(path);
    if (names === undefined) {
      try {
        names = preReadDirs?.get(path) ?? readdirSync(path, { withFileTypes: true });
        // Listing a folder can succeed even when looking up any child would fail.
        if (names.length && !ownerExec) accessSync(path, constants.X_OK);
      } catch {
        readdirCache.set(path, UNKNOWN);
        throw UNKNOWN;
      }
      if (names.some(({ name }) => undecoded(name))) {
        readdirCache.set(path, UNKNOWN);
        throw UNKNOWN;
      }
      readdirCache.set(path, names);
    }
    if (names instanceof Unknown) throw UNKNOWN;
    return names;
  };
  return { lstat, readlink, readdir, wayDirs, dirWayCache, hasHardLinks: false };
};
type Disk = ReturnType<typeof memoDisk>;

interface Prefix {
  dir: string;
  entry: Entry;
  ids: string[];
  hits?: string[];
}

/** Only plain absolute parents can be skipped without changing link counts or `..` resolution. */
const parentChain = (disk: Disk, parent: string): Prefix | undefined => {
  const cached = disk.dirWayCache.get(parent);
  if (cached) return cached;
  let dir = "/";
  let entry = disk.lstat(dir);
  if (!entry) return undefined;
  const ids = [entry.id];
  for (const name of componentsOf(parent)) {
    if (name === "..") return undefined;
    dir = childOf(dir, name);
    entry = disk.lstat(dir);
    if (entry?.kind !== "dir") return undefined;
    ids.push(entry.id);
  }
  for (const id of ids) disk.wayDirs.add(id);
  const chain = { dir, entry, ids };
  disk.dirWayCache.set(parent, chain);
  return chain;
};

/** Where a path leads: the entry at its last component, unfollowed, and the place it ends at. */
interface Walked {
  at?: Entry;
  place?: { path: string; entry: Entry };
}

/**
 * Follows `path` from the real folder `from` (or from the root when it is absolute), adding the
 * id of every entry visited to `way`. A missing entry stops the walk with what it visited.
 */
const follow = (
  disk: Disk,
  from: string,
  path: string,
  way: Set<string>,
  prefixes?: Prefix[],
): Walked => {
  let cur = path.startsWith("/") ? "/" : from;
  let entry = disk.lstat(cur);
  if (!entry) return {};
  way.add(entry.id);
  // Stack with the next component at the end so popping is O(1); only index 0 is the original last.
  const pending: string[] = [];
  const push = (target: string) => {
    if (target.startsWith("/")) {
      cur = "/";
      entry = disk.lstat("/")!;
      if (prefixes) {
        const parent = parentOf(target);
        const leaf = target.slice(target.lastIndexOf("/") + 1);
        const chain = leaf && leaf !== "." && leaf !== ".." && parentChain(disk, parent);
        if (chain) {
          cur = chain.dir;
          entry = chain.entry;
          prefixes.push(chain);
          pending.push(leaf);
          return;
        }
      }
    }
    const parts = componentsOf(target);
    for (let i = parts.length - 1; i >= 0; i -= 1) pending.push(parts[i]!);
  };
  push(path);
  let lastPending = pending.length > 0;
  const walked: Walked = {};
  let links = 0;
  while (pending.length > 0) {
    const name = pending.pop()!;
    const last = lastPending && pending.length === 0;
    if (last) lastPending = false;
    if (entry.kind !== "dir") return walked;
    if (name === "..") {
      cur = parentOf(cur);
      const parent = disk.lstat(cur);
      if (!parent) return walked;
      entry = parent;
      way.add(entry.id);
      if (last) walked.at = entry;
      continue;
    }
    const next = childOf(cur, name);
    const found = disk.lstat(next);
    if (!found) return walked;
    // Only parents traversed by an Item path can contain a file root.
    if (prefixes) disk.wayDirs.add(entry.id);
    way.add(found.id);
    if (last) walked.at = found;
    if (found.kind === "link") {
      links += 1;
      if (links > MAX_LINKS) throw new Unknown();
      push(disk.readlink(next));
      continue;
    }
    cur = next;
    entry = found;
  }
  walked.place = { path: cur, entry };
  return walked;
};

/**
 * Adds every entry of the real folder at `dir` to `needs`, and for each link in it, where it leads.
 * Folders wait in a list, not in a call each: a chain of links can be thousands of folders deep.
 */
const walkTree = (
  disk: Disk,
  dir: string,
  entry: Entry,
  needs: Set<string>,
  walked: Set<string>,
  budget: { left: number },
) => {
  const folders = [{ dir, entry }];
  for (let folder = folders.pop(); folder; folder = folders.pop()) {
    if (walked.has(folder.entry.id)) continue;
    walked.add(folder.entry.id);
    const needFiles = disk.hasHardLinks || disk.wayDirs.has(folder.entry.id);
    for (const child of disk.readdir(folder.dir, folder.entry.ownerExec)) {
      const { name } = child;
      if (child.isDirectory() && SKIPPED.has(name)) continue;
      // Only a directory on an Item's way can contain its file, barring hard links.
      if (!needFiles && child.isFile()) {
        if (--budget.left < 0) throw new Unknown();
        continue;
      }
      const path = childOf(folder.dir, name);
      const found = disk.lstat(path);
      if (!found) continue;
      if (found.kind === "dir" && SKIPPED.has(name)) continue;
      budget.left -= 1;
      if (budget.left < 0) throw new Unknown();
      needs.add(found.id);
      if (found.kind === "dir") {
        folders.push({ dir: path, entry: found });
      } else if (found.kind === "link") {
        const { place } = follow(disk, folder.dir, name, needs);
        if (place?.entry.kind === "dir") folders.push({ dir: place.path, entry: place.entry });
      }
    }
  }
};

interface Reach {
  roots: string[];
  way: Set<string>;
  prefixes: Prefix[];
  tree?: { path: string; entry: Entry };
}

/** An Item's path on the disk: `~/...` under `home`, an absolute path as it is, else undefined. */
const onDisk = (path: string, home: string) => {
  if (path === "~") return home;
  if (path.startsWith("~/")) return `${home}/${path.slice(2)}`;
  return path.startsWith("/") ? path : undefined;
};

const treeNeedsOf = (
  disk: Disk,
  path: string,
  entry: Entry,
  trees: Map<string, Set<string> | undefined>,
): Set<string> | undefined => {
  if (trees.has(path)) return trees.get(path);
  const treeNeeds = new Set<string>();
  try {
    walkTree(disk, path, entry, treeNeeds, new Set(), { left: MAX_REACH_ENTRIES });
  } catch (error) {
    if (error instanceof Unknown) {
      trees.set(path, undefined);
      return undefined;
    }
    throw error;
  }
  trees.set(path, treeNeeds);
  return treeNeeds;
};

const reachOfPath = (disk: Disk, path: string): Reach | undefined => {
  try {
    const way = new Set<string>();
    const prefixes: Prefix[] = [];
    const { at, place } = follow(disk, "/", path, way, prefixes);
    if (place?.entry.linkedFile) disk.hasHardLinks = true;
    const roots =
      at && place && at.id !== place.entry.id
        ? [at.id, place.entry.id]
        : at
          ? [at.id]
          : place
            ? [place.entry.id]
            : [];
    return { roots, way, prefixes, tree: place?.entry.kind === "dir" ? place : undefined };
  } catch (error) {
    if (error instanceof Unknown) return undefined;
    throw error;
  }
};

/**
 * For each path, the other paths among `paths` that removing it reaches, sorted; undefined when
 * that is not known, as for a path that is neither `~/...` (under `home`) nor absolute.
 */
export const reachesOf = (
  paths: Iterable<string>,
  home: string,
  preReadDirs?: ReadonlyMap<string, Dirent[]>,
  preReadLinks?: ReadonlyMap<string, string>,
): Map<string, string[] | undefined> => {
  const disk = memoDisk(preReadDirs, preReadLinks);
  const trees = new Map<string, Set<string> | undefined>();
  const reaches = new Map<string, Reach | undefined>();
  for (const path of paths) {
    if (reaches.has(path)) continue;
    const real = onDisk(path, home);
    reaches.set(path, real === undefined ? undefined : reachOfPath(disk, real));
  }
  const unknown: string[] = [];
  const rootedAt = new Map<string, string[]>();
  for (const [path, reach] of reaches) {
    // All Item paths have been followed, so tree walks know which file inodes can matter.
    const tree = reach?.tree;
    if (!reach || (tree && !treeNeedsOf(disk, tree.path, tree.entry, trees))) {
      reaches.set(path, undefined);
      unknown.push(path);
      continue;
    }
    for (const id of reach.roots) {
      const list = rootedAt.get(id);
      if (list) list.push(path);
      else rootedAt.set(id, [path]);
    }
  }
  const neededBy = new Map<string, string[]>();
  for (const id of rootedAt.keys()) neededBy.set(id, []);
  const pathsByTree = new Map<string, string[]>();
  for (const [path, reach] of reaches) {
    if (!reach) continue;
    for (const prefix of reach.prefixes) {
      prefix.hits ??= prefix.ids.filter((id) => rootedAt.has(id));
      for (const id of prefix.hits) reach.way.add(id);
    }
    for (const id of reach.way) neededBy.get(id)?.push(path);
    if (reach.tree) {
      // Bind mounts can share an inode but resolve relative links against different parents.
      const list = pathsByTree.get(reach.tree.path);
      if (list) list.push(path);
      else pathsByTree.set(reach.tree.path, [path]);
    }
  }
  for (const [treePath, treePaths] of pathsByTree) {
    const treeNeeds = trees.get(treePath);
    if (!treeNeeds) continue;
    if (treeNeeds.size <= neededBy.size) {
      for (const id of treeNeeds) {
        const list = neededBy.get(id);
        if (list) for (const path of treePaths) list.push(path);
      }
    } else {
      for (const [id, list] of neededBy) {
        if (treeNeeds.has(id)) for (const path of treePaths) list.push(path);
      }
    }
  }
  unknown.sort();
  const result = new Map<string, string[] | undefined>();
  for (const [path, mine] of reaches) {
    if (!mine) {
      result.set(path, undefined);
      continue;
    }
    const reached = new Set<string>();
    for (const id of mine.roots) {
      const list = neededBy.get(id);
      if (list) for (const other of list) reached.add(other);
    }
    for (const id of mine.way) {
      const list = rootedAt.get(id);
      if (list) for (const other of list) reached.add(other);
    }
    reached.delete(path);
    const sorted = [...reached].sort();
    if (!unknown.length) {
      result.set(path, sorted);
      continue;
    }
    // Unknown paths are disjoint from the known roots and needs.
    const merged: string[] = [];
    let index = 0;
    for (const other of sorted) {
      while (index < unknown.length && unknown[index]! < other) merged.push(unknown[index++]!);
      merged.push(other);
    }
    while (index < unknown.length) merged.push(unknown[index++]!);
    result.set(path, merged);
  }
  return result;
};

/** An Item with what removing it reaches, from `reachesOf`, or without `reaches` when that is not known. */
export const withReach = (item: Item, reaches: Map<string, string[] | undefined>): Item => {
  const found = reaches.get(item.path);
  if (found !== undefined) return { ...item, reaches: found };
  if (item.reaches === undefined) return item;
  const { reaches: _old, ...rest } = item;
  return rest;
};
