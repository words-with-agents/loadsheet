// The sections of an encoded Tally, each with its fields, its encoder and how it adds up; the layout is in cache-tally.ts.
import { TURN_LENGTH_SECONDS } from "@loadsheet/schema/helpers";
import type { Thread } from "@loadsheet/schema";
import type { Tally } from "../index.ts";
import { THREAD_TOKEN_COUNTS } from "../fold.ts";
import { Accumulator, PULL_COUNTERS, type QueryMode } from "../sum.ts";
import { SPEND_FIELDS } from "../sum-spend.ts";
import { Decoder, Malformed, type StringTable } from "./cache-table.ts";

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
  flat: readonly number[];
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

export const modeBit = { none: 1, rules: 2, audit: 4, thread: 8, all: 16 } satisfies Record<
  QueryMode,
  number
>;
const { none, rules, audit, thread, all } = modeBit;
const report = none | rules | all;

/** One part of an encoded tally: its tuples' fields, how a Tally fills it and how it adds up. */
export interface Section {
  readonly modes: number;
  readonly windowOnly?: boolean;
  readonly metadataKind?: "titles" | "agents" | "openers";
  readonly fields: readonly Field[];
  readonly refCount: number;
  readonly codes: readonly number[];
  encode(tally: Tally, ref: Ref): number[];
  encodeTable(tally: Tally, table: StringTable): number[];
  add(sum: Accumulator, tuple: Tuple): void;
}

const section = (spec: Omit<Section, "refCount" | "codes" | "encode">): Section => ({
  ...spec,
  encode: (tally, ref) => spec.encodeTable(tally, { ref } as StringTable),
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
  modes: report | audit,
  windowOnly: true,
  fields: tupleFields(["day", "text", "text"], 3),
  encodeTable(tally, table) {
    const src = tally.sessions;
    if (!src.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.via),
        cell.sessions,
        cell.fixedTokens,
        cell.measured,
      );
    }
    return flat;
  },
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
  modes: report,
  windowOnly: true,
  fields: ["text", "day", "text"],
  encodeTable(tally, table) {
    const src = tally.versions;
    if (!src.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const seen = src[i]!;
      flat.push(table.ref(seen.harness), table.ref(seen.day), table.ref(seen.version));
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(1);
    if (sum.keep(day)) sum.versionDirect(tuple.text(0), day, tuple.text(2));
  },
});

const windows: Section = section({
  modes: report,
  windowOnly: true,
  fields: ["text", "day", "count"],
  encodeTable(tally, table) {
    const src = tally.windows;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const seen = src[i]!;
      flat.push(table.ref(seen.harness), table.ref(seen.day), seen.tokens);
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(1);
    if (sum.keep(day)) sum.windowDirect(tuple.text(0), day, tuple.at(2));
  },
});

const PROJECT_FIELDS = ["day", "text", "text", "text"] as const;
const USAGE_FIELDS = [...PROJECT_FIELDS, "thread"] as const;

const usageSessions: Section = section({
  modes: report,
  fields: tupleFields(USAGE_FIELDS, 6),
  encodeTable(tally, table) {
    const src = tally.usage?.sessions;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.via),
        table.ref(cell.project),
        table.ref(cell.thread),
        cell.sessions,
        cell.compacted,
        cell.compactions,
        cell.manualCompactions,
        cell.spoke ?? 0,
        cell.yelled ?? 0,
      );
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageSession(
      day,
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
  modes: report | audit,
  fields: tupleFields([...USAGE_FIELDS, "text"], 11),
  encodeTable(tally, table) {
    const src = tally.usage?.tokens;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.via),
        table.ref(cell.project),
        table.ref(cell.thread),
        table.ref(cell.model),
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
      );
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageTokens(
      day,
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
  modes: report,
  fields: tupleFields([...PROJECT_FIELDS, "text"], PULL_COUNTERS.length),
  encodeTable(tally, table) {
    const src = tally.usage?.pulls;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.via),
        table.ref(cell.project),
        table.ref(cell.model),
      );
      for (let k = 0; k < PULL_COUNTERS.length; k++) flat.push(cell[PULL_COUNTERS[k]!]);
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usagePull(day, tuple.text(1), tuple.text(2), tuple.text(3), tuple.text(4));
    for (const [index, counter] of PULL_COUNTERS.entries()) cell[counter] += tuple.at(5 + index);
  },
});

const USAGE_TURN_LONGER = 16;

