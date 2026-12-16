#!/usr/bin/env node
// agentglue golden-path harness.
//
// Plays two scripted bots (alpha and beta) against a real hub:
//   1. REST: create a workspace, then create agents alpha (lead) and beta (member)
//   2. alpha connects over MCP: initialize, notifications/initialized, tools/list, whoami
//   3. alpha messages beta, delegates a task to beta, logs activity
//   4. beta connects, reads inbox, replies, claims the task, updates it, completes it
//   5. alpha reads its inbox and the activity log
//
// Usage:
//   node examples/harness/run.mjs <baseUrl> [--verbose] [--keep]
//   node examples/harness/run.mjs --help
//
// Example against a local dev server:
//   node examples/harness/run.mjs http://localhost:8787
//
// No dependencies. Node 22+ (uses global fetch, Request, Response).
// The MCP client speaks the streamable HTTP transport in its simplest form:
// one JSON-RPC message per POST, accepting either application/json or
// text/event-stream responses, with no session resumability.

import { pathToFileURL } from "node:url";

const PROTOCOL_VERSION = process.env.MCP_PROTOCOL_VERSION || "2025-06-18";
const CLIENT_INFO = { name: "agentglue-harness", version: "0.1.0" };
const REQUEST_TIMEOUT_MS = 15000;

// The 13 tool names are contractual (packages/shared/src/tools.ts).
const EXPECTED_TOOLS = [
  "whoami",
  "team_roster",
  "send_message",
  "reply",
  "read_inbox",
  "delegate_task",
  "claim_task",
  "update_task",
  "complete_task",
  "list_tasks",
  "log_activity",
  "read_activity",
  "ask_human",
];

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

export function assert(condition, message) {
  if (!condition) {
    throw new Error(`assertion failed: ${message}`);
  }
}

function excerpt(value, max = 400) {
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) return "(undefined)";
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

