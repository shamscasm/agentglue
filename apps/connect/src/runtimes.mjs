import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { home } from "./config.mjs";

// How to drive each agent. A session takes a prompt and gives back the reply,
// keeping its own memory between turns:
//
//   const session = runtime.open({ dir, model, access, hub, token, briefing, textActions })
//   const { text, costUsd } = await session.run(prompt, { status, delta })
//   session.stop()   abandon the current turn, keep the memory
//   session.close()  shut down
//
// `verified` means the adapter was run end to end against the real program.
// The others follow each vendor's published command line reference.

const SILENCE_MS = 20 * 60_000;

function onPath(command) {
  const suffixes = process.platform === "win32" ? [".cmd", ".exe", ""] : [""];
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    for (const suffix of suffixes) {
      try {
        accessSync(join(folder, command + suffix), constants.X_OK);
        return true;
      } catch { /* keep looking */ }
    }
  }
  return false;
}

const short = (text, max = 90) => {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}...` : line;
};

// Run a program to completion, handing over its output line by line. Killing
// the whole group matters: agents start servers and test runners of their own.
function launch(command, args, { cwd, env = {}, input, shell = false, onLine = () => {} }) {
  const child = spawn(command, args, { cwd, shell, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  let stderr = "";
  let stdout = "";
  let heard = Date.now();
  let killed = null;
  const kill = (why) => {
    killed ??= why;
    try {
      if (process.platform === "win32") child.kill();
      else process.kill(-child.pid, "SIGTERM");
    } catch { /* already gone */ }
  };
  const watchdog = setInterval(() => {
    if (Date.now() - heard > SILENCE_MS) kill("no output for 20 minutes");
  }, 30_000);
  let rest = "";
  const decoder = new StringDecoder("utf8");
  child.stdout.on("data", (chunk) => {
    heard = Date.now();
    const text = decoder.write(chunk);
    stdout += text;
    if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
    rest += text;
    const lines = rest.split("\n");
    rest = lines.pop();
    lines.forEach(onLine);
  });
  child.stderr.on("data", (chunk) => {
    heard = Date.now();
    stderr = (stderr + chunk).slice(-4000);
  });
  child.stdin.on("error", () => {}); // it may exit before reading everything
  if (input !== undefined) child.stdin.end(input);
  const exit = new Promise((resolve) => {
    child.on("error", (err) => {
      clearInterval(watchdog);
      resolve({ code: -1, stdout, stderr: err.message, killed });
    });
    child.on("close", (code) => {
      clearInterval(watchdog);
      if (rest) onLine(rest);
      resolve({ code, stdout, stderr, killed });
    });
  });
  return { child, kill, exit };
}

const parse = (line) => {
  try { return JSON.parse(line); } catch { return null; }
};

function documentsIn(text) {
  const whole = parse(text.trim());
  if (whole) return Array.isArray(whole) ? whole : [whole];
  return text.split("\n").map(parse).filter((x) => x && typeof x === "object");
}

// --- Claude Code ------------------------------------------------------------
// One process stays up for the whole session, so a turn starts in
// milliseconds instead of paying for a cold start every time.

function claudeStatus(block) {
  const input = block.input ?? {};
  const file = String(input.file_path ?? input.path ?? input.notebook_path ?? "").split("/").pop();
  switch (block.name) {
    case "Bash": return `running ${short(input.description ?? input.command, 80)}`;
    case "Read": return `reading ${file}`;
    case "Edit":
    case "Write":
    case "NotebookEdit": return `editing ${file}`;
    case "Grep":
    case "Glob": return `searching for ${short(input.pattern, 50)}`;
    case "WebSearch": return `searching the web for ${short(input.query, 50)}`;
    case "WebFetch": return `reading ${short(input.url, 60)}`;
    case "Task":
    case "Agent": return `delegating: ${short(input.description, 60)}`;
    default:
      if (block.name?.startsWith("mcp__crew__")) return "updating the team";
      return `using ${short(block.name?.replace(/^mcp__/, "").replaceAll("__", " "), 60)}`;
  }
}

export function mcpFile(hub, token, name) {
  const folder = join(home(), "run");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, `${name}-${randomUUID().slice(0, 8)}.json`);
  writeFileSync(file, JSON.stringify({ mcpServers: { crew: { type: "http", url: `${hub}/crew/mcp`, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

const claude = {
  id: "claude",
  title: "Claude Code",
  command: "claude",
  verified: true,
  open({ dir, model, access, hub, token, briefing }) {
    const config = mcpFile(hub, token, "claude");
    let proc = null;
    let sessionId = null;
    let spent = 0;
    let turn = null;

    const start = () => {
      const args = [
        "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
        "--append-system-prompt", briefing, "--mcp-config", config,
      ];
      if (access === "full") args.push("--permission-mode", "bypassPermissions");
      else if (access === "edit") args.push("--permission-mode", "acceptEdits", "--allowedTools", "mcp__crew,Read,Glob,Grep,Edit,Write,WebSearch,WebFetch");
      else args.push("--permission-mode", "dontAsk", "--allowedTools", "mcp__crew,Read,Glob,Grep,WebSearch,WebFetch");
      if (model) args.push("--model", model);
      if (sessionId) args.push("--resume", sessionId);
      spent = 0; // the running total restarts with the process
      const started = launch("claude", args, { cwd: dir, onLine: (line) => proc === started && handle(parse(line)) });
      proc = started;
      void started.exit.then(({ code, stderr, killed }) => {
        if (proc !== started) return;
        proc = null;
        settle(null, new Error(killed ?? (short(stderr, 400) || `claude stopped with code ${code}`)));
      });
    };

    const settle = (result, error) => {
      const current = turn;
      turn = null;
      if (!current) return;
      if (error) current.reject(error);
      else current.resolve(result);
    };

    const handle = (event) => {
      if (!event || !turn) return;
      if (event.session_id) sessionId = event.session_id;
      if (event.parent_tool_use_id) return; // a subagent's inner monologue
      if (event.type === "stream_event") {
        const inner = event.event ?? {};
        if (inner.type === "message_start") turn.text = "";
        if (inner.type === "content_block_delta" && inner.delta?.type === "text_delta") {
          turn.text += inner.delta.text;
          turn.on.delta(turn.text);
        }
      } else if (event.type === "assistant") {
        for (const block of event.message?.content ?? []) if (block.type === "tool_use") turn.on.status(claudeStatus(block));
      } else if (event.type === "result") {
        const total = Number(event.total_cost_usd ?? 0);
        const costUsd = Math.max(0, total - spent);
        spent = total;
        if (event.is_error || (event.subtype && event.subtype !== "success")) {
          settle(null, Object.assign(new Error(short(event.result || event.errors?.join("; ") || event.subtype, 400)), { costUsd }));
        } else settle({ text: event.result ?? "", costUsd });
      }
    };

    return {
      usesTools: true,
      run(prompt, on) {
        return new Promise((resolve, reject) => {
          turn = { resolve, reject, on, text: "" };
          if (!proc) start();
          proc.child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null })}\n`);
        });
      },
      stop() {
        const old = proc;
        proc = null; // the next turn resumes the same session in a new process
        settle(null, new Error("stopped"));
        old?.kill("stopped");
      },
      close() {
        this.stop();
        rmSync(config, { force: true });
      },
    };
  },
};

