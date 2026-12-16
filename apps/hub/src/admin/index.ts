// Platform administration. Server-side authorization only: the admin set is
// the ADMIN_EMAILS environment variable, matched against verified provider
// email. No endpoint here ever returns credentials, tokens, message bodies,
// artifact contents or conversation text. Counts and timestamps only.

import { randomBytes } from "node:crypto";

export interface AdminIdentity {
  ownerId: string;
  email: string;
}

// Admin authorization is exact-match on verified email against the
// environment allowlist. Unverified emails never match, even if the string
// is right: verification is part of the credential.
export async function requireAdmin(db: D1Database, env: { ADMIN_EMAILS?: string }, ownerId: string): Promise<AdminIdentity | null> {
  const allowlist = (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowlist.length === 0) return null;
  const row = await db.prepare("SELECT email, email_verified, status FROM owners WHERE id = ?").bind(ownerId).first<{ email: string | null; email_verified: number; status: string }>();
  if (!row?.email || !row.email_verified) return null;
  if (row.status !== "active") return null;
  if (!allowlist.includes(row.email.toLowerCase())) return null;
  return { ownerId, email: row.email };
}

export async function auditAdmin(db: D1Database, input: { adminOwnerId: string; action: string; targetOwnerId?: string; detail?: Record<string, unknown> }): Promise<void> {
  await db
    .prepare("INSERT INTO admin_audit (id, admin_owner_id, action, target_owner_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(`aa_${randomBytes(10).toString("hex")}`, input.adminOwnerId, input.action, input.targetOwnerId ?? null, input.detail ? JSON.stringify(input.detail) : null, new Date().toISOString())
    .run();
}

function isoDay(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 86400_000).toISOString();
}

// Overview statistics. Everything derives from live tables; where a metric
// cannot be honestly computed yet it returns zero rather than a fabrication.
export async function overviewStats(db: D1Database): Promise<Record<string, unknown>> {
  const q = async (sql: string, ...args: string[]) => {
    const row = await db.prepare(sql).bind(...args).first<{ n: number }>();
    return row?.n ?? 0;
  };
  const day = isoDay(1);
  const week = isoDay(7);
  const month = isoDay(30);

  const totalUsers = await q("SELECT COUNT(*) as n FROM owners");
  const signupsToday = await q("SELECT COUNT(*) as n FROM owners WHERE created_at > ?", isoDay(0).slice(0, 10) + "T00:00:00.000Z");
  const signupsWeek = await q("SELECT COUNT(*) as n FROM owners WHERE created_at > ?", week);
  const signupsMonth = await q("SELECT COUNT(*) as n FROM owners WHERE created_at > ?", month);

  // activity: owners whose last_active falls inside the window. DAU/WAU/MAU
  // are distinct active accounts, not sessions or requests.
  const dau = await q("SELECT COUNT(*) as n FROM owners WHERE last_active_at > ?", day);
  const wau = await q("SELECT COUNT(*) as n FROM owners WHERE last_active_at > ?", week);
  const mau = await q("SELECT COUNT(*) as n FROM owners WHERE last_active_at > ?", month);

  const totalWorkspaces = await q("SELECT COUNT(*) as n FROM workspaces");
  const totalAgents = await q("SELECT COUNT(*) as n FROM agents");
  const totalMessages = await q("SELECT COUNT(*) as n FROM messages");
  const missionsCreated = await q("SELECT COUNT(*) as n FROM missions");
  const missionsCompleted = await q("SELECT COUNT(*) as n FROM missions WHERE status = 'accepted'");

  // growth: signups per day for the trailing 30 days, zero-filled
  const growthRows = await db
    .prepare("SELECT substr(created_at, 1, 10) as day, COUNT(*) as n FROM owners WHERE created_at > ? GROUP BY day ORDER BY day ASC")
    .bind(month)
    .all<{ day: string; n: number }>();
  const byDay = new Map((growthRows.results ?? []).map((r) => [r.day, r.n]));
  const growth: { day: string; count: number }[] = [];
  for (let i = 29; i >= 0; i--) {
    const day = isoDay(i).slice(0, 10);
    growth.push({ day, count: byDay.get(day) ?? 0 });
  }

  // platform popularity across connected agents
  const platformRows = await db.prepare("SELECT platform, COUNT(*) as n FROM agents GROUP BY platform ORDER BY n DESC LIMIT 12").all<{ platform: string; n: number }>();

  // activation: owners who connected at least one agent. retention: owners
  // active in the last week whose account is older than a week.
  const activated = await q("SELECT COUNT(DISTINCT m.owner_id) as n FROM memberships m JOIN agents a ON a.workspace_id = m.workspace_id");
  const retained = await q("SELECT COUNT(*) as n FROM owners WHERE created_at < ? AND last_active_at > ?", week, week);
  const weekOld = await q("SELECT COUNT(*) as n FROM owners WHERE created_at < ?", week);

  return {
    users: { total: totalUsers, today: signupsToday, week: signupsWeek, month: signupsMonth },
    activity: { dau, wau, mau },
    growth,
    workspaces: totalWorkspaces,
    agents: totalAgents,
    platforms: (platformRows.results ?? []).map((r) => ({ platform: r.platform, count: r.n })),
    messages: totalMessages,
    missions: { created: missionsCreated, completed: missionsCompleted },
    activation: { rate: totalUsers ? activated / totalUsers : 0, activated, total: totalUsers },
    retention: { rate: weekOld ? retained / weekOld : 0, retained, eligible: weekOld },
  };
}

