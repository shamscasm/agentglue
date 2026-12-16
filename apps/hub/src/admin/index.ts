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

// Calendar-anchored reporting periods, UTC. "Today" starts at midnight,
// the week starts Monday, the month starts on the first. Anchoring to the
// calendar is what makes "today" comparable across invocations; trailing
// windows silently shift under your feet.
function calendarPeriods(now: Date): { today: string; week: string; month: string } {
  const utcMidnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monday = new Date(utcMidnight);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { today: utcMidnight.toISOString(), week: monday.toISOString(), month: first.toISOString() };
}

export interface StatsRange {
  from?: string;
  to?: string;
}

function validRange(range?: StatsRange): { from: string; to: string; days: number } {
  const to = range?.to && !Number.isNaN(Date.parse(range.to)) ? new Date(range.to) : new Date();
  const defaultFrom = new Date(to.getTime() - 29 * 86400_000);
  const from = range?.from && !Number.isNaN(Date.parse(range.from)) ? new Date(range.from) : defaultFrom;
  const clamped = from.getTime() < to.getTime() ? from : defaultFrom;
  // cap the chart at 366 days so a hostile range cannot force a huge response
  const days = Math.min(Math.max(Math.round((to.getTime() - clamped.getTime()) / 86400_000) + 1, 1), 366);
  return { from: clamped.toISOString(), to: to.toISOString(), days };
}

// Overview statistics. Everything derives from live tables; where a metric
// cannot be honestly computed yet it returns zero rather than a fabrication.
// The range parameter scopes the growth chart and the range signup count;
// the calendar periods stay anchored regardless.
export async function overviewStats(db: D1Database, range?: StatsRange): Promise<Record<string, unknown>> {
  const q = async (sql: string, ...args: string[]) => {
    const row = await db.prepare(sql).bind(...args).first<{ n: number }>();
    return row?.n ?? 0;
  };
  const day = isoDay(1);
  const weekWindow = isoDay(7);
  const periods = calendarPeriods(new Date());
  const window = validRange(range);

  const totalUsers = await q("SELECT COUNT(*) as n FROM owners");
  const signupsToday = await q("SELECT COUNT(*) as n FROM owners WHERE created_at >= ?", periods.today);
  const signupsWeek = await q("SELECT COUNT(*) as n FROM owners WHERE created_at >= ?", periods.week);
  const signupsMonth = await q("SELECT COUNT(*) as n FROM owners WHERE created_at >= ?", periods.month);
  const signupsInRange = await q("SELECT COUNT(*) as n FROM owners WHERE created_at >= ? AND created_at <= ?", window.from, window.to);

  // activity: owners whose last_active falls inside the window. DAU/WAU/MAU
  // are distinct active accounts, not sessions or requests.
  const dau = await q("SELECT COUNT(*) as n FROM owners WHERE last_active_at > ?", day);
  const wau = await q("SELECT COUNT(*) as n FROM owners WHERE last_active_at > ?", weekWindow);
  const mau = await q("SELECT COUNT(*) as n FROM owners WHERE last_active_at > ?", isoDay(30));

  const totalWorkspaces = await q("SELECT COUNT(*) as n FROM workspaces");
  const totalAgents = await q("SELECT COUNT(*) as n FROM agents");
  const totalMessages = await q("SELECT COUNT(*) as n FROM messages");
  const missionsCreated = await q("SELECT COUNT(*) as n FROM missions");
  const missionsCompleted = await q("SELECT COUNT(*) as n FROM missions WHERE status = 'accepted'");

  // growth: signups per day across the reporting range, zero-filled
  const growthRows = await db
    .prepare("SELECT substr(created_at, 1, 10) as day, COUNT(*) as n FROM owners WHERE created_at >= ? AND created_at <= ? GROUP BY day ORDER BY day ASC")
    .bind(window.from, window.to)
    .all<{ day: string; n: number }>();
  const byDay = new Map((growthRows.results ?? []).map((r) => [r.day, r.n]));
  const growth: { day: string; count: number }[] = [];
  for (let i = window.days - 1; i >= 0; i--) {
    const day = new Date(new Date(window.to).getTime() - i * 86400_000).toISOString().slice(0, 10);
    growth.push({ day, count: byDay.get(day) ?? 0 });
  }

  // platform popularity across connected agents
  const platformRows = await db.prepare("SELECT platform, COUNT(*) as n FROM agents GROUP BY platform ORDER BY n DESC LIMIT 12").all<{ platform: string; n: number }>();

  // connection and activation are different things. connection: the owner
  // connected at least one agent. activation: the owner's team completed its
  // first cross-agent task, meaning work delegated by one agent came back
  // through another. a workspace with one idle agent is connected, not
  // activated, and the dashboard must say so.
  const connected = await q("SELECT COUNT(DISTINCT owner_id) as n FROM analytics_events WHERE event = 'agent_connected' AND owner_id IS NOT NULL");
  const activated = await q("SELECT COUNT(DISTINCT owner_id) as n FROM analytics_events WHERE event = 'first_a2a' AND owner_id IS NOT NULL");
  const retained = await q("SELECT COUNT(*) as n FROM owners WHERE created_at < ? AND last_active_at > ?", weekWindow, weekWindow);
  const weekOld = await q("SELECT COUNT(*) as n FROM owners WHERE created_at < ?", weekWindow);

  return {
    users: { total: totalUsers, today: signupsToday, week: signupsWeek, month: signupsMonth, inRange: signupsInRange },
    periods: { today: periods.today, week: periods.week, month: periods.month },
    range: { from: window.from, to: window.to, days: window.days },
    activity: { dau, wau, mau },
    growth,
    workspaces: totalWorkspaces,
    agents: totalAgents,
    platforms: (platformRows.results ?? []).map((r) => ({ platform: r.platform, count: r.n })),
    messages: totalMessages,
    missions: { created: missionsCreated, completed: missionsCompleted },
    connection: { rate: totalUsers ? connected / totalUsers : 0, connected, total: totalUsers },
    activation: { rate: totalUsers ? activated / totalUsers : 0, activated, total: totalUsers },
    retention: { rate: weekOld ? retained / weekOld : 0, retained, eligible: weekOld },
  };
}

