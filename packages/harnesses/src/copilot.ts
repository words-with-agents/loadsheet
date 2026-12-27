// GitHub Copilot CLI (`copilot`): what is installed for the user, and from its session logs
// (`copilot-transcripts.ts`) each session's skill listing, skill uses, turns, tools and tokens.
//
// Source: the CLI itself (1.0.117): the files appendix of its built-in help (`settings.json`,
// `config.json`, `mcp-config.json`, `copilot-instructions.md`, `instructions/`, `agents/`,
// `skills/`, `installed-plugins/`, `session-state/`), its help on skills (personal folders, plugin
// skills named `<plugin>:<skill>`, the first of a name wins) and on `COPILOT_HOME` and
// `COPILOT_SKILLS_DIRS`, its bundle (`cli-main.js`: `disabledMcpServers`, `disabledSkills` and
// `enabledPlugins` in `settings.json`, `installedPlugins` in `config.json`), and a real session's
// system prompt for how a skill is listed.
//
// Left out: the `skillDirectories` setting, `--config-dir` and `--plugin-dir`, which name folders
// a source list fixed before config is read cannot follow; `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`,
// whose files are not established; the skills, agents and plugins the CLI bundles; and the
// GitHub MCP server it adds when signed in, which no file names. Before `COPILOT_HOME` existed the
// CLI kept these files under `$XDG_CONFIG_HOME/.copilot` and `$XDG_STATE_HOME/.copilot`; it moves
// them to its home when it starts, so only the home is read.
import { defineHarness, once, sha256, type Files, type Place, isRecord } from "@loadsheet/kit";
import type { Item, Scope } from "@loadsheet/schema";
import { copilotTranscripts } from "./copilot-transcripts.ts";
import {
  envDir,
  filesDirectlyIn,
  findSkills,
  instructionItem,
  jsonMcpItems,
  keyOf,
  mapInventory,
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
import { stringList } from "./json.ts";
import { agentLocations } from "whohosts/paths";
import { skillsLockPath } from "./managed.ts";
import { packInventory } from "./pack.ts";
import { normalPath } from "./path.ts";
import { frontmatterOf, readSkillMd } from "./skill-md.ts";

const HARNESS = "copilot";

/** Copilot CLI's home: `COPILOT_HOME`, else `~/.copilot`. */
export const copilotHome = (place: Place) => agentLocations("github-copilot", place).home;

/** Where a plugin's manifest may sit, in the order Copilot looks. */
const MANIFESTS = [
  "plugin.json",
  ".plugin/plugin.json",
  ".github/plugin/plugin.json",
  ".claude-plugin/plugin.json",
];

/** The folders `COPILOT_SKILLS_DIRS` names, comma-separated, `~` for home. */
const envSkillDirs = (place: Place) =>
  (place.env.COPILOT_SKILLS_DIRS ?? "")
    .split(",")
    .map((dir) => dir.trim())
    .filter(Boolean)
    .map((dir) => envDir({ ...place, env: { COPILOT_SKILLS_DIRS: dir } }, "COPILOT_SKILLS_DIRS")!);

/**
 * The entry Copilot lists for a skill in `<available_skills>`, with its newline: name,
 * description and where it came from, unescaped.
 */
export const copilotListedChars = (
  name: string,
  description: string | undefined,
  location: string,
) =>
  [
    "<skill>",
    `  <name>${name}</name>`,
    `  <description>${description ?? ""}</description>`,
    `  <location>${location}</location>`,
    "</skill>",
    "",
  ].join("\n").length;

/** An installed plugin: its name, and its folder as Files keys it. */
interface Plugin {
  readonly name: string;
  readonly dir: string;
}

/** The plugins `config.json` records as installed and neither it nor `settings.json` turns off. */
const installedPlugins = (
  config: Record<string, unknown>,
  settings: Record<string, unknown>,
  home: string,
  place: Place,
): Plugin[] => {
  const switches = isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {};
  const plugins: Plugin[] = [];
  for (const entry of Array.isArray(config.installedPlugins) ? config.installedPlugins : []) {
    if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name) continue;
    const marketplace = typeof entry.marketplace === "string" ? entry.marketplace : "";
    const id = marketplace ? `${entry.name}@${marketplace}` : entry.name;
    const enabled = switches[id] ?? switches[entry.name] ?? entry.enabled;
    if (enabled === false) continue;
    const root = `${home}/installed-plugins`;
    const cached =
      typeof entry.cache_path === "string" ? keyOf(normalPath(entry.cache_path), place) : undefined;
    const dir =
      cached !== undefined && cached.startsWith(`${root}/`)
        ? cached
        : `${root}/${marketplace || "_direct"}/${entry.name}`;
    plugins.push({ name: entry.name, dir });
  }
  return plugins;
};