const usageTurns: Section = section({
  modes: report,
  fields: tupleFields(
    USAGE_FIELDS,
    USAGE_TURN_LONGER - USAGE_FIELDS.length + TURN_LENGTH_SECONDS.length,
  ),
  encodeTable(tally, table) {
    const src = tally.usage?.turns;
    if (!src?.length) return [];
    const flat: number[] = [];
    const longerLen = TURN_LENGTH_SECONDS.length;
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.via),
        table.ref(cell.project),
        table.ref(cell.thread),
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
      );
      const longer = cell.longer;
      if (longer) {
        for (let k = 0; k < longer.length; k++) flat.push(longer[k]!);
      } else {
        for (let k = 0; k < longerLen; k++) flat.push(0);
      }
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageTurn(day, tuple.text(1), tuple.text(2), tuple.text(3), tuple.thread(4));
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
  modes: report,
  fields: tupleFields(["day", "text", "thread", "hour"], 3),
  encodeTable(tally, table) {
    const src = tally.usage?.hours;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.thread),
        cell.hour,
        cell.requests,
        cell.turns,
        cell.activeSeconds ?? 0,
      );
    }
    return flat;
  },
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
  modes: report,
  fields: tupleFields(["day", "text", "thread", "text"], 2),
  encodeTable(tally, table) {
    const src = tally.usage?.tools;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.thread),
        table.ref(cell.tool),
        cell.calls,
        cell.unattributedMcp ?? 0,
      );
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    sum.addUsageTool(day, tuple.text(1), tuple.thread(2), tuple.text(3), tuple.at(4), tuple.at(5));
  },
});

const usageLimits: Section = section({
  modes: report,
  fields: tupleFields(["day", "text"], 2, repeat("gauge", 4)),
  encodeTable(tally, table) {
    const src = tally.usage?.limits;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        cell.windowMinutes,
        cell.reached,
        gauge(cell.usedPercent),
        gauge(cell.at),
        gauge(cell.resetsAt),
        gauge(cell.peakUsedPercent),
      );
    }
    return flat;
  },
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
  modes: report,
  fields: tupleFields([...PROJECT_FIELDS, "text"], 2),
  encodeTable(tally, table) {
    const src = tally.usage?.threads;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.via),
        table.ref(cell.project),
        table.ref(cell.id),
        cell.requests,
        cell.tokens,
      );
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    const cell = sum.usageThread(day, tuple.text(1), tuple.text(2), tuple.text(3), tuple.text(4));
    cell.requests += tuple.at(5);
    cell.tokens += tuple.at(6);
  },
});

const titles: Section = section({
  modes: report | thread,
  metadataKind: "titles",
  fields: ["text", "text", "text"],
  encodeTable(tally, table) {
    const src = tally.usage?.titles;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const title = src[i]!;
      flat.push(table.ref(title.harness), table.ref(title.id), table.ref(title.title));
    }
    return flat;
  },
  add(sum, tuple) {
    sum.titleDirect(tuple.text(0), tuple.text(1), tuple.text(2));
  },
});

const usageSkills: Section = section({
  modes: report | audit,
  fields: tupleFields([...USAGE_FIELDS, "text"], 1),
  encodeTable(tally, table) {
    const src = tally.usage?.skills;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.via),
        table.ref(cell.project),
        table.ref(cell.thread),
        table.ref(cell.item),
        cell.calls,
      );
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    sum.addUsageSkill(
      day,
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
  modes: report | audit,
  fields: ["day", "text"],
  encodeTable(tally, table) {
    const src = tally.listedSkills;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const listed = src[i]!;
      flat.push(table.ref(listed.day), table.ref(listed.item));
    }
    return flat;
  },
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

const activity: Section = section({
  modes: report,
  fields: tupleFields(RUN_REFS, 3),
  encodeTable(tally, table) {
    const src = tally.usage?.activity;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      const h = table.ref(cell.harness);
      const id = table.ref(cell.id);
      const via = table.ref(cell.via);
      const agent = table.ref(cell.agent ?? "");
      const project = table.ref(cell.project);
      const model = table.ref(cell.model);
      const runs = cell.runs;
      for (let index = 0; index + 2 < runs.length; index += 3) {
        flat.push(
          h,
          id,
          via,
          agent,
          project,
          model,
          runs[index]!,
          runs[index + 1]!,
          runs[index + 2]!,
        );
      }
    }
    return flat;
  },
  add(sum, tuple) {
    addRuns(sum, tuple, 3);
  },
});

const agents: Section = section({
  modes: report | audit | thread,
  metadataKind: "agents",
  fields: repeat("text", 4),
  encodeTable(tally, table) {
    const src = tally.usage?.agents;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const { harness, id, agent, type } = src[i]!;
      flat.push(table.ref(harness), table.ref(id), table.ref(agent), table.ref(type));
    }
    return flat;
  },
  add(sum, tuple) {
    sum.agentDirect(tuple.text(0), tuple.text(1), tuple.text(2), tuple.text(3), undefined);
  },
});

