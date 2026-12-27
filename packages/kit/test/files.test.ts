import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { memoryFiles, sha256 } from "../src/index.ts";
import { diskReads } from "../src/node/files.ts";
import { dirFiles } from "../src/node/index.ts";

describe("memoryFiles", () => {
  it("lists paths sorted and reads text", async () => {
    const files = memoryFiles({ "b.md": "B", "a/x.md": "X" }, "owner/repo");
    expect(files.name).toBe("owner/repo");
    expect(files.paths).toEqual(["a/x.md", "b.md"]);
    expect(await files.text("b.md")).toBe("B");
    expect(await files.text("missing.md")).toBeUndefined();
  });
});

describe("sha256", () => {
  it("hashes UTF-8 text as lowercase hex", async () => {
    expect(await sha256("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await sha256("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

it("answers existence from listings and follows links and unlisted subtrees on disk", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "loadsheet-exists-")));
  try {
    const skill = join(root, "skill");
    await mkdir(join(skill, "assets"), { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "");
    await writeFile(join(skill, "assets/file"), "");
    for (let i = 0; i < 17; i++) await writeFile(join(root, String(i)), "");
    await symlink("skill", join(root, "alias"));
    await symlink("SKILL.md", join(skill, "link"));
    await symlink("link", join(skill, "chain"));
    await symlink("missing", join(skill, "broken"));
    await symlink("cycle", join(skill, "cycle"));
    const reads = diskReads();
    await reads.folder(root, root, true);
    for (const name of [
      "0",
      "16",
      "absent",
      "missing/dir/file",
      "0/file",
      "alias/SKILL.md",
      "alias/no",
    ]) {
      const path = `${root}/${name}`;
      expect(reads.exists(path)).toBe(existsSync(path));
      expect(reads.stats.has(path.replace("/alias/", "/skill/"))).toBe(false);
    }
    for (const name of [
      "link",
      "chain",
      "broken",
      "cycle",
      "assets/file",
      "assets/../SKILL.md",
      "assets//file",
      "./SKILL.md",
      ".",
      "..",
      "assets/",
      "SKILL.md/",
    ]) {
      const path = `${root}/alias/${name}`;
      expect(reads.exists(path), name).toBe(existsSync(path));
    }
    for (const name of ["skill/skill.md", "SKILL/assets/file"]) {
      const path = join(root, name);
      expect(reads.exists(path), name).toBe(existsSync(path));
      expect(reads.stats.has(path), name).toBe(true);
    }
    expect(reads.preReadDirs.has(join(skill, "assets"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("dirFiles", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "loadsheet-kit-"));
    await mkdir(join(dir, "skills/a"), { recursive: true });
    await mkdir(join(dir, ".git"));
    await mkdir(join(dir, "node_modules/pkg"), { recursive: true });
    await writeFile(join(dir, "skills/a/SKILL.md"), "---\nname: a\n---\nbody");
    await writeFile(join(dir, "big.md"), "x".repeat(2048));
    await writeFile(join(dir, ".git/HEAD"), "ref");
    await writeFile(join(dir, "node_modules/pkg/SKILL.md"), "no");
    await symlink(join(dir, "skills"), join(dir, "linked"));
    await symlink(dir, join(dir, "skills/a/loop"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("lists files under the directory, skipping .git and node_modules and following symlinks without looping", async () => {
    const files = await dirFiles(dir);
    expect(files.name).toBe(basename(dir));
    expect(files.paths).toEqual(["big.md", "linked/a/SKILL.md", "skills/a/SKILL.md"]);
  });

  it("reads text lazily and returns undefined above the size cap or outside the set", async () => {
    const files = await dirFiles(dir, { maxBytes: 1024 });
    expect(await files.text("skills/a/SKILL.md")).toBe("---\nname: a\n---\nbody");
    expect(await files.text("big.md")).toBeUndefined();
    expect(await files.text(".git/HEAD")).toBeUndefined();
  });

  it("throws on a missing directory", async () => {
    await expect(dirFiles(join(dir, "nope"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("throws when the path is a file, not a directory", async () => {
    await expect(dirFiles(join(dir, "big.md"))).rejects.toThrow(/not a directory/u);
  });

  it("handles multi-hop cycles, upward symlinks, symlinked files, broken symlinks and diamond links", async () => {
    const work = await mkdtemp(join(tmpdir(), "loadsheet-kit-cycles-"));
    try {
      await mkdir(join(work, "root/a"), { recursive: true });
      await mkdir(join(work, "root/b"), { recursive: true });
      await mkdir(join(work, "root/c"), { recursive: true });
      await mkdir(join(work, "shared/sub"), { recursive: true });
      await writeFile(join(work, "shared/sub/note.md"), "shared-note");
      await writeFile(join(work, "ext.md"), "external");

      // Multi-hop cycle: a -> b -> c -> a
      await symlink(join(work, "root/b"), join(work, "root/a/to-b"));
      await symlink(join(work, "root/c"), join(work, "root/b/to-c"));
      await symlink(join(work, "root/a"), join(work, "root/c/to-a"));
      // Upward symlink to parent of root (regular dir `root` underneath hits ancestor cycle)
      await symlink(work, join(work, "root/up"));
      // Diamond symlinks: two siblings pointing to the same real directory
      await symlink(join(work, "shared"), join(work, "root/d1"));
      await symlink(join(work, "shared"), join(work, "root/d2"));
      // Symlinked file & broken symlink
      await symlink(join(work, "ext.md"), join(work, "root/link.md"));
      await symlink(join(work, "missing.md"), join(work, "root/broken.md"));
      await writeFile(join(work, "root/a/direct.md"), "direct");

      // Resolve ".." after the link, not lexically against root (which also has a cached a).
      await symlink("d1/../a", join(work, "root/missing"));
      const dirCache = new Map();
      const [files, nested] = await Promise.all([
        dirFiles(join(work, "root"), { dirCache }),
        dirFiles(join(work, "root/b"), { dirCache }),
      ]);
      const standalone = await dirFiles(join(work, "root"));
      expect(files.paths).toEqual(standalone.paths);
      for (const path of files.paths)
        expect(await files.isDirect(path)).toBe(await standalone.isDirect(path));
      expect(nested.paths).toContain("to-c/to-a/direct.md");
      expect(files.paths).not.toContain("missing/direct.md");
      expect(files.paths).toContain("a/direct.md");
      expect(files.paths).toContain("d1/sub/note.md");
      expect(files.paths).toContain("d2/sub/note.md");
      expect(files.paths).toContain("link.md");
      expect(files.paths).toContain("up/ext.md");
      expect(files.paths).not.toContain("broken.md");

      // isDirect tracks whether any segment below root traversed a symlink.
      expect(await files.isDirect("a/direct.md")).toBe(true);
      expect(await files.isDirect("d1/sub/note.md")).toBe(false);
      expect(await files.isDirect("d2/sub/note.md")).toBe(false);
      expect(await files.isDirect("link.md")).toBe(false);
      expect(await files.isDirect("up/ext.md")).toBe(false);
      expect(await files.isDirect("nonexistent.md")).toBeUndefined();
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("skips caches and virtual environments but keeps skill folders and explicit roots", async () => {
    const work = await mkdtemp(join(tmpdir(), "loadsheet-kit-markers-"));
    try {
      const put = async (dir: string, file: string) => {
        await mkdir(join(work, dir), { recursive: true });
        await writeFile(join(work, dir, file), "body");
      };
      for (const dir of [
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
      ])
        await put(dir, "skip.txt");
      const skills = ["target", "venv", "build", "dist", "vendor", "coverage"];
      for (const name of skills) await put(`skills/${name}`, "SKILL.md");
      for (const [dir, marker] of [
        ["target", "CACHEDIR.TAG"],
        ["venv", "pyvenv.cfg"],
      ] as const) {
        await put(dir, marker);
        await put(`${dir}/nested`, "SKILL.md");
        await put(`skills/${dir}`, marker);
        expect((await dirFiles(join(work, dir))).paths).toContain("nested/SKILL.md");
      }
      expect((await dirFiles(work)).paths).toEqual(
        [
          ...skills.map((name) => `skills/${name}/SKILL.md`),
          "skills/target/CACHEDIR.TAG",
          "skills/venv/pyvenv.cfg",
        ].sort(),
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("bounds repeated symlink diamonds without charging the direct path", async () => {
    const work = await mkdtemp(join(tmpdir(), "loadsheet-kit-diamonds-"));
    try {
      for (let i = 0; i <= 15; i++) await mkdir(join(work, String(i)));
      for (let i = 0; i < 15; i++)
        for (const link of ["a", "b"])
          await symlink(join(work, String(i + 1)), join(work, String(i), link));
      await writeFile(join(work, "15/SKILL.md"), "leaf");
      const files = await dirFiles(work);
      expect(files.paths).toHaveLength(33);
      expect(await files.isDirect("15/SKILL.md")).toBe(true);
      expect(await files.text(`0/${"a/".repeat(15)}SKILL.md`)).toBe("leaf");
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("caches metadata but enforces maxBytes on the current contents", async () => {
    const work = await mkdtemp(join(tmpdir(), "loadsheet-kit-stat-"));
    try {
      const target = join(work, "target.md");
      const root = join(work, "root");
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "plain.md"), "hello");
      await writeFile(target, "world!");
      await symlink(target, join(root, "sym.md"));

      const files = await dirFiles(root, { real: root, maxBytes: 6 });
      expect(await files.size("plain.md")).toBe(5);
      const firstMtime = await files.modified("plain.md");
      expect(await files.text("sym.md")).toBe("world!");
      expect(typeof firstMtime).toBe("number");

      // Overwrite both files after listing/stat: cached stat keeps original size and mtime.
      await writeFile(join(root, "plain.md"), "hello world updated");
      await writeFile(target, "much longer symlink target");

      expect(await files.size("plain.md")).toBe(5);
      expect(await files.modified("plain.md")).toBe(firstMtime);
      // Symlinked file's stat was already captured during walk.
      expect(await files.size("sym.md")).toBe(6);
      expect(await files.text("plain.md")).toBeUndefined();
      expect(await files.text("sym.md")).toBeUndefined();
      expect(await files.size("missing.md")).toBeUndefined();
      expect(await files.modified("missing.md")).toBeUndefined();
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});
