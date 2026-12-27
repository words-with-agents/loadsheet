import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Item } from "@loadsheet/schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { defineHarness, once, type Harness } from "../src/index.ts";
import { harnessFiles, scanReads } from "../src/node/scan-sources.ts";
import { machineItems, scanMachine } from "../src/node/index.ts";

// The disk calls a scan makes are counted, not timed: the real ones still run.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof NodeFS>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    readdirSync: vi.fn(actual.readdirSync),
    statSync: vi.fn(actual.statSync),
    lstatSync: vi.fn(actual.lstatSync),
  };
});

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof NodeFSP>();
  return {
    ...actual,
    readdir: vi.fn(actual.readdir),
    stat: vi.fn(actual.stat),
    lstat: vi.fn(actual.lstat),
    realpath: vi.fn(actual.realpath),
  };
});

const SKILLS = ["alpha", "beta", "gamma"];
const SIGNALS = {
  listing: "none",
  modelUse: "none",
  userUse: "none",
  instructions: "none",
  mcp: "none",
  tokens: "none",
  usage: "none",
  cacheTtl: "none",
  turns: "none",
  hours: "none",
  tools: "none",
  limits: "none",
} as const;

let tmp: string;
let home: string;
let parsed: number;

const firstLine = (text: string) => {
  parsed += 1;
  return text.split("\n")[0]!;
};

/** A harness made up for these tests: every file of `folder` under the home is one skill. */
const sharing = (id: string, folder: string): Harness =>
  defineHarness({
    id,
    signals: SIGNALS,
    inventory: async () => [],
    machine: {
      home: (place) => place.home,
      sources: (place) => [`${place.home}/${folder}`],
      roots: () => [],
      async inventory(files) {
        const items: Item[] = [];
        for (const path of files.paths) {
          const text = await files.text(path);
          if (text === undefined) continue;
          const name = path.split("/").at(-2)!;
          items.push({
            id: `skill:${name}`,
            ref: { kind: "skill", name },
            harnesses: [id],
            scope: "user",
            managedBy: "hand",
            path,
            digest: once(files, firstLine, text),
            chars: { listed: text.length, body: 0 },
            modelInvocable: true,
          });
        }
        return items;
      },
    },
  }) as Harness;

// Two harnesses name the shared folder itself, and a third reaches it through a link.
const harnesses = [
  sharing("one", ".agents/skills"),
  sharing("two", ".agents/skills"),
  sharing("linked", ".linked/skills"),
];

const skillFile = (name: string) => `${home}/.agents/skills/${name}/SKILL.md`;
const calls = (fn: unknown, under: string) =>
  vi
    .mocked(fn as () => void)
    .mock.calls.filter(([path]: unknown[]) => String(path).startsWith(under)).length;
const digests = (items: readonly Item[], harness: string) =>
  items.filter((item) => item.harnesses.includes(harness)).map((item) => item.digest);

beforeEach(async () => {
  parsed = 0;
  tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-sources-"));
  home = await NodeFSP.realpath(tmp);
  for (const name of SKILLS) {
    await NodeFSP.mkdir(NodePath.dirname(skillFile(name)), { recursive: true });
    await NodeFSP.writeFile(skillFile(name), `${name} v1\nbody\n`);
  }
  await NodeFSP.mkdir(`${home}/.linked`);
  await NodeFSP.symlink(`${home}/.agents/skills`, `${home}/.linked/skills`);
  vi.mocked(NodeFSP.readdir).mockClear();
  vi.mocked(NodeFS.openSync).mockClear();
  vi.mocked(NodeFS.readdirSync).mockClear();
  vi.mocked(NodeFS.statSync).mockClear();
  vi.mocked(NodeFS.lstatSync).mockClear();
  vi.mocked(NodeFSP.stat).mockClear();
  vi.mocked(NodeFSP.lstat).mockClear();
  vi.mocked(NodeFSP.realpath).mockClear();
});

afterEach(async () => {
  await NodeFSP.rm(tmp, { recursive: true, force: true });
});

