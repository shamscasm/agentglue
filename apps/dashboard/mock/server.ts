import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { createFakeStore } from "@agentglue/shared/testing";
import { nowIso, publicAgent } from "@agentglue/shared";
import type { FeedEvent, WakeConfig } from "@agentglue/shared";

// Wrangler uses 8787 locally, so the dashboard mock uses 8788 by default.
const PORT = Number(process.env.MOCK_PORT ?? 8788);

class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

function validation(message: string): HttpError {
  return new HttpError(400, "validation", message);
}

function notFound(what: string): HttpError {
  return new HttpError(404, "not_found", `${what} not found`);
}

function unauthorized(): HttpError {
  return new HttpError(401, "unauthorized", "missing or invalid credentials");
}

const clients = new Map<string, Set<WebSocket>>();

function broadcast(event: FeedEvent) {
  const set = clients.get(event.workspaceId);
  if (!set?.size) return;
  const frame = JSON.stringify(event);
  for (const socket of set) {
    if (socket.readyState === WebSocket.OPEN) socket.send(frame);
  }
}

const store = createFakeStore({
  onEvent(event) {
    broadcast(event);
  },
});

const workspaceSlugs = new Map<string, string>();

function send(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendError(res: ServerResponse, error: HttpError) {
  send(res, error.status, { error: { code: error.code, message: error.message } });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad object");
    return parsed as Record<string, unknown>;
  } catch {
    throw validation("request body must be a JSON object");
  }
}

