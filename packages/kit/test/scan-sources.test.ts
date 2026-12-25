import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Item } from "@loadsheet/schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { defineHarness, once, type Harness } from "../src/index.ts";
import { machineItems, scanMachine } from "../src/node/index.ts";

// The disk calls a scan makes are counted, not timed: the real ones still run.
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof NodeFSP>();
  return { ...actual, readdir: vi.fn(actual.readdir), readFile: vi.fn(actual.readFile) };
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
  vi.mocked(NodeFSP.readFile).mockClear();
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
  expect(calls(NodeFSP.readdir, `${home}/.agents/skills`)).toBe(1 + SKILLS.length);
  expect(calls(NodeFSP.readdir, `${home}/.linked`)).toBe(0);
  expect(calls(NodeFSP.readFile, home)).toBe(SKILLS.length);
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
  expect(calls(NodeFSP.readFile, `${home}/.agents/skills`)).toBe(SKILLS.length);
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
  expect(calls(NodeFSP.readFile, home)).toBe(2 * SKILLS.length + 1);
});

it.skipIf(process.getuid?.() === 0)(
  "leaves out a file it cannot read, for every harness, after one try",
  async () => {
    await NodeFSP.chmod(skillFile("beta"), 0o000);
    const items = await machineItems(harnesses, { home, env: {} });
    for (const { id } of harnesses) expect(digests(items, id)).toEqual(["alpha v1", "gamma v1"]);
    expect(calls(NodeFSP.readFile, home)).toBe(SKILLS.length);
  },
);
