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
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { adapters } from "whohosts/adapters";
import type { ProjectHint } from "../index.ts";
import { repoOfRemote, splitRecordedProject } from "../project.ts";

export { repoOfRemote };
// The view of a project by its owner lives in the schema, where core and the web can reach it.
export { orgOf } from "@loadsheet/schema";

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
    try {
      if (statSync(path).size > MAX_GIT_FILE_BYTES) return undefined;
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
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

/** The remote URLs of a git config, `origin` first, then the others in file order. */
const remoteUrls = (config: string): string[] => {
  const urls = new Map<string, string>();
  let remote: string | undefined;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]*)\]/.exec(line);
    if (section) {
      remote = /^\s*remote\s+"(.*)"\s*$/i.exec(section[1]!)?.[1];
      continue;
    }
    if (remote === undefined || urls.has(remote)) continue;
    const url = /^\s*url\s*=\s*(.*?)\s*$/i.exec(line)?.[1];
    if (url) urls.set(remote, url.replace(/^"(.*)"$/, "$1"));
  }
  const origin = urls.get("origin");
  urls.delete("origin");
  return origin === undefined ? [...urls.values()] : [origin, ...urls.values()];
};

/** The config file that holds the remotes of the repository whose `.git` is at `dotGit`. */
const configOf = (dotGit: string, fs: ProjectFs): string | undefined => {
  const kind = fs.kind(dotGit);
  if (kind === "dir") return join(dotGit, "config");
  if (kind !== "file") return undefined;
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.read(dotGit) ?? "")?.[1];
  if (!gitdir) return undefined;
  const dir = resolve(dirname(dotGit), gitdir);
  const common = fs.read(join(dir, "commondir"))?.trim();
  return join(common ? resolve(dir, common) : dir, "config");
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
    if (current === home || current === dirname(current)) return undefined;
    const config = configOfDir(current);
    // The nearest repository decides: a folder inside one without a usable remote has none.
    if (config) return repoOfConfig(config);
    current = dirname(current);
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
const hostWorktree = (key: string, root: string) => /^[^/]+/.exec(key.slice(root.length + 1))?.[0];

/** Folders whose children are one-off scratch or temporary folders. */
const SCRATCH = new RegExp(
  `^(${[...adapters.flatMap((adapter) => adapter.paths("~").scratch ?? []), "/tmp", "/var/tmp", "/private/tmp"].map(escape).join("|")})/`,
);

/** A worktree folder's key folded to the repository it was made from, a scratch folder to its parent. */
const fold = (key: string): string => {
  const root = hostRootOf(key);
  const worktree =
    root === undefined ? undefined : /^([^/]+)\//.exec(key.slice(root.length + 1))?.[1];
  if (root !== undefined && worktree !== undefined) return `${root}/${worktree}`;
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
  const hostRoots = new Map(HOST_ROOTS.map((key) => [toPath(key), key]));
  const hosts = new Map<string, { names: Set<string>; matches: Map<string, string[]> }>();
  const byName = new Map<string, string | undefined>();
  const votesByPrefix = new Map<string, string | undefined>();
  const hostIndex = (key: string) => {
    let index = hosts.get(key);
    if (index) return index;
    const names = new Set(fs.list?.(toPath(key)));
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

  const directories = new Map<string, boolean>();
  const dirExists = (dir: string, depth = 0): boolean => {
    const known = directories.get(dir);
    if (known !== undefined) return known;
    const parent = dirname(dir);
    const host = hostRoots.get(parent);
    const names = host && process.platform === "linux" ? hostIndex(host).names : undefined;
    // An empty listing may mean the folder is searchable but unreadable.
    const exists =
      (!names?.size || names.has(basename(dir))) &&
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
    if (!gitConfigs.has(dir)) {
      // A custom reader may expose just the git metadata, without its parent directories.
      const config = fs !== nodeFs || dirExists(dir) ? configOf(join(dir, ".git"), fs) : undefined;
      gitConfigs.set(dir, config);
    }
    return gitConfigs.get(dir);
  };

  /** `owner/repo` of the first remote in `config` that names one. */
  const repoOfConfig = (config: string): string | undefined => {
    if (configs.has(config)) return configs.get(config);
    const text = fs.read(config);
    const repo = text === undefined ? undefined : remoteUrls(text).map(repoOfRemote).find(Boolean);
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
    if (folded === normal || hostRootOf(normal) === undefined) return undefined;
    if (siblings.has(folded)) return siblings.get(folded);
    const dir = toPath(folded);
    if (!dirExists(dir)) return undefined;
    let repo: string | undefined;
    for (const name of (fs.list?.(dir) ?? []).slice(0, MAX_SIBLINGS)) {
      repo = remoteOf(join(dir, name));
      if (repo) break;
    }
    siblings.set(folded, repo);
    return repo;
  };

  /**
   * The repository of a host's worktree named `name` under `root`, from a live worktree named `<repo>` or
   * `<repo>-…` whose remote's repository is `<repo>`, the longest such prefix of `name` first.
   * When live worktrees disagree on the owner, the most of them decide, and a tie names none.
   */
  const repoOfName = (root: string, name: string): string | undefined => {
    const key = `${root}/${name}`;
    if (byName.has(key)) return byName.get(key);
    const index = hostIndex(root);
    const live = index.names.has(name);
    let winner: string | undefined;
    for (const prefix of prefixes(name)) {
      const matches = index.matches.get(prefix);
      if (!matches) continue;
      // Only a live worktree skips its own vote. Deleted worktrees share even a tied result.
      const group = `${root}/${prefix}`;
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
        const repo = remoteOf(join(toPath(root), each));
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
  const ofHost = (folded: string, normal: string): string | undefined => {
    const root = hostRootOf(normal);
    const name = root === undefined ? undefined : hostWorktree(normal, root);
    if (root === undefined || name === undefined) return undefined;
    return (
      repoOfFolded(folded, normal) ??
      repoOfName(root, name) ??
      (dirExists(toPath(`${root}/${name}`)) ? folded : root)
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
      const folded = fold(normal);
      project =
        repoOfDir(path, root, configOfDir, repoOfConfig) ??
        hintOf(normal) ??
        ofHost(folded, normal) ??
        folded;
    } else {
      project = key.toLowerCase();
    }
    memo.set(key, project);
    return project;
  };
};
