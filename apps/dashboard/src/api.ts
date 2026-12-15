import type {
  ActivityEntry,
  Agent,
  CreateAgentInput,
  CreateAgentResult,
  CreateWorkspaceResult,
  HumanQuestion,
  Message,
  OutboxRow,
  PublicAgent,
  Task,
  TaskEvent,
  Thread,
  Workspace,
} from "@agentglue/shared";

export interface DashboardSession {
  workspaceId: string;
  ownerKey: string;
}

export interface ApiErrorShape {
  error: {
    code: string;
    message: string;
  };
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(path: string, init: RequestInit = {}, ownerKey?: string): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type") && init.body) headers.set("content-type", "application/json");
  if (ownerKey) headers.set("authorization", `Bearer ${ownerKey}`);

  let response: Response;
  try {
    response = await fetch(path, { ...init, headers });
  } catch {
    throw new ApiError(0, "network", "the hub could not be reached");
  }

  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }

  if (!response.ok) {
    const shaped = body as ApiErrorShape | null;
    throw new ApiError(
      response.status,
      shaped?.error?.code ?? "internal",
      shaped?.error?.message ?? `request failed with status ${response.status}`,
    );
  }
  return body as T;
}

function json(method: string, value: unknown): RequestInit {
  return { method, body: JSON.stringify(value ?? {}) };
}

export const api = {
  createWorkspace(input: { name: string }): Promise<CreateWorkspaceResult> {
    return request<CreateWorkspaceResult>("/api/workspaces", json("POST", input));
  },
  getWorkspace(session: DashboardSession): Promise<Workspace> {
    return request<Workspace>(`/api/workspaces/${session.workspaceId}`, {}, session.ownerKey);
  },
  updateWorkspace(session: DashboardSession, patch: Partial<Pick<Workspace, "name" | "mode" | "hopLimit" | "paused">>): Promise<Workspace> {
    return request<Workspace>(`/api/workspaces/${session.workspaceId}`, json("PATCH", patch), session.ownerKey);
  },
  async deleteWorkspace(session: DashboardSession): Promise<void> {
    await request<unknown>(`/api/workspaces/${session.workspaceId}`, { method: "DELETE" }, session.ownerKey);
  },
  listAgents(session: DashboardSession): Promise<PublicAgent[]> {
    return request<PublicAgent[]>(`/api/workspaces/${session.workspaceId}/agents`, {}, session.ownerKey);
  },
  createAgent(session: DashboardSession, input: CreateAgentInput): Promise<CreateAgentResult> {
    return request<CreateAgentResult>(`/api/workspaces/${session.workspaceId}/agents`, json("POST", input), session.ownerKey);
  },
  updateAgent(session: DashboardSession, agentId: string, patch: Partial<Pick<Agent, "name" | "description" | "skills" | "role" | "status" | "wake">>): Promise<PublicAgent> {
    return request<PublicAgent>(`/api/workspaces/${session.workspaceId}/agents/${agentId}`, json("PATCH", patch), session.ownerKey);
  },
  rotateAgentToken(session: DashboardSession, agentId: string): Promise<{ token: string; mcpUrl?: string }> {
    return request<{ token: string; mcpUrl?: string }>(`/api/workspaces/${session.workspaceId}/agents/${agentId}/rotate-token`, json("POST", {}), session.ownerKey);
  },
  testWake(session: DashboardSession, agentId: string): Promise<{ ok: boolean; error?: string }> {
    return request<{ ok: boolean; error?: string }>(`/api/workspaces/${session.workspaceId}/agents/${agentId}/test-wake`, json("POST", {}), session.ownerKey);
  },
  listThreads(session: DashboardSession): Promise<Thread[]> {
    return request<Thread[]>(`/api/workspaces/${session.workspaceId}/threads`, {}, session.ownerKey);
  },
  listMessages(session: DashboardSession, threadId: string): Promise<Message[]> {
    return request<Message[]>(`/api/workspaces/${session.workspaceId}/threads/${threadId}/messages`, {}, session.ownerKey);
  },
  postMessage(session: DashboardSession, input: { threadId?: string; subject?: string; toAgentId?: string | null; body: string; format?: "markdown" | "text" }): Promise<Message> {
    return request<Message>(`/api/workspaces/${session.workspaceId}/messages`, json("POST", input), session.ownerKey);
  },
  listTasks(session: DashboardSession): Promise<Task[]> {
    return request<Task[]>(`/api/workspaces/${session.workspaceId}/tasks`, {}, session.ownerKey);
  },
  createTask(session: DashboardSession, input: { title: string; brief: string; priority?: number; assignedTo?: string; threadId?: string }): Promise<Task> {
    return request<Task>(`/api/workspaces/${session.workspaceId}/tasks`, json("POST", input), session.ownerKey);
  },
  listTaskEvents(session: DashboardSession, taskId: string): Promise<TaskEvent[]> {
    return request<TaskEvent[]>(`/api/workspaces/${session.workspaceId}/tasks/${taskId}/events`, {}, session.ownerKey);
  },
  listActivity(session: DashboardSession): Promise<ActivityEntry[]> {
    return request<ActivityEntry[]>(`/api/workspaces/${session.workspaceId}/activity`, {}, session.ownerKey);
  },
  listQuestions(session: DashboardSession): Promise<HumanQuestion[]> {
    return request<HumanQuestion[]>(`/api/workspaces/${session.workspaceId}/questions`, {}, session.ownerKey);
  },
  answerQuestion(session: DashboardSession, questionId: string, input: { answer: string; visibleTo: "all" | "asker" }): Promise<HumanQuestion> {
    return request<HumanQuestion>(`/api/workspaces/${session.workspaceId}/questions/${questionId}/answer`, json("POST", input), session.ownerKey);
  },
  listOutbox(session: DashboardSession): Promise<OutboxRow[]> {
    return request<OutboxRow[]>(`/api/workspaces/${session.workspaceId}/outbox`, {}, session.ownerKey);
  },
};
