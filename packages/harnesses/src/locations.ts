// Where each coding agent keeps what it reads at user level: its config folder, instruction files,
// memory, subagents, commands, skills, MCP servers and hooks. loadsheet's readers (the adapters in this
// package) and fleetrc's writers both take their paths from this one table, so the two never
// disagree about where an agent looks. Pure string work on a Place, with no imports at run time, so
// it runs in the browser and fleetrc bundles it without the adapters (`@loadsheet/harnesses/locations`).
//
// Every user-level path is absolute, joined with `/`, and spelled from `place.home` (`~/...` when home is
// `~`). `project` paths are relative to a project's root. A field is absent when the agent has no such thing at user level, or its docs do not establish it.
import type { Place } from "@loadsheet/kit";
import { envDir, isAbsolute, resolveLocation, trimSlash } from "./dirs.ts";

/**
 * The agents in the table, by the id the `skills` CLI gives them. `copilot-chat` is GitHub Copilot
 * Chat in VS Code, which `skills` folds into `github-copilot` (the Copilot CLI) but which reads
 * other folders.
 */
export const AGENT_IDS = [
  "claude-code",
  "codex",
  "grok",
  "gemini-cli",
  "opencode",
  "cursor",
  "github-copilot",
  "copilot-chat",
  "pi",
  "kiro-cli",
  "windsurf",
  "kimi-code-cli",
  "antigravity-cli",
  "fx",
  "muse",
] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export const isAgentId = (id: string): id is AgentId => AGENT_IDS.some((agent) => agent === id);

/** The agent id of each loadsheet harness whose id differs from its `skills` id. */
export const HARNESS_AGENT: Readonly<Record<string, AgentId>> = {
  gemini: "gemini-cli",
  copilot: "github-copilot",
  kiro: "kiro-cli",
};

/** The table's agent for a loadsheet harness id, when there is one. */
export const agentOfHarness = (harness: string): AgentId | undefined => {
  const id = Object.hasOwn(HARNESS_AGENT, harness) ? HARNESS_AGENT[harness]! : harness;
  return isAgentId(id) ? id : undefined;
};

/** The agent's user-level instruction files. */
export interface InstructionFiles {
  /** Its own instruction file: the one a writer gives it. */
  readonly file: string;
  /** Files read in place of `file` when present, first found first (Codex's `AGENTS.override.md`). */
  readonly overrides?: readonly string[];
  /** Files read when `file` is absent, first found first (OpenCode's `~/.claude/CLAUDE.md`). */
  readonly fallbacks?: readonly string[];
  /**
   * Other instruction candidates it reads beside `file`. Some depend on settings or are alternate
   * spellings of one file (Kimi's `~/.agents/AGENTS.md` or `~/.agents/agents.md`).
   */
  readonly also?: readonly string[];
}

/** Folders of one kind the agent reads. */
export interface Folders {
  /** Its own folder: the one a writer fills. */
  readonly dir: string;
  /**
   * Other folders it reads too, some only as its settings allow, such as `~/.agents/skills` or
   * Claude's folder read for compatibility. A writer that fills `dir` and one of these shows the
   * agent each entry twice.
   */
  readonly also?: readonly string[];
}

/** Where the agent keeps its MCP servers. */
export interface McpCell {
  /**
   * The files that hold them, in the order the agent reads them; a later file's servers win where
   * the agent merges (OpenCode's `opencode.json`, then `opencode.jsonc`). Most agents have one.
   */
  readonly files: readonly string[];
  /** `jsonc` is a JSON file the agent reads with comments and trailing commas. */
  readonly format: "json" | "jsonc" | "toml";
  /** The key path of the servers object, such as `["mcpServers"]`. */
  readonly key: readonly string[];
}

/**
 * How the agent takes hooks, and so how a writer gives it some:
 * - `plugin`: a plugin folder of the writer's own (Claude Code);
 * - `file`: a hooks.json whose groups keep their slots, since the agent keys approval by position
 *   (Codex);
 * - `entries`: entries under `hooks` in a JSON file the agent shares with the user, each added,
 *   changed or removed alone (Gemini CLI, Cursor);
 * - `files`: one file per definition in a folder the agent reads whole (Grok).
 */
