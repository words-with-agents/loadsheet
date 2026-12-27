// The project a session belongs to, from the cwd its transcript names. A key is a Files-style key:
// `~/…` under the home, an absolute path elsewhere, or already `owner/repo`. In order:
// 1. the git remote of the folder or its nearest ancestor below the home (`origin`, else the first
//    remote), as lowercase `owner/repo`: the last two segments of the remote's path, on any host.
//    A `recordedProject` key (`owner/repo@<folder>`, as Codex records a session's remote) takes its
//    folder's current remote, else the repository recorded, so a remote that moved names one project;
// 2. the longest hint whose prefix holds the key, for folders that no longer exist;
// 3. for a host's worktree that no longer exists, the remote of a live worktree of the same repository:
//    one beside it in its repository's folder, or one whose name starts with the repository's name,
//    as a host names a worktree `<repo>-<branch>`;
// 4. the key itself, with a worktree folder folded to the repository it was made from and a
//    scratch or temporary folder folded to its parent, whose child names are often task titles. A
//    host worktree whose folder is gone folds to the host's worktrees folder, since its name is a branch's.
// The home's own `.git` (a dotfiles repository) is never read, and a remote that is a path on the
// disk counts as none, so no result names an absolute path under the home.
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { adapters } from "whohosts/adapters";
import type { ProjectHint } from "../index.ts";
import { repoOfRemote, splitRecordedProject } from "../project.ts";

export { repoOfRemote };
// The view of a project by its owner lives in the schema, where core and the web can reach it.
export { orgOf } from "@loadsheet/schema/helpers";

/** The disk reads the resolver makes, so tests can count or fake them. */
export interface ProjectFs {
  kind(path: string): "file" | "dir" | undefined;
  read(path: string): string | undefined;
  /** The entry names of a folder, or none when it can't be read. */
  list?(path: string): readonly string[];
}

/** Folders walked up from a cwd before giving up on finding its `.git`. */
const MAX_LEVELS = 12;

/** Git metadata files larger than this are ignored. A config with a section per branch reaches hundreds of KiB. */
const MAX_GIT_FILE_BYTES = 4 * 1024 * 1024;

/** Sibling worktrees tried when a deleted one names no repository. */
const MAX_SIBLINGS = 32;

/** Child `.git` misses under one parent before listing that parent on Linux to skip further misses. */
const LIST_THRESHOLD = 4;

const IS_POSIX = process.platform !== "win32";
const IS_LINUX = process.platform === "linux";

const READ_BUF_SIZE = 64 * 1024;
const readBuffer = Buffer.allocUnsafe(READ_BUF_SIZE);

const fastDirname = (path: string): string => {
  if (!IS_POSIX) return dirname(path);
  let end = path.length;
  while (end > 1 && path.charCodeAt(end - 1) === 47) end -= 1;
  const slash = path.lastIndexOf("/", end - 1);
  if (slash < 0) return ".";
  return slash === 0 ? "/" : path.slice(0, slash);
};

const fastBasename = (path: string): string => {
  if (!IS_POSIX) return basename(path);
  let end = path.length;
  while (end > 1 && path.charCodeAt(end - 1) === 47) end -= 1;
  const slash = path.lastIndexOf("/", end - 1);
  return slash === -1 ? path.slice(0, end) : path.slice(slash + 1, end);
};

