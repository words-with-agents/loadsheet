import type { Finding, Fix, Grade, Line, Report, Sheet, Skipped } from "@loadsheet/schema";
import { SIGNALS } from "@loadsheet/schema";
import { managedSource } from "./fixes.ts";
import { oversizedSubagentModel } from "./rules/oversized-subagent.ts";
import { harnessTokens, setupTokens } from "./setup.ts";
import { tokens as short } from "./usage-view.ts";
import { compare, daysBetween, num, plural } from "./common.ts";

/** Where the prompt a person pastes into their agent lives. */
export const PROMPT_DOC = "https://loadsheet.dev/docs/guide/fixes";

/** The page an agent fetches to follow the fix checks. */
export const AGENT_DOC = "https://loadsheet.dev/docs/agent.md";

/** Lines shown per sheet: the heaviest, with one line for the rest. */
const SHEET_ROWS = 10;

/** The width the text aims for; a path or a command that does not fit runs past it, never cut. */
const WIDTH = 100;

/** The widest a finding's item is padded to; a longer one pushes its evidence along. */
const ITEM_WIDTH = 32;

const VISIBLE_RE = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

/** Fast ASCII-printable scan matching every code point in `VISIBLE_RE` without invoking the regex engine. */
const hasDirtyChar = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) continue;
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Control characters and direction overrides made visible. Names, paths and commands come from
 * files on the machine, and one of them must not move the cursor or recolour the terminal.
 */
export const visible = (text: string) =>
  hasDirtyChar(text)
    ? text.replace(VISIBLE_RE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
    : text;

const hasDirtyOpt = (text: string | undefined) => text !== undefined && hasDirtyChar(text);

/** Checks only the non-`usage` fields `renderText` reads, leaving `fix.set.value` untouched. */
const hasDirtyTextFields = (report: Report): boolean => {
  if (
    hasDirtyChar(report.tool) ||
    hasDirtyChar(report.mode) ||
    hasDirtyOpt(report.source) ||
    hasDirtyChar(report.window[0]) ||
    hasDirtyChar(report.window[1])
  ) {
    return true;
  }
  const cleanShort = report.machines.length > 1 ? new Set<string>() : undefined;
  let previousMachine: string | undefined;
  let previousHarness: string | undefined;
  const dirtyName = (name: string | undefined, previous: string | undefined) => {
    if (name === undefined || name === previous || cleanShort?.has(name)) return false;
    if (hasDirtyChar(name)) return true;
    cleanShort?.add(name);
    return false;
  };
  let previousFix: Fix | undefined;
  let previousFinding: Finding | undefined;
  let previousLine: Line | undefined;
  for (const machine of report.machines) {
    if (dirtyName(machine.name, previousMachine) || hasDirtyOpt(machine.error)) return true;
    previousMachine = machine.name;
  }
  for (const sheet of report.sheet) {
    if (dirtyName(sheet.harness, previousHarness) || hasDirtyOpt(sheet.fixedTokens?.basis))
      return true;
    previousHarness = sheet.harness;
    for (const line of sheet.lines) {
      if (
        hasDirtyChar(line.item) ||
        (line.ref.kind !== previousLine?.ref.kind && hasDirtyChar(line.ref.kind)) ||
        (line.path !== previousLine?.path && hasDirtyOpt(line.path)) ||
        (line.managedBy !== previousLine?.managedBy && hasDirtyOpt(line.managedBy)) ||
        (line.pack !== previousLine?.pack && hasDirtyOpt(line.pack))
      ) {
        return true;
      }
      previousLine = line;
    }
  }
  for (const entry of report.coverage) {
    if (
      dirtyName(entry.machine, previousMachine) ||
      dirtyName(entry.harness, previousHarness) ||
      hasDirtyOpt(entry.settings?.cacheTtlFrom) ||
      hasDirtyOpt(entry.settings?.cacheTtl) ||
      hasDirtyOpt(entry.settings?.caching)
    ) {
      return true;
    }
  }
  for (const finding of report.findings) {
    if (
      hasDirtyChar(finding.id) ||
      (finding.rule !== previousFinding?.rule && hasDirtyChar(finding.rule)) ||
      (finding.level !== previousFinding?.level && hasDirtyChar(finding.level)) ||
      hasDirtyOpt(finding.item) ||
      (finding.pack !== previousFinding?.pack && hasDirtyOpt(finding.pack)) ||
      (finding.via !== previousFinding?.via && hasDirtyOpt(finding.via))
    ) {
      return true;
    }
    previousFinding = finding;
    for (const where of finding.where) {
      if (dirtyName(where.machine, previousMachine) || dirtyName(where.harness, previousHarness))
        return true;
      previousMachine = where.machine;
      previousHarness = where.harness;
    }
    if (finding.frontmatterFiles) {
      for (const file of finding.frontmatterFiles) {
        if (
          dirtyName(file.machine, previousMachine) ||
          dirtyName(file.harness, previousHarness) ||
          hasDirtyChar(file.path) ||
          hasDirtyChar(file.status)
        ) {
          return true;
        }
      }
    }
    for (const fix of finding.fixes) {
      if (
        dirtyName(fix.machine, previousMachine) ||
        (fix.action !== previousFix?.action && hasDirtyChar(fix.action)) ||
        (fix.path !== previousFix?.path && hasDirtyChar(fix.path)) ||
        (fix.run !== previousFix?.run && hasDirtyOpt(fix.run)) ||
        (fix.managedBy !== previousFix?.managedBy && hasDirtyOpt(fix.managedBy)) ||
        (fix.pack !== previousFix?.pack && hasDirtyOpt(fix.pack)) ||
        (fix.set?.key !== previousFix?.set?.key && hasDirtyOpt(fix.set?.key))
      ) {
        return true;
      }
      previousFix = fix;
    }
  }
  for (const skip of report.skipped) {
    if (hasDirtyChar(skip.rule) || hasDirtyChar(skip.harness) || hasDirtyChar(skip.reason)) {
      return true;
    }
    if (skip.missing) {
      for (const item of skip.missing) {
        if (hasDirtyChar(item)) return true;
      }
    }
  }
  return false;
};

const sanitizeValue = (value: unknown, key?: string): unknown => {
  if (typeof value === "string") return key === "value" ? value : visible(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = sanitizeValue(v, k);
    }
    return out;
  }
  return value;
};

