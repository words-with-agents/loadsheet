// The sections of an encoded Tally, each with its fields, its encoder and how it adds up; the layout is in cache-tally.ts.
import { TURN_LENGTH_SECONDS } from "@loadsheet/schema";
import type { Thread, UsageActivityCell, UsageSessionCell } from "@loadsheet/schema";
import type { Tally } from "../index.ts";
import { THREAD_TOKEN_COUNTS, type ThreadToolCell } from "../fold.ts";
import { Accumulator, PULL_COUNTERS } from "../sum.ts";
import { SPEND_FIELDS } from "../sum-spend.ts";
import { Decoder, Malformed } from "./cache-table.ts";

/** What one entry of a tuple holds: a string's index (`day`, `text`, `thread`) or a number. */
export type Field = "day" | "text" | "thread" | "count" | "hour" | "gauge" | "since";

const fieldCode = { text: 0, count: 1, day: 2, thread: 3, hour: 4, gauge: 5, since: 6 } as const;

export const checkSection = (section: Section, raw: unknown, decoder: Decoder): void => {
  const { codes } = section;
  const flat = decoder.tuples(raw, codes.length);
  for (let start = 0; start < flat.length; start += codes.length) {
    for (let at = 0; at < codes.length; at++) {
      const value = flat[start + at];
      switch (codes[at]) {
        case fieldCode.text:
          decoder.text(value);
          break;
        case fieldCode.count:
          if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Malformed();
          break;
        case fieldCode.day:
          decoder.day(value);
          break;
        case fieldCode.thread:
          decoder.thread(value);
          break;
        case fieldCode.hour:
          if (decoder.count(value) > 23) throw new Malformed();
          break;
        case fieldCode.gauge:
          decoder.gauge(value);
          break;
        case fieldCode.since:
          if (value !== -1) decoder.count(value);
      }
    }
  }
};

const isRef = (field: Field) => field === "day" || field === "text" || field === "thread";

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
}

/** A limit reading's optional value as a tuple holds it. */
const gauge = (value: number | undefined) => value ?? -1;
const ungauge = (value: number) => (value === -1 ? undefined : value);

type Ref = (text: string) => number;

/** One part of an encoded tally: its tuples' fields, how a Tally fills it and how it adds up. */
export interface Section {
  readonly queryOnly?: "rules" | "all";
  readonly windowOnly?: boolean;
  readonly metadataKind?: "titles" | "agents" | "openers";
  readonly fields: readonly Field[];
  readonly refCount: number;
  readonly codes: readonly number[];
  encode(tally: Tally, ref: Ref): number[];
  add(sum: Accumulator, tuple: Tuple): void;
}

const section = (spec: Omit<Section, "refCount" | "codes">): Section => ({
  ...spec,
  codes: spec.fields.map((field) => fieldCode[field]),
  refCount: spec.fields.filter(isRef).length,
});

const repeat = (field: Field, times: number): Field[] => Array.from({ length: times }, () => field);

/** The fields `refs`, then `counts` counts, then `last`. */
const tupleFields = (
  refs: readonly Field[],
  counts: number,
  last: readonly Field[] = [],
): readonly Field[] => [...refs, ...repeat("count", counts), ...last];

export const sessions: Section = section({
  windowOnly: true,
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
});

const versions: Section = section({
  windowOnly: true,
  fields: ["text", "day", "text"],
  encode: (tally, ref) =>
    tally.versions.flatMap((seen) => [ref(seen.harness), ref(seen.day), ref(seen.version)]),
  add(sum, tuple) {
    const day = tuple.text(1);
    if (sum.keep(day)) sum.version({ harness: tuple.text(0), day, version: tuple.text(2) });
  },
});

const windows: Section = section({
  windowOnly: true,
  fields: ["text", "day", "count"],
  encode: (tally, ref) =>
    (tally.windows ?? []).flatMap((seen) => [ref(seen.harness), ref(seen.day), seen.tokens]),
  add(sum, tuple) {
    const day = tuple.text(1);
    if (sum.keep(day)) sum.window({ harness: tuple.text(0), day, tokens: tuple.at(2) });
  },
});

