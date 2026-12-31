// `loadsheet usage query --sql`: one SELECT over the query tables, in an in-memory SQLite database
// that holds nothing else. Experimental. The database is never written to disk, and an authorizer
// lets a statement only select, read columns, call functions and recurse: no write, ATTACH,
// PRAGMA or schema change gets past `prepare`.
import type { DatabaseSync } from "node:sqlite";
import { QUERY_TABLES, type QueryTables } from "@loadsheet/core/queries";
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

const joinKeys: Partial<Record<keyof QueryTables, string[]>> = {
  runs: ["id, harness, first"],
  threadTokens: ["id, harness"],
  threadTools: ["id, harness"],
  threadCompactions: ["id, harness"],
  titles: ["id, harness"],
  wakes: ["id, harness"],
  firstTurns: ["id, harness"],
  pulls: ["thread, harness"],
  threadLinks: ["id, harness", "thread", "opener"],
};

const aggregateKeys: Partial<Record<keyof QueryTables, string[]>> = {
  tokens: ["day, project, harness"],
  conversations: ["day, project, harness"],
  sessions: ["day, harness, via"],
  skillCalls: ["item, harness", "day, project, harness"],
  items: ["id, harness"],
};

const insertRows = (db: DatabaseSync, name: string, columns: string[], rows: readonly object[]) => {
  const batchRows = Math.min(32, Math.floor(999 / columns.length));
  const tuple = `(${columns.map(() => "?").join(", ")})`;
  let offset = 0;
  for (const size of [batchRows, 1]) {
    if (offset + size > rows.length) continue;
    const insert = db.prepare(`INSERT INTO ${name} VALUES ${Array(size).fill(tuple).join(", ")}`);
    const args: (string | number | null)[] = [];
    while (offset + size <= rows.length) {
      let index = 0;
      for (let i = 0; i < size; i++) {
        const row = rows[offset++] as Record<string, unknown>;
        for (const column of columns) args[index++] = cell(row[column]);
      }
      insert.run(...args);
    }
  }
};

type IndexMode = "none" | "auto" | "full";

/** A single scan costs less than building an index. Look for repeated reads or SQLite's own index. */
const indexMode = (db: DatabaseSync, sql: string): IndexMode => {
  // SQLite accepts empty statements and EXPLAIN itself, but neither can follow EXPLAIN QUERY PLAN.
  if (/^\s*(?:;|EXPLAIN\b)/iu.test(withoutComments(sql))) return "none";
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
  let scans = 0;
  let hasAuto = false;
  for (const { detail } of plan) {
    if (typeof detail !== "string") continue;
    if (/\b(?:CORRELATED|RECURSIVE)\b/u.test(detail) || (detail.startsWith("SCAN ") && ++scans > 1))
      return "full";
    if (/\bAUTOMATIC\b/u.test(detail)) hasAuto = true;
  }
  return hasAuto ? "auto" : "none";
};

/** Whether a subquery still reads a whole table again for each outer row. */
const rescans = (db: DatabaseSync, sql: string): boolean => {
  const correlated = new Set<unknown>();
  for (const { id, parent, detail } of db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()) {
    const text = String(detail);
    if (!correlated.has(parent) && !text.startsWith("CORRELATED ")) continue;
    // `max()` with no index to answer it says SEARCH, with no index named.
    if (/^SCAN |^SEARCH (?!.* USING )|\bAUTOMATIC\b/u.test(text)) return true;
    correlated.add(id);
  }
  return false;
};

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
    const readsProject = new Set<string>();
    const prepare = () => {
      db.exec("PRAGMA query_only = ON");
      db.setAuthorizer((action, name, column) => {
        if (action === constants.SQLITE_READ && name) {
          referenced.add(name.toLowerCase());
          if (column === "project") readsProject.add(name.toLowerCase());
        }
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
      // Only our inserts, query plan inspection and indexes run here. Recompile under the authorizer.
      db.setAuthorizer(null);
      db.exec("PRAGMA query_only = OFF; BEGIN");
      for (const { name, key, columns } of selected)
        insertRows(db, name, Object.keys(columns), tables[key]);
      db.exec("COMMIT");
      const mode = indexMode(db, statement.sourceSQL);
      if (mode !== "none") {
        for (const { name, key } of selected) {
          if (tables[key].length < 256) continue;
          const keys = joinKeys[key] ?? (mode === "full" ? aggregateKeys[key] : undefined);
          if (!keys) continue;
          for (const [i, fields] of keys.entries())
            db.exec(`CREATE INDEX ${name}_join_${i} ON ${name} (${fields})`);
        }
      }
      // SQLite prefers a project index to a thread's when a subquery compares both, so add one
      // only where the others leave a scan, with the statistics to choose between them.
      if (mode === "full" && readsProject.size && rescans(db, statement.sourceSQL)) {
        const large = selected.filter(
          ({ name, key }) => readsProject.has(name) && tables[key].length >= 256,
        );
        for (const { name } of large) db.exec(`CREATE INDEX ${name}_project ON ${name} (project)`);
        if (large.length) db.exec("ANALYZE");
        // One no lookup uses would only change the order an unsorted SELECT reads its rows in.
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${statement.sourceSQL}`).all();
        for (const { name } of large) {
          const lookup = new RegExp(`^SEARCH .* INDEX ${name}_project `, "u");
          if (!plan.some(({ detail }) => lookup.test(String(detail))))
            db.exec(`DROP INDEX ${name}_project`);
        }
      }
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
