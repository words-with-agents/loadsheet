// Pi (the pi coding agent, `pi`): what is installed for the user, and from its session files
// (`pi-transcripts.ts`) each session's turns, tools, models and tokens. That reader stands in until
// @agntn/sessions reads Pi's sessions (https://github.com/agntn/sessions/issues/248).
//
// Source: https://github.com/earendil-works/pi, `packages/coding-agent/docs/configuration.md`,
// `docs/skills.md` and `docs/mcp.md`, and `packages/coding-agent/src/config.ts` (`getAgentDir`,
// `PI_CODING_AGENT_DIR`), `src/core/skills.ts` (`loadSkillsFromDir`, `formatSkillsForPrompt`) and
// `src/core/resource-loader.ts` (`loadContextFileFromDir`, `SYSTEM.md`, `APPEND_SYSTEM.md`).
//
// Left out: extensions (`<agent dir>/extensions/`), which are TypeScript code rather than context
// loadsheet tracks; packages declared in `settings.json`, whose install location is not
// established; and the skill paths and overrides `settings.json` can add. Pi also counts a loose
// `.md` file below the top of `~/.agents/skills` as a skill; loadsheet counts SKILL.md folders there.
import { defineHarness, type Files, type Place, isRecord } from "@loadsheet/kit";
import type { Item } from "@loadsheet/schema";
import {
  absoluteOf,
  baseOf,
  findSkills,
  hasPath,
  instructionItem,
  jsonMcpItems,
  keyOf,
  mapInventory,
  NO_USAGE,
  oneByKey,
  placeOr,
  readJsonc,
  skillItem,
  trimSlash,
  xmlListedChars,
  type FoundSkill,
} from "./inventory.ts";
import { agentLocations } from "whohosts/paths";
import { skillsLockPath } from "./managed.ts";
import { packInventory } from "./pack.ts";
import { piRoots, piSessionId, piTranscripts } from "./pi-transcripts.ts";

const HARNESS = "pi";

/** Pi's agent folder: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
const agentDir = (place: Place) => agentLocations(HARNESS, place).home;

/**
 * The agent folder's context files, the first that exists loaded, and the files that replace and
 * extend Pi's system prompt, each loaded when present.
 */
const instructionFiles = (place: Place) => {
  const {
    file,
    overrides = [],
    fallbacks = [],
    also = [],
  } = agentLocations(HARNESS, place).instructions!;
  return { context: [...overrides, file, ...fallbacks], system: also };
};

/** Pi's name for a skill: its frontmatter name, else the name of the folder that holds the file. */
const piName = (found: FoundSkill) =>
  found.skill.name ?? baseOf(found.file.slice(0, found.file.lastIndexOf("/")));

const machineInventory = async (files: Files, given?: Place): Promise<Item[]> => {
  const place = placeOr(given);
  const dir = keyOf(agentDir(place), place);

  // Skills: the agent folder's (its top-level `.md` files too), then `~/.agents/skills`. A skill
  // without a description does not load, and the first of a name wins.
  const [ownSkills, sharedSkills] = await Promise.all([
    findSkills(files, { dir: `${dir}/skills`, depth: Infinity, flat: true }),
    findSkills(files, {
      dir: keyOf(`${trimSlash(place.home)}/.agents/skills`, place),
      depth: Infinity,
    }),
  ]);
  const found = [...ownSkills, ...sharedSkills].filter(
    (skill) => skill.skill.description !== undefined,
  );

  // Instructions: the first context file, then SYSTEM.md and APPEND_SYSTEM.md.
  const named = instructionFiles(place);
  const context = named.context
    .map((path) => keyOf(path, place))
    .find((path) => hasPath(files, path));
  const instructionPaths = [
    ...(context ? [context] : []),
    ...named.system.map((path) => keyOf(path, place)),
  ];

  // MCP servers: `mcp.json`'s `mcpServers`, but those set `enabled: false`.
  const mcpPath = `${dir}/mcp.json`;
  const [skillItems, instructionItems, mcpItems] = await Promise.all([
    mapInventory(oneByKey(found, piName, "first"), (skill) => {
      const hidden = skill.skill.disableModelInvocation;
      const listed = hidden
        ? 0
        : xmlListedChars(
            piName(skill),
            skill.skill.description!,
            absoluteOf(skill.file, place),
            true,
          );
      return skillItem(files, HARNESS, skill, { listed, modelInvocable: !hidden });
    }),
    mapInventory(instructionPaths, async (path) => {
      const source = await files.text(path);
      if (source === undefined) return undefined;
      const name = `~/.pi/agent/${baseOf(path)}`;
      return instructionItem(files, HARNESS, { name, path, source });
    }),
    readJsonc(files, mcpPath).then((json) =>
      jsonMcpItems(
        HARNESS,
        json.mcpServers,
        mcpPath,
        (_name, config) => !isRecord(config) || config.enabled !== false,
      ),
    ),
  ]);
  return [...skillItems, ...instructionItems, ...mcpItems];
};

/** Pi: what it has installed for the user, and its sessions' usage. */
export const pi = defineHarness({
  id: HARNESS,
  signals: {
    ...NO_USAGE,
    // Every assistant message carries its model and usage, cache reads and writes apart.
    tokens: "exact",
    usage: "exact",
    // A turn runs from a prompt to its last answer; an answer stopped by the user says `aborted`.
    turns: "exact",
    hours: "exact",
    // Tool calls are named; only Pi's built-in tools keep their names.
    tools: "exact",
  },
  inventory: (files: Files) => packInventory(files, { harness: HARNESS }),
  machine: {
    home: agentDir,
    sources: (place) => {
      const dir = agentDir(place);
      const home = trimSlash(place.home);
      return [
        `${dir}/skills`,
        `${home}/.agents/skills`,
        ...instructionFiles(place).context,
        ...instructionFiles(place).system,
        `${dir}/mcp.json`,
        skillsLockPath(home, place.env),
      ];
    },
    inventory: machineInventory,
    installRoots: (place) => [agentDir(place)],
    roots: piRoots,
    sessionId: piSessionId,
    transcripts: piTranscripts,
  },
});
