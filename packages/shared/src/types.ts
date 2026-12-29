export type WorkspaceMode = "lead" | "peer";
export type AgentRole = "lead" | "member";
export type AgentStatus = "active" | "paused";
export type TaskStatus = "open" | "claimed" | "in_progress" | "blocked" | "done" | "cancelled";
export type OutboxStatus = "pending" | "delivered" | "failed" | "skipped";
export type QuestionStatus = "open" | "answered";

// Wake configs. Secrets live here because they are only usable inside the hub's
// own database; they are never returned by the REST API or MCP tools.
// Use `publicWake` to strip secrets before serializing.
export type WakeConfig =
  | { kind: "devin"; apiKey: string; orgId: string; sessionId?: string }
  | { kind: "openai_workspace"; accessToken: string; agentId: string; conversationKey?: string }
  | { kind: "mouse"; webhookUrl: string; token: string }
  | { kind: "manus"; apiKey: string; taskId?: string }
  | { kind: "claude"; token: string; routineId: string }
  | { kind: "kimi"; apiKey: string; sessionId: string }
  | { kind: "xai"; apiKey: string; model?: string }
  | { kind: "webhook"; url: string; signingSecret: string; headers?: Record<string, string> }
  | { kind: "poll" };

export type WakeKind = WakeConfig["kind"];

export const WAKE_KINDS: WakeKind[] = [
  "devin",
  "openai_workspace",
  "mouse",
  "manus",
  "claude",
  "kimi",
  "xai",
  "webhook",
  "poll",
];

// What the dashboard is allowed to see: same shape, secrets removed.
export type PublicWakeConfig =
  | { kind: "devin"; orgId: string; sessionId?: string; hasApiKey: boolean }
  | { kind: "openai_workspace"; agentId: string; conversationKey?: string; hasAccessToken: boolean }
  | { kind: "mouse"; webhookUrl: string; hasToken: boolean }
  | { kind: "manus"; taskId?: string; hasApiKey: boolean }
  | { kind: "claude"; routineId: string; hasToken: boolean }
  | { kind: "kimi"; sessionId: string; hasApiKey: boolean }
  | { kind: "xai"; model?: string; hasApiKey: boolean }
  | { kind: "webhook"; url: string; hasSigningSecret: boolean; headers?: Record<string, string> }
  | { kind: "poll" };

export function publicWake(wake: WakeConfig): PublicWakeConfig {
  switch (wake.kind) {
    case "devin": {
      const out: PublicWakeConfig = { kind: "devin", orgId: wake.orgId, hasApiKey: Boolean(wake.apiKey) };
      if (wake.sessionId !== undefined) out.sessionId = wake.sessionId;
      return out;
    }
    case "openai_workspace": {
      const out: PublicWakeConfig = { kind: "openai_workspace", agentId: wake.agentId, hasAccessToken: Boolean(wake.accessToken) };
      if (wake.conversationKey !== undefined) out.conversationKey = wake.conversationKey;
      return out;
    }
    case "mouse":
      return { kind: "mouse", webhookUrl: wake.webhookUrl, hasToken: Boolean(wake.token) };
    case "manus": {
      const out: PublicWakeConfig = { kind: "manus", hasApiKey: Boolean(wake.apiKey) };
      if (wake.taskId !== undefined) out.taskId = wake.taskId;
      return out;
    }
    case "claude":
      return { kind: "claude", routineId: wake.routineId, hasToken: Boolean(wake.token) };
    case "kimi":
      return { kind: "kimi", sessionId: wake.sessionId, hasApiKey: Boolean(wake.apiKey) };
    case "xai": {
      const out: PublicWakeConfig = { kind: "xai", hasApiKey: Boolean(wake.apiKey) };
      if (wake.model !== undefined) out.model = wake.model;
      return out;
    }
    case "webhook": {
      const out: PublicWakeConfig = { kind: "webhook", url: wake.url, hasSigningSecret: Boolean(wake.signingSecret) };
      if (wake.headers !== undefined) out.headers = wake.headers;
      return out;
    }
    case "poll":
      return { kind: "poll" };
  }
}

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  mode: WorkspaceMode;
  hopLimit: number;
  paused: boolean;
  createdAt: string;
  archived?: boolean;
  archivedAt?: string | null;
  maxDelegationDepth?: number;
  maxConcurrentTasks?: number;
  maxRoomWritesPerMinute?: number;
  maxTasksPerDay?: number | null;
  maxTaskRuntimeHours?: number | null;
}

