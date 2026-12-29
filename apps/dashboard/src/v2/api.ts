// v2 dashboard data layer. Session cookies ride with credentials: "include";
// legacy owner-key sessions add an Authorization header. Both hit the same
// REST endpoints because the hub's tenant boundary accepts either principal.
// No secrets are kept in localStorage: the legacy key only exists for
// unmigrated workspaces and lives in memory plus the opt-in session storage
// of the v1 app.

export type CloudSession = {
  user: { id: string };
  workspaces: {
    id: string;
    name: string;
    mode: string;
    role: string;
    paused?: boolean;
    inventory?: { agents: number; active: number; live: number; offline: number; lastContact: string | null };
  }[];
  resumeTo: string | null; // "/w/:wid" path hint, never an auth decision
};

export type LegacyKey = { workspaceId: string; ownerKey: string } | null;

export type ConnectionStatus = {
  id: string;
  agentId: string;
  agentName: string;
  surface: string;
  state: string;
  requestedMode: string;
  verifiedMode: string | null;
  evidence: {
    label: string;
    detail: string;
    freshness: string | null;
    verification: "verified" | "unverified";
    reachability: "automatic" | "manual" | "unknown";
  } | null;
};

export type ApiProblem = { error: { code: string; message: string } };

export class V2ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}, legacyKey?: string | null): Promise<T> {
  const headers = new Headers(init.headers ?? {});
  if (legacyKey) headers.set("authorization", `Bearer ${legacyKey}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const res = await fetch(path, { ...init, headers, credentials: "include" });
  if (!res.ok) {
    let code = "error";
    let message = `request failed (${res.status})`;
    try {
      const body = (await res.json()) as ApiProblem;
      if (typeof body.error === "string") message = body.error;
      else {
        code = body.error.code ?? code;
        message = body.error.message ?? message;
      }
    } catch {
      // keep defaults
    }
    throw new V2ApiError(res.status, code, message);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export type CrewInvite = { link: string; package: string; expiresAt: number };
export const crewInvite = (wid: string, key: string | null) => request<CrewInvite>(`/api/v2/workspaces/${wid}/crew/invites`, { method: "POST" }, key);

export const connectorPackage = () => request<{ package: string }>("/crew/v1/package").then((r) => r.package);

export const v2 = {
  session: () => request<CloudSession>("/api/v2/session"),
  workspaces: () => request<{ workspaces: CloudSession["workspaces"] }>("/api/v2/workspaces"),
  createWorkspace: (name: string, mode: "peer" | "lead" = "peer") =>
    request<{ workspace: { id: string; name: string; mode: string } }>("/api/v2/workspaces", {
      method: "POST",
      body: JSON.stringify({ name, mode }),
    }),
  lastOpened: (wid: string) =>
    request(`/api/v2/workspaces/${wid}/last-opened`, { method: "PUT" }),
  updateWorkspace: (wid: string, patch: { name?: string; paused?: boolean; archived?: boolean; maxDelegationDepth?: number; maxConcurrentTasks?: number; maxRoomWritesPerMinute?: number; maxTasksPerDay?: number | null; maxTaskRuntimeHours?: number | null }) =>
    request<{ workspace: { id: string; name: string; mode: string; paused: boolean } }>(`/api/v2/workspaces/${wid}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  workspaceEvents: (wid: string, afterSeq = 0) =>
    request<{ events: { eventId: string; seq: number; roomId: string | null; roomName: string | null; type: string; actorKind: string | null; actorId: string | null; actorName: string | null; objectId: string | null; payload: Record<string, unknown>; at: string }[]; cursor: number }>(
      `/api/v2/workspaces/${wid}/events?afterSeq=${afterSeq}`,
    ),
  installs: (wid: string) => request<{ installs: import("./installMatch.js").Install[] }>(`/api/v2/workspaces/${wid}/connector-installs`),
  connections: (wid: string, key?: string | null) => request<{ connections: ConnectionStatus[] }>(`/api/v2/workspaces/${wid}/connections`, {}, key),
  probe: (wid: string, fromConnectionId: string, toConnectionId: string) =>
    request<{ probe: { id: string } }>(`/api/v2/workspaces/${wid}/probes`, {
      method: "POST",
      body: JSON.stringify({ fromConnectionId, toConnectionId }),
    }),
  createPairIntent: (wid: string, surface: string) =>
    request<{ intentId: string; code: string; expiresAt: string }>(`/api/v2/workspaces/${wid}/pair-intents`, {
      method: "POST",
      body: JSON.stringify({ surface }),
    }),
  pairIntent: (wid: string, id: string) =>
    request<{ intent: { id: string; state: string; surface: string; expires_at: string; agentName?: string | null } }>(`/api/v2/workspaces/${wid}/pair-intents/${id}`),
  logout: () => request("/api/v2/logout", { method: "POST" }),
  missions: (wid: string) =>
    request<{ missions: { id: string; goal: string; status: string; revision: number; createdAt: string; updatedAt: string }[] }>(`/api/v2/workspaces/${wid}/missions`),
  mission: (wid: string, mid: string) =>
    request<{
      mission: { id: string; goal: string; status: string; revision: number };
      steps: { key: string; title: string; status: string; attempt: number; policy: string; output: string; reason: string | null; outputId: string | null }[];
    }>(`/api/v2/workspaces/${wid}/missions/${mid}`),
  createMission: (wid: string, input: { goal: string; starter?: string; assigneeAgentId?: string; reviewerAgentId?: string }) =>
    request<{ mission: { id: string; status: string }; planPreview: unknown }>(`/api/v2/workspaces/${wid}/missions`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  startMission: (wid: string, mid: string) => request(`/api/v2/workspaces/${wid}/missions/${mid}/start`, { method: "POST" }),
  transferPreview: (wid: string, mid: string) =>
    request<{ goal: string; acceptedOutputs: { stepKey: string; outputId: string }[]; remaining: string[] }>(`/api/v2/workspaces/${wid}/missions/${mid}/transfer`),
  transfer: (wid: string, mid: string, destinationAgentId: string) =>
    request<{ packetId: string; taskId: string }>(`/api/v2/workspaces/${wid}/missions/${mid}/transfer`, { method: "POST", body: JSON.stringify({ destinationAgentId }) }),
  rerunMission: (wid: string, mid: string, stepKey?: string) =>
    request<{ ok: boolean; reused: number; rerunning: number }>(`/api/v2/workspaces/${wid}/missions/${mid}/rerun`, { method: "POST", body: JSON.stringify(stepKey ? { stepKey } : {}) }),
  decide: (wid: string, mid: string, input: { stepKey: string; approved: boolean; note?: string }) =>
    request(`/api/v2/workspaces/${wid}/missions/${mid}/decisions`, { method: "POST", body: JSON.stringify(input) }),
  preflight: (wid: string, input: { goal: string; starter?: string }) =>
    request<{ ready: boolean; blockers: { step: string | null; problem: string; fix: string }[]; routes: { step: string; agentName: string | null; reachability: string }[] }>(
      `/api/v2/workspaces/${wid}/preflight`,
      { method: "POST", body: JSON.stringify(input) },
    ),
  artifact: (wid: string, aid: string) =>
    request<{ artifact: { id: string; logicalKey: string; version: number; content: unknown; createdAt: string } }>(`/api/v2/workspaces/${wid}/artifacts/${aid}`),
  routines: (wid: string) =>
    request<{ routines: { id: string; goal: string; nextAt: string | null; paused: boolean; createdAt: string }[] }>(`/api/v2/workspaces/${wid}/routines`),
  saveRoutine: (wid: string, mid: string) => request<{ templateId: string }>(`/api/v2/workspaces/${wid}/missions/${mid}/template`, { method: "POST", body: "{}" }),
  runRoutine: (wid: string, tid: string) => request<{ missionId: string }>(`/api/v2/workspaces/${wid}/routines/${tid}/run`, { method: "POST", body: "{}" }),
  pauseRoutine: (wid: string, tid: string, paused: boolean) => request(`/api/v2/workspaces/${wid}/routines/${tid}/pause`, { method: "POST", body: JSON.stringify({ paused }) }),
  devices: (wid: string) =>
    request<{ devices: { id: string; agentId: string; hostname: string; pairedAt: string; revokedAt: string | null }[] }>(`/api/v2/workspaces/${wid}/devices`),
  revokeDevice: (wid: string, did: string) => request(`/api/v2/workspaces/${wid}/devices/${did}/revoke`, { method: "POST", body: "{}" }),
  memoryRules: (wid: string) =>
    request<{ rules: { id: string; rule: string; scope: string; expiresAt: string | null; createdAt: string }[] }>(`/api/v2/workspaces/${wid}/memory`),
  addMemoryRule: (wid: string, rule: string) => request<{ id: string }>(`/api/v2/workspaces/${wid}/memory`, { method: "POST", body: JSON.stringify({ rule }) }),
  deleteMemoryRule: (wid: string, rid: string) => request(`/api/v2/workspaces/${wid}/memory/${rid}`, { method: "DELETE" }),
  onboarding: (wid: string) =>
    request<{ onboarding: { flow_version: string; dismissed_at: string | null; completed_at: string | null } | null }>(
      `/api/v2/workspaces/${wid}/onboarding`,
    ),
  saveOnboarding: (wid: string, patch: { flowVersion?: string; dismissed?: boolean; completed?: boolean; pendingIntentId?: string | null }) =>
    request(`/api/v2/workspaces/${wid}/onboarding`, { method: "PATCH", body: JSON.stringify(patch) }),
  draft: (wid: string) => request<{ draft: { revision: number; body: string; updated_at: string | null } }>(`/api/v2/workspaces/${wid}/drafts/objective`),
  saveDraft: (wid: string, revision: number, body: string) =>
    request<{ revision: number; saved: boolean }>(`/api/v2/workspaces/${wid}/drafts/objective`, {
      method: "PUT",
      body: JSON.stringify({ revision, body }),
    }),
};

export type DeliveryMode = "live" | "push" | "scheduled" | "on_request" | "offline" | "needs_attention";

export type AgentDetail = {
  lifecycle: "active" | "paused" | "disconnected" | "removed";
  workspace: { id: string; name: string };
  connection: {
    state: string | null;
    surface: string | null;
    method: "oauth" | "pairing" | "manual" | null;
    installVerified: boolean;
    lastToolAt: string | null;
    verifiedAt: string | null;
    verifiedMode: string | null;
  };
  delivery: {
    mode: DeliveryMode;
    wakeKind: string;
    evidence: string[];
  };
};

export type AgentSummary = {
  id: string;
  name: string;
  platform: string;
  status: string;
  description?: string;
  role?: string;
  skills?: string[];
  lastSeenAt: string | null;
  detail?: AgentDetail;
};

export type LifecycleResult = {
  ok: boolean;
  state?: string;
  error?: string;
  effects: string[];
  affectedData?: { destroyed: string[]; preserved: string[] };
};

export type DeliveryTestResult = {
  id: string;
  route: string;
  state: "created" | "pushed" | "acknowledged" | "expired" | "failed" | "no_route";
  error?: string | null;
  upgrade?: string;
  stages: { createdToPushedMs?: number; pushedToAckMs?: number; totalMs?: number };
};

// legacy workspace data endpoints, shared by both auth modes
export const legacy = {
  workspace: (wid: string, key?: string | null) => request<{ id: string; name: string; mode: string; status: string }>(`/api/workspaces/${wid}`, {}, key),
  agents: (wid: string, key?: string | null) =>
    request<AgentSummary[]>(`/api/workspaces/${wid}/agents`, {}, key),
  threads: (wid: string, key?: string | null) =>
    request<{ id: string; subject: string; createdAt: string }[]>(`/api/workspaces/${wid}/threads`, {}, key),
  tasks: (wid: string, key?: string | null) =>
    request<{ id: string; title: string; status: string; assignedTo: string | null; createdAt: string }[]>(`/api/workspaces/${wid}/tasks`, {}, key),
  activity: (wid: string, key?: string | null) =>
    request<{ id: string; kind: string; summary: string; createdAt: string }[]>(`/api/workspaces/${wid}/activity`, {}, key),
  questions: (wid: string, key?: string | null) =>
    request<{ id: string; question: string; status: string; answer: string | null; createdAt: string }[]>(
      `/api/workspaces/${wid}/questions`,
      {},
      key,
    ),
  answerQuestion: (wid: string, id: string, answer: string, key?: string | null) =>
    request(`/api/workspaces/${wid}/questions/${id}/answer`, { method: "POST", body: JSON.stringify({ answer }) }, key),
  createAgent: (wid: string, input: { name: string; platform: string; wake: { kind: string } }, key?: string | null) =>
    request<{ agent: { id: string; name: string }; token: string; mcpUrl: string }>(`/api/workspaces/${wid}/agents`, { method: "POST", body: JSON.stringify(input) }, key),
  rotateAgentToken: (wid: string, agentId: string, key?: string | null) =>
    request<{ token: string }>(`/api/workspaces/${wid}/agents/${agentId}/rotate-token`, { method: "POST" }, key),
  updateAgent: (wid: string, agentId: string, patch: { name?: string; description?: string; role?: string; skills?: string[] }, key?: string | null) =>
    request(`/api/workspaces/${wid}/agents/${agentId}`, { method: "PATCH", body: JSON.stringify(patch) }, key),
  agentLifecycle: (wid: string, agentId: string, action: "pause" | "resume" | "disconnect" | "remove", key?: string | null) =>
    request<LifecycleResult>(`/api/workspaces/${wid}/agents/${agentId}/${action}`, { method: "POST", body: JSON.stringify({}) }, key),
  reconnectAgent: (wid: string, agentId: string, key?: string | null) =>
    request<LifecycleResult & { token?: string }>(`/api/workspaces/${wid}/agents/${agentId}/reconnect`, { method: "POST", body: JSON.stringify({}) }, key),
  deleteAgent: (wid: string, agentId: string, key?: string | null) =>
    request<LifecycleResult>(`/api/workspaces/${wid}/agents/${agentId}`, { method: "DELETE", body: JSON.stringify({ confirm: true }) }, key),
  testDelivery: (wid: string, agentId: string, key?: string | null) =>
    request<DeliveryTestResult>(`/api/workspaces/${wid}/agents/${agentId}/test-delivery`, { method: "POST", body: JSON.stringify({}) }, key),
  deliveryTestStatus: (wid: string, agentId: string, testId: string, key?: string | null) =>
    request<DeliveryTestResult>(`/api/workspaces/${wid}/agents/${agentId}/test-delivery/${testId}`, {}, key),
  postObjective: (wid: string, input: { subject: string; body: string; toAgentId?: string }, key?: string | null) =>
    request<{ thread: { id: string } }>(`/api/workspaces/${wid}/messages`, { method: "POST", body: JSON.stringify(input) }, key),

  rooms: (wid: string, key?: string | null) =>
    request<{ rooms: RoomSummary[] }>(`/api/workspaces/${wid}/rooms`, {}, key),
  createRoom: (wid: string, input: { name: string; goal: string; constraints?: string[] }, key?: string | null) =>
    request<{ roomId: string; name: string }>(`/api/workspaces/${wid}/rooms`, { method: "POST", body: JSON.stringify(input) }, key),
  room: (wid: string, roomId: string, key?: string | null) =>
    request<RoomDetail>(`/api/workspaces/${wid}/rooms/${roomId}`, {}, key),
  roomChanges: (wid: string, roomId: string, sinceSeq: number, key?: string | null) =>
    request<{ entries: RoomChangeEntry[]; cursor: number }>(`/api/workspaces/${wid}/rooms/${roomId}/changes?since=${sinceSeq}`, {}, key),
  postRoomObject: (wid: string, roomId: string, input: { kind: string; body: string; data?: Record<string, unknown> }, key?: string | null) =>
    request<{ objectId: string; revision: number }>(`/api/workspaces/${wid}/rooms/${roomId}/objects`, { method: "POST", body: JSON.stringify(input) }, key),
};

export interface RoomSummary {
  roomId: string;
  name: string;
  goal: string;
  status: string;
  seq: number;
  revision: number;
  createdAt: string;
  participants: { kind: string; role: string }[];
}

export interface BoardObject {
  objectId: string;
  kind: string;
  body: string;
  revision: number;
  status: string;
  authorKind: string;
  authorId: string;
  createdAt: string;
  updatedAt: string;
  data: Record<string, unknown>;
  edges: { rel: string; fromObject?: string; toObject: string; retracted?: boolean }[];
}

export interface RoomDetail {
  roomId: string;
  name: string;
  goal: string;
  status: string;
  seq: number;
  revision: number;
  createdAt: string;
  objects: BoardObject[];
  participants: { kind: string; id: string; role: string; name?: string }[];
}

export interface RoomChangeEntry {
  seq: number;
  kind: string;
  objectId: string | null;
  body: string;
  authorKind: string;
  status: string;
  at: string;
}