export type HooksCell =
  | { readonly style: "plugin" }
  | { readonly style: "file"; readonly file: string }
  | {
      readonly style: "entries";
      readonly file: string;
      readonly format: "json" | "jsonc";
      /** Top-level keys a file the writer creates starts with. */
      readonly seed?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly style: "files";
      readonly dir: string;
      /** The name prefix of the files fleetrc's sync owns there. */
      readonly prefix: string;
    };

/**
 * Notes the agent writes for itself and reads back in later sessions. An agent without a cell keeps
 * none on disk, or its docs do not say where.
 */
export interface MemoryCell {
  /** The folders that hold it. A `*` segment stands for each project, where it keeps one per project. */
  readonly dirs: readonly string[];
  /** The file in each folder that loads at the start of a session; the others are read on demand. */
  readonly index?: string;
  /** Whether it also appends memories to its own instruction file (Gemini CLI's global ones). */
  readonly inInstructions?: true;
}

/** What the agent reads from a project folder, as paths relative to the project's root. */
export interface ProjectLocations {
  /** Candidate instruction files, its own first; selection and precedence depend on the agent. */
  readonly instructions?: readonly string[];
  /** Folders whose `.md` or `.mdc` files it loads as instructions. */
  readonly rules?: readonly string[];
  /** Skills folders, its own first. */
  readonly skills?: readonly string[];
}

export interface AgentLocations {
  /** The agent's config folder, after the environment variables the agent itself reads to move it. */
  readonly home: string;
  readonly instructions?: InstructionFiles;
  readonly memory?: MemoryCell;
  /** Folders whose `.md` files the agent loads as instructions, such as Claude Code's `rules`. */
  readonly rules?: readonly string[];
  readonly subagents?: Folders;
  readonly commands?: Folders;
  readonly skills?: Folders;
  readonly mcp?: McpCell;
  readonly hooks?: HooksCell;
  readonly project?: ProjectLocations;
}

/** The instruction files Grok loads from a folder, every one present, in this order. */
export const GROK_INSTRUCTION_FILES = [
  "Agents.md",
  "Claude.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENT.md",
  "AGENTS.md",
] as const;

/** The VS Code builds whose user data Copilot Chat's reader looks in, first found first. */
const VSCODE_PRODUCTS = ["Code", "Code - Insiders", "VSCodium"];

const userOf = (place: Place) => trimSlash(place.home);

const claudeHome = (place: Place) =>
  envDir(place, "CLAUDE_CONFIG_DIR") ?? `${userOf(place)}/.claude`;

/** Codex's home: `CODEX_HOME`, a relative one under the working folder as Codex takes it, else `~/.codex`. */
const codexOverride = (place: Place) => {
  const configured = place.env.CODEX_HOME;
  if (!configured) return undefined;
  return resolveLocation(place, configured, place.cwd);
};

const codexHome = (place: Place) => codexOverride(place) ?? `${userOf(place)}/.codex`;

/** The folder Gemini CLI takes for home: `GEMINI_CLI_HOME`, else the user's home. */
const geminiOverride = (place: Place) => envDir(place, "GEMINI_CLI_HOME", place.cwd);
const geminiBase = (place: Place) => geminiOverride(place) ?? userOf(place);

/** Capture profile overrides whose meaning would change in a background process's cwd. */
export function cwdAgentOverrides(place: Place): Record<string, string | undefined> {
  return { CODEX_HOME: codexOverride(place), GEMINI_CLI_HOME: geminiOverride(place) };
}

/** `$XDG_CONFIG_HOME`, else `~/.config`. */
const configHome = (place: Place) => envDir(place, "XDG_CONFIG_HOME") ?? `${userOf(place)}/.config`;

/** A VS Code data variable: an absolute path as it is, else as `envDir` reads it. */
const vscodeVar = (place: Place, name: string) => {
  const path = place.env[name]?.trim().replaceAll("\\", "/");
  return path && isAbsolute(path) ? resolveLocation(place, path) : envDir(place, name);
};

const vscodeUser = (place: Place) => trimSlash(place.home.replaceAll("\\", "/"));

/**
 * Each VS Code build's user data folder: `VSCODE_PORTABLE`'s, else under `VSCODE_APPDATA`, else
 * under `%APPDATA%` on Windows or the Linux and macOS defaults.
 */
