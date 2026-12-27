// GitHub Copilot Chat in VS Code, in agent mode (VS Code's local agent harness): what is installed
// for the user, and from its chat session logs (`copilot-chat-transcripts.ts`) each session's turns,
// tool calls and output tokens.
//
// Source: microsoft/vscode, `chat/common/promptSyntax/config/promptFileLocations.ts` (the default
// folders of skills, instructions and agents) and `config.ts` (the `chat.*Locations` settings),
// `service/promptsServiceImpl.ts` (`~/.claude/CLAUDE.md`, `~/.copilot/copilot-instructions.md`,
// the profile's `prompts` folder), `computeAutomaticInstructions.ts` (how skills are listed),
// `chat.shared.contribution.ts` (the settings' defaults), `mcp/common/mcpConfiguration.ts` and
// `discovery/nativeMcpDiscoveryAdapters.ts` (the MCP servers it reads from other apps),
// `chatSessionStore.ts` (where sessions are saved), and `platform/environment/node/
// userDataPath.ts` (the user data folder).
//
// Left out: workspace files (`.github/`, `.vscode/mcp.json` and the rest), profiles other than the
// default, folders the `chat.*Locations` settings add (sources are fixed before settings are
// read), agent plugins, extensions' skills, tools and MCP servers, and Claude Desktop's MCP
// config. Of sessions: those saved before the log format (`.json`), those of other harnesses VS
// Code runs, such as the Copilot CLI agent host, which save their own, and a log whose first line
// is past kit's line limit.
import { defineHarness, sha256, type Files, type Place, isRecord } from "@loadsheet/kit";
import type { Item } from "@loadsheet/schema";
import { agentItems, copilotHome } from "./copilot.ts";
import { copilotChatTranscripts } from "./copilot-chat-transcripts.ts";
import {
  absoluteOf,
  baseOf,
  findSkills,
  instructionItem,
  instructionName,
  jsonMcpItems,
  keyOf,
  NO_USAGE,
  oneByKey,
  placeOr,
  plainListedChars,
  readJsonc,
  skillItem,
  trimSlash,
  userKey,
} from "./inventory.ts";
import { agentLocations, vscodeDataDirs } from "whohosts/paths";
import { skillsLockPath } from "./managed.ts";
import { packInventory } from "./pack.ts";
import { filesKey } from "./path.ts";
import { promptScan } from "./prompt-scan.ts";
import { frontmatterOf, readSkillMd } from "./skill-md.ts";

const HARNESS = "copilot-chat";

const homeOf = (place: Place) => trimSlash(place.home.replaceAll("\\", "/"));

/** VS Code's extensions folder, there when VS Code is: Copilot Chat is built in. */
const vscodeHome = (place: Place) => agentLocations(HARNESS, place).home;

/**
 * The entry Copilot Chat lists for a skill, with the newline that joins it: name, description and
 * its SKILL.md's absolute path, `&`, `<` and `>` escaped.
 */
export const copilotChatListedChars = (name: string, description: string, file: string) => {
  const escape = (text: string) =>
    text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  return (
    [
      "<skill>",
      `<name>${escape(name)}</name>`,
      `<description>${escape(description)}</description>`,
      `<file>${file}</file>`,
      "</skill>",
    ].join("\n").length + 1
  );
};

/** A `chat.*Locations` setting: the default folders, each on unless the setting turns it off. */
const folders = (settings: Record<string, unknown>, key: string, defaults: string[]) => {
  const value = isRecord(settings[key]) ? settings[key] : {};
  return defaults.filter((folder) => value[folder] !== false);
};

/** A boolean setting, `fallback` when unset. */
const flag = (settings: Record<string, unknown>, key: string, fallback: boolean) =>
  typeof settings[key] === "boolean" ? settings[key] : fallback;

/** The files below `dir` whose path below it `pattern` matches. */
const filesIn = (files: Files, dir: string, pattern: RegExp) =>
  files.paths.filter(
    (path) => path.startsWith(`${dir}/`) && pattern.test(path.slice(dir.length + 1)),
  );

