import type { Finding, Fix, Kind, Line, Sheet } from "@loadsheet/schema";
import { claudeSettingsPath, skillFile } from "../fixes.ts";
import { estimateTokens } from "../rules/rule.ts";

// Which findings concern a harness's context now, which of their fixes apply to it, and the tokens
// those fixes save a chat, each item counted once. The summary and Wrapped both count with these.

/**
 * The folders each harness keeps its own files in, at home or in a project; a fix under none of
 * them, such as a pack's source, applies to every harness.
 */
const FOLDERS: Record<string, string[]> = {
  "claude-code": [".claude", ".claude.json"],
  codex: [".codex"],
  cursor: [".cursor"],
  gemini: [".gemini"],
  grok: [".grok"],
  opencode: [".opencode", "opencode"],
  windsurf: [".codeium", ".windsurf"],
};

const HARNESS_NAMES = Object.keys(FOLDERS);
const FOLDER_RANK = new Map<string, number>();
for (let rank = 0; rank < HARNESS_NAMES.length; rank++) {
  for (const folder of FOLDERS[HARNESS_NAMES[rank]!]!) {
    if (!FOLDER_RANK.has(folder)) FOLDER_RANK.set(folder, rank);
  }
}

const ownerOf = (path: string) => {
  let best = HARNESS_NAMES.length;
  let start = 0;
  while (start <= path.length) {
    const slash = path.indexOf("/", start);
    const end = slash === -1 ? path.length : slash;
    if (end > start) {
      const rank = FOLDER_RANK.get(path.slice(start, end));
      if (rank !== undefined && rank < best) {
        best = rank;
        if (best === 0) break;
      }
    }
    if (slash === -1) break;
    start = slash + 1;
  }
  return best < HARNESS_NAMES.length ? HARNESS_NAMES[best] : undefined;
};

const EMPTY_FIXES: Fix[] = [];
const fixesCache = new WeakMap<Fix[], { length: number; byHarness: Map<string, Fix[]> }>();

export const fixesFor = (finding: Finding, harness: string): Fix[] => {
  const all = finding.fixes;
  if (all.length === 0) return EMPTY_FIXES;
  let entry = fixesCache.get(all);
  if (!entry || entry.length !== all.length) {
    entry = { length: all.length, byHarness: new Map() };
    fixesCache.set(all, entry);
  }
  let filtered = entry.byHarness.get(harness);
  if (filtered !== undefined) return filtered;
  filtered = [];
  for (const fix of all) {
    if (fix.harnesses !== undefined) {
      if (fix.harnesses.includes(harness)) filtered.push(fix);
    } else {
      const owner = ownerOf(fix.path);
      if (owner === undefined || owner === harness) filtered.push(fix);
    }
  }
  entry.byHarness.set(harness, filtered);
  return filtered;
};

const EMPTY_LINES: Line[] = [];

interface SheetIndex {
  length: number;
  inst: Line[];
  byKind: Map<Kind, Line[]>;
  byItem: Map<string, Line[]>;
  byPackSkill: Map<string, Line[]>;
}

const sheetCache = new WeakMap<Line[], SheetIndex>();

const indexSheet = (sheet: Sheet): SheetIndex => {
  const lines = sheet.lines;
  const cached = sheetCache.get(lines);
  if (cached && cached.length === lines.length) return cached;
  const inst: Line[] = [];
  const byKind = new Map<Kind, Line[]>();
  const byItem = new Map<string, Line[]>();
  const byPackSkill = new Map<string, Line[]>();
  for (const line of lines) {
    if (line.scope === undefined) continue;
    inst.push(line);
    let kindList = byKind.get(line.ref.kind);
    if (!kindList) {
      kindList = [];
      byKind.set(line.ref.kind, kindList);
    }
    kindList.push(line);
    let itemList = byItem.get(line.item);
    if (!itemList) {
      itemList = [];
      byItem.set(line.item, itemList);
    }
    itemList.push(line);
    if (line.pack !== undefined && line.ref.kind === "skill") {
      let packList = byPackSkill.get(line.pack);
      if (!packList) {
        packList = [];
        byPackSkill.set(line.pack, packList);
      }
      packList.push(line);
    }
  }
  const index: SheetIndex = { length: lines.length, inst, byKind, byItem, byPackSkill };
  sheetCache.set(lines, index);
  return index;
};