it("walks a folder several harnesses name once, and reads and works out each file once", async () => {
  const items = await machineItems(harnesses, { home, env: {} });
  for (const { id } of harnesses) {
    expect(digests(items, id)).toEqual(["alpha v1", "beta v1", "gamma v1"]);
  }
  // The folder and its three skill folders are listed once, not once per harness.
  expect(calls(NodeFSP.readdir, `${home}/.agents/skills`)).toBe(1);
  expect(calls(NodeFS.readdirSync, `${home}/.agents/skills`)).toBe(SKILLS.length);
  expect(calls(NodeFSP.readdir, `${home}/.linked`)).toBe(0);
  expect(calls(NodeFS.openSync, home)).toBe(SKILLS.length);
  expect(parsed).toBe(SKILLS.length);
});

it("reads the folder once in a scan too", async () => {
  const scan = await scanMachine({
    harnesses,
    days: 30,
    tool: "loadsheet@0.0.0-test",
    machine: "test-machine",
    place: { home, env: {} },
    cacheDir: false,
  });
  for (const { id } of harnesses)
    expect(digests(scan.items, id)).toEqual(digests(scan.items, "one"));
  expect(digests(scan.items, "one")).toEqual(["alpha v1", "beta v1", "gamma v1"]);
  expect(calls(NodeFS.openSync, `${home}/.agents/skills`)).toBe(SKILLS.length);
  expect(parsed).toBe(SKILLS.length);
});

it("reads the disk again on the next call, so an edit shows", async () => {
  await machineItems(harnesses, { home, env: {} });
  await NodeFSP.writeFile(skillFile("beta"), "beta v2\nbody\n");
  await NodeFSP.mkdir(`${home}/.agents/skills/delta`);
  await NodeFSP.writeFile(skillFile("delta"), "delta v1\n");
  const items = await machineItems(harnesses, { home, env: {} });
  for (const { id } of harnesses) {
    expect(digests(items, id)).toEqual(["alpha v1", "beta v2", "delta v1", "gamma v1"]);
  }
  expect(calls(NodeFS.openSync, home)).toBe(2 * SKILLS.length + 1);
});

it.skipIf(process.getuid?.() === 0)(
  "leaves out a file it cannot read, for every harness, after one try",
  async () => {
    await NodeFSP.chmod(skillFile("beta"), 0o000);
    const items = await machineItems(harnesses, { home, env: {} });
    for (const { id } of harnesses) expect(digests(items, id)).toEqual(["alpha v1", "gamma v1"]);
    expect(calls(NodeFS.openSync, home)).toBe(SKILLS.length);
  },
);

it("keeps wildcard matches across batches of missing folders", async () => {
  const projects = `${home}/projects`;
  await NodeFSP.mkdir(projects);
  for (let i = 0; i < 260; i++) NodeFS.mkdirSync(`${projects}/p${i}`);
  for (const name of ["p0", "p99"]) await NodeFSP.writeFile(`${projects}/${name}/note`, name);
  const { files } = await harnessFiles(
    sharing("notes", "projects/*/note").machine!,
    { home, env: {} },
    scanReads(),
  );
  expect(files!.paths).toEqual(["~/projects/p0/note", "~/projects/p99/note"]);
  expect(calls(NodeFS.lstatSync, projects)).toBe(260);
  expect(calls(NodeFSP.lstat, projects)).toBe(0);
});

