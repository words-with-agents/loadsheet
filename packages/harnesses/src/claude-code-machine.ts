// Where Claude Code keeps what is installed for the user, and the Items in it. Pure string work on
// the Files kit reads: nothing here touches the filesystem.
import type { Files, Place, ProjectHint } from "@loadsheet/kit";
import { once, sha256, isRecord } from "@loadsheet/kit";
import type { Item, Kind, Settings } from "@loadsheet/schema";
import { isRepositoryKey } from "@loadsheet/schema/helpers";
import {
  claudeCodeAgentChars,
  claudeCodeBareChars,
  claudeCodeDescription,
  claudeCodeEntryChars,
  claudeCodeListedChars,
} from "./claude-code-listing.ts";
import { claudeMemoryItems, claudeProjectFolder } from "./claude-code-memory.ts";
import { hasPath, hasPathsWithPrefix, mapInventory, pathsWithPrefix } from "./inventory.ts";
import { jsonObject, stringList } from "./json.ts";
import { readManagers, skillsLockPath, type Manager } from "./managed.ts";
import { packInventory } from "./pack.ts";
import { agentLocations, trimSlash } from "whohosts/paths";
import { filesKey, isAbsolute, normalPath } from "./path.ts";
import { promptScan } from "./prompt-scan.ts";
import {
  claudeConfigDir,
  claudeRoots,
  claudeSessionId,
  mcpToolName,
  SKILL_NAME,
} from "./claude-code-names.ts";
import { frontmatterOf, readSkillMd } from "./skill-md.ts";
export { claudeConfigDir, claudeRoots, claudeSessionId, mcpToolName };

const HARNESS = "claude-code";

/** The settings of the project loadsheet runs in, which can turn its auto memory off. */
const projectSettingsPaths = ({ cwd, gitWorktree, gitMainWorktree, home }: Place) => {
  const primary = cwd ?? gitWorktree;
  if (!primary) return [];
  const launch = `${trimSlash(primary)}/.claude`;
  const gitRoot = gitMainWorktree ?? gitWorktree;
  const root =
    gitRoot && !/^[A-Za-z]:|^[/\\]{2}/u.test(home) && trimSlash(gitRoot) !== trimSlash(home)
      ? gitRoot
      : primary;
  return [
    ...new Set([
      `${launch}/settings.json`,
      `${launch}/settings.local.json`,
      `${trimSlash(root)}/.claude/settings.local.json`,
    ]),
  ];
};

const currentMemoryFolder = ({ cwd, gitMainWorktree, gitWorktree, env }: Place) => {
  const explicit = env.CLAUDE_CODE_PROJECT_DIR_NAME;
  if (
    env.CLAUDE_CONFIG_DIR?.trim() &&
    explicit &&
    /^[A-Za-z0-9_-]{1,64}$/u.test(explicit) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(explicit)
  )
    return explicit;
  const project = gitMainWorktree ?? gitWorktree ?? cwd;
  return project ? claudeProjectFolder(normalPath(project.replaceAll("\\", "/"))) : undefined;
};

export const claudeSources = (place: Place): string[] => {
  const at = agentLocations(HARNESS, place);
  return [
    at.instructions!.file,
    ...at.rules!,
    at.skills!.dir,
    at.commands!.dir,
    at.subagents!.dir,
    `${at.home}/settings.json`,
    `${at.home}/plugins/installed_plugins.json`,
    // Each project's auto memory folder, a `*` that kit expands to every project.
    ...at.memory!.dirs,
    ...projectSettingsPaths(place),
    ...at.mcp!.files,
    skillsLockPath(trimSlash(place.home), place.env),
  ];
};

// The config directory's own files; a plugin has none of these at its root.
const HOME_FILE = /^(.*)\/(?:settings\.json|CLAUDE\.md|plugins\/installed_plugins\.json)$/u;
const HOME_FOLDER = /^(.*?)\/(?:skills\/[^/]+\/SKILL\.md|(?:commands|agents|rules)\/.+\.md)$/u;
const HOME_SKILL = /^(.*?)\/skills\/[^/]+\/SKILL\.md$/u;
const LINE_BREAK = /[\r\n\u2028\u2029]/u;

