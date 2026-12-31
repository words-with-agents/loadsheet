import { DatabaseSync } from "node:sqlite";
import { queryTables, type QueryTables } from "@loadsheet/core";
import { describe, expect, it, vi } from "vite-plus/test";
import { runSql, SqlError } from "../src/sql.ts";

const day = "2026-11-21";
const session = { harness: "codex", id: "abc" };
const load = async (only: ReadonlySet<keyof QueryTables>) =>
  queryTables(
    [
      {
        harness: session.harness,
        items: [],
        tally: {
          sessions: [],
          cells: [],
          threadTools: [
            { ...session, day, tool: "read", calls: 4, errors: 0 },
            { ...session, day, tool: "edit", calls: 2, errors: 1 },
          ],
        },
      },
    ],
    { since: day, until: day },
    { pulls: [], titles: [{ ...session, title: "Test" }] },
    only,
  );

describe.runIf(typeof DatabaseSync.prototype.setAuthorizer === "function")("read-only SQL", () => {
  it.each([0, 1, 32, 33, 100])("preserves all %i rows across insert batches", async (length) => {
    const tables = await load(new Set(["threadTools"]));
    tables.threadTools = Array.from({ length }, (_, i) => ({
      ...tables.threadTools[0]!,
      id: String(i),
      agent: i % 2 ? "worker" : null,
      calls: i,
    }));
    const result = await runSql(
      "SELECT id, agent, calls FROM thread_tools ORDER BY rowid",
      async () => tables,
    );
    expect(result).toStrictEqual({
      columns: ["id", "agent", "calls"],
      rows: tables.threadTools.map(({ id, agent, calls }) => [id, agent, calls]),
    });
  });

  it.each([
    ["SELECT count(*) FROM runs", 256, 256, []],
    [
      "SELECT count(*) FROM runs r WHERE EXISTS (SELECT 1 FROM wakes w WHERE w.id=r.id)",
      255,
      255,
      [],
    ],
    [
      "SELECT sum((SELECT count(*) FROM wakes w WHERE w.id=r.id AND w.harness=r.harness)) FROM runs r",
      256,
      256,
      ["runs (id, harness, first)", "wakes (id, harness)"],
    ],
    [
      "SELECT count(*) FROM pulls p WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=p.thread)",
      256,
      0,
      ["runs (id, harness, first)", "pulls (thread, harness)"],
    ],
    [
      "SELECT count(*) FROM thread_tools a JOIN titles b ON b.id=a.id OR b.id=a.agent",
      256,
      256,
      ["thread_tools (id, harness)", "titles (id, harness)"],
    ],
  ] as const)("indexes only large repeated reads for %s", async (sql, length, count, indexes) => {
    const rows = Array.from({ length }, (_, i) => ({
      day,
      harness: "codex",
      id: String(i),
      via: "cli",
      project: "app",
      model: "test",
    }));
    const at = Date.parse(day) / 1000;
    const tables = queryTables(
      [
        {
          harness: "codex",
          items: [],
          tally: {
            sessions: [],
            cells: [],
            spend: rows.map((row) => ({ ...row, runs: [at, at, 1, 5, 2, 0] })),
            wakes: rows.map((row) => ({ ...row, kind: "pull", wakes: 1 })),
            threadTools: rows.map((row) => ({ ...row, tool: "read", calls: 1, errors: 0 })),
          },
        },
      ],
      { since: day, until: day },
      {
        pulls: rows.map((row) => ({ ...row, state: "open" })),
        titles: rows.map((row) => ({ ...row, title: "Test" })),
      },
    );
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      expect((await runSql(sql, async () => tables)).rows).toStrictEqual([[count]]);
      const commands = exec.mock.calls.map(([command]) => command);
      expect(
        commands
          .filter((command) => command.startsWith("CREATE INDEX"))
          .map((command) => command.split(" ON ")[1]),
      ).toStrictEqual(indexes);
      expect(commands.at(-1)).toBe("PRAGMA query_only = ON");
    } finally {
      exec.mockRestore();
    }
  });

  it("indexes aggregate tables on correlated subqueries but skips them on automatic equi-joins", async () => {
    const length = 256;
    const rows = Array.from({ length }, (_, i) => ({
      day,
      harness: "codex",
      via: "cli",
      project: `org/p-${i}`,
      thread: "main" as const,
      model: "test",
    }));
    const items = Array.from({ length }, (_, i) => ({
      id: `skill:s-${i}`,
      ref: { kind: "skill" as const, name: `s-${i}` },
      scope: "user" as const,
      managedBy: "hand" as const,
      path: `~/.codex/skills/s-${i}`,
      harnesses: ["codex"],
      chars: { listed: 100 + i, body: 500 },
      modelInvocable: true,
      digest: "0000000000000000",
      reaches: [],
    }));
    const tables = queryTables(
      [
        {
          harness: "codex",
          items,
          tally: {
            sessions: rows.map((row, i) => ({
              day: `2026-11-${String(1 + (i % 28)).padStart(2, "0")}`,
              harness: "codex",
              via: `v-${i}`,
              sessions: 1,
              fixedTokens: 100,
              measured: 1,
            })),
            cells: [],
            usage: {
              sessions: rows.map((row) => ({
                ...row,
                sessions: 2,
                compacted: 0,
                compactions: 0,
                manualCompactions: 0,
              })),
              tokens: rows.map((row) => ({
                ...row,
                requests: 3,
                input: 10,
                output: 5,
                reasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
                cacheWrite5m: 0,
                cacheWrite1h: 0,
                cacheRewrite: 0,
              })),
              skills: rows.map((row, i) => ({ ...row, item: `skill:s-${i}`, calls: 1 })),
            },
          },
        },
      ],
      { since: "2026-11-01", until: "2026-11-30" },
    );

    const createdFor = async (sql: string) => {
      const exec = vi.spyOn(DatabaseSync.prototype, "exec");
      try {
        const result = await runSql(sql, async () => tables);
        const indexes = exec.mock.calls
          .map(([command]) => command)
          .filter((command) => command.startsWith("CREATE INDEX"))
          .map((command) => command.split(" ON ")[1]);
        return { result, indexes };
      } finally {
        exec.mockRestore();
      }
    };

    // Correlated subqueries (full mode) create composite indexes on all 5 aggregate tables.
    const corrTokensConvs = await createdFor(
      "SELECT sum((SELECT sum(c.sessions) FROM conversations c WHERE c.day=t.day AND c.project=t.project AND c.harness=t.harness)) FROM tokens t",
    );
    expect(corrTokensConvs.result.rows).toStrictEqual([[length * 2]]);
    expect(corrTokensConvs.indexes).toStrictEqual([
      "tokens (day, project, harness)",
      "conversations (day, project, harness)",
    ]);

    const corrSkillsItems = await createdFor(
      "SELECT sum((SELECT max(i.listedChars) FROM items i WHERE i.id=s.item AND i.harness=s.harness)) FROM skill_calls s",
    );
    expect(corrSkillsItems.result.rows).toStrictEqual([
      [length * 100 + (length * (length - 1)) / 2],
    ]);
    expect(corrSkillsItems.indexes).toStrictEqual([
      "skill_calls (item, harness)",
      "skill_calls (day, project, harness)",
      "items (id, harness)",
    ]);

    const corrTokensSessions = await createdFor(
      "SELECT count(*) FROM sessions s WHERE EXISTS (SELECT 1 FROM tokens t WHERE t.day=s.day AND t.harness=s.harness AND t.via=s.via) OR s.sessions > 999",
    );
    expect(corrTokensSessions.indexes).toStrictEqual([
      "tokens (day, project, harness)",
      "sessions (day, harness, via)",
    ]);

    // Standard equi-joins (auto mode) rely on SQLite's AUTOMATIC COVERING INDEX and skip aggregate indexes.
    const autoJoin = await createdFor(
      "SELECT count(*), sum(c.sessions) FROM tokens t JOIN conversations c ON t.day=c.day AND t.project=c.project AND t.harness=c.harness",
    );
    expect(autoJoin.result.rows).toStrictEqual([[length, length * 2]]);
    expect(autoJoin.indexes).toStrictEqual([]);

    const autoSkillJoin = await createdFor(
      "SELECT count(*), sum(i.listedChars) FROM skill_calls s JOIN items i ON s.item=i.id AND s.harness=i.harness",
    );
    expect(autoSkillJoin.result.rows).toStrictEqual([
      [length, length * 100 + (length * (length - 1)) / 2],
    ]);
    expect(autoSkillJoin.indexes).toStrictEqual([]);
  });

  it("indexes projects only where a subquery would scan a table for each row", async () => {
    const at = Date.parse(day) / 1000;
    // 16 threads in each of 32 projects, so both keys repeat and a thread is the narrower one.
    const rows = Array.from({ length: 1024 }, (_, i) => ({
      day,
      harness: "codex",
      via: "cli",
      project: `org/p-${i % 32}`,
      id: `t-${i % 512}`,
      model: "test",
      runs: [at + i, at + i, 1, i, 2, 0],
    }));
    const tables = queryTables(
      [{ harness: "codex", items: [], tally: { sessions: [], cells: [], spend: rows } }],
      { since: day, until: day },
      { pulls: rows.slice(0, 40).map((row) => ({ ...row, state: "open" })) },
    );
    const run = async (sql: string) => {
      const exec = vi.spyOn(DatabaseSync.prototype, "exec");
      try {
        const result = await runSql(sql, async () => tables);
        const created = exec.mock.calls.filter(([command]) => command.includes("(project)"));
        return { rows: result.rows, created: created.map(([command]) => command.split(" ON ")[1]) };
      } finally {
        exec.mockRestore();
      }
    };

    const latest = await run(
      "SELECT project, first FROM runs r WHERE first = (SELECT max(first) FROM runs x WHERE x.project = r.project)",
    );
    expect(latest.created).toStrictEqual(["runs (project)"]);
    expect(latest.rows).toStrictEqual(
      rows.slice(-32).map(({ project, runs }) => [project, runs[0]]),
    );

    // The small table keeps no index.
    const spend = await run(
      "SELECT p.project, (SELECT sum(tokens) FROM runs r WHERE r.project = p.project) FROM pulls p",
    );
    expect(spend.created).toStrictEqual(["runs (project)"]);
    expect(spend.rows).toStrictEqual(
      rows
        .slice(0, 40)
        .map(({ project }) => [
          project,
          rows.reduce((sum, row) => sum + (row.project === project ? row.runs[3]! : 0), 0),
        ]),
    );

    // Reading the outer table through its own project index would sort these by project.
    const unsorted = await run(
      "SELECT DISTINCT project FROM runs r WHERE EXISTS (SELECT 1 FROM pulls x WHERE x.project = r.project)",
    );
    expect(unsorted.rows).toStrictEqual(rows.slice(0, 32).map(({ project }) => [project]));

    const byThread =
      "(SELECT count(*) FROM runs x WHERE x.id = r.id AND x.project = r.project AND x.tokens >= 0)";
    expect((await run(`SELECT sum(${byThread}) FROM runs r`)).created).toStrictEqual([]);

    const both = await run(
      `SELECT ${byThread}, (SELECT max(first) FROM runs y WHERE y.project = r.project) FROM runs r ORDER BY r.rowid`,
    );
    expect(both.created).toStrictEqual(["runs (project)"]);
    expect(both.rows).toStrictEqual(rows.map((_, i) => [2, at + 992 + (i % 32)]));
  });

  it("accepts a user-supplied plan and leading empty statements", async () => {
    expect(
      (await runSql("/* plan */ EXPLAIN QUERY PLAN SELECT * FROM titles", load)).rows.length,
    ).toBeGreaterThan(0);
    expect((await runSql("; SELECT count(*) FROM titles", load)).rows).toStrictEqual([[1]]);
  });

  it("finds the underlying tables of a CTE, subquery, quoted aliases and a self-join", async () => {
    const result = await runSql(
      `
      WITH runs AS (SELECT * FROM "THREAD_TOOLS" WHERE tool = 'read')
      SELECT a.calls + b.calls AS total, (SELECT title FROM titles WHERE id = a.id) AS name
      FROM runs AS a JOIN [thread_tools] AS b ON a.id = b.id WHERE b.errors > 0;
      /* pulls */ -- items
    `,
      async (only) => {
        expect(only).toEqual(new Set(["threadTools", "titles"]));
        return load(only);
      },
    );
    expect(result).toEqual({ columns: ["total", "name"], rows: [[6, "Test"]] });
  });

  it("counts rows even when SQLite reports no column", async () => {
    expect((await runSql("SELECT COUNT(*) FROM THREAD_TOOLS AS tools", load)).rows).toEqual([[2]]);
  });

  it.each(["JOIN titles USING (harness, id)", "NATURAL JOIN titles"])(
    "loads both implicit join inputs for %s",
    async (join) => {
      const from = `FROM thread_tools ${join}`;
      expect((await runSql(`SELECT count(*) ${from}`, load)).rows).toEqual([[2]]);
      const result = await runSql(`SELECT thread_tools.calls ${from} ORDER BY calls DESC`, load);
      expect(result.rows).toEqual([[4], [2]]);
    },
  );

  it("does not scan for constants or recursive CTEs without table reads", async () => {
    const noScan = async (): Promise<QueryTables> => {
      throw new Error("unexpected scan");
    };
    expect((await runSql("SELECT 1+1; /* tokens */", noScan)).rows).toEqual([[2]]);
    expect(
      (
        await runSql(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<3) SELECT sum(i) FROM n",
          noScan,
        )
      ).rows,
    ).toEqual([[6]]);
  });

  it.each([
    "INSERT INTO tokens (day) VALUES ('x')",
    "UPDATE thread_tools SET calls = 0",
    "DELETE FROM titles",
    "DROP TABLE items",
    "ATTACH DATABASE ':memory:' AS other",
    "PRAGMA query_only = OFF",
    "SELECT * FROM pragma_table_info('tokens')",
    "SELECT * FROM thread_tools, pragma_table_info('tokens')",
    "SELECT 1; SELECT 2",
    "SELECT * FROM titles; /* -- */ DELETE FROM titles",
    "SELECT 1; -- comment\n SELECT 2",
    "/* comment */ -- nothing",
    "",
  ])("rejects %s", async (sql) => {
    await expect(runSql(sql, load)).rejects.toBeInstanceOf(SqlError);
  });
});
