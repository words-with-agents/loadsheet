// The agent locations table: the variables that move each agent's folders, and the cells where
// loadsheet's readers and fleetrc's writers once disagreed.
import type { Place } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import { harnesses } from "../src/index.ts";
import {
  AGENT_IDS,
  agentLocations,
  agentOfHarness,
  type AgentId,
  type AgentLocations,
  vscodeDataDirs,
} from "../src/locations.ts";

const home = "/home/u";
const at = (agent: AgentId, env: Record<string, string> = {}, cwd?: string) =>
  agentLocations(agent, { home, env, ...(cwd ? { cwd } : {}) });

/** A path relative to the agent's home. */
const rel = (cell: AgentLocations, path: string | undefined) =>
  path === undefined ? undefined : path.slice(cell.home.length + 1);

describe("home overrides", () => {
  it("puts every agent in its default folder", () => {
    expect(Object.fromEntries(AGENT_IDS.map((id) => [id, at(id).home]))).toEqual({
      "claude-code": "/home/u/.claude",
      codex: "/home/u/.codex",
      grok: "/home/u/.grok",
      "gemini-cli": "/home/u/.gemini",
      opencode: "/home/u/.config/opencode",
      cursor: "/home/u/.cursor",
      "github-copilot": "/home/u/.copilot",
      "copilot-chat": "/home/u/.vscode",
      pi: "/home/u/.pi/agent",
      "kiro-cli": "/home/u/.kiro",
      windsurf: "/home/u/.codeium/windsurf",
      "kimi-code-cli": "/home/u/.kimi-code",
      "antigravity-cli": "/home/u/.gemini/config",
      fx: "/home/u/.fx",
      muse: "/home/u/.config/muse",
    });
  });

  it("follows CLAUDE_CONFIG_DIR, with the MCP file inside it", () => {
    expect(at("claude-code").mcp?.files).toEqual(["/home/u/.claude.json"]);
    const moved = at("claude-code", { CLAUDE_CONFIG_DIR: "/x/claude/" });
    expect(moved.home).toBe("/x/claude");
    expect(moved.instructions?.file).toBe("/x/claude/CLAUDE.md");
    expect(moved.skills?.dir).toBe("/x/claude/skills");
    expect(moved.mcp?.files).toEqual(["/x/claude/.claude.json"]);
  });

  it("follows CODEX_HOME, a relative one under the working folder", () => {
    expect(at("codex", { CODEX_HOME: "/x/codex" }).mcp?.files).toEqual(["/x/codex/config.toml"]);
    expect(at("codex", { CODEX_HOME: "rel/codex" }, "/work").home).toBe("/work/rel/codex");
    expect(at("codex", { CODEX_HOME: "/x/codex" }).hooks).toEqual({
      style: "file",
      file: "/x/codex/hooks.json",
    });
  });

  it("follows GEMINI_CLI_HOME for .gemini and for the .agents/skills Gemini reads", () => {
    const moved = at("gemini-cli", { GEMINI_CLI_HOME: "/x/g" });
    expect(moved.home).toBe("/x/g/.gemini");
    expect(moved.instructions?.file).toBe("/x/g/.gemini/GEMINI.md");
    expect(moved.skills).toEqual({ dir: "/x/g/.gemini/skills", also: ["/x/g/.agents/skills"] });
    expect(moved.mcp?.files).toEqual(["/x/g/.gemini/settings.json"]);
    expect(moved.hooks).toEqual({
      style: "entries",
      file: "/x/g/.gemini/settings.json",
      format: "jsonc",
    });
  });

  it("follows GROK_HOME, COPILOT_HOME, XDG_CONFIG_HOME and PI_CODING_AGENT_DIR", () => {
    expect(at("grok", { GROK_HOME: "/x/grok" }).mcp?.files).toEqual(["/x/grok/config.toml"]);
    expect(at("github-copilot", { COPILOT_HOME: "/x/cp" }).instructions?.file).toBe(
      "/x/cp/copilot-instructions.md",
    );
    expect(at("opencode", { XDG_CONFIG_HOME: "/x/config" }).commands?.dir).toBe(
      "/x/config/opencode/commands",
    );
    expect(at("pi", { PI_CODING_AGENT_DIR: "/x/pi" }).mcp?.files).toEqual(["/x/pi/mcp.json"]);
  });

  it("keeps OpenCode's XDG inventory root even when OPENCODE_CONFIG_DIR is set", () => {
    const cell = at("opencode", { OPENCODE_CONFIG_DIR: "/x/oc", XDG_CONFIG_HOME: "/x/config" });
    expect(cell.home).toBe("/x/config/opencode");
    expect(cell.instructions?.file).toBe("/x/config/opencode/AGENTS.md");
    expect(cell.skills?.dir).toBe("/x/config/opencode/skills");
    expect(cell.mcp?.files).toEqual([
      "/x/config/opencode/opencode.json",
      "/x/config/opencode/opencode.jsonc",
    ]);
  });

  it("resolves a relative Gemini override against the working directory", () => {
    const moved = at("gemini-cli", { GEMINI_CLI_HOME: "rel/g" }, "/work");
    expect(moved.instructions?.file).toBe("/work/rel/g/.gemini/GEMINI.md");
    expect(moved.skills?.also).toEqual(["/work/rel/g/.agents/skills"]);
  });

  it("preserves drive-absolute home overrides", () => {
    const moved = at("github-copilot", { COPILOT_HOME: String.raw`D:\profiles\copilot` });
    expect(moved.home).toBe("D:/profiles/copilot");
    expect(moved.skills?.dir).toBe("D:/profiles/copilot/skills");
  });

  it.each(["//nas/profiles/copilot", String.raw`\\nas\profiles\copilot`])(
    "preserves the UNC override %s with slash-normalized Windows home and cwd",
    (override) => {
      const place = {
        home: "//corp/homes/jo",
        cwd: "//corp/work/project",
        pathStyle: "win32",
        env: { COPILOT_HOME: override },
      } satisfies Place;
      expect(agentLocations("github-copilot", place).instructions?.file).toBe(
        "//nas/profiles/copilot/copilot-instructions.md",
      );
      expect(agentLocations("github-copilot", { ...place, cwd: undefined }).skills?.dir).toBe(
        "//nas/profiles/copilot/skills",
      );
    },
  );

  it.each(["/Profiles/Copilot", String.raw`\Profiles\Copilot`])(
    "resolves rooted Windows override %s against the cwd drive, not the home folder",
    (override) => {
      const place = {
        home: "D:/Users/jo",
        cwd: "C:/work/project",
        pathStyle: "win32",
        env: { COPILOT_HOME: override },
      } satisfies Place;
      expect(agentLocations("github-copilot", place).home).toBe("C:/Profiles/Copilot");
    },
  );

  it("keeps explicit POSIX overrides with two leading slashes on the local root", () => {
    const place = {
      home: "//corp/homes/jo",
      cwd: "//corp/work/project",
      pathStyle: "posix",
      env: { COPILOT_HOME: "//nas/profiles/copilot" },
    } satisfies Place;
    expect(agentLocations("github-copilot", place).home).toBe("/nas/profiles/copilot");
  });

  it("expands ~ in a home variable", () => {
    expect(at("claude-code", { CLAUDE_CONFIG_DIR: "~/c" }).home).toBe("/home/u/c");
    expect(at("grok", { GROK_HOME: "~/g" }).home).toBe("/home/u/g");
    expect(at("github-copilot", { COPILOT_HOME: "~/cp" }).home).toBe("/home/u/cp");
  });
});

