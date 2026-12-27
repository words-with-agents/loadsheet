// How the scan cache holds a Tally: every string an index into the cache file's table, and the
// counters flat tuples, because thousands of transcripts repeat the same names.
//
// A Tally encodes as [sessions, cells, versions, windows, usageSessions, usageTokens, usageTurns,
// usageHours, usageTools, usageLimits, usageThreads, titles, usageSkills, listedSkills, activity,
// agents, spend, firsts, wakes, openers, threadTokens, threadTools, threadCompactions, usagePulls]:
//   sessions:      day, harness, via, sessions, fixedTokens, measured, ...
//   cells:         day, harness, via, [item, sessions, bare, chars, byModel, byUser, ...], ...
//   versions:      harness, day, version, ...
//   windows:       harness, day, tokens, ...
//   usageSessions: day, harness, via, project, thread, sessions, compacted, compactions,
//                  manualCompactions, spoke, yelled, ...
//   usageTokens:   day, harness, via, project, thread, model, requests, input, output, reasoning,
//                  cacheRead, cacheWrite, cacheWrite5m, cacheWrite1h, cacheRewrite,
//                  activeSeconds, unsplit, ...
//   usageTurns:    day, harness, via, project, thread, turns, interrupted, timed, durationMs,
//                  toolCalls, withSubagents, spoke, yelled, shouted, swore, thanked, then `longer`'s
//                  entries, all 0 when it is absent, ...
//   usageHours:    day, harness, thread, hour, requests, turns, activeSeconds, ...
//   usageTools:    day, harness, thread, tool, calls, unattributedMcp, ...
//   usageLimits:   day, harness, windowMinutes, reached, usedPercent, at, resetsAt,
//                  peakUsedPercent, ... with -1 for a reading's value that is absent
//   usageThreads:  day, harness, via, project, id, requests, tokens, ...
//   titles:        harness, id, title, ...
//   usageSkills:   day, harness, via, project, thread, item, calls, ...
//   listedSkills:  day, item, ...
//   activity:      harness, id, via, agent ("" for the main conversation), project, model,
//                  first, last, requests, ... one tuple per run
//   agents:        harness, id, agent, type, ... the subagents with a type
//   spend:         harness, id, via, agent ("" for the main conversation), project, model,
//                  first, last, requests, tokens, context, since, ... one tuple per run
//   firsts:        day, harness, via, project, id, at, tokens, ...
//   wakes:         day, harness, via, project, id, kind, wakes, ...
//   openers:       harness, id, agent, parent, ... the subagents another subagent opened
//   threadTokens:  day, harness, id, agent ("" for the main conversation), via, project, model,
//                  requests, input, output, reasoning, cacheRead, cacheWrite, cacheWrite5m,
//                  cacheWrite1h, unsplit, activeSeconds, first, last, ...
//   threadTools:   day, harness, id, agent ("" for the main conversation), tool, calls, errors, ...
//   threadCompactions: day, harness, id, agent ("" if unknown or main), compactions,
//                  manual, subagent (0 or 1), ...
//   usagePulls:    day, harness, via, project, model, then PULL_COUNTERS in order, ...
// Within each tuple the strings come first. `SECTIONS` holds every part but `cells`, in order.
import type { Cell, Usage, UsageTurnCell } from "@loadsheet/schema";
import { TURN_LENGTH_SECONDS } from "@loadsheet/schema/helpers";
import type { Tally } from "../index.ts";
import { Accumulator } from "../sum.ts";
import { Decoder, Malformed, type StringTable } from "./cache-table.ts";
import {
  sortedSections,
  LATER,
  Tuple,
  checkSection,
  sessions,
  type Section,
} from "./cache-tally-sections.ts";

// `cells` nests one item list per day, harness and entrypoint: day, harness, via, [item,
// sessions, bare, chars, byModel, byUser, ...], ...
const GROUP_STRIDE = 4;
const ITEM_STRIDE = 6;

/** Checked tuples stay in the wire layout. Every section except cells is flat. */
export type EncodedTally = readonly [
  sessions: readonly number[],
  cells: readonly (number | readonly number[])[],
  ...later: (readonly number[])[],
];

