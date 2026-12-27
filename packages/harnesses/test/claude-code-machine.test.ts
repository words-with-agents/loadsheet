import { findCanary } from "@loadsheet/fixtures";
import { memoryFiles, sha256, type Files } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import { claudeCode } from "../src/index.ts";
import { claudeMemoryItems, looksDated } from "../src/claude-code-memory.ts";

const machine = claudeCode.machine!;

it("keeps projects and nested subagent workflows but skips memory and tool results", () => {
  const { shouldDescend } = machine.transcripts;
  expect(shouldDescend("memory", 0)).toBe(true);
  expect(shouldDescend("memory", 1)).toBe(false);
  expect(shouldDescend("session", 1)).toBe(true);
  expect(shouldDescend("tool-results", 2)).toBe(false);
  expect(shouldDescend("subagents", 2)).toBe(true);
  expect(shouldDescend("workflows", 3)).toBe(true);
});

const SECRETS = ["sekrit", "jo@example.com", "/home/jo"];

const skill = (name: string, description: string, extra = "") =>
  `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nBody of ${name}.\n`;

const PLUGIN = "~/.claude/plugins/cache/market/kit/1.0.0";

const home = {
  "~/.claude.json": JSON.stringify({
    oauthAccount: { emailAddress: "jo@example.com" },
    mcpServers: {
      github: { command: "gh-mcp", env: { GITHUB_TOKEN: "sekrit-1" } },
      "my.server": {
        type: "http",
        url: "https://mcp.example.com",
        headers: { Authorization: "Bearer sekrit-2" },
      },
    },
    projects: { "/home/jo/app": { mcpServers: { local: { command: "x" } } } },
  }),
  "~/.agents/.skill-lock.json": JSON.stringify({
    version: 3,
    skills: { beta: { source: "acme/skills", sourceType: "github" } },
  }),
  "~/.claude/CLAUDE.md": "# Mine\n",
  "~/.claude/rules/team/style.md": "Be brief.",
  "~/.claude/settings.json": JSON.stringify({
    enabledPlugins: { "kit@market": true, "off@market": false },
    skillOverrides: { quiet: "name-only", gone: "off" },
  }),
  "~/.claude/skills/.fleetrc-manifest.json": JSON.stringify({
    version: 1,
    links: {
      alpha: { target: "/home/jo/.claude/skills/alpha", kind: "skill", source: "onmax-skills" },
    },
  }),
  "~/.claude/skills/alpha/SKILL.md": skill("alpha", "Does alpha."),
  "~/.claude/skills/beta/SKILL.md": skill("beta", "Does beta."),
  "~/.claude/skills/gone/SKILL.md": skill("gone", "Hidden."),
  "~/.claude/skills/quiet/SKILL.md": skill("quiet", "Listed by name."),
  "~/.claude/commands/git/push.md": "---\ndescription: Pushes.\n---\nSteps.",
  "~/.claude/agents/rev.md": skill("reviewer", "Reviews.", "tools: Read, Grep\n"),
  "~/.claude/plugins/installed_plugins.json": JSON.stringify({
    version: 2,
    plugins: {
      "kit@market": [
        { scope: "user", installPath: "/home/jo/.claude/plugins/cache/market/kit/1.0.0" },
      ],
      "off@market": [
        { scope: "user", installPath: "/home/jo/.claude/plugins/cache/market/off/1.0.0" },
      ],
    },
  }),
  [`${PLUGIN}/.claude-plugin/plugin.json`]: JSON.stringify({
    name: "kit",
    mcpServers: { db: { command: "db-mcp", env: { DB_PASSWORD: "sekrit-3" } } },
  }),
  [`${PLUGIN}/.mcp.json`]: JSON.stringify({
    mcpServers: { web: { url: "https://w", headers: { Cookie: "sekrit-4" } } },
  }),
  [`${PLUGIN}/skills/how/SKILL.md`]: skill("how", "Explains."),
  [`${PLUGIN}/agents/helper.md`]: skill("helper", "Helps."),
  "~/.claude/plugins/cache/market/off/1.0.0/skills/off/SKILL.md": skill("off", "Disabled plugin."),
};

const summary = async (record: Record<string, string>) =>
  (await machine.inventory(memoryFiles(record))).map(
    ({ id, scope, managedBy, pack, path, chars, modelInvocable }) => ({
      id,
      scope,
      managedBy,
      ...(pack === undefined ? {} : { pack }),
      path,
      listed: chars.listed,
      modelInvocable,
    }),
  );

