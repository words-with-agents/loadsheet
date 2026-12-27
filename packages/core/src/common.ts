// Helpers the text views, the Report and Wrapped share: numbers and names as the terminal writes
// them, columns, and days.
import type { Day, Line } from "@loadsheet/schema";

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
