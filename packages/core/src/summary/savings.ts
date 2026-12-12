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

const ownerOf = (path: string) => {
  const segments = path.split("/");
  return Object.keys(FOLDERS).find((harness) =>
    FOLDERS[harness]!.some((folder) => segments.includes(folder)),
  );
};

export const fixesFor = (finding: Finding, harness: string) =>
  finding.fixes.filter((fix) => {
    if (fix.harnesses !== undefined) return fix.harnesses.includes(harness);
    const owner = ownerOf(fix.path);
    return owner === undefined || owner === harness;
  });

export const installed = (sheet: Sheet, kind?: Kind) =>
  sheet.lines.filter((line) => line.scope !== undefined && (!kind || line.ref.kind === kind));

/** Rules whose fix takes the whole line out of the context, so it saves the line's tokens. */
const REMOVES = new Set(["dead-skill", "dead-pack", "manual-only", "idle-mcp", "harness-mismatch"]);

/** Rules that say nothing to change. */
const SILENT = new Set(["drift"]);

/** Rules about a harness's settings, not its context: they show only with a change to make. */
export const SETTINGS = new Set(["cache-ttl", "cache-off", "short-history"]);

/** The lines still installed on the harness that a finding is about. */
export const linesOf = (finding: Finding, sheet: Sheet) =>
  installed(sheet).filter((line) =>
    finding.item !== undefined
      ? line.item === finding.item
      : finding.pack !== undefined && line.pack === finding.pack && line.ref.kind === "skill",
  );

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
  return { count: items.size, saves: [...items.values()].reduce((a, b) => a + b, other) };
};

/** Items a set of findings would save from a harness's chats, each once at the most any saves. */
export const unionSavings = (findings: Finding[], sheet: Sheet, { exactRemovals = false } = {}) => {
  const items = new Map<string, number>();
  for (const finding of findings) {
    const lines = linesOf(finding, sheet);
    if (REMOVES.has(finding.rule) && lines.length) {
      const edits = exactRemovals
        ? fixesFor(finding, sheet.harness).filter((edit) =>
            finding.where.some(
              ({ harness, machine }) => harness === sheet.harness && machine === edit.machine,
            ),
          )
        : undefined;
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
  return { items: items.size, tokensPerChat: [...items.values()].reduce((a, b) => a + b, 0) };
};

const removesListing = (
  edit: Fix,
  target: Pick<Fix, "machine" | "path">,
  item: string | undefined,
) => {
  if (edit.machine !== target.machine) return false;
  const path = target.path;
  switch (edit.action) {
    case "remove":
      return path === edit.path || path.startsWith(`${edit.path}/`);
    case "hide-from-model":
      return (
        edit.path === path ||
        (edit.set?.key === "policy.allow_implicit_invocation" &&
          edit.path === `${path.slice(0, path.lastIndexOf("/"))}/agents/openai.yaml`) ||
        (item?.startsWith("skill:") &&
          edit.set?.key === `skillOverrides.${item.slice("skill:".length)}` &&
          edit.path === claudeSettingsPath({ path }))
      );
    case "set":
      return edit.set?.key === `skills.config[path="${path}"].enabled` && edit.set.value === false;
    default:
      return false;
  }
};

/** What every chat saves when a line's listing goes: the smallest machine's, none where the model never sees it. */
const removedPerChat = (line: Line) => {
  const { listings } = line;
  if (listings === undefined) return line.tokens.value;
  const local = line.machines.map((machine) =>
    Math.max(
      0,
      ...listings
        .filter((listing) => listing.machine === machine)
        .map(({ listed }) => estimateTokens(listed)),
    ),
  );
  return Math.min(line.tokens.value, ...local);
};

const removesMeasuredListing = (line: Line, edits: Fix[]) => {
  const file = (path: string) => (line.ref.kind === "skill" ? skillFile(path) : path);
  // Each machine's own install path; a report without listings has only the line's one path.
  const targets =
    line.listings?.map(({ machine, path }) => ({ machine, path: file(path) })) ??
    (line.path === undefined
      ? []
      : line.machines.map((machine) => ({ machine, path: file(line.path!) })));
  return (
    targets.length > 0 &&
    targets.every((target) => edits.some((edit) => removesListing(edit, target, line.item)))
  );
};

export interface DescriptionSavingsOptions {
  maxCharsFallback?: number;
  everyInstall?: boolean;
}

const minimumListingSavings = (
  line: Line | undefined,
  shortening: Fix[],
  edits: Fix[],
  maxChars: number | undefined,
) => {
  if (!line || maxChars === undefined) return 0;
  const listings =
    line.listings ??
    (line.path !== undefined && line.machines.length === 1
      ? [{ machine: line.machines[0]!, path: line.path, listed: line.chars.listed }]
      : []);
  if (
    !listings.length ||
    line.machines.some((machine) => !listings.some((listing) => listing.machine === machine))
  )
    return 0;
  return Math.min(
    ...listings.map(({ machine, path, listed }) => {
      const target = { machine, path: skillFile(path) };
      if (edits.some((edit) => removesListing(edit, target, line.item)))
        return Math.min(line.tokens.value, estimateTokens(listed));
      return shortening.some((edit) => edit.machine === machine && edit.path === target.path)
        ? estimateTokens(Math.max(0, listed - maxChars))
        : 0;
    }),
  );
};

/** Scope shortening to surviving installs and use the sheet's size only for its own file. */
export const survivingDescriptions = (
  findings: Finding[],
  edits: Fix[],
  sheet: Sheet,
  { maxCharsFallback, everyInstall }: DescriptionSavingsOptions = {},
) =>
  findings.flatMap((finding) => {
    const { harness } = sheet;
    const machines = new Set(
      finding.where.filter((where) => where.harness === harness).map((where) => where.machine),
    );
    const targets = fixesFor(finding, harness).filter(
      (fix) => fix.action === "shorten" && (fix.machine === undefined || machines.has(fix.machine)),
    );
    const remaining = targets.filter(
      (target) => !edits.some((edit) => removesListing(edit, target, finding.item)),
    );
    if (!remaining.length) return [];
    if (everyInstall) {
      const [line] = linesOf(finding, sheet);
      const value = minimumListingSavings(
        line,
        remaining,
        edits,
        finding.evidence.maxChars ?? maxCharsFallback,
      );
      return [{ ...finding, savesTokens: { value, basis: "estimated" as const } }];
    }
    if (
      maxCharsFallback === undefined &&
      remaining.length === finding.fixes.length &&
      finding.where.every((where) => where.harness === harness)
    )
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