it("skips non-dirs in wildcard sources and matches directFrom for every symlink layout", async () => {
  const projects = `${home}/.claude/projects`;
  const external = `${home}/external`;
  await NodeFSP.mkdir(`${projects}/direct/memory/sub`, { recursive: true });
  await NodeFSP.writeFile(`${projects}/direct/memory/MEMORY.md`, "direct");
  await NodeFSP.writeFile(`${projects}/direct/memory/SKILL.md`, "memory");
  await NodeFSP.writeFile(`${projects}/direct/memory/sub/note.md`, "nested");

  // Symlinked leaf file and symlinked nested dir inside a direct memory folder.
  await NodeFSP.mkdir(`${external}/sub-target`, { recursive: true });
  await NodeFSP.writeFile(`${external}/leaf.md`, "leaf");
  await NodeFSP.writeFile(`${external}/sub-target/inner.md`, "inner");
  await NodeFSP.symlink(`${external}/leaf.md`, `${projects}/direct/memory/link.md`);
  await NodeFSP.symlink(`${external}/sub-target`, `${projects}/direct/memory/sym-sub`);

  // Symlinked wildcard dir (`memory` is a symlink to the same real folder as `direct/memory`).
  await NodeFSP.mkdir(`${projects}/sym-mem`, { recursive: true });
  await NodeFSP.symlink(`${projects}/direct/memory`, `${projects}/sym-mem/memory`);

  // Symlinked project dir.
  await NodeFSP.mkdir(`${external}/proj/memory`, { recursive: true });
  await NodeFSP.writeFile(`${external}/proj/memory/MEMORY.md`, "ext-proj");
  await NodeFSP.symlink(`${external}/proj`, `${projects}/sym-proj`);

  // Non-directory files and broken symlinks in projects/.
  await NodeFSP.writeFile(`${projects}/stray.txt`, "not a dir");
  await NodeFSP.symlink(`${external}/missing`, `${projects}/broken-proj`);
  await NodeFSP.mkdir(`${projects}/broken-mem`, { recursive: true });
  await NodeFSP.symlink(`${external}/missing`, `${projects}/broken-mem/memory`);

  // Multi-segment wildcard source and globbed file source.
  await NodeFSP.mkdir(`${projects}/direct/a/b/memory`, { recursive: true });
  await NodeFSP.writeFile(`${projects}/direct/a/b/memory/ok.md`, "ok");
  await NodeFSP.mkdir(`${projects}/multi-sym/a`, { recursive: true });
  await NodeFSP.symlink(`${projects}/direct/a/b`, `${projects}/multi-sym/a/b`);
  await NodeFSP.writeFile(`${projects}/direct/CLAUDE.md`, "direct-file");
  await NodeFSP.symlink(`${external}/leaf.md`, `${projects}/broken-mem/CLAUDE.md`);

  // Symlinked parent (`projects-link` -> `projects`).
  await NodeFSP.symlink(projects, `${home}/.claude/projects-link`);

  vi.mocked(NodeFSP.stat).mockClear();
  vi.mocked(NodeFSP.lstat).mockClear();
  vi.mocked(NodeFSP.realpath).mockClear();
  vi.mocked(NodeFSP.readdir).mockClear();

  const reads = scanReads();
  const { files } = await harnessFiles(
    {
      home: (place) => `${place.home}/.claude`,
      sources: (place) => [
        `${place.home}/.claude/projects/*/memory`,
        `${place.home}/.claude/projects/*/a/b/memory`,
        `${place.home}/.claude/projects/*/CLAUDE.md`,
        `${place.home}/.claude/projects-link/*/memory`,
      ],
      inventory: async () => [],
    },
    { home, env: {} },
    reads,
  );
  expect(files).toBeDefined();

  // Reference directFrom check for 100% parity on every path.
  const directFrom = async (root: string, file: string) => {
    const segments = file.slice(root.length + 1).split("/");
    let at = root;
    for (const [index, segment] of segments.entries()) {
      at += `/${segment}`;
      const info = await NodeFSP.lstat(at).catch(() => undefined);
      if (!(index === segments.length - 1 ? info?.isFile() : info?.isDirectory())) return false;
    }
    return true;
  };

  // Capture call counts before running the reference check.
  const strayLstats = calls(NodeFS.lstatSync, `${projects}/stray.txt`);
  const strayStats = calls(NodeFSP.stat, `${projects}/stray.txt`);
  const fileLstats = calls(NodeFS.lstatSync, `${projects}/direct/memory/`);
  const directReaddir = calls(NodeFSP.readdir, `${projects}/direct/memory`);

  // Non-directory entries in `projects/` were skipped without probing `<file>/memory`.
  expect(strayLstats).toBe(0);
  expect(strayStats).toBe(0);
  // No per-file lstat inside `memory/`.
  expect(fileLstats).toBe(0);
  // Shared real `direct/memory` walked once even though reached via `direct`, `sym-mem`, and `projects-link`.
  expect(directReaddir).toBe(1);
  expect(calls(NodeFS.readdirSync, `${projects}/direct/memory/sub`)).toBe(1);
  expect(calls(NodeFS.readdirSync, `${external}/sub-target`)).toBe(1);

  // Verify exact isDirect values and parity with reference directFrom.
  expect(await files!.isDirect?.("~/.claude/projects/direct/memory/MEMORY.md")).toBe(true);
  expect(await files!.isDirect?.("~/.claude/projects/direct/memory/sub/note.md")).toBe(true);
  expect(await files!.isDirect?.("~/.claude/projects/direct/memory/link.md")).toBe(false);
  expect(await files!.isDirect?.("~/.claude/projects/direct/memory/sym-sub/inner.md")).toBe(false);
  expect(await files!.isDirect?.("~/.claude/projects/sym-mem/memory/MEMORY.md")).toBe(false);
  expect(await files!.isDirect?.("~/.claude/projects/sym-proj/memory/MEMORY.md")).toBe(false);
  expect(await files!.isDirect?.("~/.claude/projects/direct/a/b/memory/ok.md")).toBe(true);
  expect(await files!.isDirect?.("~/.claude/projects/multi-sym/a/b/memory/ok.md")).toBe(false);
  expect(await files!.isDirect?.("~/.claude/projects/direct/CLAUDE.md")).toBe(true);
  expect(await files!.isDirect?.("~/.claude/projects/broken-mem/CLAUDE.md")).toBe(false);
  expect(await files!.isDirect?.("~/.claude/projects-link/direct/memory/MEMORY.md")).toBe(true);
  expect(await files!.isDirect?.("~/.claude/projects-link/sym-mem/memory/MEMORY.md")).toBe(false);

  for (const path of files!.paths) {
    const disk = `${home}${path.slice(1)}`;
    const root = path.includes("/projects-link/") ? `${home}/.claude/projects-link` : projects;
    expect(await files!.isDirect?.(path), path).toBe(await directFrom(root, disk));
  }
});

