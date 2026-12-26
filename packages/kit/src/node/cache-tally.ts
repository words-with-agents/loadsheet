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
import type { Cell, Day } from "@loadsheet/schema";
import type { Tally } from "../index.ts";
import { Accumulator } from "../sum.ts";
import { Decoder, Malformed, type StringTable } from "./cache-table.ts";
import { LATER, Tuple, checkField, sessions, type Section } from "./cache-tally-sections.ts";

// `cells` nests one item list per day, harness and entrypoint: day, harness, via, [item,
// sessions, bare, chars, byModel, byUser, ...], ...
const GROUP_STRIDE = 4;
const ITEM_STRIDE = 6;

/** One day, harness and entrypoint's items: item, sessions, bare, chars, byModel, byUser, ... */
interface CellGroup {
  readonly day: Day;
  readonly harness: string;
  readonly via: string;
  readonly items: readonly number[];
}

/** One section's tuples, flat. */
interface Part {
  readonly section: Section;
  readonly flat: readonly number[];
}

/** An encoded tally, as `checkTally` accepted it. */
export interface EncodedTally {
  readonly sessions: Part;
  readonly cells: readonly CellGroup[];
  readonly later: readonly Part[];
}

const encodeCells = (tally: Tally, ref: (text: string) => number) => {
  const cells: (number | number[])[] = [];
  let items: number[] = [];
  let last: Cell | undefined;
  for (const cell of tally.cells) {
    if (last?.day !== cell.day || last.harness !== cell.harness || last.via !== cell.via) {
      items = [];
      cells.push(ref(cell.day), ref(cell.harness), ref(cell.via), items);
    }
    items.push(ref(cell.item), cell.sessions, cell.bare, cell.chars, cell.byModel, cell.byUser);
    last = cell;
  }
  return cells;
};

export const encodeTally = (tally: Tally, table: StringTable): unknown[] => {
  const refOf = (text: string) => table.ref(text);
  return [
    sessions.encode(tally, refOf),
    encodeCells(tally, refOf),
    ...LATER.map((section) => section.encode(tally, refOf)),
  ];
};

const checkCells = (raw: unknown, decoder: Decoder): CellGroup[] => {
  const flat = decoder.tuples(raw, GROUP_STRIDE);
  const groups: CellGroup[] = [];
  for (let index = 0; index < flat.length; index += GROUP_STRIDE) {
    const day = decoder.day(flat[index]);
    const harness = decoder.text(flat[index + 1]);
    const via = decoder.text(flat[index + 2]);
    const items = decoder.tuples(flat[index + 3], ITEM_STRIDE);
    for (let at = 0; at < items.length; at += 1) {
      if (at % ITEM_STRIDE === 0) decoder.text(items[at]);
      else decoder.count(items[at]);
    }
    groups.push({
      day,
      harness,
      via,
      // Every entry was just checked: a string's index or a count.
      items: items as number[],
    });
  }
  return groups;
};

const checkPart = (section: Section, raw: unknown, decoder: Decoder): Part => {
  const { fields } = section;
  const flat = decoder.tuples(raw, fields.length);
  for (let start = 0; start < flat.length; start += fields.length)
    for (let at = 0; at < fields.length; at += 1)
      checkField(fields[at]!, flat[start + at], decoder);
  // Every entry was just checked: a string's index or a number.
  return { section, flat: flat as number[] };
};

/** Throws Malformed unless `raw` is an encoded tally. */
export const checkTally = (raw: unknown, decoder: Decoder): EncodedTally => {
  if (!Array.isArray(raw) || raw.length !== 2 + LATER.length) throw new Malformed();
  return {
    sessions: checkPart(sessions, raw[0], decoder),
    cells: checkCells(raw[1], decoder),
    later: LATER.map((section, index) => checkPart(section, raw[index + 2], decoder)),
  };
};

/**
 * An encoded tally this process encoded itself, as a worker sends it, with the table its indices
 * refer to. Nothing is checked: only `checkTally` opens what a cache file holds.
 */