const encodeCells = (tally: Tally, table: StringTable) => {
  const src = tally.cells;
  if (!src.length) return [];
  const cells: (number | number[])[] = [];
  let items: number[] = [];
  let last: Cell | undefined;
  for (let i = 0; i < src.length; i++) {
    const cell = src[i]!;
    if (last?.day !== cell.day || last.harness !== cell.harness || last.via !== cell.via) {
      items = [];
      cells.push(table.ref(cell.day), table.ref(cell.harness), table.ref(cell.via), items);
    }
    items.push(
      table.ref(cell.item),
      cell.sessions,
      cell.bare,
      cell.chars,
      cell.byModel,
      cell.byUser,
    );
    last = cell;
  }
  return cells;
};

export const encodeTally = (tally: Tally, table: StringTable): unknown[] => {
  const out: unknown[] = [sessions.encodeTable(tally, table), encodeCells(tally, table)];
  for (let i = 0; i < LATER.length; i++) out.push(LATER[i]!.encodeTable(tally, table));
  return out;
};

/** Throws Malformed unless every field of every tuple is valid, before folding any of them. */
export const checkTally = (raw: unknown, decoder: Decoder): EncodedTally => {
  if (!Array.isArray(raw) || raw.length !== 2 + LATER.length) throw new Malformed();
  checkSection(sessions, raw[0], decoder);
  const cells = decoder.tuples(raw[1], GROUP_STRIDE);
  for (let i = 0; i < cells.length; i += GROUP_STRIDE) {
    decoder.day(cells[i]);
    decoder.text(cells[i + 1]);
    decoder.text(cells[i + 2]);
    const items = decoder.tuples(cells[i + 3], ITEM_STRIDE);
    for (let at = 0; at < items.length; at += ITEM_STRIDE) {
      decoder.text(items[at]);
      for (let k = 1; k < ITEM_STRIDE; k++) decoder.count(items[at + k]);
    }
  }
  for (let i = 0; i < LATER.length; i++) checkSection(LATER[i]!, raw[i + 2], decoder);
  return openTally(raw);
};

/** Only for tuples just encoded by this process or its workers. */
export const openTally = (raw: readonly unknown[]): EncodedTally => raw as EncodedTally;

/** Per-entry listing orders for metadata sections when replaying a pre-folded rollup tally. */
export interface MetadataOrders {
  readonly titles: readonly number[];
  readonly agents: readonly number[];
  readonly openers: readonly number[];
}

const parts = [sessions, ...LATER];

/** Adds an encoded tally's counters inside the sum's windows to it, building no Tally. */
export const addTally = (
  sum: Accumulator,
  raw: EncodedTally,
  strings: readonly string[],
  old = false,
  metaOrders?: MetadataOrders,
  merged?: ReadonlySet<Section>,
): void => {
  // All sections share the same string table. Reuse one cursor for the whole tally.
  const tuple = new Tuple(raw[0], strings);
  if (!old) {
    const cells = raw[1];
    for (let i = 0; i < cells.length; i += GROUP_STRIDE) {
      const day = strings[cells[i] as number]!;
      const harness = strings[cells[i + 1] as number]!;
      const via = strings[cells[i + 2] as number]!;
      const items = cells[i + 3] as readonly number[];
      if (!sum.keep(day)) continue;
      for (let at = 0; at < items.length; at += ITEM_STRIDE) {
        const cell = sum.cell(day, harness, via, strings[items[at]!]!);
        cell.sessions += items[at + 1]!;
        cell.bare += items[at + 2]!;
        cell.chars += items[at + 3]!;
        cell.byModel += items[at + 4]!;
        cell.byUser += items[at + 5]!;
      }
    }
  }
  for (let i = 0; i < parts.length; i++) {
    // The nested cells section at index 1 was handled above.
    const flat = (i === 0 ? raw[0] : raw[i + 1]) as readonly number[];
    if (!flat.length) continue;
    const section = parts[i]!;
    if (old && section.windowOnly) continue;
    if (section.queryOnly === "all" && sum.queries !== "all") continue;
    if (section.queryOnly === "rules" && sum.queries === "none") continue;
    if (merged?.has(section)) continue;
    const stride = section.fields.length;
    tuple.flat = flat;
    const orders = metaOrders && section.metadataKind && metaOrders[section.metadataKind];
    if (orders) {
      const savedOrder = sum.order;
      for (tuple.start = 0; tuple.start < flat.length; tuple.start += stride) {
        sum.order = orders[tuple.start / stride] ?? 0;
        section.add(sum, tuple);
      }
      sum.order = savedOrder;
    } else {
      for (tuple.start = 0; tuple.start < flat.length; tuple.start += stride)
        section.add(sum, tuple);
    }
  }
};