const machineInventory = async (files: Files, given?: Place): Promise<Item[]> => {
  const original = placeOr(given);
  const home = homeOf(original);
  const place = { ...original, home };
  const dirs = vscodeDataDirs(place).map((dir) => filesKey(`${dir}/User`, home));
  const profile =
    dirs.find((dir) => files.paths.some((path) => path.startsWith(`${dir}/`))) ?? dirs[0]!;
  const settings = await readJsonc(files, `${profile}/settings.json`);
  const prompts = `${profile}/prompts`;
  const items: Item[] = [];

  // Skills: `~/.agents/skills`, `~/.copilot/skills`, `~/.claude/skills`, the first of a name. One
  // without a description, or that turns model invocation off, is left out of the listing.
  if (flag(settings, "chat.useAgentSkills", true)) {
    const found = [];
    for (const folder of folders(settings, "chat.agentSkillsLocations", [
      "~/.agents/skills",
      "~/.copilot/skills",
      "~/.claude/skills",
    ])) {
      found.push(...(await findSkills(files, { dir: userKey(place, folder.slice(2)), depth: 1 })));
    }
    for (const skill of oneByKey(found, (entry) => entry.name, "first")) {
      const description = skill.skill.description;
      const listed =
        description && !skill.skill.disableModelInvocation
          ? copilotChatListedChars(skill.name, description, absoluteOf(skill.file, place))
          : 0;
      items.push(await skillItem(files, HARNESS, skill, { listed, modelInvocable: listed > 0 }));
    }
  }

  // Prompt files: the profile's `*.prompt.md`, each a slash command only the user runs.
  for (const path of filesIn(files, prompts, /^[^/]+\.prompt\.md$/u)) {
    const source = await files.text(path);
    if (source === undefined) continue;
    const md = readSkillMd(source);
    const name = md.name ?? baseOf(path).replace(/\.prompt\.md$/u, "");
    items.push({
      id: `skill:${name}`,
      ref: { kind: "skill", name },
      harnesses: [HARNESS],
      scope: "user",
      managedBy: "hand",
      path,
      digest: await sha256(source),
      chars: { listed: 0, body: md.bodyChars },
      modelInvocable: false,
      ...(await promptScan(files, path, source)),
      ...frontmatterOf(md),
    });
  }

  // Custom agents: `~/.copilot/agents`, `~/.claude/agents`, and the profile's `*.agent.md` and
  // `*.chatmode.md`, which VS Code reads as agent files too (`promptFileLocations.ts`).
  for (const folder of folders(settings, "chat.agentFilesLocations", [
    "~/.copilot/agents",
    "~/.claude/agents",
  ])) {
    items.push(...(await agentItems(HARNESS, files, userKey(place, folder.slice(2)))));
  }
  items.push(
    ...(await agentItems(HARNESS, files, prompts, undefined, /\.(?:agent|chatmode)\.md$/u)),
  );

  // Instructions: `~/.copilot/instructions` and `~/.claude/rules`, the profile's
  // `*.instructions.md`, `~/.claude/CLAUDE.md` and `~/.copilot/copilot-instructions.md`.
  const instructionFiles: string[] = [];
  for (const folder of folders(settings, "chat.instructionsFilesLocations", [
    "~/.copilot/instructions",
    "~/.claude/rules",
  ])) {
    const pattern = folder === "~/.claude/rules" ? /\.md$/u : /\.instructions\.md$/u;
    instructionFiles.push(...filesIn(files, userKey(place, folder.slice(2)), pattern));
  }
  instructionFiles.push(...filesIn(files, prompts, /^[^/]+\.instructions\.md$/u));
  if (flag(settings, "chat.useClaudeMdFile", true))
    instructionFiles.push(userKey(place, ".claude/CLAUDE.md"));
  if (flag(settings, "github.copilot.chat.codeGeneration.useInstructionFiles", true)) {
    instructionFiles.push(userKey(place, ".copilot/copilot-instructions.md"));
  }
  for (const path of instructionFiles) {
    const source = await files.text(path);
    if (source === undefined) continue;
    items.push(
      await instructionItem(files, HARNESS, { name: instructionName(path), path, source }),
    );
  }

  // MCP servers: the profile's `mcp.json`, the `mcp` setting, then the Copilot CLI's
  // `mcp-config.json` and, when turned on, Cursor's and Windsurf's; a name counts once. None when
  // `chat.mcp.access` is `none`.
  if (settings["chat.mcp.access"] !== "none") {
    const seen = new Set<string>();
    const keep = (name: string) => !seen.has(name) && Boolean(seen.add(name));
    const discovery = settings["chat.mcp.discovery.enabled"];
    const discovered = (source: string, fallback: boolean) =>
      typeof discovery === "boolean"
        ? discovery
        : isRecord(discovery) && typeof discovery[source] === "boolean"
          ? discovery[source]
          : fallback;
    const own = `${profile}/mcp.json`;
    items.push(...(await jsonMcpItems(HARNESS, (await readJsonc(files, own)).servers, own, keep)));
    const inSettings = isRecord(settings.mcp) ? settings.mcp.servers : undefined;
    items.push(...(await jsonMcpItems(HARNESS, inSettings, `${profile}/settings.json`, keep)));
    const others: [string, boolean, string][] = [
      ["copilot", true, keyOf(`${copilotHome(place)}/mcp-config.json`, place)],
      ["cursor-global", false, userKey(place, ".cursor/mcp.json")],
      ["windsurf", false, userKey(place, ".codeium/windsurf/mcp_config.json")],
    ];
    for (const [source, fallback, path] of others) {
      if (!discovered(source, fallback)) continue;
      items.push(
        ...(await jsonMcpItems(HARNESS, (await readJsonc(files, path)).mcpServers, path, keep)),
      );
    }
  }
  return items;
};

