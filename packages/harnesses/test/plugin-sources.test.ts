import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { memoryFiles } from "@loadsheet/kit";
import { machineItems } from "@loadsheet/kit/node";
import { expect, it } from "vite-plus/test";
import { claudeCode, codex } from "../src/index.ts";

const skill = (name: string) => `---\nname: ${name}\ndescription: Uses ${name}.\n---\nBody`;

it("matches a complete cache for moved installs, empty versions, nested skills and policies", async () => {
  const home = await mkdtemp(join(tmpdir(), "loadsheet-plugins-"));
  const place = { home, env: {} };
  const claude = "~/.claude/plugins/cache/store";
  const cache = "~/.codex/plugins/cache/store";
  const files = {
    "~/.claude/settings.json": JSON.stringify({
      enabledPlugins: { "kit@store": true, "tea@store": true },
    }),
    "~/.claude/plugins/installed_plugins.json": JSON.stringify({
      plugins: {
        "kit@store": [
          { scope: "user", installPath: "/old/.claude/plugins/cache/store/kit/missing" },
          { scope: "managed", installPath: "/old/.claude/plugins/cache/store/kit/2" },
        ],
        "tea@store": [{ scope: "user", installPath: "/old/.claude/plugins/cache/store/tea/1" }],
        "off@store": [{ scope: "user", installPath: "/old/.claude/plugins/cache/store/off/1" }],
      },
    }),
    [`${claude}/tea/1/.claude-plugin/plugin.json`]: '{"name":"brew"}',
    [`${claude}/tea/1/commands/make.md`]: skill("make"),
    [`${claude}/tea/1/agents/tea.md`]: skill("tea"),
    [`${claude}/tea/1/.mcp.json`]: '{"mcpServers":{"leaves":{}}}',
    [`${claude}/kit/2/skills/main/SKILL.md`]: skill("main"),
    [`${claude}/kit/2/skills/main/sub/SKILL.md`]: skill("sub"),
    [`${claude}/off/1/skills/off/SKILL.md`]: skill("off"),
    "~/.codex/config.toml": '[plugins."kit@store"]\nenabled = true\n',
    [`${cache}/kit/2/skills/old/SKILL.md`]: skill("old"),
    [`${cache}/kit/10/.codex-plugin/plugin.json`]:
      '{"name":"custom","skills":["./skills","./extras"]}',
    [`${cache}/kit/10/extras/test/SKILL.md`]: skill("test"),
    [`${cache}/kit/10/skills/new/SKILL.md`]: skill("new"),
    [`${cache}/kit/10/skills/new/agents/openai.yaml`]:
      "policy:\n  allow_implicit_invocation: false\n",
    [`${cache}/off/1/skills/off/SKILL.md`]: skill("off"),
    "~/.agents/skills/parent/SKILL.md": skill("parent"),
    "~/.agents/skills/parent/sub/SKILL.md": skill("child"),
  };
  try {
    await mkdir(join(home, ".codex/plugins/cache/store/kit/local"), { recursive: true });
    for (const [path, text] of Object.entries(files)) {
      const file = join(home, path.slice(2));
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, text);
    }
    for (const harness of [claudeCode, codex]) {
      const sources = harness === codex ? ["~/.codex/", "~/.agents/"] : ["~/.claude/"];
      const complete = Object.entries(files).filter(([path]) =>
        sources.some((prefix) => path.startsWith(prefix)),
      );
      const expected = await harness.machine!.inventory(
        memoryFiles(Object.fromEntries(complete)),
        place,
      );
      expect(expected.length).toBeGreaterThan(0);
      expect(await machineItems([harness], place)).toEqual(expected);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("reads Claude plugin manifests concurrently and keeps plugin order", async () => {
  const keys = ["first", "second"];
  const files = memoryFiles({
    "~/.claude/settings.json": JSON.stringify({
      enabledPlugins: { "first@store": true, "second@store": true },
    }),
    "~/.claude/plugins/installed_plugins.json": JSON.stringify({
      plugins: Object.fromEntries(
        keys.map((key) => [
          `${key}@store`,
          [{ scope: "user", installPath: `/old/.claude/plugins/cache/store/${key}/1` }],
        ]),
      ),
    }),
    ...Object.fromEntries(
      keys.map((key) => [
        `~/.claude/plugins/cache/store/${key}/1/skills/main/SKILL.md`,
        skill("main"),
      ]),
    ),
  });
  const manifests: string[] = [];
  const items = await claudeCode.machine!.inventory({
    ...files,
    async text(path) {
      if (path.endsWith("/plugin.json")) {
        if (path.includes("/first/")) await new Promise((resolve) => setTimeout(resolve, 5));
        manifests.push(path);
      }
      return files.text(path);
    },
  });
  expect(manifests[0]).toContain("/second/");
  expect(items.map((item) => item.pack)).toEqual(keys);
});
