// Grok (xAI's coding agent CLI, `grok`): what is installed for the user, and from its session
// folders (`grok-sessions.ts`) its sessions, compactions and tokens per project. loadsheet reads
// none of its transcripts' listings or uses, so every other signal is `none`.
//
// Source: the user guide the Grok CLI installs with itself (1.0.92), in `~/.grok/docs/user-guide/`:
// `08-skills.md` (skill and command folders, their order, `[skills]`, bundled skills),
// `12-project-rules.md` (instruction files and rules folders), `07-mcp-servers.md` (MCP sources and
// their order), `05-configuration.md` and `26-config-reference.md` (`GROK_HOME`, the
// `[compat.claude]` and `[compat.cursor]` cells and their `GROK_*_ENABLED` variables).
//
// Left out: plugins (Grok's own and the Claude plugins it reads); their install layout and
// enablement are not established from the guide. `[skills] paths` and `[paths] extra_rule_dirs`
// name folders anywhere, which a source list fixed before config is read cannot follow. Skills a
// managed workspace syncs from its server. How Grok words its skill listing is not documented, so a
// skill's listed size is the plain `- name: description` form.
import { defineHarness, once, sha256, type Files, type Place, isRecord } from "@loadsheet/kit";
import type { Item } from "@loadsheet/schema";
import { readCodexConfig, readTomlFlags } from "./codex-toml.ts";
import { grokHome, grokSessions } from "./grok-sessions.ts";
import {
  envFlag,
  filesDirectlyIn,
  findSkills,
  instructionItem,
  instructionName,
  jsonMcpItems,
  keyOf,
  mapInventory,
  mcpItem,
  NO_USAGE,
  oneByKey,
  pathsWithPrefix,
  placeOr,
  plainListedChars,
  readJsonc,
  skillItem,
  trimSlash,
  userKey,
  type FoundSkill,
} from "./inventory.ts";
import { GROK_INSTRUCTION_FILES } from "whohosts/paths";
import { readManagers, skillsLockPath } from "./managed.ts";
import { packInventory } from "./pack.ts";
import { readSkillMd, splitFrontmatter } from "./skill-md.ts";

const HARNESS = "grok";

/** The instruction files Grok loads from a folder, every one present, in this order. */
const NAMED_FILES = GROK_INSTRUCTION_FILES;

/** Cursor's own default skills, which Grok always filters out. The guide names these three. */
const CURSOR_DEFAULTS = new Set(["shell", "canvas", "statusline"]);

type Vendor = "claude" | "cursor";
type Cell = "agents" | "rules" | "skills" | "mcps";

/** A `[compat.<vendor>]` cell: its `GROK_<VENDOR>_<CELL>_ENABLED` variable, else config.toml, else on. */
const compat = (
  flags: ReadonlyMap<string, boolean | string[]>,
  place: Place,
  vendor: Vendor,
  cell: Cell,
) => {
  const fromEnv = envFlag(place, `GROK_${vendor.toUpperCase()}_${cell.toUpperCase()}_ENABLED`);
  const fromConfig = flags.get(`compat.${vendor}.${cell}`);
  return fromEnv ?? (typeof fromConfig === "boolean" ? fromConfig : true);
};

const strings = (value: boolean | string[] | undefined) => (Array.isArray(value) ? value : []);

/** The `*.md` files directly in a commands folder, each a skill named after its file, as Claude Code names a command. */
const commandSkills = async (files: Files, dir: string): Promise<FoundSkill[]> => {
  const managers = await readManagers(files, dir);
  return mapInventory(filesDirectlyIn(files, dir), async ({ path: file, name: base }) => {
    const source = await files.text(file);
    if (source === undefined) return undefined;
    const name = base.slice(0, -3);
    const skill = once(files, readSkillMd, source);
    return { file, path: file, folder: name, name, source, skill, manager: managers(name) };
  });
};

/** The name Grok dedupes a skill by: spaces and underscores become hyphens. */
const grokName = (found: FoundSkill) => found.name.replace(/[\s_]+/gu, "-");

/** What Grok lists for a skill: its description, or the first paragraph of its body without one. */
const grokDescription = (found: FoundSkill) => {
  if (found.skill.description) return found.skill.description;
  const paragraph = splitFrontmatter(found.source)
    .body.trim()
    .split(/\n\s*\n/u)[0];
  return paragraph?.split(/\s+/u).filter(Boolean).join(" ") || undefined;
};

