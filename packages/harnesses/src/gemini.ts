// Gemini CLI (`gemini`): what is installed for the user. loadsheet reads none of its transcripts,
// so it declares every usage signal `none`.
//
// Source: https://github.com/google-gemini/gemini-cli, `docs/cli/skills.md`,
// `docs/cli/gemini-md.md`, `docs/extensions/reference.md`, `docs/tools/mcp-server.md` and
// `docs/reference/configuration.md` (`skills.*`, `context.fileName`, `mcp.allowed`,
// `mcp.excluded`), and `packages/core/src/utils/paths.ts` (`GEMINI_CLI_HOME` replaces the home
// folder), `src/config/storage.ts` (`~/.gemini`, `~/.agents/skills`), `src/skills/skillLoader.ts`
// (`SKILL.md` and `*/SKILL.md`, a name and a description required, the name's sanitizing),
// `src/skills/skillManager.ts` (extensions, then `~/.gemini/skills`, then `~/.agents/skills`, a
// later skill of a name winning), `src/prompts/snippets.ts` (`renderAgentSkills`) and
// `packages/cli/src/config/extensions/extensionEnablement.ts` (`extension-enablement.json`).
//
// Left out: custom commands (`~/.gemini/commands/*.toml`), which only the user runs and the model
// is not shown; subagents (`~/.gemini/agents`), whose loading is not established here; built-in
// skills. Global context files are read under the names `GEMINI.md` and `AGENTS.md`: a
// `context.fileName` naming any other file is not followed, since the source list is fixed before
// settings are read. An extension is judged enabled or not for the home folder, as loadsheet has
// no working folder.
import { defineHarness, type Files, type Place, isRecord } from "@loadsheet/kit";
import type { Item } from "@loadsheet/schema";
import {
  absoluteOf,
  findSkills,
  instructionItem,
  jsonMcpItems,
  keyOf,
  mapInventory,
  mcpConfigDigest,
  mcpItem,
  NO_USAGE,
  oneByKey,
  pathsWithPrefix,
  placeOr,
  readJsonc,
  skillItem,
  trimSlash,
  xmlListedChars,
  type FoundSkill,
} from "./inventory.ts";
import { stringList } from "./json.ts";
import { agentLocations } from "whohosts/paths";
import { skillsLockPath } from "./managed.ts";
import { packInventory } from "./pack.ts";

const HARNESS = "gemini";

/** The global context file names loadsheet reads: Gemini's default and the one its docs suggest beside it. */
const CONTEXT_FILES = ["GEMINI.md", "AGENTS.md"];
const EXTENSION_MANIFEST = "gemini-extension.json";

const AGENT = "gemini-cli";
/** `~/.gemini`, under `GEMINI_CLI_HOME` when that is set. */
const geminiHome = (place: Place) => agentLocations(AGENT, place).home;
/** `~/.agents/skills`, under `GEMINI_CLI_HOME` when that is set. */
const sharedSkills = (place: Place) => agentLocations(AGENT, place).skills!.also![0]!;

/** Gemini's name for a skill: its frontmatter name with `:\/<>*?"|` made `-`. */
const geminiName = (found: FoundSkill) => found.skill.name!.replace(/[:\\/<>*?"|]/gu, "-");

type RuleToken =
  | { readonly type: "lit"; text: string }
  | { readonly type: "optSlashAny" }
  | { readonly type: "any" };

const isLineTerminator = (ch: number) => ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029;

/** Matches `raw` against `path` in linear time with exact `(\/?)\* -> ($1.*)?` glob parity. */
const matchesRulePattern = (raw: string, path: string): boolean => {
  if (!raw.includes("*")) return path === raw;
  const tokens: RuleToken[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) === 47 && raw.charCodeAt(i + 1) === 42) {
      tokens.push({ type: "optSlashAny" });
      i += 1;
    } else if (raw.charCodeAt(i) === 42) {
      tokens.push({ type: "any" });
    } else {
      const prev = tokens.at(-1);
      if (prev?.type === "lit") prev.text += raw[i]!;
      else tokens.push({ type: "lit", text: raw[i]! });
    }
  }
  const n = path.length;
  let states = new Uint8Array(n + 1);
  states[0] = 1;
  for (const token of tokens) {
    const next = new Uint8Array(n + 1);
    let anyReachable = false;
    if (token.type === "lit") {
      const len = token.text.length;
      for (let p = 0; p + len <= n; p += 1) {
        if (states[p] && path.startsWith(token.text, p)) {
          next[p + len] = 1;
          anyReachable = true;
        }
      }
    } else if (token.type === "any") {
      let seen = 0;
      for (let p = 0; p <= n; p += 1) {
        if (states[p]) seen = 1;
        if (seen) {
          next[p] = 1;
          anyReachable = true;
        }
        if (p < n && isLineTerminator(path.charCodeAt(p))) seen = 0;
      }
    } else {
      let afterSlash = 0;
      for (let p = 0; p <= n; p += 1) {
        if (afterSlash) {
          next[p] = 1;
          anyReachable = true;
        }
        if (states[p]) {
          next[p] = 1;
          anyReachable = true;
          if (p < n && path.charCodeAt(p) === 47) afterSlash = 1;
        }
        if (p < n && path.charCodeAt(p) !== 47 && isLineTerminator(path.charCodeAt(p))) {
          afterSlash = 0;
        }
      }
    }
    if (!anyReachable) return false;
    states = next;
  }
  return states[n] === 1;
};

