// What the user's agent should change, per harness and per installer. loadsheet never runs any of
// it: a Fix names the machine, the path and, when one exists, the exact command.
import type { Fix, Item, Line, Settings } from "@loadsheet/schema";
import {
  DATED_STATE,
  MAX_FILE_BYTES,
  MEMORY_ARCHIVABLE_FRONTMATTER,
  MEMORY_FRONTMATTER,
  MEMORY_FRONTMATTER_START,
  STALE_MEMORY_DAYS,
} from "@loadsheet/schema/helpers";
import { distinctMachines, type Install, type RuleSheet, type Unfiltered } from "./rules/rule.ts";

/** A word the shell reads as itself, or the text in single quotes. */
const quote = (text: string) =>
  /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

/** A path for the shell, keeping a leading `~/` outside the quotes so the shell expands it. */
const shellPath = (path: string) =>
  path.startsWith("~/") ? `~/${quote(path.slice(2))}` : quote(path);

const baseName = (path: string) => path.replace(/\/+$/u, "").split("/").pop() ?? path;

/** A skill's SKILL.md: its path when that is a file, else the file in its folder. */
export const skillFile = (path: string) => (path.endsWith(".md") ? path : `${path}/SKILL.md`);

/** The change that keeps one install from the model, without a machine. */
type Change = Omit<Fix, "machine">;

/** What a harness offers: how to hide a skill from its model, and its id in the skills CLI. */
interface HarnessFixes {
  /** The change that hides one install, or none when no change to it would last. */
  hide: (item: Item) => Change | undefined;
  /** The change that turns one install off in this harness alone, where another harness uses its path. */
  off?: (item: Item, sheet: RuleSheet, machine: string) => Change | undefined;
  /** The skills CLI's `--agent` id for this harness. */
  skillsAgent?: string;
  /** Whether a bare listing is the user's own choice, not the listing's budget. */
  bareByChoice?: (item: Item) => boolean;
  /** Of one skill's copies on a machine, those the harness does not load, when its order tells. */
  shadowed?: (copies: Item[]) => Item[];
}

const CLAUDE_FOLDERS = ["/skills/", "/commands/", "/agents/", "/rules/", "/plugins/"];

/** Use the outermost folder, including when a plugin contains its own skills. */
const claudeConfigDir = (path: string) => {
  let end = path.length;
  for (const folder of CLAUDE_FOLDERS) {
    const index = path.indexOf(folder);
    if (index >= 0 && index < end) end = index;
  }
  if (end === path.length) return;
  const dir = path.slice(0, end);
  if (
    !dir.includes("\n") &&
    !dir.includes("\r") &&
    !dir.includes("\u2028") &&
    !dir.includes("\u2029")
  )
    return dir;
};

/** Claude Code's settings file on the machine of an install. */
export const claudeSettingsPath = (path: string) =>
  `${claudeConfigDir(path) ?? "~/.claude"}/settings.json`;

const userSettingsCache = new WeakMap<RuleSheet["itemsOn"], Map<string, string>>();

/**
 * Claude Code's user settings file on a machine: in the config directory one of its user or plugin
 * Items is under, else `~/.claude`. A project's Item names the project's directory, so it is skipped.
 */
const userSettingsPath = (sheet: RuleSheet, machine: string) => {
  let byMachine = userSettingsCache.get(sheet.itemsOn);
  if (!byMachine) {
    byMachine = new Map();
    userSettingsCache.set(sheet.itemsOn, byMachine);
  }
  const cached = byMachine.get(machine);
  if (cached !== undefined) return cached;
  let result = "~/.claude/settings.json";
  for (const item of sheet.itemsOn(machine)) {
    if (item.scope === "project") continue;
    const dir = claudeConfigDir(item.path);
    if (dir !== undefined) {
      result = `${dir}/settings.json`;
      break;
    }
  }
  byMachine.set(machine, result);
  return result;
};

/**
 * A path in Codex's home, which the first group names: its own skills folder, its plugins, its
 * AGENTS.md or the config.toml its MCP servers come from. `~/.agents/skills` is not in it.
 */
const CODEX_HOME =
  /^(.*?)\/(?:skills\/|plugins\/cache\/|AGENTS(?:\.override)?\.md$|config\.toml$)/u;

const codexConfigCache = new WeakMap<RuleSheet["itemsOn"], Map<string, string>>();

/**
 * Codex's config.toml on a machine: in the home one of its user or plugin Items is in, since
 * `CODEX_HOME` moves it, else `~/.codex`.
 */
