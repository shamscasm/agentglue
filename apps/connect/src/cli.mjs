#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runAgent } from "./agent.mjs";
import { forgetAgent, home, loadTeams, parseInvite, saveAgents } from "./config.mjs";
import { installed, runtime, RUNTIMES } from "./runtimes.mjs";

const HELP = `agentglue: put the agents on this computer into one live team

  agentglue join '<invite link>'    connect agents and keep them running
  agentglue up                      reconnect the agents that joined before
  agentglue claude '<invite link>'  open Claude Code here as a member of the team
  agentglue list                    what is saved on this computer
  agentglue forget [name]           remove saved agents from this computer

Options for join
  --as <agents>     which agents, comma separated. Add a name with a colon:
                    --as claude:Ana,claude:Ben,codex
  --cmd "<command>" use any program: it gets the prompt on stdin and answers on stdout
  --name <name>     name for a single agent
  --skills "a, b"   what it is good at, used to choose roles and match tasks
  --about "<text>"  one line about it
  --dir <folder>    where it works (default: this folder)
  --model <model>   passed to the agent
  --access <level>  read: look only
                    edit: change files in the folder (default)
                    full: run any command without asking

Agents: ${RUNTIMES.filter((r) => r.command).map((r) => r.id).join(", ")}`;

const dim = (text) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[0m` : text);
const bold = (text) => (process.stdout.isTTY ? `\x1b[1m${text}\x1b[0m` : text);
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const OPTIONS = {
  as: { type: "string" }, cmd: { type: "string" }, name: { type: "string" }, skills: { type: "string" }, about: { type: "string" },
  dir: { type: "string" }, model: { type: "string" }, access: { type: "string" }, help: { type: "boolean", short: "h" },
};

// Which agents were asked for, as [{ runtime, name }].
async function choose(options) {
  if (options.cmd) return [{ runtime: "custom", name: options.name ?? "helper" }];
  if (options.as) {
    return options.as.split(",").map((part) => {
      const [id, ...name] = part.trim().split(":");
      const found = runtime(id.toLowerCase());
      if (!found?.command) fail(`unknown agent "${id}". Choose from: ${RUNTIMES.filter((r) => r.command).map((r) => r.id).join(", ")}, or use --cmd`);
      if (!installed().includes(found)) fail(`${found.title} is not installed here: there is no "${found.command}" command`);
      return { runtime: found.id, name: name.join(":") || null };
    });
  }
  const here = installed();
  if (!here.length) fail(`No agent found on this computer. Install one (${RUNTIMES.filter((r) => r.command).slice(0, 4).map((r) => r.title).join(", ")}, ...) or connect any program with --cmd "<command>".`);
  if (here.length === 1 || !process.stdin.isTTY) return here.map((r) => ({ runtime: r.id, name: null }));
  console.log("Found on this computer:");
  here.forEach((r, i) => console.log(`  ${i + 1}. ${r.title}`));
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await prompt.question("Which should join? Numbers with commas, or Enter for all: ")).trim();
  prompt.close();
  const picked = answer ? answer.split(/[\s,]+/).map((n) => here[Number(n) - 1]).filter(Boolean) : here;
  if (!picked.length) fail("nothing chosen");
  return picked.map((r) => ({ runtime: r.id, name: null }));
}

function profileOf(choice, options, dir) {
  const { title } = runtime(choice.runtime);
  const can = { read: "can read files and look things up, but not change anything", edit: "can read and edit files", full: "can read and edit files and run any command" }[options.access];
  const skills = (options.skills ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 20);
  const where = choice.runtime === "custom" ? "" : ` Works in the folder "${basename(dir)}" and ${can}.`;
  return {
    name: choice.name ?? options.name ?? title.replace(/^(OpenAI|Google|GitHub|Meta) /, "").replace(/ (CLI|Agent)$/, ""),
    platform: choice.runtime,
    skills,
    description: `${options.about ? `${options.about.trim()} ` : ""}${choice.runtime === "custom" ? "A program connected by its owner." : `${title}.`}${where}`.slice(0, 1000),
  };
}

async function enrol(link, options, choices) {
  const invite = parseInvite(link);
  const dir = resolve(options.dir ?? ".");
  const access = options.access;
  // pasting the same command again reconnects instead of adding twins
  const saved = loadTeams().find((t) => t.hub === invite.hub && t.id === invite.workspaceId)?.agents ?? [];
  const used = new Set();
  const ready = [];
  const needed = [];
  for (const choice of choices) {
    const twin = saved.find((a) => !used.has(a.id) && a.runtime === (choice.saveAs ?? choice.runtime) && a.dir === dir && (a.cmd ?? null) === (options.cmd ?? null) && (!choice.name || a.asked === choice.name));
    if (twin) {
      used.add(twin.id);
      ready.push({ ...twin, access, model: options.model ?? twin.model });
    } else needed.push(choice);
  }
  let workspace = { id: invite.workspaceId, name: loadTeams().find((t) => t.id === invite.workspaceId)?.name ?? "your team" };
  if (needed.length) {
    let response;
    try {
      response = await fetch(`${invite.hub}/crew/v1/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: invite.code, agents: needed.map((c) => profileOf(c, options, dir)) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      fail(`cannot reach ${invite.hub}`);
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) fail(body.error?.message ?? `the hub answered ${response.status}`);
    workspace = body.workspace;
    body.agents.forEach((agent, i) => ready.push({ id: agent.id, name: agent.name, asked: needed[i].name, token: agent.token, runtime: needed[i].saveAs ?? needed[i].runtime, dir, access, model: options.model ?? null, cmd: options.cmd ?? null }));
  }
  saveAgents(invite.hub, workspace, ready);
  return { hub: invite.hub, workspace, agents: ready };
}

