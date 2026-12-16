// Admin API client. Every call carries the owner session cookie; the hub
// answers 404 for non-admins, which the shell treats as a gate.

export interface AdminOverview {
  stats: {
    users: { total: number; today: number; week: number; month: number; inRange: number };
    periods: { today: string; week: string; month: string };
    range: { from: string; to: string; days: number };
    activity: { dau: number; wau: number; mau: number };
    growth: { day: string; count: number }[];
    workspaces: number;
    agents: number;
    platforms: { platform: string; count: number }[];
    messages: number;
    missions: { created: number; completed: number };
    connection: { rate: number; connected: number; total: number };
    activation: { rate: number; activated: number; total: number };
    retention: { rate: number; retained: number; eligible: number };
  };
  funnel: { steps: { step: string; count: number }[]; visitors: { total: number; linked: number } };
  onboarding: { onboarding: Record<string, number>; connectionFailures: { platform: string; count: number }[] };
}

export interface AdminUserRow {
  id: string;
  email: string | null;
  full_name: string | null;
  picture: string | null;
  provider: string | null;
  created_at: string;
  last_login_at: string | null;
  last_active_at: string | null;
  status: string;
  email_verified: number;
  workspace_count: number;
  agent_count: number;
}

export interface AdminUserDetail {
  owner: {
    id: string;
    email: string | null;
    full_name: string | null;
    picture: string | null;
    provider: string | null;
    created_at: string;
    last_login_at: string | null;
    last_active_at: string | null;
    status: string;
    email_verified: number;
    referrer: string | null;
    utm: Record<string, string> | null;
    suspended_at: string | null;
    suspension_reason: string | null;
  };
  workspaces: { id: string; name: string; mode: string; joined_at: string; agents: number; missions: number; missions_completed: number }[];
  platforms: { platform: string; count: number }[];
  onboarding: { workspaceId: string; dismissedAt: string | null; completedAt: string | null }[];
  recentEvents: { event: string; at: string }[];
}

export interface AuditEntry {
  id: string;
  action: string;
  at: string;
  admin: string | null;
  target: string | null;
  detail: Record<string, unknown> | null;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/admin${path}`, { credentials: "include", ...init });
  if (!res.ok) throw new Error(`${res.status}`);
  return (await res.json()) as T;
}

export const adminApi = {
  session: () => req<{ admin: { email: string } }>("/session"),
  overview: (range?: { from?: string; to?: string }) => {
    const q = new URLSearchParams();
    if (range?.from) q.set("from", range.from);
    if (range?.to) q.set("to", range.to);
    const suffix = q.size ? `?${q}` : "";
    return req<AdminOverview>(`/overview${suffix}`);
  },
  users: (params: { search?: string; status?: string; sort?: string; dir?: string; limit?: number; offset?: number }) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) q.set(key, String(value));
    return req<{ users: AdminUserRow[]; total: number }>(`/users?${q}`);
  },
  user: (id: string) => req<AdminUserDetail>(`/users/${id}`),
  suspend: (id: string, reason: string) => req(`/users/${id}/suspend`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason }) }),
  reactivate: (id: string) => req(`/users/${id}/reactivate`, { method: "POST" }),
  audit: () => req<{ entries: AuditEntry[] }>("/audit"),
};