describe("Claude Code machine inventory", () => {
  it("bounds concurrent reads and keeps path order when later skills finish first", async () => {
    const names = Array.from({ length: 70 }, (_, i) => `s${String(i).padStart(2, "0")}`);
    const files = memoryFiles(
      Object.fromEntries(
        names.map((name) => [`~/.claude/skills/${name}/SKILL.md`, skill(name, name)]),
      ),
    );
    let active = 0;
    let peak = 0;
    const items = await machine.inventory({
      ...files,
      async text(path) {
        active += 1;
        peak = Math.max(peak, active);
        if (path === files.paths[0]) await new Promise((resolve) => setTimeout(resolve, 5));
        const text = await files.text(path);
        active -= 1;
        return text;
      },
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(32);
    expect(items.map((item) => item.ref.name)).toEqual(names);
  });

  it("batches CLAUDE.md and rules/*.md reads concurrently and keeps path order", async () => {
    const ruleNames = Array.from({ length: 45 }, (_, i) => `r${String(i).padStart(2, "0")}.md`);
    const files = memoryFiles({
      "~/.claude/CLAUDE.md": "# Root\n",
      ...Object.fromEntries(
        ruleNames.map((name) => [`~/.claude/rules/${name}`, `# Rule ${name}\n`]),
      ),
      "~/.claude/rules/ignore.txt": "not markdown",
    });
    let active = 0;
    let peak = 0;
    const items = await machine.inventory({
      ...files,
      async text(path) {
        if (!path.endsWith(".md")) return files.text(path);
        active += 1;
        peak = Math.max(peak, active);
        if (path === "~/.claude/CLAUDE.md" || path.endsWith("r00.md"))
          await new Promise((resolve) => setTimeout(resolve, 5));
        const text = await files.text(path);
        active -= 1;
        return text;
      },
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(32);
    expect(items.map((item) => item.id)).toEqual([
      "instructions:CLAUDE.md",
      ...ruleNames.map((name) => `instructions:rules/${name}`),
    ]);
  });

  it("preserves MCP server order across more than one mapInventory batch", async () => {
    const names = Array.from({ length: 40 }, (_, i) => `srv-${String(i).padStart(2, "0")}`);
    const mcpServers = Object.fromEntries(
      names.map((name) => [name, { command: "npx", args: [name] }]),
    );
    const items = await machine.inventory(
      memoryFiles({ "~/.claude.json": JSON.stringify({ mcpServers }) }),
    );
    expect(items.map((item) => item.id)).toEqual(names.map((name) => `mcp:${name}`));
  });

  it("finds the user's instructions, skills, commands, subagents, plugins and MCP servers", async () => {
    expect(await summary(home)).toEqual([
      {
        id: "instructions:CLAUDE.md",
        scope: "user",
        managedBy: "hand",
        path: "~/.claude/CLAUDE.md",
        listed: 7,
        modelInvocable: true,
      },
      {
        id: "instructions:rules/team/style.md",
        scope: "user",
        managedBy: "hand",
        path: "~/.claude/rules/team/style.md",
        listed: 9,
        modelInvocable: true,
      },
      {
        id: "skill:alpha",
        scope: "user",
        managedBy: "fleetrc",
        pack: "onmax-skills",
        path: "~/.claude/skills/alpha",
        listed: "- alpha: Does alpha.\n".length,
        modelInvocable: true,
      },
      {
        id: "skill:beta",
        scope: "user",
        managedBy: "skills",
        pack: "acme/skills",
        path: "~/.claude/skills/beta",
        listed: "- beta: Does beta.\n".length,
        modelInvocable: true,
      },
      {
        id: "skill:gone",
        scope: "user",
        managedBy: "hand",
        path: "~/.claude/skills/gone",
        listed: 0,
        modelInvocable: false,
      },
      {
        id: "skill:quiet",
        scope: "user",
        managedBy: "hand",
        path: "~/.claude/skills/quiet",
        listed: "- quiet\n".length,
        modelInvocable: true,
      },
      {
        id: "skill:git:push",
        scope: "user",
        managedBy: "hand",
        path: "~/.claude/commands/git/push.md",
        listed: "- git:push: Pushes.\n".length,
        modelInvocable: true,
      },
      {
        id: "subagent:reviewer",
        scope: "user",
        managedBy: "hand",
        path: "~/.claude/agents/rev.md",
        listed: "- reviewer: Reviews. (Tools: Read, Grep)\n".length,
        modelInvocable: true,
      },
      {
        id: "subagent:kit:helper",
        scope: "plugin",
        managedBy: "plugin",
        pack: "kit",
        path: `${PLUGIN}/agents/helper.md`,
        listed: "- kit:helper: Helps. (Tools: All tools)\n".length,
        modelInvocable: true,
      },
      {
        id: "skill:kit:how",
        scope: "plugin",
        managedBy: "plugin",
        pack: "kit",
        path: `${PLUGIN}/skills/how`,
        listed: "- kit:how: Explains.\n".length,
        modelInvocable: true,
      },
      {
        id: "mcp:plugin_kit_web",
        scope: "plugin",
        managedBy: "plugin",
        pack: "kit",
        path: `${PLUGIN}/.mcp.json`,
        listed: 0,
        modelInvocable: true,
      },
      {
        id: "mcp:plugin_kit_db",
        scope: "plugin",
        managedBy: "plugin",
        pack: "kit",
        path: `${PLUGIN}/.claude-plugin/plugin.json`,
        listed: 0,
        modelInvocable: true,
      },
      {
        id: "mcp:github",
        scope: "user",
        managedBy: "hand",
        path: "~/.claude.json",
        listed: 0,
        modelInvocable: true,
      },
      {
        id: "mcp:my_server",
        scope: "user",
        managedBy: "hand",
        path: "~/.claude.json",
        listed: 0,
        modelInvocable: true,
      },
    ]);
  });

  it("puts no secret, account or absolute home path in an Item", async () => {
    const items = await machine.inventory(memoryFiles(home));
    expect(findCanary(items, SECRETS)).toEqual([]);
  });

  it("gives skills and subagents the description the harness lists, and nothing else one", async () => {
    const items = await machine.inventory(memoryFiles(home));
    const described = items.filter((item) => item.description !== undefined);
    expect(described.length).toBeGreaterThan(0);
    expect(described.every((item) => /^(skill|subagent):/u.test(item.id))).toBe(true);
  });

  it("digests an MCP server's config without its secrets", async () => {
    const digest = async (token: string) => {
      const items = await machine.inventory(
        memoryFiles({
          "~/.claude.json": JSON.stringify({
            mcpServers: { github: { command: "gh-mcp", env: { GITHUB_TOKEN: token } } },
          }),
        }),
      );
      return items[0]?.digest;
    };
    expect(await digest("sekrit-1")).toBe(await digest("sekrit-5"));
    expect(await digest("sekrit-1")).toBe(await sha256(JSON.stringify({ command: "gh-mcp" })));
  });

  it("drops every skill override when one value is unknown, as Claude Code does", async () => {
    const settings = JSON.stringify({ skillOverrides: { quiet: "name-only", gone: "hidden" } });
    const items = await summary({ ...home, "~/.claude/settings.json": settings });
    expect(items.find((item) => item.id === "skill:quiet")?.listed).toBe(
      "- quiet: Listed by name.\n".length,
    );
    expect(items.find((item) => item.id === "skill:gone")?.modelInvocable).toBe(true);
    // No plugin is enabled without settings.
    expect(items.some((item) => item.scope === "plugin")).toBe(false);
  });

  it("keeps an installer's source out of pack unless it is an identifier", async () => {
    const lock = (skills: Record<string, object>) =>
      summary({
        ...home,
        "~/.claude/skills/.fleetrc-manifest.json": JSON.stringify({ version: 1, links: {} }),
        "~/.agents/.skill-lock.json": JSON.stringify({ version: 3, skills }),
      });
    const pack = (items: Awaited<ReturnType<typeof summary>>, id: string) => {
      const { managedBy, pack } = items.find((item) => item.id === id)!;
      return { managedBy, pack };
    };
    const skills = await lock({
      alpha: { source: "/home/jo/src/alpha", sourceType: "local" },
      // A local folder can look like owner/repo; only its type tells.
      beta: { source: "client/private-skills", sourceType: "local" },
      gone: { source: "https://jo:sekrit@git.example.com/x.git", sourceType: "git" },
      quiet: { source: "work/../private", sourceType: "github" },
    });
    for (const id of ["skill:alpha", "skill:beta", "skill:gone", "skill:quiet"]) {
      expect(pack(skills, id)).toEqual({ managedBy: "skills", pack: undefined });
    }
    // Only a type the skills CLI writes for a fetched source says the source is not a path.
    for (const sourceType of [undefined, "", "folder"]) {
      const untyped = await lock({ alpha: { source: "client/private-skills", sourceType } });
      expect(pack(untyped, "skill:alpha")).toEqual({ managedBy: "skills", pack: undefined });
    }
    for (const source of ["jo/agent-skills.v2", "vercel/.github"]) {
      const fetched = await lock({ alpha: { source, sourceType: "github" } });
      expect(pack(fetched, "skill:alpha")).toEqual({ managedBy: "skills", pack: source });
    }
    for (const source of ["./skills", "jo/.", "../skills"]) {
      const dotted = await lock({ alpha: { source, sourceType: "github" } });
      expect(pack(dotted, "skill:alpha")).toEqual({ managedBy: "skills", pack: undefined });
    }

    const fleetrc = async (source: string) =>
      pack(
        await summary({
          ...home,
          "~/.claude/skills/.fleetrc-manifest.json": JSON.stringify({
            version: 1,
            links: { alpha: { source } },
          }),
        }),
        "skill:alpha",
      );
    for (const source of ["~/src/skills", "client/private-skills", "C:\\Users\\jo\\skills", ".."]) {
      expect(await fleetrc(source)).toEqual({ managedBy: "fleetrc", pack: undefined });
    }
    expect(await fleetrc("mine")).toEqual({ managedBy: "fleetrc", pack: "mine" });
  });

  it("names a skill by its frontmatter name, and finds its installer by its folder", async () => {
    const items = await summary({
      ...home,
      "~/.claude/skills/deploy-staging/SKILL.md": skill("deploy", "Deploys."),
      "~/.claude/skills/.fleetrc-manifest.json": JSON.stringify({
        version: 1,
        links: { "deploy-staging": { source: "mine" } },
      }),
    });
    expect(items.find((item) => item.path === "~/.claude/skills/deploy-staging")).toMatchObject({
      id: "skill:deploy",
      managedBy: "fleetrc",
      pack: "mine",
      listed: "- deploy: Deploys.\n".length,
    });
  });

  it("names a skill by its folder when Claude Code refuses its frontmatter name", async () => {
    const items = await summary({
      ...home,
      "~/.claude/skills/deploy/SKILL.md": skill('"deploy  staging"', "Deploys."),
      "~/.claude/skills/ship/SKILL.md": skill("ship\u200bit", "Ships."),
      "~/.claude/skills/review/SKILL.md": skill("code review", "Reviews."),
    });
    const ids = (folder: string) =>
      items.filter((item) => item.path === `~/.claude/skills/${folder}`).map((item) => item.id);
    expect(ids("deploy")).toEqual(["skill:deploy"]);
    expect(ids("ship")).toEqual(["skill:ship"]);
    expect(ids("review")).toEqual(["skill:code review"]);
  });

  it("namespaces an installed plugin without a manifest by its installed name", async () => {
    const bare = "~/.claude/plugins/cache/market/bare/2.0.0";
    const items = await summary({
      ...home,
      "~/.claude/settings.json": JSON.stringify({ enabledPlugins: { "bare@market": true } }),
      "~/.claude/plugins/installed_plugins.json": JSON.stringify({
        version: 2,
        plugins: {
          "bare@market": [
            { scope: "user", installPath: "/home/jo/.claude/plugins/cache/market/bare/2.0.0" },
          ],
        },
      }),
      [`${bare}/skills/how/SKILL.md`]: skill("how", "Explains."),
      // A frontmatter name Claude Code refuses gives way to the folder in a plugin too.
      [`${bare}/skills/deploy/SKILL.md`]: skill('"deploy  staging"', "Deploys."),
      [`${bare}/commands/go.md`]: "---\ndescription: Goes.\n---\nSteps.",
      [`${bare}/agents/helper.md`]: skill("helper", "Helps."),
    });
    expect(
      items.filter((item) => item.scope === "plugin").map((item) => `${item.id} ${item.pack}`),
    ).toEqual(
      ["subagent:bare:helper", "skill:bare:go", "skill:bare:deploy", "skill:bare:how"].map(
        (id) => `${id} bare`,
      ),
    );
  });

  it("applies the skills CLI's lock to skill folders only", async () => {
    const items = await summary({
      ...home,
      "~/.claude/commands/beta.md": "---\ndescription: A command.\n---\nSteps.",
      "~/.claude/agents/.fleetrc-manifest.json": JSON.stringify({
        version: 1,
        links: { rev: { source: "mine" } },
      }),
    });
    const managed = (path: string) => {
      const { managedBy, pack } = items.find((item) => item.path === path)!;
      return { managedBy, pack };
    };
    expect(managed("~/.claude/skills/beta")).toEqual({ managedBy: "skills", pack: "acme/skills" });
    expect(managed("~/.claude/commands/beta.md")).toEqual({ managedBy: "hand", pack: undefined });
    expect(managed("~/.claude/agents/rev.md")).toEqual({ managedBy: "fleetrc", pack: "mine" });
  });

  it("prefers the skills CLI's XDG lock", async () => {
    const items = await summary({
      ...home,
      "~/.local/state/skills/.skill-lock.json": JSON.stringify({
        version: 3,
        skills: { beta: { source: "other/repo", sourceType: "github" } },
      }),
    });
    expect(items.find((item) => item.id === "skill:beta")?.pack).toBe("other/repo");
  });
});

describe("Claude Code machine places", () => {
  const place = (env: Record<string, string>) => ({ home: "/home/jo", env });

  it("reads ~/.claude and ~/.claude.json by default", () => {
    expect(machine.home(place({}))).toBe("/home/jo/.claude");
    expect(machine.roots(place({}))).toEqual(["/home/jo/.claude/projects"]);
    expect(machine.sources(place({}))).toEqual([
      "/home/jo/.claude/CLAUDE.md",
      "/home/jo/.claude/rules",
      "/home/jo/.claude/skills",
      "/home/jo/.claude/commands",
      "/home/jo/.claude/agents",
      "/home/jo/.claude/settings.json",
      "/home/jo/.claude/plugins/installed_plugins.json",
      "/home/jo/.claude/projects/*/memory",
      "/home/jo/.claude.json",
      "/home/jo/.agents/.skill-lock.json",
    ]);
  });

  it("follows CLAUDE_CONFIG_DIR, its .claude.json included, and XDG_STATE_HOME", () => {
    const env = { CLAUDE_CONFIG_DIR: "~/work-claude/", XDG_STATE_HOME: "/home/jo/.state" };
    expect(machine.home(place(env))).toBe("/home/jo/work-claude");
    expect(machine.roots(place(env))).toEqual(["/home/jo/work-claude/projects"]);
    const sources = machine.sources(place(env));
    expect(sources).toContain("/home/jo/work-claude/.claude.json");
    expect(sources).toContain("/home/jo/work-claude/skills");
    expect(sources).toContain("/home/jo/.state/skills/.skill-lock.json");
    expect(sources).not.toContain("/home/jo/.claude.json");
    expect(machine.home(place({ CLAUDE_CONFIG_DIR: "alt" }))).toBe("/home/jo/alt");
    expect(machine.home(place({ CLAUDE_CONFIG_DIR: "/srv/claude" }))).toBe("/srv/claude");
  });

  it("inventories a CLAUDE_CONFIG_DIR keyed under the home directory", async () => {
    const items = await summary({
      "~/work-claude/settings.json": "{}",
      "~/work-claude/.claude.json": JSON.stringify({ mcpServers: { a: { command: "a" } } }),
      "~/.claude.json": JSON.stringify({ mcpServers: { b: { command: "b" } } }),
      "~/work-claude/skills/x/SKILL.md": skill("x", "X."),
    });
    expect(items.map((item) => `${item.id} ${item.path}`)).toEqual([
      "skill:x ~/work-claude/skills/x",
      "mcp:a ~/work-claude/.claude.json",
    ]);
  });
});

describe("Claude Code context window", () => {
  const window = machine.contextWindow!;

  it("is 1M when the settings' model ends in [1m], and 200k otherwise", async () => {
    const files = (model?: string) =>
      memoryFiles({
        "~/.claude/settings.json": JSON.stringify(model === undefined ? {} : { model }),
      });
    expect(await window(files("opus[1m]"))).toBe(1_000_000);
    expect(await window(files("claude-sonnet-4-5[1M]"))).toBe(1_000_000);
    expect(await window(files("opus"))).toBe(200_000);
    expect(await window(files())).toBe(200_000);
  });

  it("says nothing when there is no Claude Code config", async () => {
    expect(await window(memoryFiles({}))).toBeUndefined();
  });
});

describe("Claude Code's session ids", () => {
  it("names a main transcript by its session, and a subagent's by its path under the session", () => {
    const projects = "/home/jo/.claude/projects/-home-jo-app";
    const session = "1f2e3d4c-aaaa-bbbb-cccc-0123456789ab";
    expect(machine.sessionId!(`${projects}/${session}.jsonl`)).toBe(session);
    expect(machine.sessionId!(`${projects}/${session}/subagents/agent-a1.jsonl`)).toBe(
      `${session}/subagents/agent-a1.jsonl`,
    );
    expect(machine.sessionId!(`${projects}/${session}/subagents/workflows/w/agent-b.jsonl`)).toBe(
      `${session}/subagents/workflows/w/agent-b.jsonl`,
    );
    expect(machine.sessionId!(`${projects}/${session}/notes.txt`)).toBeUndefined();

    // Edge cases: relative paths, repeated /subagents/, empty stems, compressed files, double slashes.
    expect(machine.sessionId!(`${session}.jsonl`)).toBe(session);
    expect(machine.sessionId!(`${session}/subagents/agent-a1.jsonl`)).toBe(
      `${session}/subagents/agent-a1.jsonl`,
    );
    expect(machine.sessionId!("/a/subagents/b/subagents/c.jsonl")).toBe(
      "a/subagents/b/subagents/c.jsonl",
    );
    expect(machine.sessionId!("/subagents/a/subagents/b.jsonl")).toBe("a/subagents/b.jsonl");
    expect(machine.sessionId!("/subagents/agent-a1.jsonl")).toBe("agent-a1");
    expect(machine.sessionId!("subagents/agent-a1.jsonl")).toBe("agent-a1");
    expect(machine.sessionId!("/a//subagents/x.jsonl")).toBe("x");
    expect(machine.sessionId!("/a/subagents/b/subagents/.jsonl")).toBe(
      "a/subagents/b/subagents/.jsonl",
    );
    expect(machine.sessionId!("/a/subagents/.jsonl")).toBeUndefined();
    expect(machine.sessionId!(".jsonl")).toBeUndefined();
    expect(machine.sessionId!("/a/.jsonl")).toBeUndefined();
    expect(machine.sessionId!("")).toBeUndefined();
    expect(machine.sessionId!(`${projects}/${session}.jsonl.zst`)).toBeUndefined();
  });

  it("maps subagent transcript paths back to their parent transcript", () => {
    const parentPath = (path: string) => machine.transcripts!.parent!.path(path);
    const projects = "/home/jo/.claude/projects/-home-jo-app";
    const session = "1f2e3d4c-aaaa-bbbb-cccc-0123456789ab";

    expect(parentPath(`${projects}/${session}/subagents/agent-a1.jsonl`)).toBe(
      `${projects}/${session}.jsonl`,
    );
    expect(parentPath(`${projects}/${session}/subagents/agent-a1.jsonl.zst`)).toBe(
      `${projects}/${session}.jsonl`,
    );
    expect(
      parentPath(`C:\\Users\\jo\\.claude\\projects\\p\\${session}\\subagents\\agent-a1.jsonl`),
    ).toBe(`C:\\Users\\jo\\.claude\\projects\\p\\${session}.jsonl`);
    expect(parentPath(`C:\\p\\${session}\\subagents\\agent-a1.jsonl.zst`)).toBe(
      `C:\\p\\${session}.jsonl`,
    );
    expect(parentPath(`/a/${session}\\subagents/agent-a1.jsonl`)).toBe(`/a/${session}.jsonl`);
    expect(parentPath(`/a/${session}/subagents\\agent-a1.jsonl`)).toBe(`/a/${session}.jsonl`);
    expect(parentPath("/subagents/agent-x.jsonl")).toBe(".jsonl");

    // Non-matching paths.
    expect(parentPath(`${projects}/${session}.jsonl`)).toBeUndefined();
    expect(parentPath("subagents/agent-a1.jsonl")).toBeUndefined();
    expect(parentPath(`${projects}/${session}/subagents/agent-.jsonl`)).toBeUndefined();
    expect(parentPath(`${projects}/${session}/subagents/other.jsonl`)).toBeUndefined();
    expect(
      parentPath(`${projects}/${session}/subagents/workflows/w/agent-b.jsonl`),
    ).toBeUndefined();
    expect(parentPath(`${projects}/${session}/subagents/agent-a\\b.jsonl`)).toBeUndefined();
    expect(parentPath(`${projects}/${session}/subagents/agent-a1.txt`)).toBeUndefined();
    expect(parentPath("")).toBeUndefined();
  });
});

describe("Claude Code auto memory", () => {
  it("limits memory to the configured projects, keeping other roots when no config is given", async () => {
    const files = memoryFiles({
      "a/projects/first/memory/MEMORY.md": "one",
      "b/projects/second/memory/MEMORY.md": "two",
      "b/projects/third/memory/MEMORY.md": "three",
      "b/projects-old/old/memory/MEMORY.md": "old",
      "c/projects/last/memory/MEMORY.md": "four",
    });
    const all = await claudeMemoryItems(files, undefined, undefined);
    expect(all.map((item) => item.id)).toEqual([
      "memory:first",
      "memory:second",
      "memory:third",
      "memory:last",
    ]);
    expect(await claudeMemoryItems(files, "b", undefined)).toEqual(all.slice(1, 3));
    const reversed = { ...files, paths: [...files.paths].reverse() };
    expect(await claudeMemoryItems(reversed, "b", undefined)).toEqual(all.slice(1, 3).reverse());
  });

  const DAY = 86_400_000;
  const place = (env: Record<string, string | undefined> = {}) => ({ home: "/home/jo", env });
  const memory = "~/.claude/projects/-home-jo-work-app/memory";
  const note = (body: string) => `---\nname: a note\nmodified: 2026-01-02\n---\n${body}\n`;
  /** Files with modification times, `age` days ago for each path it names and now for the rest. */
  const withTimes = (record: Record<string, string>, age: Record<string, number>): Files => ({
    ...memoryFiles(record),
    modified: async (path) => (path in record ? Date.now() - (age[path] ?? 0) * DAY : undefined),
  });
  const home = {
    "~/.claude/settings.json": "{}",
    [`${memory}/MEMORY.md`]:
      "- [Waiting](old-pr.md)\n- [Tabs](old-plain.md)\n- [Open](fresh-pr.md)\n",
    [`${memory}/old-pr.md`]: note("sekrit: waiting on PR #41 for the release"),
    [`${memory}/old-plain.md`]: note("sekrit: likes tabs over spaces"),
    [`${memory}/fresh-pr.md`]: note("sekrit: pull/9 is open"),
    [`${memory}/archive/older.md`]: note("sekrit: PR #3"),
    "~/.claude/projects/-home-jo-no-index/memory/lost.md": note("sekrit: PR #7"),
    "~/.claude/projects/-srv-repo/memory/MEMORY.md": "- one\n",
  };
  const ages = { [`${memory}/old-pr.md`]: 40, [`${memory}/old-plain.md`]: 40 };
  const memories = async (record: Record<string, string>, env?: Record<string, string>) =>
    (await machine.inventory(withTimes(record, ages), place(env))).filter(
      (item) => item.ref.kind === "memory",
    );

  it("makes one item per project memory folder with an index, from counts alone", async () => {
    const items = await memories(home);
    expect(items.map((item) => [item.id, item.path, item.memory])).toEqual([
      [
        "memory:~-work-app",
        "~/.claude/projects/~-work-app/memory/MEMORY.md",
        {
          lines: 3,
          bytes: 68,
          files: 4,
          stale: 1,
          folderDigest: await sha256("-home-jo-work-app"),
          modified: new Date().toISOString().slice(0, 10),
        },
      ],
      [
        "memory:-srv-repo",
        "~/.claude/projects/-srv-repo/memory/MEMORY.md",
        {
          lines: 1,
          bytes: 6,
          files: 1,
          stale: 0,
          folderDigest: await sha256("-srv-repo"),
          modified: new Date().toISOString().slice(0, 10),
        },
      ],
    ]);
    expect(items[0]!.chars).toEqual({ listed: 68, body: 68 });
    expect(findCanary(items, ["sekrit", "/home/jo", "-home-jo"])).toEqual([]);
  });

  it.each([
    ["Always create a branch before editing", false],
    ["Work happens on the release branch, never main", false],
    ["Waiting on feat/usage-memory to land", true],
    ["Blocked on PR 41", true],
    ["Shipped 2026-01-02", true],
  ])("reads %j as dated: %s", (text, dated) => {
    expect(looksDated(note(text))).toBe(dated);
  });

  it.each([
    ["name: Branch policy\ndescription: Branch conventions\n", true],
    ['"type": "project" # In progress\r\n', true],
    ['type: "feedback" # Standing guidance\r\n', false],
    ["type:\n  feedback\n", false],
    ["type: >-\n  reference\n", false],
    ["type: user\n", false],
    ["type: unknown\n", false],
    ["{ type: feedback }\n", false],
    ["  type: feedback\n", false],
    ["description: Branch conventions\n  type: feedback\n", false],
    ['description: Branch conventions\n  "type": feedback\n', false],
    ["description: >-\n  Branch conventions\n", false],
  ])(
    "uses frontmatter %j to decide whether dated notes can be archived: %s",
    (header, eligible) => {
      expect(looksDated(`---\n${header}---\nWaiting on PR #41\n`)).toBe(eligible);
    },
  );

  it("judges a memory by its text after the frontmatter, whose date every memory has", async () => {
    const record = { ...home, [`${memory}/old-pr.md`]: note("likes tabs") };
    expect((await memories(record))[0]!.memory!.stale).toBe(0);
  });

  it("does not count a misplaced type key as stale guidance", async () => {
    const record = {
      ...home,
      [`${memory}/old-plain.md`]:
        "---\nname: Branch policy\ndescription: Keep a branch for edits\n  type: feedback\n---\nStanding policy from PR #41\n",
    };
    expect((await memories(record))[0]!.memory!.stale).toBe(1);
  });

  it.each([
    [
      "autoMemoryEnabled is false",
      { "~/.claude/settings.json": '{"autoMemoryEnabled":false}' },
      {},
    ],
    [
      "the settings' env turns it off",
      { "~/.claude/settings.json": '{"env":{"CLAUDE_CODE_DISABLE_AUTO_MEMORY":"1"}}' },
      {},
    ],
    ["the environment turns it off", {}, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "true" }],
    [
      "settings clear the environment override",
      {
        "~/.claude/settings.json":
          '{"autoMemoryEnabled":false,"env":{"CLAUDE_CODE_DISABLE_AUTO_MEMORY":""}}',
      },
      { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" },
    ],
    [
      "autoMemoryDirectory moves it",
      { "~/.claude/settings.json": '{"autoMemoryDirectory":"~/m"}' },
      {},
    ],
  ])("reads no memory when %s", async (_, extra, env) => {
    expect(await memories({ ...home, ...extra }, env)).toEqual([]);
  });

  it.each([
    ["the environment", {}, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" }],
    [
      "the settings' env",
      {
        "~/.claude/settings.json":
          '{"autoMemoryEnabled":false,"env":{"CLAUDE_CODE_DISABLE_AUTO_MEMORY":"0"}}',
      },
      {},
    ],
  ])("reads memory that %s forces on over autoMemoryEnabled", async (_, extra, env) => {
    const record = { ...home, "~/.claude/settings.json": '{"autoMemoryEnabled":false}', ...extra };
    expect((await memories(record, env)).map((item) => item.id)).toEqual([
      "memory:~-work-app",
      "memory:-srv-repo",
    ]);
  });

  it.each([
    ["settings.json", '{"autoMemoryEnabled":false}'],
    ["settings.local.json", '{"autoMemoryDirectory":"~/custom"}'],
  ])(
    "skips only the memory of the project it runs in when its %s turns it off",
    async (file, json) => {
      const here = { ...place(), cwd: "/home/jo/work/app" };
      expect(machine.sources(here)).toContain(`${here.cwd}/.claude/${file}`);
      const items = await machine.inventory(
        withTimes({ ...home, [`~/work/app/.claude/${file}`]: json }, ages),
        here,
      );
      expect(items.filter((item) => item.memory).map((item) => item.id)).toEqual([
        "memory:-srv-repo",
      ]);
    },
  );

  it("writes a Windows home as ~ in names and paths, in any letter case", async () => {
    const record = {
      "~/.claude/settings.json": "{}",
      "~/.claude/projects/C--Users-Jo-work-app/memory/MEMORY.md": "- one\n",
      "~/.claude/projects/c--users-jo/memory/MEMORY.md": "- two\n",
      "~/.claude/projects/D--srv-repo/memory/MEMORY.md": "- three\n",
    };
    const items = (
      await machine.inventory(withTimes(record, {}), { home: "C:\\Users\\Jo\\", env: {} })
    ).filter((item) => item.ref.kind === "memory");
    expect(items.map((item) => [item.id, item.path])).toEqual([
      ["memory:~-work-app", "~/.claude/projects/~-work-app/memory/MEMORY.md"],
      ["memory:D--srv-repo", "~/.claude/projects/D--srv-repo/memory/MEMORY.md"],
      ["memory:~", "~/.claude/projects/~/memory/MEMORY.md"],
    ]);
    expect(findCanary(items, ["Users", "Jo", "users-jo"])).toEqual([]);
  });

  it("keeps copied homes distinct, redacted and inventory-only", async () => {
    const items = await memories({
      ...home,
      "~/.claude/projects/-home-old-user-work-app/memory/MEMORY.md": "copied\n",
    });
    const copied = items.find((item) => item.ref.name.startsWith("~unknown-"));
    expect(copied?.memory?.bytes).toBe(7);
    expect(copied?.memory?.folderDigest).toBeUndefined();
    expect(JSON.stringify(items)).not.toContain("old-user");
  });

  it.each([
    ["custom", "work", "work"],
    ["custom", "../work", "-home-jo-work-app"],
    [undefined, "work", "-home-jo-work-app"],
  ])(
    "matches the project setting with config %s and override %s",
    async (config, override, target) => {
      const root = config ? `~/${config}` : "~/.claude";
      const items = await machine.inventory(
        memoryFiles({
          [`${root}/projects/work/memory/MEMORY.md`]: "one\n",
          [`${root}/projects/-home-jo-work-app/memory/MEMORY.md`]: "two\n",
          "~/work/app/.claude/settings.json": '{"autoMemoryEnabled":false}',
        }),
        {
          ...place({
            CLAUDE_CODE_PROJECT_DIR_NAME: override,
            ...(config ? { CLAUDE_CONFIG_DIR: config } : {}),
          }),
          cwd: "/home/jo/work/app",
        },
      );
      expect(items.filter((item) => item.memory).map((item) => item.ref.name)).toEqual([
        target === "work" ? "~-work-app" : "work",
      ]);
    },
  );

  it("caps loaded MEMORY.md at 200 lines or 25KB UTF-8 without splitting surrogate pairs", async () => {
    const encoder = new TextEncoder();
    // >200 short lines: stops at the 200th newline (inclusive).
    const manyLines = Array.from({ length: 250 }, (_, i) => `line-${i}`).join("\n") + "\n";
    const expected200 = manyLines.split("\n").slice(0, 200).join("\n") + "\n";
    // >25KB with multi-byte UTF-8 and a 4-byte emoji straddling the 25,600-byte boundary (25,598 + 4 > 25,600).
    const boundaryEmoji = `${"a".repeat(25_598)}🚀tail`;
    // Multi-byte mix: 2-byte é, 3-byte —, 4-byte 🚀, lone high surrogate (\ud800 -> 3 bytes U+FFFD).
    const multiByte = `${"é—🚀".repeat(4000)}\ud800`;

    const items = await memories({
      "~/.claude/settings.json": "{}",
      "~/.claude/projects/-home-jo-lines/memory/MEMORY.md": manyLines,
      "~/.claude/projects/-home-jo-emoji/memory/MEMORY.md": boundaryEmoji,
      "~/.claude/projects/-home-jo-multi/memory/MEMORY.md": multiByte,
    });
    const byName = new Map(items.map((item) => [item.ref.name, item]));

    const linesItem = byName.get("~-lines")!;
    expect(linesItem.chars).toEqual({ listed: expected200.length, body: manyLines.length });
    expect(linesItem.memory?.lines).toBe(250);
    expect(linesItem.memory?.bytes).toBe(encoder.encode(manyLines).length);

    const emojiItem = byName.get("~-emoji")!;
    // Does not split the surrogate pair at byte 25,598: stops cleanly before 🚀.
    expect(emojiItem.chars.listed).toBe(25_598);
    expect(
      encoder.encode(boundaryEmoji.slice(0, emojiItem.chars.listed)).length,
    ).toBeLessThanOrEqual(25_600);
    expect(emojiItem.memory?.bytes).toBe(encoder.encode(boundaryEmoji).length);

    const multiItem = byName.get("~-multi")!;
    expect(multiItem.memory?.bytes).toBe(encoder.encode(multiByte).length);
    const loadedPrefix = multiByte.slice(0, multiItem.chars.listed);
    expect(encoder.encode(loadedPrefix).length).toBeLessThanOrEqual(25_600);
    // Prefix ends on a complete code point boundary (no trailing lone high surrogate).
    const lastCode = loadedPrefix.charCodeAt(loadedPrefix.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
  });

  it("preserves deterministic order when reading many memory directories in parallel", async () => {
    const record: Record<string, string> = { "~/.claude/settings.json": "{}" };
    const expectedIds: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const name = `proj-${String(i).padStart(2, "0")}`;
      record[`~/.claude/projects/-home-jo-${name}/memory/MEMORY.md`] = `# ${name}\n`;
      record[`~/.claude/projects/-home-jo-${name}/memory/old.md`] = note(
        i % 2 === 0 ? `Waiting on PR #${i}` : "Durable guidance",
      );
      expectedIds.push(`memory:~-${name}`);
    }
    const base = memoryFiles(record);
    const now = Date.now();
    // Reverse latency per directory so later directories resolve first.
    const delayed: Files = {
      ...base,
      text: async (path) => {
        const match = /proj-(\d+)/u.exec(path);
        const idx = match ? Number.parseInt(match[1]!, 10) : 0;
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, 20 - (idx % 20))));
        return base.text(path);
      },
      modified: async (path) => (path.endsWith("/old.md") ? now - 40 * DAY : now),
    };
    const items = (await machine.inventory(delayed, place())).filter(
      (item) => item.ref.kind === "memory",
    );
    expect(items.map((item) => item.id)).toEqual(expectedIds);
    expect(items.map((item) => item.memory?.stale)).toEqual(
      Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 1 : 0)),
    );
  });

  it("guards folder-prefix discovery against repeated /commands/ paths without backtracking", async () => {
    const repeatedNoMd = `${"/commands/".repeat(5000)}a`;
    const repeatedNlMd = `${"/commands/".repeat(5000)}\n.md`;
    const sample = { "~/.claude/commands/git/push.md": "---\ndescription: Pushes.\n---\nSteps." };
    await machine.inventory(memoryFiles(sample));
    const files = memoryFiles({
      [repeatedNoMd]: "x",
      [repeatedNlMd]: "x",
      ...sample,
    });
    const t0 = performance.now();
    const items = await machine.inventory(files);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(items.map((item) => item.id)).toEqual(["skill:git:push"]);
  });
});
