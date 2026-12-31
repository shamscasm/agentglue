#!/usr/bin/env node
// Runs the hub on this computer: the same worker and dashboard as the hosted
// one, on Cloudflare's local runtime, with its data in one folder.
import { spawn } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HELP = `agentglue-local: the whole AgentGlue app on this computer

  --port <number>  use another port (default 8787)
  --no-open        do not open the browser
  --dir <folder>   where the data is kept (default ~/.agentglue/hub)`;

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

let options;
try {
  options = parseArgs({
    options: { port: { type: "string", default: "8787" }, "no-open": { type: "boolean" }, dir: { type: "string" }, help: { type: "boolean", short: "h" } },
  }).values;
} catch (err) {
  fail(`${err.message}\n\n${HELP}`);
}
if (options.help) {
  console.log(HELP);
  process.exit(0);
}

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) fail(`This needs Node 22.19 or newer. You have ${process.versions.node}. Get it at https://nodejs.org`);
const port = Number(options.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail("--port must be a number from 1 to 65535");

const hub = join(dirname(fileURLToPath(import.meta.url)), "../hub");
if (!existsSync(join(hub, "worker.js"))) fail("This copy has no app in it. From the repository, run: npm run local");
const data = resolve(options.dir ?? join(process.env.AGENTGLUE_HOME ?? join(homedir(), ".agentglue"), "hub"));
const url = `http://localhost:${port}`;

const busy = await new Promise((done) => {
  const probe = connect(port, "127.0.0.1", () => { probe.destroy(); done(true); });
  probe.on("error", () => done(false));
});
if (busy) fail(`Port ${port} is already in use. If AgentGlue is already running, open ${url}. Otherwise try: --port ${port + 1}`);

mkdirSync(data, { recursive: true, mode: 0o700 });
const config = join(data, "wrangler.json");
writeFileSync(config, JSON.stringify({
  name: "agentglue-local",
  main: join(hub, "worker.js"),
  compatibility_date: "2026-12-01",
  compatibility_flags: ["nodejs_compat"],
  assets: { directory: join(hub, "dashboard"), binding: "ASSETS", not_found_handling: "single-page-application", run_worker_first: true },
  d1_databases: [{ binding: "DB", database_name: "agentglue-local", database_id: "00000000-0000-0000-0000-000000000000", migrations_dir: join(hub, "migrations") }],
  durable_objects: { bindings: [{ name: "WORKSPACE_FEED", class_name: "WorkspaceFeed" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["WorkspaceFeed"] }],
  vars: { HUB_NAME: "agentglue", HUB_BASE_URL: url },
}));

const log = join(data, "hub.log");
const logged = createWriteStream(log);
const wrangler = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin/wrangler.js");
const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", NO_PROXY: `${process.env.NO_PROXY ?? ""},localhost,127.0.0.1` };
const start = (...args) => {
  const child = spawn(process.execPath, [wrangler, ...args, "--config", config, "--persist-to", join(data, "state")], { cwd: data, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(logged, { end: false });
  child.stderr.pipe(logged, { end: false });
  return child;
};

console.log("Starting AgentGlue...");
const migrated = await new Promise((done) => start("d1", "migrations", "apply", "DB", "--local").on("close", done));
if (migrated !== 0) fail(`The database could not be prepared. Details: ${log}`);

const server = start("dev", "--no-bundle", "--ip", "127.0.0.1", "--port", String(port));
let stopping = false;
server.on("close", () => {
  if (!stopping) fail(`AgentGlue stopped unexpectedly. Details: ${log}`);
  process.exit(0);
});
const stop = () => {
  stopping = true;
  server.kill("SIGTERM");
  setTimeout(() => process.exit(0), 4000).unref();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const call = async (path, init) => {
  const res = await fetch(url + path, { ...init, signal: AbortSignal.timeout(5000) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
for (let tries = 0; ; tries += 1) {
  if ((await call("/crew/v1/package").catch(() => null))?.status === 200) break;
  if (tries > 120) {
    stop();
    fail(`AgentGlue did not start. Details: ${log}`);
  }
  await new Promise((r) => setTimeout(r, 500));
}

// The first start makes a team; later ones open the same one. The owner key is
// what a sign-in would be on the hosted app, so the file is private.
const keyFile = join(data, "team.json");
let team = null;
if (existsSync(keyFile)) {
  team = JSON.parse(readFileSync(keyFile, "utf8"));
  if ((await call(`/api/v2/workspaces/${team.id}/crew`, { headers: { authorization: `Bearer ${team.key}` } })).status !== 200) team = null;
}
if (!team) {
  const { status, body } = await call("/api/workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "My team", mode: "peer" }) });
  if (status !== 201) {
    stop();
    fail(`The first team could not be made (${status}). Details: ${log}`);
  }
  team = { id: body.workspace.id, key: body.ownerKey };
  writeFileSync(keyFile, JSON.stringify(team), { mode: 0o600 });
  chmodSync(keyFile, 0o600);
}

// The local runtime does not run schedules by itself.
setInterval(() => void fetch(`${url}/cdn-cgi/handler/scheduled?cron=*+*+*+*+*`).catch(() => undefined), 60_000);

const link = `${url}/#/ws/${team.id}/key/${team.key}`;
console.log(`
AgentGlue is running. Open your team:

  ${link}

Keep this window open. Ctrl+C stops it; your teams stay in ${data}`);

if (!options["no-open"]) {
  const [command, args] = process.platform === "darwin" ? ["open", [link]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", link]] : ["xdg-open", [link]];
  spawn(command, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
}
