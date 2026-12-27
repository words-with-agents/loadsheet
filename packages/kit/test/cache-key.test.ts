import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { codeKey, codePackages, loadedCodeKey } from "../src/node/cache-key.ts";

let root: string;
let count = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "loadsheet-key-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A package under `dir/node_modules`, or `dir` itself when it is an install's root, as files. */
const writePackage = (dir: string, manifest: object, files: Record<string, string> = {}) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
};

interface Install {
  /** The adapters' package, as a module URL `import.meta.resolve` could give. */
  readonly module: string;
  readonly dir: string;
}

/** An adapters' package that depends on `dep`, as an install lays them out: dep beside it. */
const install = (adapter = "export const read = 1;\n", dep = "export const parse = 1;\n") => {
  const dir = join(root, `install-${count++}`);
  writePackage(
    join(dir, "node_modules", "adapters"),
    { name: "adapters", version: "1.0.0", main: "index.mjs", dependencies: { dep: "^1" } },
    { "index.mjs": adapter, "lib/helper.mjs": "export const help = 1;\n" },
  );
  writePackage(
    join(dir, "node_modules", "dep"),
    { name: "dep", version: "1.0.0", main: "index.mjs" },
    { "index.mjs": dep },
  );
  return {
    dir,
    module: pathToFileURL(join(dir, "node_modules", "adapters", "index.mjs")).href,
  } satisfies Install;
};