// The conversion funnel, computed from analytics events. Each step counts
// distinct owners (or visitors for the landing step); a step with no
// instrumentation yet simply reports zero rather than inventing progress.
export async function funnelStats(db: D1Database): Promise<{ step: string; count: number }[]> {
  const count = async (event: string, distinct: "owner_id" | "visitor_id") => {
    const row = await db.prepare(`SELECT COUNT(DISTINCT ${distinct}) as n FROM analytics_events WHERE event = ?`).bind(event).first<{ n: number }>();
    return row?.n ?? 0;
  };
  const landing = await count("landing_visit", "visitor_id");
  const signup = await count("signup", "owner_id");
  const firstAgentRow = await db.prepare("SELECT COUNT(DISTINCT owner_id) as n FROM analytics_events WHERE event = 'agent_connected' AND json_extract(meta_json, '$.ordinal') = 1").first<{ n: number }>();
  const secondAgentRow = await db.prepare("SELECT COUNT(DISTINCT owner_id) as n FROM analytics_events WHERE event = 'agent_connected' AND json_extract(meta_json, '$.ordinal') >= 2").first<{ n: number }>();
  const a2a = await count("first_a2a", "owner_id");
  const mission = await count("mission_completed", "owner_id");
  // returning active: owners with a login event at least a day after signup
  const returning = await db
    .prepare(
      `SELECT COUNT(DISTINCT e.owner_id) as n FROM analytics_events e JOIN owners o ON o.id = e.owner_id
       WHERE e.event = 'login' AND e.created_at > datetime(o.created_at, '+1 day')`,
    )
    .first<{ n: number }>();
  return [
    { step: "Landing page visit", count: landing },
    { step: "Signup", count: signup },
    { step: "First agent connected", count: firstAgentRow?.n ?? 0 },
    { step: "Second agent connected", count: secondAgentRow?.n ?? 0 },
    { step: "First agent-to-agent communication", count: a2a },
    { step: "First completed mission", count: mission },
    { step: "Returning active user", count: returning?.n ?? 0 },
  ];
}

// User directory rows. Counts only, no content.
export async function listUsers(
  db: D1Database,
  input: { search?: string; status?: string; sort?: string; dir?: "asc" | "desc"; limit: number; offset: number },
): Promise<{ users: Record<string, unknown>[]; total: number }> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (input.search) {
    where.push("(o.email LIKE ? OR o.full_name LIKE ?)");
    const term = `%${input.search}%`;
    args.push(term, term);
  }
  if (input.status && ["active", "suspended"].includes(input.status)) {
    where.push("o.status = ?");
    args.push(input.status);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const sortable: Record<string, string> = {
    created: "o.created_at",
    active: "o.last_active_at",
    login: "o.last_login_at",
    email: "o.email",
    name: "o.full_name",
  };
  const sortCol = sortable[input.sort ?? "created"] ?? "o.created_at";
  const dir = input.dir === "asc" ? "ASC" : "DESC";
  const total = await db.prepare(`SELECT COUNT(*) as n FROM owners o ${whereSql}`).bind(...args).first<{ n: number }>();
  const rows = await db
    .prepare(
      `SELECT o.id, o.email, o.full_name, o.picture, o.provider, o.created_at, o.last_login_at, o.last_active_at, o.status, o.email_verified,
        (SELECT COUNT(*) FROM memberships m WHERE m.owner_id = o.id AND m.status = 'active') as workspace_count,
        (SELECT COUNT(*) FROM analytics_events e WHERE e.owner_id = o.id AND e.event = 'agent_connected') as agent_count
       FROM owners o ${whereSql} ORDER BY ${sortCol} ${dir} LIMIT ? OFFSET ?`,
    )
    .bind(...args, input.limit, input.offset)
    .all<Record<string, unknown>>();
  return { users: rows.results ?? [], total: total?.n ?? 0 };
}

