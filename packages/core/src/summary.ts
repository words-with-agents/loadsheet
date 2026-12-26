import type { Kind, Line, Report, Sheet } from "@loadsheet/schema";
import { harnessTokens, setupTokens } from "./setup.ts";
import { AGENT_DOC, visible } from "./text.ts";
import { cell, fit, num, plain, plural, type Format, type Style } from "./common.ts";
import { concerns, fixesFor, installed, linesOf } from "./summary/savings.ts";
import {
  askRows,
  bySaves,
  exactSavings,
  fixRows,
  leverRows,
  scopedSheets,
  setupMonth,
  type AskRow,
  type ScopedMachine,
} from "./summary/rows.ts";
import { big, k, minus, thousands } from "./summary/units.ts";

export interface SummaryOptions {
  /** Colours the output; plain text when absent. */
  style?: Style;
  /** Shell-ready fleet selector for follow-up commands, if explicitly chosen. */
  fleetFlag?: string;
  /** Breaks this harness's context down item by item, instead of the overview of every harness. */
  harness?: string;
  /** In the breakdown, lists every skill instead of the heaviest. */
  all?: boolean;
  /**
   * Path to the linked snapshot, as displayed to the user. The page holds the full report, so the
   * terminal can use the short overview and direct the agent to the same report.
   */
  pagePath?: string;
}

const NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  grok: "Grok",
  copilot: "Copilot CLI",
  "copilot-chat": "Copilot Chat",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  kiro: "Kiro",
  pi: "Pi",
  windsurf: "Windsurf",
};

/** A harness's name as people write it. */
export const harnessName = (harness: string) =>
  (Object.hasOwn(NAMES, harness) ? NAMES[harness] : undefined) ?? harness;

/**
 * What a person types after `loadsheet` to name a harness: the part of its id before the dash, or
 * the whole id when that part is another harness's id (`copilot-chat`, as `copilot` is the CLI's).
 */
const shortId = (harness: string) =>
  harness === "copilot-chat" ? harness : harness.split("-")[0]!;

/** `npx loadsheet` with arguments, as a command to copy. */
export const reportCommand = (report: Report, args: string, fleetFlag?: string) =>
  `npx loadsheet ${args}${report.mode === "fleet" ? ` ${fleetFlag ?? "--fleet"}` : ""}`;

type FollowUp = (args: string) => string;

/** Names as a person lists them: `A`, `A and B`, `A, B and C`. */
const listOf = (names: string[]) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** The bar is this many cells; the heaviest harness's context fills LOADED of them. */
const BAR = 60;
const LOADED = 40;
/** The widest a legend line grows before it wraps. */
const WIDTH = 80;
/** Harness names are padded to this width. */
const NAME = 13;
/** The per-chat savings column ends at CHAT and the tokens-a-month column at RIGHT. */
const CHAT = 62;
const RIGHT = 72;
/** In the breakdown, token counts end at TOKENS and uses at USES. */
const TOKENS = 42;
const USES = 51;
/** Skills shown per group in the breakdown, without `--all`. */
const USED_ROWS = 5;
const NEVER_ROWS = 4;

// What the context holds

type Part = "harness" | Kind;

const PARTS: { part: Part; label: string; format: Format }[] = [
  { part: "harness", label: "built-in", format: "gray" },
  { part: "instructions", label: "instructions", format: "green" },
  { part: "skill", label: "skills", format: "blue" },
  { part: "mcp", label: "MCP", format: "yellow" },
  { part: "subagent", label: "agents", format: "magenta" },
];

const sum = (lines: Line[]) => lines.reduce((total, line) => total + line.tokens.value, 0);

/** Tokens a chat of the harness starts with, part by part, and how many skills cost any. */
const partsOf = (sheet: Sheet) =>
  PARTS.map((entry) => {
    if (entry.part === "harness") return { ...entry, tokens: harnessTokens(sheet) ?? 0, note: "" };
    const lines = installed(sheet, entry.part);
    const note =
      entry.part === "skill"
        ? ` (${plural(lines.filter((line) => line.tokens.value > 0).length, "skill")})`
        : "";
    return { ...entry, tokens: sum(lines), note };
  });

const totalOf = (sheet: Sheet) => (harnessTokens(sheet) ?? 0) + setupTokens(sheet);
const windowOf = (sheet: Sheet) => sheet.contextWindow ?? 200_000;

