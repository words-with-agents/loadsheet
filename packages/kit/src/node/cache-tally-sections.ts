// The sections of an encoded Tally, each with its fields, its encoder and how it adds up; the layout is in cache-tally.ts.
import { TONE_WORDS, TURN_LENGTH_SECONDS } from "@loadsheet/schema";
import type { Day, Thread } from "@loadsheet/schema";
import type { Tally } from "../index.ts";
import { THREAD_TOKEN_COUNTS } from "../fold.ts";
import { Accumulator, PULL_COUNTERS } from "../sum.ts";
import { SPEND_FIELDS } from "../sum-spend.ts";
import { Decoder, Malformed } from "./cache-table.ts";

/** What one entry of a tuple holds: a string's index (`day`, `text`, `thread`) or a number. */
export type Field =
  | "day"
  | "text"
  | "thread"
  | "count"
  | "hour"
  | keyof typeof TONE_WORDS
  | "gauge"
  | "since";

export const checkField = (field: Field, value: unknown, decoder: Decoder): void => {
  switch (field) {
    case "day":
      decoder.day(value);
      return;
    case "text":
      decoder.text(value);
      return;
    case "thread":
      decoder.thread(value);
      return;
    case "count":
      decoder.count(value);
      return;
    case "hour":
      if (decoder.count(value) > 23) throw new Malformed();
      return;
    case "swears":
    case "polite":
      if (decoder.count(value) >= TONE_WORDS[field].length) throw new Malformed();
      return;
    case "gauge":
      decoder.gauge(value);
      return;
    case "since":
      // A spend run's `since`: a count, or -1 when the run has none.
      if (value !== -1) decoder.count(value);
  }
};

export const isRef = (field: Field) => field === "day" || field === "text" || field === "thread";

/** The entries of one encoded tuple, read where it starts in a section's flat array. */
export class Tuple {
  start = 0;
  readonly flat: readonly number[];
  readonly strings: readonly string[];

  constructor(flat: readonly number[], strings: readonly string[]) {
    this.flat = flat;
    this.strings = strings;
  }

  at(offset: number): number {
    // checkTally accepted the section, so its length is a whole number of tuples.
    return this.flat[this.start + offset]!;
  }

  text(offset: number): string {
    // checkTally accepted every string entry as an index into the table.
    return this.strings[this.at(offset)]!;
  }

  thread(offset: number): Thread {
    // checkTally accepted every thread entry as `main` or `subagent`.
    return this.text(offset) as Thread;
  }

  /** The day of the time, in seconds, at `offset`. */
  dayOf(offset: number): Day {
    return new Date(this.at(offset) * 1000).toISOString().slice(0, 10);
  }
}

/** A limit reading's optional value as a tuple holds it. */
const gauge = (value: number | undefined) => value ?? -1;
const ungauge = (value: number) => (value === -1 ? undefined : value);

/** One part of an encoded tally: its tuples' fields, how a Tally fills it and how it adds up. */
export interface Section {
  readonly fields: readonly Field[];
  encode(tally: Tally, ref: (text: string) => number): number[];
  add(sum: Accumulator, tuple: Tuple): void;
}

const repeat = (field: Field, times: number): Field[] => Array.from({ length: times }, () => field);

/** The fields `refs`, then `counts` counts, then `last`. */
const tupleFields = (
  refs: readonly Field[],
  counts: number,
  last: readonly Field[] = [],
): readonly Field[] => [...refs, ...repeat("count", counts), ...last];

export const sessions: Section = {
  fields: tupleFields(["day", "text", "text"], 3),
  encode: (tally, ref) =>
    tally.sessions.flatMap((cell) => [
      ref(cell.day),
      ref(cell.harness),
      ref(cell.via),
      cell.sessions,
      cell.fixedTokens,
      cell.measured,
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keep(day)) return;
    const cell = sum.session(day, tuple.text(1), tuple.text(2));
    cell.sessions += tuple.at(3);
    cell.fixedTokens += tuple.at(4);
    cell.measured += tuple.at(5);
  },
};

const versions: Section = {
  fields: ["text", "day", "text"],
  encode: (tally, ref) =>
    tally.versions.flatMap((seen) => [ref(seen.harness), ref(seen.day), ref(seen.version)]),
  add(sum, tuple) {
    const day = tuple.text(1);
    if (sum.keep(day)) sum.version({ harness: tuple.text(0), day, version: tuple.text(2) });
  },
};

const windows: Section = {
  fields: ["text", "day", "count"],
  encode: (tally, ref) =>
    (tally.windows ?? []).flatMap((seen) => [ref(seen.harness), ref(seen.day), seen.tokens]),
  add(sum, tuple) {
    const day = tuple.text(1);
    if (sum.keep(day)) sum.window({ harness: tuple.text(0), day, tokens: tuple.at(2) });
  },
};

