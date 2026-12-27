import { memoryFiles, sha256 } from "@loadsheet/kit";
import { expect, it } from "vite-plus/test";
import {
  findSkills,
  hasPath,
  hasPathsWithPrefix,
  jsonMcpItems,
  pathsWithPrefix,
  readJsonc,
  skillItem,
} from "../src/inventory.ts";
import { copilotChat } from "../src/copilot-chat.ts";
import { grok } from "../src/grok.ts";
import { opencode } from "../src/opencode.ts";
import { packInventory } from "../src/pack.ts";
import { windsurf } from "../src/windsurf.ts";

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
  expect(await readJsonc(memoryFiles({ plain: '{"ok":true,"n":2}' }), "plain")).toEqual({
    ok: true,
    n: 2,
  });
  expect(await readJsonc(memoryFiles({ arr: "[1,2,3]" }), "arr")).toEqual({});
  expect(await readJsonc(memoryFiles({ bad: "{broken" }), "bad")).toEqual({});
});

it("selects just the matching prefix in the supplied order, including unsorted lists", () => {
  const paths = ["a", "foo/a", "foo/b", "foo/b", "foobar/c", "z"];
  for (const order of [paths, paths.toReversed(), []]) {
    const files = { ...memoryFiles({}), paths: order };
    for (const prefix of ["foo/", "", "a", "foo", "bar", "z", "zz"]) {
      expect(pathsWithPrefix(files, prefix)).toEqual(
        order.filter((path) => path.startsWith(prefix)),
      );
      expect(hasPathsWithPrefix(files, prefix)).toBe(order.some((path) => path.startsWith(prefix)));
      expect(hasPath(files, prefix)).toBe(order.includes(prefix));
    }
  }
});

it("finds self, nested and flat skills while skipping non-skill files and hidden folders", async () => {
  const files = memoryFiles({
    "skills/SKILL.md": "---\nname: root-skill\ndescription: Root\n---\nBody",
    "skills/flat.md": "---\nname: flat-skill\ndescription: Flat\n---\nBody",
    "skills/.hidden.md": "---\nname: hidden\ndescription: Hidden\n---\nBody",
    "skills/alpha/SKILL.md": "---\nname: alpha\ndescription: Alpha\n---\nBody",
    "skills/alpha/notes.md": "not a skill",
    "skills/alpha/nested/SKILL.md": "---\nname: nested\ndescription: Ignored\n---\nBody",
    "skills/node_modules/pkg/SKILL.md": "---\nname: nm\ndescription: Ignored\n---\nBody",
  });
  const selfFound = await findSkills(files, { dir: "skills", depth: 1, self: true });
  expect(selfFound.map((s) => s.file)).toEqual(["skills/SKILL.md", "skills/alpha/SKILL.md"]);
  const flatFound = await findSkills(files, { dir: "skills", depth: 2, flat: true });
  expect(flatFound.map((s) => s.file)).toEqual(["skills/alpha/SKILL.md", "skills/flat.md"]);
});

it("preserves item ordering and frontmatter flags across batched inventory harnesses", async () => {
  const record: Record<string, string> = {};
  for (let i = 0; i < 40; i += 1) {
    const id = String(i).padStart(2, "0");
    record[`~/.agents/skills/s-${id}/SKILL.md`] =
      `---\nname: s-${id}\ndescription: Skill ${id}\n---\nBody ${id}\n`;
    record[`~/.grok/rules/r-${id}.md`] = `Rule ${id}`;
    record[`~/.config/Code/User/prompts/p-${id}.prompt.md`] = `Prompt ${id}`;
  }
  record["~/.grok/rules/.hidden.md"] = "Hidden rule";
  record["~/.agents/skills/quiet/SKILL.md"] =
    "---\nname: quiet\ndescription: Off\nmetadata:\n  opencode/autoinvoke: false\n---\nBody";
  record["~/.agents/skills/user-only/SKILL.md"] =
    "---\nname: user-only\ndescription: User\ntriggers:\n  - user\n---\nBody";

  const files = memoryFiles(record);
  const place = { home: "/home/u", env: {} };

  const ocItems = await opencode.machine!.inventory(files, place);
  const ocSkills = ocItems.filter((i) => i.ref.kind === "skill");
  expect(ocSkills.map((i) => i.ref.name)).toEqual([
    "quiet",
    ...Array.from({ length: 40 }, (_, i) => `s-${String(i).padStart(2, "0")}`),
    "user-only",
  ]);
  expect(ocSkills.find((i) => i.ref.name === "quiet")?.modelInvocable).toBe(false);

  const wsItems = await windsurf.machine!.inventory(files, place);
  expect(wsItems.find((i) => i.ref.name === "user-only")?.modelInvocable).toBe(false);
  expect(wsItems.find((i) => i.ref.name === "s-00")?.modelInvocable).toBe(true);

  const grokItems = await grok.machine!.inventory(files, place);
  const grokRules = grokItems.filter((i) => i.ref.kind === "instructions");
  expect(grokRules.map((i) => i.path)).toContain("~/.grok/rules/.hidden.md");
  expect(grokRules).toHaveLength(41);

  const ccItems = await copilotChat.machine!.inventory(files, place);
  const promptItems = ccItems.filter((i) => i.path.endsWith(".prompt.md"));
  expect(promptItems.map((i) => i.ref.name)).toEqual(
    Array.from({ length: 40 }, (_, i) => `p-${String(i).padStart(2, "0")}`),
  );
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