const PROJECT_FIELDS = ["day", "text", "text", "text"] as const;
const USAGE_FIELDS = [...PROJECT_FIELDS, "thread"] as const;

/** Write each row directly into the section, starting with the four project references. */
const projectRows = <T extends Pick<UsageSessionCell, "day" | "harness" | "via" | "project">>(
  cells: readonly T[] | undefined,
  ref: Ref,
  append: (flat: number[], cell: T) => void,
) => {
  const flat: number[] = [];
  cells?.forEach((cell) => {
    flat.push(ref(cell.day), ref(cell.harness), ref(cell.via), ref(cell.project));
    append(flat, cell);
  });
  return flat;
};

const usageSessions: Section = section({
  fields: tupleFields(USAGE_FIELDS, 6),
  encode: (tally, ref) =>
    projectRows(tally.usage?.sessions, ref, (flat, cell) =>
      flat.push(
        ref(cell.thread),
        cell.sessions,
        cell.compacted,
        cell.compactions,
        cell.manualCompactions,
        cell.spoke ?? 0,
        cell.yelled ?? 0,
      ),
    ),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.text(0))) return;
    const cell = sum.usageSession(
      tuple.text(0),
      tuple.text(1),
      tuple.text(2),
      tuple.text(3),
      tuple.thread(4),
    );
    cell.sessions += tuple.at(5);
    cell.compacted += tuple.at(6);
    cell.compactions += tuple.at(7);
    cell.manualCompactions += tuple.at(8);
    if (tuple.at(9)) cell.spoke = (cell.spoke ?? 0) + tuple.at(9);
    if (tuple.at(10)) cell.yelled = (cell.yelled ?? 0) + tuple.at(10);
  },
});

const usageTokens: Section = section({
  fields: tupleFields([...USAGE_FIELDS, "text"], 11),
  encode: (tally, ref) =>
    projectRows(tally.usage?.tokens, ref, (flat, cell) =>
      flat.push(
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
      ),
    ),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.text(0))) return;
    const cell = sum.usageTokens(
      tuple.text(0),
      tuple.text(1),
      tuple.text(2),
      tuple.text(3),
      tuple.thread(4),
      tuple.text(5),
    );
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
});

const usagePulls: Section = section({
  fields: tupleFields([...PROJECT_FIELDS, "text"], PULL_COUNTERS.length),
  encode: (tally, ref) =>
    projectRows(tally.usage?.pulls, ref, (flat, cell) =>
      flat.push(ref(cell.model), ...PULL_COUNTERS.map((counter) => cell[counter])),
    ),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.text(0))) return;
    const cell = sum.usagePull(
      tuple.text(0),
      tuple.text(1),
      tuple.text(2),
      tuple.text(3),
      tuple.text(4),
    );
    for (const [index, counter] of PULL_COUNTERS.entries()) cell[counter] += tuple.at(5 + index);
  },
});

const USAGE_TURN_LONGER = 16;

const usageTurns: Section = section({
  fields: tupleFields(
    USAGE_FIELDS,
    USAGE_TURN_LONGER - USAGE_FIELDS.length + TURN_LENGTH_SECONDS.length,
  ),
  encode: (tally, ref) =>
    projectRows(tally.usage?.turns, ref, (flat, cell) =>
      flat.push(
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
      ),
    ),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.text(0))) return;
    const cell = sum.usageTurn(
      tuple.text(0),
      tuple.text(1),
      tuple.text(2),
      tuple.text(3),
      tuple.thread(4),
    );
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
});

const usageHours: Section = section({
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
    const cell = sum.usageHour(day, tuple.text(1), tuple.thread(2), tuple.at(3));
    cell.requests += tuple.at(4);
    cell.turns += tuple.at(5);
    if (tuple.at(6)) cell.activeSeconds = (cell.activeSeconds ?? 0) + tuple.at(6);
  },
});

const usageTools: Section = section({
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
    sum.addUsageTool(day, tuple.text(1), tuple.thread(2), tuple.text(3), tuple.at(4), tuple.at(5));
  },
});

const usageLimits: Section = section({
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
});

