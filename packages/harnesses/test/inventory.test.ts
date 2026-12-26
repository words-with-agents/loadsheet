import { memoryFiles, sha256 } from "@loadsheet/kit";
import { expect, it } from "vite-plus/test";
import {
  findSkills,
  jsonMcpItems,
  pathsWithPrefix,
  readJsonc,
  skillItem,
} from "../src/inventory.ts";
import { packInventory } from "../src/pack.ts";

it("keeps quoted comment markers and escapes when removing comments and trailing commas", async () => {
  const config = String.raw`{
    "text": "quote \"// /* ,} */", // line
    "nested": [1, /* before a value */ {"list": ["\\", // before a bracket
    ], /* before a brace */ },],
  } // end`;
  expect(await readJsonc(memoryFiles({ config }), "config")).toEqual({
    text: 'quote "// /* ,} */',
    nested: [1, { list: ["\\"] }],
  });
});

it("selects just the matching prefix in the supplied order, including unsorted lists", () => {
  const paths = ["a", "foo/a", "foo/b", "foo/b", "foobar/c", "z"];
  for (const order of [paths, paths.toReversed(), []]) {
    const files = { ...memoryFiles({}), paths: order };
    for (const prefix of ["foo/", "", "a", "foo", "bar", "z", "zz"]) {
      expect(pathsWithPrefix(files, prefix)).toEqual(
        order.filter((path) => path.startsWith(prefix)),
      );
    }
  }
});

it("limits simultaneous reads and preserves skill order across batches and missing files", async () => {
  const paths = Array.from({ length: 68 }, (_, i) => `skills/s${i}/SKILL.md`);
  let active = 0;
  let peak = 0;
  const files = {
    ...memoryFiles({}),
    paths,
    async text(path: string) {
      if (!path.endsWith("SKILL.md") || path === paths[23]) return undefined;
      active++;
      peak = Math.max(peak, active);
      if (path === paths[0]) await Promise.resolve();
      await Promise.resolve();
      active--;
      return `# ${path}\n[doc](missing.md)`;
    },
  };
  const expected = paths.filter((path) => path !== paths[23]).map((path) => path.slice(0, -9));
  const skills = await findSkills(files, { dir: "skills", depth: 1 });
  expect(skills.map((skill) => skill.path)).toEqual(expected);
  expect(peak).toBe(32);
  peak = 0;
  const pack = await packInventory(files, { harness: "claude-code" });
  expect(pack.map((item) => item.path)).toEqual(expected);
  expect(peak).toBe(32);
  const first = skills[0]!;
  const item = await skillItem(files, "claude-code", first, { listed: 1, modelInvocable: true });
  const scan = { digest: await sha256(first.source), missingReferences: 1 };
  expect(item).toMatchObject(scan);
  expect(pack[0]).toMatchObject(scan);
});

it("keeps filtered MCP servers and their digests in source order across batches", async () => {
  const servers = Array.from({ length: 70 }, (_, i) => [`s${i}`, { command: `cmd${i}` }] as const);
  const items = await jsonMcpItems(
    "gemini",
    Object.fromEntries(servers),
    "settings",
    (name) => name !== "s31",
  );
  expect(items.map((item) => item.ref.name)).toEqual(
    servers.map(([name]) => name).filter((name) => name !== "s31"),
  );
  expect(items[31]?.digest).toBe(await sha256(JSON.stringify(servers[32]![1])));
});
