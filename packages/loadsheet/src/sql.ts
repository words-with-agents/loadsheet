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
const withoutComments = (sql: string) => sql.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/gu, " ");

/** A value SQLite stores as it is; anything else, such as a missing column, is NULL. */
const cell = (value: unknown): string | number | null =>
  typeof value === "string" || typeof value === "number" ? value : null;

const schema = QUERY_TABLES.map(({ name, columns }) => {
  const fields = Object.entries(columns).map(([field, type]) => `"${field}" ${SQL_TYPES[type]}`);
  return `CREATE TABLE ${name} (${fields.join(", ")})`;
}).join("; ");

export type LoadTables = (only: ReadonlySet<keyof QueryTables>) => Promise<QueryTables>;

/** Runs one read-only SELECT over the tables. Throws SqlError when it is anything else. */
export const runSql = async (sql: string, load: LoadTables): Promise<SqlResult> => {
  const { DatabaseSync, constants } = await import("node:sqlite").catch(() => {
    throw new SqlError("needs node:sqlite; remove --no-experimental-sqlite if set");
  });
  if (typeof DatabaseSync.prototype.setAuthorizer !== "function")
    throw new SqlError("node:sqlite with setAuthorizer is required (for example, Node 24.10+)");
  if (!withoutComments(sql).trim()) throw new SqlError("--sql takes one SELECT statement");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`PRAGMA temp_store = MEMORY; ${schema}`);
    const allowed = new Set([
      constants.SQLITE_SELECT,
      constants.SQLITE_READ,
      constants.SQLITE_FUNCTION,
      constants.SQLITE_RECURSIVE,
    ]);
    const referenced = new Set<string>();
    const prepare = () => {
      db.exec("PRAGMA query_only = ON");
      db.setAuthorizer((action, name) => {
        if (action === constants.SQLITE_READ && name) referenced.add(name.toLowerCase());
        return allowed.has(action) ? constants.SQLITE_OK : constants.SQLITE_DENY;
      });
      try {
        return db.prepare(sql);
      } catch (error) {
        throw new SqlError(messageOf(error));
      }
    };
    // Compile against empty tables to discover reads before scanning the machine.
    let statement = prepare();
    if (withoutComments(sql.slice(statement.sourceSQL.length)).trim())
      throw new SqlError("--sql takes one SELECT statement");
    // SQLite can omit either side of an implicit join from SQLITE_READ. Include possible
    // table names even in quoted SQL, accepting extra matches in comments and literals.
    if (/\b(?:using|natural)\b/iu.test(statement.sourceSQL)) {
      for (const word of statement.sourceSQL.match(/\w+/gu) ?? [])
        referenced.add(word.toLowerCase());
    }
    const selected = QUERY_TABLES.filter(({ name }) => referenced.has(name));
    if (selected.length) {
      const tables = await load(new Set(selected.map(({ key }) => key)));
      // Only our parameterized inserts run with writes enabled. Prepare user SQL afresh afterwards.
      db.setAuthorizer(null);
      db.exec("PRAGMA query_only = OFF; BEGIN");
      for (const table of selected) {
        const columns = Object.keys(table.columns);
        const insert = db.prepare(
          `INSERT INTO ${table.name} VALUES (${columns.map(() => "?").join(", ")})`,
        );
        const args: (string | number | null)[] = [];
        const rows: readonly object[] = tables[table.key];
        for (const row of rows) {
          for (let i = 0; i < columns.length; i++)
            args[i] = cell((row as Record<string, unknown>)[columns[i]!]);
          insert.run(...args);
        }
      }
      db.exec("COMMIT");
      statement = prepare();
    }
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