export const vscodeDataDirs = (place: Place): string[] => {
  const portable = vscodeVar(place, "VSCODE_PORTABLE");
  if (portable) return [`${portable}/user-data`];
  const home = vscodeUser(place);
  const appData = vscodeVar(place, "VSCODE_APPDATA");
  const bases = appData
    ? [appData]
    : /^[A-Za-z]:\//u.test(home)
      ? [vscodeVar(place, "APPDATA") ?? `${home}/AppData/Roaming`]
      : [
          envDir(place, "XDG_CONFIG_HOME") ?? `${home}/.config`,
          `${home}/Library/Application Support`,
        ];
  return bases.flatMap((base) => VSCODE_PRODUCTS.map((product) => `${base}/${product}`));
};

/** VS Code's extensions folder, there when VS Code is: Copilot Chat is built in. */
const vscodeHome = (place: Place) => {
  const portable = vscodeVar(place, "VSCODE_PORTABLE");
  return portable ? `${portable}/user-data` : `${vscodeUser(place)}/.vscode`;
};

const json = (file: string, key: readonly string[] = ["mcpServers"]): McpCell => ({
  files: [file],
  format: "json",
  key,
});

// Skills folders of the Copilot CLI and Copilot Chat: docs.github.com `copilot/concepts/agents/about-agent-skills`
// and microsoft/vscode `promptFileLocations.ts`.
const COPILOT_PROJECT_SKILLS = [".github/skills", ".claude/skills", ".agents/skills"];