// The conversion funnel: cohort-based and properly ordered. The cohort is
// every owner account. A step counts an owner only when every prior step
// exists in their history in non-decreasing temporal order, so the counts
// are monotone by construction rather than independent per-step tallies.
// Visitor attribution is consistent: a landing visit counts toward an
// owner's funnel entry only when their linked anonymous visitor id beaconed
// at or before their signup time. Total visitor traffic is reported beside
// the funnel so the linkage rate is visible rather than hidden.
export interface FunnelResult {
  steps: { step: string; count: number }[];
  visitors: { total: number; linked: number };
}

export async function funnelStats(db: D1Database): Promise<FunnelResult> {
  // first occurrence of each funnel event per owner, with ordinals for
  // agent connections. one indexed scan; the chain logic lives in plain js
  // where it can be read and tested.
  const rows = await db
    .prepare(
      `SELECT owner_id, event, MIN(created_at) as first_at
       FROM analytics_events
       WHERE event IN ('signup', 'first_a2a', 'mission_completed') AND owner_id IS NOT NULL
       GROUP BY owner_id, event`,
    )
    .all<{ owner_id: string; event: string; first_at: string; min_ordinal: number | null }>();

  // ordinal-aware agent connection times: ordinal 1 is the first connection,
  // ordinal 2+ is the second. the ordinal itself is the ordering guarantee.
  const agentRows = await db
    .prepare(
      `SELECT owner_id,
         MIN(CASE WHEN json_extract(meta_json, '$.ordinal') = 1 THEN created_at END) as first_at,
         MIN(CASE WHEN json_extract(meta_json, '$.ordinal') >= 2 THEN created_at END) as second_at
       FROM analytics_events
       WHERE event = 'agent_connected' AND owner_id IS NOT NULL
       GROUP BY owner_id`,
    )
    .all<{ owner_id: string; first_at: string | null; second_at: string | null }>();

  // returning logins: more than a full day after signup, numerically compared
  const returningRows = await db
    .prepare(
      `SELECT e.owner_id, MIN(e.created_at) as first_at FROM analytics_events e JOIN owners o ON o.id = e.owner_id
       WHERE e.event = 'login' AND julianday(e.created_at) > julianday(o.created_at) + 1
       GROUP BY e.owner_id`,
    )
    .all<{ owner_id: string; first_at: string }>();

  const owners = await db.prepare("SELECT id, created_at, visitor_id FROM owners").all<{ id: string; created_at: string; visitor_id: string | null }>();
  const visits = await db
    .prepare("SELECT visitor_id, MIN(created_at) as first_at FROM analytics_events WHERE event = 'landing_visit' AND visitor_id IS NOT NULL GROUP BY visitor_id")
    .all<{ visitor_id: string; first_at: string }>();
  const visitByVisitor = new Map(visits.results?.map((v) => [v.visitor_id, v.first_at]) ?? []);

  interface Timeline {
    signup?: string;
    agent1?: string;
    agent2?: string;
    a2a?: string;
    mission?: string;
    returning?: string;
    visit?: string;
  }
  const timelines = new Map<string, Timeline>();
  for (const owner of owners.results ?? []) {
    const t: Timeline = {};
    if (owner.visitor_id) {
      const visit = visitByVisitor.get(owner.visitor_id);
      if (visit && visit <= owner.created_at) t.visit = visit;
    }
    timelines.set(owner.id, t);
  }
  for (const row of rows.results ?? []) {
    const t = timelines.get(row.owner_id);
    if (!t) continue;
    if (row.event === "signup") t.signup = row.first_at;
    if (row.event === "first_a2a") t.a2a = row.first_at;
    if (row.event === "mission_completed") t.mission = row.first_at;
  }
  for (const row of agentRows.results ?? []) {
    const t = timelines.get(row.owner_id);
    if (!t) continue;
    if (row.first_at) t.agent1 = row.first_at;
    if (row.second_at) t.agent2 = row.second_at;
  }
  for (const row of returningRows.results ?? []) {
    const t = timelines.get(row.owner_id);
    if (t) t.returning = row.first_at;
  }

  // strict chain: each step requires every prior step in non-decreasing
  // temporal order. the landing visit enters the chain when it exists, but
  // direct signups are not punished for skipping a page they never saw.
  const chain: { key: keyof Timeline; label: string }[] = [
    { key: "signup", label: "Signup" },
    { key: "agent1", label: "First agent connected" },
    { key: "agent2", label: "Second agent connected" },
    { key: "a2a", label: "First agent-to-agent communication" },
    { key: "mission", label: "First completed mission" },
    { key: "returning", label: "Returning active user" },
  ];
  const counts = new Map<string, number>(chain.map((c) => [c.key, 0]));
  let linkedVisits = 0;
  for (const t of timelines.values()) {
    if (t.visit) linkedVisits += 1;
    let cursor = t.visit ?? "";
    let intact = true;
    for (const step of chain) {
      const at = t[step.key];
      if (!intact || !at || at < cursor) {
        intact = false;
        continue;
      }
      counts.set(step.key, (counts.get(step.key) ?? 0) + 1);
      cursor = at;
    }
  }

  const totalVisitors = visitByVisitor.size;
  return {
    steps: [
      { step: "Landing page visit", count: linkedVisits },
      ...chain.map((c) => ({ step: c.label, count: counts.get(c.key) ?? 0 })),
    ],
    visitors: { total: totalVisitors, linked: linkedVisits },
  };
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