it("shares reads and missing asset probes across links below different roots", async () => {
  const reads = scanReads();
  const skill = NodePath.dirname(skillFile("alpha"));
  await NodeFSP.mkdir(`${skill}/assets`);
  for (const name of ["one", "two"]) {
    await NodeFSP.mkdir(`${home}/${name}/skills`, { recursive: true });
    await NodeFSP.symlink("../../.agents/skills/alpha", `${home}/${name}/skills/link`);
    const { files } = await harnessFiles(
      sharing(name, `${name}/skills`).machine!,
      { home, env: {} },
      reads,
    );
    const prefix = `~/${name}/skills/link`;
    expect(await files!.text(`${prefix}/SKILL.md`)).toContain("alpha");
    expect(await files!.exists(`${prefix}/assets/missing`)).toBe(false);
    expect(await files!.exists(`${prefix}/absent/missing`)).toBe(false);
  }
  expect(calls(NodeFS.openSync, skillFile("alpha"))).toBe(1);
  expect(calls(NodeFS.statSync, `${skill}/assets/missing`)).toBe(1);
  expect(calls(NodeFS.statSync, `${skill}/absent/missing`)).toBe(0);
  expect(calls(NodeFS.readdirSync, `${skill}/assets`)).toBe(0);
});

it("keeps separate limits for a named source and a directory entry pointing to it", async () => {
  const text = "a".repeat(1024 * 1024 + 1);
  await NodeFSP.writeFile(skillFile("alpha"), text);
  await NodeFSP.symlink(skillFile("alpha"), `${home}/config.json`);
  const reads = scanReads();
  const named = await harnessFiles(
    sharing("config", "config.json").machine!,
    { home, env: {} },
    reads,
  );
  const dir = await harnessFiles(harnesses[0]!.machine!, { home, env: {} }, reads);
  expect(await named.files!.text("~/config.json")).toBe(text);
  expect(await dir.files!.text("~/.agents/skills/alpha/SKILL.md")).toBeUndefined();
});

it("shares nested directory listings across sources reached through relative links for one scan", async () => {
  const place = { home, env: {} };
  const shared = sharing("shared", ".agents/skills").machine!;
  const linked = sharing("linked", ".linked").machine!;
  await NodeFSP.symlink("../.agents/skills/alpha", `${home}/.linked/alpha`);
  const reads = scanReads();
  await harnessFiles(shared, place, reads);
  const { files } = await harnessFiles(linked, place, reads);
  expect(files?.paths).toContain("~/.linked/alpha/SKILL.md");
  for (const fn of [NodeFSP.readdir, NodeFSP.stat, NodeFSP.realpath])
    expect(calls(fn, `${home}/.linked/`)).toBe(0);
  await NodeFSP.writeFile(`${home}/.agents/skills/alpha/new.md`, "new");
  expect((await harnessFiles(linked, place, scanReads())).files?.paths).toContain(
    "~/.linked/alpha/new.md",
  );
});

