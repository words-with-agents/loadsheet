import { harnessName } from "../summary.ts";
import { defineQuery, periods, titled, type QueryRow, type QuerySection } from "./query.ts";
import type { FirstTurnRow } from "./tables.ts";

/** The value at fraction `at` of sorted `values`, by nearest rank. */
const rank = (values: readonly number[], at: number) =>
  values[Math.min(values.length - 1, Math.max(0, Math.ceil(at * values.length) - 1))]!;

/** How many of the latest first turns the answer lists. */
const LATEST = 12;

export const firstTurnContext = defineQuery({
  id: "first-turn-context",
  title: "First-turn context",
  why: "How many input tokens a recorded session's first request carries before any work, including subagent sessions where the harness records them.",
  when: "After adding or trimming instructions, skills or MCP servers, with --split-at the day of the change.",
  related: ["skill-weight", "spend-share"],
  run: (tables, options) => {
    let sessions = 0;
    let measured = 0;
    const sections = periods(options.splitAt).flatMap(({ name, has }): QuerySection[] => {
      const harnesses = new Map<string, { sessions: number; measured: number; tokens: number }>();
      for (const row of tables.sessions) {
        if (!has(row.day)) continue;
        const each = harnesses.get(row.harness) ?? { sessions: 0, measured: 0, tokens: 0 };
        each.sessions += row.sessions;
        each.measured += row.measured;
        each.tokens += row.fixedTokens;
        harnesses.set(row.harness, each);
        sessions += row.sessions;
        measured += row.measured;
      }
      const rows: QueryRow[] = [...harnesses]
        .sort(([a, x], [b, y]) => y.sessions - x.sessions || (a < b ? -1 : +(a > b)))
        .map(([harness, each]) => ({
          harness: harnessName(harness),
          sessions: each.sessions,
          measured: each.measured,
          mean: each.measured ? Math.round(each.tokens / each.measured) : null,
        }));
      const byHarness = new Map<string, Map<string, number[]>>();
      const top: FirstTurnRow[] = [];
      for (const row of tables.firstTurns) {
        if (!has(row.day)) continue;
        const harness = harnessName(row.harness);
        let byVia = byHarness.get(harness);
        if (!byVia) {
          byVia = new Map();
          byHarness.set(harness, byVia);
        }
        let list = byVia.get(row.via);
        if (!list) {
          list = [];
          byVia.set(row.via, list);
        }
        list.push(row.tokens);
        if (top.length < LATEST || row.at > top[LATEST - 1]!.at) {
          let i = top.length < LATEST ? top.length : LATEST - 1;
          while (i > 0 && row.at > top[i - 1]!.at) {
            top[i] = top[i - 1]!;
            i -= 1;
          }
          top[i] = row;
        }
      }
      const threads: [string, string, string, number[]][] = [];
      for (const [harness, byVia] of byHarness) {
        for (const [via, tokens] of byVia) {
          threads.push([`${harness}\u0000${via}`, harness, via, tokens]);
        }
      }
      const spread: QueryRow[] = threads
        .sort(([a, , , x], [b, , , y]) => y.length - x.length || (a < b ? -1 : +(a > b)))
        .map(([, harness, via, tokens]) => {
          const sorted = tokens.sort((a, b) => a - b);
          return {
            harness,
            via,
            threads: sorted.length,
            median: rank(sorted, 0.5),
            p90: rank(sorted, 0.9),
            max: sorted.at(-1)!,
          };
        });
      const latest: QueryRow[] = top.map((row) => ({
        time: row.time,
        harness: harnessName(row.harness),
        via: row.via,
        project: row.project,
        tokens: row.tokens,
      }));
      const main = {
        title: titled("Recorded sessions", name),
        columns: [
          { key: "harness", label: "harness" },
          { key: "sessions", label: "sessions", format: "count" as const },
          { key: "measured", label: "measured", format: "count" as const },
          { key: "mean", label: "mean first turn", format: "tokens" as const },
        ],
        rows,
      };
      return [
        main,
        {
          title: titled("Threads by entrypoint", name),
          columns: [
            { key: "harness", label: "harness" },
            { key: "via", label: "via" },
            { key: "threads", label: "threads", format: "count" as const },
            { key: "median", label: "median", format: "tokens" as const },
            { key: "p90", label: "p90", format: "tokens" as const },
            { key: "max", label: "max", format: "tokens" as const },
          ],
          rows: spread,
        },
        {
          title: titled("Latest first turns", name),
          columns: [
            { key: "time", label: "time (UTC)" },
            { key: "harness", label: "harness" },
            { key: "via", label: "via" },
            { key: "project", label: "project" },
            { key: "tokens", label: "first turn", format: "tokens" as const },
          ],
          rows: latest,
        },
      ];
    });
    return {
      sections,
      coverage: [
        {
          join: "recorded sessions that reported their first request's tokens",
          matched: measured,
          total: sessions,
          unit: "sessions",
        },
        {
          join: "of those, with a thread and a time (Threads)",
          matched: tables.firstTurns.length,
          total: measured,
          unit: "sessions",
        },
      ],
      notes: [
        "Recorded sessions: a mean per day from the session counters. Threads: each Claude Code thread's own first request, so a median and a spread.",
        "First turn: the first request's input, cache read and cache write tokens.",
        'To find one session: --sql "SELECT time, via, project, tokens FROM first_turns WHERE tokens = 47415".',
      ],
    };
  },
});
