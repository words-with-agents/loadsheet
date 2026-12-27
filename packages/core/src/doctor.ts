import type { Fix, Grade, Level, Report, Signal, Skipped } from "@loadsheet/schema";
import { SIGNALS } from "@loadsheet/schema/helpers";
import { rules } from "./rules/index.ts";
import { exactSavings } from "./summary/rows.ts";
import { concerns, fixesFor } from "./summary/savings.ts";

const LEVELS = ["cut", "fix", "info"] as const satisfies readonly Level[];
const ACTIONS = [
  "remove",
  "hide-from-model",
  "shorten",
  "dedupe",
  "set",
] as const satisfies readonly Fix["action"][];
const GRADES = ["exact", "inferred", "none"] as const satisfies readonly Grade[];
const REASONS = [
  "missing-signal",
  "not-enough-data",
] as const satisfies readonly Skipped["reason"][];

const zeros = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

const isKnown = <K extends string>(keys: readonly K[], value: string): value is K =>
  (keys as readonly string[]).includes(value);

/** Counts only: no name, path, command, title, id, description, URL or usage from the Report. */
export interface DoctorSummary {
  findings: {
    total: number;
    byLevel: Record<Level, number>;
    /** Findings of the rules this loadsheet runs; a rule it does not know is counted in `unknownRules`. */
    byRule: Partial<Record<string, number>>;
    unknownRules: number;
  };
  fixes: {
    /** Fixes listed across findings. */
    references: number;
    /** The same edit on the same machine, listed by several findings, counted once. */
    distinct: number;
    byAction: Record<Fix["action"], number>;
    unknownActions: number;
  };
  savings: {
    /** What the harness with the largest saving drops from every chat, each item counted once. */
    tokensPerChat: number;
  };
  coverage: {
    machines: { read: number; unread: number };
    harnesses: number;
    signals: Record<Signal, Record<Grade, number>>;
  };
  skipped: {
    byReason: Record<Skipped["reason"], number>;
    byRule: Partial<Record<string, number>>;
    unknownRules: number;
  };
}

const bump = (counts: Partial<Record<string, number>>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

const field = (text: string | undefined) => (text === undefined ? "-" : `${text.length}:${text}`);

const editKey = ({ run, set }: Fix) => {
  const value = set?.value;
  return `${field(run)}${field(set?.key)}${typeof value === "string" ? field(value) : value}`;
};

// Most paths have one fix. Compare long commands only when another fix targets the same file.
type Edits = Fix | Fix[] | Set<string>;

const addEdit = (edits: Map<string, Edits>, fix: Fix) => {
  const target = `${field(fix.machine)}${field(fix.action)}${fix.path}`;
  const previous = edits.get(target);
  if (!previous) {
    edits.set(target, fix);
    return true;
  }
  if (previous instanceof Set) {
    const size = previous.size;
    return previous.add(editKey(fix)).size !== size;
  }
  const same = (other: Fix) =>
    fix.run === other.run && fix.set?.key === other.set?.key && fix.set?.value === other.set?.value;
  if (!Array.isArray(previous)) {
    if (same(previous)) return false;
    edits.set(target, [previous, fix]);
  } else {
    if (previous.some(same)) return false;
    previous.push(fix);
    // A settings file can have many independent edits. Bound the linear search.
    if (previous.length > 8) edits.set(target, new Set(previous.map(editKey)));
  }
  return true;
};

/**
 * A Report reduced to counts that are safe to share with a person other than its owner: unlike
 * `shareableReport`, which keeps fix paths and commands, it carries only numbers keyed by the
 * rules this loadsheet runs and the fixed vocabularies of levels, actions, signals and grades.
 */
export const doctorSummary = (
  report: Partial<Pick<Report, "machines" | "coverage" | "sheet" | "findings" | "skipped">>,
): DoctorSummary => {
  const { machines = [], coverage = [], sheet = [], findings = [], skipped = [] } = report;

  const byRule: DoctorSummary["findings"]["byRule"] = {};
  const byLevel = zeros(LEVELS);
  let unknownRules = 0;
  for (const finding of findings) {
    if (isKnown(LEVELS, finding.level)) byLevel[finding.level]++;
    if (Object.hasOwn(rules, finding.rule)) bump(byRule, finding.rule);
    else unknownRules++;
  }

  const byAction = zeros(ACTIONS);
  const edits = new Map<string, Edits>();
  let references = 0;
  let distinct = 0;
  let unknownActions = 0;
  for (const finding of findings)
    for (const fix of finding.fixes) {
      references++;
      if (!addEdit(edits, fix)) continue;
      distinct++;
      if (isKnown(ACTIONS, fix.action)) byAction[fix.action]++;
      else unknownActions++;
    }

  const signals = Object.fromEntries(SIGNALS.map((signal) => [signal, zeros(GRADES)])) as Record<
    Signal,
    Record<Grade, number>
  >;
  for (const row of coverage)
    for (const signal of SIGNALS) {
      const grade = row.signals[signal];
      if (isKnown(GRADES, grade)) signals[signal][grade]++;
    }

  const byReason = zeros(REASONS);
  const skippedByRule: DoctorSummary["skipped"]["byRule"] = {};
  let skippedUnknown = 0;
  for (const row of skipped) {
    if (isKnown(REASONS, row.reason)) byReason[row.reason]++;
    if (Object.hasOwn(rules, row.rule)) bump(skippedByRule, row.rule);
    else skippedUnknown++;
  }

  const tokensPerChat = Math.max(
    0,
    ...sheet.map((one) =>
      exactSavings(
        findings.filter(
          (finding) => concerns(finding, one) && fixesFor(finding, one.harness).length > 0,
        ),
        one,
        { everyInstall: true },
      ),
    ),
  );

  return {
    findings: { total: findings.length, byLevel, byRule, unknownRules },
    fixes: { references, distinct, byAction, unknownActions },
    savings: { tokensPerChat },
    coverage: {
      machines: {
        read: machines.filter((machine) => machine.reachable).length,
        unread: machines.filter((machine) => !machine.reachable).length,
      },
      harnesses: new Set(sheet.map((row) => row.harness)).size,
      signals,
    },
    skipped: { byReason, byRule: skippedByRule, unknownRules: skippedUnknown },
  };
};