const codexConfigPath = (sheet: RuleSheet, machine: string) => {
  let byMachine = codexConfigCache.get(sheet.itemsOn);
  if (!byMachine) {
    byMachine = new Map();
    codexConfigCache.set(sheet.itemsOn, byMachine);
  }
  const cached = byMachine.get(machine);
  if (cached !== undefined) return cached;
  let result = "~/.codex/config.toml";
  for (const item of sheet.itemsOn(machine)) {
    if (item.scope === "project") continue;
    const dir = CODEX_HOME.exec(item.path)?.[1];
    if (dir !== undefined && !dir.endsWith("/.agents")) {
      result = `${dir}/config.toml`;
      break;
    }
  }
  byMachine.set(machine, result);
  return result;
};

const isClaudeCommandPath = (path: string): boolean => {
  if (!path.endsWith(".md")) return false;
  const end = path.length - 3;
  let lineStart = end;
  while (lineStart > 0) {
    const ch = path.charCodeAt(lineStart - 1);
    if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) break;
    lineStart -= 1;
  }
  const idx = path.indexOf("/commands/", lineStart);
  return idx !== -1 && idx + 10 < end;
};

const HARNESSES: Record<string, HarnessFixes> = {
  "claude-code": {
    // An installer rewrites the skill's files, so its skills are hidden in settings.json, where
    // `user-invocable-only` keeps `/name`. Claude Code reads no skillOverrides for a plugin's
    // skills, and a plugin update replaces its files, so a plugin's skill has no hide that lasts.
    hide: (item) => {
      if (item.managedBy === "plugin") return undefined;
      return item.managedBy === "skills" || item.managedBy === "fleetrc"
        ? {
            action: "hide-from-model",
            path: claudeSettingsPath(item.path),
            set: { key: `skillOverrides.${item.ref.name}`, value: "user-invocable-only" },
          }
        : {
            action: "hide-from-model",
            path: skillFile(item.path),
            set: { key: "disable-model-invocation", value: true },
          };
    },
    skillsAgent: "claude-code",
    // `skillOverrides: name-only` lists the skill as the bare `- name`, which is all its Item lists.
    bareByChoice: (item) =>
      item.modelInvocable && item.chars.listed === `- ${item.ref.name}\n`.length,
    // "If a skill and a command share the same name, the skill takes precedence" (Claude Code's
    // skills documentation), so a command is shadowed by a skill in the same config directory.
    shadowed: (copies) => {
      const skills = copies.filter((item) => /\/skills\/[^/]+$/u.test(item.path));
      return copies.filter(
        (item) =>
          isClaudeCommandPath(item.path) &&
          skills.some((skill) => claudeSettingsPath(skill.path) === claudeSettingsPath(item.path)),
      );
    },
  },
  codex: {
    // Codex reads the setting only from `agents/openai.yaml` in the skill's folder, which only a
    // hand-made skill keeps. A plugin update replaces the plugin's files. The skills CLI's `update`
    // deletes the skill's folder and copies it afresh (`cleanAndCreateDirectory`), taking the file
    // with it. fleetrc keeps the file, but as a local edit of its copy, which holds back every
    // later update of the skill until the user resolves it.
    hide: (item) =>
      item.managedBy === "hand"
        ? {
            action: "hide-from-model",
            path: `${item.path.endsWith(".md") ? item.path.slice(0, item.path.lastIndexOf("/")) : item.path}/agents/openai.yaml`,
            set: { key: "policy.allow_implicit_invocation", value: false },
          }
        : undefined,
    // Codex's own config turns a skill off by its SKILL.md path, for the model and for `$name`, and
    // expands `~` in it. The key names the `[[skills.config]]` entry with that path, to add when
    // there is none. A plugin's path holds its version, so an entry for it would not last.
    off: (item, sheet, machine) =>
      item.managedBy === "plugin"
        ? undefined
        : {
            action: "set",
            path: codexConfigPath(sheet, machine),
            set: { key: `skills.config[path="${skillFile(item.path)}"].enabled`, value: false },
          },
    skillsAgent: "codex",
  },
};

const withMachine = (machine: string, change: Change | undefined): Fix | undefined =>
  change && { machine, ...change };

const EMPTY_INSTALLS: Install[] = [];
const installsOfCache = new WeakMap<RuleSheet["installs"], WeakMap<Line, Install[]>>();

/** Each install of a line on the machines it holds for. */
export const installsOf = (sheet: RuleSheet, line: Line) => {
  let byLine = installsOfCache.get(sheet.installs);
  if (!byLine) {
    byLine = new WeakMap();
    installsOfCache.set(sheet.installs, byLine);
  }
  const cached = byLine.get(line);
  if (cached !== undefined) return cached;
  const raw = sheet.installs(line.item);
  let result: Install[];
  if (raw.length === 0 || line.machines.length === 0) {
    result = EMPTY_INSTALLS;
  } else {
    result = raw;
    let i = 0;
    for (const { machine } of raw) {
      while (i < line.machines.length && line.machines[i]! < machine) i++;
      if (line.machines[i] !== machine) {
        const machines = new Set(line.machines);
        result = raw.filter((install) => machines.has(install.machine));
        break;
      }
    }
  }
  byLine.set(line, result);
  return result;
};

