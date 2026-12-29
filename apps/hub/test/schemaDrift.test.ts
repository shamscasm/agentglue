import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Write-path SQL in the source is hand-maintained separately from the
// migrations, and the two have drifted in production three times: a wipe
// through a column the table never had, a delete against a table that
// never existed, an insert naming a dropped column. The shim suite cannot
// catch these when coverage never executes the statement, so this test
// validates the statements statically: every INSERT column list, every
// UPDATE SET column, every simple WHERE column and every table name is
// checked against the schema the migrations actually build.

function migrationSchema(): Map<string, Set<string>> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  const schema = new Map<string, Set<string>>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(dir, file), "utf8");
    for (const match of sql.matchAll(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+(\w+)\s*\(([\s\S]*?)\n\);/gi)) {
      const table = match[1]!;
      const cols = schema.get(table) ?? new Set<string>();
      schema.set(table, cols);
      for (const rawLine of match[2]!.split("\n")) {
        const line = rawLine.trim().replace(/,$/, "");
        if (!line || /^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\s/i.test(line)) continue;
        const col = line.split(/\s+/)[0]!.replace(/"/g, "");
        if (/^[a-z_][a-z0-9_]*$/i.test(col)) cols.add(col.toLowerCase());
      }
    }
    // schema-changing statements must apply in file order: the rebuild
    // idiom creates new, copies, drops the original and renames, so a
    // batched per-type pass would drop the renamed table last.
    const ordered = /ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+(\w+)|ALTER TABLE\s+(\w+)\s+RENAME TO\s+(\w+)|DROP TABLE(?:\s+IF EXISTS)?\s+(\w+)/gi;
    for (const match of sql.matchAll(ordered)) {
      if (match[1]) {
        schema.get(match[1])?.add(match[2]!.toLowerCase());
      } else if (match[3]) {
        const cols = schema.get(match[3]);
        if (cols) {
          schema.set(match[4]!, cols);
          schema.delete(match[3]!);
        }
      } else if (match[5]) {
        schema.delete(match[5]);
      }
    }
  }
  return schema;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

// The live crew keeps its own tables in the Durable Object's SQLite, declared
// in code rather than in migrations. Its files are held to that schema, and
// everything else still may not touch those tables.
function crewSchema(dir: string): Map<string, Set<string>> {
  const schema = new Map<string, Set<string>>();
  for (const file of sourceFiles(dir)) {
    for (const match of readFileSync(file, "utf8").matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\)["`]/g)) {
      const cols = match[2]!.split(",").map((c) => c.trim().split(/\s+/)[0]!.toLowerCase()).filter((c) => /^[a-z_]+$/.test(c));
      schema.set(match[1]!, new Set(cols));
    }
  }
  return schema;
}

const d1Schema = migrationSchema();
const srcDir = join(dirname(fileURLToPath(import.meta.url)), "../src");
const files = sourceFiles(srcDir);
const doSchema = new Map([...d1Schema, ...crewSchema(join(srcDir, "crew"))]);

interface Violation { file: string; statement: string; problem: string }

function scan(): Violation[] {
  const violations: Violation[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const rel = file.split("/src/")[1] ?? file;
    const schema = rel.startsWith("crew/") ? doSchema : d1Schema;

    // table existence for every write statement with a literal table name
    for (const match of text.matchAll(/(?:INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_][a-z0-9_]*)/g)) {
      const table = match[1]!;
      if (table === "sqlite_master") continue;
      if (!schema.has(table)) {
        violations.push({ file: rel, statement: match[0], problem: `table ${table} does not exist in the migration schema` });
      }
    }

    // INSERT column lists
    for (const match of text.matchAll(/INSERT INTO\s+(\w+)\s*\(([^)]+)\)/g)) {
      const table = match[1]!;
      const cols = schema.get(table);
      if (!cols) continue;
      for (const col of match[2]!.split(",").map((c) => c.trim().toLowerCase())) {
        if (!col || col.includes("${")) continue;
        if (!cols.has(col)) {
          violations.push({ file: rel, statement: match[0].slice(0, 90), problem: `${table}.${col} does not exist` });
        }
      }
    }

    // UPDATE SET columns
    for (const match of text.matchAll(/UPDATE\s+(\w+)\s+SET\s+([\s\S]*?)(?:WHERE|"|`|\n\s*\))/g)) {
      const table = match[1]!;
      const cols = schema.get(table);
      if (!cols) continue;
      for (const setCol of match[2]!.matchAll(/(?:^|,)\s*(\w+)\s*=/g)) {
        const col = setCol[1]!.toLowerCase();
        if (col.includes("${")) continue;
        if (!cols.has(col)) {
          violations.push({ file: rel, statement: match[0].slice(0, 90), problem: `${table}.${col} does not exist` });
        }
      }
    }

    // simple WHERE columns on writes without subqueries: interpolation or
    // nested selects make ownership ambiguous, so those are skipped rather
    // than guessed at.
    for (const match of text.matchAll(/(?:DELETE FROM|UPDATE)\s+(\w+)(?:\s+SET\s+[^\n]*?)?\s+WHERE\s+([^"`\n]+?)(?=["`\n])/g)) {
      const table = match[1]!;
      const cols = schema.get(table);
      if (!cols) continue;
      const where = match[2]!;
      if (/select|\$\{/i.test(where)) continue;
      for (const colRef of where.matchAll(/(?:^|\s|AND\s+|OR\s+)(\w+)\s*=(?!=)/gi)) {
        const col = colRef[1]!.toLowerCase();
        if (["and", "or", "not", "in", "is", "null"].includes(col)) continue;
        if (!cols.has(col)) {
          violations.push({ file: rel, statement: match[0].slice(0, 90), problem: `${table}.${col} does not exist` });
        }
      }
    }
  }
  return violations;
}

describe("schema drift", () => {
  it("reads the crew schema from code", () => {
    expect([...doSchema.keys()].filter((t) => t.startsWith("crew_")).length).toBe(8);
    expect(doSchema.get("crew_turns")!.has("from_seq")).toBe(true);
  });

  it("write-path SQL only references tables and columns the migrations build", () => {
    const violations = scan();
    expect(violations.map((v) => `${v.file}: ${v.problem} in [${v.statement}]`)).toEqual([]);
  });
});
