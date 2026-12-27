// Windsurf's own configuration, not the native inventory of Devin Local. loadsheet reads none of
// its conversations, so it declares every usage signal `none`.
//
// Source: Windsurf 3.15.14's Linux bundle (product 1.141.2). The workbench
// (`out/vs/workbench/workbench.desktop.main.js`) keeps Windsurf's files in `~/.codeium/windsurf`
// (`codeiumDirPathSegments`) and names `mcp_config.json`, `memories/global_rules.md` and `skills`
// there; its global skill check also takes `~/.agents/skills`, and `~/.claude/skills` unless
// `devin.cascade.readClaudeCodeConfig` (else `windsurf.cascade.readClaudeCodeConfig`, default
// true) is false. Cascade tabs run Devin Local, the
// bundled `devin` CLI, by default (`devin.acp.preferredAgent`); the extension starts it with
// `WINDSURF_CODEIUM_DIR` set to that folder. Its Windsurf importer joins `memories` and
// `global_rules.md` onto it, reads `mcp_config.json` and respects `disabled: true`, and reads
// `skills/<name>/SKILL.md`, named after the folder and kept from the model when `triggers` leaves
// out `model` (its bundled docs: `reference/configuration/read-config-from.mdx`,
// `extensibility/skills/creating-skills.mdx`). macOS and Windows keep the same folder under home.
//
// Usage: the bundled language server does not run Cascade (it has no StartCascade,
// SendUserCascadeMessage or trajectory RPCs), and the store it keeps (`exa/cortex/proto_saver`) has
// an `encryptionKey`, so its `.pb` files are not plain protobuf. Devin Local writes its sessions,
// with model and total tokens, to the Devin CLI's own store (`sessions.db` or a folder store under
// its data folder, which `DEVIN_SESSIONS_DIR` moves). The extension moves neither, so Windsurf's
// sessions share it with the standalone CLI's, and no column tells the two apart.
//
// Left out: workspace `.windsurf/` and `.devin/` rules, workflows and skills, `.windsurfrules` and
// AGENTS.md, since a machine scan has no working folder; memories Cascade writes for itself, whose
// text is private; plugins, which come from a Devin Cloud account or `devin plugins install`;
// Devin Local's own `~/.config/devin` and `~/.devin` config and what it imports from other tools,
// which the standalone CLI loads too; the `windsurf-next`, `windsurf-insiders` and airgap folders,
// which separate builds read; `global_workflows`, which Devin Local does not run. How Cascade words its skill listing is not documented, so a
// skill's listed size is the plain `- name: description` form, and every folder counts.
import { defineHarness, type Files, type Place } from "@loadsheet/kit";
import type { Item } from "@loadsheet/schema";
import {
  envDir,
  findSkills,
  frontmatterText,
  instructionItem,
  jsonMcpItems,
  keyOf,
  mapInventory,
  mcpEnabled,
  NO_USAGE,
  placeOr,
  plainListedChars,
  readJsonc,
  skillItem,
  trimSlash,
  userKey,
} from "./inventory.ts";
import { agentLocations } from "whohosts/paths";
import { skillsLockPath } from "./managed.ts";
import { packInventory } from "./pack.ts";
import { splitFrontmatter, type SkillMd } from "./skill-md.ts";

const HARNESS = "windsurf";

const windsurfHome = (place: Place) => agentLocations(HARNESS, place).home;

/** The editor's user settings: `$XDG_CONFIG_HOME/Devin` on Linux, `~/Library/Application Support/Devin` on macOS. */
const settingsPaths = (place: Place) => [
  `${envDir(place, "XDG_CONFIG_HOME") ?? `${trimSlash(place.home)}/.config`}/Devin/User/settings.json`,
  `${trimSlash(place.home)}/Library/Application Support/Devin/User/settings.json`,
];

/** Whether Cascade reads `~/.claude/skills`: the `devin.` key when set, else the `windsurf.` key, else yes. */
const readsClaudeSkills = async (files: Files, place: Place) => {
  for (const path of settingsPaths(place)) {
    const settings = await readJsonc(files, keyOf(path, place));
    const value =
      settings["devin.cascade.readClaudeCodeConfig"] ??
      settings["windsurf.cascade.readClaudeCodeConfig"];
    if (typeof value === "boolean") return value;
  }
  return true;
};

/** Whether the model may call a skill: `triggers` defaults to `[user, model]`. */
const modelTriggered = (source: string) => {
  const yaml = frontmatterText(source);
  if (yaml === undefined || (!yaml.includes("triggers") && !yaml.includes("\\"))) return true;
  const { triggers } = splitFrontmatter(source).data;
  if (triggers === undefined) return true;
  const list = Array.isArray(triggers) ? triggers : [triggers];
  return list.some((trigger) => String(trigger).trim() === "model");
};

const skillEntry = (folder: string, skill: SkillMd, source: string) => {
  const modelInvocable = modelTriggered(source);
  return {
    name: folder,
    listed: modelInvocable ? plainListedChars(folder, skill.description) : 0,
    modelInvocable,
  };
};

const machineInventory = async (files: Files, given?: Place): Promise<Item[]> => {
  const place = placeOr(given);
  const home = keyOf(windsurfHome(place), place);

  // Skills: Windsurf's own, `~/.agents`'s, and Claude's unless the setting turns them off.
  const roots = [
    { dir: `${home}/skills`, depth: 1 },
    { dir: userKey(place, ".agents/skills"), depth: 1 },
    ...((await readsClaudeSkills(files, place))
      ? [{ dir: userKey(place, ".claude/skills"), depth: Infinity }]
      : []),
  ];
  const rulesPath = `${home}/memories/global_rules.md`;
  const mcpPath = `${home}/mcp_config.json`;
  const [skillItems, ruleItem, mcpItems] = await Promise.all([
    Promise.all(roots.map((root) => findSkills(files, root))).then((groups) =>
      mapInventory(groups.flat(), (skill) => {
        const entry = skillEntry(skill.folder, skill.skill, skill.source);
        return skillItem(files, HARNESS, { ...skill, name: entry.name }, entry);
      }),
    ),
    files.text(rulesPath).then((rules) => {
      if (rules === undefined) return undefined;
      const name = "~/.codeium/windsurf/memories/global_rules.md";
      return instructionItem(files, HARNESS, { name, path: rulesPath, source: rules });
    }),
    readJsonc(files, mcpPath).then((json) =>
      jsonMcpItems(HARNESS, json.mcpServers, mcpPath, mcpEnabled),
    ),
  ]);
  return [...skillItems, ...(ruleItem === undefined ? [] : [ruleItem]), ...mcpItems];
};

/** Windsurf's configuration; inventory only. */
export const windsurf = defineHarness({
  id: HARNESS,
  signals: NO_USAGE,
  inventory: (files: Files) =>
    packInventory(files, {
      harness: HARNESS,
      skillEntry,
    }),
  machine: {
    home: windsurfHome,
    sources: (place) => {
      const home = windsurfHome(place);
      const user = trimSlash(place.home);
      return [
        `${home}/skills`,
        `${home}/memories/global_rules.md`,
        `${home}/mcp_config.json`,
        `${user}/.agents/skills`,
        `${user}/.claude/skills`,
        ...settingsPaths(place),
        skillsLockPath(user, place.env),
      ];
    },
    inventory: machineInventory,
  },
});