const homeFolderPrefix = (path: string): string | undefined => {
  if (!path.endsWith(".md")) return undefined;
  if (LINE_BREAK.test(path)) {
    return path.endsWith("/SKILL.md") ? HOME_SKILL.exec(path)?.[1] : undefined;
  }
  return HOME_FOLDER.exec(path)?.[1];
};

/**
 * The config directory as `files` keys it. inventory is not given the Place, so it is the
 * shortest prefix of the config directory's own files, or failing those of its skill folders.
 */
const findConfigDir = (paths: readonly string[]): string | undefined => {
  const shortest = (match: (path: string) => string | undefined) =>
    paths
      .map(match)
      .filter((prefix): prefix is string => prefix !== undefined)
      .sort((a, b) => a.length - b.length)[0];
  return shortest((path) => HOME_FILE.exec(path)?.[1]) ?? shortest(homeFolderPrefix);
};

const readJson = async (files: Files, path: string): Promise<Record<string, unknown>> => {
  // A settings file that is not JSON sets nothing.
  return jsonObject(await files.text(path));
};

/** A server's config without the values that carry secrets, so its digest says when it changed. */
const mcpDigest = (server: unknown) => {
  const { env: _env, headers: _headers, ...rest } = isRecord(server) ? server : {};
  return sha256(JSON.stringify(rest));
};

const mcpItems = async (
  servers: unknown,
  path: string,
  scope: Item["scope"],
  manager: Manager,
  prefix = "",
): Promise<Item[]> => {
  if (!isRecord(servers)) return [];
  return mapInventory(Object.entries(servers), async ([server, config]): Promise<Item> => {
    const name = mcpToolName(prefix + server);
    return {
      id: `mcp:${name}`,
      ref: { kind: "mcp", name },
      harnesses: [HARNESS],
      scope,
      ...(manager.pack === undefined ? {} : { pack: manager.pack }),
      managedBy: manager.managedBy,
      path,
      digest: await mcpDigest(config),
      // Its instructions come from the server when a session starts; only transcripts know them.
      chars: { listed: 0, body: 0 },
      modelInvocable: true,
    };
  });
};

type Override = "on" | "name-only" | "user-invocable-only" | "off";
const OVERRIDES = new Set<string>(["on", "name-only", "user-invocable-only", "off"]);

/** `skillOverrides` from settings.json; one unknown value makes Claude Code drop them all. */
const skillOverrides = (settings: Record<string, unknown>) => {
  const overrides = new Map<string, Override>();
  if (!isRecord(settings.skillOverrides)) return overrides;
  const entries = Object.entries(settings.skillOverrides);
  if (!entries.every(([, value]) => typeof value === "string" && OVERRIDES.has(value))) {
    return overrides;
  }
  for (const [name, value] of entries) overrides.set(name, value as Override);
  return overrides;
};

/** One user skill, command or subagent file. */
const fileItem = async (
  files: Files,
  file: string,
  entry: {
    kind: Kind;
    dir: string;
    relative: string;
    manager: Manager;
    overrides: ReadonlyMap<string, Override>;
  },
): Promise<Item | undefined> => {
  const source = await files.text(file);
  if (source === undefined) return undefined;
  const md = once(files, readSkillMd, source);
  const { kind, dir, relative, overrides } = entry;
  // Commands use folder:name. Skills and subagents prefer a valid frontmatter name.
  const command = kind === "skill" && !dir.endsWith("/skills");
  const name = command
    ? relative.replaceAll("/", ":")
    : md.name && SKILL_NAME.test(md.name)
      ? md.name
      : relative.split("/").pop()!;
  const path = kind === "skill" && !command ? `${dir}/${relative}` : file;
  const override = kind === "skill" ? overrides.get(name) : undefined;
  const hidden = override === "off" || override === "user-invocable-only";
  const listed =
    kind === "subagent"
      ? claudeCodeAgentChars(name, md)
      : hidden || md.disableModelInvocation
        ? 0
        : override === "name-only"
          ? claudeCodeBareChars(name)
          : claudeCodeListedChars(name, md);
  const description = kind === "subagent" ? md.description : claudeCodeDescription(md);
  return {
    id: `${kind}:${name}`,
    ref: { kind, name },
    harnesses: [HARNESS],
    scope: "user",
    ...(entry.manager.pack === undefined ? {} : { pack: entry.manager.pack }),
    managedBy: entry.manager.managedBy,
    path,
    digest: await once(files, sha256, source),
    chars: { listed, body: md.bodyChars },
    modelInvocable: kind === "subagent" || (!hidden && !md.disableModelInvocation),
    ...(description ? { description } : {}),
    ...(kind === "skill" ? await promptScan(files, file, source) : {}),
    ...frontmatterOf(md),
  };
};

