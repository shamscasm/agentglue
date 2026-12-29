import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Which teams this computer's agents belong to. Holds their tokens, so the
// file is readable by its owner only.

export const home = () => process.env.AGENTGLUE_HOME ?? join(homedir(), ".agentglue");
const file = () => join(home(), "crews.json");

export function loadTeams() {
  try {
    return JSON.parse(readFileSync(file(), "utf8")).teams ?? [];
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw new Error(`cannot read ${file()}: ${err.message}`);
  }
}

export function saveTeams(teams) {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  const draft = `${file()}.${process.pid}`;
  writeFileSync(draft, `${JSON.stringify({ teams }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(draft, 0o600);
  renameSync(draft, file());
}

export function saveAgents(hub, workspace, agents) {
  const teams = loadTeams();
  let team = teams.find((t) => t.hub === hub && t.id === workspace.id);
  if (!team) teams.push((team = { hub, id: workspace.id, name: workspace.name, agents: [] }));
  team.name = workspace.name;
  const fresh = new Set(agents.map((a) => a.id));
  team.agents = [...team.agents.filter((a) => !fresh.has(a.id)), ...agents];
  saveTeams(teams);
}

export function forgetAgent(id) {
  saveTeams(loadTeams().map((t) => ({ ...t, agents: t.agents.filter((a) => a.id !== id) })).filter((t) => t.agents.length));
}

// https://hub/join#<workspace>.<secret>
export function parseInvite(link) {
  let url;
  try { url = new URL(link); } catch { throw new Error("that does not look like an invite link; copy it again from your team page"); }
  const code = url.hash.slice(1);
  if (!/^https?:$/.test(url.protocol) || !/^[\w-]+\.[\w-]+$/.test(code)) throw new Error("that link has no invite in it; copy it again, and keep the quotes around it");
  return { hub: url.origin, code, workspaceId: code.split(".")[0] };
}