/** Clones and sanitizes every non-`usage` field with exact `key !== "value"` reviver semantics. */
const sanitizeTextReport = (exact: Report): Report => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(exact)) {
    if (key === "usage" || value === undefined) continue;
    out[key] = sanitizeValue(value, key);
  }
  return out as unknown as Report;
};

/**
 * Rows as columns two spaces apart; `right` columns align right, the last column is never padded.
 * A column in `caps` is padded to at most that width, and a longer cell pushes its row along.
 */
const table = (
  rows: string[][],
  right: number[] = [],
  indent = "  ",
  caps: Record<number, number> = {},
) => {
  if (!rows.length) return [];
  const widths = rows[0]!.map((_, col) => {
    let width = 0;
    for (const row of rows) width = Math.max(width, row[col]?.length ?? 0);
    return Math.min(caps[col] ?? Infinity, width);
  });
  return rows.map((row) =>
    (
      indent +
      row
        .map((cell, col) =>
          col === row.length - 1 && !right.includes(col)
            ? cell
            : right.includes(col)
              ? cell.padStart(widths[col]!)
              : cell.padEnd(widths[col]!),
        )
        .join("  ")
    ).trimEnd(),
  );
};

/** Words after a head, wrapped at the width, each line after the first indented. */
const wrap = (head: string, words: string[], indent: string) => {
  const out: string[] = [];
  let line = head;
  for (const piece of words) {
    if (line !== head && line.length + 1 + piece.length > WIDTH) {
      out.push(line);
      line = `${indent}${piece}`;
    } else line = `${line} ${piece}`;
  }
  out.push(line);
  return out;
};

/** Names joined by commas, wrapped at the width. */
const wrapList = (head: string, names: string[], indent: string) =>
  wrap(
    head,
    names.map((name, index) => (index < names.length - 1 ? `${name},` : name)),
    indent,
  );

const tokens = (value: number) => `~${num(value)}`;

// Header

/**
 * What a session starts with, of its context window, then the setup's share and the harness's own
 * on a line of their own.
 */
const startsWith = (sheet: Sheet): [string, string?] => {
  const window = sheet.contextWindow ? ` of ${tokens(sheet.contextWindow)}` : "";
  const setup = tokens(setupTokens(sheet));
  if (!sheet.fixedTokens) {
    return [`your setup ${setup} tokens${window}; no session reported what it started with`];
  }
  return [
    `each starts with ${tokens(sheet.fixedTokens.value)}${window} tokens (${sheet.fixedTokens.basis})`,
    `your setup ${setup}, the harness's own ${tokens(harnessTokens(sheet)!)}`,
  ];
};

const header = (report: Report): string[] => {
  if (report.mode === "pack") {
    const harness = report.sheet[0]?.harness;
    return [
      `${report.tool}: pack ${report.source ?? ""}`.trimEnd(),
      `Weighed${harness ? ` for ${harness}` : ""} from its files alone: a pack has no sessions, so no usage.`,
    ];
  }
  const out = [
    `${report.tool}: ${report.mode} report, ${report.window[0]} to ${report.window[1]} (${plural(daysBetween(...report.window), "day")})`,
  ];
  const read = report.machines.filter((machine) => machine.reachable).map((m) => m.name);
  const unread = report.machines.filter((machine) => !machine.reachable);
  out.push(`${read.length === 1 ? "Machine" : "Machines"}: ${read.join(", ") || "none"}`);
  for (const machine of unread) {
    out.push(`  not read: ${machine.name}${machine.error ? ` (${machine.error})` : ""}`);
  }
  const starts = report.sheet.map(startsWith);
  const rows = table(
    report.sheet.map((sheet, index) => [
      sheet.harness,
      plural(sheet.sessions, "session"),
      starts[index]![0],
    ]),
    [1],
  );
  rows.forEach((row, index) => {
    const [first, second] = starts[index]!;
    out.push(row);
    if (second) out.push(" ".repeat(row.length - first.length) + second);
  });
  return out;
};

// Sheets

const usesOf = (line: Line) => {
  if (line.ref.kind === "instructions") return "-";
  const uses = line.use.byModel + line.use.byUser;
  return uses ? num(uses) : "never";
};