describe("instruction files", () => {
  it("has Codex read AGENTS.override.md in place of AGENTS.md", () => {
    expect(at("codex").instructions).toEqual({
      file: "/home/u/.codex/AGENTS.md",
      overrides: ["/home/u/.codex/AGENTS.override.md"],
    });
  });

  it("has Pi read its first context file, AGENTS.override.md first", () => {
    const { file, overrides, fallbacks } = at("pi").instructions!;
    expect(
      [...overrides!, file, ...fallbacks!].map((path) => path.slice("/home/u/.pi/agent".length)),
    ).toEqual(["/AGENTS.override.md", "/AGENTS.md", "/AGENTS.MD", "/CLAUDE.md", "/CLAUDE.MD"]);
  });

  it("has Grok load ~/.claude/CLAUDE.md beside its own AGENTS.md", () => {
    const grok = at("grok").instructions!;
    expect(grok.file).toBe("/home/u/.grok/AGENTS.md");
    expect(grok.also).toContain("/home/u/.claude/CLAUDE.md");
  });

  it("has OpenCode fall back to ~/.claude/CLAUDE.md", () => {
    expect(at("opencode").instructions?.fallbacks).toEqual(["/home/u/.claude/CLAUDE.md"]);
  });
});

describe("memory", () => {
  it("lists where each agent keeps the memory it writes for itself, and no cell where it keeps none", () => {
    const memory = Object.fromEntries(
      AGENT_IDS.flatMap((id) => {
        const cell = at(id).memory;
        return cell ? [[id, cell]] : [];
      }),
    );
    expect(memory).toEqual({
      "claude-code": { dirs: ["/home/u/.claude/projects/*/memory"], index: "MEMORY.md" },
      codex: {
        dirs: ["/home/u/.codex/memories", "/home/u/.codex/memories_v2"],
        index: "memory_summary.md",
      },
      grok: {
        dirs: ["/home/u/.grok/memory-v2/global", "/home/u/.grok/memory-v2/workspaces/*"],
        index: "MEMORY.md",
      },
      "gemini-cli": {
        dirs: ["/home/u/.gemini/tmp/*/memory"],
        index: "MEMORY.md",
        inInstructions: true,
      },
      "copilot-chat": {
        dirs: vscodeDataDirs({ home, env: {} }).map(
          (dir) => `${dir}/User/globalStorage/github.copilot-chat/memory-tool/memories`,
        ),
      },
    });
  });

  it("moves memory with CLAUDE_CONFIG_DIR, CODEX_HOME, GROK_HOME and GEMINI_CLI_HOME", () => {
    expect(at("claude-code", { CLAUDE_CONFIG_DIR: "/x/claude" }).memory?.dirs).toEqual([
      "/x/claude/projects/*/memory",
    ]);
    expect(at("codex", { CODEX_HOME: "/x/codex" }).memory?.dirs[0]).toBe("/x/codex/memories");
    expect(at("grok", { GROK_HOME: "/x/grok" }).memory?.dirs).toEqual([
      "/x/grok/memory-v2/global",
      "/x/grok/memory-v2/workspaces/*",
    ]);
    expect(at("gemini-cli", { GEMINI_CLI_HOME: "/x/g" }).memory?.dirs).toEqual([
      "/x/g/.gemini/tmp/*/memory",
    ]);
  });
});