export const openTally = (raw: readonly unknown[], strings: readonly string[]): EncodedTally => {
  const [first, cells, ...rest] = raw as [number[], (number | number[])[], ...number[][]];
  const groups: CellGroup[] = [];
  for (let index = 0; index < cells.length; index += GROUP_STRIDE) {
    groups.push({
      day: strings[cells[index] as number]!,
      harness: strings[cells[index + 1] as number]!,
      via: strings[cells[index + 2] as number]!,
      items: cells[index + 3] as number[],
    });
  }
  return {
    sessions: { section: sessions, flat: first },
    cells: groups,
    later: LATER.map((section, index) => ({ section, flat: rest[index]! })),
  };
};

/** Per-entry listing orders for metadata sections when replaying a pre-folded rollup tally. */
export interface MetadataOrders {
  readonly titles: readonly number[];
  readonly agents: readonly number[];
  readonly openers: readonly number[];
}

const skipSection = (section: Section, sum: Accumulator, old: boolean): boolean => {
  if (old && section.windowOnly) return true;
  if (section.queryOnly === "all" && sum.queries !== "all") return true;
  if (section.queryOnly === "rules" && sum.queries === "none") return true;
  return false;
};

const addPart = (
  sum: Accumulator,
  part: Part,
  strings: readonly string[],
  old: boolean,
  metaOrders: MetadataOrders | undefined,
): void => {
  const { section, flat } = part;
  if (!flat.length || skipSection(section, sum, old)) return;
  const stride = section.fields.length;
  const tuple = new Tuple(flat, strings);
  const orders = metaOrders && section.metadataKind ? metaOrders[section.metadataKind] : undefined;
  if (orders) {
    const savedOrder = sum.order;
    for (let index = 0; tuple.start < flat.length; tuple.start += stride, index += 1) {
      sum.order = orders[index] ?? 0;
      section.add(sum, tuple);
    }
    sum.order = savedOrder;
    return;
  }
  for (; tuple.start < flat.length; tuple.start += stride) section.add(sum, tuple);
};

/** Adds an encoded tally's counters inside the sum's windows to it, building no Tally. */
export const addTally = (
  sum: Accumulator,
  raw: EncodedTally,
  strings: readonly string[],
  old = false,
  metaOrders?: MetadataOrders,
): void => {
  if (!old) {
    for (const { day, harness, via, items } of raw.cells) {
      if (!sum.keep(day)) continue;
      const item = new Tuple(items, strings);
      for (; item.start < items.length; item.start += ITEM_STRIDE) {
        const cell = sum.cell(day, harness, via, item.text(0));
        cell.sessions += item.at(1);
        cell.bare += item.at(2);
        cell.chars += item.at(3);
        cell.byModel += item.at(4);
        cell.byUser += item.at(5);
      }
    }
  }
  addPart(sum, raw.sessions, strings, old, metaOrders);
  const later = raw.later;
  for (let i = 0; i < later.length; i += 1) addPart(sum, later[i]!, strings, old, metaOrders);
};

/** The Tally of an encoded tally. */
export const decodeTally = (raw: EncodedTally, strings: readonly string[]): Tally => {
  const sum = new Accumulator();
  addTally(sum, raw, strings);
  return sum.result();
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
  const moveRef = remap
    ? (value: number): number => {
        let mapped = remap[value]!;
        if (mapped === -1) {
          mapped = to.ref(from[value]!);
          remap[value] = mapped;
        }
        return mapped;
      }
    : (value: number): number => to.ref(from[value]!);
  const retablePart = ({ section: { fields, refCount }, flat }: Part): number[] => {
    const length = flat.length;
    if (length === 0) return [];
    const stride = fields.length;
    const out = flat.slice();
    for (let base = 0; base < length; base += stride) {
      for (let i = 0; i < refCount; i += 1) out[base + i] = moveRef(flat[base + i]!);
    }
    return out;
  };
  const cellsOut: (number | number[])[] = [];
  for (const { day, harness, via, items } of raw.cells) {
    const mappedItems = items.slice();
    for (let base = 0; base < mappedItems.length; base += ITEM_STRIDE) {
      mappedItems[base] = moveRef(items[base]!);
    }
    cellsOut.push(to.ref(day), to.ref(harness), to.ref(via), mappedItems);
  }
  const result: unknown[] = [retablePart(raw.sessions), cellsOut];
  for (let i = 0; i < raw.later.length; i += 1) result.push(retablePart(raw.later[i]!));
  return result;
};