export const installed = (sheet: Sheet, kind?: Kind) => {
  const index = indexSheet(sheet);
  return kind ? [...(index.byKind.get(kind) ?? EMPTY_LINES)] : [...index.inst];
};

/** Rules whose fix takes the whole line out of the context, so it saves the line's tokens. */
const REMOVES = new Set(["dead-skill", "dead-pack", "manual-only", "idle-mcp", "harness-mismatch"]);

/** Rules that say nothing to change. */
const SILENT = new Set(["drift"]);

/** Rules about a harness's settings, not its context: they show only with a change to make. */
export const SETTINGS = new Set(["cache-ttl", "cache-off", "short-history"]);

/** The lines still installed on the harness that a finding is about. */
export const linesOf = (finding: Finding, sheet: Sheet): Line[] => {
  const index = indexSheet(sheet);
  if (finding.item !== undefined) return index.byItem.get(finding.item) ?? EMPTY_LINES;
  if (finding.pack !== undefined) return index.byPackSkill.get(finding.pack) ?? EMPTY_LINES;
  return EMPTY_LINES;
};

/**
 * Whether a finding asks for a change to the harness's context as it is now. A project's auto
 * memory is no line of a sheet, so a finding about one concerns the harness it names, with no
 * tokens to save: a session in another project never loads that memory.
 */
export const concerns = (finding: Finding, sheet: Sheet) =>
  !SILENT.has(finding.rule) &&
  (!SETTINGS.has(finding.rule) || finding.fixes.length > 0) &&
  finding.level !== "info" &&
  finding.where.some((where) => where.harness === sheet.harness) &&
  (finding.item === undefined && finding.pack === undefined
    ? true
    : finding.item?.startsWith("memory:") || linesOf(finding, sheet).length > 0);

/** Items and the tokens a session of the harness would save, counting each item once. */
export const tally = (findings: Finding[], sheet: Sheet) => {
  const items = new Map<string, number>();
  let other = 0;
  for (const finding of findings) {
    const lines = linesOf(finding, sheet);
    if (REMOVES.has(finding.rule) && lines.length) {
      for (const line of lines) items.set(line.item, line.tokens.value);
    } else if (finding.item !== undefined) {
      if (!items.has(finding.item)) items.set(finding.item, finding.savesTokens?.value ?? 0);
    } else {
      other += finding.savesTokens?.value ?? 0;
    }
  }
  let saves = other;
  for (const value of items.values()) saves += value;
  return { count: items.size, saves };
};

/** Items a set of findings would save from a harness's chats, each once at the most any saves. */
export const unionSavings = (findings: Finding[], sheet: Sheet, { exactRemovals = false } = {}) => {
  const items = new Map<string, number>();
  for (const finding of findings) {
    const lines = linesOf(finding, sheet);
    if (REMOVES.has(finding.rule) && lines.length) {
      let edits: EditIndex | undefined;
      if (exactRemovals) {
        const whereMachines = new Set<string>();
        for (const where of finding.where) {
          if (where.harness === sheet.harness) whereMachines.add(where.machine);
        }
        const matched: Fix[] = [];
        for (const edit of fixesFor(finding, sheet.harness)) {
          if (edit.machine !== undefined && whereMachines.has(edit.machine)) matched.push(edit);
        }
        edits = indexEdits(matched);
      }
      for (const line of lines) {
        if (edits !== undefined && !removesMeasuredListing(line, edits)) continue;
        const saves = edits === undefined ? line.tokens.value : removedPerChat(line);
        items.set(line.item, Math.max(items.get(line.item) ?? 0, saves));
      }
    } else if (finding.item !== undefined) {
      const saves = finding.savesTokens?.value ?? 0;
      items.set(finding.item, Math.max(items.get(finding.item) ?? 0, saves));
    }
  }
  let tokensPerChat = 0;
  for (const value of items.values()) tokensPerChat += value;
  return { items: items.size, tokensPerChat };
};

const OPENAI_YAML_SUFFIX = "/agents/openai.yaml";
const CODEX_DISABLED_PREFIX = 'skills.config[path="';
const CODEX_DISABLED_SUFFIX = '"].enabled';
const CODEX_DISABLED_MIN = CODEX_DISABLED_PREFIX.length + CODEX_DISABLED_SUFFIX.length;

interface MachineEditIndex {
  removePaths: Set<string>;
  hidePaths: Set<string>;
  openaiDirs: Set<string>;
  claudeOverrides: Map<string, Set<string>>;
  codexDisabled: Set<string>;
}