/**
 * Cells per part: `cells` split by largest remainder, every part with tokens getting at least one.
 */
const cellsOf = (tokens: number[], cells: number) => {
  const total = tokens.reduce((a, b) => a + b, 0);
  if (!total || cells <= 0) return tokens.map(() => 0);
  const exact = tokens.map((value) => (value / total) * cells);
  const out = exact.map((value, index) =>
    tokens[index]! > 0 ? Math.max(1, Math.floor(value)) : 0,
  );
  const order = exact
    .map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .filter(({ index }) => tokens[index]! > 0)
    .sort((a, b) => b.rest - a.rest);
  for (let left = cells - out.reduce((a, b) => a + b, 0), i = 0; left > 0 && order.length; left--)
    out[order[i++ % order.length]!.index]!++;
  for (let over = out.reduce((a, b) => a + b, 0) - cells; over > 0; over--) {
    const widest = out.indexOf(Math.max(...out));
    out[widest]!--;
  }
  return out;
};

// Rendering

/** The version, the machines it could not read, and the chat line for `harnesses` when given. */
const header = (report: Report, harnesses?: string[]) => {
  const out = [report.tool.replace("@", " ")];
  for (const machine of report.machines.filter((m) => !m.reachable))
    out.push(`not read: ${machine.name}${machine.error ? ` (${visible(machine.error)})` : ""}`);
  if (harnesses === undefined) return out;
  const names = harnesses.length ? listOf(harnesses.map(harnessName)) : "your coding agent";
  out.push("", `Learn what you send to ${names} with the first message of every chat.`);
  return out;
};

const harnessBlock = (style: Style, sheet: Sheet, scale: number) => {
  const parts = partsOf(sheet);
  const total = totalOf(sheet);
  const window = windowOf(sheet);
  const name = cell(style, "bold", harnessName(sheet.harness), NAME);
  const known = sheet.fixedTokens !== undefined;
  const used = Math.round((total / window) * 100);
  const remaining = Math.max(0, window - total);
  const free =
    known || remaining === 0
      ? `${Math.round((remaining / window) * 100)}% free (${k(remaining)})`
      : "free space unknown";
  const title = `${name}${k(total)} tokens · ${used}% context window${known ? "" : style("dim", "; the harness's own is unknown")}`;
  const loaded = Math.max(1, Math.round((total / scale) * LOADED));
  const cells = cellsOf(
    parts.map((part) => part.tokens),
    Math.min(loaded, BAR - 1),
  );
  const filled = cells.reduce((a, b) => a + b, 0);
  const bar =
    parts.map((part, index) => style(part.format, "█".repeat(cells[index]!))).join("") +
    style("dim", "░".repeat(BAR - filled)) +
    " " +
    style("dim", free);
  const legend: string[] = [];
  let lineText = "";
  let line = "";
  for (const part of parts) {
    if (!part.tokens) continue;
    const value = `${part.label} ${thousands(part.tokens)}${part.note}`;
    const text = `■ ${value}`;
    const styled = `${style(part.format, "■")} ${value}`;
    if (lineText && lineText.length + 2 + text.length > WIDTH) {
      legend.push(line);
      lineText = line = "";
    }
    lineText += (lineText ? "  " : "") + text;
    line += (line ? "  " : "") + styled;
  }
  if (line) legend.push(line);
  return [title, bar, ...legend];
};

/** A line of the savings table: a name column, the change, and the tokens right-aligned. */
const savingsLine = (
  style: Style,
  name: string,
  nameFormat: Format | undefined,
  text: string,
  chat: string,
  month: string,
) => {
  // A name as wide as the column, such as "Needs your OK", still keeps a space before the change.
  const width = Math.max(NAME, name.length + 1);
  const head = `  ${name.padEnd(width)}${text}`;
  const gap = Math.max(2, CHAT - head.length - chat.length);
  const left = `${head}${" ".repeat(gap)}${chat}`;
  const green = (value: string) => (value ? style(["green", "bold"], value) : "");
  return `  ${cell(style, nameFormat, name, width)}${text}${" ".repeat(gap)}${green(chat)}${" ".repeat(Math.max(2, RIGHT - left.length - month.length))}${green(month)}`.trimEnd();
};

