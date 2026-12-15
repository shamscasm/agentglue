// One-command self-host setup: builds the dashboard, creates the D1 database
// if needed, applies migrations, and deploys the worker. Idempotent: safe to
// run again. Requires `npx wrangler login` to have happened once.
//
//   node scripts/setup.mjs

import { execSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hubDir = join(root, "apps", "hub");
const tomlPath = join(hubDir, "wrangler.toml");

function run(cmd, opts = {}) {
  console.log(`$ ${cmd}`);
  const result = spawnSync(cmd, { shell: true, stdio: "inherit", cwd: opts.cwd ?? root, env: { ...process.env, ...opts.env } });
  if (result.status !== 0) {
    console.error(`command failed: ${cmd}`);
    process.exit(1);
  }
}

function runCapture(cmd, cwd) {
  return execSync(cmd, { cwd: cwd ?? root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// 1. wrangler must be authenticated
try {
  runCapture("npx wrangler whoami", hubDir);
} catch {
  console.error("wrangler is not logged in. Run `npx wrangler login` first, then re-run this script.");
  process.exit(1);
}

// 2. dashboard build (the worker serves it as static assets)
run("npm run build -w @agentglue/dashboard");

// 3. D1 database: create if the id is missing from wrangler.toml
const toml = readFileSync(tomlPath, "utf8");
const idMatch = toml.match(/database_id\s*=\s*"([^"]+)"/);
if (!idMatch || idMatch[1].includes("REPLACE") || idMatch[1].includes("paste") || idMatch[1] === "") {
  console.log("creating the D1 database (one time only)...");
  let out;
  try {
    out = runCapture("npx wrangler d1 create agentglue", hubDir);
  } catch (err) {
    const text = String(err.stdout ?? "") + String(err.stderr ?? "");
    if (text.includes("already exists")) {
      console.log("a database named agentglue already exists; looking it up...");
      out = runCapture("npx wrangler d1 list --json", hubDir);
      const list = JSON.parse(out);
      const db = list.find((item) => item.name === "agentglue");
      if (!db) throw new Error("could not find the existing agentglue database");
      out = `database_id = "${db.uuid}"`;
    } else {
      throw err;
    }
  }
  const created = out.match(/database_id\s*=\s*"([0-9a-f-]+)"/i) ?? out.match(/"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/);
  if (!created) {
    console.error("could not read the new database id. Paste it into apps/hub/wrangler.toml manually, then re-run.");
    process.exit(1);
  }
  const updated = idMatch
    ? toml.replace(/database_id\s*=\s*"[^"]*"/, `database_id = "${created[1]}"`)
    : toml.replace(/(\[\[d1_databases\]\][^\[]*)/, `$1\ndatabase_id = "${created[1]}"`);
  writeFileSync(tomlPath, updated);
  console.log("database id written into wrangler.toml");
}

// 4. migrations, then deploy
run("npx wrangler d1 migrations apply agentglue --remote", { cwd: hubDir });
run("npm run deploy", { cwd: hubDir });

console.log("");
console.log("done. open your worker URL, create a workspace, and save the owner key it shows you.");