/**
 * GitHub Copilot Chat in VS Code: what it has installed for the user, and from each chat session's
 * log its turns, tool calls and output tokens.
 */
export const copilotChat = defineHarness({
  id: HARNESS,
  signals: {
    ...NO_USAGE,
    // Each response's output, summed over its model calls, and the calls; its input only when the
    // provider sent whole-turn totals, which a local session seldom has.
    usage: "inferred",
    // A request is a prompt; its response's state says when it settled or was cancelled.
    turns: "exact",
    // Model calls in the hour their round started, else in the request's.
    hours: "inferred",
    // Each tool call is a part of the response, with the MCP server it came from.
    tools: "exact",
  },
  inventory: (files: Files) =>
    packInventory(files, {
      harness: HARNESS,
      listedChars: (name, skill, kind) =>
        kind !== "skill"
          ? plainListedChars(name, skill.description)
          : skill.description && !skill.disableModelInvocation
            ? copilotChatListedChars(name, skill.description, `skills/${name}/SKILL.md`)
            : 0,
    }),
  machine: {
    home: vscodeHome,
    installRoots: (place) => [vscodeHome(place), ...vscodeDataDirs(place)],
    sources: (place) => {
      const home = homeOf(place);
      return [
        ...vscodeDataDirs(place).flatMap((dir) => [
          `${dir}/User/settings.json`,
          `${dir}/User/mcp.json`,
          `${dir}/User/prompts`,
        ]),
        `${home}/.agents/skills`,
        `${home}/.copilot/skills`,
        `${home}/.claude/skills`,
        `${home}/.copilot/agents`,
        `${home}/.claude/agents`,
        `${home}/.copilot/instructions`,
        `${home}/.claude/rules`,
        `${home}/.claude/CLAUDE.md`,
        `${home}/.copilot/copilot-instructions.md`,
        `${copilotHome(place)}/mcp-config.json`,
        `${home}/.cursor/mcp.json`,
        `${home}/.codeium/windsurf/mcp_config.json`,
        skillsLockPath(home, place.env),
      ];
    },
    inventory: machineInventory,
    roots: (place) =>
      vscodeDataDirs(place).flatMap((dir) => [
        `${dir}/User/workspaceStorage`,
        `${dir}/User/globalStorage/emptyWindowChatSessions`,
      ]),
    transcripts: {
      ...copilotChatTranscripts,
      shouldDescend: (name, depth) => depth !== 1 || name === "chatSessions",
    },
  },
});