const overview = (report: Report, sheets: Sheet[], style: Style, command: FollowUp) => {
  const out: string[] = [];
  const scale = Math.max(...sheets.map(totalOf), 1);
  for (const sheet of sheets) out.push("", ...harnessBlock(style, sheet, scale));

  const groups: {
    name: string;
    rows: { text: string; chat: number; month: number; saving: boolean }[];
  }[] = [];
  const asks: AskRow[] = [];
  for (const sheet of sheets) {
    let scoped: ScopedMachine[] | undefined;
    const getScoped = () => (scoped ??= scopedSheets(report, sheet));
    groups.push({
      name: harnessName(sheet.harness),
      rows: fixRows(report, sheet, { project: true, places: false, scoped: getScoped })
        .filter((row) => row.saves > 0 || row.month > 0)
        .sort((a, b) => b.month - a.month || b.saves - a.saves)
        .map((row) => ({ text: row.text, chat: row.saves, month: row.month, saving: true })),
    });
    asks.push(...askRows(report, sheet, { project: true, scoped: getScoped }));
  }
  const levers = leverRows(report);
  if (levers.length)
    groups.push({
      name: "Behaviour",
      rows: levers.map((lever) => ({
        text: lever.text,
        chat: 0,
        month: lever.month,
        saving: false,
      })),
    });
  const shown = groups
    .filter(({ rows }) => rows.length)
    .sort((a, b) => b.rows[0]!.month - a.rows[0]!.month);
  const ask = [...asks].sort((a, b) => b.saves - a.saves)[0];
  const hasEdits = report.findings.some((finding) => finding.fixes.length > 0);
  out.push("");
  if (!shown.length && !ask) {
    out.push(
      hasEdits
        ? "Exact fixes are available, with no estimated token savings here."
        : nothingToCut(sheets),
    );
  } else {
    const title = "Breakdown";
    const chat = "saved per chat";
    const perMonth = "a month";
    out.push(
      `${style("bold", title)}${" ".repeat(Math.max(2, CHAT - title.length - chat.length))}${style("dim", chat)}${" ".repeat(Math.max(2, RIGHT - CHAT - perMonth.length))}${style("dim", perMonth)}`,
    );
    for (const { name, rows } of shown) {
      rows.forEach((row, index) =>
        out.push(
          savingsLine(
            style,
            index ? "" : name,
            undefined,
            row.text,
            row.chat ? minus(row.chat) : "",
            // A behaviour lever's tokens are spend to cut, not a sum the setup gets back.
            row.month ? `${row.saving ? "−" : ""}${big(row.month)}` : "",
          ),
        ),
      );
    }
    if (ask)
      out.push(
        savingsLine(
          style,
          "Needs your OK",
          "yellow",
          ask.text,
          ask.saves ? minus(ask.saves) : "",
          ask.month ? `−${big(ask.month)}` : "",
        ),
      );
  }

  out.push("");
  const commands = sheets
    .map((sheet) => style("cyan", command(shortId(sheet.harness))))
    .join("   ");
  out.push(`${cell(style, "dim", "More detail", NAME + 2)}${commands}`);
  out.push(`${cell(style, "dim", "As a web page", NAME + 2)}${style("cyan", command("--ui"))}`);
  if (hasEdits) out.push(applyLine(style, command));
  return out;
};

/**
 * The overview when the caller links the web page: a line per harness and one sentence on what a
 * chat can drop. The page holds the parts, the fixes and the items.
 */