/** The files under `prefix/`, keyed relative to it, named `name`. */
const subFiles = (files: Files, prefix: string, name: string): Files => ({
  name,
  paths: pathsWithPrefix(files, `${prefix}/`).map((path) => path.slice(prefix.length + 1)),
  text: (path) => files.text(`${prefix}/${path}`),
  exists: (path) => files.exists(`${prefix}/${path}`),
  ...(files.once ? { once: (work, text) => files.once!(work, text) } : {}),
});

/** Only installed, enabled user or managed plugins can contribute items. */
const pluginCandidates = async (
  files: Files,
  config: string,
  settings: Record<string, unknown>,
) => {
  const installed = await readJson(files, `${config}/plugins/installed_plugins.json`);
  const enabled = isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {};
  const plugins: { key: string; roots: string[] }[] = [];
  if (!isRecord(installed.plugins)) return plugins;
  for (const [key, records] of Object.entries(installed.plugins).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (enabled[key] !== true || !Array.isArray(records)) continue;
    const roots: string[] = [];
    for (const record of records) {
      if (!isRecord(record) || typeof record.installPath !== "string") continue;
      if (record.scope !== "user" && record.scope !== "managed") continue;
      const path = trimSlash(record.installPath);
      const at = path.lastIndexOf("/plugins/");
      if (at !== -1) roots.push(config + path.slice(at));
      roots.push(path);
    }
    plugins.push({ key, roots });
  }
  return plugins;
};

// Match install paths by their cache suffix. Never turn arbitrary settings into new disk roots.
claudeSources.extraSources = async (files: Files, place: Place) => {
  const home = claudeConfigDir(place);
  const config = filesKey(home, place.home);
  // The cache can be the only evidence for Claude's default context window.
  if (!hasPathsWithPrefix(files, `${config}/`)) {
    return [[`${home}/plugins/cache`]];
  }
  const settings = await readJson(files, `${config}/settings.json`);
  const plugins = await pluginCandidates(files, config, settings);
  const prefix = `${config}/plugins/cache/`;
  return plugins.map(({ roots }) =>
    roots.flatMap((root) => {
      if (!root.startsWith(prefix)) return [];
      const suffix = root.slice(prefix.length);
      if (
        suffix.includes("\\") ||
        suffix
          .split("/")
          .some(
            (part) =>
              !part || part === "." || part === ".." || part === ".git" || part === "node_modules",
          )
      )
        return [];
      return [`${home}/plugins/cache/${suffix}`];
    }),
  );
};

const pluginItems = async (files: Files, key: string, root: string): Promise<Item[]> => {
  const fallback = key.split("@")[0] || key;
  const plugin = subFiles(files, root, fallback);
  const manifest = await readJson(files, `${root}/.claude-plugin/plugin.json`);
  const name = typeof manifest.name === "string" && manifest.name ? manifest.name : fallback;
  const manager: Manager = { managedBy: "plugin", pack: name };
  const items = (
    await packInventory(
      plugin,
      { harness: HARNESS, description: claudeCodeDescription, listedChars: claudeCodeEntryChars },
      name,
    )
  ).map((item): Item => ({
    ...item,
    scope: "plugin",
    managedBy: "plugin",
    pack: name,
    path: `${root}/${item.path}`,
  }));
  // A plugin's MCP servers sit in `.mcp.json` or the manifest's `mcpServers`; their tools are
  // named `mcp__plugin_<plugin>_<server>__<tool>`.
  const mcpFile = await readJson(files, `${root}/.mcp.json`);
  const fromFile = isRecord(mcpFile.mcpServers) ? mcpFile.mcpServers : mcpFile;
  for (const [servers, path] of [
    [fromFile, `${root}/.mcp.json`],
    [manifest.mcpServers, `${root}/.claude-plugin/plugin.json`],
  ] as const) {
    items.push(...(await mcpItems(servers, path, "plugin", manager, `plugin_${name}_`)));
  }
  return items;
};

