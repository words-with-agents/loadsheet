// A query's answer as `loadsheet usage` writes its tables: a bold title, dim column labels
// right-aligned over their numbers, names indented two columns, notes dim below.
import type { ColumnFormat, JoinCoverage, NamedQuery, QueryAnswer, QueryValue } from "./query.ts";
import { at, fit, num, plain, tokens, visible, type Style } from "../common.ts";

/** Where the name column ends, as in `loadsheet usage`. */
const NAME = 30;
/** Each number column's width. */
const NUMBER = 12;

const formatted = (value: QueryValue, format: ColumnFormat | undefined): string => {
  if (value === null) return "–";
  if (typeof value === "string") return visible(value);
  switch (format) {
    case "tokens":
      return tokens(value);
    case "usd":
      return value >= 100 ? `$${num(Math.round(value))}` : `$${value.toFixed(2)}`;
    case "percent":
      return `${value.toFixed(1)}%`;
    case "count":
    case "chars":
      return num(Math.round(value));
    default:
      return Number.isInteger(value)
        ? num(value)
        : value.toLocaleString("en-US", { maximumFractionDigits: 4 });
  }
};

export const coverageLine = (coverage: JoinCoverage) => {
  const percent = coverage.total ? ((coverage.matched / coverage.total) * 100).toFixed(1) : "–";
  return `${coverage.join}: ${num(coverage.matched)} of ${num(coverage.total)} ${coverage.unit} (${percent}%)`;
};

export interface QueryHeader {
  /** `loadsheet 0.1.7`. */
  tool: string;
  /** The days the tables span, `2026-11-09 to 2026-11-30`. */
  range: string;
  layout?: "full";
}

/** The text `loadsheet usage query <id>` prints. */
export const renderQuery = (
  query: NamedQuery,
  answer: QueryAnswer,
  header: QueryHeader,
  style: Style = plain,
): string => {
  const out = [header.tool, "", `${query.title}, ${header.range}, on this machine.`];
  for (const section of answer.sections) {
    if (header.layout === "full") {
      out.push("", style("bold", section.title));
      out.push(style("dim", section.columns.map(({ label }) => visible(label)).join("\t")));
      for (const row of section.rows) {
        out.push(section.columns.map(({ key }) => visible(String(row[key] ?? "–"))).join("\t"));
      }
      if (!section.rows.length) out.push("  (none)");
      continue;
    }
    const [name, ...numbers] = section.columns;
    const names = section.rows.map((row) => formatted(row[name!.key] ?? null, name!.format));
    const width = section.keepNames
      ? names.reduce((width, text) => Math.max(width, text.length + 3), NAME)
      : NAME;
    let head = section.title;
    let styled = style("bold", head);
    numbers.forEach((column, index) => {
      const gap = at(head.length, width + NUMBER * (index + 1), column.label);
      head += gap;
      styled += style("dim", gap);
    });
    out.push("", styled);
    if (!section.rows.length) out.push(`  ${style("dim", "nothing in these days")}`);
    section.rows.forEach((row, rowIndex) => {
      let line = `  ${fit(names[rowIndex]!, width - 3)}`;
      numbers.forEach((column, index) => {
        line += at(
          line.length,
          width + NUMBER * (index + 1),
          formatted(row[column.key] ?? null, column.format),
        );
      });
      out.push(line);
    });
  }
  out.push("");
  if (answer.coverage.length) out.push(style("bold", "Coverage"));
  for (const coverage of answer.coverage) out.push(`  ${coverageLine(coverage)}`);
  for (const note of answer.notes) out.push(`  ${style("dim", note)}`);
  return `${out.join("\n")}\n`;
};

/** The text `loadsheet usage query` prints with no id: every named query, with why and when. */
export const renderQueryList = (queries: readonly NamedQuery[], style: Style = plain): string => {
  const out = [style("bold", "Named queries")];
  for (const query of queries) {
    out.push("", `  ${style("bold", query.id)}  ${query.title}`);
    out.push(`    ${query.why}`, `    ${style("dim", `When: ${query.when}`)}`);
    if (query.related.length)
      out.push(`    ${style("dim", `Related: ${query.related.join(", ")}`)}`);
  }
  return `${out.join("\n")}\n`;
};