it("keeps the policy and probes references without walking a skill's assets", async () => {
  const skill = `${home}/.agents/skills/alpha`;
  await NodeFSP.mkdir(`${skill}/agents`);
  await NodeFSP.mkdir(`${skill}/assets`);
  await NodeFSP.writeFile(`${skill}/agents/openai.yaml`, "policy");
  await NodeFSP.writeFile(`${skill}/assets/guide.md`, "guide");
  const { files } = await harnessFiles(harnesses[0]!.machine!, { home, env: {} }, scanReads());
  expect(await files!.text("~/.agents/skills/alpha/agents/openai.yaml")).toBe("policy");
  expect(await files!.exists("~/.agents/skills/alpha/assets/guide.md")).toBe(true);
  expect(calls(NodeFSP.readdir, `${skill}/assets`)).toBe(0);
  expect(calls(NodeFS.readdirSync, `${skill}/assets`)).toBe(0);
});

it("shares one reads.once instance across harnesses and caches link resolution in exists()", async () => {
  const reads = scanReads();
  const place = { home, env: {} };
  const first = await harnessFiles(harnesses[0]!.machine!, place, reads);
  const second = await harnessFiles(harnesses[1]!.machine!, place, reads);
  expect((first.files as { readonly once?: unknown }).once).toBe(reads.once);
  expect((second.files as { readonly once?: unknown }).once).toBe(reads.once);

  // exists() works before links exist, then invalidates dir cache when a linked root is loaded.
  const linkedFile = `${home}/.linked/skills/alpha/SKILL.md`;
  expect(reads.exists(linkedFile)).toBe(true);
  await harnessFiles(harnesses[2]!.machine!, place, reads);
  expect(reads.exists(linkedFile)).toBe(true);
  expect(reads.exists(`${home}/.linked/skills/alpha/missing.md`)).toBe(false);
  expect(reads.exists(`${home}/.linked/skills/${"a/".repeat(20000)}x`)).toBe(false);
  expect(reads.preReadDirs.has(`${home}/.agents/skills`)).toBe(true);
  expect(reads.preReadDirs.has(`${home}/.agents/skills/alpha`)).toBe(true);
});

it("skips hidden subdirectories below skills when stopAtSkillMd is false while keeping top-level .system", async () => {
  const skillsRoot = `${home}/.codex/skills`;
  await NodeFSP.mkdir(`${skillsRoot}/.system/img`, { recursive: true });
  await NodeFSP.writeFile(`${skillsRoot}/.system/img/SKILL.md`, "system");
  await NodeFSP.mkdir(`${skillsRoot}/alpha/.hidden/nested`, { recursive: true });
  await NodeFSP.writeFile(`${skillsRoot}/alpha/SKILL.md`, "alpha");
  await NodeFSP.writeFile(`${skillsRoot}/alpha/.hidden/nested/SKILL.md`, "hidden");
  await NodeFSP.mkdir(`${skillsRoot}/alpha/sub`, { recursive: true });
  await NodeFSP.writeFile(`${skillsRoot}/alpha/sub/SKILL.md`, "sub");

  const sources = Object.assign((place: { home: string }) => [`${place.home}/.codex/skills`], {
    stopAtSkillMd: false,
  });
  const reads = scanReads();
  const { files } = await harnessFiles(
    { home: (p) => `${p.home}/.codex`, sources, inventory: async () => [] },
    { home, env: {} },
    reads,
  );
  expect(files?.paths).toEqual([
    "~/.codex/skills/.system/img/SKILL.md",
    "~/.codex/skills/alpha/SKILL.md",
    "~/.codex/skills/alpha/sub/SKILL.md",
  ]);
  expect(calls(NodeFS.readdirSync, `${skillsRoot}/alpha/.hidden`)).toBe(0);
});