/**
 * Whether Claude Code loads each project's auto memory from its folder under `projects/`, as far as
 * the user settings and the environment tell: `CLAUDE_CODE_DISABLE_AUTO_MEMORY` set to `1` turns it
 * off and `0` turns it on whatever `autoMemoryEnabled` says, the settings' `env` block before the
 * shell's, as Claude Code applies it; and not when `autoMemoryDirectory` moves it somewhere loadsheet
 * does not read. A project's own settings may turn it off too; loadsheet reads those of the
 * project it runs in alone.
 */
const autoMemoryHere = (settings: Record<string, unknown>, place: Place | undefined) => {
  if (settings.autoMemoryDirectory !== undefined) return false;
  const block = isRecord(settings.env) ? settings.env : {};
  const configured = block.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
  const variable = (
    typeof configured === "string" ? configured : place?.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
  )
    ?.trim()
    .toLowerCase();
  if (variable !== undefined && ["1", "true", "yes", "on"].includes(variable)) return false;
  if (variable !== undefined && ["0", "false", "no", "off"].includes(variable)) return true;
  return settings.autoMemoryEnabled !== false;
};

/** Every piece of context Claude Code loads for the user, from the files `claudeSources` names. */
export const claudeInventory = async (files: Files, place?: Place): Promise<Item[]> => {
  // With a Place, the config directory is where it says: a project's .claude/settings.json, read
  // for its auto memory, would otherwise pass for one.
  const config = place ? filesKey(claudeConfigDir(place), place.home) : findConfigDir(files.paths);
  const items: Item[] = [];
  if (config !== undefined) {
    const settings = await readJson(files, `${config}/settings.json`);
    const overrides = skillOverrides(settings);

    const ruleFiles = [
      `${config}/CLAUDE.md`,
      ...pathsWithPrefix(files, `${config}/rules/`).filter((file) => file.endsWith(".md")),
    ];
    items.push(
      ...(await mapInventory(ruleFiles, async (file): Promise<Item | undefined> => {
        const text = await files.text(file);
        if (text === undefined) return undefined;
        const name = file.slice(config.length + 1);
        const [digest, scan] = await Promise.all([
          once(files, sha256, text),
          promptScan(files, file, text),
        ]);
        return {
          id: `instructions:${name}`,
          ref: { kind: "instructions", name },
          harnesses: [HARNESS],
          scope: "user",
          managedBy: "hand",
          path: file,
          digest,
          chars: { listed: text.length, body: 0 },
          modelInvocable: true,
          ...scan,
        };
      })),
    );

    const folders = [
      { dir: `${config}/skills`, kind: "skill" as const, pattern: /^([^/]+)\/SKILL\.md$/u },
      { dir: `${config}/commands`, kind: "skill" as const, pattern: /^(.+)\.md$/u },
      { dir: `${config}/agents`, kind: "subagent" as const, pattern: /^(.+)\.md$/u },
    ];
    const pending: Promise<Item | undefined>[] = [];
    const flush = async () => {
      for (const item of await Promise.all(pending)) if (item) items.push(item);
      pending.length = 0;
    };
    for (const { dir, kind, pattern } of folders) {
      const managers = await readManagers(files, dir);
      for (const file of pathsWithPrefix(files, `${dir}/`)) {
        const relative = pattern.exec(file.slice(dir.length + 1))?.[1];
        if (!relative) continue;
        const manager = managers(relative.split("/")[0]!);
        pending.push(fileItem(files, file, { kind, dir, relative, manager, overrides }));
        if (pending.length === 32) await flush();
      }
      await flush();
    }

    const plugins = await pluginCandidates(files, config, settings);
    const groups = await mapInventory(plugins, async ({ key, roots }) => {
      const root = roots.find((path) => hasPathsWithPrefix(files, `${path}/`));
      if (root) return pluginItems(files, key, root);
    });
    for (const group of groups) items.push(...group);

    // The project loadsheet runs in may turn its own memory off; another project's settings are
    // not read, so its index counts as on disk.
    let projectSettings = settings;
    if (place) {
      for (const path of projectSettingsPaths(place)) {
        const key = filesKey(path, place.home);
        if (key === `${config}/settings.json`) continue;
        const next = await readJson(files, key);
        projectSettings = {
          ...projectSettings,
          ...next,
          env: {
            ...(isRecord(projectSettings.env) ? projectSettings.env : {}),
            ...(isRecord(next.env) ? next.env : {}),
          },
        };
      }
    }
    const here = place ? currentMemoryFolder(place) : undefined;
    const everywhere = autoMemoryHere(settings, place);
    const inHere = autoMemoryHere(projectSettings, place);
    const windows = place !== undefined && /^[A-Za-z]:/u.test(place.home);
    items.push(
      ...(await claudeMemoryItems(files, config, place, (folder) => {
        const current = windows ? folder.toLowerCase() === here?.toLowerCase() : folder === here;
        return current ? inHere : everywhere;
      })),
    );
  }

  // User MCP servers: names and a digest only, since the file also holds their secrets.
  const mcpPath =
    (config !== undefined && hasPath(files, `${config}/.claude.json`)
      ? `${config}/.claude.json`
      : undefined) ??
    files.paths
      .filter((path) => path.endsWith("/.claude.json"))
      .sort((a, b) => a.length - b.length)[0];
  if (mcpPath !== undefined) {
    const mcp = await readJson(files, mcpPath);
    items.push(...(await mcpItems(mcp.mcpServers, mcpPath, "user", { managedBy: "hand" })));
  }
  return items;
};