const sheetBlock = (report: Report, sheet: Sheet): string[] => {
  const lines = [...sheet.lines].sort(
    (a, b) => b.tokens.value - a.tokens.value || compare(a.item, b.item),
  );
  const shown = lines.slice(0, SHEET_ROWS);
  const rest = lines.slice(SHEET_ROWS);
  const title =
    `${sheet.harness}: ${plural(lines.length, "line")}, ` +
    (report.mode === "pack"
      ? `${tokens(setupTokens(sheet))} tokens listed`
      : `your setup ${tokens(setupTokens(sheet))} tokens`) +
    (rest.length ? `; the ${shown.length} heaviest` : "");
  if (!lines.length) return [`${sheet.harness}: nothing installed or listed`];
  const pack = report.mode === "pack";
  const rows = pack
    ? [
        ["tokens", "listed", "body", "item"],
        ...shown.map((line) => [
          num(line.tokens.value),
          num(line.chars.listed),
          num(line.chars.body),
          line.item,
        ]),
      ]
    : [
        ["tokens", "in", "uses", "item"],
        ...shown.map((line) => [
          num(line.tokens.value),
          `${Math.round(line.exposure.share * 100)}%`,
          usesOf(line),
          line.item,
        ]),
      ];
  const out = [title, ...table(rows, [0, 1, 2])];
  if (rest.length) {
    const restTokens = rest.reduce((sum, line) => sum + line.tokens.value, 0);
    out.push(`  and ${plural(rest.length, "more line")}, ${tokens(restTokens)} tokens together`);
  }
  return out;
};

const sheetLegend = (report: Report) =>
  report.mode === "pack"
    ? "tokens: what it adds to every session; listed and body: its characters."
    : "tokens: what it adds to every session; in: share of sessions it was in; uses: times invoked.";

// Coverage

const GRADE: Record<Grade, string> = { exact: "exact", inferred: "inferred", none: "-" };
/** The signals behind the sheets and rules; usage history and its settings have a view of their own. */
const HISTORY_SIGNALS = new Set<string>(["usage", "cacheTtl", "turns", "hours", "tools", "limits"]);
const SHEET_SIGNALS = SIGNALS.filter((signal) => !HISTORY_SIGNALS.has(signal));

const coverageBlock = (report: Report): string[] => {
  if (!report.coverage.length) return [];
  const rows = [
    ["machine", "harness", "sessions", ...SHEET_SIGNALS],
    ...report.coverage.map((entry) => [
      entry.machine,
      entry.harness,
      entry.installed ? num(entry.sessions) : "-",
      ...SHEET_SIGNALS.map((signal) => GRADE[entry.signals[signal]]),
    ]),
  ];
  const absent = report.coverage.some((entry) => !entry.installed);
  return [
    `What each harness lets loadsheet see: exact, inferred, or - for nothing${absent ? "; sessions - : not installed" : ""}`,
    ...table(rows, [2]),
  ];
};

// Findings

const RULE_TITLE: Record<string, string> = {
  "invisible-skill": "listed without its description, so the model cannot tell when to use it",
  "dead-skill": "listed for weeks and never invoked",
  "manual-only": "only you invoke it, yet its description is in every session",
  "expensive-description": "its description is longer than it needs to be",
  "dead-pack": "a pack none of whose skills is used",
  duplicate: "installed more than once",
  "heavy-instructions": "an instruction file larger than it should be",
  "dated-prompt": "prompt patterns written for older models",
  "missing-reference": "names files that are not there",
  "heavy-memory": "a memory index larger than an index needs to be",
  "stale-memory": "memories that look like dated state and have not changed in a month",
  "heavy-skill": "a long skill body loaded often",
  "oversized-subagent": "subagent requests that send a large context",
  "pull-waiting": "threads that pull-request updates keep waking",
  "idle-mcp": "an MCP server listed and never called",
  "harness-mismatch": "installed for a harness you do not use",
  drift: "differs between machines",
  "short-history": "too little history to judge",
  "cache-ttl": "the prompt cache lasted 5 minutes",
  "cache-off": "no request read the prompt cache",
  "unparsed-frontmatter": "its frontmatter is not valid YAML",
  "dead-override": "skillOverrides entries for unobserved skills",
};

const LEVEL_RANK: Record<string, number> = { cut: 0, fix: 1, info: 2 };

const times = (n: number) => (n === 1 ? "once" : `${num(n)} times`);