interface SortedTier {
  readonly tally: EncodedTally;
  readonly strings: readonly string[];
  readonly orders: MetadataOrders;
  readonly sidecar?: EncodedTally | undefined;
}

const sorted = new Set(Object.values(sortedSections));
const sortedWithSidecars = new Set(
  [...sorted].filter((s) => s !== sortedSections.agents && s !== sortedSections.openers),
);

/** Merge already sorted rollup rows without rebuilding maps and sorting them again.
 * Table indices are local to each file, so comparisons use the referenced strings.
 * Runs, limits and window counters still use the ordinary fold. */
export const mergeRollupTallies = (
  sum: Accumulator,
  old: SortedTier,
  recent: SortedTier,
): Tally => {
  const sections = old.sidecar || recent.sidecar ? sortedWithSidecars : sorted;
  addTally(sum, old.tally, old.strings, true, old.orders, sections);
  addTally(sum, recent.tally, recent.strings, false, recent.orders, sections);
  sum.order = Number.MAX_SAFE_INTEGER;
  if (old.sidecar) addTally(sum, old.sidecar, old.strings, true);
  if (recent.sidecar) addTally(sum, recent.sidecar, recent.strings, true);
  const rest = sum.result();
  const usage: Usage = rest.usage ?? { sessions: [], tokens: [] };
  let hasUsage = !!rest.usage;
  const merge = <T>(section: Section, make: (row: Tuple) => T): T[] => {
    const index = LATER.indexOf(section) + 2;
    const a = new Tuple(old.tally[index] as readonly number[], old.strings);
    const b = new Tuple(recent.tally[index] as readonly number[], recent.strings);
    const { metadataKind: kind, refCount } = section;
    const keys = kind ? refCount - 1 : refCount;
    const hour = section === sortedSections.usageHours;
    const stride = section.fields.length;
    const totals: number[] = [];
    const joined = new Tuple(totals, old.strings);
    const out: T[] = [];
    while (a.start < a.flat.length || b.start < b.flat.length) {
      let cmp = 0;
      if (a.start === a.flat.length) cmp = 1;
      else if (b.start === b.flat.length) cmp = -1;
      else {
        for (let i = 0; i < keys; i++) {
          const left = a.text(i),
            right = b.text(i);
          if (left !== right) {
            cmp = left < right ? -1 : 1;
            break;
          }
        }
        if (!cmp && hour) cmp = a.at(refCount) - b.at(refCount);
      }
      let row = cmp < 0 ? a : b;
      if (!cmp) {
        if (kind) {
          if (old.orders[kind][a.start / stride]! > recent.orders[kind][b.start / stride]!) row = a;
        } else {
          const prefix = refCount + Number(hour);
          for (let i = 0; i < prefix; i++) totals[i] = a.at(i);
          for (let i = prefix; i < stride; i++) totals[i] = a.at(i) + b.at(i);
          row = joined;
        }
      }
      if (kind || sum.keepUsage(row.text(0))) out.push(make(row));
      if (cmp <= 0) a.start += stride;
      if (cmp >= 0) b.start += stride;
    }
    if (out.length && section !== sortedSections.listedSkills) hasUsage = true;
    return out;
  };
  const s = sortedSections;
  usage.sessions = merge(s.usageSessions, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    via: r.text(2),
    project: r.text(3),
    thread: r.thread(4),
    sessions: r.at(5),
    compacted: r.at(6),
    compactions: r.at(7),
    manualCompactions: r.at(8),
    ...(r.at(9) ? { spoke: r.at(9) } : {}),
    ...(r.at(10) ? { yelled: r.at(10) } : {}),
  }));
  usage.tokens = merge(s.usageTokens, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    via: r.text(2),
    project: r.text(3),
    thread: r.thread(4),
    model: r.text(5),
    requests: r.at(6),
    input: r.at(7),
    output: r.at(8),
    reasoning: r.at(9),
    cacheRead: r.at(10),
    cacheWrite: r.at(11),
    cacheWrite5m: r.at(12),
    cacheWrite1h: r.at(13),
    cacheRewrite: r.at(14),
    ...(r.at(15) ? { activeSeconds: r.at(15) } : {}),
    ...(r.at(16) ? { unsplit: r.at(16) } : {}),
  }));
  const turns = merge(s.usageTurns, (r) => {
    const cell: UsageTurnCell = {
      day: r.text(0),
      harness: r.text(1),
      via: r.text(2),
      project: r.text(3),
      thread: r.thread(4),
      turns: r.at(5),
      interrupted: r.at(6),
      timed: r.at(7),
      durationMs: r.at(8),
      toolCalls: r.at(9),
      withSubagents: r.at(10),
    };
    if (r.at(11)) cell.spoke = r.at(11);
    if (r.at(12)) cell.yelled = r.at(12);
    if (r.at(13)) cell.shouted = r.at(13);
    if (r.at(14)) cell.swore = r.at(14);
    if (r.at(15)) cell.thanked = r.at(15);
    for (let i = 0; i < TURN_LENGTH_SECONDS.length; i++)
      if (r.at(16 + i)) {
        cell.longer = TURN_LENGTH_SECONDS.map((_, k) => r.at(16 + k));
        break;
      }
    return cell;
  });
  if (turns.length) usage.turns = turns;
  const hours = merge(s.usageHours, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    thread: r.thread(2),
    hour: r.at(3),
    requests: r.at(4),
    turns: r.at(5),
    ...(r.at(6) ? { activeSeconds: r.at(6) } : {}),
  }));
  if (hours.length) usage.hours = hours;
  const tools = merge(s.usageTools, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    thread: r.thread(2),
    tool: r.text(3),
    calls: r.at(4),
    ...(r.at(5) ? { unattributedMcp: r.at(5) } : {}),
  }));
  if (tools.length) usage.tools = tools;
  const skills = merge(s.usageSkills, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    via: r.text(2),
    project: r.text(3),
    thread: r.thread(4),
    item: r.text(5),
    calls: r.at(6),
  }));
  if (skills.length) usage.skills = skills;
  const threads = merge(s.usageThreads, (r) => ({
    day: r.text(0),
    harness: r.text(1),
    via: r.text(2),
    project: r.text(3),
    id: r.text(4),
    requests: r.at(5),
    tokens: r.at(6),
  }));
  if (threads.length) usage.threads = threads;
  const titles = merge(s.titles, (r) => ({ harness: r.text(0), id: r.text(1), title: r.text(2) }));
  if (titles.length) usage.titles = titles;
  if (sections.has(s.agents)) {
    const agents = merge(s.agents, (r) => ({
      harness: r.text(0),
      id: r.text(1),
      agent: r.text(2),
      type: r.text(3),
    }));
    if (agents.length) usage.agents = agents;
    const nodes = merge(s.openers, (r) => ({
      harness: r.text(0),
      id: r.text(1),
      agent: r.text(2),
      parent: r.text(3),
    }));
    if (nodes.length) usage.agentTree = nodes;
  }
  const listedSkills = merge(s.listedSkills, (r) => ({ day: r.text(0), item: r.text(1) }));
  return {
    ...rest,
    ...(hasUsage ? { usage } : {}),
    ...(listedSkills.length ? { listedSkills } : {}),
  };
};