export interface Agent {
  id: string;
  workspaceId: string;
  name: string;
  platform: string;
  role: AgentRole;
  description: string;
  skills: string[];
  status: AgentStatus;
  wake: WakeConfig;
  readCursor: string | null;
  lastSeenAt: string | null;
  createdAt: string;
}

export type PublicAgent = Omit<Agent, "wake"> & { wake: PublicWakeConfig };

export function publicAgent(agent: Agent): PublicAgent {
  return { ...agent, wake: publicWake(agent.wake) };
}

export interface Thread {
  id: string;
  workspaceId: string;
  subject: string;
  createdBy: string;
  taskId: string | null;
  hops: number;
  createdAt: string;
  lastMessageAt: string;
}

export interface Message {
  id: string;
  workspaceId: string;
  threadId: string;
  fromAgentId: string | null; // null means the human owner
  toAgentId: string | null; // null means everyone on the thread
  body: string;
  format: "markdown" | "text";
  hop: number;
  createdAt: string;
}

export interface Task {
  id: string;
  workspaceId: string;
  threadId: string | null;
  title: string;
  brief: string;
  status: TaskStatus;
  priority: number;
  createdBy: string;
  assignedTo: string | null;
  claimedBy: string | null;
  result: string | null;
  hopCount: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface TaskEvent {
  id: string;
  taskId: string;
  agentId: string | null;
  type: "created" | "claimed" | "note" | "status" | "completed" | "cancelled";
  note: string | null;
  createdAt: string;
}

export interface ActivityEntry {
  id: string;
  workspaceId: string;
  agentId: string | null;
  kind: string;
  summary: string;
  refType: "thread" | "message" | "task" | "agent" | "question" | null;
  refId: string | null;
  createdAt: string;
}

export interface OutboxRow {
  id: string;
  workspaceId: string;
  agentId: string;
  event: "inbox_nudge";
  payload: string; // JSON of InboxNudgePayload
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface InboxNudgePayload {
  reason: "message" | "task_assigned" | "task_claimed_elsewhere" | "question_answered" | "crew";
  summary: string;
  threadId?: string;
  taskId?: string;
}

export interface HumanQuestion {
  id: string;
  workspaceId: string;
  agentId: string;
  question: string;
  context: string | null;
  threadId: string | null;
  status: QuestionStatus;
  answer: string | null;
  answerVisibleTo: "all" | "asker";
  createdAt: string;
  answeredAt: string | null;
}

// Events pushed to the dashboard live feed (WorkspaceFeed Durable Object).
export type FeedEvent =
  | { type: "message"; workspaceId: string; data: Message }
  | { type: "thread"; workspaceId: string; data: Thread }
  | { type: "task"; workspaceId: string; data: Task }
  | { type: "activity"; workspaceId: string; data: ActivityEntry }
  | { type: "agent"; workspaceId: string; data: PublicAgent }
  | { type: "question"; workspaceId: string; data: HumanQuestion }
  | { type: "wake"; workspaceId: string; data: { agentId: string; status: OutboxStatus; error?: string } }
  | { type: "workspace"; workspaceId: string; data: Workspace };

// REST shapes
export interface CreateWorkspaceInput {
  name: string;
  mode?: WorkspaceMode;
}

export interface CreateWorkspaceResult {
  workspace: Workspace;
  ownerKey: string;
}

export interface CreateAgentInput {
  name: string;
  platform: string;
  role?: AgentRole;
  description?: string;
  skills?: string[];
  wake?: WakeConfig;
}

export interface CreateAgentResult {
  agent: PublicAgent;
  token: string;
  mcpUrl: string;
}
