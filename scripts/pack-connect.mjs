// Packs the connector next to the dashboard build, so every hub serves the
// client that matches it: npx -y https://<hub>/agentglue.tgz join '<link>'
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "apps/dashboard/dist");
mkdirSync(out, { recursive: true });
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const [packed] = JSON.parse(execFileSync(npm, ["pack", "--json", "--pack-destination", out], { cwd: join(root, "apps/connect"), encoding: "utf8", shell: process.platform === "win32" }));
renameSync(join(out, packed.filename), join(out, "agentglue.tgz"));
console.log(`packed the connector: ${packed.files.length} files, ${Math.round(packed.size / 1024)} kB`);