/** The Tally of an encoded tally. */
export const decodeTally = (raw: EncodedTally, strings: readonly string[]): Tally => {
  const sum = new Accumulator();
  addTally(sum, raw, strings);
  return sum.result();
};

const retablePartRemap = (
  stride: number,
  refCount: number,
  flat: readonly number[],
  from: readonly string[],
  to: StringTable,
  remap: Int32Array,
): number[] => {
  const length = flat.length;
  if (length === 0) return [];
  const out = flat.slice();
  for (let base = 0; base < length; base += stride) {
    for (let i = 0; i < refCount; i += 1) {
      const value = flat[base + i]!;
      let mapped = remap[value]!;
      if (mapped === -1) {
        mapped = to.ref(from[value]!);
        remap[value] = mapped;
      }
      out[base + i] = mapped;
    }
  }
  return out;
};

const retablePartDirect = (
  stride: number,
  refCount: number,
  flat: readonly number[],
  from: readonly string[],
  to: StringTable,
): number[] => {
  const length = flat.length;
  if (length === 0) return [];
  const out = flat.slice();
  for (let base = 0; base < length; base += stride) {
    for (let i = 0; i < refCount; i += 1) out[base + i] = to.ref(from[flat[base + i]!]!);
  }
  return out;
};

/** An encoded tally moved from one table to another, without decoding it. */
export const retableTally = (
  raw: EncodedTally,
  from: readonly string[],
  to: StringTable,
  sharedRemap?: Int32Array,
): unknown[] => {
  // checkTally accepted every string entry as an index into `from`.
  // Allocate a local remap table for small per-file tables; callers remapping many tallies from
  // one large table pass `sharedRemap` so the table is allocated once across the whole pass.
  const remap =
    sharedRemap ?? (from.length <= 4096 ? new Int32Array(from.length).fill(-1) : undefined);
  const cells = raw[1];
  const cellsOut = cells.slice();
  if (remap) {
    for (let i = 0; i < cells.length; i += GROUP_STRIDE) {
      for (let k = 0; k < 3; k++) {
        const value = cells[i + k] as number;
        let mapped = remap[value]!;
        if (mapped === -1) {
          mapped = to.ref(from[value]!);
          remap[value] = mapped;
        }
        cellsOut[i + k] = mapped;
      }
      const mappedItems = (cells[i + 3] as readonly number[]).slice();
      for (let base = 0; base < mappedItems.length; base += ITEM_STRIDE) {
        const value = mappedItems[base]!;
        let mapped = remap[value]!;
        if (mapped === -1) {
          mapped = to.ref(from[value]!);
          remap[value] = mapped;
        }
        mappedItems[base] = mapped;
      }
      cellsOut[i + 3] = mappedItems;
    }
    const result: unknown[] = [
      retablePartRemap(sessions.fields.length, sessions.refCount, raw[0], from, to, remap),
      cellsOut,
    ];
    for (let i = 0; i < LATER.length; i++) {
      const sec = LATER[i]!;
      result.push(
        retablePartRemap(
          sec.fields.length,
          sec.refCount,
          raw[i + 2] as readonly number[],
          from,
          to,
          remap,
        ),
      );
    }
    return result;
  }
  for (let i = 0; i < cells.length; i += GROUP_STRIDE) {
    for (let k = 0; k < 3; k++) cellsOut[i + k] = to.ref(from[cells[i + k] as number]!);
    const mappedItems = (cells[i + 3] as readonly number[]).slice();
    for (let base = 0; base < mappedItems.length; base += ITEM_STRIDE) {
      mappedItems[base] = to.ref(from[mappedItems[base]!]!);
    }
    cellsOut[i + 3] = mappedItems;
  }
  const result: unknown[] = [
    retablePartDirect(sessions.fields.length, sessions.refCount, raw[0], from, to),
    cellsOut,
  ];
  for (let i = 0; i < LATER.length; i++) {
    const sec = LATER[i]!;
    result.push(
      retablePartDirect(sec.fields.length, sec.refCount, raw[i + 2] as readonly number[], from, to),
    );
  }
  return result;
};
