// What a scan cache is valid for: the code that can shape one of its entries. That code is kit,
// the adapters' packages and every package those depend on, however deep, so the key hashes the
// runtime files of each as it is installed, and the modules the scan loads in its worker threads.
// A release that changes none of them keeps the cache warm; nothing has to be bumped by hand. The
// key reads no version of a package and no path outside them, so moving an install or bumping its
// version keeps it, and a change of one byte of what a reader runs, or of Node itself, changes it.
import { createHash, randomUUID, type Hash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { replaceCacheFile } from "./store-cache.ts";
import { isRecord } from "../helpers.ts";

/** Top-level package folders that hold tests or docs, never runtime code Node loads. */
const NON_RUNTIME_DIRS = new Set(["test", "tests", "__tests__", "docs"]);

/** File extensions Node never executes at runtime (type declarations, source maps, Markdown). */
const NON_RUNTIME_FILE = /\.(?:d\.[cm]?ts|map|md)$/iu;

/** The directory of the package that holds a module, given its URL. */
const packageOf = (module: string) => {
  for (let dir = dirname(fileURLToPath(module)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return realpathSync.native(dir);
    if (dir === dirname(dir)) return undefined;
  }
};

/** Where a package finds one it imports by name, as Node looks it up. */
const installed = (name: string, from: string) => {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = join(dir, "node_modules", name);
    if (existsSync(join(found, "package.json"))) return realpathSync.native(found);
    if (dir === dirname(dir)) return undefined;
  }
};

/** Parses a package's `package.json` as an object, or `undefined` if it is not one. */
const readManifest = (dir: string): Record<string, unknown> | undefined => {
  const parsed: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  return isRecord(parsed) ? parsed : undefined;
};

/** Whether a `peerDependencies` entry is marked optional in `peerDependenciesMeta`. */
const isOptionalPeer = (pkg: Record<string, unknown>, name: string): boolean => {
  const meta = pkg.peerDependenciesMeta;
  if (!isRecord(meta)) return false;
  const entry = meta[name];
  return isRecord(entry) && entry.optional === true;
};

interface CodeStamps {
  dirs: [string, number, number, number, number][];
  files: [string, number, number, number, number, number][];
}

const recordFile = (stamps: CodeStamps, name: string, path: string) => {
  const { dev, ino, size, mtimeMs, ctimeMs } = statSync(path);
  stamps.files.push([name, dev, ino, size, mtimeMs, ctimeMs]);
};

// Paths are relative to numbered package roots. A worker is itself a root, so even a
// worker outside the installation leaves no home directory or filename in the cache.
const cachedKey = (file: string, roots: string, paths: string[]) => {
  try {
    const { checksum, ...data } = JSON.parse(readFileSync(file, "utf8")) as CodeStamps & {
      version: number;
      nodeVersion: string;
      roots: string;
      key: string;
      checksum: number;
    };
    if (
      data.version !== 1 ||
      data.nodeVersion !== process.version ||
      data.roots !== roots ||
      !data.dirs.length ||
      !data.files.length ||
      !/^[a-f0-9]{64}$/u.test(data.key) ||
      checksum !== crc32(JSON.stringify(data))
    )
      return;
    const pathOf = (name: string) => {
      const slash = name.indexOf("/");
      return slash < 0
        ? paths[Number(name)]!
        : paths[Number(name.slice(0, slash))]! + name.slice(slash);
    };
    for (const [name, dev, ino, mtime, ctime] of data.dirs) {
      const info = statSync(pathOf(name));
      if (
        !info.isDirectory() ||
        info.dev !== dev ||
        info.ino !== ino ||
        info.mtimeMs !== mtime ||
        info.ctimeMs !== ctime
      )
        return;
    }
    for (const [name, dev, ino, size, mtime, ctime] of data.files) {
      const info = statSync(pathOf(name));
      if (
        !info.isFile() ||
        info.dev !== dev ||
        info.ino !== ino ||
        info.size !== size ||
        info.mtimeMs !== mtime ||
        info.ctimeMs !== ctime
      )
        return;
    }
    return data.key;
  } catch {
    // A missing file, damaged entry or uncertain stamp requires the full hash.
    return undefined;
  }
};

/**
 * Every runtime file of a package, skipping root `package.json`, `node_modules`, top-level
 * tests/docs folders, and non-runtime files (type declarations, source maps, Markdown).
 */
const hashFiles = (hash: Hash, dir: string, name: string, stamps?: CodeStamps, prefix = "") => {
  if (stamps) {
    const { dev, ino, mtimeMs, ctimeMs } = statSync(dir);
    stamps.dirs.push([name, dev, ino, mtimeMs, ctimeMs]);
  }
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  for (const entry of entries) {
    const path = `${prefix}${entry.name}`;
    if (path === "package.json" || entry.name === "node_modules") continue;
    if (entry.isDirectory()) {
      if (prefix === "" && NON_RUNTIME_DIRS.has(entry.name)) continue;
      hashFiles(hash, join(dir, entry.name), `${name}/${entry.name}`, stamps, `${path}/`);
    } else {
      if (NON_RUNTIME_FILE.test(entry.name)) continue;
      const file = join(dir, entry.name);
      if (stamps) recordFile(stamps, `${name}/${entry.name}`, file);
      const bytes = readFileSync(file);
      hash.update(`${path}\0${bytes.length}\0`).update(bytes);
    }
  }
};

/**
 * The directory of every package the adapters of `modules` load, `undefined` when one cannot be
 * told: kit's own package, each module's, and what each of those names under `dependencies`
 * (and `optionalDependencies` or non-optional `peerDependencies`, when installed) wherever Node
 * finds it.
 * @internal
 */
export const codePackages = (modules: readonly string[], hash?: Hash): string[] | undefined => {
  const kit = packageOf(import.meta.url);
  const roots = [kit, ...modules.map(packageOf)];
  // Number packages on first visit in dependency-name order. References to these numbers
  // preserve shared dependencies and cycles without putting installation paths in the key.
  const seen = new Map<string, number>();
  const missing: string[] = [];
  const visit = (dir: string | undefined): number | undefined => {
    if (dir === undefined) return undefined;
    if (seen.has(dir)) return seen.get(dir);
    const id = seen.size;
    seen.set(dir, id);
    const pkg = readManifest(dir);
    if (pkg === undefined) {
      missing.push(dir);
      return undefined;
    }
    const deps = isRecord(pkg.dependencies) ? pkg.dependencies : undefined;
    const optionalDeps = isRecord(pkg.optionalDependencies) ? pkg.optionalDependencies : undefined;
    const peerDeps = isRecord(pkg.peerDependencies) ? pkg.peerDependencies : undefined;
    const names = new Set<string>();
    if (deps !== undefined) for (const name of Object.keys(deps)) names.add(name);
    if (optionalDeps !== undefined) for (const name of Object.keys(optionalDeps)) names.add(name);
    if (peerDeps !== undefined) {
      for (const name of Object.keys(peerDeps)) {
        if (!isOptionalPeer(pkg, name)) names.add(name);
      }
    }
    for (const name of [...names].sort()) {
      const found = installed(name, dir);
      // An optional or peer one that is not installed cannot be imported; a dependency that is not
      // where Node keeps them is code this key cannot tell.
      if (found === undefined && deps !== undefined && Object.hasOwn(deps, name)) {
        missing.push(name);
      }
      const target = visit(found);
      hash?.update(JSON.stringify([id, name, target]));
    }
    return id;
  };
  // Code in no package cannot be told either.
  if (roots.includes(undefined)) return undefined;
  const ids = roots.map(visit);
  hash?.update(JSON.stringify(ids));
  return missing.length === 0 ? [...seen.keys()] : undefined;
};

const keys = new Map<string, string>();

/**
 * The key of a cache that kit fills with the adapters of `modules`' packages, each a module's URL
 * as `import.meta.resolve` gives it, and the worker `files` (paths or URLs) that call them. It is
 * the same for as long as the code this process loads from them is, and it is a new value each
 * time when that cannot be told, so such a process caches nothing a later one can use.
 * @internal
 */
export const codeKey = (
  modules: readonly string[],
  files: readonly string[] = [],
  cacheDir?: string,
): string => {
  const id = JSON.stringify([modules, files]);
  const kept = cacheDir === undefined ? keys.get(id) : undefined;
  if (kept !== undefined) return kept;
  const hash = createHash("sha256").update(`node ${process.version}\n`);
  try {
    const dirs = codePackages(modules, hash);
    if (dirs === undefined) return randomUUID();
    const workers = files.map((file) => (file.startsWith("file:") ? fileURLToPath(file) : file));
    const paths = [...dirs, ...workers];
    // Resolve the dependency graph on every scan: a relinked dependency can leave the
    // old package and every one of its timestamps intact.
    const roots = hash.copy().update(JSON.stringify(paths)).digest("hex");
    const file = cacheDir && join(cacheDir, "code-key.json");
    if (file) {
      const hit = cachedKey(file, roots, paths);
      if (hit) return hit;
    }
    const stamps: CodeStamps | undefined = file ? { dirs: [], files: [] } : undefined;
    for (const [index, dir] of dirs.entries()) {
      if (stamps) recordFile(stamps, index + "/package.json", join(dir, "package.json"));
      const pkg = readManifest(dir);
      if (pkg === undefined) return randomUUID();
      // What of package.json decides which file an import loads.
      hash.update(JSON.stringify([pkg.name, pkg.type, pkg.main, pkg.exports, pkg.imports]));
      hashFiles(hash, dir, String(index), stamps);
    }
    for (const [index, worker] of workers.entries()) {
      if (stamps) recordFile(stamps, String(dirs.length + index), worker);
      hash.update("worker\0").update(readFileSync(worker));
    }
    const key = hash.digest("hex");
    if (cacheDir && file) {
      const data = { version: 1, nodeVersion: process.version, roots, ...stamps, key };
      try {
        replaceCacheFile(
          cacheDir,
          file,
          JSON.stringify({ ...data, checksum: crc32(JSON.stringify(data)) }),
        );
      } catch {
        // The freshly computed key is still valid when the cache is read-only.
      }
    } else keys.set(id, key);
    return key;
  } catch {
    // A file that cannot be read is code this key cannot tell.
    return randomUUID();
  }
};

// A rebuild changes the files on disk, but the caller still holds the imported readers.
// Once they differ, keep this process's results out of the rebuilt readers' cache.
const loaded = new Map<string, string>();
export const loadedCodeKey = (
  modules: readonly string[],
  files: readonly string[],
  cacheDir: string,
) => {
  const id = JSON.stringify([modules, files]);
  const key = codeKey(modules, files, cacheDir);
  const first = loaded.get(id);
  if (first === undefined) loaded.set(id, key);
  else if (first !== key) return randomUUID();
  return key;
};