const usageThreads: Section = section({
  fields: tupleFields([...PROJECT_FIELDS, "text"], 2),
  encode: (tally, ref) =>
    projectRows(tally.usage?.threads, ref, (flat, cell) =>
      flat.push(ref(cell.id), cell.requests, cell.tokens),
    ),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.text(0))) return;
    const cell = sum.usageThread(
      tuple.text(0),
      tuple.text(1),
      tuple.text(2),
      tuple.text(3),
      tuple.text(4),
    );
    cell.requests += tuple.at(5);
    cell.tokens += tuple.at(6);
  },
});

const titles: Section = section({
  metadataKind: "titles",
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
});

const usageSkills: Section = section({
  fields: tupleFields([...USAGE_FIELDS, "text"], 1),
  encode: (tally, ref) =>
    projectRows(tally.usage?.skills, ref, (flat, cell) =>
      flat.push(ref(cell.thread), ref(cell.item), cell.calls),
    ),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.text(0))) return;
    sum.addUsageSkill(
      tuple.text(0),
      tuple.text(1),
      tuple.text(2),
      tuple.text(3),
      tuple.thread(4),
      tuple.text(5),
      tuple.at(6),
    );
  },
});

const listedSkills: Section = section({
  fields: ["day", "text"],
  encode: (tally, ref) =>
    (tally.listedSkills ?? []).flatMap((listed) => [ref(listed.day), ref(listed.item)]),
  add(sum, tuple) {
    sum.listedSkill(tuple.text(0), tuple.text(1));
  },
});

/** The six strings that name an activity or spend run's conversation. */
const RUN_REFS = repeat("text", 6);

/** Adjacent runs usually share all six references. Add that conversation once. */
const addRuns = (sum: Accumulator, tuple: Tuple, width: number) => {
  const { flat, start } = tuple;
  const stride = RUN_REFS.length + width;
  const isSpend = width === SPEND_FIELDS;
  let runs: number[] | undefined;
  for (;;) {
    const keep = isSpend ? sum.keepSpend(tuple.at(6), tuple.at(7)) : sum.keepRun(tuple.at(7));
    if (keep) {
      runs ??= sum.runs(
        isSpend ? "spend" : "activity",
        tuple.text(0),
        tuple.text(1),
        tuple.text(2),
        tuple.text(3) || undefined,
        tuple.text(4),
        tuple.text(5),
      );
      for (let i = RUN_REFS.length; i < stride; i++) runs.push(tuple.at(i));
    }
    const next = tuple.start + stride;
    if (next === flat.length) break;
    let ref = 0;
    while (ref < RUN_REFS.length && flat[start + ref] === flat[next + ref]) ref++;
    if (ref !== RUN_REFS.length) break;
    tuple.start = next;
  }
};

const runRefs = (cell: UsageActivityCell, ref: Ref) =>
  [cell.harness, cell.id, cell.via, cell.agent ?? "", cell.project, cell.model].map(ref);

/** `runs` cut into whole runs of `fields` entries, each after the conversation's refs. */
const runTuples = (refs: readonly number[], runs: readonly number[], fields: number) => {
  const flat: number[] = [];
  for (let index = 0; index + fields - 1 < runs.length; index += fields)
    flat.push(...refs, ...runs.slice(index, index + fields));
  return flat;
};

const activity: Section = section({
  fields: tupleFields(RUN_REFS, 3),
  encode: (tally, ref) =>
    (tally.usage?.activity ?? []).flatMap((cell) => runTuples(runRefs(cell, ref), cell.runs, 3)),
  add(sum, tuple) {
    addRuns(sum, tuple, 3);
  },
});

const agents: Section = section({
  metadataKind: "agents",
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
});

const spend: Section = section({
  queryOnly: "rules",
  fields: tupleFields(RUN_REFS, SPEND_FIELDS - 1, ["since"]),
  encode: (tally, ref) =>
    (tally.spend ?? []).flatMap((cell) => runTuples(runRefs(cell, ref), cell.runs, SPEND_FIELDS)),
  add(sum, tuple) {
    addRuns(sum, tuple, SPEND_FIELDS);
  },
});

const firsts: Section = section({
  queryOnly: "all",
  fields: tupleFields([...PROJECT_FIELDS, "text"], 2),
  encode: (tally, ref) =>
    projectRows(tally.firsts, ref, (flat, first) =>
      flat.push(ref(first.id), first.at, first.tokens),
    ),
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
});