/** The numbers a rule judged on, in a few words; unknown keys as `key value`. */
const evidenceOf = (finding: Finding): string => {
  const e = finding.evidence;
  const has = (...keys: string[]) => keys.every((key) => typeof e[key] === "number");
  const uses = (byModel = e.byModel ?? 0, byUser = e.byUser ?? 0) =>
    byModel + byUser === 0
      ? "never invoked"
      : `invoked ${times(byModel + byUser)}${byUser && !byModel ? ", by you" : ""}`;
  switch (finding.rule) {
    case "invisible-skill":
      if (has("sessions", "bare"))
        return `bare in ${num(e.bare!)} of ${plural(e.sessions!, "session")}, ${uses()}`;
      break;
    case "dead-skill":
      if (has("sessions", "days"))
        return `in ${plural(e.sessions!, "session")} over ${plural(e.days!, "day")}, never invoked`;
      break;
    case "manual-only":
      if (has("sessions", "byUser"))
        return `in ${plural(e.sessions!, "session")}, invoked by you ${times(e.byUser!)}, never by the model`;
      break;
    case "expensive-description":
      if (has("listedChars", "maxChars")) {
        const head = `${num(e.listedChars!)} characters, over ${num(e.maxChars!)}`;
        return has("sessions", "uses")
          ? `${head}; ${plural(e.uses!, "use")} in ${plural(e.sessions!, "session")}`
          : head;
      }
      break;
    case "dead-pack":
      if (has("skills", "sessions"))
        return `${plural(e.skills!, "skill")}, none invoked in ${plural(e.sessions!, "session")}`;
      break;
    case "duplicate":
      if (has("copies")) return `${num(e.copies!)} copies`;
      break;
    case "heavy-instructions":
      if (has("chars", "maxChars")) {
        const head = `${num(e.chars!)} characters, over ${num(e.maxChars!)}`;
        return has("sessions") ? `${head}; loaded in ${plural(e.sessions!, "session")}` : head;
      }
      break;
    case "dated-prompt":
      if (has("pressure", "scaffolds", "fossils"))
        return `${plural(e.pressure!, "pressure word")}, ${plural(e.scaffolds!, "reasoning scaffold")}, ${plural(e.fossils!, "fossil")}`;
      break;
    case "missing-reference":
      if (has("missing")) {
        const head = `names ${plural(e.missing!, "missing file")}`;
        return has("sessions") ? `${head}; loaded in ${plural(e.sessions!, "session")}` : head;
      }
      break;
    case "heavy-memory":
      if (has("oversizedBytes"))
        return `up to ${num(e.oversizedBytes!)} bytes on disk; lines and characters not measured for indexes over the read cap`;
      if (has("lines", "chars", "maxLines", "maxChars"))
        return `${plural(e.lines!, "line")} and ${num(e.chars!)} characters, over ${num(e.maxLines!)} lines or ${num(e.maxChars!)} characters`;
      break;
    case "stale-memory":
      if (has("stale", "files"))
        return `${num(e.stale!)} of ${plural(e.files!, "file")} name a PR, branch or date, unchanged ${plural(e.days ?? 30, "day")}`;
      break;
    case "heavy-skill":
      if (has("chars", "loads", "maxChars"))
        return `up to ${num(e.chars!)} chars (>${num(e.maxChars!)}), ${plural(e.loads!, "recorded invocation")} (unverified loads)`;
      break;
    case "oversized-subagent":
      if (has("context", "requests", "maxContext")) {
        const model = oversizedSubagentModel(finding);
        return `${short(e.context!)} mean context${model ? ` on ${model}` : ""}, over ${short(e.maxContext!)}, in ${plural(e.requests!, "request")}`;
      }
      break;
    case "pull-waiting":
      if (has("wakes", "threads", "maxWakes")) {
        const head = `${num(e.wakes!)} wakes in ${plural(e.threads!, "thread")}, ${(e.wakes! / e.threads!).toFixed(1)} each, over ${num(e.maxWakes!)}`;
        // Only the pull requests a store joined to a thread count toward the spend.
        return has("pulls", "joined", "tokensAfterPull")
          ? `${head}; ${short(e.tokensAfterPull!)} spent after ${num(e.joined!)} of ${num(e.pulls!)} links`
          : head;
      }
      break;
    case "idle-mcp":
      if (has("sessions"))
        return `in ${plural(e.sessions!, "session")}, ${e.calls ? `called ${times(e.calls)}` : "never called"}`;
      break;
    case "harness-mismatch":
      if (has("sessions"))
        return `${plural(e.sessions!, "session")} in its harness on that machine`;
      break;
    case "drift":
      if (has("machines", "variants"))
        return `${num(e.variants!)} versions on ${num(e.machines!)} machines`;
      break;
    case "short-history":
      if (has("days", "sessions")) {
        const head = `${plural(e.days!, "day")} of history, ${plural(e.sessions!, "session")}`;
        if (has("retentionDays"))
          return `${head}; Claude Code deletes transcripts after ${plural(e.retentionDays!, "day")}`;
        return has("minDays") ? `${head}; the usage rules want ${num(e.minDays!)}` : head;
      }
      break;
    case "cache-ttl":
      if (has("days", "cacheWrite", "cacheWrite5m", "cacheRewrite") && e.cacheWrite! > 0)
        return `${Math.round((e.cacheWrite5m! / e.cacheWrite!) * 100)}% 5-min writes in ${plural(e.days!, "day")}; ${num(e.cacheRewrite!)} tokens might be reused`;
      break;
    case "cache-off":
      if (has("sessions", "tokens"))
        return `${plural(e.sessions!, "session")}, ${num(e.tokens!)} tokens sent, none read from the cache`;
      break;
    case "unparsed-frontmatter":
      if (has("files", "invalid"))
        return `${plural(e.files!, "file")}; ${e.invalid ? "no harness reads it" : "only a lenient parser reads it"}`;
      break;
    case "dead-override":
      if (has("overrides")) {
        const machines = [...new Set(finding.where.map((where) => where.machine))];
        return (
          plural(e.overrides!, "entry", "entries") +
          (machines.length ? ` on ${machines.join(", ")}` : "")
        );
      }
      break;
  }
  return Object.entries(e)
    .map(([key, value]) => `${visible(key)} ${num(value)}`)
    .join(", ");
};

/** A fix without its machine, and the machines it is for. */
interface FixEntry {
  machines: string[];
  fix: Omit<Fix, "machine">;
  seen?: Set<string>;
}

const encOptStr = (text: string | undefined) =>
  text === undefined ? "-" : `s${text.length}:${text}`;