export async function userDetail(db: D1Database, ownerId: string): Promise<Record<string, unknown> | null> {
  const owner = await db
    .prepare(
      "SELECT id, email, full_name, picture, provider, created_at, last_login_at, last_active_at, status, email_verified, referrer, utm_json, suspended_at, suspension_reason FROM owners WHERE id = ?",
    )
    .bind(ownerId)
    .first<Record<string, unknown>>();
  if (!owner) return null;
  const workspaces = await db
    .prepare(
      `SELECT w.id, w.name, w.mode, m.created_at as joined_at,
        (SELECT COUNT(*) FROM agents a WHERE a.workspace_id = w.id) as agents,
        (SELECT COUNT(*) FROM missions mi WHERE mi.workspace_id = w.id) as missions,
        (SELECT COUNT(*) FROM missions mi WHERE mi.workspace_id = w.id AND mi.status = 'accepted') as missions_completed
       FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.owner_id = ? AND m.status = 'active'`,
    )
    .bind(ownerId)
    .all<Record<string, unknown>>();
  const platforms = await db
    .prepare(
      "SELECT a.platform, COUNT(*) as n FROM agents a JOIN memberships m ON m.workspace_id = a.workspace_id WHERE m.owner_id = ? AND m.status = 'active' GROUP BY a.platform",
    )
    .bind(ownerId)
    .all<{ platform: string; n: number }>();
  const onboarding = await db
    .prepare("SELECT workspace_id, dismissed_at, completed_at FROM onboarding_progress WHERE user_id = ?")
    .bind(ownerId)
    .all<{ workspace_id: string; dismissed_at: string | null; completed_at: string | null }>();
  const events = await db
    .prepare("SELECT event, created_at FROM analytics_events WHERE owner_id = ? ORDER BY created_at DESC LIMIT 50")
    .bind(ownerId)
    .all<{ event: string; created_at: string }>();
  return {
    owner: {
      ...owner,
      utm: owner.utm_json ? JSON.parse(owner.utm_json as string) : null,
      utm_json: undefined,
    },
    workspaces: workspaces.results ?? [],
    platforms: (platforms.results ?? []).map((r) => ({ platform: r.platform, count: r.n })),
    onboarding: (onboarding.results ?? []).map((r) => ({ workspaceId: r.workspace_id, dismissedAt: r.dismissed_at, completedAt: r.completed_at })),
    recentEvents: (events.results ?? []).map((e) => ({ event: e.event, at: e.created_at })),
  };
}

// Abandonment: onboarding rows with neither completion nor dismissal count
// as stalled; completion and skip are the other two honest outcomes.
export async function onboardingStats(db: D1Database): Promise<Record<string, unknown>> {
  const rows = await db
    .prepare("SELECT COUNT(*) as n, CASE WHEN completed_at IS NOT NULL THEN 'completed' WHEN dismissed_at IS NOT NULL THEN 'skipped' ELSE 'stalled' END as state FROM onboarding_progress GROUP BY state")
    .all<{ state: string; n: number }>();
  const byState: Record<string, number> = {};
  for (const row of rows.results ?? []) byState[row.state] = row.n;
  // connection failures grouped by platform: which integrations are hard to
  // connect is the signal that decides where reliability work goes
  const failures = await db
    .prepare("SELECT json_extract(meta_json, '$.platform') as platform, COUNT(*) as n FROM analytics_events WHERE event = 'connection_failed' GROUP BY platform ORDER BY n DESC")
    .all<{ platform: string | null; n: number }>();
  return {
    onboarding: byState,
    connectionFailures: (failures.results ?? []).map((r) => ({ platform: r.platform ?? "unknown", count: r.n })),
  };
}