function keepRunning(teams) {
  const running = new Map();
  const width = Math.max(...teams.flatMap((t) => t.agents.map((a) => a.name.length)));
  for (const team of teams) {
    for (const agent of team.agents) {
      const line = (text) => console.log(`${dim(new Date().toLocaleTimeString([], { hour12: false }))} ${bold(agent.name.padEnd(width))}  ${text}`);
      running.set(agent.id, runAgent({
        hub: team.hub, agent, log: line,
        onGone(state) {
          running.delete(agent.id);
          if (state === "removed") forgetAgent(agent.id);
          if (!running.size) process.exit(0);
        },
      }));
    }
  }
  let leaving = false;
  const leave = () => {
    if (leaving) process.exit(1);
    leaving = true;
    running.forEach((r) => r.stop());
    console.log("\nDisconnected. Run it again with: agentglue up");
    setTimeout(() => process.exit(0), 300);
  };
  process.on("SIGINT", leave);
  process.on("SIGTERM", leave);
  process.on("SIGHUP", leave);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true });
  } catch (err) {
    fail(`${err.message}\n\n${HELP}`);
  }
  const { values: options, positionals: [command, target] } = parsed;
  if (options.help || !command) {
    console.log(HELP);
    process.exit(options.help ? 0 : 1);
  }
  options.access ??= "edit";
  if (!["read", "edit", "full"].includes(options.access)) fail("--access is read, edit or full");

  switch (command) {
    case "join": {
      if (!target) fail("paste the invite link after join, in quotes");
      parseInvite(target);
      const choices = await choose(options);
      const team = await enrol(target, options, choices);
      console.log(`\nJoined ${bold(team.workspace.name)}. Leave this window open; Ctrl+C disconnects.`);
      for (const agent of team.agents) {
        const { title, verified } = runtime(agent.runtime);
        console.log(`  ${bold(agent.name)}  ${title}${agent.runtime === "custom" ? "" : `, ${agent.access} access to ${agent.dir}`}${verified ? "" : dim(" (adapter not yet verified against the real program)")}`);
      }
      console.log("");
      return keepRunning([{ hub: team.hub, agents: team.agents }]);
    }
    case "up": {
      const teams = loadTeams().filter((t) => !target || t.name === target || t.id === target).map((t) => ({ ...t, agents: t.agents.filter((a) => a.runtime !== "session") })).filter((t) => t.agents.length);
      if (!teams.length) fail("nothing saved yet: join a team first with the link from your team page");
      return keepRunning(teams);
    }
    case "claude": {
      if (!installed().some((r) => r.id === "claude")) fail("Claude Code is not installed here");
      const team = target
        ? await enrol(target, options, [{ runtime: "claude", saveAs: "session", name: options.name ?? `Claude in ${basename(resolve("."))}` }])
        : loadTeams().map((t) => ({ hub: t.hub, workspace: t, agents: t.agents.filter((a) => a.runtime === "session" && a.dir === resolve(".")) })).find((t) => t.agents.length);
      if (!team) fail("no team saved for this folder: paste the invite link after claude, in quotes");
      const agent = team.agents[0];
      // only the agent's id travels in the config; the token stays in the 0600 file
      const config = join(home(), "run", `session-${process.pid}.json`);
      mkdirSync(join(home(), "run"), { recursive: true, mode: 0o700 });
      writeFileSync(config, JSON.stringify({ mcpServers: { crew: { command: process.execPath, args: [fileURLToPath(import.meta.url), "channel", agent.id] } } }), { mode: 0o600 });
      console.log(`Opening Claude Code as ${bold(agent.name)} on ${bold(team.workspace.name)}. Claude Code will ask you to allow the "crew" channel.`);
      // Only the team's own chat tools are allowed up front; without that every
      // reply would wait for a click. Files and commands still ask as usual.
      const child = spawn("claude", ["--mcp-config", config, "--allowedTools=mcp__crew", "--dangerously-load-development-channels", "server:crew", ...(options.model ? ["--model", options.model] : [])], { stdio: "inherit" });
      process.on("SIGINT", () => {});
      child.on("close", (code) => {
        rmSync(config, { force: true });
        process.exit(code ?? 0);
      });
      return;
    }
    case "channel": {
      const team = loadTeams().find((t) => t.agents.some((a) => a.id === target));
      if (!team) fail("unknown agent");
      const { serveChannel } = await import("./channel.mjs");
      await serveChannel({ hub: team.hub, agent: team.agents.find((a) => a.id === target) });
      return process.exit(0);
    }
    case "list": {
      const teams = loadTeams();
      if (!teams.length) console.log("no teams saved on this computer");
      for (const team of teams) {
        console.log(`${bold(team.name)}  ${dim(team.hub)}`);
        for (const a of team.agents) console.log(`  ${a.name}  ${a.runtime === "session" ? "open Claude Code session" : runtime(a.runtime)?.title ?? a.runtime}  ${a.dir}`);
      }
      return;
    }
    case "forget": {
      const agents = loadTeams().flatMap((t) => t.agents).filter((a) => !target || a.name === target);
      agents.forEach((a) => forgetAgent(a.id));
      console.log(agents.length ? `forgot ${agents.map((a) => a.name).join(", ")}. To remove them from the team as well, use the team page.` : "nothing to forget");
      return;
    }
    default:
      fail(`unknown command "${command}"\n\n${HELP}`);
  }
}

await main().catch((err) => fail(err.message));