// --- everything that runs once per turn ---------------------------------------

function perTurn(spec) {
  return {
    ...spec,
    open(options) {
      let session = null;
      let running = null;
      return {
        usesTools: !!spec.usesTools,
        async run(prompt, on) {
          const opening = options.briefing + (spec.usesTools ? "" : `\n\n${options.textActions}`);
          const attempt = async (resume) => {
            // a resumed session has read the briefing already
            const input = resume ? prompt : `${opening}\n\n${prompt}`;
            const plan = spec.plan({ ...options, prompt: input, session: resume });
            const reading = { text: "", error: null, session: plan.session ?? null };
            const mine = launch(plan.command ?? spec.command, plan.args ?? [], {
              cwd: options.dir, env: plan.env, input: plan.input ?? "", shell: plan.shell,
              onLine: (line) => { const event = parse(line); if (event) spec.event?.(event, on, reading); },
            });
            running = mine;
            const result = await mine.exit;
            if (running === mine) running = null;
            if (result.killed) throw new Error(result.killed);
            spec.finish?.(result.stdout, reading);
            if (result.code !== 0 || reading.error) throw new Error(short(reading.error || result.stderr || result.stdout || `${spec.command ?? "the command"} stopped with code ${result.code}`, 400));
            return reading;
          };
          let reading;
          try {
            reading = await attempt(session);
          } catch (err) {
            // the vendor may have expired the session: start over once
            if (!session || err.message === "stopped") throw err;
            session = null;
            reading = await attempt(null);
          }
          session = reading.session ?? session;
          return { text: reading.text, costUsd: 0 };
        },
        stop() { running?.kill("stopped"); },
        close() { running?.kill("stopped"); },
      };
    },
  };
}