const usageSessions: Section = {
  fields: tupleFields(["day", "text", "text", "text", "thread"], 6),
  encode: (tally, ref) =>
    (tally.usage?.sessions ?? []).flatMap((cell) => [
      ref(cell.day),
      ref(cell.harness),
      ref(cell.via),
      ref(cell.project),
      ref(cell.thread),
      cell.sessions,
      cell.compacted,
      cell.compactions,
      cell.manualCompactions,
      cell.spoke ?? 0,
      cell.yelled ?? 0,
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageSession({
      day,
      harness: tuple.text(1),
      via: tuple.text(2),
      project: tuple.text(3),
      thread: tuple.thread(4),
    });
    cell.sessions += tuple.at(5);
    cell.compacted += tuple.at(6);
    cell.compactions += tuple.at(7);
    cell.manualCompactions += tuple.at(8);
    if (tuple.at(9)) cell.spoke = (cell.spoke ?? 0) + tuple.at(9);
    if (tuple.at(10)) cell.yelled = (cell.yelled ?? 0) + tuple.at(10);
  },
};

const usageTokens: Section = {
  fields: tupleFields(["day", "text", "text", "text", "thread", "text"], 11),
  encode: (tally, ref) =>
    (tally.usage?.tokens ?? []).flatMap((cell) => [
      ref(cell.day),
      ref(cell.harness),
      ref(cell.via),
      ref(cell.project),
      ref(cell.thread),
      ref(cell.model),
      cell.requests,
      cell.input,
      cell.output,
      cell.reasoning,
      cell.cacheRead,
      cell.cacheWrite,
      cell.cacheWrite5m,
      cell.cacheWrite1h,
      cell.cacheRewrite,
      cell.activeSeconds ?? 0,
      cell.unsplit ?? 0,
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageTokens({
      day,
      harness: tuple.text(1),
      via: tuple.text(2),
      project: tuple.text(3),
      thread: tuple.thread(4),
      model: tuple.text(5),
    });
    cell.requests += tuple.at(6);
    cell.input += tuple.at(7);
    cell.output += tuple.at(8);
    cell.reasoning += tuple.at(9);
    cell.cacheRead += tuple.at(10);
    cell.cacheWrite += tuple.at(11);
    cell.cacheWrite5m += tuple.at(12);
    cell.cacheWrite1h += tuple.at(13);
    cell.cacheRewrite += tuple.at(14);
    if (tuple.at(15)) cell.activeSeconds = (cell.activeSeconds ?? 0) + tuple.at(15);
    if (tuple.at(16)) cell.unsplit = (cell.unsplit ?? 0) + tuple.at(16);
  },
};

const usagePulls: Section = {
  fields: tupleFields(["day", "text", "text", "text", "text"], PULL_COUNTERS.length),
  encode: (tally, ref) =>
    (tally.usage?.pulls ?? []).flatMap((cell) => [
      ...[cell.day, cell.harness, cell.via, cell.project, cell.model].map(ref),
      ...PULL_COUNTERS.map((counter) => cell[counter]),
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usagePull({
      day,
      harness: tuple.text(1),
      via: tuple.text(2),
      project: tuple.text(3),
      model: tuple.text(4),
    });
    for (const [index, counter] of PULL_COUNTERS.entries()) cell[counter] += tuple.at(5 + index);
  },
};

const USAGE_TURN_LONGER = 16;

const usageTurns: Section = {
  fields: tupleFields(
    ["day", "text", "text", "text", "thread"],
    USAGE_TURN_LONGER - 5 + TURN_LENGTH_SECONDS.length,
  ),
  encode: (tally, ref) =>
    (tally.usage?.turns ?? []).flatMap((cell) => [
      ref(cell.day),
      ref(cell.harness),
      ref(cell.via),
      ref(cell.project),
      ref(cell.thread),
      cell.turns,
      cell.interrupted,
      cell.timed,
      cell.durationMs,
      cell.toolCalls,
      cell.withSubagents,
      cell.spoke ?? 0,
      cell.yelled ?? 0,
      cell.shouted ?? 0,
      cell.swore ?? 0,
      cell.thanked ?? 0,
      ...(cell.longer ?? TURN_LENGTH_SECONDS.map(() => 0)),
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageTurn({
      day,
      harness: tuple.text(1),
      via: tuple.text(2),
      project: tuple.text(3),
      thread: tuple.thread(4),
    });
    cell.turns += tuple.at(5);
    cell.interrupted += tuple.at(6);
    cell.timed += tuple.at(7);
    cell.durationMs += tuple.at(8);
    cell.toolCalls += tuple.at(9);
    cell.withSubagents += tuple.at(10);
    if (tuple.at(11)) cell.spoke = (cell.spoke ?? 0) + tuple.at(11);
    if (tuple.at(12)) cell.yelled = (cell.yelled ?? 0) + tuple.at(12);
    if (tuple.at(13)) cell.shouted = (cell.shouted ?? 0) + tuple.at(13);
    if (tuple.at(14)) cell.swore = (cell.swore ?? 0) + tuple.at(14);
    if (tuple.at(15)) cell.thanked = (cell.thanked ?? 0) + tuple.at(15);
    // The lengths a read of part of a turn passes need not start at the first.
    for (let entry = 0; entry < TURN_LENGTH_SECONDS.length; entry += 1) {
      const count = tuple.at(USAGE_TURN_LONGER + entry);
      if (count) {
        const longer = (cell.longer ??= TURN_LENGTH_SECONDS.map(() => 0));
        longer[entry] = longer[entry]! + count;
      }
    }
  },
};

// One tuple per turn cell and entry of a word list it counted, so a cell with no such word costs nothing.
const usageWords = (key: keyof typeof TONE_WORDS): Section => ({
  fields: tupleFields(["day", "text", "text", "text", "thread"], 0, [key, "count"]),
  encode: (tally, ref) =>
    (tally.usage?.turns ?? []).flatMap((cell) =>
      (cell[key] ?? []).flatMap((prompts, entry) =>
        prompts
          ? [
              ref(cell.day),
              ref(cell.harness),
              ref(cell.via),
              ref(cell.project),
              ref(cell.thread),
              entry,
              prompts,
            ]
          : [],
      ),
    ),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageTurn({
      day,
      harness: tuple.text(1),
      via: tuple.text(2),
      project: tuple.text(3),
      thread: tuple.thread(4),
    });
    const counts = (cell[key] ??= TONE_WORDS[key].map(() => 0));
    counts[tuple.at(5)]! += tuple.at(6);
  },
});

const usageHours: Section = {
  fields: tupleFields(["day", "text", "thread", "hour"], 3),
  encode: (tally, ref) =>
    (tally.usage?.hours ?? []).flatMap((cell) => [
      ref(cell.day),
      ref(cell.harness),
      ref(cell.thread),
      cell.hour,
      cell.requests,
      cell.turns,
      cell.activeSeconds ?? 0,
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageHour({
      day,
      harness: tuple.text(1),
      thread: tuple.thread(2),
      hour: tuple.at(3),
    });
    cell.requests += tuple.at(4);
    cell.turns += tuple.at(5);
    if (tuple.at(6)) cell.activeSeconds = (cell.activeSeconds ?? 0) + tuple.at(6);
  },
};

const usageTools: Section = {
  fields: tupleFields(["day", "text", "thread", "text"], 2),
  encode: (tally, ref) =>
    (tally.usage?.tools ?? []).flatMap((cell) => [
      ref(cell.day),
      ref(cell.harness),
      ref(cell.thread),
      ref(cell.tool),
      cell.calls,
      cell.unattributedMcp ?? 0,
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    sum.addUsageTool(
      { day, harness: tuple.text(1), thread: tuple.thread(2), tool: tuple.text(3) },
      tuple.at(4),
      tuple.at(5),
    );
  },
};

const usageLimits: Section = {
  fields: tupleFields(["day", "text"], 2, repeat("gauge", 4)),
  encode: (tally, ref) =>
    (tally.usage?.limits ?? []).flatMap((cell) => [
      ref(cell.day),
      ref(cell.harness),
      cell.windowMinutes,
      cell.reached,
      gauge(cell.usedPercent),
      gauge(cell.at),
      gauge(cell.resetsAt),
      gauge(cell.peakUsedPercent),
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const usedPercent = ungauge(tuple.at(4));
    const readAt = ungauge(tuple.at(5));
    const resetsAt = ungauge(tuple.at(6));
    const peakUsedPercent = ungauge(tuple.at(7));
    sum.usageLimit({
      day,
      harness: tuple.text(1),
      windowMinutes: tuple.at(2),
      reached: tuple.at(3),
      ...(usedPercent === undefined ? {} : { usedPercent }),
      ...(readAt === undefined ? {} : { at: readAt }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(peakUsedPercent === undefined ? {} : { peakUsedPercent }),
    });
  },
};

const usageThreads: Section = {
  fields: tupleFields(["day", "text", "text", "text", "text"], 2),
  encode: (tally, ref) =>
    (tally.usage?.threads ?? []).flatMap((cell) => [
      ref(cell.day),
      ref(cell.harness),
      ref(cell.via),
      ref(cell.project),
      ref(cell.id),
      cell.requests,
      cell.tokens,
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageThread({
      day,
      harness: tuple.text(1),
      via: tuple.text(2),
      project: tuple.text(3),
      id: tuple.text(4),
    });
    cell.requests += tuple.at(5);
    cell.tokens += tuple.at(6);
  },
};

const titles: Section = {
  fields: ["text", "text", "text"],
  encode: (tally, ref) =>
    (tally.usage?.titles ?? []).flatMap((title) => [
      ref(title.harness),
      ref(title.id),
      ref(title.title),
    ]),
  add(sum, tuple) {
    sum.title({ harness: tuple.text(0), id: tuple.text(1), title: tuple.text(2) });
  },
};

const usageSkills: Section = {
  fields: tupleFields(["day", "text", "text", "text", "thread", "text"], 1),
  encode: (tally, ref) =>
    (tally.usage?.skills ?? []).flatMap((cell) => [
      ref(cell.day),
      ref(cell.harness),
      ref(cell.via),
      ref(cell.project),
      ref(cell.thread),
      ref(cell.item),
      cell.calls,
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    sum.addUsageSkill(
      {
        day,
        harness: tuple.text(1),
        via: tuple.text(2),
        project: tuple.text(3),
        thread: tuple.thread(4),
        item: tuple.text(5),
      },
      tuple.at(6),
    );
  },
};

const listedSkills: Section = {
  fields: ["day", "text"],
  encode: (tally, ref) =>
    (tally.listedSkills ?? []).flatMap((listed) => [ref(listed.day), ref(listed.item)]),
  add(sum, tuple) {
    sum.listedSkill(tuple.text(0), tuple.text(1));
  },
};

/** The six strings that name an activity or spend run's conversation. */
const RUN_REFS = repeat("text", 6);

/** A run's conversation as its tuple names it: an empty agent is the main conversation. */
const runKey = (tuple: Tuple) => {
  const agent = tuple.text(3);
  return {
    harness: tuple.text(0),
    id: tuple.text(1),
    via: tuple.text(2),
    ...(agent ? { agent } : {}),
    project: tuple.text(4),
    model: tuple.text(5),
  };
};

const runRefs = (
  cell: {
    harness: string;
    id: string;
    via: string;
    agent?: string;
    project: string;
    model: string;
  },
  ref: (text: string) => number,
) => [cell.harness, cell.id, cell.via, cell.agent ?? "", cell.project, cell.model].map(ref);

/** `runs` cut into whole runs of `fields` entries, each after the conversation's refs. */
const runTuples = (refs: readonly number[], runs: readonly number[], fields: number) => {
  const flat: number[] = [];
  for (let index = 0; index + fields - 1 < runs.length; index += fields)
    flat.push(...refs, ...runs.slice(index, index + fields));
  return flat;
};

const activity: Section = {
  fields: tupleFields(RUN_REFS, 3),
  encode: (tally, ref) =>
    (tally.usage?.activity ?? []).flatMap((cell) => runTuples(runRefs(cell, ref), cell.runs, 3)),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.dayOf(7))) return;
    sum.activity(runKey(tuple), [tuple.at(6), tuple.at(7), tuple.at(8)]);
  },
};

const agents: Section = {
  fields: repeat("text", 4),
  encode: (tally, ref) =>
    (tally.usage?.agents ?? []).flatMap(({ harness, id, agent, type }) =>
      [harness, id, agent, type].map(ref),
    ),
  add(sum, tuple) {
    sum.agent({
      harness: tuple.text(0),
      id: tuple.text(1),
      agent: tuple.text(2),
      type: tuple.text(3),
    });
  },
};

const spend: Section = {
  fields: tupleFields(RUN_REFS, SPEND_FIELDS - 1, ["since"]),
  encode: (tally, ref) =>
    (tally.spend ?? []).flatMap((cell) => runTuples(runRefs(cell, ref), cell.runs, SPEND_FIELDS)),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.dayOf(RUN_REFS.length + 1))) return;
    const runs = tuple.flat.slice(tuple.start + RUN_REFS.length, tuple.start + spend.fields.length);
    sum.spend(runKey(tuple), runs);
  },
};

const firsts: Section = {
  fields: tupleFields(["day", "text", "text", "text", "text"], 2),
  encode: (tally, ref) =>
    (tally.firsts ?? []).flatMap((first) => [
      ...[first.day, first.harness, first.via, first.project, first.id].map(ref),
      first.at,
      first.tokens,
    ]),
  add(sum, tuple) {
    sum.first({
      day: tuple.text(0),
      harness: tuple.text(1),
      via: tuple.text(2),
      project: tuple.text(3),
      id: tuple.text(4),
      at: tuple.at(5),
      tokens: tuple.at(6),
    });
  },
};

const wakes: Section = {
  fields: tupleFields(["day", "text", "text", "text", "text", "text"], 1),
  encode: (tally, ref) =>
    (tally.wakes ?? []).flatMap((cell) => [
      ...[cell.day, cell.harness, cell.via, cell.project, cell.id, cell.kind].map(ref),
      cell.wakes,
    ]),
  add(sum, tuple) {
    sum.addWakes(
      {
        day: tuple.text(0),
        harness: tuple.text(1),
        via: tuple.text(2),
        project: tuple.text(3),
        id: tuple.text(4),
        kind: tuple.text(5),
      },
      tuple.at(6),
    );
  },
};

const openers: Section = {
  fields: repeat("text", 4),
  encode: (tally, ref) =>
    (tally.usage?.agentTree ?? []).flatMap(({ harness, id, agent, parent }) =>
      parent === undefined ? [] : [harness, id, agent, parent].map(ref),
    ),
  add(sum, tuple) {
    sum.agent({
      harness: tuple.text(0),
      id: tuple.text(1),
      agent: tuple.text(2),
      parent: tuple.text(3),
    });
  },
};

const threadTokens: Section = {
  fields: tupleFields(["day", "text", "text", "text", "text", "text", "text"], 12),
  encode: (tally, ref) =>
    (tally.threadTokens ?? []).flatMap((cell) => [
      ...[
        cell.day,
        cell.harness,
        cell.id,
        cell.agent ?? "",
        cell.via,
        cell.project,
        cell.model,
      ].map(ref),
      ...THREAD_TOKEN_COUNTS.map((name) => cell[name]),
      cell.first,
      cell.last,
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const agent = tuple.text(3);
    const counts = THREAD_TOKEN_COUNTS.length;
    sum.addThreadTokens({
      day,
      harness: tuple.text(1),
      id: tuple.text(2),
      ...(agent ? { agent } : {}),
      via: tuple.text(4),
      project: tuple.text(5),
      model: tuple.text(6),
      first: tuple.at(7 + counts),
      last: tuple.at(8 + counts),
      ...(Object.fromEntries(THREAD_TOKEN_COUNTS.map((name, at) => [name, tuple.at(7 + at)])) as {
        [K in (typeof THREAD_TOKEN_COUNTS)[number]]: number;
      }),
    });
  },
};

const threadTools: Section = {
  fields: tupleFields(["day", "text", "text", "text", "text"], 2),
  encode: (tally, ref) =>
    (tally.threadTools ?? []).flatMap((cell) => [
      ...[cell.day, cell.harness, cell.id, cell.agent ?? "", cell.tool].map(ref),
      cell.calls,
      cell.errors,
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const agent = tuple.text(3);
    sum.addThreadTools(
      {
        day,
        harness: tuple.text(1),
        id: tuple.text(2),
        ...(agent ? { agent } : {}),
        tool: tuple.text(4),
      },
      tuple.at(5),
      tuple.at(6),
    );
  },
};

const threadCompactions: Section = {
  fields: tupleFields(["day", "text", "text", "text"], 3),
  encode: (tally, ref) =>
    (tally.threadCompactions ?? []).flatMap((cell) => [
      ...[cell.day, cell.harness, cell.id, cell.agent ?? ""].map(ref),
      cell.compactions,
      cell.manual,
      Number(cell.thread === "subagent"),
    ]),
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const agent = tuple.text(3);
    sum.addThreadCompactions(
      {
        day,
        harness: tuple.text(1),
        id: tuple.text(2),
        thread: tuple.at(6) === 1 ? "subagent" : "main",
        ...(agent ? { agent } : {}),
      },
      { compactions: tuple.at(4), manual: tuple.at(5) },
    );
  },
};

/** The parts of an encoded tally after `cells`, in order; `sessions` comes before it. */
export const LATER: readonly Section[] = [
  versions,
  windows,
  usageSessions,
  usageTokens,
  usageTurns,
  usageWords("swears"),
  usageWords("polite"),
  usageHours,
  usageTools,
  usageLimits,
  usageThreads,
  titles,
  usageSkills,
  listedSkills,
  activity,
  agents,
  spend,
  firsts,
  wakes,
  openers,
  threadTokens,
  threadTools,
  threadCompactions,
  usagePulls,
];
