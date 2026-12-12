import {
  SIGNALS,
  type Fix,
  type Grade,
  type Level,
  type Report,
  type Signal,
  type Skipped,
} from "@loadsheet/schema";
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
  const edits = new Set<string>();
  let references = 0;
  let unknownActions = 0;
  for (const finding of findings)
    for (const fix of finding.fixes) {
      references++;
      const key = JSON.stringify([
        fix.machine,
        fix.action,
        fix.path,
        fix.run,
        fix.set?.key,
        fix.set?.value,
      ]);
      if (edits.has(key)) continue;
      edits.add(key);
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
    fixes: { references, distinct: edits.size, byAction, unknownActions },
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