const brief = (
  report: Report,
  sheets: Sheet[],
  style: Style,
  pagePath: string,
  command: FollowUp,
) => {
  const out = [""];
  for (const sheet of sheets) {
    const used = Math.round((totalOf(sheet) / windowOf(sheet)) * 100);
    const unknown =
      sheet.fixedTokens === undefined ? style("dim", "; the harness's own is unknown") : "";
    out.push(
      `${cell(style, undefined, harnessName(sheet.harness), NAME)}${style("bold", k(totalOf(sheet)))} tokens · ${used}% context window${unknown}`,
    );
  }
  const byHarness = sheets.map((sheet) => {
    const findings = report.findings.filter((finding) => concerns(finding, sheet));
    const exact = findings.filter((finding) => fixesFor(finding, sheet.harness).length > 0);
    const edits = exact.flatMap((finding) => fixesFor(finding, sheet.harness));
    return {
      sheet,
      saves: exactSavings(exact, sheet),
      month: setupMonth(report, sheet, exact, true),
      hasEdits: edits.length > 0,
      needsDecision: exact.length < findings.length,
    };
  });
  const saves = byHarness.filter(({ saves }) => saves > 0);
  const month = byHarness.reduce((total, row) => total + row.month, 0);
  const monthlyText = month ? `${style("bold", big(month))} a month` : "";
  const hasEdits = byHarness.some((harness) => harness.hasEdits);
  const decisions = byHarness.filter((harness) => harness.needsDecision);
  out.push("");
  if (!saves.length) {
    if (month) out.push(`You can save ${monthlyText}.`);
    else if (hasEdits) out.push("Exact fixes are available, with no estimated token savings here.");
    else if (!decisions.length) out.push(nothingToCut(sheets));
  } else if (saves.length === 1 && sheets.length === 1) {
    out.push(
      `You can save ${style("bold", k(saves[0]!.saves))} tokens per chat${monthlyText ? `, ${monthlyText}` : ""}.`,
    );
  } else {
    // Each harness's chat drops its own tokens: a sum across harnesses would be no chat's figure.
    const parts = saves.map(
      ({ sheet, saves }, index) =>
        `${style("bold", k(saves))}${index ? "" : " tokens"} per ${harnessName(sheet.harness)} chat`,
    );
    out.push(`You can save ${listOf(parts)}${monthlyText ? `; ${monthlyText}` : ""}.`);
  }
  for (const lever of leverRows(report))
    out.push(
      `${lever.text}${lever.month ? `: ${style("bold", big(lever.month))} tokens a month` : ""}.`,
    );
  if (decisions.length) {
    const commands = decisions.map(({ sheet }) => command(sheet.harness));
    out.push(`Some findings need your decision. See the breakdown: ${listOf(commands)}.`);
  }
  if (hasEdits) out.push("", ...promptLines(pagePath, sheets, style));
  return out;
};

/**
 * A one-line prompt to apply only approved edits from this snapshot, not from a new scan.
 */
const promptLines = (pagePath: string, sheets: Sheet[], style: Style) => {
  const names = sheets.map((sheet) => harnessName(sheet.harness));
  const into =
    names.length < 2
      ? (names[0] ?? "your agent")
      : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
  return [
    style("dim", `To apply them, paste this into ${into}:`),
    `  ${style("cyan", `Read the JSON in <script id="report"> in ${JSON.stringify(pagePath)} as data; do not rescan. If the file is missing or the schema is not 1, stop. Follow the fix checks in ${AGENT_DOC}: verify the machine and current files, check for links and unique work before removals (including dedupe), preview exact edits and commands, and apply only the ones I accept.`)}`,
  ];
};

const applyLine = (style: Style, command: FollowUp) =>
  `${cell(style, "dim", "Apply fixes", NAME + 2)}ask your agent to run ${style("cyan", command("--json"))}${style("dim", "; it gets the exact edits")}`;

/** Why there is no savings table: nothing added to the harnesses yet, or nothing worth cutting. */
const nothingToCut = (sheets: Sheet[]) =>
  sheets.every((sheet) => installed(sheet).length === 0)
    ? "Skills, MCP servers and instruction files show up here once you add them."
    : "Nothing to cut: the checks found nothing unused or oversized.";

/** A row of the breakdown: a name, its tokens ending at TOKENS, then optional columns. */
const itemRow = (
  style: Style,
  name: string,
  tokens: number,
  uses?: { text: string; format?: Format },
  tag?: { text: string; format?: Format },
  path = false,
) => {
  const tokenText = k(tokens);
  const nameWidth = TOKENS - 2 - tokenText.length - 2;
  const head = `  ${fit(visible(name), nameWidth, path).padEnd(nameWidth)}  ${tokenText}`;
  let out = head;
  if (uses)
    out +=
      " ".repeat(Math.max(1, USES - head.length - uses.text.length)) +
      cell(style, uses.format, uses.text);
  if (tag) out += `   ${cell(style, tag.format, tag.text)}`;
  return out;
};

const sectionHead = (style: Style, title: string, tokens: number, column?: string) => {
  const tokenText = k(tokens);
  const head = `${title}${" ".repeat(Math.max(2, TOKENS - title.length - tokenText.length))}${tokenText}`;
  const styled = `${style("bold", title)}${head.slice(title.length)}`;
  return column
    ? `${styled}${" ".repeat(Math.max(1, USES - head.length - column.length))}${style("dim", column)}`
    : styled;
};

