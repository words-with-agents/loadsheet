// Helpers the text views, the Report and Wrapped share: numbers and names as the terminal writes
// them, columns, and days.
import type { Day, Line, Report } from "@loadsheet/schema";

/** Colours and weights the summary asks for; the caller maps them to its terminal, or ignores them. */
export type Format =
  | "gray"
  | "dim"
  | "bold"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan";

/** Wraps text in formats. The summary measures text before styling, so it may add escape codes. */
export type Style = (format: Format | Format[], text: string) => string;

/** The Style that leaves text as it is. */
export const plain: Style = (_format, text) => text;

/** A count as two digits: `05`. */
export const pad = (n: number) => String(n).padStart(2, "0");

export const num = (n: number) => {
  if (!Number.isSafeInteger(n) || Object.is(n, -0)) return n.toLocaleString("en-US");
  const text = String(n);
  if (Math.abs(n) < 1000) return text;
  let end = text.length;
  let suffix = "";
  while (end > (n < 0 ? 4 : 3)) {
    suffix = "," + text.slice(end - 3, end) + suffix;
    end -= 3;
  }
  return text.slice(0, end) + suffix;
};

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${num(n)} ${n === 1 ? one : many}`;

export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Lines by tokens, the heaviest first, then by item. */
export const byTokens = (a: Line, b: Line) =>
  b.tokens.value - a.tokens.value || compare(a.item, b.item);

/** Days from `first` to `last`, both counted. */
export const daysBetween = (first: Day, last: Day) =>
  Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000) + 1;

/** Fits text in `width` columns, cutting its middle for a path and its end for a name. */
export const fit = (text: string, width: number, path = false) =>
  text.length <= width
    ? text
    : path
      ? `…${text.slice(text.length - width + 1)}`
      : `${text.slice(0, width - 1)}…`;

/** Text padded to `width` visible columns, then styled. */
export const cell = (
  style: Style,
  format: Format | Format[] | undefined,
  text: string,
  width = 0,
) => {
  const padded = text.padEnd(width);
  if (!format) return padded;
  return style(format, text) + padded.slice(text.length);
};

/** `text` right-aligned to end at column `end` of a line already `used` columns wide. */
export const at = (used: number, end: number, text: string) =>
  " ".repeat(Math.max(1, end - used - text.length)) + text;

export const estimateTokens = (chars: number) => Math.round(chars / 4);

export const tokens = (n: number) =>
  n < 100
    ? String(Math.round(n))
    : n < 999_950
      ? `${(n / 1000).toFixed(1)}k`
      : n < 999_950_000
        ? `${(n / 1_000_000).toFixed(1)}M`
        : `${(n / 1_000_000_000).toFixed(2)}B`;

const HARNESS_NAMES: Record<string, string> = {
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
  (Object.hasOwn(HARNESS_NAMES, harness) ? HARNESS_NAMES[harness] : undefined) ?? harness;

const VISIBLE_RE = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

/** Fast ASCII-printable scan matching every code point in `VISIBLE_RE` without invoking the regex engine. */
export const hasDirtyChar = (text: string): boolean => {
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

/** `npx loadsheet` with arguments, as a command to copy. */
export const reportCommand = (report: Report, args: string, fleetFlag?: string) =>
  `npx loadsheet ${args}${report.mode === "fleet" ? ` ${fleetFlag ?? "--fleet"}` : ""}`;

export type FollowUp = (args: string) => string;

/** Whether loadsheet reads no sessions of the harness anywhere, as for Pi or Cursor. */
export const sessionsUnread = (report: Report, harness: string) => {
  const rows = report.coverage.filter((row) => row.harness === harness);
  return (
    rows.length > 0 && rows.every((row) => row.sessions === 0 && row.signals.listing === "none")
  );
};

/** What to run after a report that read no chat. A year back is far enough to stop asking. */
export const readMore = (
  report: Report,
  command: FollowUp,
  options: { harness?: string; customConfig?: boolean },
) => {
  const { window, via } = report.config;
  const harnesses = options.harness ? [options.harness] : report.config.harnesses;
  if (harnesses?.length && harnesses.every((id) => sessionsUnread(report, id)))
    return "This report lists installed items for the selected harnesses and cannot measure their chats.";
  if (window >= 365) return "Come back after your next one.";
  const filters = [
    ...(harnesses ?? []).map((id) => `--harness=${id}`),
    ...via.include.map((id) => `--via=${id}`),
    ...via.exclude.map((id) => `--exclude-via=${id}`),
  ];
  if (options.customConfig || filters.some((flag) => !/^--[a-z-]+=[a-zA-Z0-9._-]+$/u.test(flag)))
    return "Run the same command with `--days 365` for older chats, or come back after your next one.";
  return `Run \`${command(["--days 365", ...filters].join(" "))}\` for older chats, or come back after your next one.`;
};
