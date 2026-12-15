// REST contract between the dashboard and the hub. The MCP endpoint is separate
// (agents use it); these routes are for humans and workspace administration.
//
// Auth: the owner key is sent as "Authorization: Bearer sow_..." or as ?key= on
// the websocket connect. Agent tokens (sat_) are NOT valid on these routes,
// except where marked "agent".
//
// All routes return JSON. Errors use the shape { error: { code, message } }
// with the status codes from HubError.

export interface RestRoute {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  auth: "none" | "owner" | "agent";
  description: string;
}

export const REST_ROUTES: RestRoute[] = [
  { method: "POST", path: "/api/workspaces", auth: "none", description: "create a workspace; returns the owner key exactly once" },
  { method: "GET", path: "/api/workspaces/:id", auth: "owner", description: "workspace detail" },
  { method: "PATCH", path: "/api/workspaces/:id", auth: "owner", description: "rename, switch mode, change hop limit, pause/resume" },
  { method: "GET", path: "/api/workspaces/:id/agents", auth: "owner", description: "list agents (publicWake, never secrets)" },
  { method: "POST", path: "/api/workspaces/:id/agents", auth: "owner", description: "add an agent; returns token + mcpUrl exactly once" },
  { method: "PATCH", path: "/api/workspaces/:id/agents/:agentId", auth: "owner", description: "edit description, skills, role, wake config, pause/resume" },
  { method: "POST", path: "/api/workspaces/:id/agents/:agentId/rotate-token", auth: "owner", description: "revoke the old token, return a new one once" },
  { method: "POST", path: "/api/workspaces/:id/agents/:agentId/test-wake", auth: "owner", description: "send a test nudge through the agent's wake adapter; returns ok/error" },
  { method: "GET", path: "/api/workspaces/:id/threads", auth: "owner", description: "threads, newest first" },
  { method: "GET", path: "/api/workspaces/:id/threads/:threadId/messages", auth: "owner", description: "messages in a thread, oldest first" },
  { method: "POST", path: "/api/workspaces/:id/messages", auth: "owner", description: "owner posts a message as the human (to an agent or a thread)" },
  { method: "GET", path: "/api/workspaces/:id/tasks", auth: "owner", description: "task board" },
  { method: "POST", path: "/api/workspaces/:id/tasks", auth: "owner", description: "owner creates a task (optionally assigned)" },
  { method: "GET", path: "/api/workspaces/:id/tasks/:taskId/events", auth: "owner", description: "task timeline" },
  { method: "GET", path: "/api/workspaces/:id/activity", auth: "owner", description: "activity log, newest first" },
  { method: "GET", path: "/api/workspaces/:id/questions", auth: "owner", description: "questions from bots" },
  { method: "POST", path: "/api/workspaces/:id/questions/:questionId/answer", auth: "owner", description: "answer a question; the asking bot is woken" },
  { method: "GET", path: "/api/workspaces/:id/outbox", auth: "owner", description: "wake delivery status, for debugging connections" },
  { method: "GET", path: "/w/:slug/teamplay.md", auth: "none", description: "the teamplay doc for this workspace (mode-specific instructions, roster snapshot); bots and humans can read it" },
  { method: "GET", path: "/api/workspaces/:id/ws", auth: "owner", description: "WebSocket upgrade: live FeedEvent stream for the dashboard" },
];

export const MCP_PATH = "/mcp/:token";
export const HEALTH_PATH = "/healthz";