type EditIndex = Map<string | undefined, MachineEditIndex>;

const indexEdits = (edits: readonly Fix[]): EditIndex => {
  const byMachine: EditIndex = new Map();
  for (const edit of edits) {
    if (edit.action !== "remove" && edit.action !== "hide-from-model" && edit.action !== "set")
      continue;
    let idx = byMachine.get(edit.machine);
    if (!idx) {
      idx = {
        removePaths: new Set(),
        hidePaths: new Set(),
        openaiDirs: new Set(),
        claudeOverrides: new Map(),
        codexDisabled: new Set(),
      };
      byMachine.set(edit.machine, idx);
    }
    if (edit.action === "remove") {
      idx.removePaths.add(edit.path);
    } else if (edit.action === "hide-from-model") {
      idx.hidePaths.add(edit.path);
      const key = edit.set?.key;
      if (key === "policy.allow_implicit_invocation" && edit.path.endsWith(OPENAI_YAML_SUFFIX)) {
        idx.openaiDirs.add(edit.path.slice(0, -OPENAI_YAML_SUFFIX.length));
      } else if (key !== undefined && key.startsWith("skillOverrides.")) {
        let names = idx.claudeOverrides.get(edit.path);
        if (!names) {
          names = new Set();
          idx.claudeOverrides.set(edit.path, names);
        }
        names.add(key.slice("skillOverrides.".length));
      }
    } else {
      const key = edit.set?.key;
      if (
        edit.set?.value === false &&
        key !== undefined &&
        key.length >= CODEX_DISABLED_MIN &&
        key.startsWith(CODEX_DISABLED_PREFIX) &&
        key.endsWith(CODEX_DISABLED_SUFFIX)
      ) {
        idx.codexDisabled.add(
          key.slice(CODEX_DISABLED_PREFIX.length, key.length - CODEX_DISABLED_SUFFIX.length),
        );
      }
    }
  }
  return byMachine;
};

const hasRemovePrefix = (removePaths: Set<string>, path: string) => {
  if (removePaths.has(path)) return true;
  let slash = path.indexOf("/");
  while (slash !== -1) {
    if (removePaths.has(path.slice(0, slash))) return true;
    slash = path.indexOf("/", slash + 1);
  }
  return false;
};

const removesListingIn = (
  edits: EditIndex,
  target: Pick<Fix, "machine" | "path">,
  item: string | undefined,
) => {
  const idx = edits.get(target.machine);
  if (!idx) return false;
  const path = target.path;
  if (idx.removePaths.size > 0 && hasRemovePrefix(idx.removePaths, path)) return true;
  if (idx.hidePaths.has(path)) return true;
  if (idx.openaiDirs.size > 0 && idx.openaiDirs.has(path.slice(0, path.lastIndexOf("/"))))
    return true;
  if (
    idx.claudeOverrides.size > 0 &&
    item !== undefined &&
    item.startsWith("skill:") &&
    idx.claudeOverrides.get(claudeSettingsPath({ path }))?.has(item.slice("skill:".length))
  )
    return true;
  return idx.codexDisabled.has(path);
};

/** What every chat saves when a line's listing goes: the smallest machine's, none where the model never sees it. */
const removedPerChat = (line: Line) => {
  const { listings } = line;
  if (listings === undefined) return line.tokens.value;
  if (line.machines.length === 1) {
    const only = line.machines[0]!;
    let best = 0;
    for (const listing of listings) {
      if (listing.machine === only) {
        const tokens = estimateTokens(listing.listed);
        if (tokens > best) best = tokens;
      }
    }
    return Math.min(line.tokens.value, best);
  }
  const maxByMachine = new Map<string, number>();
  for (const listing of listings) {
    const tokens = estimateTokens(listing.listed);
    const prev = maxByMachine.get(listing.machine);
    if (prev === undefined || tokens > prev) maxByMachine.set(listing.machine, tokens);
  }
  let min = line.tokens.value;
  for (const machine of line.machines) {
    const local = maxByMachine.get(machine) ?? 0;
    if (local < min) min = local;
  }
  return min;
};

