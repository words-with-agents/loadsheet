// OpenCode (`opencode`): what is installed for the user, and from its database (`opencode-db.ts`)
// its sessions, compactions and tokens per project. Each session's tokens are one sum, so usage
// is `inferred`; loadsheet reads none of its listings or uses, so every other signal is `none`.
//
// Source: https://github.com/anomalyco/opencode (branch `dev`), the docs in
// `services/site/src/docs/content/`: `config.mdx` (where config lives, and that its files merge),
// `skills.mdx` (skill sources, their order, ids, `opencode/autoinvoke`), `instructions.mdx` (the
// global AGENTS.md and its CLAUDE.md fallback), `mcp-servers.mdx` and `migrate-v1.mdx` (V2
// `mcp.servers` and V1 `mcp`); `packages/util/src/global-roots.ts` (`$XDG_CONFIG_HOME/opencode`,
// else `~/.config/opencode`); and `packages/core/src/config.ts` with `config/discovery.ts` (a
// folder's `opencode.json`, then its `opencode.jsonc`, loaded in that order).
//
// Left out: plugins (`<config>/plugins/`), which are JavaScript code rather than context loadsheet
// tracks; the folders and files the config's `skills` and `instructions` arrays add, which a
// source list fixed before config is read cannot follow; built-in skills. OpenCode's skill listing
// holds each skill's id, name and description; its exact wording is not documented, so a skill's
// listed size is the plain `- name: description` form.
import { defineHarness, type Files, type Place, isRecord } from "@loadsheet/kit";
import type { Item } from "@loadsheet/schema";
import {
  envFlag,
  findSkills,
  frontmatterText,
  hasPath,
  instructionItem,
  instructionName,
  keyOf,
  mapInventory,
  mcpConfigDigest,
  mcpItem,
  NO_USAGE,
  oneByKey,
  placeOr,
  plainListedChars,
  readJsonc,
  skillItem,
  trimSlash,
  userKey,
  type FoundSkill,
} from "./inventory.ts";
import { agentLocations } from "whohosts/paths";
import { skillsLockPath } from "./managed.ts";
import { opencodeDb } from "./opencode-db.ts";
import { packInventory } from "./pack.ts";
import { splitFrontmatter } from "./skill-md.ts";

const HARNESS = "opencode";

/** How deep OpenCode searches a skill source: six folders below it. */
const DEPTH = 6;
/** The global config files, in the order OpenCode merges them: a later one's fields win. */

/** OpenCode's config folder: `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`. */
const configDir = (place: Place) => agentLocations(HARNESS, place).home;

/**
 * Whether OpenCode lists the skill for the model: `metadata.opencode/autoinvoke` when it is a
 * boolean, which takes precedence, else not `disable-model-invocation`.
 */
const autoinvoke = (found: FoundSkill) => {
  const yaml = frontmatterText(found.source);
  if (yaml === undefined || (!yaml.includes("opencode/autoinvoke") && !yaml.includes("\\"))) {
    return !found.skill.disableModelInvocation;
  }
  const metadata = splitFrontmatter(found.source).data.metadata;
  const own = isRecord(metadata) ? metadata["opencode/autoinvoke"] : undefined;
  return typeof own === "boolean" ? own : !found.skill.disableModelInvocation;
};

interface ServerEntry {
  readonly name: string;
  readonly v1: boolean;
  /** Whether it says how to run the server, which a V1 entry must for loadsheet to take it as one. */
  readonly runs: boolean;
  readonly config: Record<string, unknown>;
}

/** A config file's MCP servers by format and name: V2's `mcp.servers` and V1's `mcp.<name>`. */
const configServers = async (files: Files, path: string) => {
  const servers = new Map<string, ServerEntry>();
  const mcp = (await readJsonc(files, path)).mcp;
  if (!isRecord(mcp)) return servers;
  for (const [name, config] of Object.entries(isRecord(mcp.servers) ? mcp.servers : {})) {
    const entry = isRecord(config) ? config : {};
    servers.set(`v2:${name}`, { name, v1: false, runs: true, config: entry });
  }
  for (const [name, config] of Object.entries(mcp)) {
    if (name === "servers" || !isRecord(config)) continue;
    const runs = "type" in config || "command" in config || "url" in config;
    servers.set(`v1:${name}`, { name, v1: true, runs, config });
  }
  return servers;
};