const machineInventory = async (files: Files, given?: Place): Promise<Item[]> => {
  const place = placeOr(given);
  const home = keyOf(grokHome(place), place);
  const configPath = `${home}/config.toml`;
  const configText = (await files.text(configPath)) ?? "";
  const flags = once(files, readTomlFlags, configText);
  const on = (vendor: Vendor, cell: Cell) => compat(flags, place, vendor, cell);

  // Skills: Grok's home, `~/.agents`, then Claude's and Cursor's folders, then the bundled ones.
  // The first of a name wins, and a folder's `skills/` wins over its `commands/`.
  const cursorDir = userKey(place, ".cursor");
  const folders = [
    home,
    userKey(place, ".agents"),
    ...(on("claude", "skills") ? [userKey(place, ".claude")] : []),
    ...(on("cursor", "skills") ? [cursorDir] : []),
  ];
  const [folderSkills, bundledSkills] = await Promise.all([
    Promise.all(
      folders.map(async (folder) => {
        const [skills, commands] = await Promise.all([
          findSkills(files, { dir: `${folder}/skills`, depth: Infinity }),
          commandSkills(files, `${folder}/commands`),
        ]);
        return [
          ...(folder === cursorDir
            ? skills.filter((skill) => !CURSOR_DEFAULTS.has(skill.name))
            : skills),
          ...commands,
        ];
      }),
    ),
    findSkills(files, { dir: `${home}/bundled/skills`, depth: Infinity }),
  ]);
  const found = [...folderSkills.flat(), ...bundledSkills];

  // `[skills] ignore` hides a skill entirely; `[skills] disabled` keeps it out of the prompt.
  const ignored = strings(flags.get("skills.ignore")).map((path) =>
    path.startsWith("~/") ? path : keyOf(trimSlash(path), place),
  );
  const disabled = new Set(strings(flags.get("skills.disabled")));
  const exact = new Set(ignored);
  const isIgnored = (skill: FoundSkill): boolean => {
    if (exact.has(skill.path) || exact.has(skill.file)) return true;
    for (let i = skill.path.indexOf("/"); i !== -1; i = skill.path.indexOf("/", i + 1)) {
      if (exact.has(skill.path.slice(0, i))) return true;
    }
    return false;
  };
  const visible = exact.size === 0 ? found : found.filter((skill) => !isIgnored(skill));
  const skillItems = await mapInventory(oneByKey(visible, grokName, "first"), (skill) => {
    const off =
      disabled.has(skill.name) ||
      disabled.has(grokName(skill)) ||
      skill.skill.disableModelInvocation;
    const listed = off ? 0 : plainListedChars(grokName(skill), grokDescription(skill));
    return skillItem(files, HARNESS, skill, { listed, modelInvocable: !off });
  });

  // Instructions: the named files and `rules/*.md` of Grok's home, then of `~/.claude` and
  // `~/.cursor` as their cells allow.
  const instructionFolders = [
    { dir: home, display: "~/.grok", named: true, rules: true },
    {
      dir: userKey(place, ".claude"),
      display: "~/.claude",
      named: on("claude", "agents"),
      rules: on("claude", "rules"),
    },
    {
      dir: cursorDir,
      display: "~/.cursor",
      named: on("cursor", "agents"),
      rules: on("cursor", "rules"),
    },
  ];
  const instructionSpecs: { name: string; path: string }[] = [];
  for (const { dir, display, named, rules } of instructionFolders) {
    if (named) {
      for (const file of NAMED_FILES) {
        const path = `${dir}/${file}`;
        instructionSpecs.push({ name: instructionName(`${display}/${file}`), path });
      }
    }
    if (rules) {
      const prefix = `${dir}/rules/`;
      for (const path of pathsWithPrefix(files, prefix)) {
        const rest = path.slice(prefix.length);
        if (rest.endsWith(".md") && !rest.includes("/")) {
          instructionSpecs.push({
            name: instructionName(`${display}${path.slice(dir.length)}`),
            path,
          });
        }
      }
    }
  }
  const instructionItems = await mapInventory(instructionSpecs, async ({ name, path }) => {
    const source = await files.text(path);
    return source === undefined
      ? undefined
      : instructionItem(files, HARNESS, { name, path, source });
  });

  // MCP servers: config.toml, then `~/.claude.json`, then `~/.cursor/mcp.json`; a name once.
  const off = new Set(strings(flags.get("disabled_mcp_servers")));
  const seen = new Set<string>();
  const keep = (name: string) => {
    if (off.has(name) || seen.has(name)) return false;
    seen.add(name);
    return true;
  };
  const mcpItems: Item[] = [];
  const configDigest = await once(files, sha256, configText);
  for (const [server, enabled] of once(files, readCodexConfig, configText).mcpServers) {
    if (!enabled) {
      seen.add(server);
      continue;
    }
    if (keep(server)) mcpItems.push(mcpItem(HARNESS, server, configPath, configDigest));
  }
  const vendorMcps = (
    [
      ["claude", userKey(place, ".claude.json")],
      ["cursor", userKey(place, ".cursor/mcp.json")],
    ] as const
  ).filter(([vendor]) => on(vendor, "mcps"));
  const vendorJsons = await Promise.all(vendorMcps.map(([, path]) => readJsonc(files, path)));
  for (let i = 0; i < vendorMcps.length; i += 1) {
    const path = vendorMcps[i]![1];
    const servers = vendorJsons[i]!.mcpServers;
    if (isRecord(servers)) mcpItems.push(...(await jsonMcpItems(HARNESS, servers, path, keep)));
  }
  return [...skillItems, ...instructionItems, ...mcpItems];
};

/** Grok: what it has installed for the user, and its usage per project. */
export const grok = defineHarness({
  id: HARNESS,
  signals: { ...NO_USAGE, usage: "exact" },
  inventory: (files: Files) => packInventory(files, { harness: HARNESS }),
  machine: {
    home: grokHome,
    sources: (place) => {
      const home = grokHome(place);
      const user = trimSlash(place.home);
      const folders = (dir: string) => [
        `${dir}/skills`,
        `${dir}/commands`,
        `${dir}/rules`,
        ...NAMED_FILES.map((name) => `${dir}/${name}`),
      ];
      return [
        ...folders(home),
        `${home}/bundled/skills`,
        `${home}/config.toml`,
        `${user}/.agents/skills`,
        `${user}/.agents/commands`,
        ...folders(`${user}/.claude`),
        ...folders(`${user}/.cursor`),
        `${user}/.claude.json`,
        `${user}/.cursor/mcp.json`,
        skillsLockPath(user, place.env),
      ];
    },
    inventory: machineInventory,
    stores: () => [grokSessions],
  },
});