const encodeOpt = (text: string | undefined) =>
  text === undefined ? "-" : `s${text.length}:${text}`;

/**
 * One Fix per distinct machine, action, path and key, and per machine and command: a command run
 * once does its work, so the same command again would fail. The first of each is kept.
 */
export const uniqueFixes = (fixes: Fix[]) => {
  const len = fixes.length;
  if (len <= 1) return fixes.slice();
  let prev = fixes[0]!.machine;
  if (prev !== undefined) {
    let i = 1;
    for (; i < len; i++) {
      const machine = fixes[i]!.machine;
      if (machine === undefined || machine <= prev) break;
      prev = machine;
    }
    if (i === len) return fixes.slice();
  }
  const seenAction = new Set<string>();
  let seenRun: Set<string> | undefined;
  const out: Fix[] = [];
  for (const fix of fixes) {
    const actionKey = `${encodeOpt(fix.machine)}|${fix.action.length}:${fix.action}|${fix.path.length}:${fix.path}|${encodeOpt(fix.set?.key)}`;
    if (seenAction.has(actionKey)) continue;
    let runKey: string | undefined;
    if (fix.run !== undefined) {
      runKey = `${encodeOpt(fix.machine)}|${fix.run}`;
      if (seenRun?.has(runKey)) continue;
    }
    seenAction.add(actionKey);
    if (runKey !== undefined) (seenRun ??= new Set()).add(runKey);
    out.push(fix);
  }
  return out;
};

/** Keeps a skill from one harness's model on every machine where the model may still invoke it. */
// A hide-from-model Fix needs a key or a command, so a harness loadsheet has no table for gets none.
export const hideFixes = (sheet: RuleSheet, line: Line): Fix[] => {
  const hide = HARNESSES[sheet.harness]?.hide;
  if (!hide) return [];
  return uniqueFixes(
    installsOf(sheet, line).flatMap(({ machine, item }) =>
      item.modelInvocable ? (withMachine(machine, hide(item)) ?? []) : [],
    ),
  );
};

/** fleetrc's key for a name, as `fleetrc remove` compares a source id with what it is given. */
const fleetrcKey = (name: string) =>
  name
    .normalize("NFC")
    .toLowerCase()
    .replace(/[. ]+$/u, "");

type ItemEntry = Item | Item[];

interface MachineItemsIndex {
  byPath: Map<string, ItemEntry>;
  byId: Map<Item["id"], ItemEntry>;
  fleetrcByKey: Map<string, Item[]>;
  fleetrcPacks: Set<string>;
}

const machineItemsIndex = new WeakMap<Unfiltered, Map<string | undefined, MachineItemsIndex>>();

const indexMachineItems = (unfiltered: Unfiltered, machine?: string): MachineItemsIndex => {
  let indexes = machineItemsIndex.get(unfiltered);
  if (!indexes) {
    indexes = new Map();
    machineItemsIndex.set(unfiltered, indexes);
  }
  const cached = indexes.get(machine);
  if (cached) return cached;
  const byPath = new Map<string, ItemEntry>();
  const byId = new Map<Item["id"], ItemEntry>();
  const items = unfiltered.items(machine);
  for (const item of items) {
    const atPath = byPath.get(item.path);
    if (atPath === undefined) byPath.set(item.path, item);
    else if (Array.isArray(atPath)) atPath.push(item);
    else byPath.set(item.path, [atPath, item]);
    const withId = byId.get(item.id);
    if (withId === undefined) byId.set(item.id, item);
    else if (Array.isArray(withId)) withId.push(item);
    else byId.set(item.id, [withId, item]);
  }
  let fleetrcByKey: Map<string, Item[]> | undefined;
  let fleetrcPacks: Set<string> | undefined;
  const index = {
    byPath,
    byId,
    get fleetrcByKey() {
      if (!fleetrcByKey) {
        fleetrcByKey = new Map();
        for (const item of items) {
          if (item.managedBy !== "fleetrc") continue;
          const key = fleetrcKey(baseName(item.path));
          const group = fleetrcByKey.get(key);
          if (group) group.push(item);
          else fleetrcByKey.set(key, [item]);
        }
      }
      return fleetrcByKey;
    },
    get fleetrcPacks() {
      if (!fleetrcPacks) {
        fleetrcPacks = new Set();
        for (const item of items) {
          if (item.managedBy === "fleetrc") fleetrcPacks.add(fleetrcKey(item.pack ?? ""));
        }
      }
      return fleetrcPacks;
    },
  };
  indexes.set(machine, index);
  return index;
};

/**
 * The Items in `index`, one machine's, that removing `item` reaches: those at its path, those
 * the Scan says it would take or break, and those with its id, since use is counted per id and
 * cannot be placed on one copy. Undefined when the Scan does not say what it reaches, or names a
 * path none of its Items is at: then nothing is known, and nothing is removed.
 */