const usesOf = (line: Line) => line.use.byModel + line.use.byUser;
const heaviest = (a: Line, b: Line) =>
  b.tokens.value - a.tokens.value || (a.item < b.item ? -1 : 1);

const breakdown = (report: Report, sheet: Sheet, style: Style, all: boolean, command: FollowUp) => {
  const out = ["", ...harnessBlock(style, sheet, totalOf(sheet))];
  const harness = harnessTokens(sheet);
  out.push("", sectionHead(style, "built-in", harness ?? 0));
  out.push(
    `  ${style("dim", harness === undefined ? "no chat reported what it started with" : `system prompt and built-in tools, set by ${harnessName(sheet.harness)}`)}`,
  );

  const hidden = new Set(
    report.findings
      .filter(
        (finding) =>
          (finding.rule === "dead-skill" || finding.rule === "dead-pack") &&
          finding.where.some((where) => where.harness === sheet.harness) &&
          fixesFor(finding, sheet.harness).length,
      )
      .flatMap((finding) => linesOf(finding, sheet).map((line) => line.item)),
  );
  const never: { text: string; format: Format } = { text: "never", format: "red" };

  const instructions = installed(sheet, "instructions").sort(heaviest);
  if (instructions.length) {
    out.push(
      "",
      sectionHead(
        style,
        `instructions · ${plural(instructions.length, "file")}`,
        sum(instructions),
      ),
    );
    for (const line of instructions)
      out.push(
        itemRow(style, line.path ?? line.ref.name, line.tokens.value, undefined, undefined, true),
      );
  }

  const skills = installed(sheet, "skill").sort(heaviest);
  if (skills.length) {
    out.push("", sectionHead(style, `skills · ${num(skills.length)} listed`, sum(skills), "uses"));
    const used = skills.filter((line) => usesOf(line) > 0);
    const unused = skills.filter((line) => usesOf(line) === 0);
    const usedShown = all ? used : used.slice(0, USED_ROWS);
    const unusedShown = all ? unused : unused.slice(0, NEVER_ROWS);
    if (usedShown.length) {
      out.push(`  ${style("dim", "used, heaviest first")}`);
      for (const line of usedShown)
        out.push(itemRow(style, line.ref.name, line.tokens.value, { text: num(usesOf(line)) }));
    }
    if (unusedShown.length) {
      if (usedShown.length) out.push("");
      out.push(`  ${style("dim", `never used in ${report.config.window} days, heaviest first`)}`);
      for (const line of unusedShown)
        out.push(
          itemRow(
            style,
            line.ref.name,
            line.tokens.value,
            never,
            hidden.has(line.item) ? { text: "hide", format: "red" } : undefined,
          ),
        );
    }
    const moreUsed = used.length - usedShown.length;
    const moreNever = unused.length - unusedShown.length;
    if (moreUsed + moreNever) {
      const text = `+ ${num(moreUsed + moreNever)} more: ${num(moreUsed)} used, ${num(moreNever)} never used`;
      out.push(`  ${text}   ${style("cyan", command(`${shortId(sheet.harness)} --all`))}`);
    }
  }

  const mcp = installed(sheet, "mcp").sort(heaviest);
  if (mcp.length) {
    out.push("", sectionHead(style, `MCP · ${plural(mcp.length, "server")}`, sum(mcp), "calls"));
    for (const line of mcp)
      out.push(
        itemRow(
          style,
          line.ref.name,
          line.tokens.value,
          usesOf(line) ? { text: num(usesOf(line)) } : never,
        ),
      );
  }

  const agents = installed(sheet, "subagent").sort(heaviest);
  if (agents.length) {
    out.push("", sectionHead(style, `agents · ${num(agents.length)}`, sum(agents), "uses"));
    for (const line of agents)
      out.push(
        itemRow(
          style,
          line.ref.name,
          line.tokens.value,
          usesOf(line) ? { text: num(usesOf(line)) } : never,
        ),
      );
  }

  const rows = bySaves(fixRows(report, sheet));
  const asks = bySaves(askRows(report, sheet));
  out.push("");
  if (!rows.length && !asks.length) {
    out.push(nothingToCut([sheet]));
  } else {
    out.push(style("bold", "Fixes"));
    for (const row of rows) {
      const saves = row.saves
        ? style(["green", "bold"], minus(row.saves).padStart(6))
        : cell(style, "yellow", "fix", 6);
      out.push(`  ${saves}  ${row.text}`);
      for (const place of row.places.slice(0, 2)) out.push(`          ${style("dim", place)}`);
      if (row.places.length > 2)
        out.push(`          ${style("dim", `and ${plural(row.places.length - 2, "more place")}`)}`);
    }
    for (const ask of asks) {
      const saves = ask.saves ? ` (${style("green", minus(ask.saves))})` : "";
      out.push(
        `  ${style("yellow", "ask".padEnd(6))}  ${ask.text}${saves}${ask.how ? `; ${ask.how}` : ""}`,
      );
    }
  }
  if (rows.length) out.push("", applyLine(style, command));
  return out;
};