/** Days Claude Code keeps a transcript when `cleanupPeriodDays` is unset. */
export const CLAUDE_CODE_RETENTION_DAYS = 30;

const TTLS = ["5m", "1h"] as const;
type Ttl = (typeof TTLS)[number];
const ttl = (value: unknown): Ttl | undefined =>
  typeof value === "string" ? TTLS.find((each) => each === value.trim().toLowerCase()) : undefined;
/** Claude Code's reading of a flag variable: `1`, `true`, `yes` or `on`, in any case. */
const truthy = (value: unknown) =>
  typeof value === "string" && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
const positive = (value: unknown) => {
  const number = typeof value === "string" && /^\s*\d+\s*$/u.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0
    ? number
    : undefined;
};
/** The variables that turn prompt caching off, for every model or one family. */
const CACHING_OFF = /^DISABLE_PROMPT_CACHING(?:_[A-Z0-9]+)?$/u;

/**
 * What Claude Code's settings.json and the environment set for the prompt cache, compaction and
 * transcript retention. A variable counts from the settings' `env` block, which Claude Code applies
 * over the environment it starts in, or else from `place.env`; only the names below are read, and
 * only what they mean is kept. Precedence for the cache's lifetime, as Claude Code documents it:
 * FORCE_PROMPT_CACHING_5M, then CLAUDE_CODE_PROMPT_CACHE_TTL, then `promptCacheTtl`, then
 * ENABLE_PROMPT_CACHING_1H; with none set the lifetime is the default and left out. Retention is
 * `cleanupPeriodDays`, or Claude Code's 30 days when that is unset. It also names the skills
 * `skillOverrides` sets.
 */