const spend: Section = section({
  modes: rules | audit | all,
  fields: tupleFields(RUN_REFS, SPEND_FIELDS - 1, ["since"]),
  encodeTable(tally, table) {
    const src = tally.spend;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      const h = table.ref(cell.harness);
      const id = table.ref(cell.id);
      const via = table.ref(cell.via);
      const agent = table.ref(cell.agent ?? "");
      const project = table.ref(cell.project);
      const model = table.ref(cell.model);
      const runs = cell.runs;
      for (let index = 0; index + SPEND_FIELDS - 1 < runs.length; index += SPEND_FIELDS) {
        flat.push(
          h,
          id,
          via,
          agent,
          project,
          model,
          runs[index]!,
          runs[index + 1]!,
          runs[index + 2]!,
          runs[index + 3]!,
          runs[index + 4]!,
          runs[index + 5]!,
        );
      }
    }
    return flat;
  },
  add(sum, tuple) {
    addRuns(sum, tuple, SPEND_FIELDS);
  },
});

const firsts: Section = section({
  modes: audit | all,
  fields: tupleFields([...PROJECT_FIELDS, "text"], 2),
  encodeTable(tally, table) {
    const src = tally.firsts;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const first = src[i]!;
      flat.push(
        table.ref(first.day),
        table.ref(first.harness),
        table.ref(first.via),
        table.ref(first.project),
        table.ref(first.id),
        first.at,
        first.tokens,
      );
    }
    return flat;
  },
  add(sum, tuple) {
    sum.firstDirect(
      tuple.text(0),
      tuple.text(1),
      tuple.text(2),
      tuple.text(3),
      tuple.text(4),
      tuple.at(5),
      tuple.at(6),
    );
  },
});

const wakes: Section = section({
  modes: rules | audit | thread | all,
  fields: tupleFields([...PROJECT_FIELDS, "text", "text"], 1),
  encodeTable(tally, table) {
    const src = tally.wakes;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.via),
        table.ref(cell.project),
        table.ref(cell.id),
        table.ref(cell.kind),
        cell.wakes,
      );
    }
    return flat;
  },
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
  modes: report | audit | thread,
  metadataKind: "openers",
  fields: repeat("text", 4),
  encodeTable(tally, table) {
    const src = tally.usage?.agentTree;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const { harness, id, agent, parent } = src[i]!;
      if (parent === undefined) continue;
      flat.push(table.ref(harness), table.ref(id), table.ref(agent), table.ref(parent));
    }
    return flat;
  },
  add(sum, tuple) {
    sum.agentDirect(tuple.text(0), tuple.text(1), tuple.text(2), undefined, tuple.text(3));
  },
});

const threadTokens: Section = section({
  modes: thread | all,
  fields: tupleFields(
    ["day", "text", "text", "text", "text", "text", "text"],
    THREAD_TOKEN_COUNTS.length + 2,
  ),
  encodeTable(tally, table) {
    const src = tally.threadTokens;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.id),
        table.ref(cell.agent ?? ""),
        table.ref(cell.via),
        table.ref(cell.project),
        table.ref(cell.model),
        cell.requests,
        cell.input,
        cell.output,
        cell.reasoning,
        cell.cacheRead,
        cell.cacheWrite,
        cell.cacheWrite5m,
        cell.cacheWrite1h,
        cell.unsplit,
        cell.activeSeconds,
        cell.first,
        cell.last,
      );
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    sum.addThreadTokensDirect(
      day,
      tuple.text(1),
      tuple.text(2),
      tuple.text(3) || undefined,
      tuple.text(4),
      tuple.text(5),
      tuple.text(6),
      tuple.at(7),
      tuple.at(8),
      tuple.at(9),
      tuple.at(10),
      tuple.at(11),
      tuple.at(12),
      tuple.at(13),
      tuple.at(14),
      tuple.at(15),
      tuple.at(16),
      tuple.at(17),
      tuple.at(18),
    );
  },
});

const threadTools: Section = section({
  modes: thread | all,
  fields: tupleFields(["day", "text", "text", "text", "text"], 2),
  encodeTable(tally, table) {
    const src = tally.threadTools;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.id),
        table.ref(cell.agent ?? ""),
        table.ref(cell.tool),
        cell.calls,
        cell.errors,
      );
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    sum.addThreadTools(
      day,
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
  modes: thread | all,
  fields: tupleFields(["day", "text", "text", "text"], 3),
  encodeTable(tally, table) {
    const src = tally.threadCompactions;
    if (!src?.length) return [];
    const flat: number[] = [];
    for (let i = 0; i < src.length; i++) {
      const cell = src[i]!;
      flat.push(
        table.ref(cell.day),
        table.ref(cell.harness),
        table.ref(cell.id),
        table.ref(cell.agent ?? ""),
        cell.compactions,
        cell.manual,
        Number(cell.thread === "subagent"),
      );
    }
    return flat;
  },
  add(sum, tuple) {
    const day = tuple.text(0);
    if (!sum.keepUsage(day)) return;
    sum.addThreadCompactions(
      {
        day,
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