/** Whether `extension-enablement.json` leaves an extension on in `folder`: the last rule that matches it decides. */
const enabledIn = (enablement: Record<string, unknown>, name: string, folder: string) => {
  const entry = enablement[name];
  const path = `/${folder.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "")}/`;
  let enabled = true;
  for (const rule of isRecord(entry) ? stringList(entry.overrides) : []) {
    const disable = rule.startsWith("!");
    let base = disable ? rule.slice(1) : rule;
    const subfolders = base.endsWith("*");
    if (subfolders) base = base.slice(0, -1);
    base = base.replace(/\\/gu, "/");
    if (!base.startsWith("/")) base = `/${base}`;
    if (!base.endsWith("/")) base = `${base}/`;
    if (matchesRulePattern(`${base}${subfolders ? "*" : ""}`, path)) enabled = !disable;
  }
  return enabled;
};

interface Extension {
  readonly name: string;
  readonly dir: string;
  readonly manifest: Record<string, unknown>;
}

/** The extensions installed under `~/.gemini/extensions` and enabled for the home folder. */
const extensions = async (files: Files, home: string, place: Place): Promise<Extension[]> => {
  const root = `${home}/extensions`;
  const enablement = await readJsonc(files, `${root}/extension-enablement.json`);
  const candidates: { path: string; dir: string }[] = [];
  for (const path of pathsWithPrefix(files, `${root}/`)) {
    if (!path.endsWith(`/${EXTENSION_MANIFEST}`)) continue;
    const dir = path.slice(0, -EXTENSION_MANIFEST.length - 1);
    if (dir.slice(root.length + 1).includes("/")) continue;
    candidates.push({ path, dir });
  }
  const folder = trimSlash(place.home);
  return mapInventory(candidates, async ({ path, dir }) => {
    const manifest = await readJsonc(files, path);
    const name = typeof manifest.name === "string" && manifest.name ? manifest.name : undefined;
    return name && enabledIn(enablement, name, folder) ? { name, dir, manifest } : undefined;
  });
};

