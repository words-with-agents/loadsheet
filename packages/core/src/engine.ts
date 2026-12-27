import type {
  Finding,
  Grade,
  Id,
  ResolvedConfig,
  RuleId,
  Signal,
  Skipped,
  Where,
} from "@loadsheet/schema";
import { RULES } from "@loadsheet/schema/helpers";
import { rules } from "./rules/index.ts";
import {
  NOTHING_UNFILTERED,
  type RuleContext,
  type RuleSheet,
  type Unfiltered,
} from "./rules/rule.ts";

/** Every signal graded none: what a pack, read without transcripts, can tell. */
export const NO_SIGNALS: Record<Signal, Grade> = {
  listing: "none",
  modelUse: "none",
  userUse: "none",
  instructions: "none",
  mcp: "none",
  tokens: "none",
  usage: "none",
  cacheTtl: "none",
  turns: "none",
  hours: "none",
  tools: "none",
  limits: "none",
};

/** Input for one run of the rules over a Report's sheets. */
export interface RuleInput {
  mode: RuleContext["mode"];
  /** Every sheet, ignored items included; the engine leaves those out of what rules see. */
  sheets: RuleSheet[];
  config: ResolvedConfig;
  /** The Scans before any filter; none in pack mode. */
  unfiltered?: Unfiltered;
}

/**
 * Runs every enabled rule once over the sheets that can answer it. A sheet whose harness grades a
 * needed signal none is skipped as missing-signal, one with too little history as not-enough-data;
 * a disabled rule is left out. A fix-level finding whose every machine and harness a cut finding
 * for the same item holds for is dropped, but for a project's memory, and an item finding whose
 * every place a cut finding for its pack holds for.
 */
export const runRules = ({ mode, sheets, config, unfiltered = NOTHING_UNFILTERED }: RuleInput) => {
  const findings: Finding[] = [];
  const skipped: Skipped[] = [];
  const ignored = new Set(config.ignore);
  const visible = sheets.map((sheet) => ({
    ...sheet,
    lines: sheet.lines.filter((line) => !ignored.has(line.item)),
  }));
  // Generic in the id, so the rule and its options are the same rule's.
  const judge = <R extends RuleId>(id: R) => {
    const rule = rules[id];
    const options = config.rules[id];
    const ready: RuleSheet[] = [];
    for (const sheet of visible) {
      const missing = [
        ...rule.needs.filter((signal) => sheet.signals[signal] === "none"),
        ...(rule.blind?.(sheet, unfiltered) ?? []),
      ];
      if (missing.length) {
        skipped.push({ rule: id, harness: sheet.harness, reason: "missing-signal", missing });
      } else if (rule.enough && !rule.enough(sheet, options, config)) {
        skipped.push({ rule: id, harness: sheet.harness, reason: "not-enough-data" });
      } else ready.push(sheet);
    }
    return ready.length ? rule.run({ mode, sheets: ready, options, config, unfiltered }) : [];
  };
  for (const id of RULES) if (config.rules[id].enabled) findings.push(...judge(id));
  const place = (item: Id, { machine, harness }: Where) =>
    `${item.length}:${item}${machine.length}:${machine}${harness}`;
  // A cut on a project's memory archives some of its memories and leaves the index that loads, so
  // it covers nothing a heavy-memory finding asks.
  const cut = new Set<string>();
  const packCuts = new Map<string, { harness: string; machine: string; packs: Set<string> }>();
  for (const finding of findings) {
    if (finding.level !== "cut") continue;
    if (finding.item !== undefined) {
      if (!finding.item.startsWith("memory:")) {
        for (const where of finding.where) cut.add(place(finding.item, where));
      }
    } else if (finding.pack !== undefined) {
      for (const where of finding.where) {
        const key = `${where.harness.length}:${where.harness}${where.machine}`;
        let entry = packCuts.get(key);
        if (!entry) {
          entry = { harness: where.harness, machine: where.machine, packs: new Set() };
          packCuts.set(key, entry);
        }
        entry.packs.add(finding.pack);
      }
    }
  }
  // A cut for a pack holds for each of its skills where it holds and that machine's install of
  // the skill is the pack's.
  const packed = new Set<string>();
  if (packCuts.size > 0) {
    const sheetByHarness = new Map(visible.map((sheet) => [sheet.harness, sheet]));
    const lineIdsByHarness = new Map<string, Set<Id>>();
    for (const { harness, machine, packs } of packCuts.values()) {
      const sheet = sheetByHarness.get(harness);
      if (!sheet) continue;
      let lineIds = lineIdsByHarness.get(harness);
      if (!lineIds) {
        lineIds = new Set(sheet.lines.map((line) => line.item));
        lineIdsByHarness.set(harness, lineIds);
      }
      const where: Where = { machine, harness };
      const items = sheet.itemsOn(machine);
      if (items.length > 0) {
        const packByItem = new Map<Id, string | null>();
        for (const item of items) {
          const pack = item.pack ?? null;
          const prev = packByItem.get(item.id);
          if (prev === undefined) packByItem.set(item.id, pack);
          else if (prev !== pack) packByItem.set(item.id, null);
        }
        for (const [id, pack] of packByItem) {
          if (pack !== null && packs.has(pack) && lineIds.has(id)) packed.add(place(id, where));
        }
      } else {
        for (const line of sheet.lines) {
          const installs = sheet.installs(line.item).filter((one) => one.machine === machine);
          if (
            installs.length &&
            installs[0]!.item.pack !== undefined &&
            packs.has(installs[0]!.item.pack) &&
            installs.every(({ item }) => item.pack === installs[0]!.item.pack)
          ) {
            packed.add(place(line.item, where));
          }
        }
      }
    }
  }
  // A finding goes only when a cut covers every place it holds for: a fix-level one by its item's
  // or its pack's cut, a cut by its pack's.
  const covered = (finding: Finding, by: (key: string) => boolean) =>
    finding.item !== undefined &&
    finding.where.length > 0 &&
    finding.where.every((where) => by(place(finding.item!, where)));
  const dropped = (finding: Finding) =>
    finding.level === "fix"
      ? covered(finding, (key) => cut.has(key) || packed.has(key))
      : finding.level === "cut" && covered(finding, (key) => packed.has(key));
  return { findings: findings.filter((finding) => !dropped(finding)), skipped };
};