describe("skills folders an agent reads besides its own", () => {
  it("lists Claude's folder for Cursor, Grok and OpenCode", () => {
    expect(at("cursor").skills).toEqual({
      dir: "/home/u/.cursor/skills",
      also: ["/home/u/.agents/skills", "/home/u/.claude/skills", "/home/u/.codex/skills"],
    });
    expect(at("grok").skills?.also).toEqual([
      "/home/u/.agents/skills",
      "/home/u/.claude/skills",
      "/home/u/.cursor/skills",
    ]);
    expect(at("opencode").skills?.also).toEqual([
      "/home/u/.claude/skills",
      "/home/u/.agents/skills",
    ]);
  });

  it("moves Copilot's skills with COPILOT_HOME, and drops ~/.agents/skills then", () => {
    expect(at("github-copilot").skills).toEqual({
      dir: "/home/u/.copilot/skills",
      also: ["/home/u/.agents/skills"],
    });
    expect(at("github-copilot", { COPILOT_HOME: "/x/cp" }).skills).toEqual({
      dir: "/x/cp/skills",
    });
  });

  it("keeps Codex's own folder at ~/.agents/skills, with its old one still read", () => {
    expect(at("codex", { CODEX_HOME: "/x/codex" }).skills).toEqual({
      dir: "/home/u/.agents/skills",
      also: ["/x/codex/skills"],
    });
  });
});

