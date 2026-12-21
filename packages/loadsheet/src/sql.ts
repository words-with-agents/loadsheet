// `loadsheet usage query --sql`: one SELECT over the query tables, in an in-memory SQLite database
// that holds nothing else. Experimental. The database is never written to disk, and an authorizer
// lets a statement only select, read columns, call functions and recurse: no write, ATTACH,
// PRAGMA or schema change gets past `prepare`.
import { QUERY_TABLES, type QueryTables } from "@loadsheet/core";
import { messageOf } from "./common.ts";

export interface SqlResult {
  columns: string[];
  rows: (string | number | null)[][];
}

/** An unavailable SQLite runtime or a refused statement. */
export class SqlError extends Error {}

const SQL_TYPES = { text: "TEXT", integer: "INTEGER", real: "REAL" } as const;

/** `sql` with its comments taken out: what is left after the statement must be nothing else. */
const withoutComments = (sql: string) =>
  sql.replace(/--[^\n]*/gu, " ").replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, " ");

/** A value SQLite stores as it is; anything else, such as a missing column, is NULL. */
const cell = (value: unknown): string | number | null =>
  typeof value === "string" || typeof value === "number" ? value : null;

/** Runs one read-only SELECT over the tables. Throws SqlError when it is anything else. */
export const runSql = async (tables: QueryTables, sql: string): Promise<SqlResult> => {
  const { DatabaseSync, constants } = await import("node:sqlite").catch(() => {
    throw new SqlError("needs node:sqlite; remove --no-experimental-sqlite if set");
  });
  if (typeof DatabaseSync.prototype.setAuthorizer !== "function")
    throw new SqlError("node:sqlite with setAuthorizer is required (for example, Node 24.10+)");
  if (!withoutComments(sql).trim()) throw new SqlError("--sql takes one SELECT statement");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("BEGIN");
    for (const table of QUERY_TABLES) {
      const columns = Object.entries(table.columns);
      db.exec(
        `CREATE TABLE ${table.name} (${columns.map(([name, type]) => `"${name}" ${SQL_TYPES[type]}`).join(", ")})`,
      );
      const insert = db.prepare(
        `INSERT INTO ${table.name} VALUES (${columns.map(() => "?").join(", ")})`,
      );
      for (const row of tables[table.key])
        insert.run(...columns.map(([name]) => cell(Reflect.get(row, name))));
    }
    db.exec("COMMIT");
    db.exec("PRAGMA temp_store = MEMORY; PRAGMA query_only = ON");
    const allowed = new Set([
      constants.SQLITE_SELECT,
      constants.SQLITE_READ,
      constants.SQLITE_FUNCTION,
      constants.SQLITE_RECURSIVE,
    ]);
    db.setAuthorizer((action) =>
      allowed.has(action) ? constants.SQLITE_OK : constants.SQLITE_DENY,
    );
    let statement;
    try {
      statement = db.prepare(sql);
    } catch (error) {
      throw new SqlError(messageOf(error));
    }
    // prepare compiles the first statement only; anything after it is refused, not dropped.
    if (withoutComments(sql.slice(statement.sourceSQL.length)).trim())
      throw new SqlError("--sql takes one SELECT statement");
    statement.setReturnArrays(true);
    const columns = statement.columns().map((column) => column.name);
    // setReturnArrays makes every row an array of values, which the typings don't follow.
    let all: unknown[];
    try {
      all = statement.all();
    } catch (error) {
      // A table-valued PRAGMA such as pragma_table_info is denied when it runs, not when prepared.
      throw new SqlError(messageOf(error));
    }
    const rows = all.map((row) =>
      Array.isArray(row)
        ? row.map((value) => (typeof value === "bigint" ? Number(value) : cell(value)))
        : [],
    );
    return { columns, rows };
  } finally {
    db.close();
  }
};