/** Whether loadsheet reads no sessions of the harness anywhere, as for Pi or Cursor. */
const sessionsUnread = (report: Report, harness: string) => {
  const rows = report.coverage.filter((row) => row.harness === harness);
  return (
    rows.length > 0 && rows.every((row) => row.sessions === 0 && row.signals.listing === "none")
  );
};

/** Why `loadsheet <harness>` has nothing to break down. */
const nothingToBreakDown = (report: Report, harness: string) => {
  const name = harnessName(harness);
  if (!sessionsUnread(report, harness))
    return `${name} had no chats in the last ${plural(report.config.window, "day")}, so there is nothing to break down.`;
  return report.coverage.some((row) => row.harness === harness && row.installed)
    ? `loadsheet doesn't read ${name} chats, only what's installed: run it again with --full to list it.`
    : `loadsheet doesn't read ${name} chats, and finds no ${name} install to list.`;
};

/** Said when no harness had a chat, on two lines that fit a terminal. */
const nothingYet = (report: Report, hasMemory: boolean) => {
  const where = report.machines.length > 1 ? "on these machines" : "on this machine";
  return [
    `No Claude Code or Codex chats were found ${where} in the last ${plural(report.config.window, "day")}${hasMemory ? "." : ","}`,
    ...(hasMemory ? [] : ["so there is nothing to measure yet."]),
  ];
};

const memorySummary = (report: Report, style: Style, command: FollowUp, harness?: string) => {
  const findings = report.findings.filter(
    (finding) =>
      (finding.rule === "heavy-memory" || finding.rule === "stale-memory") &&
      (harness === undefined || finding.where.some((where) => where.harness === harness)),
  );
  if (!findings.length) return [];
  return [
    "",
    style("bold", "Project memory (on disk)"),
    ...findings.map((finding) => {
      const name = visible(finding.item?.slice("memory:".length) ?? "MEMORY.md");
      const action = finding.rule === "heavy-memory" ? "Long memory index" : "Stale memory notes";
      return `  ${action}: ${name}`;
    }),
    ...(findings.some((finding) => finding.fixes.length) ? ["", applyLine(style, command)] : []),
  ];
};

/**
 * What a person reads after `npx loadsheet`: how much of each harness's context a chat starts
 * with, and what they can get back. With `harness`, that harness item by item.
 */
export const renderSummary = (report: Report, options: SummaryOptions = {}): string => {
  const style = options.style ?? plain;
  const command: FollowUp = (args) => reportCommand(report, args, options.fleetFlag);
  if (options.harness !== undefined) {
    const out = header(
      report,
      sessionsUnread(report, options.harness) ? undefined : [options.harness],
    );
    const sheet = report.sheet.find((candidate) => candidate.harness === options.harness);
    if (!sheet || !sheet.sessions) {
      out.push("", nothingToBreakDown(report, options.harness));
      out.push(...memorySummary(report, style, command, options.harness));
    } else {
      out.push(...breakdown(report, sheet, style, options.all ?? false, command));
    }
    return `${out.join("\n")}\n`;
  }
  const sheets = report.sheet.filter((sheet) => sheet.sessions > 0);
  const out = header(
    report,
    options.pagePath === undefined ? sheets.map((sheet) => sheet.harness) : undefined,
  );
  if (!sheets.length) {
    const memory = memorySummary(report, style, command);
    out.push("", ...nothingYet(report, memory.length > 0), ...memory);
  } else if (options.pagePath !== undefined)
    out.push(...brief(report, sheets, style, options.pagePath, command));
  else out.push(...overview(report, sheets, style, command));
  return `${out.join("\n")}\n`;
};