const encVal = (value: unknown) => {
  if (value === undefined || value === null) return "-";
  if (typeof value === "string") return `s${value.length}:${value}`;
  if (typeof value === "boolean") return value ? "T" : "F";
  if (typeof value === "number")
    return Number.isFinite(value) ? `n${value === 0 ? 0 : value};` : "-";
  const json = JSON.stringify(value);
  return `j${json.length}:${json}`;
};

/** What a fix changes, whatever the machine. */
const bodyKey = (fix: Omit<Fix, "machine">) => {
  return `${fix.action.length}:${fix.action}|${fix.path.length}:${fix.path}|${encOptStr(fix.run)}|${encOptStr(fix.set?.key)}|${encVal(fix.set?.value)}|${encOptStr(fix.managedBy)}|${encOptStr(fix.pack)}`;
};

const sameFixBody = (a: Fix, b: Fix) =>
  a.action === b.action &&
  a.path === b.path &&
  a.run === b.run &&
  a.managedBy === b.managedBy &&
  a.pack === b.pack &&
  a.set?.key === b.set?.key &&
  a.set?.value === b.set?.value;

const addMachine = (entry: FixEntry, machine: string | undefined) => {
  if (machine === undefined) return;
  if (entry.seen ? entry.seen.has(machine) : entry.machines.includes(machine)) return;
  entry.machines.push(machine);
  if (entry.machines.length === 8) entry.seen = new Set(entry.machines);
  else entry.seen?.add(machine);
};

/** Fixes, those that differ only by machine merged into one. */
const entriesOf = (fixes: Fix[]): FixEntry[] => {
  const first = fixes[0]!;
  const single: FixEntry = { machines: [], fix: first };
  let entries: Map<string, FixEntry> | undefined;
  let previous = first;
  let entry = single;
  for (const fix of fixes) {
    if (!sameFixBody(previous, fix)) {
      entries ??= new Map([[bodyKey(first), single]]);
      const key = bodyKey(fix);
      entry = entries.get(key) ?? { machines: [], fix };
      entries.set(key, entry);
      previous = fix;
    }
    addMachine(entry, fix.machine);
  }
  return entries ? [...entries.values()] : [single];
};

/** A fix in full, on one line when it fits, else its command or key on the next. */
const fixLines = (entry: FixEntry, showMachine: boolean, indent: string): string[] => {
  const { fix } = entry;
  const where = showMachine && entry.machines.length ? `on ${entry.machines.join(", ")}: ` : "";
  const head = `${indent}${where}${fix.action} ${fix.path}`;
  const detail = fix.run
    ? `$ ${fix.run}`
    : fix.set
      ? `${fix.set.key} = ${visible(JSON.stringify(fix.set.value))}`
      : undefined;
  const managed = fix.action === "shorten" ? managedSource(fix) : undefined;
  if (managed) {
    const ask = managed.upstream ? ", or ask its author" : "";
    return [head, `${indent}  in ${visible(managed.source)}${ask}: ${managed.reason}`];
  }
  if (!detail) return [head];
  const oneLine = `${head}  ${detail}`;
  return oneLine.length <= WIDTH ? [oneLine] : [head, `${indent}  ${detail}`];
};

const INSTALLER: Record<string, string> = { skills: "the skills CLI", fleetrc: "fleetrc" };

interface SheetLineIndex {
  byHarnessItem: Map<string, Map<string, Line>>;
  firstByItem: Map<string, Line>;
  pluginPacks: Set<string | undefined>;
}

const buildSheetLineIndex = (report: Report): SheetLineIndex => {
  const byHarnessItem = new Map<string, Map<string, Line>>();
  const firstByItem = new Map<string, Line>();
  const pluginPacks = new Set<string | undefined>();
  for (const sheet of report.sheet) {
    let byItem = byHarnessItem.get(sheet.harness);
    if (!byItem) {
      byItem = new Map();
      byHarnessItem.set(sheet.harness, byItem);
    }
    for (const line of sheet.lines) {
      if (!byItem.has(line.item)) byItem.set(line.item, line);
      if (!firstByItem.has(line.item)) firstByItem.set(line.item, line);
      if (line.managedBy === "plugin") pluginPacks.add(line.pack);
    }
  }
  return { byHarnessItem, firstByItem, pluginPacks };
};

/** A finding's line on a harness it was found on, else on any. */
const lineOf = (
  report: Report,
  finding: Finding,
  harnesses: Set<string>,
  index: SheetLineIndex,
) => {
  if (finding.item === undefined) return undefined;
  for (const sheet of report.sheet) {
    if (!harnesses.has(sheet.harness)) continue;
    const hit = index.byHarnessItem.get(sheet.harness)?.get(finding.item);
    if (hit) return hit;
  }
  return index.firstByItem.get(finding.item);
};

type Settings = Report["coverage"][number]["settings"];

const settingsLookup = (report: Report) => {
  let index: Map<string, Settings[]> | undefined;
  return (finding: Finding) => {
    if (!index) {
      index = new Map();
      for (const row of report.coverage) {
        const key = `${row.machine}\0${row.harness}`;
        const rows = index.get(key);
        if (rows) rows.push(row.settings);
        else index.set(key, [row.settings]);
      }
    }
    const settings: Settings[] = [];
    for (const where of finding.where) {
      const rows = index.get(`${where.machine}\0${where.harness}`);
      if (rows) for (const row of rows) settings.push(row);
    }
    return settings;
  };
};