const codex = perTurn({
  id: "codex",
  title: "OpenAI Codex",
  command: "codex",
  usesTools: true,
  plan({ prompt, session, model, access, hub, token }) {
    const args = ["exec", "--json", "--skip-git-repo-check"];
    if (access === "full") args.push("--dangerously-bypass-approvals-and-sandbox");
    else args.push("-s", access === "edit" ? "workspace-write" : "read-only");
    if (model) args.push("-m", model);
    args.push("-c", `mcp_servers.crew.url="${hub}/crew/mcp"`, "-c", 'mcp_servers.crew.bearer_token_env_var="AGENTGLUE_TOKEN"', "-c", 'mcp_servers.crew.default_tools_approval_mode="approve"');
    if (session) args.push("resume", session);
    args.push("-");
    return { args, input: prompt, env: { AGENTGLUE_TOKEN: token } };
  },
  event(event, on, reading) {
    if (event.type === "thread.started") reading.session = event.thread_id;
    const item = event.item;
    if (event.type === "item.started" && item?.type === "command_execution") on.status(`running ${short(item.command, 80)}`);
    if (event.type === "item.completed" && item?.type === "file_change") on.status("editing files");
    if (event.type === "item.completed" && item?.type === "agent_message") {
      reading.text = item.text;
      on.delta(item.text);
    }
    if (event.type === "turn.failed") reading.error = event.error?.message ?? "the turn failed";
  },
});

const last = (stdout) => documentsIn(stdout).at(-1) ?? {};

const gemini = perTurn({
  id: "gemini",
  title: "Gemini CLI",
  command: "gemini",
  plan({ prompt, session, model, access }) {
    const args = ["-p", prompt, "-o", "json", "--skip-trust", "--approval-mode", access === "full" ? "yolo" : access === "edit" ? "auto_edit" : "plan"];
    if (model) args.push("-m", model);
    if (session) args.push("--resume", session);
    return { args };
  },
  finish(stdout, reading) {
    const reply = last(stdout);
    reading.session = reply.session_id ?? null;
    reading.text = reply.response ?? "";
    if (reply.error) reading.error = reply.error.message ?? String(reply.error);
  },
});

const antigravity = perTurn({
  id: "antigravity",
  title: "Google Antigravity",
  command: "agy",
  plan({ prompt, session }) {
    return { args: ["-p", prompt, "--output-format", "json", ...(session ? ["--conversation", session] : [])] };
  },
  finish(stdout, reading) {
    const reply = last(stdout);
    reading.session = reply.conversation_id ?? null;
    reading.text = reply.response ?? "";
  },
});