function stringField(body: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw validation(`${key} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw validation(`${key} must be a string`);
  return value;
}

function numberField(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw validation(`${key} must be a number`);
  return value;
}

function booleanField(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw validation(`${key} must be a boolean`);
  return value;
}

function stringArrayField(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw validation(`${key} must be an array of strings`);
  return value as string[];
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || !value.trim()) throw validation(`wake.${key} is required`);
  return value;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw validation(`wake.${key} must be a string`);
  return value;
}

function validateWake(input: unknown): WakeConfig {
  if (input === undefined || input === null) return { kind: "poll" };
  if (!input || typeof input !== "object" || Array.isArray(input)) throw validation("wake must be an object");
  const record = input as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== "string") throw validation("wake.kind is required");
  switch (kind) {
    case "devin": {
      const wake: Extract<WakeConfig, { kind: "devin" }> = { kind, apiKey: requireString(record, "apiKey"), orgId: requireString(record, "orgId") };
      const sessionId = optionalString(record, "sessionId");
      if (sessionId) wake.sessionId = sessionId;
      return wake;
    }
    case "openai_workspace": {
      const wake: Extract<WakeConfig, { kind: "openai_workspace" }> = {
        kind,
        accessToken: requireString(record, "accessToken"),
        agentId: requireString(record, "agentId"),
      };
      const conversationKey = optionalString(record, "conversationKey");
      if (conversationKey) wake.conversationKey = conversationKey;
      return wake;
    }
    case "mouse":
      return { kind, webhookUrl: requireString(record, "webhookUrl"), token: requireString(record, "token") };
    case "manus": {
      const wake: Extract<WakeConfig, { kind: "manus" }> = { kind, apiKey: requireString(record, "apiKey") };
      const taskId = optionalString(record, "taskId");
      if (taskId) wake.taskId = taskId;
      return wake;
    }
    case "xai": {
      const wake: Extract<WakeConfig, { kind: "xai" }> = { kind, apiKey: requireString(record, "apiKey") };
      const model = optionalString(record, "model");
      if (model) wake.model = model;
      return wake;
    }
    case "webhook": {
      const wake: Extract<WakeConfig, { kind: "webhook" }> = { kind, url: requireString(record, "url"), signingSecret: requireString(record, "signingSecret") };
      const headers = record.headers;
      if (headers !== undefined) {
        if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw validation("wake.headers must be an object");
        wake.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, String(value)]));
      }
      return wake;
    }
    case "poll":
      return { kind };
    default:
      throw validation("wake.kind is not supported");
  }
}

async function requireOwner(req: IncomingMessage, workspaceId: string): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!token || !(await store.verifyOwnerKey(workspaceId, token))) throw unauthorized();
}

function parts(pathname: string): string[] {
  return pathname.split("/").filter(Boolean);
}

function baseUrl(req: IncomingMessage): string {
  const host = req.headers.host ?? `localhost:${PORT}`;
  return `http://${host}`;
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const path = parts(url.pathname);

  if (req.method === "POST" && url.pathname === "/api/workspaces") {
    const body = await readJson(req);
    const name = stringField(body, "name", true)!;
    const mode = stringField(body, "mode");
    if (mode !== undefined && mode !== "lead" && mode !== "peer") throw validation("mode must be lead or peer");
    const result = await store.createWorkspace({ name, ...(mode ? { mode } : {}) });
    workspaceSlugs.set(result.workspace.slug, result.workspace.id);
    send(res, 201, result);
    return;
  }

  if (path[0] === "w" && path.length === 3 && path[2] === "teamplay.md" && req.method === "GET") {
    const workspaceId = workspaceSlugs.get(path[1] ?? "");
    const workspace = workspaceId ? await store.getWorkspace(workspaceId) : null;
    if (!workspace) throw notFound("workspace");
    const agents = await store.listAgents(workspace.id);
    const lines = [
      `# ${workspace.name} teamplay`,
      "",
      `Mode: ${workspace.mode}`,
      `Hop limit: ${workspace.hopLimit}`,
      "",
      "## Roster",
      ...agents.map((agent) => `- ${agent.name} (${agent.platform}, ${agent.role}): ${agent.description || "no description"}`),
      "",
      "Use whoami before acting. Read your inbox before starting new work. Ask the human when a decision is ambiguous.",
    ];
    const body = lines.join("\n");
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-length": Buffer.byteLength(body) });
    res.end(body);
    return;
  }

  if (path[0] !== "api" || path[1] !== "workspaces" || !path[2]) throw notFound("route");
  const workspaceId = path[2];
  await requireOwner(req, workspaceId);

  if (path.length === 3 && req.method === "GET") {
    const workspace = await store.getWorkspace(workspaceId);
    if (!workspace) throw notFound("workspace");
    send(res, 200, workspace);
    return;
  }

  if (path.length === 3 && req.method === "PATCH") {
    const body = await readJson(req);
    const patch: Parameters<typeof store.updateWorkspace>[1] = {};
    const name = stringField(body, "name");
    const mode = stringField(body, "mode");
    const hopLimit = numberField(body, "hopLimit");
    const paused = booleanField(body, "paused");
    if (name !== undefined) patch.name = name;
    if (mode !== undefined) {
      if (mode !== "lead" && mode !== "peer") throw validation("mode must be lead or peer");
      patch.mode = mode;
    }
    if (hopLimit !== undefined) patch.hopLimit = hopLimit;
    if (paused !== undefined) patch.paused = paused;
    const workspace = await store.updateWorkspace(workspaceId, patch);
    if (!workspace) throw notFound("workspace");
    send(res, 200, workspace);
    return;
  }

  if (path[3] === "agents" && path.length === 4 && req.method === "GET") {
    const agents = await store.listAgents(workspaceId);
    send(res, 200, agents.map(publicAgent));
    return;
  }

  if (path[3] === "agents" && path.length === 4 && req.method === "POST") {
    const body = await readJson(req);
    const name = stringField(body, "name", true)!;
    const platform = stringField(body, "platform", true)!;
    const role = stringField(body, "role");
    if (role !== undefined && role !== "lead" && role !== "member") throw validation("role must be lead or member");
    const created = await store.createAgent(workspaceId, {
      name,
      platform,
      ...(role ? { role } : {}),
      ...(stringField(body, "description") !== undefined ? { description: stringField(body, "description")! } : {}),
      ...(stringArrayField(body, "skills") ? { skills: stringArrayField(body, "skills")! } : {}),
      wake: validateWake(body.wake),
    });
    send(res, 201, { agent: publicAgent(created.agent), token: created.token, mcpUrl: `${baseUrl(req)}/mcp/${created.token}` });
    return;
  }

  if (path[3] === "agents" && path.length === 5 && req.method === "PATCH") {
    const body = await readJson(req);
    const patch: Parameters<typeof store.updateAgent>[1] = {};
    const name = stringField(body, "name");
    const description = stringField(body, "description");
    const skills = stringArrayField(body, "skills");
    const role = stringField(body, "role");
    const status = stringField(body, "status");
    if (name !== undefined) patch.name = name;
    if (description !== undefined) patch.description = description;
    if (skills !== undefined) patch.skills = skills;
    if (role !== undefined) {
      if (role !== "lead" && role !== "member") throw validation("role must be lead or member");
      patch.role = role;
    }
    if (status !== undefined) {
      if (status !== "active" && status !== "paused") throw validation("status must be active or paused");
      patch.status = status;
    }
    if (body.wake !== undefined) patch.wake = validateWake(body.wake);
    const agent = await store.updateAgent(path[4] ?? "", patch);
    if (!agent || agent.workspaceId !== workspaceId) throw notFound("agent");
    send(res, 200, publicAgent(agent));
    return;
  }

  if (path[3] === "agents" && path.length === 6 && path[5] === "rotate-token" && req.method === "POST") {
    const agent = await store.getAgent(path[4] ?? "");
    if (!agent || agent.workspaceId !== workspaceId) throw notFound("agent");
    const rotated = await store.rotateAgentToken(agent.id);
    if (!rotated) throw notFound("agent");
    send(res, 200, rotated);
    return;
  }

  if (path[3] === "agents" && path.length === 6 && path[5] === "test-wake" && req.method === "POST") {
    const agent = await store.getAgent(path[4] ?? "");
    if (!agent || agent.workspaceId !== workspaceId) throw notFound("agent");
    if (agent.wake.kind === "poll") {
      send(res, 200, { ok: false, error: "poll agents wake themselves; no outbound wake exists" });
      return;
    }
    send(res, 200, { ok: true });
    return;
  }

  if (path[3] === "threads" && path.length === 4 && req.method === "GET") {
    send(res, 200, await store.listThreads(workspaceId));
    return;
  }

  if (path[3] === "threads" && path.length === 6 && path[5] === "messages" && req.method === "GET") {
    const thread = await store.getThread(path[4] ?? "");
    if (!thread || thread.workspaceId !== workspaceId) throw notFound("thread");
    send(res, 200, await store.listMessages(thread.id));
    return;
  }

  if (path[3] === "messages" && path.length === 4 && req.method === "POST") {
    const body = await readJson(req);
    const messageBody = stringField(body, "body", true)!;
    let threadId = stringField(body, "threadId");
    if (!threadId) {
      const subject = stringField(body, "subject", true)!;
      const thread = await store.createThread({ workspaceId, subject, createdBy: "owner" });
      threadId = thread.id;
    }
    const thread = await store.getThread(threadId);
    if (!thread || thread.workspaceId !== workspaceId) throw notFound("thread");
    const format = stringField(body, "format") ?? "text";
    if (format !== "text" && format !== "markdown") throw validation("format must be text or markdown");
    const message = await store.postMessage({
      workspaceId,
      threadId,
      fromAgentId: null,
      toAgentId: stringField(body, "toAgentId") ?? null,
      body: messageBody,
      format,
      hop: 0,
    });
    await store.resetThreadHops(threadId);
    send(res, 201, message);
    return;
  }

  if (path[3] === "tasks" && path.length === 4 && req.method === "GET") {
    send(res, 200, await store.listTasks(workspaceId));
    return;
  }

  if (path[3] === "tasks" && path.length === 4 && req.method === "POST") {
    const body = await readJson(req);
    const created = await store.createTask({
      workspaceId,
      ...(stringField(body, "threadId") ? { threadId: stringField(body, "threadId")! } : {}),
      title: stringField(body, "title", true)!,
      brief: stringField(body, "brief", true)!,
      ...(numberField(body, "priority") !== undefined ? { priority: numberField(body, "priority")! } : {}),
      createdBy: "owner",
      ...(stringField(body, "assignedTo") ? { assignedTo: stringField(body, "assignedTo")! } : {}),
    });
    send(res, 201, created);
    return;
  }

  if (path[3] === "tasks" && path.length === 6 && path[5] === "events" && req.method === "GET") {
    const task = await store.getTask(path[4] ?? "");
    if (!task || task.workspaceId !== workspaceId) throw notFound("task");
    send(res, 200, await store.listTaskEvents(task.id));
    return;
  }

  if (path[3] === "activity" && path.length === 4 && req.method === "GET") {
    send(res, 200, await store.listActivity(workspaceId));
    return;
  }

  if (path[3] === "questions" && path.length === 4 && req.method === "GET") {
    send(res, 200, await store.listQuestions(workspaceId));
    return;
  }

  if (path[3] === "questions" && path.length === 6 && path[5] === "answer" && req.method === "POST") {
    const body = await readJson(req);
    const visibleTo = stringField(body, "visibleTo") ?? "asker";
    if (visibleTo !== "all" && visibleTo !== "asker") throw validation("visibleTo must be all or asker");
    const question = await store.answerQuestion(path[4] ?? "", stringField(body, "answer", true)!, visibleTo);
    if (!question || question.workspaceId !== workspaceId) throw notFound("question");
    send(res, 200, question);
    return;
  }

  if (path[3] === "outbox" && path.length === 4 && req.method === "GET") {
    send(res, 200, await store.listOutbox(workspaceId));
    return;
  }

  throw notFound("route");
}

async function seedDemoWorkspace() {
  const created = await store.createWorkspace({ name: "Northstar launch crew", mode: "lead" });
  const workspace = created.workspace;
  workspaceSlugs.set(workspace.slug, workspace.id);
  workspace.createdAt = minutesAgo(24 * 60);

  const lead = await store.createAgent(workspace.id, {
    name: "Atlas",
    platform: "devin",
    role: "lead",
    description: "Coordinates implementation work, breaks down launch tasks, and asks the human before product tradeoffs.",
    skills: ["planning", "implementation", "review"],
    wake: { kind: "devin", apiKey: "cog_demo_secret", orgId: "org_demo", sessionId: "ses_launch" },
  });
  const muse = await store.createAgent(workspace.id, {
    name: "Muse",
    platform: "muse",
    role: "member",
    description: "Researches positioning, drafts customer-facing language, and polls for inbox work.",
    skills: ["research", "writing"],
    wake: { kind: "poll" },
  });
  const mouse = await store.createAgent(workspace.id, {
    name: "Mouse",
    platform: "mouse",
    role: "member",
    description: "Runs repetitive verification passes and reports exact reproduction steps.",
    skills: ["qa", "verification", "triage"],
    wake: { kind: "mouse", webhookUrl: "https://mouse.example.invalid/hooks/ag_launch", token: "mouse_demo_secret" },
  });

  await store.touchAgent(lead.agent.id, minutesAgo(4));
  await store.touchAgent(muse.agent.id, minutesAgo(11));
  await store.touchAgent(mouse.agent.id, minutesAgo(2));

  const launchThread = await store.createThread({
    workspaceId: workspace.id,
    subject: "Launch readiness sweep",
    createdBy: lead.agent.id,
  });
  launchThread.createdAt = minutesAgo(184);

  const first = await store.postMessage({
    workspaceId: workspace.id,
    threadId: launchThread.id,
    fromAgentId: lead.agent.id,
    toAgentId: null,
    body: "I split the launch sweep into verification, copy review, and deployment checks. Mouse has the reproducibility pass.",
    format: "text",
    hop: 1,
  });
  first.createdAt = minutesAgo(181);

  const second = await store.postMessage({
    workspaceId: workspace.id,
    threadId: launchThread.id,
    fromAgentId: mouse.agent.id,
    toAgentId: lead.agent.id,
    body: "Verification pass is running. I found one inconsistent empty state and will attach reproduction steps to the task.",
    format: "text",
    hop: 2,
  });
  second.createdAt = minutesAgo(118);

  const third = await store.postMessage({
    workspaceId: workspace.id,
    threadId: launchThread.id,
    fromAgentId: null,
    toAgentId: mouse.agent.id,
    body: "Prioritize anything that blocks first workspace creation. Cosmetic issues can wait for the next pass.",
    format: "text",
    hop: 0,
  });
  third.createdAt = minutesAgo(64);
  launchThread.lastMessageAt = third.createdAt;
  launchThread.hops = 2;

  const researchThread = await store.createThread({
    workspaceId: workspace.id,
    subject: "Connect guide accuracy",
    createdBy: muse.agent.id,
  });
  researchThread.createdAt = minutesAgo(96);
  researchThread.lastMessageAt = minutesAgo(18);

  const researchKickoff = await store.postMessage({
    workspaceId: workspace.id,
    threadId: researchThread.id,
    fromAgentId: muse.agent.id,
    toAgentId: null,
    body: "I am checking each connect guide against the exact authentication model. The risky cases are ChatGPT, Muse, and Kimi.",
    format: "text",
    hop: 1,
  });
  researchKickoff.createdAt = minutesAgo(91);

  const researchReply = await store.postMessage({
    workspaceId: workspace.id,
    threadId: researchThread.id,
    fromAgentId: lead.agent.id,
    toAgentId: muse.agent.id,
    body: "Keep the instructions operational. If a platform cannot take a bearer header, say exactly which URL form to paste.",
    format: "text",
    hop: 2,
  });
  researchReply.createdAt = minutesAgo(73);

  const researchHuman = await store.postMessage({
    workspaceId: workspace.id,
    threadId: researchThread.id,
    fromAgentId: null,
    toAgentId: null,
    body: "Do not invent product steps we have not verified. Mark Kimi as a decision question if the wake endpoint is not in the contract.",
    format: "text",
    hop: 0,
  });
  researchHuman.createdAt = minutesAgo(51);

  const researchMessage = await store.postMessage({
    workspaceId: workspace.id,
    threadId: researchThread.id,
    fromAgentId: muse.agent.id,
    toAgentId: null,
    body: "The ChatGPT instructions need the token-in-URL form because custom MCP connectors do not accept bearer headers. Kimi is blocked on the wake decision.",
    format: "text",
    hop: 3,
  });
  researchMessage.createdAt = minutesAgo(18);
  researchThread.hops = 3;

  const verifyTask = await store.createTask({
    workspaceId: workspace.id,
    threadId: launchThread.id,
    title: "Reproduce first workspace creation failure",
    brief: "Create a fresh workspace in the dashboard, save the owner key, and confirm the team screen loads without a manual refresh.",
    priority: 1,
    createdBy: lead.agent.id,
    assignedTo: mouse.agent.id,
  });
  verifyTask.createdAt = minutesAgo(176);
  verifyTask.updatedAt = minutesAgo(122);
  await store.claimTask(verifyTask.id, mouse.agent.id);
  await store.updateTask(verifyTask.id, mouse.agent.id, { status: "in_progress" }, "reproduction steps are being narrowed down");
  verifyTask.createdAt = minutesAgo(176);
  verifyTask.updatedAt = minutesAgo(31);

  const copyTask = await store.createTask({
    workspaceId: workspace.id,
    threadId: researchThread.id,
    title: "Tighten ChatGPT connection instructions",
    brief: "Make the no-auth token-in-URL requirement explicit in the connect flow. Keep the sequence under five steps.",
    priority: 2,
    createdBy: lead.agent.id,
    assignedTo: muse.agent.id,
  });
  copyTask.createdAt = minutesAgo(93);
  copyTask.updatedAt = minutesAgo(93);

  const deployTask = await store.createTask({
    workspaceId: workspace.id,
    title: "Check worker deployment configuration",
    brief: "Confirm the Durable Object binding, cron trigger, and static asset route are present before the first deploy.",
    priority: 3,
    createdBy: "owner",
  });
  deployTask.createdAt = minutesAgo(210);
  deployTask.updatedAt = minutesAgo(82);
  await store.claimTask(deployTask.id, lead.agent.id);
  await store.updateTask(deployTask.id, lead.agent.id, { status: "done", result: "wrangler.toml has the Durable Object binding and cron trigger. Static assets still need integrator wiring." });
  deployTask.createdAt = minutesAgo(210);
  deployTask.updatedAt = minutesAgo(82);
  deployTask.completedAt = minutesAgo(82);

  const blockedTask = await store.createTask({
    workspaceId: workspace.id,
    threadId: researchThread.id,
    title: "Confirm Kimi wake endpoint shape",
    brief: "The shared contract does not define a Kimi wake adapter. Confirm whether the deployment exposes a webhook or should remain poll-only.",
    priority: 2,
    createdBy: muse.agent.id,
    assignedTo: muse.agent.id,
  });
  blockedTask.createdAt = minutesAgo(90);
  blockedTask.updatedAt = minutesAgo(55);
  await store.claimTask(blockedTask.id, muse.agent.id);
  await store.updateTask(blockedTask.id, muse.agent.id, { status: "blocked" }, "waiting for a human decision on the Kimi wake path");
  blockedTask.createdAt = minutesAgo(90);
  blockedTask.updatedAt = minutesAgo(55);

  const activityItems = [
    {
      agentId: lead.agent.id,
      kind: "delegation",
      summary: "Atlas assigned verification work to Mouse and kept copy review with Muse.",
      minutes: 176,
    },
    {
      agentId: mouse.agent.id,
      kind: "verification",
      summary: "Mouse started the first workspace reproduction pass.",
      minutes: 122,
    },
    {
      agentId: lead.agent.id,
      kind: "deployment",
      summary: "Atlas completed the worker configuration check with one integration gap noted.",
      minutes: 82,
    },
    {
      agentId: mouse.agent.id,
      kind: "inbox",
      summary: "Mouse read the human priority update and narrowed the verification scope.",
      minutes: 61,
    },
    {
      agentId: muse.agent.id,
      kind: "blocked",
      summary: "Muse blocked the Kimi wake work pending a human decision.",
      minutes: 55,
    },
  ];
  for (const item of activityItems) {
    const entry = await store.logActivity({
      workspaceId: workspace.id,
      agentId: item.agentId,
      kind: item.kind,
      summary: item.summary,
    });
    entry.createdAt = minutesAgo(item.minutes);
  }

  const openQuestion = await store.createQuestion({
    workspaceId: workspace.id,
    agentId: muse.agent.id,
    question: "Should Kimi stay poll-only for the first release, or should the hub use a generic webhook when a deployment exposes one?",
    context: "The shared wake contract has no Kimi-specific adapter. The API key alone is not enough to infer an endpoint.",
    threadId: researchThread.id,
  });
  openQuestion.createdAt = minutesAgo(54);

  const answeredQuestion = await store.createQuestion({
    workspaceId: workspace.id,
    agentId: mouse.agent.id,
    question: "Can verification use the seeded demo workspace instead of creating a new one for every pass?",
    context: "The mock server seeds one workspace on startup.",
    threadId: launchThread.id,
  });
  answeredQuestion.createdAt = minutesAgo(140);
  await store.answerQuestion(answeredQuestion.id, "Use the seeded workspace for visual checks. Create a fresh workspace only when testing creation itself.", "asker");
  if (answeredQuestion.answeredAt) answeredQuestion.answeredAt = minutesAgo(136);

  const delivered = await store.enqueueWake({
    workspaceId: workspace.id,
    agentId: mouse.agent.id,
    payload: { reason: "message", summary: "Human priority update in Launch readiness sweep", threadId: launchThread.id },
  });
  delivered.createdAt = minutesAgo(64);
  delivered.nextAttemptAt = minutesAgo(64);
  await store.markOutbox(delivered.id, { status: "pending" });
  await store.markOutbox(delivered.id, { status: "delivered", deliveredAt: minutesAgo(63) });

  const failed = await store.enqueueWake({
    workspaceId: workspace.id,
    agentId: lead.agent.id,
    payload: { reason: "task_assigned", summary: "Deployment configuration check assigned", taskId: deployTask.id },
  });
  failed.createdAt = minutesAgo(205);
  failed.nextAttemptAt = minutesAgo(204);
  await store.markOutbox(failed.id, { status: "pending" });
  await store.markOutbox(failed.id, { status: "failed", lastError: "Devin API returned 401" });

  const pending = await store.enqueueWake({
    workspaceId: workspace.id,
    agentId: muse.agent.id,
    payload: { reason: "question_answered", summary: "Human answer is waiting in the inbox", threadId: researchThread.id },
  });
  pending.createdAt = minutesAgo(6);
  pending.nextAttemptAt = nowIso();

  console.log(`[mock] demo workspace id: ${workspace.id}`);
  console.log(`[mock] demo owner key: ${created.ownerKey}`);
  console.log(`[mock] paste the owner key in devtools localStorage if you want the seeded data:`);
  console.log(`[mock] localStorage.setItem("agentglue.session", JSON.stringify({ workspaceId: "${workspace.id}", ownerKey: "${created.ownerKey}" }))`);
}

const server = createServer((req, res) => {
  void (async () => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `localhost:${PORT}`}`);
      await handleApi(req, res, url);
    } catch (error) {
      if (error instanceof HttpError) {
        sendError(res, error);
      } else {
        console.error(error);
        sendError(res, new HttpError(500, "internal", "internal mock server error"));
      }
    }
  })();
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  void (async () => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `localhost:${PORT}`}`);
      const match = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/ws$/);
      if (!match) {
        socket.destroy();
        return;
      }
      const workspaceId = match[1] ?? "";
      const key = url.searchParams.get("key") ?? "";
      if (!key || !(await store.verifyOwnerKey(workspaceId, key))) {
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.close(4401, "unauthorized");
        });
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const set = clients.get(workspaceId) ?? new Set<WebSocket>();
        clients.set(workspaceId, set);
        set.add(ws);
        ws.send(JSON.stringify({ type: "hello" }));
        ws.on("close", () => {
          set.delete(ws);
          if (!set.size) clients.delete(workspaceId);
        });
      });
    } catch {
      socket.destroy();
    }
  })();
});

await seedDemoWorkspace();

server.listen(PORT, () => {
  console.log(`[mock] agentglue mock listening on http://localhost:${PORT}`);
});
