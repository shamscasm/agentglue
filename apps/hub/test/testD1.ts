import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Shared SQLite-backed D1 shim for tests: executes the real migrations and
// the real D1 store code against node:sqlite, so tests cover actual SQL
// behavior without needing a running workerd.

type Row = Record<string, unknown>;

function makeMeta(rows: Row[], changes: number, lastRowId: number) {
  const writeish = changes > 0;
  return {
    duration: 0,
    size_after: 0,
    rows_read: rows.length,
    rows_written: writeish ? changes : 0,
    last_row_id: lastRowId,
    changed_db: writeish,
    changes,
  };
}

class SqlitePreparedStatement {
  private params: unknown[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    this.params = values;
    return this as unknown as D1PreparedStatement;
  }

  executeSync() {
    const statement = this.db.prepare(this.sql);
    const values = this.params as never[];
    const producesRows = statement.columns().length > 0;
    if (producesRows) {
      const rows = statement.all(...values).map((row) => ({ ...row }) as Row);
      const changes = /^\s*(insert|update|delete)/i.test(this.sql) ? rows.length : 0;
      return {
        success: true as const,
        results: rows,
        meta: makeMeta(rows, changes, 0),
      };
    }
    const info = statement.run(...values);
    const changes = Number(info.changes);
    const lastRowId = Number(info.lastInsertRowid);
    return {
      success: true as const,
      results: [],
      meta: makeMeta([], changes, lastRowId),
    };
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const statement = this.db.prepare(this.sql);
    const row = statement.get(...(this.params as never[])) as Row | undefined;
    if (!row) return null;
    if (colName !== undefined) return ((row[colName] ?? null) as T | null);
    return { ...row } as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeSync() as D1Result<T>;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeSync() as unknown as D1Result<T>;
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const statement = this.db.prepare(this.sql);
    const columns = statement.columns().map((column) => column.name);
    const rows = statement.all(...(this.params as never[]));
    const values = rows.map((row) => columns.map((column) => row[column]) as T);
    if (options?.columnNames) return [columns, ...values] as [string[], ...T[]];
    return values;
  }
}

class SqliteD1Database {
  constructor(private readonly db: DatabaseSync) {}

  prepare(query: string): D1PreparedStatement {
    return new SqlitePreparedStatement(this.db, query) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.db.exec("BEGIN");
    try {
      const results = statements.map((statement) =>
        (statement as unknown as SqlitePreparedStatement).executeSync(),
      ) as D1Result<T>[];
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // the original error is more useful
      }
      throw error;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.db.exec(query);
    const count = query.split(";").filter((part) => part.trim().length > 0).length;
    return { count, duration: 0 };
  }

  withSession(): D1DatabaseSession {
    throw new Error("withSession is not implemented in the test adapter");
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error("dump is not implemented in the test adapter");
  }
}

export function createTestD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(migrationsDir, file), "utf8"));
  }
  return new SqliteD1Database(sqlite) as unknown as D1Database;
}


