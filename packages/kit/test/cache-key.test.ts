import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { codeKey } from "../src/node/cache-key.ts";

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