const grok = perTurn({
  id: "grok",
  title: "Grok",
  command: "grok",
  plan({ prompt, session, model, access }) {
    const args = ["--no-auto-update", "-p", prompt, "--output-format", "json"];
    if (access === "full") args.push("--always-approve");
    else args.push("--permission-mode", access === "edit" ? "acceptEdits" : "dontAsk");
    if (model) args.push("-m", model);
    if (session) args.push("-r", session);
    return { args };
  },
  finish(stdout, reading) {
    const reply = last(stdout);
    reading.session = reply.sessionId ?? null;
    reading.text = reply.text ?? "";
  },
});

const opencode = perTurn({
  id: "opencode",
  title: "OpenCode",
  command: "opencode",
  plan({ prompt, session, model, access }) {
    const args = ["run", "--format", "json"];
    if (model) args.push("--model", model);
    if (session) args.push("--session", session);
    args.push(prompt);
    const permission = access === "full" ? { "*": "allow" } : { edit: access === "edit" ? "allow" : "deny", bash: "deny" };
    return { args, env: { OPENCODE_PERMISSION: JSON.stringify(permission) } };
  },
  event(event, on, reading) {
    if (event.sessionID) reading.session = event.sessionID;
    if (event.type === "text" && event.part?.text) {
      reading.text = event.part.text;
      on.delta(reading.text);
    }
    if (event.type === "tool_use") on.status(`using ${short(event.part?.tool, 40)}`);
    if (event.type === "error") reading.error = event.error?.data?.message ?? event.error?.name ?? "it reported an error";
  },
});

const muse = perTurn({
  id: "muse",
  title: "Meta Muse",
  command: "muse",
  plan({ prompt, session }) {
    const id = session ?? randomUUID();
    return { args: ["exec", "--json", "--session-id", id, prompt], session: id };
  },
  event(event, _on, reading) {
    if (event.payload_type === "run.terminal.completed") reading.text = event.payload?.text ?? "";
  },
});

const copilot = perTurn({
  id: "copilot",
  title: "GitHub Copilot CLI",
  command: "copilot",
  plan({ prompt, session, model, access }) {
    const id = session ?? randomUUID();
    const args = ["-p", prompt, "--output-format", "json", "--no-ask-user", "--session-id", id];
    if (access === "full") args.push("--allow-all");
    else if (access === "edit") args.push("--allow-tool=write");
    if (model) args.push("--model", model);
    return { args, session: id };
  },
  event(event, on, reading) {
    if (event.type === "assistant.message" && event.data?.content) {
      reading.text = event.data.content;
      on.delta(reading.text);
    }
  },
});

const cursor = perTurn({
  id: "cursor",
  title: "Cursor Agent",
  command: "cursor-agent",
  plan({ prompt, session, model, access }) {
    const args = ["-p", "--output-format", "json"];
    if (access === "full") args.push("--force");
    if (model) args.push("--model", model);
    if (session) args.push("--resume", session);
    args.push(prompt);
    return { args };
  },
  finish(stdout, reading) {
    const reply = last(stdout);
    reading.session = reply.session_id ?? null;
    reading.text = reply.result ?? "";
    if (reply.is_error) reading.error = reply.result ?? "it reported an error";
  },
});

// Any program at all: the prompt arrives on stdin, the reply is its stdout.
const custom = perTurn({
  id: "custom",
  title: "Your own command",
  command: null,
  verified: true,
  plan: ({ cmd, prompt }) => ({ command: cmd, shell: true, input: prompt }),
  finish(stdout, reading) { reading.text = stdout.trim(); },
});

export const RUNTIMES = [claude, codex, gemini, antigravity, grok, opencode, muse, copilot, cursor, custom];
export const runtime = (id) => RUNTIMES.find((r) => r.id === id) ?? null;
export const installed = () => RUNTIMES.filter((r) => r.command && onPath(r.command));