const wakes: Section = section({
  queryOnly: "rules",
  fields: tupleFields([...PROJECT_FIELDS, "text", "text"], 1),
  encode: (tally, ref) =>
    projectRows(tally.wakes, ref, (flat, cell) =>
      flat.push(ref(cell.id), ref(cell.kind), cell.wakes),
    ),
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
});

const openers: Section = section({
  metadataKind: "openers",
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
});

const threadRefs = (cell: Pick<ThreadToolCell, "day" | "harness" | "id" | "agent">, ref: Ref) =>
  [cell.day, cell.harness, cell.id, cell.agent ?? ""].map(ref);

const threadTokens: Section = section({
  queryOnly: "all",
  fields: tupleFields(
    ["day", "text", "text", "text", "text", "text", "text"],
    THREAD_TOKEN_COUNTS.length + 2,
  ),
  encode: (tally, ref) =>
    (tally.threadTokens ?? []).flatMap((cell) => [
      ...threadRefs(cell, ref),
      ref(cell.via),
      ref(cell.project),
      ref(cell.model),
      ...THREAD_TOKEN_COUNTS.map((name) => cell[name]),
      cell.first,
      cell.last,
    ]),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.text(0))) return;
    const counts = THREAD_TOKEN_COUNTS.length;
    sum.addThreadTokens({
      day: tuple.text(0),
      harness: tuple.text(1),
      id: tuple.text(2),
      ...(tuple.text(3) ? { agent: tuple.text(3) } : {}),
      via: tuple.text(4),
      project: tuple.text(5),
      model: tuple.text(6),
      first: tuple.at(7 + counts),
      last: tuple.at(8 + counts),
      requests: tuple.at(7),
      input: tuple.at(8),
      output: tuple.at(9),
      reasoning: tuple.at(10),
      cacheRead: tuple.at(11),
      cacheWrite: tuple.at(12),
      cacheWrite5m: tuple.at(13),
      cacheWrite1h: tuple.at(14),
      unsplit: tuple.at(15),
      activeSeconds: tuple.at(16),
    });
  },
});

const threadTools: Section = section({
  queryOnly: "all",
  fields: tupleFields(["day", "text", "text", "text", "text"], 2),
  encode: (tally, ref) =>
    (tally.threadTools ?? []).flatMap((cell) => [
      ...threadRefs(cell, ref),
      ref(cell.tool),
      cell.calls,
      cell.errors,
    ]),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.text(0))) return;
    sum.addThreadTools(
      tuple.text(0),
      tuple.text(1),
      tuple.text(2),
      tuple.text(3) || undefined,
      tuple.text(4),
      tuple.at(5),
      tuple.at(6),
    );
  },
});

const threadCompactions: Section = section({
  queryOnly: "all",
  fields: tupleFields(["day", "text", "text", "text"], 3),
  encode: (tally, ref) =>
    (tally.threadCompactions ?? []).flatMap((cell) => [
      ...threadRefs(cell, ref),
      cell.compactions,
      cell.manual,
      Number(cell.thread === "subagent"),
    ]),
  add(sum, tuple) {
    if (!sum.keepUsage(tuple.text(0))) return;
    sum.addThreadCompactions(
      {
        day: tuple.text(0),
        harness: tuple.text(1),
        id: tuple.text(2),
        ...(tuple.text(3) ? { agent: tuple.text(3) } : {}),
        thread: tuple.at(6) === 1 ? "subagent" : "main",
      },
      { compactions: tuple.at(4), manual: tuple.at(5) },
    );
  },
});

/** The parts of an encoded tally after `cells`, in order; `sessions` comes before it. */
export const LATER: readonly Section[] = [
  versions,
  windows,
  usageSessions,
  usageTokens,
  usageTurns,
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

/** Sections sorted by their leading references, with at most one row per key. */
export const sortedSections = {
  usageSessions,
  usageTokens,
  usageTurns,
  usageHours,
  usageTools,
  usageThreads,
  titles,
  usageSkills,
  listedSkills,
  agents,
  openers,
};