const removesMeasuredListing = (line: Line, edits: EditIndex) => {
  const isSkill = line.ref.kind === "skill";
  // Each machine's own install path; a report without listings has only the line's one path.
  if (line.listings !== undefined) {
    if (line.listings.length === 0) return false;
    for (const { machine, path } of line.listings) {
      if (!removesListingIn(edits, { machine, path: isSkill ? skillFile(path) : path }, line.item))
        return false;
    }
    return true;
  }
  if (line.path === undefined || line.machines.length === 0) return false;
  const targetPath = isSkill ? skillFile(line.path) : line.path;
  for (const machine of line.machines) {
    if (!removesListingIn(edits, { machine, path: targetPath }, line.item)) return false;
  }
  return true;
};

export interface DescriptionSavingsOptions {
  maxCharsFallback?: number;
  everyInstall?: boolean;
}

const minimumListingSavings = (
  line: Line | undefined,
  shortening: Fix[],
  edits: EditIndex,
  maxChars: number | undefined,
) => {
  if (!line || maxChars === undefined) return 0;
  const listings =
    line.listings ??
    (line.path !== undefined && line.machines.length === 1
      ? [{ machine: line.machines[0]!, path: line.path, listed: line.chars.listed }]
      : []);
  if (!listings.length) return 0;
  if (line.machines.length === 1) {
    const only = line.machines[0]!;
    if (!listings.some((listing) => listing.machine === only)) return 0;
  } else {
    const listedMachines = new Set(listings.map((listing) => listing.machine));
    for (const machine of line.machines) {
      if (!listedMachines.has(machine)) return 0;
    }
  }
  let shortByMachine: Map<string | undefined, Set<string>> | undefined;
  if (shortening.length > 2) {
    shortByMachine = new Map();
    for (const edit of shortening) {
      let paths = shortByMachine.get(edit.machine);
      if (!paths) {
        paths = new Set();
        shortByMachine.set(edit.machine, paths);
      }
      paths.add(edit.path);
    }
  }
  let min = Infinity;
  for (const { machine, path, listed } of listings) {
    const target = { machine, path: skillFile(path) };
    let saving: number;
    if (removesListingIn(edits, target, line.item)) {
      saving = Math.min(line.tokens.value, estimateTokens(listed));
    } else {
      const shortened = shortByMachine
        ? (shortByMachine.get(machine)?.has(target.path) ?? false)
        : shortening.some((edit) => edit.machine === machine && edit.path === target.path);
      saving = shortened ? estimateTokens(Math.max(0, listed - maxChars)) : 0;
    }
    if (saving < min) min = saving;
  }
  return min;
};

/** Scope shortening to surviving installs and use the sheet's size only for its own file. */
export const survivingDescriptions = (
  findings: Finding[],
  edits: Fix[],
  sheet: Sheet,
  { maxCharsFallback, everyInstall }: DescriptionSavingsOptions = {},
) => {
  if (!findings.length) return [];
  const editIndex = indexEdits(edits);
  const { harness } = sheet;
  return findings.flatMap((finding) => {
    const machines = new Set<string>();
    let allOnHarness = true;
    for (const where of finding.where) {
      if (where.harness === harness) machines.add(where.machine);
      else allOnHarness = false;
    }
    const remaining: Fix[] = [];
    for (const fix of fixesFor(finding, harness)) {
      if (fix.action !== "shorten") continue;
      if (fix.machine !== undefined && !machines.has(fix.machine)) continue;
      if (!removesListingIn(editIndex, fix, finding.item)) remaining.push(fix);
    }
    if (!remaining.length) return [];
    if (everyInstall) {
      const [line] = linesOf(finding, sheet);
      const value = minimumListingSavings(
        line,
        remaining,
        editIndex,
        finding.evidence.maxChars ?? maxCharsFallback,
      );
      return [{ ...finding, savesTokens: { value, basis: "estimated" as const } }];
    }
    if (maxCharsFallback === undefined && remaining.length === finding.fixes.length && allOnHarness)
      return [finding];

    const [line] = linesOf(finding, sheet);
    const maxChars = finding.evidence.maxChars ?? maxCharsFallback;
    const canEstimate =
      line?.path !== undefined &&
      line.machines.length === 1 &&
      remaining.length === 1 &&
      remaining[0]!.machine === line.machines[0] &&
      remaining[0]!.path === skillFile(line.path) &&
      typeof maxChars === "number" &&
      line.chars.listed > maxChars;
    const savesTokens = canEstimate
      ? { value: estimateTokens(line.chars.listed - maxChars), basis: "estimated" as const }
      : undefined;
    return [{ ...finding, savesTokens }];
  });
};