describe("codeKey", () => {
  it("reuses a complete disk key and refreshes it when runtime files, folders or workers change", () => {
    const { dir, module } = install();
    const cache = join(dir, "cache");
    const file = join(cache, "code-key.json");
    const worker = join(dir, "private-worker.mjs");
    const dep = join(dir, "node_modules", "dep");
    writeFileSync(worker, "export {};");
    const read = () => codeKey([module], [worker], cache);
    const key = read();
    expect(key).toBe(codeKey([module], [worker]));
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(dir);
    expect(text).not.toContain("private-worker");
    utimesSync(file, 100, 100);
    expect(read()).toBe(key);
    expect(statSync(file).mtimeMs).toBe(100_000);

    writeFileSync(join(dep, "index.mjs"), "export const parse = 2;\n");
    const edited = read();
    expect(edited).not.toBe(key);
    const extra = join(dep, "extra");
    mkdirSync(extra);
    writeFileSync(join(extra, "a.js"), "export {}");
    expect(read()).not.toBe(edited);
    rmSync(extra, { recursive: true });
    expect(read()).toBe(edited);
    writeFileSync(worker, "export const run = 1;");
    const changed = read();
    expect(changed).not.toBe(edited);
    writeFileSync(join(dep, "package.json"), JSON.stringify({ name: "dep", type: "module" }));
    expect(read()).not.toBe(changed);
  });

  it("isolates live readers from the disk key after a rebuild", () => {
    const { dir, module } = install();
    const cache = join(dir, "cache");
    const read = () => loadedCodeKey([module], [], cache);
    const original = read();
    expect(read()).toBe(original);
    writeFileSync(join(dir, "node_modules", "adapters", "index.mjs"), "export const read = 2;");
    const isolated = read();
    expect(isolated).not.toBe(original);
    expect(isolated).not.toBe(codeKey([module], [], cache));
    expect(read()).not.toBe(isolated);
  });

  it("follows a relinked dependency even when the previous package is unchanged", () => {
    const { dir, module } = install();
    const cache = join(dir, "cache");
    const path = join(dir, "node_modules", "adapters", "node_modules");
    mkdirSync(path);
    const link = join(path, "dep");
    symlinkSync(join(dir, "node_modules", "dep"), link, "junction");
    const original = codeKey([module], [], cache);
    const other = install(undefined, "export const parse = 2;");
    rmSync(link);
    symlinkSync(join(other.dir, "node_modules", "dep"), link, "junction");
    expect(codeKey([module], [], cache)).not.toBe(original);
  });

  it("rehashes damaged or incomplete stamps and still works with a read-only cache", () => {
    const { dir, module } = install();
    const cache = join(dir, "cache");
    const file = join(cache, "code-key.json");
    const read = () => codeKey([module], [], cache);
    const key = read();
    const original = readFileSync(file, "utf8");
    const data = JSON.parse(original) as { files: unknown[] };
    for (const damaged of [
      "{",
      JSON.stringify({ ...data, files: data.files.slice(1) }),
      JSON.stringify({ ...data, version: 0 }),
      JSON.stringify({ ...data, roots: "other" }),
      JSON.stringify({ ...data, nodeVersion: "other" }),
    ]) {
      writeFileSync(file, damaged);
      expect(read()).toBe(key);
      expect(readFileSync(file, "utf8")).toBe(original);
    }
    expect(codeKey([module], [], file)).toBe(key);
  });

  it("is the same for the same code wherever it is installed and whatever version it has", () => {
    const first = install();
    const second = install();
    writePackage(
      join(second.dir, "node_modules", "adapters"),
      { name: "adapters", version: "9.9.9", main: "index.mjs", dependencies: { dep: "^1" } },
      { "index.mjs": "export const read = 1;\n", "lib/helper.mjs": "export const help = 1;\n" },
    );
    writePackage(
      join(second.dir, "node_modules", "dep"),
      { name: "dep", version: "2.0.0", main: "index.mjs" },
      { "index.mjs": "export const parse = 1;\n" },
    );
    expect(codeKey([second.module])).toBe(codeKey([first.module]));
    const moved = join(root, `install-${count++}`);
    cpSync(first.dir, moved, { recursive: true });
    expect(
      codeKey([pathToFileURL(join(moved, "node_modules", "adapters", "index.mjs")).href]),
    ).toBe(codeKey([first.module]));
  });

  it("changes when two readers swap their links to the same pair of parsers", () => {
    const linked = (swap: boolean) => {
      const dir = join(root, `install-${count++}`);
      return ["a", "b"].map((name, index) => {
        const reader = join(dir, name);
        const parser = join(dir, `parser-${swap ? 1 - index : index}`);
        writePackage(
          parser,
          { name: "parser" },
          { "index.js": `module.exports = ${swap ? 1 - index : index}` },
        );
        writePackage(
          reader,
          { name, dependencies: { parser: "*" } },
          { "index.js": 'require("parser")' },
        );
        mkdirSync(join(reader, "node_modules"));
        symlinkSync(parser, join(reader, "node_modules", "parser"), "junction");
        return pathToFileURL(join(reader, "index.js")).href;
      });
    };
    expect(codeKey(linked(true))).not.toBe(codeKey(linked(false)));
  });

  it.each([
    ["an adapter module", () => install("export const read = 2;\n")],
    ["a module an adapter imports", () => install(undefined, "export const parse = 2;\n")],
  ])("changes with %s", (_, make) => {
    expect(codeKey([make().module])).not.toBe(codeKey([install().module]));
  });

  it("changes with a file of the adapters' package its entry does not import", () => {
    const changed = install();
    writeFileSync(
      join(changed.dir, "node_modules", "adapters", "lib", "helper.mjs"),
      "export const help = 2;\n",
    );
    expect(codeKey([changed.module])).not.toBe(codeKey([install().module]));
  });

  it("changes with which file a package's exports load", () => {
    const changed = install();
    writePackage(
      join(changed.dir, "node_modules", "dep"),
      { name: "dep", version: "1.0.0", main: "other.mjs" },
      { "index.mjs": "export const parse = 1;\n", "other.mjs": "export const parse = 1;\n" },
    );
    expect(codeKey([changed.module])).not.toBe(codeKey([install().module]));
  });

  it("changes with a package that depends on one more, at any depth", () => {
    const deeper = install();
    writePackage(
      join(deeper.dir, "node_modules", "dep"),
      { name: "dep", version: "1.0.0", main: "index.mjs", dependencies: { deep: "^1" } },
      { "index.mjs": "export const parse = 1;\n" },
    );
    writePackage(
      join(deeper.dir, "node_modules", "deep"),
      { name: "deep", version: "1.0.0", main: "index.mjs" },
      { "index.mjs": "export const deep = 1;\n" },
    );
    const before = codeKey([deeper.module]);
    expect(before).not.toBe(codeKey([install().module]));
    const copy = join(root, `install-${count++}`);
    cpSync(deeper.dir, copy, { recursive: true });
    writeFileSync(join(copy, "node_modules", "deep", "index.mjs"), "export const deep = 2;\n");
    expect(
      codeKey([pathToFileURL(join(copy, "node_modules", "adapters", "index.mjs")).href]),
    ).not.toBe(before);
  });

  it("changes with the worker module's bytes, not where it is", () => {
    const { module } = install();
    const one = join(root, "worker-one.mjs");
    const two = join(root, "worker-two.mjs");
    writeFileSync(one, "export {};\n");
    writeFileSync(two, "export {};\n");
    const key = codeKey([module], [pathToFileURL(one).href]);
    expect(codeKey([module], [pathToFileURL(two).href])).toBe(key);
    expect(codeKey([module], [two])).toBe(key);
    writeFileSync(two, "export const read = 2;\n");
    const other = join(root, "worker-three.mjs");
    writeFileSync(other, "export const read = 2;\n");
    expect(codeKey([module], [other])).not.toBe(key);
    expect(codeKey([module])).not.toBe(key);
  });

  it("matches no cache when a dependency is not installed", () => {
    const { dir, module } = install();
    rmSync(join(dir, "node_modules", "dep"), { recursive: true });
    expect(codeKey([module])).not.toBe(codeKey([module]));
  });

  it("matches no cache for a module in no package", () => {
    const loose = join(root, "loose");
    mkdirSync(loose);
    writeFileSync(join(loose, "adapter.mjs"), "export {};\n");
    const module = pathToFileURL(join(loose, "adapter.mjs")).href;
    // The root of the temporary folder has no package.json above it.
    expect(codeKey([module])).not.toBe(codeKey([module]));
  });

  it("ignores optional peerDependencies while keeping required peerDependencies", () => {
    const withPeers = (options: {
      installOptional?: boolean;
      reqCode?: string;
      reqMeta?: { optional: boolean };
    }) => {
      const base = install();
      writePackage(
        join(base.dir, "node_modules", "dep"),
        {
          name: "dep",
          version: "1.0.0",
          main: "index.mjs",
          peerDependencies: { "opt-peer": ">=1", "req-peer": ">=1" },
          peerDependenciesMeta: {
            "opt-peer": { optional: true },
            ...(options.reqMeta ? { "req-peer": options.reqMeta } : {}),
          },
        },
        { "index.mjs": "export const parse = 1;\n" },
      );
      writePackage(
        join(base.dir, "node_modules", "req-peer"),
        { name: "req-peer", version: "1.0.0", main: "index.mjs" },
        { "index.mjs": options.reqCode ?? "export const req = 1;\n" },
      );
      if (options.installOptional) {
        // Installed optional peer with an unresolvable transitive dependency must not pollute the
        // package graph or trigger a randomUUID fallback.
        writePackage(
          join(base.dir, "node_modules", "opt-peer"),
          {
            name: "opt-peer",
            version: "1.0.0",
            main: "index.mjs",
            dependencies: { "missing-transitive": "^1.0.0" },
          },
          { "index.mjs": "export const opt = 1;\n" },
        );
      }
      return base;
    };

    const withoutOpt = withPeers({ installOptional: false });
    const withOptA = withPeers({ installOptional: true });
    const withOptB = withPeers({ installOptional: true });
    const withExplicitRequired = withPeers({
      installOptional: true,
      reqMeta: { optional: false },
    });
    const withChangedReq = withPeers({ installOptional: true, reqCode: "export const req = 2;\n" });

    const keyWithoutOpt = codeKey([withoutOpt.module]);
    const keyWithOptA = codeKey([withOptA.module]);
    const keyWithOptB = codeKey([withOptB.module]);

    expect(keyWithOptA).toBe(keyWithoutOpt);
    expect(keyWithOptB).toBe(keyWithOptA);
    expect(codeKey([withExplicitRequired.module])).toBe(keyWithOptA);
    expect(codeKey([withChangedReq.module])).not.toBe(keyWithOptA);

    const dirs = codePackages([withOptA.module]);
    expect(dirs).toBeDefined();
    expect(dirs).toContain(realpathSync(join(withOptA.dir, "node_modules", "req-peer")));
    expect(dirs).not.toContain(realpathSync(join(withOptA.dir, "node_modules", "opt-peer")));
  });

  it("still includes a dependency when it is also listed as an optional peerDependency", () => {
    const make = (sharedCode: string) => {
      const base = install();
      writePackage(
        join(base.dir, "node_modules", "dep"),
        {
          name: "dep",
          version: "1.0.0",
          main: "index.mjs",
          dependencies: { shared: "^1" },
          peerDependencies: { shared: "^1" },
          peerDependenciesMeta: { shared: { optional: true } },
        },
        { "index.mjs": "export const parse = 1;\n" },
      );
      writePackage(
        join(base.dir, "node_modules", "shared"),
        { name: "shared", version: "1.0.0", main: "index.mjs" },
        { "index.mjs": sharedCode },
      );
      return base;
    };
    expect(codeKey([make("export const x = 2;\n").module])).not.toBe(
      codeKey([make("export const x = 1;\n").module]),
    );
  });

  it("skips non-runtime files and top-level test or docs folders, while hashing runtime sources", () => {
    const base = install();
    const withNoise = install();
    writePackage(
      join(withNoise.dir, "node_modules", "adapters"),
      { name: "adapters", version: "1.0.0", main: "index.mjs", dependencies: { dep: "^1" } },
      {
        "index.mjs": "export const read = 1;\n",
        "lib/helper.mjs": "export const help = 1;\n",
        "index.d.ts": "export declare const read: number;\n",
        "index.d.mts": "export declare const read: number;\n",
        "index.d.cts": "export declare const read: number;\n",
        "index.mjs.map": '{"version":3,"mappings":""}\n',
        "README.md": "# adapters\n",
        "CHANGELOG.MD": "# changelog\n",
        "test/adapters.test.ts": "export const t = 1;\n",
        "tests/fixture.json": '{"a":1}\n',
        "__tests__/unit.mjs": "export const u = 1;\n",
        "docs/usage.md": "# usage\n",
      },
    );
    const baseKey = codeKey([base.module]);
    expect(codeKey([withNoise.module])).toBe(baseKey);

    // Runtime files in src/, schema JSON, and nested folders stay hashed.
    const withSrc = install();
    writeFileSync(join(withSrc.dir, "node_modules", "adapters", "src.ts"), "export const s = 1;\n");
    expect(codeKey([withSrc.module])).not.toBe(baseKey);

    const withSrcDir = install();
    mkdirSync(join(withSrcDir.dir, "node_modules", "adapters", "src"), { recursive: true });
    writeFileSync(
      join(withSrcDir.dir, "node_modules", "adapters", "src", "reader.ts"),
      "export const r = 1;\n",
    );
    expect(codeKey([withSrcDir.module])).not.toBe(baseKey);

    const withJson = install();
    mkdirSync(join(withJson.dir, "node_modules", "adapters", "schema"), { recursive: true });
    writeFileSync(join(withJson.dir, "node_modules", "adapters", "schema", "v1.json"), '{"v":1}\n');
    expect(codeKey([withJson.module])).not.toBe(baseKey);

    const withNestedTest = install();
    mkdirSync(join(withNestedTest.dir, "node_modules", "adapters", "lib", "test"), {
      recursive: true,
    });
    writeFileSync(
      join(withNestedTest.dir, "node_modules", "adapters", "lib", "test", "runtime.mjs"),
      "export const ok = true;\n",
    );
    expect(codeKey([withNestedTest.module])).not.toBe(baseKey);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "matches no cache, and does not throw, when a folder of the code cannot be read",
    () => {
      const { dir, module } = install();
      const lib = join(dir, "node_modules", "adapters", "lib");
      chmodSync(lib, 0o000);
      try {
        expect(codeKey([module])).not.toBe(codeKey([module]));
      } finally {
        chmodSync(lib, 0o755);
      }
    },
  );
});