describe("project paths", () => {
  it("lists what each agent reads from a project folder", () => {
    expect(at("claude-code").project).toEqual({
      instructions: [
        "CLAUDE.md",
        ".claude/CLAUDE.md",
        "CLAUDE.local.md",
        "AGENTS.md",
        ".claude/AGENTS.md",
      ],
      rules: [".claude/rules"],
      skills: [".claude/skills"],
    });
    expect(at("grok").project?.instructions?.[0]).toBe("AGENTS.md");
    expect(at("codex").project?.skills).toEqual([".agents/skills"]);
    expect(at("cursor").project?.rules).toEqual([".cursor/rules"]);
    expect(at("github-copilot").project?.instructions).toEqual([
      ".github/copilot-instructions.md",
      "AGENTS.md",
      "CLAUDE.md",
      ".claude/CLAUDE.md",
      "GEMINI.md",
    ]);
    expect(at("github-copilot").project?.rules).toEqual([".github/instructions"]);
    expect(at("copilot-chat").project?.instructions).toEqual([
      ".github/copilot-instructions.md",
      "AGENTS.md",
      "CLAUDE.md",
      ".claude/CLAUDE.md",
    ]);
    expect(at("copilot-chat").project?.rules).toEqual([".github/instructions", ".claude/rules"]);
    expect(at("copilot-chat").project?.skills).toEqual(at("github-copilot").project?.skills);
    expect(at("opencode").project?.skills).toEqual([
      ".opencode/skills",
      ".claude/skills",
      ".agents/skills",
    ]);
  });

  it("includes the Windsurf project paths Devin Local imports", () => {
    expect(at("windsurf").project).toEqual({
      instructions: ["AGENTS.md", ".windsurfrules", ".windsurf/global_rules.md"],
      rules: [".windsurf/rules"],
      skills: [".windsurf/skills", ".agents/skills", ".codeium/skills"],
    });
  });
});

describe("agents without a loadsheet harness", () => {
  it("moves Kimi's own folder with KIMI_CODE_HOME and leaves ~/.agents in the real home", () => {
    const moved = at("kimi-code-cli", { KIMI_CODE_HOME: "/x/kimi" });
    expect(moved.instructions).toEqual({
      file: "/x/kimi/AGENTS.md",
      also: ["/home/u/.agents/AGENTS.md", "/home/u/.agents/agents.md"],
    });
    expect(moved.project?.instructions).toEqual([".kimi-code/AGENTS.md", "AGENTS.md", "agents.md"]);
    expect(moved.skills).toEqual({ dir: "/x/kimi/skills", also: ["/home/u/.agents/skills"] });
    expect(moved.mcp?.files).toEqual(["/x/kimi/mcp.json"]);
  });

  it("moves fx's folder with FX_HOME", () => {
    expect(at("fx", { FX_HOME: "/x/fx" }).instructions?.file).toBe("/x/fx/AGENTS.md");
    expect(at("fx", { FX_HOME: "/x/fx" }).skills?.dir).toBe("/x/fx/skills");
    expect(at("fx", { FX_HOME: "/x/fx" }).mcp?.files).toEqual(["/x/fx/mcp.json"]);
  });

  it("puts Muse under XDG_CONFIG_HOME, reading Codex's skills from CODEX_HOME", () => {
    const cell = at("muse", { XDG_CONFIG_HOME: "/x/config", CODEX_HOME: "/x/codex" });
    expect(cell.home).toBe("/x/config/muse");
    expect(cell.skills?.also).toEqual([
      "/home/u/.agents/skills",
      "/home/u/.claude/skills",
      "/x/codex/skills",
    ]);
    expect(cell.mcp).toEqual({
      files: ["/x/config/muse/settings.json"],
      format: "json",
      key: ["mcp_servers"],
    });
  });

  it("reads Antigravity's rules, skills and MCP from ~/.gemini/config", () => {
    const cell = at("antigravity-cli");
    expect(cell.rules).toEqual(["/home/u/.gemini/config/rules"]);
    expect(cell.skills).toEqual({
      dir: "/home/u/.gemini/config/skills",
      also: ["/home/u/.gemini/antigravity-cli/skills", "/home/u/.gemini/skills"],
    });
    expect(cell.project?.rules).toEqual([".agents/rules", ".agent/rules"]);
    expect(cell.project?.skills).toEqual([".agents/skills", ".agent/skills"]);
    expect(cell.mcp?.files).toEqual(["/home/u/.gemini/config/mcp_config.json"]);
  });
});