const joinChild = (dir: string, name: string): string =>
  IS_POSIX ? (dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`) : join(dir, name);

const nodeFs: ProjectFs = {
  kind: (path) => {
    try {
      const stats = statSync(path, { throwIfNoEntry: false });
      if (stats?.isDirectory()) return "dir";
      if (stats?.isFile()) return "file";
    } catch {
      // A path that cannot be stat'ed, such as one under a folder without read access, is no kind.
    }
    return undefined;
  },
  read: (path) => {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return undefined;
    }
    try {
      const info = fstatSync(fd);
      const { size } = info;
      if (!info.isFile() || size > MAX_GIT_FILE_BYTES) return undefined;
      if (size === 0) return "";
      const data = size <= READ_BUF_SIZE ? readBuffer : Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const count = readSync(fd, data, offset, size - offset, null);
        if (!count) break;
        offset += count;
      }
      return data.toString("utf8", 0, offset);
    } catch {
      return undefined;
    } finally {
      closeSync(fd);
    }
  },
  list: (path) => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
};

const isPathKey = (key: string) => key === "~" || key.startsWith("~/") || isAbsolute(key);

const REMOTE_HEADER = /^\s*remote\s+"(.*)"\s*$/i;
const URL_LINE = /^\s*url\s*=\s*(.*?)\s*$/i;

/**
 * `owner/repo` of `origin`, else the first other remote in `config` that names one, scanned line
 * by line without splitting the whole file and returning as soon as `origin` resolves.
 */
const repoFromConfig = (config: string): string | undefined => {
  let remote: string | undefined;
  let fallbackRepo: string | undefined;
  let seenOrigin = false;
  let seenRemotes: Set<string> | undefined;
  const len = config.length;
  let pos = 0;
  while (pos < len) {
    const nl = config.indexOf("\n", pos);
    const rawEnd = nl === -1 ? len : nl;
    const end = rawEnd > pos && config.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    let start = pos;
    while (start < end) {
      const code = config.charCodeAt(start);
      if (code !== 32 && code !== 9) break;
      start += 1;
    }
    if (start < end) {
      const first = config.charCodeAt(start);
      if (first === 91) {
        const close = config.indexOf("]", start + 1);
        if (close !== -1 && close < end) {
          const header = config.slice(start + 1, close);
          remote = header.includes('"') ? REMOTE_HEADER.exec(header)?.[1] : undefined;
        }
      } else if (remote !== undefined && (first === 117 || first === 85)) {
        const isOrigin = remote === "origin";
        if (
          (isOrigin && !seenOrigin) ||
          (!isOrigin && fallbackRepo === undefined && !seenRemotes?.has(remote))
        ) {
          const rawUrl = URL_LINE.exec(config.slice(start, end))?.[1];
          if (rawUrl) {
            const unquoted =
              rawUrl.length >= 2 &&
              rawUrl.charCodeAt(0) === 34 &&
              rawUrl.charCodeAt(rawUrl.length - 1) === 34
                ? rawUrl.slice(1, -1)
                : rawUrl;
            const repo = repoOfRemote(unquoted);
            if (isOrigin) {
              seenOrigin = true;
              if (repo !== undefined) return repo;
            } else {
              (seenRemotes ??= new Set()).add(remote);
              if (repo !== undefined) fallbackRepo = repo;
            }
          }
        }
      }
    }
    pos = nl === -1 ? len : nl + 1;
  }
  return fallbackRepo;
};

/** The config file that holds the remotes of the repository whose `.git` is at `dotGit`. */
const configOf = (dotGit: string, fs: ProjectFs): string | undefined => {
  const kind = fs.kind(dotGit);
  if (kind === "dir") return joinChild(dotGit, "config");
  if (kind !== "file") return undefined;
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.read(dotGit) ?? "")?.[1];
  if (!gitdir) return undefined;
  const dir = resolve(fastDirname(dotGit), gitdir);
  const common = fs.read(joinChild(dir, "commondir"))?.trim();
  return joinChild(common ? resolve(dir, common) : dir, "config");
};

/**
 * `owner/repo` of the repository holding `dir`, looking no higher than below `home`, from the
 * repository's config file by `repoOfConfig`.
 */
const repoOfDir = (
  dir: string,
  home: string,
  configOfDir: (dir: string) => string | undefined,
  repoOfConfig: (config: string) => string | undefined,
): string | undefined => {
  let current = dir;
  for (let level = 0; level < MAX_LEVELS; level += 1) {
    const parent = fastDirname(current);
    if (current === home || current === parent) return undefined;
    const config = configOfDir(current);
    // The nearest repository decides: a folder inside one without a usable remote has none.
    if (config) return repoOfConfig(config);
    current = parent;
  }
  return undefined;
};

/** Longest first, including the full worktree name. */
function* prefixes(name: string) {
  yield name;
  for (let i = name.length - 1; i >= 0; i--) if (name[i] === "-") yield name.slice(0, i);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** A host's worktrees: `<repo>-<branch>`, or a folder named after the repository holding them. */
const HOST_ROOTS = adapters.flatMap((adapter) => adapter.paths("~").worktrees ?? []);
const hostRootOf = (key: string) => HOST_ROOTS.find((root) => key.startsWith(`${root}/`));
const hostWorktree = (key: string, root: string): string | undefined => {
  const start = root.length + 1;
  if (start >= key.length || key.charCodeAt(start) === 47) return undefined;
  const slash = key.indexOf("/", start);
  return slash === -1 ? key.slice(start) : key.slice(start, slash);
};

/** Folders whose children are one-off scratch or temporary folders. */
const SCRATCH = new RegExp(
  `^(${[...adapters.flatMap((adapter) => adapter.paths("~").scratch ?? []), "/tmp", "/var/tmp", "/private/tmp"].map(escape).join("|")})/`,
);

/** A worktree folder's key folded to the repository it was made from, a scratch folder to its parent. */
const fold = (key: string, root: string | undefined): string => {
  if (root !== undefined) {
    const nextSlash = key.indexOf("/", root.length + 1);
    if (nextSlash > root.length + 1) return key.slice(0, nextSlash);
  }
  const claude = key.indexOf("/.claude/worktrees/");
  if (claude > 0) return key.slice(0, claude);
  const scratch = SCRATCH.exec(key);
  if (scratch) return scratch[1]!;
  return key;
};

/**
 * A memoized resolver from a Files-style key to the project loadsheet groups usage by. Reads are
 * synchronous and a file that is missing or unreadable only moves on to the next source.
 */
export const createProjectResolver = ({
  home,
  hints = [],
  fs = nodeFs,
}: {
  home: string;
  hints?: readonly ProjectHint[];
  fs?: ProjectFs;
}): ((key: string) => string) => {
  const root = resolve(home);
  const useNodeFs = fs === nodeFs;
  const useLinuxListing = useNodeFs && IS_LINUX;
  const toKey = (path: string) =>
    path === root ? "~" : path.startsWith(`${root}/`) ? `~/${path.slice(root.length + 1)}` : path;
  const toPath = (key: string) =>
    key === "~" ? root : key.startsWith("~/") ? join(root, key.slice(2)) : resolve(key);
  const byPrefix = new Map<string, string>();
  for (const { prefix, project } of hints) {
    const key = toKey(isAbsolute(prefix) ? resolve(prefix) : prefix.replace(/\/+$/, ""));
    if (!byPrefix.has(key)) byPrefix.set(key, project.toLowerCase());
  }
  const hintOf = (key: string) => {
    while (byPrefix.size) {
      const match = byPrefix.get(key);
      if (match !== undefined) return match;
      const slash = key.lastIndexOf("/");
      if (slash < 0 || key === "/") break;
      key = key.slice(0, slash || 1);
    }
    return undefined;
  };
  const memo = new Map<string, string>();
  const siblings = new Map<string, string | undefined>();
  const remotes = new Map<string, string | undefined>();
  // Worktrees of one repository share its config, so each config is read and parsed once.
  const configs = new Map<string, string | undefined>();
  const hosts = new Map<string, { names: Set<string>; matches: Map<string, string[]> }>();
  const byName = new Map<string, string | undefined>();
  const votesByPrefix = new Map<string, string | undefined>();

  // Cached `readdirSync` results for `nodeFs`: Set of entries, `null` on ENOENT/ENOTDIR, `false` on EACCES.
  const dirListings = new Map<string, Set<string> | null | false>();
  const parentMisses = new Map<string, number>();
  const listDir = (dir: string): Set<string> | null | false => {
    const cached = dirListings.get(dir);
    if (cached !== undefined) return cached;
    let result: Set<string> | null | false;
    try {
      result = new Set(readdirSync(dir));
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      result = code === "ENOENT" || code === "ENOTDIR" ? null : false;
    }
    dirListings.set(dir, result);
    return result;
  };

  const directories = new Map<string, boolean>();

  /** True when in-memory listings or cached checks prove `dir` (or an ancestor) does not exist. */
  const isProvenMissing = (dir: string): boolean => {
    let cur = dir;
    for (let level = 0; level < MAX_LEVELS; level += 1) {
      if (directories.get(cur) === false) return true;
      if (dirListings.get(cur) === null) return true;
      const parent = fastDirname(cur);
      if (parent === cur) break;
      const parentListing = dirListings.get(parent);
      if (parentListing === null) return true;
      if (useLinuxListing && parentListing instanceof Set && !parentListing.has(fastBasename(cur)))
        return true;
      if (parent === root) break;
      cur = parent;
    }
    return false;
  };

  const hostIndex = (key: string) => {
    let index = hosts.get(key);
    if (index) return index;
    const path = toPath(key);
    let names: Set<string>;
    if (useNodeFs) {
      const listed = listDir(path);
      names = listed instanceof Set ? listed : new Set();
    } else {
      names = new Set(fs.list?.(path));
    }
    index = { names, matches: new Map() };
    for (const name of names) {
      for (const prefix of prefixes(name)) {
        const matches = index.matches.get(prefix);
        // Keep one spare because the worktree itself does not vote.
        if (!matches) index.matches.set(prefix, [name]);
        else if (matches.length <= MAX_SIBLINGS) matches.push(name);
      }
    }
    hosts.set(key, index);
    return index;
  };

  const dirExists = (dir: string, depth = 0): boolean => {
    const known = directories.get(dir);
    if (known !== undefined) return known;
    if (useNodeFs && isProvenMissing(dir)) {
      directories.set(dir, false);
      return false;
    }
    const parent = fastDirname(dir);
    const exists =
      (depth === MAX_LEVELS - 1 ||
        parent === root ||
        parent === dir ||
        dirExists(parent, depth + 1)) &&
      fs.kind(dir) === "dir";
    directories.set(dir, exists);
    return exists;
  };

  const gitConfigs = new Map<string, string | undefined>();
  const configOfDir = (dir: string) => {
    if (gitConfigs.has(dir)) return gitConfigs.get(dir);
    let config: string | undefined;
    if (!useNodeFs || !isProvenMissing(dir)) {
      config = configOf(joinChild(dir, ".git"), fs);
      if (useLinuxListing && config === undefined) {
        const parent = fastDirname(dir);
        if (parent !== dir && !dirListings.has(parent)) {
          const misses = (parentMisses.get(parent) ?? 0) + 1;
          if (misses >= LIST_THRESHOLD) listDir(parent);
          else parentMisses.set(parent, misses);
        }
      }
    }
    gitConfigs.set(dir, config);
    return config;
  };

  /** `owner/repo` of the first remote in `config` that names one. */
  const repoOfConfig = (config: string): string | undefined => {
    if (configs.has(config)) return configs.get(config);
    const text = fs.read(config);
    const repo = text === undefined ? undefined : repoFromConfig(text);
    configs.set(config, repo);
    return repo;
  };

  /** `owner/repo` of the repository whose checkout is `dir`, from its own `.git` only. */
  const remoteOf = (dir: string): string | undefined => {
    if (remotes.has(dir)) return remotes.get(dir);
    const config = configOfDir(dir);
    const repo = config === undefined ? undefined : repoOfConfig(config);
    remotes.set(dir, repo);
    return repo;
  };

  /** The repository of a deleted worktree, read from a live worktree beside it. */
  const repoOfFolded = (folded: string, normal: string): string | undefined => {
    // A Claude Code worktree sits inside its repository, which repoOfDir already walked through.
    if (folded === normal) return undefined;
    if (siblings.has(folded)) return siblings.get(folded);
    const dir = toPath(folded);
    let repo: string | undefined;
    if (useNodeFs) {
      if (isProvenMissing(dir)) {
        siblings.set(folded, undefined);
        return undefined;
      }
      const listed = listDir(dir);
      if (listed instanceof Set) {
        let tried = 0;
        for (const name of listed) {
          if (++tried > MAX_SIBLINGS) break;
          repo = remoteOf(joinChild(dir, name));
          if (repo) break;
        }
      }
    } else {
      if (!dirExists(dir)) return undefined;
      for (const name of (fs.list?.(dir) ?? []).slice(0, MAX_SIBLINGS)) {
        repo = remoteOf(joinChild(dir, name));
        if (repo) break;
      }
    }
    siblings.set(folded, repo);
    return repo;
  };

  /**
   * The repository of a host's worktree named `name` under `root`, from a live worktree named `<repo>` or
   * `<repo>-…` whose remote's repository is `<repo>`, the longest such prefix of `name` first.
   * When live worktrees disagree on the owner, the most of them decide, and a tie names none.
   */
  const repoOfName = (hostRoot: string, name: string): string | undefined => {
    const key = `${hostRoot}/${name}`;
    if (byName.has(key)) return byName.get(key);
    const index = hostIndex(hostRoot);
    const live = index.names.has(name);
    const hostPath = toPath(hostRoot);
    let winner: string | undefined;
    for (const prefix of prefixes(name)) {
      const matches = index.matches.get(prefix);
      if (!matches) continue;
      // Only a live worktree skips its own vote. Deleted worktrees share even a tied result.
      const group = `${hostRoot}/${prefix}`;
      if (!live && votesByPrefix.has(group)) {
        winner = votesByPrefix.get(group);
        if (winner) break;
        continue;
      }
      const votes = new Map<string, number>();
      let tried = 0;
      for (const each of matches) {
        if (each === name) continue;
        if (++tried > MAX_SIBLINGS) break;
        const repo = remoteOf(joinChild(hostPath, each));
        if (repo?.slice(repo.indexOf("/") + 1) === prefix.toLowerCase())
          votes.set(repo, (votes.get(repo) ?? 0) + 1);
      }
      const [first, second] = [...votes].toSorted((a, b) => b[1] - a[1]);
      winner = first && first[1] !== second?.[1] ? first[0] : undefined;
      if (!live) votesByPrefix.set(group, winner);
      if (winner) break;
    }
    byName.set(key, winner);
    return winner;
  };

  /** A host worktree's repository when a live worktree names it, else what the key folds to. */
  const ofHost = (
    folded: string,
    normal: string,
    hostRoot: string | undefined,
  ): string | undefined => {
    if (hostRoot === undefined) return undefined;
    const name = hostWorktree(normal, hostRoot);
    if (name === undefined) return undefined;
    return (
      repoOfFolded(folded, normal) ??
      repoOfName(hostRoot, name) ??
      (dirExists(toPath(`${hostRoot}/${name}`)) ? folded : hostRoot)
    );
  };

  return (key) => {
    const known = memo.get(key);
    if (known !== undefined) return known;
    let project: string;
    const recorded = splitRecordedProject(key);
    if (recorded) {
      project =
        repoOfDir(toPath(recorded.folder), root, configOfDir, repoOfConfig) ??
        recorded.repo.toLowerCase();
    } else if (isPathKey(key)) {
      const path = toPath(key);
      const normal = toKey(path);
      const hostRoot = hostRootOf(normal);
      const folded = fold(normal, hostRoot);
      project =
        repoOfDir(path, root, configOfDir, repoOfConfig) ??
        hintOf(normal) ??
        ofHost(folded, normal, hostRoot) ??
        folded;
    } else {
      project = key.toLowerCase();
    }
    memo.set(key, project);
    return project;
  };
};