// Each `project` cell comes from the docs its agent's user-level cell cites, plus: Claude Code's
// `memory` and `skills` pages, Codex's `guides/agents-md` and `skills`, the Grok guide's
// `12-project-rules.md` and `08-skills.md`, Gemini CLI's `docs/cli/skills.md` and `gemini-md.md`,
// OpenCode v2.4.4's `instructions.mdx` and `skills.mdx`, Cursor's `rules` and `skills`, Pi's
// `docs/skills.md` and `resource-loader.ts`, Kiro's `steering` and `skills`, and Windsurf's
// (Devin Local) `cascade/skills`, which also reads `.devin/` folders that are Devin's own.
const TABLE: { readonly [Id in AgentId]: (place: Place) => AgentLocations } = {
  // https://code.claude.com/docs/en/settings, /memory, /sub-agents, /slash-commands, /skills, /mcp.
  "claude-code": (place) => {
    const home = claudeHome(place);
    return {
      home,
      instructions: { file: `${home}/CLAUDE.md` },
      // Auto memory, one folder per git repository; the `autoMemoryDirectory` setting moves it.
      memory: { dirs: [`${home}/projects/*/memory`], index: "MEMORY.md" },
      rules: [`${home}/rules`],
      // Read recursively; a command in a subfolder is `/folder:name`.
      subagents: { dir: `${home}/agents` },
      commands: { dir: `${home}/commands` },
      skills: { dir: `${home}/skills` },
      // `~/.claude.json`, or inside `CLAUDE_CONFIG_DIR` when that is set.
      mcp: json(
        place.env.CLAUDE_CONFIG_DIR?.trim()
          ? `${home}/.claude.json`
          : `${userOf(place)}/.claude.json`,
      ),
      hooks: { style: "plugin" },
      project: {
        instructions: [
          "CLAUDE.md",
          ".claude/CLAUDE.md",
          "CLAUDE.local.md",
          "AGENTS.md",
          ".claude/AGENTS.md",
        ],
        rules: [".claude/rules"],
        skills: [".claude/skills"],
      },
    };
  },

  // https://developers.openai.com/codex: `AGENTS.override.md` is read in place of `AGENTS.md`;
  // `~/.agents/skills` is the user's skills folder, `$CODEX_HOME/skills` the deprecated one Codex
  // still reads; `[mcp_servers.<name>]` in config.toml; hooks.json beside it. Memories: openai/codex
  // `codex-rs/protocol/src/memory_version.rs` (`memories`, then `memories_v2`) and
  // `codex-rs/ext/memories/src/prompts.rs`, which loads `memory_summary.md`.
  codex: (place) => {
    const home = codexHome(place);
    return {
      home,
      instructions: { file: `${home}/AGENTS.md`, overrides: [`${home}/AGENTS.override.md`] },
      memory: { dirs: [`${home}/memories`, `${home}/memories_v2`], index: "memory_summary.md" },
      subagents: { dir: `${home}/agents` },
      skills: { dir: `${userOf(place)}/.agents/skills`, also: [`${home}/skills`] },
      mcp: { files: [`${home}/config.toml`], format: "toml", key: ["mcp_servers"] },
      hooks: { style: "file", file: `${home}/hooks.json` },
      project: { instructions: ["AGENTS.override.md", "AGENTS.md"], skills: [".agents/skills"] },
    };
  },

  // The user guide Grok installs with itself (1.0.92), `~/.grok/docs/user-guide/`: `05-configuration.md`
  // (`GROK_HOME`), `08-skills.md`, `12-project-rules.md`, `07-mcp-servers.md`, `10-hooks.md`. The
  // `[compat.claude]` and `[compat.cursor]` cells, on by default, add Claude's and Cursor's folders.
  // Memory: `13-memory.md` (1.0.100), a global scope and one scope per repository, each with a
  // generated `MEMORY.md` index loaded at session start.
  grok: (place) => {
    const home = envDir(place, "GROK_HOME") ?? `${userOf(place)}/.grok`;
    const user = userOf(place);
    const named = (dir: string) => GROK_INSTRUCTION_FILES.map((name) => `${dir}/${name}`);
    return {
      home,
      instructions: {
        file: `${home}/AGENTS.md`,
        also: [
          ...named(home).filter((path) => path !== `${home}/AGENTS.md`),
          ...named(`${user}/.claude`),
          ...named(`${user}/.cursor`),
        ],
      },
      memory: {
        dirs: [`${home}/memory-v2/global`, `${home}/memory-v2/workspaces/*`],
        index: "MEMORY.md",
      },
      rules: [`${home}/rules`, `${user}/.claude/rules`, `${user}/.cursor/rules`],
      subagents: { dir: `${home}/agents` },
      commands: {
        dir: `${home}/commands`,
        also: [`${user}/.agents/commands`, `${user}/.claude/commands`, `${user}/.cursor/commands`],
      },
      skills: {
        dir: `${home}/skills`,
        also: [`${user}/.agents/skills`, `${user}/.claude/skills`, `${user}/.cursor/skills`],
      },
      mcp: { files: [`${home}/config.toml`], format: "toml", key: ["mcp_servers"] },
      hooks: { style: "files", dir: `${home}/hooks`, prefix: "fleetrc-" },
      project: {
        instructions: [
          "AGENTS.md",
          ...GROK_INSTRUCTION_FILES.filter((name) => name !== "AGENTS.md"),
        ],
        rules: [".grok/rules", ".claude/rules", ".cursor/rules"],
        skills: [".grok/skills", ".agents/skills", ".claude/skills", ".cursor/skills"],
      },
    };
  },

  // https://github.com/google-gemini/gemini-cli: `packages/core/src/utils/paths.ts` (`GEMINI_CLI_HOME`
  // replaces the home folder, `.gemini` and `.agents/skills` included), `docs/cli/gemini-md.md`,
  // `docs/core/subagents.md`, `docs/cli/custom-commands.md`, `docs/tools/mcp-server.md` and
  // `docs/hooks/`. settings.json is read through strip-json-comments, so it is JSONC. Memory:
  // `docs/tools/memory.md` (the agent edits the memory files itself: cross-project preferences go in
  // the global GEMINI.md, private project notes in the project's memory folder) and
  // `packages/core/src/config/storage.ts` (`getProjectMemoryDir`, `tmp/<project>/memory`).
  "gemini-cli": (place) => {
    const base = geminiBase(place);
    const home = `${base}/.gemini`;
    return {
      home,
      instructions: { file: `${home}/GEMINI.md` },
      memory: { dirs: [`${home}/tmp/*/memory`], index: "MEMORY.md", inInstructions: true },
      subagents: { dir: `${home}/agents` },
      commands: { dir: `${home}/commands` },
      skills: { dir: `${home}/skills`, also: [`${base}/.agents/skills`] },
      mcp: { files: [`${home}/settings.json`], format: "jsonc", key: ["mcpServers"] },
      hooks: { style: "entries", file: `${home}/settings.json`, format: "jsonc" },
      project: { instructions: ["GEMINI.md"], skills: [".agents/skills", ".gemini/skills"] },
    };
  },

  // https://opencode.ai/docs: `config` (`$XDG_CONFIG_HOME/opencode`), `rules` (the global AGENTS.md,
  // else `~/.claude/CLAUDE.md`), `agents`, `commands`, `skills` (`~/.claude/skills` unless
  // `OPENCODE_DISABLE_CLAUDE_CODE`, `~/.agents/skills`, its own) and `mcp-servers` (V2 `mcp.servers`
  // of `opencode.json`, then `opencode.jsonc`, merged in that order). V1 still reads the XDG root
  // with `OPENCODE_CONFIG_DIR` set. Keep that root until the scanner can distinguish V2, where the
  // override replaces it (`packages/util/src/global.ts`).
  opencode: (place) => {
    const home = `${configHome(place)}/opencode`;
    const user = userOf(place);
    return {
      home,
      instructions: { file: `${home}/AGENTS.md`, fallbacks: [`${user}/.claude/CLAUDE.md`] },
      subagents: { dir: `${home}/agents` },
      commands: { dir: `${home}/commands` },
      skills: { dir: `${home}/skills`, also: [`${user}/.claude/skills`, `${user}/.agents/skills`] },
      mcp: {
        files: [`${home}/opencode.json`, `${home}/opencode.jsonc`],
        format: "jsonc",
        key: ["mcp", "servers"],
      },
      project: {
        instructions: ["AGENTS.md", "CLAUDE.md"],
        skills: [".opencode/skills", ".claude/skills", ".agents/skills"],
      },
    };
  },

  // https://cursor.com/docs: `context/skills` (its own folder, `~/.agents/skills`, and Claude's and
  // Codex's for compatibility), `context/subagents`, `context/mcp`, `agent/hooks`. `CURSOR_CONFIG_DIR`
  // moves only the CLI's `cli-config.json`, so `~/.cursor` does not move. No instruction file: User
  // Rules live in its settings. Commands left out: the docs dropped them when they became skills.
  cursor: (place) => {
    const user = userOf(place);
    const home = `${user}/.cursor`;
    return {
      home,
      subagents: { dir: `${home}/agents` },
      skills: {
        dir: `${home}/skills`,
        also: [`${user}/.agents/skills`, `${user}/.claude/skills`, `${user}/.codex/skills`],
      },
      mcp: json(`${home}/mcp.json`),
      // `{"version": 1, "hooks": {...}}`.
      hooks: { style: "entries", file: `${home}/hooks.json`, format: "json", seed: { version: 1 } },
      project: {
        instructions: ["AGENTS.md"],
        rules: [".cursor/rules"],
        skills: [".cursor/skills", ".agents/skills"],
      },
    };
  },

  // The Copilot CLI (1.0.117), its built-in help: `COPILOT_HOME`, `copilot-instructions.md`,
  // `instructions/`, `agents/`, `skills/` (and `~/.agents/skills` unless `COPILOT_HOME` moves the
  // home), `mcp-config.json`.
  "github-copilot": (place) => {
    const home = envDir(place, "COPILOT_HOME") ?? `${userOf(place)}/.copilot`;
    const moved = Boolean(place.env.COPILOT_HOME?.trim());
    return {
      home,
      instructions: { file: `${home}/copilot-instructions.md` },
      rules: [`${home}/instructions`],
      subagents: { dir: `${home}/agents` },
      skills: {
        dir: `${home}/skills`,
        ...(moved ? {} : { also: [`${userOf(place)}/.agents/skills`] }),
      },
      mcp: json(`${home}/mcp-config.json`),
      // docs.github.com `copilot/how-tos/copilot-cli/add-custom-instructions`.
      project: {
        instructions: [
          ".github/copilot-instructions.md",
          "AGENTS.md",
          "CLAUDE.md",
          ".claude/CLAUDE.md",
          "GEMINI.md",
        ],
        rules: [".github/instructions"],
        skills: COPILOT_PROJECT_SKILLS,
      },
    };
  },

  // microsoft/vscode, `promptFileLocations.ts` and `promptsServiceImpl.ts`: the default folders of
  // skills, instructions and agents, each a `chat.*Locations` setting can turn off, under the
  // literal `~/.copilot` and `~/.claude`; the default profile's `mcp.json` in the user data folder.
  // The memory tool's `/memories/` (`extensions/copilot/src/extension/tools/node/memoryTool.tsx`):
  // `memory-tool/memories` in the extension's global storage. Its repo memories sit in per-workspace
  // storage, which no user-level path names.
  "copilot-chat": (place) => {
    const user = vscodeUser(place);
    return {
      home: vscodeHome(place),
      instructions: {
        file: `${user}/.copilot/copilot-instructions.md`,
        also: [`${user}/.claude/CLAUDE.md`],
      },
      memory: {
        dirs: vscodeDataDirs(place).map(
          (dir) => `${dir}/User/globalStorage/github.copilot-chat/memory-tool/memories`,
        ),
      },
      rules: [`${user}/.copilot/instructions`, `${user}/.claude/rules`],
      subagents: { dir: `${user}/.copilot/agents`, also: [`${user}/.claude/agents`] },
      skills: {
        dir: `${user}/.copilot/skills`,
        also: [`${user}/.agents/skills`, `${user}/.claude/skills`],
      },
      mcp: {
        files: vscodeDataDirs(place).map((dir) => `${dir}/User/mcp.json`),
        format: "jsonc",
        key: ["servers"],
      },
      project: {
        instructions: [
          ".github/copilot-instructions.md",
          "AGENTS.md",
          "CLAUDE.md",
          ".claude/CLAUDE.md",
        ],
        rules: [".github/instructions", ".claude/rules"],
        skills: COPILOT_PROJECT_SKILLS,
      },
    };
  },

  // https://github.com/earendil-works/pi, `packages/coding-agent/src/config.ts` (`PI_CODING_AGENT_DIR`)
  // and `src/core/resource-loader.ts`: the first context file found, then SYSTEM.md and
  // APPEND_SYSTEM.md; `docs/skills.md` and `docs/mcp.md`.
  pi: (place) => {
    const home = envDir(place, "PI_CODING_AGENT_DIR") ?? `${userOf(place)}/.pi/agent`;
    return {
      home,
      instructions: {
        file: `${home}/AGENTS.md`,
        overrides: [`${home}/AGENTS.override.md`],
        fallbacks: [`${home}/AGENTS.MD`, `${home}/CLAUDE.md`, `${home}/CLAUDE.MD`],
        also: [`${home}/SYSTEM.md`, `${home}/APPEND_SYSTEM.md`],
      },
      skills: { dir: `${home}/skills`, also: [`${userOf(place)}/.agents/skills`] },
      mcp: json(`${home}/mcp.json`),
      project: {
        instructions: ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"],
        skills: [".pi/skills", ".agents/skills"],
      },
    };
  },

  // https://kiro.dev/docs: steering files in `~/.kiro/steering`, skills in `~/.kiro/skills`, MCP
  // servers in `~/.kiro/settings/mcp.json`.
  "kiro-cli": (place) => {
    const home = `${userOf(place)}/.kiro`;
    return {
      home,
      rules: [`${home}/steering`],
      skills: { dir: `${home}/skills` },
      mcp: json(`${home}/settings/mcp.json`),
      project: {
        instructions: ["AGENTS.md"],
        rules: [".kiro/steering"],
        skills: [".kiro/skills", ".agents/skills"],
      },
    };
  },

  // Windsurf 3.15.14's bundle: `~/.codeium/windsurf` with `memories/global_rules.md`, `skills`
  // (and `~/.agents/skills`, and `~/.claude/skills` unless its setting turns that off) and
  // `mcp_config.json`. For the project paths, see Devin's `cli/reference/configuration/read-config-from` Windsurf imports.
  windsurf: (place) => {
    const user = userOf(place);
    const home = `${user}/.codeium/windsurf`;
    return {
      home,
      instructions: { file: `${home}/memories/global_rules.md` },
      skills: { dir: `${home}/skills`, also: [`${user}/.agents/skills`, `${user}/.claude/skills`] },
      mcp: json(`${home}/mcp_config.json`),
      project: {
        instructions: ["AGENTS.md", ".windsurfrules", ".windsurf/global_rules.md"],
        rules: [".windsurf/rules"],
        skills: [".windsurf/skills", ".agents/skills", ".codeium/skills"],
      },
    };
  },

  // https://github.com/MoonshotAI/kimi-code at de1460e, `docs/en/configuration/data-locations.md`
  // (`KIMI_CODE_HOME` moves the config, global `AGENTS.md`, `skills`, `agents` and `mcp.json`, and
  // not the generic `~/.agents` folders), `customization/skills.md`, `agents.md` and `mcp.md`.
  // `agent/profile/context.ts` loads the Kimi file, then the first readable nonempty plain name.
  "kimi-code-cli": (place) => {
    const user = userOf(place);
    const home = envDir(place, "KIMI_CODE_HOME") ?? `${user}/.kimi-code`;
    return {
      home,
      instructions: {
        file: `${home}/AGENTS.md`,
        also: [`${user}/.agents/AGENTS.md`, `${user}/.agents/agents.md`],
      },
      subagents: { dir: `${home}/agents`, also: [`${user}/.agents/agents`] },
      skills: { dir: `${home}/skills`, also: [`${user}/.agents/skills`] },
      mcp: json(`${home}/mcp.json`),
      project: {
        instructions: [".kimi-code/AGENTS.md", "AGENTS.md", "agents.md"],
        skills: [".kimi-code/skills", ".agents/skills"],
      },
    };
  },

  // https://antigravity.google/docs, `rules`, `skills`, `subagents`, `mcp` and `hooks` (the .md of each
  // page): the Antigravity CLI (`agy`) and App share `~/.gemini/config`. The docs name no variable that
  // moves it. The CLI also reads `~/.gemini/antigravity-cli/skills` and `~/.gemini/skills`, which the
  // App does not. The `~/.gemini/antigravity/skills` folder is for the IDE.
  "antigravity-cli": (place) => {
    const user = userOf(place);
    const home = `${user}/.gemini/config`;
    return {
      home,
      instructions: {
        file: `${home}/AGENTS.md`,
        also: [`${home}/GEMINI.md`, `${user}/.gemini/AGENTS.md`, `${user}/.gemini/GEMINI.md`],
      },
      rules: [`${home}/rules`],
      subagents: { dir: `${home}/agents` },
      skills: {
        dir: `${home}/skills`,
        also: [`${user}/.gemini/antigravity-cli/skills`, `${user}/.gemini/skills`],
      },
      mcp: json(`${home}/mcp_config.json`),
      project: {
        instructions: ["AGENTS.md", "GEMINI.md", ".agents/AGENTS.md", ".agents/GEMINI.md"],
        rules: [".agents/rules", ".agent/rules"],
        skills: [".agents/skills", ".agent/skills"],
      },
    };
  },

  // https://fx.sh/docs (Vercel Labs' fx, `llms-full.txt`): `configuration` (`FX_HOME` replaces `~/.fx`),
  // `AGENTS.md` (`~/.fx/AGENTS.md` or `$FX_HOME/AGENTS.md`), `skills` (discovery roots) and
  // `capabilities/mcp/protocol#profile-fields` (`~/.fx/mcp.json`, servers under `mcpServers`, and
  // fx still loads a file that uses `mcp`). Agents are profile folders (`~/.fx/agents/<name>/profile.json`), not files, so no
  // subagents cell.
  fx: (place) => {
    const user = userOf(place);
    const home = envDir(place, "FX_HOME") ?? `${user}/.fx`;
    return {
      home,
      instructions: { file: `${home}/AGENTS.md` },
      skills: {
        dir: `${home}/skills`,
        also: [
          `${user}/.config/opencode/skills`,
          `${user}/.codex/skills`,
          `${user}/.claude/skills`,
          `${user}/.agents/skills`,
          `${user}/.claw/skills`,
        ],
      },
      mcp: json(`${home}/mcp.json`),
      project: {
        instructions: ["AGENTS.md"],
        skills: [
          ".fx/skills",
          "skills",
          ".opencode/skills",
          ".codex/skills",
          ".claude/skills",
          ".agents/skills",
          ".claw/skills",
        ],
      },
    };
  },

  // https://dev.meta.ai/docs/muse-code (Meta's Muse Code): `configuration` (`~/.config/muse/settings.json`,
  // the instruction files it walks up for), `extending` (skills, hooks, `mcp_servers`) and `agents`.
  // Its machine-wide instruction file is not named, so there is no user-level instructions cell.
  muse: (place) => {
    const user = userOf(place);
    const home = `${configHome(place)}/muse`;
    return {
      home,
      subagents: { dir: `${home}/agents` },
      skills: {
        dir: `${home}/skills`,
        also: [`${user}/.agents/skills`, `${user}/.claude/skills`, `${codexHome(place)}/skills`],
      },
      mcp: { files: [`${home}/settings.json`], format: "json", key: ["mcp_servers"] },
      project: {
        instructions: ["AGENTS.md", "CLAUDE.md", ".agents/AGENTS.md", ".claude/CLAUDE.md"],
        skills: [".agents/skills", ".codex/skills", ".claude/skills"],
      },
    };
  },
};

/** Where `agent` keeps what it reads at user level, for the machine `place` describes. */
export const agentLocations = (agent: AgentId, place: Place): AgentLocations => TABLE[agent](place);