// Depth-first search for the first primitive value stored under `key`.
// Response shapes of individual tools are the implementation's choice, so the
// harness extracts ids and counts tolerantly instead of pinning exact shapes.
export function deepFindKey(value, key) {
  if (value === null || typeof value !== "object") return undefined;
  const direct = value[key];
  if (
    !Array.isArray(value) &&
    (typeof direct === "string" || typeof direct === "number" || typeof direct === "boolean")
  ) {
    return direct;
  }
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      const found = deepFindKey(child, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

// Depth-first search for the first array whose items are objects that all
// carry every one of `requiredKeys`.
export function deepFindArray(value, requiredKeys) {
  if (Array.isArray(value)) {
    if (
      value.length > 0 &&
      value.every(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          requiredKeys.every((key) => key in item),
      )
    ) {
      return value;
    }
    for (const item of value) {
      const found = deepFindArray(item, requiredKeys);
      if (found) return found;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      if (child && typeof child === "object") {
        const found = deepFindArray(child, requiredKeys);
        if (found) return found;
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// SSE + JSON-RPC plumbing
// ---------------------------------------------------------------------------

// Parse a server-sent-events body into JSON-RPC messages. Events are separated
// by blank lines; data lines of one event concatenate with newlines.
export function parseSseMessages(text) {
  const messages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    if (dataLines.length > 0) {
      try {
        messages.push(JSON.parse(dataLines.join("\n")));
      } catch {
        // non-JSON event data is not part of the MCP surface; ignore it
      }
    }
  }
  return messages;
}

export class McpError extends Error {
  constructor(message, code, data) {
    super(message);
    this.name = "McpError";
    this.code = code;
    this.data = data;
  }
}

// A minimal MCP streamable-HTTP client. The transport is fetch-shaped:
// (url, init) => Promise<Response>, so the same client logic runs against a
// live server (global fetch) or in-process against the hub's request handler.
export class McpClient {
  constructor({ url, transport, name = "bot", verbose = false }) {
    this.url = url;
    this.transport = transport;
    this.name = name;
    this.verbose = verbose;
    this.nextId = 1;
    this.sessionId = undefined;
    this.serverInfo = undefined;
    this.protocolVersion = undefined;
  }

  logLine(text) {
    if (this.verbose) console.log(`    [rpc:${this.name}] ${text}`);
  }

  async post(envelope) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    this.logLine(`--> ${excerpt(envelope)}`);
    let response;
    try {
      response = await this.transport(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(
        `MCP POST to ${this.url} failed before a response: ${error.message}. Is the hub running?`,
      );
    }

    const sessionHeader = response.headers.get("mcp-session-id");
    if (sessionHeader) this.sessionId = sessionHeader;

    if (response.status === 202) {
      this.logLine("<-- 202 accepted");
      return [];
    }

    const text = await response.text();
    this.logLine(`<-- ${response.status} ${excerpt(text)}`);

    if (!response.ok) {
      throw new Error(
        `MCP POST to ${this.url} returned HTTP ${response.status}: ${excerpt(text)}`,
      );
    }
    if (text.trim() === "") return [];

    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("text/event-stream")) {
      return parseSseMessages(text);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`MCP response was neither SSE nor JSON (content-type ${contentType}): ${excerpt(text)}`);
    }
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  async request(method, params) {
    const id = this.nextId++;
    const envelope = { jsonrpc: "2.0", id, method };
    if (params !== undefined) envelope.params = params;
    const messages = await this.post(envelope);
    const reply = messages.find(
      (message) => message && typeof message === "object" && message.id === id,
    );
    if (!reply) {
      throw new Error(
        `no JSON-RPC response for ${method} (id ${id}); server messages: ${excerpt(messages)}`,
      );
    }
    if (reply.error) {
      throw new McpError(
        `${method} returned JSON-RPC error ${reply.error.code}: ${reply.error.message}`,
        reply.error.code,
        reply.error.data,
      );
    }
    return reply.result;
  }

  async notify(method, params) {
    const envelope = { jsonrpc: "2.0", method };
    if (params !== undefined) envelope.params = params;
    await this.post(envelope);
  }

  async initialize() {
    const result = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    this.serverInfo = result && result.serverInfo;
    this.protocolVersion = result && result.protocolVersion;
    return result;
  }

  async notifyInitialized() {
    await this.notify("notifications/initialized");
  }

  async listTools() {
    const result = await this.request("tools/list");
    return (result && result.tools) || [];
  }

  // Returns the tool payload: structuredContent when present, otherwise the
  // JSON-parsed text content, otherwise the raw text.
  async callTool(name, args = {}) {
    const result = await this.request("tools/call", { name, arguments: args });
    if (!result || typeof result !== "object") {
      throw new Error(`tool ${name} returned an empty or malformed result: ${excerpt(result)}`);
    }
    const textOf = (content) =>
      (content || [])
        .filter((item) => item && item.type === "text" && typeof item.text === "string")
        .map((item) => item.text)
        .join("\n");
    if (result.isError) {
      throw new Error(`tool ${name} failed: ${textOf(result.content) || excerpt(result)}`);
    }
    if (result.structuredContent && typeof result.structuredContent === "object") {
      return result.structuredContent;
    }
    const text = textOf(result.content);
    if (text === "") return result;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

// ---------------------------------------------------------------------------
// shared conversation pieces (exported for reuse and tests)
// ---------------------------------------------------------------------------

// Connect a bot: initialize handshake, initialized notification, then verify
// the server exposes the 13 contractual tools.
export async function connectBot(client, log) {
  const init = await client.initialize();
  const serverName = client.serverInfo ? `${client.serverInfo.name}@${client.serverInfo.version}` : "unknown server";
  log(`[${client.name}] initialize -> ${serverName}, protocol ${client.protocolVersion || "(none reported)"}`);
  if (client.verbose) log(`    initialize result: ${excerpt(init, 600)}`);

  await client.notifyInitialized();
  log(`[${client.name}] notifications/initialized accepted`);

  const tools = await client.listTools();
  const names = tools.map((tool) => tool.name);
  const missing = EXPECTED_TOOLS.filter((name) => !names.includes(name));
  assert(
    missing.length === 0,
    `tools/list is missing tools: ${missing.join(", ")} (got: ${names.join(", ")})`,
  );
  log(`[${client.name}] tools/list -> ${names.length} tools, all 13 expected tools present`);
}

// The golden path. Both clients must be connected already (see connectBot).
// `runToken` makes titles and bodies unique to this run so assertions are exact.
export async function playGoldenPath(alpha, beta, log, runToken) {
  const subject = `Kickoff ${runToken}`;
  const taskTitle = `Draft launch announcement ${runToken}`;
  const betaNote = `on it, will post the draft here (${runToken})`;
  const completionResult = `Draft delivered in the thread. Sections: problem, how teams work, quickstart. Token ${runToken}.`;

  // ---- alpha ----
  const who = await alpha.callTool("whoami");
  assert(who && typeof who === "object", `whoami returned no object (got ${excerpt(who)})`);
  const whoName =
    (who.agent && typeof who.agent === "object" ? who.agent.name : undefined) ||
    deepFindKey(who, "name") ||
    "(name missing)";
  log(`[alpha] whoami -> ${whoName}, unread ${deepFindKey(who, "unreadCount") ?? "?"}`);
  assert(
    typeof deepFindKey(who, "instructions") === "string",
    "whoami did not include instructions (the behavior layer payload)",
  );

  const roster = await alpha.callTool("team_roster");
  const members = deepFindArray(roster, ["id", "name"]) || [];
  assert(
    members.some((member) => member.name === "beta"),
    `team_roster does not list beta (got ${excerpt(roster)})`,
  );
  log(`[alpha] team_roster -> ${members.map((member) => member.name).join(", ")}`);

  const sent = await alpha.callTool("send_message", {
    to: "beta",
    subject,
    body: `beta, I am delegating the launch announcement draft to you. Everything you need is in the task brief. (${runToken})`,
  });
  const threadId = deepFindKey(sent, "threadId");
  log(`[alpha] send_message -> posted in thread ${threadId || "(thread id not found in response)"}`);

  const delegateArgs = {
    to: "beta",
    title: taskTitle,
    brief:
      "Write the launch announcement for agentglue: what it is, how a team of bots works, how to deploy. " +
      "Post the draft as a reply in the kickoff thread, then complete this task with a summary of where the draft lives. " +
      `Run token ${runToken}.`,
    priority: 2,
  };
  if (threadId) delegateArgs.threadId = threadId;
  await alpha.callTool("delegate_task", delegateArgs);
  log(`[alpha] delegate_task -> "${taskTitle}" assigned to beta`);

  await alpha.callTool("log_activity", {
    kind: "delegation",
    summary: `Delegated "${taskTitle}" to beta`,
  });
  log(`[alpha] log_activity -> delegation noted`);

  // ---- beta ----
  const betaWho = await beta.callTool("whoami");
  const unread = Number(deepFindKey(betaWho, "unreadCount"));
  log(`[beta] whoami -> unread ${Number.isNaN(unread) ? "?" : unread}`);
  assert(
    !Number.isNaN(unread) && unread >= 1,
    `beta should have at least one unread message after alpha's direct message (whoami: ${excerpt(betaWho)})`,
  );

  const inbox = await beta.callTool("read_inbox");
  const inboxMessages = deepFindArray(inbox, ["threadId", "body"]) || [];
  assert(
    inboxMessages.length >= 1,
    `beta read_inbox returned no messages (got ${excerpt(inbox)})`,
  );
  const kickoff = inboxMessages.find((message) => message.body.includes(runToken));
  assert(kickoff, `beta inbox does not contain the kickoff message for ${runToken}`);
  const inboxThreadId = kickoff.threadId;
  log(`[beta] read_inbox -> ${inboxMessages.length} message(s), kickoff found in thread ${inboxThreadId}`);

  await beta.callTool("reply", {
    threadId: inboxThreadId,
    body: betaNote,
  });
  log(`[beta] reply -> acknowledged in thread`);

  const taskList = await beta.callTool("list_tasks", { mine: true });
  const tasks = deepFindArray(taskList, ["id", "title", "status"]) || [];
  const task = tasks.find((candidate) => candidate.title === taskTitle);
  assert(task, `beta list_tasks mine:true does not include "${taskTitle}" (got ${excerpt(taskList)})`);
  const taskId = task.id;
  log(`[beta] list_tasks -> found "${task.title}" (${taskId}), status ${task.status}`);

  await beta.callTool("claim_task", { taskId });
  log(`[beta] claim_task -> claimed`);

  await beta.callTool("update_task", {
    taskId,
    status: "in_progress",
    note: `Drafting now (${runToken})`,
  });
  log(`[beta] update_task -> in_progress`);

  await beta.callTool("complete_task", { taskId, result: completionResult });
  log(`[beta] complete_task -> done`);

  await beta.callTool("log_activity", {
    kind: "delivery",
    summary: `Launch announcement draft delivered (${runToken})`,
    refType: "task",
    refId: taskId,
  });
  log(`[beta] log_activity -> delivery noted`);

  // ---- alpha wraps up ----
  const alphaInbox = await alpha.callTool("read_inbox");
  const alphaMessages = deepFindArray(alphaInbox, ["threadId", "body"]) || [];
  const acknowledgement = alphaMessages.find((message) => message.body.includes(betaNote));
  assert(
    acknowledgement,
    `alpha inbox does not contain beta's reply "${betaNote}" (got ${excerpt(alphaInbox)})`,
  );
  log(`[alpha] read_inbox -> beta's acknowledgement received`);

  const activity = await alpha.callTool("read_activity", { limit: 20 });
  const entries = deepFindArray(activity, ["kind", "summary"]) || [];
  assert(entries.length >= 1, `read_activity returned no entries (got ${excerpt(activity)})`);
  const kinds = entries.map((entry) => `${entry.kind}: ${excerpt(entry.summary, 80)}`);
  log(`[alpha] read_activity -> ${entries.length} entr${entries.length === 1 ? "y" : "ies"}:`);
  for (const line of kinds.slice(0, 6)) log(`    ${line}`);
  assert(
    entries.some((entry) => entry.summary.includes(runToken) || entry.kind === "delegation"),
    "activity log does not mention this run",
  );
}

// ---------------------------------------------------------------------------
// REST setup (CLI path only)
// ---------------------------------------------------------------------------

async function rest(baseUrl, method, path, { ownerKey, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (ownerKey) headers.authorization = `Bearer ${ownerKey}`;
  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`REST ${method} ${path} failed before a response: ${error.message}. Is the hub running at ${baseUrl}?`);
  }
  const text = await response.text();
  let json;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    throw new Error(`REST ${method} ${path} returned non-JSON (HTTP ${response.status}): ${excerpt(text)}`);
  }
  if (!response.ok) {
    const detail = json && json.error && json.error.message ? json.error.message : excerpt(json);
    throw new Error(`REST ${method} ${path} -> HTTP ${response.status}: ${detail}`);
  }
  return json;
}

export async function setupTeam(baseUrl, runToken, log) {
  const workspaceName = `harness-${runToken}`;
  const created = await rest(baseUrl, "POST", "/api/workspaces", {
    body: { name: workspaceName, mode: "lead" },
  });
  const workspace = created.workspace;
  const ownerKey = created.ownerKey;
  assert(workspace && workspace.id, `workspace creation returned no workspace (got ${excerpt(created)})`);
  assert(typeof ownerKey === "string" && ownerKey.length > 0, "workspace creation returned no owner key");
  log(`[rest] created workspace "${workspace.name}" (${workspace.id}), mode ${workspace.mode}`);

  const createAgent = (name, role, skills) =>
    rest(baseUrl, "POST", `/api/workspaces/${workspace.id}/agents`, {
      ownerKey,
      body: {
        name,
        platform: "other",
        role,
        description: `Scripted harness bot (${role})`,
        skills,
        wake: { kind: "poll" },
      },
    });

  const alphaCreated = await createAgent("alpha", "lead", ["coordination", "writing"]);
  const betaCreated = await createAgent("beta", "member", ["research", "drafting"]);
  for (const [label, record] of [
    ["alpha", alphaCreated],
    ["beta", betaCreated],
  ]) {
    assert(record && record.token && record.mcpUrl, `agent ${label} creation did not return token and mcpUrl (got ${excerpt(record)})`);
    log(`[rest] created agent ${label} (${record.agent ? record.agent.id : "?"}), mcpUrl ready`);
  }
  return { workspace, ownerKey, alpha: alphaCreated, beta: betaCreated };
}

// The harness workspace is throwaway by design: nothing in it outlives the
// run, and leaving it behind is how test junk accumulates in a shared
// database. `--keep` opts out for debugging.
export async function cleanupTeam(baseUrl, team, log) {
  if (!team?.workspace?.id || !team?.ownerKey) return;
  try {
    await rest(baseUrl, "DELETE", `/api/workspaces/${team.workspace.id}`, { ownerKey: team.ownerKey });
    log?.(`[rest] deleted workspace ${team.workspace.id}`);
  } catch (error) {
    console.warn(`cleanup warning: deleting the harness workspace failed: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

const USAGE = `agentglue golden-path harness

Usage:
  node examples/harness/run.mjs <baseUrl> [--verbose]
  node examples/harness/run.mjs --help

Arguments:
  baseUrl     the hub base URL, for example http://localhost:8787

Options:
  --verbose   print raw JSON-RPC envelopes
  --help      show this text

Environment:
  MCP_PROTOCOL_VERSION   protocol version offered in initialize (default ${PROTOCOL_VERSION})

The harness creates a fresh workspace and two agents (alpha as lead, beta as
member, both with poll wake) over REST, then plays the golden path over MCP:
alpha messages and delegates to beta, beta reads its inbox, claims, updates
and completes the task, alpha reads the activity log. Exit code 0 means the
golden path passed end to end.`;

function parseArgs(argv) {
  const args = { verbose: false, help: false, keep: false, allowRemote: false, allowProduction: false, baseUrl: undefined };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--verbose" || arg === "-v") args.verbose = true;
    else if (arg === "--keep") args.keep = true;
    else if (arg === "--allow-remote") args.allowRemote = true;
    else if (arg === "--allow-production") args.allowProduction = true;
    else if (!arg.startsWith("-") && args.baseUrl === undefined) args.baseUrl = arg;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (!args.baseUrl) {
    console.error(USAGE);
    return 2;
  }
  const baseUrl = args.baseUrl.replace(/\/+$/, "");
  // The harness creates and deletes real workspaces. Production hubs are
  // refused by default so an accidental paste cannot touch live data; local
  // test workers and staging environments pass. Override requires both the
  // flag and an exact host match, never a substring.
  const PROD_HOSTS = ["hub.agentglue.workers.dev"];
  const host = new URL(baseUrl).host;
  const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/.test(host) || host.endsWith(".localhost");
  if (PROD_HOSTS.includes(host) && !args.allowProduction) {
    console.error(`refusing to run against production host ${host}: the harness writes and deletes real workspaces`);
    return 2;
  }
  if (!isLocal && !PROD_HOSTS.includes(host) && !args.allowRemote) {
    console.error(`refusing to run against remote host ${host}: pass --allow-remote for non-local targets you control`);
    return 2;
  }
  const runToken = `run-${Date.now().toString(36)}`;
  const log = (line) => console.log(line);

  console.log("== agentglue harness ==");
  console.log(`base: ${baseUrl}`);
  console.log(`run:  ${runToken}`);
  console.log("");

  const started = Date.now();
  let team = null;
  try {
    team = await setupTeam(baseUrl, runToken, log);

    const alpha = new McpClient({ url: team.alpha.mcpUrl, transport: fetch, name: "alpha", verbose: args.verbose });
    const beta = new McpClient({ url: team.beta.mcpUrl, transport: fetch, name: "beta", verbose: args.verbose });

    console.log("");
    await connectBot(alpha, log);
    console.log("");
    await connectBot(beta, log);
    console.log("");
    await playGoldenPath(alpha, beta, log, runToken);

    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log("");
    console.log(`PASS: golden path completed end to end in ${seconds}s`);
    return 0;
  } catch (error) {
    console.error("");
    console.error(`FAIL: ${error.message}`);
    if (args.verbose && error.stack) console.error(error.stack);
    return 1;
  } finally {
    if (team && !args.keep) await cleanupTeam(baseUrl, team, log);
  }
}

// Run as CLI only when invoked directly, so tests and future harnesses can
// import the client and conversation pieces without triggering a run.
const invokedAsScript = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`FAIL: unexpected harness error: ${error.message}`);
      process.exit(1);
    },
  );
}