/** The relative folders a manifest's field names, or `fallback`. */
const manifestDirs = (value: unknown, fallback: string) => {
  const dirs = (Array.isArray(value) ? value : [value]).filter(
    (dir): dir is string => typeof dir === "string" && dir.length > 0,
  );
  return (dirs.length > 0 ? dirs : [fallback]).map((dir) => normalPath(dir.replace(/^\.\//u, "")));
};

/**
 * A custom agent file's name: its frontmatter's, else the file's without `.agent.md`,
 * `.chatmode.md` or `.md`.
 */
const agentName = (file: string, name: string | undefined) =>
  name ?? file.slice(file.lastIndexOf("/") + 1).replace(/(?:\.agent|\.chatmode)?\.md$/u, "");

/**
 * The custom agents directly in `dir`: each `.md` file, or each file `pattern` matches, named as
 * `agentName` says, `<plugin>:` before a plugin's.
 */
export const agentItems = async (
  harness: string,
  files: Files,
  dir: string,
  owner?: { scope: Scope; pack: string },
  pattern = /\.md$/u,
): Promise<Item[]> =>
  mapInventory(filesDirectlyIn(files, dir, pattern), async ({ path: file }) => {
    const source = await files.text(file);
    if (source === undefined) return undefined;
    const md = once(files, readSkillMd, source);
    const base = agentName(file, md.name);
    const name = owner ? `${owner.pack}:${base}` : base;
    return {
      id: `subagent:${name}`,
      ref: { kind: "subagent", name },
      harnesses: [harness],
      scope: owner?.scope ?? "user",
      ...(owner ? { pack: owner.pack } : {}),
      managedBy: owner ? "plugin" : "hand",
      path: file,
      digest: await once(files, sha256, source),
      chars: { listed: plainListedChars(name, md.description), body: md.bodyChars },
      modelInvocable: true,
      ...(md.description ? { description: md.description } : {}),
      ...frontmatterOf(md),
    };
  });

const machineInventory = async (files: Files, given?: Place): Promise<Item[]> => {
  const place = placeOr(given);
  const home = keyOf(copilotHome(place), place);
  const [settings, config] = await Promise.all([
    readJsonc(files, `${home}/settings.json`),
    readJsonc(files, `${home}/config.json`),
  ]);
  const plugins = installedPlugins(config, settings, home, place);
  const manifestEntries = await mapInventory(plugins, async (plugin) => {
    let manifest: Record<string, unknown> = {};
    for (const at of MANIFESTS) {
      const read = await readJsonc(files, `${plugin.dir}/${at}`);
      if (Object.keys(read).length > 0) {
        manifest = read;
        break;
      }
    }
    return [plugin.name, manifest] as const;
  });
  const manifests = new Map<string, Record<string, unknown>>(manifestEntries);

  // Skills: personal (Copilot's home, then `~/.agents` unless `COPILOT_HOME` moves the home), then
  // the plugins', then `COPILOT_SKILLS_DIRS`. The first of a name wins.
  const personal = [home, ...(place.env.COPILOT_HOME?.trim() ? [] : [userKey(place, ".agents")])];
  const skillSources: { dir: string; location: string; plugin?: string }[] = [
    ...personal.map((dir) => ({ dir: `${dir}/skills`, location: "user" })),
    ...plugins.flatMap((plugin) =>
      manifestDirs(manifests.get(plugin.name)?.skills, "skills").map((dir) => ({
        dir: `${plugin.dir}/${dir}`,
        location: "plugin",
        plugin: plugin.name,
      })),
    ),
    ...envSkillDirs(place).map((dir) => ({ dir: keyOf(dir, place), location: "user" })),
  ];
  const found = (
    await mapInventory(skillSources, async ({ dir, location, plugin }) => {
      const skills = await findSkills(files, { dir, depth: 1 });
      return skills.map((skill): { skill: FoundSkill; location: string; plugin?: string } => ({
        skill: plugin ? { ...skill, name: `${plugin}:${skill.name}` } : skill,
        location,
        ...(plugin ? { plugin } : {}),
      }));
    })
  ).flat();
  const disabled = new Set(stringList(settings.disabledSkills));
  const skillItems = await mapInventory(
    oneByKey(found, (entry) => entry.skill.name, "first"),
    ({ skill, location, plugin }) => {
      const off = disabled.has(skill.name) || skill.skill.disableModelInvocation;
      // A skill without a description is listed with an empty one.
      const listed = off ? 0 : copilotListedChars(skill.name, skill.skill.description, location);
      return skillItem(
        files,
        HARNESS,
        skill,
        { listed, modelInvocable: !off },
        plugin ? { scope: "plugin", pack: plugin } : undefined,
      );
    },
  );

  // Custom agents: personal, then the plugins'.
  const agentDirs: { dir: string; owner?: { scope: Scope; pack: string } }[] = [
    { dir: `${home}/agents` },
    ...plugins.flatMap((plugin) =>
      manifestDirs(manifests.get(plugin.name)?.agents, "agents").map((dir) => ({
        dir: `${plugin.dir}/${dir}`,
        owner: { scope: "plugin" as const, pack: plugin.name },
      })),
    ),
  ];

  // Personal instructions: `copilot-instructions.md`, and every `*.instructions.md` below `instructions/`.
  const instructionFiles = [
    `${home}/copilot-instructions.md`,
    ...pathsWithPrefix(files, `${home}/instructions/`).filter((path) =>
      path.endsWith(".instructions.md"),
    ),
  ];

  // MCP servers: `mcp-config.json`, then the plugins in load order. The last definition wins.
  const off = new Set(stringList(settings.disabledMcpServers));
  const keep = (name: string) => !off.has(name);
  const mcpPath = `${home}/mcp-config.json`;

  const [agentGroups, instructionItems, ownMcp, pluginMcpGroups] = await Promise.all([
    mapInventory(agentDirs, ({ dir, owner }) => agentItems(HARNESS, files, dir, owner)),
    mapInventory(instructionFiles, async (path) => {
      const source = await files.text(path);
      return source === undefined
        ? undefined
        : instructionItem(files, HARNESS, { name: path, path, source });
    }),
    readJsonc(files, mcpPath).then((json) => jsonMcpItems(HARNESS, json.mcpServers, mcpPath, keep)),
    mapInventory(plugins, async (plugin) => {
      const declared = manifests.get(plugin.name)?.mcpServers;
      const path = `${plugin.dir}/${typeof declared === "string" ? normalPath(declared.replace(/^\.\//u, "")) : ".mcp.json"}`;
      const servers = isRecord(declared) ? declared : (await readJsonc(files, path)).mcpServers;
      const owner = { scope: "plugin" as const, pack: plugin.name };
      return jsonMcpItems(HARNESS, servers, path, keep, owner);
    }),
  ]);
  const mcpItems = oneByKey([...ownMcp, ...pluginMcpGroups.flat()], (item) => item.id, "last");
  return [...skillItems, ...agentGroups.flat(), ...instructionItems, ...mcpItems];
};

/**
 * GitHub Copilot CLI: what it has installed for the user, and from each session's `events.jsonl`
 * its skill listing, skill uses and usage.
 */
export const copilot = defineHarness({
  id: HARNESS,
  signals: {
    ...NO_USAGE,
    // The system prompt holds `<available_skills>` as sent, names past its budget included.
    listing: "exact",
    // `skill.invoked` says whether the agent or the user invoked a skill.
    modelUse: "exact",
    userUse: "exact",
    // Each model call's `session.usage_record` holds its tokens, model and prompt limit.
    tokens: "exact",
    usage: "exact",
    // A turn runs from a typed prompt to its last model turn; `abort` marks one stopped.
    turns: "exact",
    hours: "exact",
    tools: "exact",
  },
  inventory: (files: Files) =>
    packInventory(files, {
      harness: HARNESS,
      listedChars: (name, skill) => copilotListedChars(name, skill.description, "user"),
    }),
  machine: {
    home: copilotHome,
    installRoots: (place) => {
      const home = copilotHome(place);
      return [
        "session-state",
        "installed-plugins",
        "config.json",
        "settings.json",
        "mcp-config.json",
      ].map((entry) => `${home}/${entry}`);
    },
    sources: (place) => {
      const home = copilotHome(place);
      const user = trimSlash(place.home);
      return [
        `${home}/skills`,
        `${home}/agents`,
        `${home}/instructions`,
        `${home}/copilot-instructions.md`,
        `${home}/mcp-config.json`,
        `${home}/settings.json`,
        `${home}/config.json`,
        `${home}/installed-plugins`,
        ...(place.env.COPILOT_HOME?.trim() ? [] : [`${user}/.agents/skills`]),
        ...envSkillDirs(place),
        skillsLockPath(user, place.env),
      ];
    },
    inventory: machineInventory,
    roots: (place) => [`${copilotHome(place)}/session-state`],
    transcripts: copilotTranscripts,
  },
});
