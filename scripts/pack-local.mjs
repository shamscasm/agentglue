// Fills apps/local with the built app: the bundled worker, the dashboard and
// the database migrations. With --run it starts it, with --pack <folder> it
// writes agentglue-local.tgz there.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const local = join(root, "apps/local");
const out = join(local, "hub");
const run = (command, options = {}) => {
  const result = spawnSync(command, { cwd: root, shell: true, stdio: "inherit", ...options });
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout;
};

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
run("npm run build -w @agentglue/dashboard");
run(`npx wrangler deploy --dry-run --config apps/hub/wrangler.toml --outdir "${join(out, "build")}"`, { stdio: ["ignore", "ignore", "inherit"] });
writeFileSync(join(out, "worker.js"), readFileSync(join(out, "build/entry.js"), "utf8").replace(/^\/\/# sourceMappingURL=.*$/m, ""));
rmSync(join(out, "build"), { recursive: true });
cpSync(join(root, "apps/dashboard/dist"), join(out, "dashboard"), { recursive: true });
cpSync(join(root, "apps/hub/migrations"), join(out, "migrations"), { recursive: true });

const [mode, target] = process.argv.slice(2);
if (mode === "--pack") {
  const folder = resolve(target ?? join(root, "dist"));
  mkdirSync(folder, { recursive: true });
  const { version } = JSON.parse(readFileSync(join(local, "package.json"), "utf8"));
  run(`npm pack --silent --pack-destination "${folder}"`, { cwd: local });
  renameSync(join(folder, `agentglue-local-${version}.tgz`), join(folder, "agentglue-local.tgz"));
} else if (mode === "--run") {
  run(`node "${join(local, "src/cli.mjs")}" ${process.argv.slice(3).join(" ")}`);
}