const reachOf = (index: MachineItemsIndex, item: Item): ItemEntry | undefined => {
  const reaches = item.reaches;
  if (!reaches) return undefined;
  const atPath = index.byPath.get(item.path);
  const withId = index.byId.get(item.id);
  if (reaches.length === 0 && atPath === item && withId === item) return item;
  for (const path of reaches) {
    if (!index.byPath.has(path)) return undefined;
  }
  const seen = new Set<Item>();
  const out: Item[] = [];
  const addEntry = (entry: ItemEntry | undefined) => {
    if (!entry) return;
    if (!Array.isArray(entry)) {
      if (!seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
      return;
    }
    for (const other of entry) {
      if (seen.has(other)) continue;
      seen.add(other);
      out.push(other);
    }
  };
  addEntry(atPath);
  for (const path of reaches) addEntry(index.byPath.get(path));
  addEntry(withId);
  return out;
};

type RemovalScope = "all" | "listed";

const alreadyHidden = (item: Item, scope: RemovalScope) =>
  scope === "listed" && item.ref.kind === "skill" && !item.modelInvocable;

const mustKeep = (item: Item, scope: RemovalScope, unfiltered: Unfiltered, machine: string) =>
  alreadyHidden(item, scope) ||
  unfiltered.usedBy(item.id).length > 0 ||
  item.harnesses.some((harness) => !unfiltered.tellsUse(machine, harness));

const fleetrcChecks = new WeakMap<Unfiltered, Map<string, { inUse: boolean; source: boolean }>>();

// Every install with this name would unlink the same folders across the fleet.
const checkFleetrc = (unfiltered: Unfiltered, key: string, scope: RemovalScope) => {
  let checks = fleetrcChecks.get(unfiltered);
  if (!checks) {
    checks = new Map();
    fleetrcChecks.set(unfiltered, checks);
  }
  const id = `${scope}:${key}`;
  const cached = checks.get(id);
  if (cached) return cached;
  const inUse = unfiltered.machines.some((machine) => {
    const index = indexMachineItems(unfiltered, machine);
    return index.fleetrcByKey.get(key)?.some((start) => {
      const reach = reachOf(index, start);
      if (reach === undefined) return true;
      return Array.isArray(reach)
        ? reach.some((item) => mustKeep(item, scope, unfiltered, machine))
        : mustKeep(reach, scope, unfiltered, machine);
    });
  });
  const source = unfiltered.machines.length
    ? unfiltered.machines.some((machine) =>
        indexMachineItems(unfiltered, machine).fleetrcPacks.has(key),
      )
    : indexMachineItems(unfiltered).fleetrcPacks.has(key);
  const check = { inUse, source };
  checks.set(id, check);
  return check;
};

const removeOne = (
  sheet: RuleSheet,
  { machine, item }: Install,
  unfiltered: Unfiltered,
  scope: RemovalScope = "all",
): Fix | undefined => {
  if (alreadyHidden(item, scope)) return undefined;
  const table = HARNESSES[sheet.harness];
  const hide = () =>
    table && item.modelInvocable
      ? withMachine(machine, table.hide(item) ?? table.off?.(item, sheet, machine))
      : undefined;
  const index = indexMachineItems(unfiltered, machine);
  // This harness used it in sessions the filters left out, under this id or another one its file
  // had, so nothing about it is dead there.
  const atPath = index.byPath.get(item.path);
  if (
    unfiltered.usedBy(item.id).includes(sheet.harness) ||
    (atPath !== undefined &&
      (Array.isArray(atPath)
        ? atPath.some((other) => unfiltered.usedBy(other.id).includes(sheet.harness))
        : atPath !== item && unfiltered.usedBy(atPath.id).includes(sheet.harness)))
  ) {
    return undefined;
  }
  // Codex ships its `.system` skills with itself and may restore a deleted folder, so they are
  // turned off in its config, never removed.
  if (sheet.harness === "codex" && /\/skills\/\.system\//u.test(item.path))
    return item.modelInvocable
      ? withMachine(machine, table?.off?.(item, sheet, machine))
      : undefined;
  // A remove is offered only when what it reaches is known and none of it is in use or out of
  // sight; everything else is hidden or turned off.
  const reach = reachOf(index, item);
  if (reach === undefined) return hide();
  // Some harness uses something the removal reaches, whether or not the Scan lists a copy for
  // it: a harness can read a skill it does not load. Or one that loads it cannot tell use on this
  // machine. Hide the skill from this harness, or turn it off here.
  const kept = Array.isArray(reach)
    ? reach.some((other) => mustKeep(other, scope, unfiltered, machine))
    : mustKeep(reach, scope, unfiltered, machine);
  if (kept) return hide();
  // A plugin's skills come and go with the plugin, and an update replaces its files.
  if (item.managedBy === "plugin") return undefined;
  const remove: Fix = { machine, action: "remove", path: item.path };
  // A harness loadsheet has no table for gets the path and no command, once its installer's
  // checks below have passed.
  switch (item.managedBy) {
    case "skills": {
      if (!table?.skillsAgent) return remove;
      const scopeFlag = item.scope === "user" ? " --global" : "";
      return {
        ...remove,
        run: `npx skills remove ${quote(baseName(item.path))}${scopeFlag} --agent ${table.skillsAgent} --yes`,
      };
    }
    // `fleetrc remove` adds the skill to its source's `exclude` in the manifest and syncs, which
    // unlinks it from every agent; other machines follow at their next sync, after a commit and
    // push when the manifest lives in a repository. So only a fleet Report that read every machine
    // gives it, and only when nothing the unlink of any folder fleetrc links under that name
    // reaches, on any machine, is used by a harness or loaded by one that cannot tell use;
    // otherwise it is hidden or turned off here.
    // The command takes a name that matches a source id as that whole source, so a skill named
    // like a source any machine links from gets no command.
    case "fleetrc": {
      if (!unfiltered.wholeFleet) return hide();
      const base = baseName(item.path);
      const { inUse, source } = checkFleetrc(unfiltered, fleetrcKey(base), scope);
      if (inUse) return hide();
      return source
        ? undefined
        : table
          ? { ...remove, run: `fleetrc remove ${quote(base)}` }
          : remove;
    }
    // `rm -r` would take whatever else is at its path or the Scan says it reaches, so such a
    // folder is hidden instead; a copy under its id elsewhere on the disk stays where it is. The
    // path goes without a trailing slash: with one, `rm -r` of a link empties the folder it leads to.
    case "hand": {
      if (
        Array.isArray(reach) &&
        reach.some((other) =>
          other.path === item.path ? other.id !== item.id : item.reaches!.includes(other.path),
        )
      )
        return hide();
      if (!table) return remove;
      const trimmed = item.path.endsWith("/") ? item.path.replace(/\/+$/u, "") : item.path;
      return { ...remove, run: `rm -r ${shellPath(trimmed)}` };
    }
  }
};

/**
 * Removes a skill from one harness on every machine that has it, or hides it where removing could
 * take it from a harness that uses it. Use is read from the Scans before any filter.
 */
export const removeFixes = (
  sheet: RuleSheet,
  line: Line,
  unfiltered: Unfiltered,
  scope: RemovalScope = "all",
  pack?: string,
): Fix[] =>
  uniqueFixes(
    installsOf(sheet, line).flatMap((install) => {
      if (pack !== undefined && install.item.pack !== pack) return [];
      return removeOne(sheet, install, unfiltered, scope) ?? [];
    }),
  );

/**
 * Removes the copies of a skill that a harness does not load, because another copy on the same
 * machine shadows them, through the same guard as `removeFixes`: only its action changes, to
 * `dedupe`. Only a copy made by hand is removed, by its path: an installer removes by name, which
 * would take the copy that is loaded. A copy the guard would only hide, or keep, gets nothing, and
 * so does every copy of a harness whose order loadsheet does not know. The guard reads use by id,
 * which every copy shares, so a duplicate in use gets nothing either.
 */
export const dedupeFixes = (sheet: RuleSheet, installs: Install[], unfiltered: Unfiltered) => {
  const shadowed = HARNESSES[sheet.harness]?.shadowed;
  if (!shadowed) return [];
  const byMachine = new Map<string, Install[]>();
  for (const install of installs) {
    let list = byMachine.get(install.machine);
    if (!list) {
      list = [];
      byMachine.set(install.machine, list);
    }
    list.push(install);
  }
  return uniqueFixes(
    [...byMachine.values()].flatMap((copies) => {
      const lost = new Set(shadowed(copies.map(({ item }) => item)));
      return copies.flatMap((install) => {
        if (!lost.has(install.item) || install.item.managedBy !== "hand") return [];
        const fix = removeOne(sheet, install, unfiltered);
        return fix?.action === "remove" ? [{ ...fix, action: "dedupe" as const }] : [];
      });
    }),
  );
};

const shorten = (
  { machine, item }: Install,
  harness: string,
  path: string,
): Fix & { harnesses: string[] } => ({
  machine,
  action: "shorten",
  path,
  harnesses: [harness],
  ...(item.managedBy === "hand"
    ? {}
    : {
        managedBy: item.managedBy,
        ...(item.pack === undefined ? {} : { pack: item.pack }),
      }),
});

/**
 * Shortens each installed skill file once, retaining the harnesses that need the edit. A file an
 * installer manages names it, and its source when known: the installer's next update or sync
 * copies the file afresh, so the change goes to the source and the local copy follows.
 */
export const shortenFixes = (groups: { sheet: RuleSheet; installs: Install[] }[]): Fix[] => {
  if (groups.length === 1 && distinctMachines(groups[0]!.installs)) {
    const { sheet, installs } = groups[0]!;
    return installs.map((install) => shorten(install, sheet.harness, skillFile(install.item.path)));
  }
  const out: (Fix & { harnesses: string[] })[] = [];
  const byMachine = new Map<string, Map<string, Fix & { harnesses: string[] }>>();
  for (const { sheet, installs } of groups) {
    for (const install of installs) {
      const { machine, item } = install;
      const path = skillFile(item.path);
      let byPath = byMachine.get(machine);
      if (!byPath) {
        byPath = new Map();
        byMachine.set(machine, byPath);
      }
      const fix = byPath.get(path);
      if (!fix) {
        const created = shorten(install, sheet.harness, path);
        byPath.set(path, created);
        out.push(created);
      } else if (!fix.harnesses.includes(sheet.harness)) {
        fix.harnesses.push(sheet.harness);
      }
    }
  }
  return out;
};

/**
 * Where a change to a file an installer manages has to go so that the installer keeps it, and why
 * an edit of the installed copy would not last; undefined for a file made by hand. `upstream` is
 * true when the source may be someone else's, so its author can be asked.
 */
export const managedSource = ({
  managedBy,
  pack,
}: {
  managedBy?: Fix["managedBy"];
  pack?: string;
}): { source: string; reason: string; upstream: boolean } | undefined => {
  switch (managedBy) {
    case "plugin":
      return {
        source: pack ? `the ${pack} plugin's source` : "the plugin's source",
        reason: "a plugin update replaces the installed copy",
        upstream: true,
      };
    case "skills":
      return {
        source: pack ?? "the source the skills CLI installed it from",
        reason: "`npx skills update` replaces the installed copy",
        upstream: pack !== undefined,
      };
    case "fleetrc":
      return {
        source: pack ? `fleetrc's ${pack} source` : "its fleetrc source",
        reason: "an edit of the installed copy blocks fleetrc's later syncs",
        upstream: false,
      };
    default:
      return undefined;
  }
};

/** Whether every install of a line lists it bare by the user's own setting. */
export const bareByChoice = (sheet: RuleSheet, line: Line) => {
  const test = HARNESSES[sheet.harness]?.bareByChoice;
  const installs = sheet.installs(line.item);
  return test !== undefined && installs.length > 0 && installs.every(({ item }) => test(item));
};

/** The bare listing entry of a skill, `- name`, which is all a session that lists it bare pays. */
export const bareEntry = (name: string) => `- ${name}\n`.length;

/**
 * The longest description Claude Code puts in a listing entry: the default of its
 * `skillListingMaxDescChars` setting (2.1.330), which cuts a longer one.
 */
const LISTED_DESCRIPTION_MAX = 1536;

const listingBudgetCache = new WeakMap<
  Unfiltered,
  WeakMap<RuleSheet["itemsOn"], Map<string, number | undefined>>
>();

/**
 * The characters one machine's Claude Code listing needs for every description: the full entry of
 * every skill its sessions listed in the window, ignored ones included since they still take room,
 * plus a tenth. A skill installed there counts its Item's entry; one installed nowhere loadsheet
 * reads, what the sessions that listed it in full held. One installed nowhere loadsheet reads and
 * listed bare in every session has an unknown description, so it counts at the longest Claude
 * Code lists: too low a budget could be under the one the machine has, while one above what the
 * listing needs costs nothing, since a session pays for the listing and not for the budget.
 * Undefined when no session listed a skill bare, so the budget already fits.
 */
const listingBudget = (sheet: RuleSheet, machine: string, unfiltered: Unfiltered) => {
  let byItemsOn = listingBudgetCache.get(unfiltered);
  if (!byItemsOn) {
    byItemsOn = new WeakMap();
    listingBudgetCache.set(unfiltered, byItemsOn);
  }
  let byKey = byItemsOn.get(sheet.itemsOn);
  if (!byKey) {
    byKey = new Map();
    byItemsOn.set(sheet.itemsOn, byKey);
  }
  const cacheKey = `${sheet.harness}\0${machine}`;
  if (byKey.has(cacheKey)) return byKey.get(cacheKey);

  const listed = new Map<string, { sessions: number; bare: number; chars: number }>();
  let hasBare = false;
  for (const cell of unfiltered.cells(machine)) {
    if (cell.harness !== sheet.harness || !cell.item.startsWith("skill:")) continue;
    if (cell.bare > 0) hasBare = true;
    let known = listed.get(cell.item);
    if (!known) {
      known = { sessions: 0, bare: 0, chars: 0 };
      listed.set(cell.item, known);
    }
    known.sessions += cell.sessions;
    known.bare += cell.bare;
    known.chars += cell.chars;
  }
  if (!hasBare) {
    byKey.set(cacheKey, undefined);
    return undefined;
  }
  const installed = new Map<string, number>();
  for (const item of sheet.itemsOn(machine)) {
    installed.set(item.id, Math.max(installed.get(item.id) ?? 0, item.chars.listed));
  }
  let total = 0;
  for (const [id, { sessions, bare, chars }] of listed) {
    const own = installed.get(id);
    if (own !== undefined) total += own;
    else if (sessions > bare) {
      total += Math.round(
        (chars - bare * bareEntry(id.slice("skill:".length))) / (sessions - bare),
      );
    } else {
      // `- name: description` against `- name`.
      total += bareEntry(id.slice("skill:".length)) + ": ".length + LISTED_DESCRIPTION_MAX;
    }
  }
  const budget = Math.ceil((total * 11) / 10);
  byKey.set(cacheKey, budget);
  return budget;
};

/**
 * The settings change that gives Claude Code's skill listing room for every description, per
 * machine. Claude Code gives the listing `SLASH_COMMAND_TOOL_CHAR_BUDGET` characters when that
 * variable is set, else `contextWindow × 4 × (skillListingBudgetFraction ?? 0.01)`; past it, the
 * skills it has used least lose their descriptions. The Fix sets the variable in settings.json's
 * `env`, as a string since `env` holds strings: an absolute budget needs no knowledge of the
 * fraction or context window the machine has, where a fraction scaled from the default could
 * lower one the user already raised. Each machine gets the budget its own listing needs.
 */
export const listingBudgetFixes = (sheet: RuleSheet, line: Line, unfiltered: Unfiltered): Fix[] => {
  if (sheet.harness !== "claude-code") return [];
  // The budget is the machine's setting, so every machine the line holds for gets it, also one
  // where the skill is installed nowhere loadsheet reads, such as a project's or a bundled skill.
  const { machines } = line;
  const ordered = machines.every((machine, i) => i === 0 || machine > machines[i - 1]!);
  const fixes: Fix[] = [];
  for (const machine of ordered ? machines : new Set(machines)) {
    const budget = listingBudget(sheet, machine, unfiltered);
    if (budget !== undefined) {
      fixes.push(
        settingFix(userSettingsPath(sheet, machine), machine, {
          key: "env.SLASH_COMMAND_TOOL_CHAR_BUDGET",
          value: String(budget),
        }),
      );
    }
  }
  return fixes;
};

/** The variable a knob such as `settings.env.NAME` or `env.NAME` names; undefined for a setting. */
const variableOf = (knob: string | undefined) =>
  /^(?:settings\.)?env\.(\w+)$/u.exec(knob ?? "")?.[1];

/** A Fix that sets one key in Claude Code's user settings on a machine. */
const settingFix = (
  path: string,
  machine: string,
  set: { key: string; value: string | number },
): Fix => ({ machine, action: "set", path, set });

/**
 * The settings change that keeps Claude Code's main prompt cache 1 hour on a machine. A variable
 * goes in settings.json's `env`, which Claude Code applies over the environment it starts in, so it
 * outranks one a shell profile sets: FORCE_PROMPT_CACHING_5M is turned off there, and
 * CLAUDE_CODE_PROMPT_CACHE_TTL set to 1h. Otherwise `promptCacheTtl` is set.
 */
export const promptCacheFixes = (machine: string, settings: Settings): Fix[] => {
  const path = settings.settingsPath;
  if (!path) return [];
  const name = variableOf(settings.cacheTtlFrom);
  const lifetime = settingFix(path, machine, { key: "promptCacheTtl", value: "1h" });
  if (name === "FORCE_PROMPT_CACHING_5M")
    return [settingFix(path, machine, { key: `env.${name}`, value: "0" }), lifetime];
  if (name === "CLAUDE_CODE_PROMPT_CACHE_TTL")
    return [settingFix(path, machine, { key: `env.${name}`, value: "1h" })];
  return [lifetime];
};

/** The settings change that turns Claude Code's prompt caching back on, when a variable turned it off. */
export const cachingOnFixes = (machine: string, settings: Settings): Fix[] => {
  const name = settings.caching === "off" ? variableOf(settings.cachingFrom) : undefined;
  return name && settings.settingsPath
    ? [settingFix(settings.settingsPath, machine, { key: `env.${name}`, value: "0" })]
    : [];
};

/** Days of transcripts a retention fix keeps. */
const RETENTION_DAYS = 365;

/**
 * The settings change that keeps Claude Code's transcripts a year on a machine whose retention is
 * no longer than the window, so its own deletion cut the history short; never one that lowers it.
 */
export const retentionFixes = (sheet: RuleSheet, machine: string, window: number): Fix[] => {
  if (sheet.harness !== "claude-code") return [];
  const settings = sheet.settingsOn(machine);
  const days = settings?.retentionDays;
  if (!settings?.settingsPath || days === undefined || days > window || days >= RETENTION_DAYS)
    return [];
  return [
    settingFix(settings.settingsPath, machine, { key: "cleanupPeriodDays", value: RETENTION_DAYS }),
  ];
};

/** A path under a project's auto memory folder: `<config>/projects/<name>/<rest>`. */
const MEMORY_PATH = /^(.*)\/projects\/[^/]+\/memory\/MEMORY\.md$/u;

/** Resolve the exact scanned folder without putting its encoded home in a report or guessing from its label. */
const resolveMemory = (item: Item, index: boolean) => {
  const config = MEMORY_PATH.exec(item.path)?.[1];
  const digest = item.memory?.folderDigest;
  if (config === undefined || !digest) return undefined;
  const script =
    'const fs=require("node:fs"),crypto=require("node:crypto"),path=require("node:path");' +
    "const [root,digest]=process.argv.slice(1);" +
    'const folder=fs.readdirSync(root,{withFileTypes:true}).find(entry=>entry.isDirectory()&&crypto.createHash("sha256").update(entry.name).digest("hex")===digest);' +
    'if(!folder)throw Error("Scanned memory folder not found");' +
    'const memory=path.resolve(root,folder.name,"memory"),index=path.join(memory,"MEMORY.md");' +
    'if(!fs.lstatSync(memory).isDirectory()||!fs.lstatSync(index).isFile())throw Error("Scanned memory index not found");' +
    `console.log(${index ? "index" : "memory"});`;
  return `node -e ${quote(script)} -- ${shellPath(`${config}/projects`)} ${quote(digest)}`;
};

/**
 * The command that moves a project's stale memories into `archive/` beside them, never deleting
 * one: each Markdown file but the index, unchanged for STALE_MEMORY_DAYS, whose text looks like
 * dated state. Claude Code stops reading a file once it leaves the folder's top level.
 */
const archiveMemoryRun = (item: Item) => {
  const resolve = resolveMemory(item, false);
  if (!resolve) return undefined;
  const script =
    'const fs=require("node:fs"),{execFileSync}=require("node:child_process");' +
    `const cutoff=Date.now()-${STALE_MEMORY_DAYS * 86_400_000},dated=new RegExp(${JSON.stringify(DATED_STATE)},"u");` +
    `const start=new RegExp(${JSON.stringify(MEMORY_FRONTMATTER_START)},"u"),header=new RegExp(${JSON.stringify(MEMORY_FRONTMATTER)},"u"),archivable=new RegExp(${JSON.stringify(MEMORY_ARCHIVABLE_FRONTMATTER)},"iu");` +
    "const exists=file=>fs.lstatSync(file,{throwIfNoEntry:false})!==undefined;" +
    'const skipped=name=>{console.error("Not archived (destination exists): "+JSON.stringify(name));process.exitCode=1;};' +
    'for(const name of fs.readdirSync(".")){' +
    'if(name==="MEMORY.md"||!name.endsWith(".md"))continue;' +
    "const info=fs.lstatSync(name);" +
    `if(!info.isFile()||info.size>${MAX_FILE_BYTES}||info.mtimeMs>=cutoff)continue;` +
    'const text=fs.readFileSync(name,"utf8"),frontmatter=header.exec(text);' +
    "if(frontmatter?!archivable.test(frontmatter[1]):start.test(text))continue;" +
    "if(!dated.test(frontmatter?text.slice(frontmatter[0].length):text))continue;" +
    'fs.mkdirSync("archive",{recursive:true});' +
    'if(!fs.lstatSync("archive").isDirectory())throw Error("Archive is not a direct directory");' +
    'if(exists("archive/"+name)){skipped(name);continue;}' +
    'execFileSync("mv",["-n","./"+name,"archive/"],{stdio:"inherit"});' +
    'if(exists(name))skipped(name);else console.log("Archived: "+JSON.stringify(name));}';
  return `memory_dir="$(${resolve})" && cd "$memory_dir" && node -e ${quote(script)}`;
};

/** Shortening a project's MEMORY.md index, which every session in that project loads. */
export const shortenMemoryFix = (machine: string, item: Item): Fix[] => {
  const run = resolveMemory(item, true);
  return run
    ? [{ machine, harnesses: [...item.harnesses], action: "shorten", path: item.path, run }]
    : [];
};

/** Archiving a project's stale memories, then shortening its index of the lines that named them. */
export const staleMemoryFixes = (machine: string, item: Item): Fix[] => {
  const run = archiveMemoryRun(item);
  if (!run) return [];
  const folder = item.path.replace(/\/MEMORY\.md$/u, "");
  return [
    {
      machine,
      harnesses: [...item.harnesses],
      action: "remove",
      path: folder,
      run,
    },
    ...shortenMemoryFix(machine, item),
  ];
};
