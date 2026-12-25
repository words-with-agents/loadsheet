// What a scan cache is valid for: the code that can shape one of its entries. That code is kit,
// schema, the adapters' packages and every package those depend on, so the key hashes the files of
// the first three as they are installed, and names the rest by version, which says what a package
// from a registry holds. A release that changes none of them keeps the cache warm; nothing has to
// be bumped by hand. The key reads no version of the hashed packages and no path outside them.
import { createHash, randomUUID, type Hash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The directory of the package that holds a module, given its URL. */
const packageOf = (module: string) => {
  for (let dir = dirname(fileURLToPath(module)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return realpathSync(dir);
    if (dir === dirname(dir)) return undefined;
  }
};

/** Where a package finds one it imports by name, as Node looks it up. */
const installed = (name: string, from: string) => {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = join(dir, "node_modules", name);
    if (existsSync(join(found, "package.json"))) return realpathSync(found);
    if (dir === dirname(dir)) return undefined;
  }
};

/** Every file of a package but its `package.json` and what is installed under it. */
const hashFiles = (hash: Hash, dir: string, prefix = "") => {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  for (const entry of entries) {
    const path = `${prefix}${entry.name}`;
    if (path === "package.json" || entry.name === "node_modules") continue;
    if (entry.isDirectory()) hashFiles(hash, join(dir, entry.name), `${path}/`);
    else {
      const bytes = readFileSync(join(dir, entry.name));
      hash.update(`${path}\0${bytes.length}\0`).update(bytes);
    }
  }
};

const keys = new Map<string, string>();

/**
 * The key of a cache that kit fills with the adapters of `modules`' packages, each a module's URL
 * as `import.meta.resolve` gives it. It is the same for as long as the code this process loaded
 * from them is.
 */
export const codeKey = (modules: readonly string[]): string => {
  const id = modules.join("\n");
  const kept = keys.get(id);
  if (kept !== undefined) return kept;
  const adapters = modules.map(packageOf);
  const kit = packageOf(import.meta.url);
  // Code in no package cannot be told, so it matches no cache.
  if (kit === undefined || adapters.includes(undefined)) return randomUUID();
  const hashed = new Set([kit, installed("@loadsheet/schema", kit), ...adapters]);
  const hash = createHash("sha256");
  const seen = new Set<string>();
  const missing: string[] = [];
  const visit = (dir: string | undefined) => {
    if (dir === undefined || seen.has(dir)) return;
    seen.add(dir);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (hashed.has(dir)) {
      // What of package.json decides which file an import loads.
      hash.update(JSON.stringify([pkg.name, pkg.type, pkg.main, pkg.exports, pkg.imports]));
      hashFiles(hash, dir);
    } else hash.update(`${pkg.name}@${pkg.version}\n`);
    // A package imports what it names here. An optional one that is not installed cannot be
    // imported; a dependency that is not where Node keeps them is code this key cannot tell, so
    // it matches no cache.
    const needs = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
    for (const name of Object.keys(needs).sort()) {
      const found = installed(name, dir);
      if (found === undefined && pkg.dependencies?.[name] !== undefined) missing.push(name);
      visit(found);
    }
  };
  for (const dir of hashed) visit(dir);
  if (missing.length > 0) return randomUUID();
  const key = hash.digest("hex");
  keys.set(id, key);
  return key;
};