/** Why a finding has no fix, from what the Report holds about its line. */
const noFixReason = (
  report: Report,
  finding: Finding,
  getLineIndex: () => SheetLineIndex,
  settingsFor: (finding: Finding) => Settings[],
): string => {
  const getHarnesses = () => new Set(finding.where.map((where) => where.harness));
  switch (finding.rule) {
    case "drift": {
      const machines = [...new Set(finding.where.map((where) => where.machine))].sort(compare);
      return `its copies on ${machines.join(", ")} differ; bring them to one version with the tool that installed them.`;
    }
    case "short-history": {
      if (finding.evidence.retentionDays !== undefined)
        return "ask your agent to locate the active Claude Code settings.json before raising cleanupPeriodDays.";
      const settings = settingsFor(finding);
      if (
        settings.length &&
        settings.every((row) => (row?.retentionDays ?? 0) > report.config.window)
      )
        return "the harness keeps transcripts longer than the window; the usage rules judge once it holds more days.";
      if (settings.some((row) => row?.retentionDays !== undefined))
        return "the usage rules need more observed history; the reported history does not show it reached the retention limit.";
      return finding.where.some((where) => where.harness === "claude-code")
        ? "Claude Code deletes transcripts older than its `cleanupPeriodDays` setting (default 30); to judge more history, raise it in settings.json, never lower it."
        : "the harness kept too little history for the usage rules to judge.";
    }
    case "cache-ttl": {
      if (!finding.evidence.cacheRewrite)
        return "no reuse opportunity was observed; longer-lived writes can cost more.";
      const settings = settingsFor(finding);
      if (!settings.length || settings.some((row) => row?.cacheTtl !== "1h"))
        return "ask your agent to locate the active Claude Code settings.json and weigh possible reuse against higher write costs.";
      const harnesses = getHarnesses();
      const from = report.coverage.find(
        (row) =>
          harnesses.has(row.harness) &&
          finding.where.some((where) => where.machine === row.machine) &&
          row.settings?.cacheTtlFrom !== undefined,
      )?.settings?.cacheTtlFrom;
      return `the settings already ask for 1 hour${from ? ` (${from})` : ""}, so Claude Code itself wrote these 5-minute caches for ${finding.via ?? "these"} sessions; anthropics/claude-code#101685 tracks it.`;
    }
    case "cache-off":
      if (settingsFor(finding).some((row) => row?.caching === "off"))
        return "ask your agent to locate the active Claude Code settings.json and check which setting turned caching off.";
      return "no setting loadsheet reads turns caching off. A gateway or proxy between the harness and the API may drop it; ask its provider whether it passes prompt caching through.";
    case "heavy-instructions":
      return "every session that loads the file pays for all of it; trim what the agent does not need.";
    case "missing-reference":
      return "the agent goes looking for a file that moved or was deleted; point each relative link or path at where the file is now, or drop it.";
    case "dated-prompt":
      return "current models over-apply emphasis and reasoning scaffolds written for older ones; say each rule once, at normal volume, with its reason, and drop workarounds for retired models.";
    case "unparsed-frontmatter":
      return finding.evidence.invalid
        ? "nothing parses the frontmatter: Claude Code drops it and goes by the folder name and first body line, and Codex skips the skill. Fix the YAML, quoting any value that holds `: `."
        : "Claude Code and Codex read it after quoting the values that hold `: `, but a strict parser, such as the skills CLI's, skips the file. Quote those values.";
    case "dead-override":
      return "loadsheet did not see this skill. Check whether it belongs to a project before changing its override.";
    case "heavy-memory":
      return "this is the index on disk, not a confirmed session load. Keep one line per memory there and move details into each memory's own file.";
    case "stale-memory":
      return "the command moves eligible memories into archive/ without overwriting existing files. Drop only the lines for notes the command reports as archived.";
    case "heavy-skill": {
      const where =
        report.mode === "pack"
          ? ""
          : " If an installer manages that copy, make the change in its source rather than editing the installed copy.";
      return `a successful load puts the whole body in context; move what the agent rarely needs into files the skill points to.${where}`;
    }
    case "oversized-subagent":
      return "check which agent definition and model setting the runs use; give the agent a shorter brief, or choose a smaller model where you start it.";
    case "pull-waiting":
      return "each update of a watched pull request starts a turn; watch fewer pull requests, or until checks finish rather than until merged.";
    case "idle-mcp":
      return "the sessions that listed the server never called it; turn it off where you do not need it.";
    case "duplicate":
      return "loadsheet cannot tell which copy the harness skips, or that none is in use; keep one and remove the others with the tool that installed them.";
    case "dead-pack": {
      if (getLineIndex().pluginPacks.has(finding.pack))
        return "its skills come with a plugin. Turning the plugin off in /plugin also turns off its hooks and commands, which loadsheet does not read: check you need none of them first.";
      break;
    }
  }
  if (finding.level === "info") return "this is for you to know; there is nothing to change.";
  if (finding.item === undefined) return "loadsheet has no safe change to offer.";
  const harnesses = getHarnesses();
  const line = lineOf(report, finding, harnesses, getLineIndex());
  if (!line) return "loadsheet has no safe change to offer.";
  if (line.path === undefined)
    return "it is installed nowhere loadsheet reads, so there is no file to change.";
  if (line.managedBy === "plugin")
    return "it comes with a plugin, whose updates would undo any change to its files.";
  const installer = line.managedBy && INSTALLER[line.managedBy];
  if (installer) {
    const names = [...harnesses].join(" and ") || "this harness";
    return `${installer} manages its files, and loadsheet has no safe change to offer for ${names}.`;
  }
  return "loadsheet has no safe change to offer.";
};

