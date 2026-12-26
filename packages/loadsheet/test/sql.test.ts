import { DatabaseSync } from "node:sqlite";
import { queryTables, type QueryTables } from "@loadsheet/core";
import { describe, expect, it } from "vite-plus/test";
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
