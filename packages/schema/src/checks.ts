import { isCalendarDay } from "./helpers.ts";
import type {
  Backfill,
  Cell,
  Exposure,
  Finding,
  Fix,
  Item,
  Line,
  Report,
  SessionCell,
  UsageSessionCell,
  UsageTokenCell,
  UsageTurnCell,
} from "./types.ts";

// Valibot supplies the messages and issue paths. Both parsers run these same predicates.
export const timestampDay = (value: string) => isCalendarDay(value.slice(0, 10));
export const windowOrder = ([first, last]: [string, string]) => first <= last;
export const backfillOrder = (each: Backfill) => each.firstDay <= each.lastDay;
export const compacted = (cell: UsageSessionCell) => cell.compacted <= cell.compactions;
export const sessionsSpoke = (cell: UsageSessionCell) => (cell.spoke ?? 0) <= cell.sessions;
export const sessionsYelled = (cell: UsageSessionCell) => (cell.yelled ?? 0) <= (cell.spoke ?? 0);
export const manualCompactions = (cell: UsageSessionCell) =>
  cell.manualCompactions <= cell.compactions;
export const reasoning = (cell: UsageTokenCell) => cell.reasoning <= cell.output;
export const cacheWrites = (cell: UsageTokenCell) =>
  cell.cacheWrite5m + cell.cacheWrite1h <= cell.cacheWrite;
export const cacheRewrite = (cell: UsageTokenCell) => cell.cacheRewrite <= cell.cacheWrite;
export const descending = (counts: number[]) =>
  counts.every((n, index) => index === 0 || n <= counts[index - 1]!);
export const longer = (cell: UsageTurnCell) => (cell.longer?.[0] ?? 0) <= cell.timed;
export const turnsSpoke = (cell: UsageTurnCell) => (cell.spoke ?? 0) <= cell.turns;
export const turnsYelled = (cell: UsageTurnCell) => (cell.yelled ?? 0) <= (cell.spoke ?? 0);
export const shouted = (cell: UsageTurnCell) =>
  Math.max(cell.shouted ?? 0, cell.swore ?? 0) <= (cell.yelled ?? 0);
export const thanked = (cell: UsageTurnCell) => (cell.thanked ?? 0) <= cell.turns;
export const wholeRuns = (runs: number[]) => runs.length % 3 === 0;
export const exposure = (exposure: Exposure) => exposure.bare <= exposure.sessions;
export const lineId = (line: Line) => line.item === `${line.ref.kind}:${line.ref.name}`;
export const lineDescription = (line: Line) =>
  line.description === undefined || line.ref.kind === "skill" || line.ref.kind === "subagent";
export const fixAction = (fix: Fix) =>
  (fix.action !== "set" && fix.action !== "hide-from-model") ||
  fix.set !== undefined ||
  fix.run !== undefined;
export const findingId = (finding: Finding) => finding.id.startsWith(`${finding.rule}:`);
export const packMachines = (report: Report) =>
  report.mode !== "pack" || report.machines.length === 0;
export const packCoverage = (report: Report) =>
  report.mode !== "pack" || report.coverage.length === 0;
export const packLines = (report: Report) =>
  report.mode !== "pack" ||
  report.sheet.every((sheet) => sheet.lines.every((line) => line.machines.length === 0));
export const packFindings = (report: Report) =>
  report.mode !== "pack" || report.findings.every((finding) => finding.where.length === 0);
export const packFixes = (report: Report) =>
  report.mode !== "pack" ||
  report.findings.every((finding) => finding.fixes.every((fix) => fix.machine === undefined));
export const machineFixes = (report: Report) =>
  report.mode === "pack" ||
  report.findings.every((finding) => finding.fixes.every((fix) => fix.machine !== undefined));
export const itemId = (item: Item) => item.id === `${item.ref.kind}:${item.ref.name}`;
export const itemDescription = (item: Item) =>
  item.description === undefined || item.ref.kind === "skill" || item.ref.kind === "subagent";
export const memory = (item: Item) => item.memory === undefined || item.ref.kind === "memory";
export const bare = (cell: Cell) => cell.bare <= cell.sessions;
export const measured = (cell: SessionCell) => cell.measured <= cell.sessions;