describe("MCP files", () => {
  it("lists both OpenCode config files, in the order it merges them", () => {
    expect(at("opencode").mcp).toEqual({
      files: ["/home/u/.config/opencode/opencode.json", "/home/u/.config/opencode/opencode.jsonc"],
      format: "jsonc",
      key: ["mcp", "servers"],
    });
  });
});

describe("location cells available to fleetrc", () => {
  const FLEETRC = [
    "claude-code",
    "codex",
    "grok",
    "gemini-cli",
    "opencode",
    "cursor",
    "github-copilot",
  ] as const;

  it("describes the paths and formats used for non-skill items", () => {
    const kinds = Object.fromEntries(
      FLEETRC.map((id) => {
        const cell = at(id);
        return [
          id,
          {
            instructions: rel(cell, cell.instructions?.file),
            subagents: rel(cell, cell.subagents?.dir),
            commands: rel(cell, cell.commands?.dir),
            mcp: cell.mcp && { format: cell.mcp.format, key: cell.mcp.key },
            hooks: cell.hooks?.style,
          },
        ];
      }),
    );
    expect(kinds).toEqual({
      "claude-code": {
        instructions: "CLAUDE.md",
        subagents: "agents",
        commands: "commands",
        mcp: { format: "json", key: ["mcpServers"] },
        hooks: "plugin",
      },
      codex: {
        instructions: "AGENTS.md",
        subagents: "agents",
        commands: undefined,
        mcp: { format: "toml", key: ["mcp_servers"] },
        hooks: "file",
      },
      grok: {
        instructions: "AGENTS.md",
        subagents: "agents",
        commands: "commands",
        mcp: { format: "toml", key: ["mcp_servers"] },
        hooks: "files",
      },
      "gemini-cli": {
        instructions: "GEMINI.md",
        subagents: "agents",
        commands: "commands",
        mcp: { format: "jsonc", key: ["mcpServers"] },
        hooks: "entries",
      },
      opencode: {
        instructions: "AGENTS.md",
        subagents: "agents",
        commands: "commands",
        mcp: { format: "jsonc", key: ["mcp", "servers"] },
        hooks: undefined,
      },
      cursor: {
        instructions: undefined,
        subagents: "agents",
        commands: undefined,
        mcp: { format: "json", key: ["mcpServers"] },
        hooks: "entries",
      },
      "github-copilot": {
        instructions: "copilot-instructions.md",
        subagents: "agents",
        commands: undefined,
        mcp: { format: "json", key: ["mcpServers"] },
        hooks: undefined,
      },
    });
    expect(at("cursor").hooks).toEqual({
      style: "entries",
      file: "/home/u/.cursor/hooks.json",
      format: "json",
      seed: { version: 1 },
    });
    expect(at("grok").hooks).toEqual({
      style: "files",
      dir: "/home/u/.grok/hooks",
      prefix: "fleetrc-",
    });
  });
});

describe("loadsheet's adapters", () => {
  it("each have an agent in the table, and take their home from it", () => {
    const place: Place = {
      home,
      env: { CLAUDE_CONFIG_DIR: "/x/c", CODEX_HOME: "/x/x", GEMINI_CLI_HOME: "/x/g" },
    };
    for (const harness of harnesses) {
      const agent = agentOfHarness(harness.id);
      expect(agent, harness.id).toBeDefined();
      expect(harness.machine?.home(place), harness.id).toBe(agentLocations(agent!, place).home);
    }
  });
});