const findingRows = (findings: Finding[]) =>
  table(
    findings.map((finding) => [
      finding.savesTokens ? tokens(finding.savesTokens.value) : "",
      finding.item ??
        finding.pack ??
        (finding.where[0]
          ? `${finding.where[0].harness}${finding.via ? ` via ${finding.via}` : ""}`
          : finding.id),
      evidenceOf(finding),
    ]),
    [0],
    "  ",
    { 1: ITEM_WIDTH },
  );

/**
 * The findings in full, rule by rule, and their summary. The summary is printed last: a terminal
 * shows the end of a long report, and it is what a person reads first.
 */
const findingsBlocks = (report: Report): { details: string[]; summary: string[] } => {
  const sessions = report.coverage.reduce((sum, row) => sum + row.sessions, 0);
  if (!report.findings.length) {
    if (report.mode !== "pack" && sessions === 0) {
      const where = report.machines.length > 1 ? "on these machines" : "on this machine";
      return {
        details: [],
        summary: [
          `No Claude Code or Codex sessions were found ${where} in the last ${plural(report.config.window, "day")}, so there is nothing to judge yet.`,
        ],
      };
    }
    return { details: [], summary: ["No findings."] };
  }
  const showMachine = report.machines.length > 1;
  const label = (finding: Finding) => finding.item ?? finding.pack ?? finding.id;

  // One machine's fix that several findings carry is printed once, with the findings it covers.
  // Machines share its line only when their fix covers the same findings.
  interface CoverEntry {
    fix: Fix;
    first: number;
    last: number;
    covers?: number[];
    fixes?: Fix[];
  }
  interface PendingCover {
    firstIdx: number;
    fixes: Fix[];
    map?: Map<string | undefined, CoverEntry>;
  }
  const coveredByBody = new Map<string, PendingCover>();
  const sharedKeyByFix = new Map<Fix, string>();
  const groupsByRule = new Map<string, Finding[]>();
  const minLevelByRule = new Map<string, number>();
  const rules: string[] = [];
  let hasSharedCandidates = false;

  for (let findingIdx = 0; findingIdx < report.findings.length; findingIdx++) {
    const finding = report.findings[findingIdx]!;
    let group = groupsByRule.get(finding.rule);
    if (!group) {
      group = [];
      groupsByRule.set(finding.rule, group);
      rules.push(finding.rule);
      minLevelByRule.set(finding.rule, LEVEL_RANK[finding.level] ?? 3);
    } else {
      const rank = LEVEL_RANK[finding.level] ?? 3;
      if (rank < minLevelByRule.get(finding.rule)!) minLevelByRule.set(finding.rule, rank);
    }
    group.push(finding);
    let previous: Fix | undefined;
    let body = "";
    let cover: PendingCover | undefined;
    for (const fix of finding.fixes) {
      if (!previous || !sameFixBody(previous, fix)) {
        previous = fix;
        body = bodyKey(fix);
        cover = coveredByBody.get(body);
        if (!cover) {
          cover = { firstIdx: findingIdx, fixes: [fix] };
          coveredByBody.set(body, cover);
          continue;
        }
      }
      if (!cover!.map && cover!.firstIdx === findingIdx) {
        cover!.fixes.push(fix);
        continue;
      }
      let map = cover!.map;
      if (!map) {
        hasSharedCandidates = true;
        map = new Map();
        for (const firstFix of cover!.fixes) {
          const existing = map.get(firstFix.machine);
          if (!existing) {
            map.set(firstFix.machine, {
              fix: firstFix,
              first: cover!.firstIdx,
              last: cover!.firstIdx,
            });
          } else {
            // A duplicate in the first finding also belongs to the shared fix if another finding follows.
            (existing.fixes ??= [existing.fix]).push(firstFix);
          }
        }
        cover!.map = map;
      }
      const entry = map.get(fix.machine);
      if (!entry) {
        map.set(fix.machine, { fix, first: findingIdx, last: findingIdx });
        continue;
      }
      (entry.fixes ??= [entry.fix]).push(fix);
      if (entry.last !== findingIdx) {
        (entry.covers ??= [entry.first]).push(findingIdx);
        entry.last = findingIdx;
      }
    }
  }

  const shared = new Map<string, { entry: FixEntry; covers: Finding[]; rule?: string }>();
  if (hasSharedCandidates) {
    const share = (body: string, entry: CoverEntry) => {
      if (!entry.covers) return;
      const key = `${body}|${entry.covers.join(",")}`;
      for (const fix of entry.fixes!) sharedKeyByFix.set(fix, key);
      let known = shared.get(key);
      if (!known) {
        known = {
          entry: { machines: [], fix: entry.fix },
          covers: entry.covers.map((index) => report.findings[index]!),
        };
        shared.set(key, known);
      }
      addMachine(known.entry, entry.fix.machine);
    };
    for (const [body, cover] of coveredByBody) {
      if (cover.map) {
        for (const entry of cover.map.values()) share(body, entry);
      }
    }
  }

  rules.sort((a, b) => minLevelByRule.get(a)! - minLevelByRule.get(b)!);

  const summary = [
    `${plural(report.findings.length, "finding")}; the number is tokens a session would save`,
    ...table(
      rules.map((rule) => {
        const group = groupsByRule.get(rule)!;
        let saves = 0;
        let fixed = 0;
        for (const finding of group) {
          saves += finding.savesTokens?.value ?? 0;
          if (finding.fixes.length) fixed++;
        }
        return [
          rule,
          num(group.length),
          saves ? tokens(saves) : "",
          fixed === group.length ? "all with a fix" : `${fixed ? num(fixed) : "none"} with a fix`,
        ];
      }),
      [1, 2],
    ),
  ];
  let lineIndex: SheetLineIndex | undefined;
  const settingsFor = settingsLookup(report);
  const getLineIndex = () => (lineIndex ??= buildSheetLineIndex(report));
  const out: string[] = [];
  for (const rule of rules) {
    const group = groupsByRule.get(rule)!;
    const fixable: Finding[] = [];
    const fixless: Finding[] = [];
    for (const finding of group) {
      if (finding.fixes.length) fixable.push(finding);
      else fixless.push(finding);
    }
    if (out.length) out.push("");
    out.push(
      `${rule} (${group[0]!.level}), ${num(group.length)}${RULE_TITLE[rule] ? `: ${RULE_TITLE[rule]}` : ""}`,
    );
    const sharedHere: string[] = [];
    // One table per rule, so the rows of fixed and fixless findings align.
    const rows = new Map(findingRows(group).map((row, index) => [group[index]!, row]));
    for (const finding of fixable) {
      out.push(rows.get(finding)!);
      const own: Fix[] = [];
      let findingShared: Set<string> | undefined;
      for (const fix of finding.fixes) {
        const key = sharedKeyByFix.get(fix);
        if (key === undefined) own.push(fix);
        else (findingShared ??= new Set()).add(key);
      }
      if (own.length) {
        for (const entry of entriesOf(own)) out.push(...fixLines(entry, showMachine, "    "));
      }
      if (findingShared) {
        for (const key of findingShared) {
          const known = shared.get(key)!;
          if (known.rule === undefined) {
            known.rule = rule;
            sharedHere.push(key);
          } else if (known.rule !== rule) {
            out.push(`      the fix shared with ${label(known.covers[0]!)}, under ${known.rule}`);
          }
        }
      }
    }
    for (const key of sharedHere) {
      const { entry, covers } = shared.get(key)!;
      const inGroup = covers.every((finding) => finding.rule === rule);
      const head =
        inGroup && covers.length === fixable.length
          ? [`  One fix for all ${num(covers.length)} above:`]
          : wrapList(`  One fix for ${num(covers.length)}:`, covers.map(label), "    ");
      out.push(...head, ...fixLines(entry, showMachine, "    "));
    }
    const reasons = new Map<string, Finding[]>();
    for (const finding of fixless) {
      const reason = noFixReason(report, finding, getLineIndex, settingsFor);
      let list = reasons.get(reason);
      if (!list) {
        list = [];
        reasons.set(reason, list);
      }
      list.push(finding);
    }
    for (const [reason, findings] of reasons) {
      const count = fixable.length || reasons.size > 1 ? ` for ${num(findings.length)}` : "";
      out.push(...wrap(`  No fix${count}:`, reason.split(" "), "    "));
      for (const finding of findings) {
        out.push(rows.get(finding)!);
        for (const file of finding.frontmatterFiles ?? []) {
          const where = file.machine ? `${file.machine}, ${file.harness}` : file.harness;
          const status = file.status === "invalid" ? "invalid YAML" : "needs lenient parsing";
          out.push(`    ${file.path} (${where}; ${status})`);
        }
      }
    }
  }
  return { details: out, summary };
};