/**
 * The MCP servers of OpenCode's config files. OpenCode merges `opencode.json` and then
 * `opencode.jsonc`, the later file's fields overriding, so a server is settled on its merged
 * definition, at the last file that defines it, before a V2 one `disabled` or a V1 one not
 * `enabled` is dropped.
 */
const mcpServers = async (files: Files, paths: readonly string[]): Promise<Item[]> => {
  const merged = new Map<
    string,
    { name: string; v1: boolean; runs: boolean; path: string; config: Record<string, unknown> }
  >();
  const configs = await Promise.all(paths.map((path) => configServers(files, path)));
  for (let i = 0; i < paths.length; i += 1) {
    const path = paths[i]!;
    for (const [key, server] of configs[i]!) {
      const known = merged.get(key);
      // A V1 entry may only set fields, such as `enabled`, of a server another file defines.
      merged.set(key, {
        ...server,
        runs: server.runs || (known?.runs ?? false),
        path,
        config: { ...known?.config, ...server.config },
      });
    }
  }
  return mapInventory([...merged.values()], async ({ name, v1, runs, path, config }) => {
    if (!runs) return undefined;
    if (v1 ? config.enabled === false : config.disabled === true) return undefined;
    return mcpItem(HARNESS, name, path, await mcpConfigDigest(config));
  });
};

const machineInventory = async (files: Files, given?: Place): Promise<Item[]> => {
  const place = placeOr(given);
  const config = keyOf(configDir(place), place);
  const noClaudeSkills = envFlag(place, "OPENCODE_DISABLE_CLAUDE_CODE") === true;
  const noClaudePrompt =
    noClaudeSkills || envFlag(place, "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT") === true;

  // Skills, lowest precedence first: `~/.claude/skills`, `~/.agents/skills`, the config folder's.
  // A skill's id is its folder or file name, and a later source's skill of an id replaces it.
  const skillDirs = [
    ...(noClaudeSkills ? [] : [userKey(place, ".claude/skills")]),
    userKey(place, ".agents/skills"),
    `${config}/skills`,
  ];
  const found = (
    await Promise.all(skillDirs.map((dir) => findSkills(files, { dir, depth: DEPTH, flat: true })))
  ).flat();
  const skillItems = await mapInventory(
    oneByKey(found, (entry) => entry.folder, "last"),
    (skill) => {
      // Listed: a skill with a description that does not opt out of the list.
      const description = skill.skill.description;
      const listed =
        description && autoinvoke(skill) ? plainListedChars(skill.folder, description) : 0;
      return skillItem(files, HARNESS, skill, { listed, modelInvocable: listed > 0 });
    },
  );

  // Instructions: the config folder's AGENTS.md, or without one `~/.claude/CLAUDE.md`.
  const agents = `${config}/AGENTS.md`;
  const claude = userKey(place, ".claude/CLAUDE.md");
  const instructionEntries = (
    [
      [agents, "~/.config/opencode/AGENTS.md"],
      [claude, instructionName(claude)],
    ] as const
  ).filter(([path]) => !(path === claude && (noClaudePrompt || hasPath(files, agents))));
  const [instructionItems, mcpItems] = await Promise.all([
    mapInventory(instructionEntries, async ([path, name]) => {
      const source = await files.text(path);
      return source === undefined
        ? undefined
        : instructionItem(files, HARNESS, { name, path, source });
    }),
    mcpServers(
      files,
      agentLocations(HARNESS, place).mcp!.files.map((path) => keyOf(path, place)),
    ),
  ]);
  return [...skillItems, ...instructionItems, ...mcpItems];
};

/** OpenCode: what it has installed for the user; inventory only. */
export const opencode = defineHarness({
  id: HARNESS,
  signals: { ...NO_USAGE, usage: "inferred" },
  inventory: (files: Files) => packInventory(files, { harness: HARNESS }),
  machine: {
    home: configDir,
    sources: (place) => {
      const config = configDir(place);
      const home = trimSlash(place.home);
      return [
        `${home}/.claude/skills`,
        `${home}/.agents/skills`,
        `${config}/skills`,
        `${config}/AGENTS.md`,
        `${home}/.claude/CLAUDE.md`,
        ...agentLocations(HARNESS, place).mcp!.files,
        skillsLockPath(home, place.env),
      ];
    },
    inventory: machineInventory,
    stores: () => [opencodeDb],
  },
});
