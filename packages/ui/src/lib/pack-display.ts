import type { Finding, Line, Report, Sheet } from "@loadsheet/schema/report";
import { harnessName, itemName, type Kind } from "./format";

export interface Pack {
  report: Report;
  title: string;
  by?: string;
}
/** Why a server couldn't read a pack: the `code` of its answer, such as `not-found`, and its message. */
export interface PackError {
  code: string;
  message: string;
}

/** Tokens a pack adds to every session once installed: what the model is shown before it uses anything. */
export const packTokens = (r: Report) => r.sheet[0]!.lines.reduce((n, l) => n + l.tokens.value, 0);

export const uses = (l: Line) => l.use.byModel + l.use.byUser;
const isUsed = (l: Line) => uses(l) > 0;
/** What a line adds to the average session: its tokens times the share of sessions it was in. */
const perSession = (l: Line) => l.tokens.value * l.exposure.share;

export const findingName = (f: Finding) =>
  f.item ? itemName(f.item) : (f.pack ?? (f.where[0] ? harnessName(f.where[0].harness) : f.rule));

/** A plugin skill is named `pack:skill`; inside its pack the prefix is noise. */
export const shortName = (l: Line) =>
  l.pack && l.ref.name.startsWith(`${l.pack.split("/").pop()}:`)
    ? l.ref.name.slice(l.ref.name.indexOf(":") + 1)
    : l.ref.name;

export const saved = (f: Finding) => f.savesTokens?.value ?? 0;

// ─── kinds: each loaded thing is a block in the colour of its kind ───

/** In the order the map, the legend and the filters show them. */
const KINDS: { id: Kind; many: string }[] = [
  { id: "mcp", many: "MCP servers" },
  { id: "instr", many: "Instruction files" },
  { id: "skill", many: "Skills" },
  { id: "agent", many: "Subagents" },
];
// A memory index is never a line; were one to reach the page, it reads as the instructions it is.
export function kindOf(l: Line): Kind {
  switch (l.ref.kind) {
    case "mcp":
      return "mcp";
    case "skill":
      return "skill";
    case "subagent":
      return "agent";
    case "instructions":
    case "memory":
      return "instr";
  }
}

/**
  Loaded in at least one session and used in none. Instruction files are read, not called, so they never count;
  a pack's lines have no sessions, so nothing in a pack does either.
*/
export const isDead = (l: Line) =>
  l.ref.kind !== "instructions" && l.exposure.sessions > 0 && !isUsed(l);

/** A line's size on the map: the tokens it adds to the average session, or its tokens when there is no history. */
export const costOn = (sheet: Sheet) => (l: Line) =>
  sheet.sessions > 0 ? perSession(l) : l.tokens.value;

export interface Totals {
  /** Every kind with at least one line, with its count and tokens. */
  kinds: { id: Kind; many: string; count: number; tokens: number }[];
  dead: { count: number; tokens: number };
  /** Tokens your setup adds; `total` adds the harness's own, when the report measured it. */
  setup: number;
  harness: number;
  total: number;
}
export function totals(sheet: Sheet): Totals {
  const cost = costOn(sheet);
  const kinds: { id: Kind; many: string; count: number; tokens: number }[] = [];
  let setup = 0;
  for (const k of KINDS) {
    let count = 0;
    let tokens = 0;
    for (const l of sheet.lines) {
      if (kindOf(l) !== k.id) continue;
      count++;
      tokens += cost(l);
    }
    if (!count) continue;
    kinds.push({ ...k, count, tokens });
    setup += tokens;
  }
  let deadCount = 0;
  let deadTokens = 0;
  for (const l of sheet.lines) {
    if (!isDead(l)) continue;
    deadCount++;
    deadTokens += cost(l);
  }
  const total = Math.max(setup, sheet.fixedTokens?.value ?? setup);
  return {
    kinds,
    dead: { count: deadCount, tokens: deadTokens },
    setup,
    harness: total - setup,
    total,
  };
}
