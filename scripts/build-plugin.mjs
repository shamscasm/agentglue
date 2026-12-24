// Build the ChatGPT plugin ZIP artifact from packages/plugin-agentglue.
// Usage: node scripts/build-plugin.mjs [outfile]
// Output defaults to dist/agentglue-plugin.zip

import { execSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = join(root, "packages", "plugin-agentglue");
const out = resolve(process.argv[2] ?? join(root, "dist", "agentglue-plugin.zip"));

mkdirSync(dirname(out), { recursive: true });
rmSync(out, { force: true });

// zip the plugin directory contents (not the parent folder) so importers
// see plugin.json at the archive root
execSync(`zip -r "${out}" . -x ".*"`, { cwd: pluginDir, stdio: "inherit" });
console.log(`plugin package written: ${out}`);