// Skipped

const skippedBlock = (report: Report): string[] => {
  if (!report.skipped.length) return [];
  const why = (skip: Skipped) =>
    skip.reason === "not-enough-data"
      ? `${skip.harness}: too little data`
      : `${skip.harness}: no ${(skip.missing ?? []).join(", ") || "signal it needs"}`;
  if (report.mode === "pack") {
    return wrapList(
      "Not run on a pack, which has no usage and no other machine:",
      [...new Set(report.skipped.map((skip) => skip.rule))],
      "  ",
    );
  }
  const rules = [...new Set(report.skipped.map((skip) => skip.rule))];
  return [
    "Rules not run",
    ...table(
      rules.map((rule) => [
        rule,
        report.skipped
          .filter((skip) => skip.rule === rule)
          .map(why)
          .join("; "),
      ]),
    ),
  ];
};

/**
 * The Report for a person at a terminal: a header, the heaviest lines per harness, what each harness
 * lets loadsheet see, the findings by rule with every fix in full, and the rules that did not run.
 */
export const renderText = (exact: Report): string => {
  // Fast zero-copy check over the printed fields; only clone and sanitize non-usage fields when
  // control or bidi characters are actually present, preserving `fix.set.value` untouched.
  const report = hasDirtyTextFields(exact) ? sanitizeTextReport(exact) : exact;
  const findings = findingsBlocks(report);
  const blocks = [
    header(report),
    ...report.sheet.map((sheet) => sheetBlock(report, sheet)),
    report.sheet.length ? [sheetLegend(report)] : [],
    coverageBlock(report),
    findings.details,
    skippedBlock(report),
    findings.summary,
    [
      "loadsheet changes none of your files. Every number and fix as JSON: run it again with --json",
      "To have your agent apply the fixes you accept, paste it the prompt in",
      `  ${PROMPT_DOC}`,
    ],
  ];
  return `${blocks
    .filter((block) => block.length)
    .map((block) => block.join("\n"))
    .join("\n\n")}\n`;
};