export const claudeSettings = async (files: Files, place: Place): Promise<Settings | undefined> => {
  const settingsPath = `${filesKey(claudeConfigDir(place), place.home)}/settings.json`;
  const present = hasPath(files, settingsPath);
  const settings = present ? await readJson(files, settingsPath) : {};
  const block = isRecord(settings.env) ? settings.env : {};
  /** A variable's value and the knob it came from. */
  const variable = (name: string): { value: unknown; from: string } | undefined => {
    if (typeof block[name] === "string")
      return { value: block[name], from: `settings.env.${name}` };
    if (typeof place.env[name] === "string") return { value: place.env[name], from: `env.${name}` };
    return undefined;
  };
  const names = new Set([...Object.keys(block), ...Object.keys(place.env)]);
  const out: Settings = {};
  if (settingsPath.startsWith("~/") && !/\p{C}/u.test(settingsPath))
    out.settingsPath = settingsPath;

  const lifetime = (envName: string, settingName: string) => {
    const force = variable("FORCE_PROMPT_CACHING_5M");
    if (force && truthy(force.value)) return { ttl: "5m" as const, from: force.from };
    const env = variable(envName);
    const fromEnv = env && ttl(env.value);
    if (env && fromEnv) return { ttl: fromEnv, from: env.from };
    const fromSettings = ttl(settings[settingName]);
    if (fromSettings) return { ttl: fromSettings, from: `settings.${settingName}` };
    const long = variable("ENABLE_PROMPT_CACHING_1H");
    if (long && truthy(long.value)) return { ttl: "1h" as const, from: long.from };
    return undefined;
  };
  const main = lifetime("CLAUDE_CODE_PROMPT_CACHE_TTL", "promptCacheTtl");
  if (main) {
    out.cacheTtl = main.ttl;
    out.cacheTtlFrom = main.from;
  }
  const subagent = lifetime("CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL", "subagentPromptCacheTtl");
  if (subagent) out.subagentCacheTtl = subagent.ttl;
  const off = [...names]
    .sort()
    .find((name) => CACHING_OFF.test(name) && truthy(variable(name)?.value));
  if (off !== undefined) {
    out.caching = "off";
    out.cachingFrom = variable(off)!.from;
  }

  out.retentionDays = positive(settings.cleanupPeriodDays) ?? CLAUDE_CODE_RETENTION_DAYS;

  if (
    settings.autoCompactEnabled === false ||
    truthy(variable("DISABLE_AUTO_COMPACT")?.value) ||
    truthy(variable("DISABLE_COMPACT")?.value)
  ) {
    out.autoCompact = false;
  } else if (settings.autoCompactEnabled === true) {
    out.autoCompact = true;
  }
  const window =
    positive(variable("CLAUDE_CODE_AUTO_COMPACT_WINDOW")?.value) ??
    positive(settings.autoCompactWindow);
  if (window !== undefined) out.autoCompactWindow = window;

  // The names alone, as a skill's id would carry them; never the values.
  const overrides = [...skillOverrides(settings).keys()].filter((name) => SKILL_NAME.test(name));
  if (overrides.length) out.skillOverrides = overrides.sort();

  return out;
};

/**
 * The repositories `~/.claude.json` remembers folders for, in `githubRepoPaths`: each folder,
 * keyed as the Files keys paths, belongs to its `owner/repo`, folders since deleted included.
 */
export const claudeProjects = async (files: Files, place: Place): Promise<ProjectHint[]> => {
  const { githubRepoPaths } = await readJson(
    files,
    filesKey(agentLocations(HARNESS, place).mcp!.files[0]!, place.home),
  );
  if (!isRecord(githubRepoPaths)) return [];
  const hints: ProjectHint[] = [];
  for (const [project, paths] of Object.entries(githubRepoPaths)) {
    if (!isRepositoryKey(project)) continue;
    for (const path of stringList(paths)) {
      if (isAbsolute(path)) hints.push({ prefix: filesKey(path, place.home), project });
    }
  }
  return hints;
};

/**
 * Claude Code's context window: 1M tokens when settings.json's `model` asks for it with a `[1m]`
 * suffix, as in `opus[1m]`, and 200k otherwise. Undefined when there is no config directory.
 */
export const claudeContextWindow = async (
  files: Files,
  place?: Place,
): Promise<number | undefined> => {
  const config = place ? filesKey(claudeConfigDir(place), place.home) : findConfigDir(files.paths);
  if (config === undefined) return undefined;
  if (place && !hasPathsWithPrefix(files, `${config}/`)) return undefined;
  const { model } = await readJson(files, `${config}/settings.json`);
  return typeof model === "string" && /\[1m\]$/iu.test(model.trim()) ? 1_000_000 : 200_000;
};