const machineInventory = async (files: Files, given?: Place): Promise<Item[]> => {
  const place = placeOr(given);
  const home = keyOf(geminiHome(place), place);
  const [settings, installed] = await Promise.all([
    readJsonc(files, `${home}/settings.json`),
    extensions(files, home, place),
  ]);

  // Skills, lowest precedence first: each extension's, `~/.gemini/skills`, `~/.agents/skills`.
  // One without a name or description does not load, and a later skill of a name replaces it.
  const skillRoots: { dir: string; extension?: Extension }[] = [
    ...installed.map((extension) => ({ dir: `${extension.dir}/skills`, extension })),
    { dir: `${home}/skills` },
    { dir: keyOf(sharedSkills(place), place) },
  ];
  const skillGroups = await mapInventory(skillRoots, async ({ dir, extension }) => {
    const entries: { skill: FoundSkill; extension?: Extension }[] = [];
    for (const skill of await findSkills(files, { dir, depth: 1, self: true })) {
      if (skill.skill.name && skill.skill.description) {
        entries.push({ skill, ...(extension ? { extension } : {}) });
      }
    }
    return entries;
  });
  const found = skillGroups.flat();
  const skillSettings = isRecord(settings.skills) ? settings.skills : {};
  const skillsOff = skillSettings.enabled === false;
  const disabled = new Set(stringList(skillSettings.disabled).map((name) => name.toLowerCase()));
  const skillItems = await mapInventory(
    oneByKey(found, (entry) => geminiName(entry.skill), "last"),
    ({ skill, extension }) => {
      const name = geminiName(skill);
      const off = skillsOff || disabled.has(name.toLowerCase());
      const listed = off
        ? 0
        : xmlListedChars(name, skill.skill.description!, absoluteOf(skill.file, place), false);
      const owner = extension ? { scope: "plugin" as const, pack: extension.name } : undefined;
      return skillItem(files, HARNESS, skill, { listed, modelInvocable: !off }, owner);
    },
  );

  // Context: the global files `context.fileName` names (default GEMINI.md), then each
  // extension's `contextFileName`, or its GEMINI.md when it names none.
  const context = isRecord(settings.context) ? settings.context.fileName : undefined;
  const names = typeof context === "string" ? [context] : stringList(context);
  const contextSpecs: {
    name: string;
    path: string;
    scope?: "plugin";
    pack?: string;
  }[] = [];
  for (const name of names.length > 0 ? names : ["GEMINI.md"]) {
    if (!CONTEXT_FILES.includes(name)) continue;
    contextSpecs.push({ name: `~/.gemini/${name}`, path: `${home}/${name}` });
  }
  for (const extension of installed) {
    const declared = extension.manifest.contextFileName;
    const fileNames = typeof declared === "string" ? [declared] : stringList(declared);
    for (const name of fileNames.length > 0 ? fileNames : ["GEMINI.md"]) {
      contextSpecs.push({
        name: `${extension.name}:${name}`,
        path: `${extension.dir}/${name}`,
        scope: "plugin",
        pack: extension.name,
      });
    }
  }
  const instructionItems = await mapInventory(contextSpecs, async (spec) => {
    const source = await files.text(spec.path);
    return source === undefined ? undefined : instructionItem(files, HARNESS, { ...spec, source });
  });

  // MCP servers: settings.json's, then each extension's of a name settings does not define, kept
  // by `mcp.allowed` when set and dropped by `mcp.excluded`.
  const mcp = isRecord(settings.mcp) ? settings.mcp : {};
  const allowed = Array.isArray(mcp.allowed) ? new Set(stringList(mcp.allowed)) : undefined;
  const excluded = new Set(stringList(mcp.excluded));
  const userServers = isRecord(settings.mcpServers) ? settings.mcpServers : {};
  const keep = (name: string) =>
    (allowed === undefined || allowed.has(name)) && !excluded.has(name);
  const seen = new Set(Object.keys(userServers));
  const extServers: {
    server: string;
    config: unknown;
    path: string;
    owner: { scope: "plugin"; pack: string };
  }[] = [];
  for (const extension of installed) {
    const servers = extension.manifest.mcpServers;
    if (!isRecord(servers)) continue;
    const path = `${extension.dir}/${EXTENSION_MANIFEST}`;
    const owner = { scope: "plugin" as const, pack: extension.name };
    for (const [server, config] of Object.entries(servers)) {
      if (seen.has(server) || !keep(server)) continue;
      seen.add(server);
      extServers.push({ server, config, path, owner });
    }
  }
  const [userMcpItems, extMcpItems] = await Promise.all([
    jsonMcpItems(HARNESS, userServers, `${home}/settings.json`, keep),
    mapInventory(extServers, async ({ server, config, path, owner }) =>
      mcpItem(HARNESS, server, path, await mcpConfigDigest(config), owner),
    ),
  ]);
  return [...skillItems, ...instructionItems, ...userMcpItems, ...extMcpItems];
};

/** Gemini CLI: what it has installed for the user; inventory only. */
export const gemini = defineHarness({
  id: HARNESS,
  signals: NO_USAGE,
  inventory: (files: Files) => packInventory(files, { harness: HARNESS }),
  machine: {
    home: geminiHome,
    sources: (place) => {
      const at = agentLocations(AGENT, place);
      const home = at.home;
      return [
        at.skills!.dir,
        sharedSkills(place),
        ...at.mcp!.files,
        ...CONTEXT_FILES.map((name) => `${home}/${name}`),
        `${home}/extensions`,
        skillsLockPath(trimSlash(place.home), place.env),
      ];
    },
    inventory: machineInventory,
  },
});
