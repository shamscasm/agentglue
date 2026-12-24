// Cloud account routes: owner sign-in, session bootstrap, workspace
// provisioning and legacy key claim, plus the OAuth-lite endpoints MCP
// clients use. Human authentication is always the owner session cookie;
// agent authentication is always the v1 agent token. The two never mix.

import { hashToken } from "@agentglue/shared";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { Env } from "../env.js";
import type { Store } from "@agentglue/shared";
import { finishOidc, startOidc, testIdpAuthorize, testIdpEnabled } from "../auth/oidc.js";
import { clearSessionCookie, createOwnerSession, revokeAllOwnerSessions, revokeOwnerSession, sessionCookie, sessionTokenFromRequest, verifyOwnerSession } from "../auth/sessions.js";
import { ensureDefaultWorkspace, resolveOwner } from "../auth/provision.js";
import { exchangeCode, issueCode, parseAuthorizeRequest, registerClient, validateClientRedirect } from "../auth/oauth.js";
import { createPairIntent } from "../connections/pair.js";

// A display hint only. Client names never authorize access.
function clientSurface(clientName: string) {
  return /chatgpt|openai/i.test(clientName) ? "chatgpt" : /claude/i.test(clientName) ? "claude" : /grok|xai/i.test(clientName) ? "grok" : /muse|meta/i.test(clientName) ? "muse" : "custom";
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function err(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}

export interface AuthRouteDeps {
  store: Store;
  db: D1Database;
}

interface OwnerContext {
  ownerId: string;
  sessionHash: string;
}

async function requireOwner(db: D1Database, request: Request): Promise<OwnerContext | null> {
  const token = sessionTokenFromRequest(request);
  if (!token) return null;
  return verifyOwnerSession(db, token);
}

// Cloud workspaces have no recoverable legacy key: the creation-time key is
// immediately overwritten with a random unusable sentinel, so legacy bearer
// verification can never succeed on cloud rows. Self-hosted and migrated
// legacy rows keep working keys until explicitly rotated.
async function disableLegacyKey(db: D1Database, workspaceId: string): Promise<void> {
  const { randomBytes } = await import("node:crypto");
  const sentinel = `sentinel:${randomBytes(24).toString("hex")}`;
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(sentinel).digest("hex");
  await db.prepare("UPDATE workspaces SET owner_key_hash = ? WHERE id = ?").bind(hash, workspaceId).run();
}

// Membership gate for workspace-scoped cloud endpoints. Foreign tenants get
// the same 404 a missing workspace would produce, so existence never leaks.
async function requireMembership(db: D1Database, ownerId: string, workspaceId: string): Promise<boolean> {
  const row = await db.prepare("SELECT 1 as ok FROM memberships WHERE owner_id = ? AND workspace_id = ? AND status = 'active'").bind(ownerId, workspaceId).first();
  return row !== null;
}

// Cross-workspace connection inventory: for each workspace the owner controls,
// how many agents it has, how many connections are live versus offline, and
// when anything last made contact. This is the surface that makes a stale
// connection living in an old workspace visible instead of silent. Every row
// stays inside workspaces the owner belongs to; nothing crosses tenants.
async function connectionInventory(db: D1Database, workspaceIds: string[]): Promise<Map<string, { agents: number; active: number; live: number; offline: number; lastContact: string | null }>> {
  const inventory = new Map<string, { agents: number; active: number; live: number; offline: number; lastContact: string | null }>();
  if (workspaceIds.length === 0) return inventory;
  const placeholders = workspaceIds.map(() => "?").join(",");
  const agentCounts = await db
    .prepare(`SELECT workspace_id, COUNT(*) as n, SUM(CASE WHEN COALESCE(lifecycle, 'active') = 'active' THEN 1 ELSE 0 END) as active FROM agents WHERE COALESCE(lifecycle, 'active') != 'removed' AND workspace_id IN (${placeholders}) GROUP BY workspace_id`)
    .bind(...workspaceIds)
    .all<{ workspace_id: string; n: number; active: number }>();
  const connCounts = await db
    .prepare(`SELECT workspace_id, COUNT(*) as n, MAX(COALESCE(last_tool_at, '')) as last_tool FROM connections WHERE workspace_id IN (${placeholders}) AND state != 'revoked' GROUP BY workspace_id`)
    .bind(...workspaceIds)
    .all<{ workspace_id: string; n: number; last_tool: string }>();
  const offlineCounts = await db
    .prepare(`SELECT workspace_id, COUNT(*) as n FROM connections WHERE workspace_id IN (${placeholders}) AND state != 'revoked' AND (last_tool_at IS NULL OR last_tool_at < ?) GROUP BY workspace_id`)
    .bind(...workspaceIds, new Date(Date.now() - 24 * 3600_000).toISOString())
    .all<{ workspace_id: string; n: number }>();
  for (const id of workspaceIds) {
    const agents = agentCounts.results?.find((r) => r.workspace_id === id);
    const conns = connCounts.results?.find((r) => r.workspace_id === id);
    const offline = offlineCounts.results?.find((r) => r.workspace_id === id);
    inventory.set(id, {
      agents: Number(agents?.n ?? 0),
      active: Number(agents?.active ?? 0),
      live: Math.max(0, Number(conns?.n ?? 0) - Number(offline?.n ?? 0)),
      offline: Number(offline?.n ?? 0),
      lastContact: conns?.last_tool || null,
    });
  }
  return inventory;
}

export function createAuthRouter(deps: AuthRouteDeps): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const { db, store } = deps;

  // --- sign-in flow ---------------------------------------------------------

  app.get("/auth/google/start", async (c) => startOidc(db, c.env, c.req.raw));

  app.get("/auth/test-idp/authorize", async (c) => testIdpAuthorize(db, c.env, c.req.raw));

  app.get("/auth/google/callback", async (c) => {
    const result = await finishOidc(db, c.env, c.req.raw);
    if ("error" in result) {
      // cancellation and failures land back on sign-in with a retry, never in
      // a half-provisioned state
      const origin = new URL(c.req.url).origin;
      return new Response(null, { status: 302, headers: { location: `${origin}/?signin=failed` } });
    }
    const resolved = await resolveOwner(db, result.identity, result.attribution);
    const ownerId = resolved.ownerId;
    // suspended accounts never receive a session; the landing explains what
    // happened instead of trapping the user in a sign-in loop
    const statusRow = await db.prepare("SELECT status FROM owners WHERE id = ?").bind(ownerId).first<{ status: string }>();
    if (statusRow?.status === "suspended") {
      return new Response(null, { status: 302, headers: { location: `${new URL(c.req.url).origin}/?signin=suspended` } });
    }
    const provisioned = await ensureDefaultWorkspace(db, ownerId, async (input) => {
      const created = await store.createWorkspace(input);
      await disableLegacyKey(db, created.workspace.id);
      return { id: created.workspace.id };
    });
    // a null provisioning result is not a failure: the gate row persists
    // forever, so an owner who deleted their only team simply has no
    // membership left. they still get a session and land in the app, which
    // offers team creation. failing here locked those owners out permanently.
    const session = await createOwnerSession(db, ownerId);
    const secure = new URL(c.req.url).protocol === "https:";
    if (!provisioned) {
      return new Response(null, {
        status: 302,
        headers: {
          location: result.returnTo && result.returnTo !== "/" ? result.returnTo : "/",
          "set-cookie": sessionCookie(session.token, session.expiresAt, secure),
        },
      });
    }
    await db.prepare("UPDATE owners SET last_workspace_id = ? WHERE id = ?").bind(provisioned.workspaceId, ownerId).run();
    const { emitAnalytics } = await import("../auth/analytics.js");
    if (resolved.created) {
      await emitAnalytics(db, { event: "signup", ownerId, workspaceId: provisioned.workspaceId });
    } else {
      // returning sign-in: the login event doubles as the retention signal
      await emitAnalytics(db, { event: "login", ownerId, workspaceId: provisioned.workspaceId });
    }
    if (provisioned.createdWorkspace) {
      await emitAnalytics(db, { event: "workspace_created", ownerId, workspaceId: provisioned.workspaceId });
    }
    return new Response(null, {
      status: 302,
      headers: {
        // an explicit return_to wins over the default workspace landing:
        // connector installs depend on resuming the consent page they were
        // interrupted at. the value was sanitized to same-origin paths when
        // the oidc state was created, so this cannot become an open redirect.
        location: result.returnTo && result.returnTo !== "/" ? result.returnTo : `/w/${provisioned.workspaceId}`,
        "set-cookie": sessionCookie(session.token, session.expiresAt, secure),
      },
    });
  });

  // --- session bootstrap and logout ------------------------------------------

  app.get("/api/v2/session", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const accountRow = await db.prepare("SELECT status, email, full_name, picture, email_verified, provider, created_at FROM owners WHERE id = ?").bind(owner.ownerId).first<{
      status: string;
      email: string | null;
      full_name: string | null;
      picture: string | null;
      email_verified: number;
      provider: string | null;
      created_at: string;
    }>();
    if (accountRow?.status === "suspended") return err(403, "suspended", "this account is suspended");
    // last-active is a coarse daily signal: updated at most once per hour so
    // busy sessions do not write on every bootstrap
    await db
      .prepare("UPDATE owners SET last_active_at = ? WHERE id = ? AND (last_active_at IS NULL OR last_active_at < ?)")
      .bind(new Date().toISOString(), owner.ownerId, new Date(Date.now() - 3600_000).toISOString())
      .run();
    const memberships = await db
      .prepare("SELECT m.workspace_id, w.name, w.mode, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.owner_id = ? AND m.status = 'active' ORDER BY m.created_at ASC")
      .bind(owner.ownerId)
      .all<{ workspace_id: string; name: string; mode: string; role: string }>();
    const ownerRow = await db.prepare("SELECT last_workspace_id FROM owners WHERE id = ?").bind(owner.ownerId).first<{ last_workspace_id: string | null }>();
    const inventory = await connectionInventory(db, (memberships.results ?? []).map((m) => m.workspace_id));
    if (!memberships.results?.length) return err(400, "validation", "Create or restore a team in AgentGlue before connecting.");
    const workspaces = (memberships.results ?? []).map((m) => ({ id: m.workspace_id, name: m.name, mode: m.mode, role: m.role, inventory: inventory.get(m.workspace_id) ?? null }));
    const last = ownerRow?.last_workspace_id && workspaces.some((w) => w.id === ownerRow.last_workspace_id) ? ownerRow.last_workspace_id : (workspaces[0]?.id ?? null);
    return json(200, {
      user: {
        id: owner.ownerId,
        email: accountRow?.email ?? null,
        fullName: accountRow?.full_name ?? null,
        picture: accountRow?.picture ?? null,
        provider: accountRow?.provider ?? null,
      },
      workspaces,
      resumeTo: last ? `/w/${last}` : null,
    });
  });

  app.post("/api/v2/logout", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (owner) await revokeOwnerSession(db, owner.sessionHash);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json", "set-cookie": clearSessionCookie() },
    });
  });

  app.post("/api/v2/logout-all", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    await revokeAllOwnerSessions(db, owner.ownerId);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json", "set-cookie": clearSessionCookie() },
    });
  });

  // --- workspace list, create, claim ------------------------------------------

  app.get("/api/v2/workspaces", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const accountRow = await db.prepare("SELECT status, email, full_name, picture, email_verified, provider, created_at FROM owners WHERE id = ?").bind(owner.ownerId).first<{
      status: string;
      email: string | null;
      full_name: string | null;
      picture: string | null;
      email_verified: number;
      provider: string | null;
      created_at: string;
    }>();
    if (accountRow?.status === "suspended") return err(403, "suspended", "this account is suspended");
    // last-active is a coarse daily signal: updated at most once per hour so
    // busy sessions do not write on every bootstrap
    await db
      .prepare("UPDATE owners SET last_active_at = ? WHERE id = ? AND (last_active_at IS NULL OR last_active_at < ?)")
      .bind(new Date().toISOString(), owner.ownerId, new Date(Date.now() - 3600_000).toISOString())
      .run();
    const memberships = await db
      .prepare("SELECT m.workspace_id, w.name, w.mode, w.paused, w.archived, m.role, w.slug, w.max_delegation_depth, w.max_concurrent_tasks, w.max_room_writes_per_minute, w.max_tasks_per_day, w.max_task_runtime_hours FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.owner_id = ? AND m.status = 'active' ORDER BY m.created_at ASC")
      .bind(owner.ownerId)
      .all<{ workspace_id: string; name: string; mode: string; paused: number; archived: number | null; role: string; slug: string; max_delegation_depth: number | null; max_concurrent_tasks: number | null; max_room_writes_per_minute: number | null; max_tasks_per_day: number | null; max_task_runtime_hours: number | null }>();
    const inventory = await connectionInventory(db, (memberships.results ?? []).map((m) => m.workspace_id));
    return json(200, {
      workspaces: (memberships.results ?? []).map((m) => ({
        id: m.workspace_id,
        name: m.name,
        slug: m.slug,
        mode: m.mode,
        paused: m.paused === 1,
        archived: m.archived === 1,
        maxDelegationDepth: m.max_delegation_depth ?? 5,
        maxConcurrentTasks: m.max_concurrent_tasks ?? 25,
        maxRoomWritesPerMinute: m.max_room_writes_per_minute ?? 30,
        maxTasksPerDay: m.max_tasks_per_day,
        maxTaskRuntimeHours: m.max_task_runtime_hours,
        role: m.role,
        inventory: inventory.get(m.workspace_id) ?? { agents: 0, active: 0, live: 0, offline: 0, lastContact: null },
      })),
    });
  });

  // Workspace lifecycle controls for the owner. Rename is trivial; archiving
  // pauses all routing without deleting anything and is fully reversible.
  // Deletion is deliberately absent: destroying a team's history is not a
  // control anyone needs next to the rename field.
  app.patch("/api/v2/workspaces/:wid", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const wid = c.req.param("wid");
    const member = await db
      .prepare("SELECT role FROM memberships WHERE owner_id = ? AND workspace_id = ? AND status = 'active'")
      .bind(owner.ownerId, wid)
      .first<{ role: string }>();
    if (!member) return err(404, "not_found", "workspace not found");
    type PatchBody = {
      name?: string; paused?: boolean; archived?: boolean;
      maxDelegationDepth?: number; maxConcurrentTasks?: number; maxRoomWritesPerMinute?: number;
      maxTasksPerDay?: number | null; maxTaskRuntimeHours?: number | null;
    };
    let body: PatchBody;
    try {
      body = (await c.req.json()) as PatchBody;
    } catch {
      return err(400, "validation", "body must be JSON");
    }
    if (typeof body.name === "string" && body.name.trim()) {
      await db.prepare("UPDATE workspaces SET name = ? WHERE id = ?").bind(body.name.trim().slice(0, 120), wid).run();
    }
    if (typeof body.paused === "boolean") {
      await db.prepare("UPDATE workspaces SET paused = ? WHERE id = ?").bind(body.paused ? 1 : 0, wid).run();
    }
    // archive is deliberate and reversible; the write used to be silently
    // dropped here, which made the control a lie. everything the dashboard
    // offers must reach the row.
    if (typeof body.archived === "boolean") {
      await db.prepare("UPDATE workspaces SET archived = ?, archived_at = ? WHERE id = ?")
        .bind(body.archived ? 1 : 0, body.archived ? new Date().toISOString() : null, wid).run();
    }
    const budgetInt = (v: unknown, min: number, max: number) =>
      typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
    const budgetWrites: [string, number | null][] = [];
    const depth = budgetInt(body.maxDelegationDepth, 1, 10);
    if (depth !== undefined) budgetWrites.push(["max_delegation_depth", depth]);
    const concurrent = budgetInt(body.maxConcurrentTasks, 1, 200);
    if (concurrent !== undefined) budgetWrites.push(["max_concurrent_tasks", concurrent]);
    const writes = budgetInt(body.maxRoomWritesPerMinute, 5, 200);
    if (writes !== undefined) budgetWrites.push(["max_room_writes_per_minute", writes]);
    if (body.maxTasksPerDay === null) budgetWrites.push(["max_tasks_per_day", null]);
    else {
      const perDay = budgetInt(body.maxTasksPerDay, 1, 10000);
      if (perDay !== undefined) budgetWrites.push(["max_tasks_per_day", perDay]);
    }
    if (body.maxTaskRuntimeHours === null) budgetWrites.push(["max_task_runtime_hours", null]);
    else {
      const runtime = budgetInt(body.maxTaskRuntimeHours, 1, 720);
      if (runtime !== undefined) budgetWrites.push(["max_task_runtime_hours", runtime]);
    }
    for (const [column, value] of budgetWrites) {
      await db.prepare(`UPDATE workspaces SET ${column} = ? WHERE id = ?`).bind(value, wid).run();
    }
    const updated = await db.prepare("SELECT id, name, mode, paused, archived FROM workspaces WHERE id = ?").bind(wid).first<{ id: string; name: string; mode: string; paused: number; archived: number | null }>();
    return json(200, { workspace: { id: updated!.id, name: updated!.name, mode: updated!.mode, paused: updated!.paused === 1, archived: updated!.archived === 1 } });
  });

  app.post("/api/v2/workspaces", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    let body: { name?: string; mode?: string };
    try {
      body = (await c.req.json()) as { name?: string; mode?: string };
    } catch {
      return err(400, "validation", "body must be JSON");
    }
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "My team";
    const mode = body.mode === "lead" ? "lead" : "peer";
    const created = await store.createWorkspace({ name, mode });
    await disableLegacyKey(db, created.workspace.id);
    await db
      .prepare("INSERT INTO memberships (owner_id, workspace_id, role, status, version, created_at) VALUES (?, ?, 'owner', 'active', 1, ?)")
      .bind(owner.ownerId, created.workspace.id, new Date().toISOString())
      .run();
    return json(201, { workspace: { id: created.workspace.id, name: created.workspace.name, mode: created.workspace.mode } });
  });

  // Legacy key claim: verify the current key by POST, then atomically attach
  // the workspace to this owner exactly once. Key alone cannot take over a
  // workspace already claimed by someone else.
  app.post("/api/v2/workspaces/claim", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    let body: { workspaceId?: string; ownerKey?: string };
    try {
      body = (await c.req.json()) as { workspaceId?: string; ownerKey?: string };
    } catch {
      return err(400, "validation", "body must be JSON");
    }
    if (!body.workspaceId || !body.ownerKey) return err(400, "validation", "workspaceId and ownerKey are required");
    const valid = await store.verifyOwnerKey(body.workspaceId, body.ownerKey);
    if (!valid) return err(403, "forbidden", "that key does not match this workspace");
    const workspace = await store.getWorkspace(body.workspaceId);
    if (!workspace) return err(404, "not_found", "workspace not found");
    // Exactly-once migration: the insert only succeeds while no membership
    // exists for the workspace at all. A second owner holding the same key
    // conflicts instead of silently co-owning, because multi-member sharing
    // is a deliberate future feature, not a side effect of key possession.
    const claimed = await db
      .prepare(
        `INSERT INTO memberships (owner_id, workspace_id, role, status, version, created_at)
         SELECT ?, ?, 'owner', 'active', 1, ?
         WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE workspace_id = ?)`,
      )
      .bind(owner.ownerId, body.workspaceId, new Date().toISOString(), body.workspaceId)
      .run();
    if (claimed.meta.changes !== 1) return err(409, "conflict", "this workspace is already linked to an account");
    return json(200, { workspace: { id: workspace.id, name: workspace.name }, claimed: true });
  });

  // --- OAuth-lite for agent MCP clients ---------------------------------------

  // Setup intents: the dashboard records that this owner just started
  // connecting a provider on a specific team. The consent page reads the
  // same-browser cookie and preselects only when exactly one unexpired
  // intent matches; anything conflicting or missing falls back to explicit
  // selection. fifteen minutes is long enough for an install round trip and
  // short enough that a stale tab never pre-fills a later approval.
  app.post("/api/v2/workspaces/:wid/setup-intents", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const workspaceId = c.req.param("wid");
    if (!(await requireMembership(db, owner.ownerId, workspaceId))) return err(403, "forbidden", "not your workspace");
    let body: { provider?: string; agentId?: string };
    try {
      body = (await c.req.json()) as { provider?: string; agentId?: string };
    } catch {
      return err(400, "validation", "body must be JSON");
    }
    const provider = typeof body.provider === "string" && /^[a-z0-9-]{1,40}$/.test(body.provider) ? body.provider : null;
    if (!provider) return err(400, "validation", "provider must be a lowercase platform id");
    let agentId: string | null = null;
    if (typeof body.agentId === "string" && body.agentId) {
      const row = await db.prepare("SELECT id FROM agents WHERE id = ? AND workspace_id = ?").bind(body.agentId, workspaceId).first();
      if (!row) return err(400, "validation", "agent is not on this team");
      agentId = body.agentId;
    }
    const id = randomUUID();
    const now = new Date();
    const expires = new Date(now.getTime() + 15 * 60 * 1000);
    await db
      .prepare("INSERT INTO setup_intents (id, owner_id, workspace_id, provider, agent_id, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)")
      .bind(id, owner.ownerId, workspaceId, provider, agentId, expires.toISOString(), now.toISOString())
      .run();
    // the cookie is what makes the intent same-browser: the consent page is
    // same-origin with the dashboard, so it travels with the install redirect
    // and never appears in a URL or a log.
    const secure = new URL(c.req.url).protocol === "https:" ? "; Secure" : "";
    return new Response(JSON.stringify({ id, expiresAt: expires.toISOString() }), {
      status: 201,
      headers: {
        "content-type": "application/json",
        "set-cookie": `ag_setup_intent=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900${secure}`,
      },
    });
  });

  app.post("/oauth/register", async (c) => {
    let body: { client_name?: string; redirect_uris?: string[] };
    try {
      body = (await c.req.json()) as { client_name?: string; redirect_uris?: string[] };
    } catch {
      return err(400, "validation", "body must be JSON");
    }
    const client = await registerClient(db, { clientName: body.client_name, redirectUris: body.redirect_uris });
    // RFC 7591 shape: the client reads its id, the echo of what was accepted
    // and the grant types it may use. public clients authenticate with none.
    return json(201, {
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  // The authorization endpoint validates the request then renders a minimal
  // approval page. The dashboard SPA may render a nicer one later; this page
  // is the server-authoritative fallback that always works.
  app.get("/oauth/authorize", async (c) => {
    const parsed = parseAuthorizeRequest(new URL(c.req.url));
    if ("error" in parsed) return err(400, "validation", parsed.error);
    if (!(await validateClientRedirect(db, parsed.clientId, parsed.redirectUri))) {
      return err(400, "validation", "redirect_uri does not match the registered client");
    }
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) {
      // sign in first, then return here. workerd requires absolute redirect
      // targets: a relative one throws and the connector install dies with an
      // opaque 500 exactly when the owner needs the flow to just work.
      const reqUrl = new URL(c.req.url);
      const returnTo = encodeURIComponent(reqUrl.pathname + reqUrl.search);
      return Response.redirect(`${reqUrl.origin}/?signin=required&return_to=${returnTo}`, 302);
    }
    const memberships = await db
      .prepare("SELECT m.workspace_id, w.name FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.owner_id = ? AND m.status = 'active' AND w.archived=0 ORDER BY m.created_at ASC")
      .bind(owner.ownerId)
      .all<{ workspace_id: string; name: string }>();
    // setup intent preselection: the cookie names at most one intent, which
    // is the only same-browser signal that survives the provider redirect.
    // it must belong to this owner, match this provider, be unexpired and
    // unconsumed. anything less falls back to explicit selection.
    const clientRowEarly = await db.prepare("SELECT client_name FROM oauth_clients WHERE id = ?").bind(parsed.clientId).first<{ client_name: string }>();
    const consentPlatform = clientSurface(clientRowEarly?.client_name ?? "");
    const cookieHeader = c.req.header("cookie") ?? "";
    const intentCookie = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith("ag_setup_intent="))?.slice("ag_setup_intent=".length) ?? null;
    let preselectWorkspace: string | null = null;
    let preselectAgent: string | null = null;
    if (intentCookie) {
      const intent = await db
        .prepare("SELECT workspace_id, agent_id, provider, expires_at, consumed_at FROM setup_intents WHERE id = ? AND owner_id = ?")
        .bind(intentCookie, owner.ownerId)
        .first<{ workspace_id: string; agent_id: string | null; provider: string; expires_at: string; consumed_at: string | null }>();
      if (
        intent &&
        !intent.consumed_at &&
        intent.expires_at > new Date().toISOString() &&
        (intent.provider === consentPlatform || consentPlatform === "custom") &&
        (memberships.results ?? []).some((m) => m.workspace_id === intent.workspace_id)
      ) {
        preselectWorkspace = intent.workspace_id;
        preselectAgent = intent.agent_id;
      }
    }
    const workspaces = (memberships.results ?? []).map((m) => `<option value="${m.workspace_id}"${m.workspace_id === preselectWorkspace ? " selected" : ""}>${escapeHtml(m.name)} · ${escapeHtml(m.workspace_id.slice(-8))}</option>`).join("");
    const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
    // the client name becomes the platform hint and the default agent name,
    // so a connector installed from ChatGPT reads as ChatGPT on the roster
    // rather than as a generic custom agent
    const clientRow = await db.prepare("SELECT client_name FROM oauth_clients WHERE id = ?").bind(parsed.clientId).first<{ client_name: string }>();
    const clientName = clientRow?.client_name ?? "";
    const platformHint = clientSurface(clientName);
    const defaultName = clientName ? `${clientName}` : "";
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Approve agent access · AgentGlue</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box;margin:0}
body{font-family:system-ui,-apple-system,sans-serif;min-height:100dvh;display:flex;padding:24px;color:#131e36;background:#0a1633}
.sky{position:fixed;inset:0;width:100%;height:100%;object-fit:cover;z-index:0}
.scrim{position:fixed;inset:0;background:linear-gradient(180deg,rgba(8,20,48,0.16),rgba(8,20,48,0.42));z-index:1}
.card{position:relative;z-index:2;margin:auto;width:min(440px,100%);background:rgba(246,249,255,0.94);backdrop-filter:blur(28px);border:1px solid rgba(255,255,255,0.65);border-radius:24px;padding:32px 30px;box-shadow:0 24px 70px rgba(5,15,40,0.35)}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:15px;letter-spacing:0.01em;color:#17213b;margin-bottom:22px}
.brand img{width:24px;height:24px}
h1{font-size:24px;letter-spacing:-0.02em;font-weight:650;margin-bottom:10px}
.note{color:#495672;font-size:14.5px;line-height:1.55;margin-bottom:6px}
label{display:block;margin:16px 0 6px;font-weight:600;font-size:13.5px}
input,select{width:100%;padding:11px 12px;border:1px solid #c9d4e8;border-radius:11px;font-size:15px;background:#fff;color:#131e36}
input:focus,select:focus{outline:2px solid rgba(16,58,128,0.35);border-color:#103a80}
button{margin-top:24px;width:100%;padding:13px 20px;border:0;border-radius:12px;background:#17213b;color:#fff;font-size:15.5px;font-weight:600;cursor:pointer}
button:hover{background:#253256}
.safe{margin-top:16px;font-size:12.5px;color:#6a7899;text-align:center;line-height:1.5}
#existing-wrap{display:none}
</style></head><body>
<img class="sky" src="/photos/agentglue-sky.png" alt=""><div class="scrim"></div>
<div class="card">
<div class="brand"><img src="/logo-mark.png" alt="" onerror="this.style.display='none'">AgentGlue</div>
<h1>Connect an agent</h1>
<p class="note">${clientName ? escapeHtml(clientName) : "An application"} is asking to join one of your AgentGlue teams as an agent. It will see only the team you choose and can be disconnected any time.</p>
<form method="POST" action="/oauth/authorize/approve">
${hidden("client_id", parsed.clientId)}${hidden("redirect_uri", parsed.redirectUri)}${hidden("state", parsed.state)}${hidden("scope", parsed.scope)}${parsed.codeChallenge ? hidden("code_challenge", parsed.codeChallenge) : ""}${hidden("platform_hint", platformHint)}${preselectAgent ? hidden("intent_agent_id", preselectAgent) : ""}
<label for="workspace">Team</label><select id="workspace" name="workspace_id">${workspaces}</select>
<div id="existing-wrap"><label for="existing_agent">Reconnect an existing agent</label><select id="existing_agent" name="existing_agent_id"><option value="">Create a new agent</option></select></div>
<div id="name-wrap"><label for="agent_name">Agent name</label><input id="agent_name" name="agent_name" required minlength="1" maxlength="60" value="${escapeHtml(defaultName)}" placeholder="e.g. Doggie"></div>
<button type="submit">Approve access</button>
</form>
<p class="safe">The agent gets access only to the team you pick here. You can disconnect it at any time from the Agents page.</p>
</div>
<script>
var ws = document.getElementById("workspace");
var wrap = document.getElementById("existing-wrap");
var sel = document.getElementById("existing_agent");
var nameWrap = document.getElementById("name-wrap");
var nameInput = document.getElementById("agent_name");
var requestNumber = 0;
async function loadAgents() {
  var current = ++requestNumber;
  nameWrap.style.display = "block";
  nameInput.required = true;
  sel.innerHTML = '<option value="">Create a new agent</option>';
  wrap.style.display = "none";
  try {
    var res = await fetch("/api/workspaces/" + encodeURIComponent(ws.value) + "/agents", { credentials: "same-origin" });
    if (!res.ok) return;
    var agents = await res.json();
    if (current !== requestNumber || !agents.length) return;
    for (var i = 0; i < agents.length; i++) {
      if (agents[i].status !== "active") continue;
      var opt = document.createElement("option");
      opt.value = agents[i].id;
      opt.textContent = agents[i].name + " (" + agents[i].platform + ") · " + agents[i].id.slice(-8);
      sel.appendChild(opt);
    }
    if (sel.options.length > 1) wrap.style.display = "block";
    var intentAgent = document.querySelector('input[name="intent_agent_id"]');
    if (intentAgent && intentAgent.value) {
      for (var j = 0; j < sel.options.length; j++) {
        if (sel.options[j].value === intentAgent.value) {
          sel.value = intentAgent.value;
          sel.dispatchEvent(new Event("change"));
          break;
        }
      }
      intentAgent.value = "";
    }
  } catch (e) { /* the create-new path always works without the list */ }
}
sel.addEventListener("change", function() {
  var reconnecting = sel.value !== "";
  nameWrap.style.display = reconnecting ? "none" : "block";
  nameInput.required = !reconnecting;
});
ws.addEventListener("change", loadAgents);
loadAgents();
</script></body></html>`;
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  });

  app.post("/oauth/authorize/approve", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const form = await c.req.formData();
    const clientId = String(form.get("client_id") ?? "");
    const redirectUri = String(form.get("redirect_uri") ?? "");
    const state = String(form.get("state") ?? "");
    const workspaceId = String(form.get("workspace_id") ?? "");
    const agentName = String(form.get("agent_name") ?? "").trim();
    const existingAgentId = String(form.get("existing_agent_id") ?? "").trim();
    const platformHint = String(form.get("platform_hint") ?? "custom").slice(0, 40) || "custom";
    const codeChallenge = form.get("code_challenge") ? String(form.get("code_challenge")) : undefined;
    if (!clientId || !redirectUri || !workspaceId || (!agentName && !existingAgentId)) return err(400, "validation", "missing approval fields");
    if (!(await validateClientRedirect(db, clientId, redirectUri))) return err(400, "validation", "redirect_uri mismatch");
    // the chosen workspace must be one the owner actually belongs to
    const membership = await db.prepare("SELECT 1 as ok FROM memberships WHERE owner_id = ? AND workspace_id = ? AND status = 'active'").bind(owner.ownerId, workspaceId).first();
    if (!membership) return err(403, "forbidden", "not your workspace");
    if (!(await db.prepare("SELECT id FROM workspaces WHERE id=? AND archived=0").bind(workspaceId).first())) {
      return err(400, "validation", "Restore this team before connecting an agent.");
    }
    // reconnection binds the grant to an agent that already belongs to this
    // workspace; the token rotation at exchange is what gives it fresh
    // credentials. otherwise the approval creates a new identity.
    let agentId: string;
    if (existingAgentId) {
      const existing = await db.prepare("SELECT id FROM agents WHERE id = ? AND workspace_id = ? AND status='active' AND lifecycle='active'").bind(existingAgentId, workspaceId).first();
      if (!existing) return err(400, "validation", "Select an active agent on this team. Resume or reconnect inactive agents from Agents first.");
      agentId = existingAgentId;
    } else {
      const agent = await store.createAgent(workspaceId, { name: agentName, platform: platformHint });
      agentId = agent.agent.id;
    }
    // the intent did its job: consume it so a later install never inherits
    // this approval's preselection.
    const approveCookie = c.req.header("cookie") ?? "";
    const approveIntent = approveCookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("ag_setup_intent="))?.slice("ag_setup_intent=".length) ?? null;
    if (approveIntent) {
      await db.prepare("UPDATE setup_intents SET consumed_at = ? WHERE id = ? AND owner_id = ? AND consumed_at IS NULL").bind(new Date().toISOString(), approveIntent, owner.ownerId).run();
    }
    const code = await issueCode(db, {
      clientId,
      ownerId: owner.ownerId,
      workspaceId,
      agentId,
      scopes: ["agent"],
      redirectUri,
      codeChallenge,
    });
    const target = `${redirectUri}${redirectUri.includes("?") ? "&" : "?"}code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    return Response.redirect(target, 302);
  });

  app.post("/oauth/token", async (c) => {
    let body: Record<string, string>;
    const contentType = c.req.header("content-type") ?? "";
    try {
      if (contentType.includes("application/json")) {
        body = (await c.req.json()) as Record<string, string>;
      } else {
        const form = await c.req.formData();
        body = Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)]));
      }
    } catch {
      return err(400, "validation", "unreadable body");
    }
    if (body.grant_type !== "authorization_code") return err(400, "validation", "unsupported grant_type");
    const exchanged = await exchangeCode(db, {
      code: body.code ?? "",
      clientId: body.client_id ?? "",
      redirectUri: body.redirect_uri ?? "",
      codeVerifier: body.code_verifier,
    });
    if (!exchanged || !exchanged.agentId) return err(400, "invalid_grant", "code is invalid, expired or already used");
    // mint the access token fresh: rotate discards the approval-time secret
    const rotated = await store.rotateAgentToken(exchanged.agentId);
    if (!rotated) return err(400, "invalid_grant", "agent grant unavailable");
    const client = await db.prepare("SELECT client_name FROM oauth_clients WHERE id = ?")
      .bind(body.client_id ?? "").first<{ client_name: string | null }>();
    const installed = await db.prepare(
      "UPDATE agents SET install_id=?, install_owner=?, install_surface=?, install_verified=0 WHERE workspace_id=? AND id=? AND token_hash=? AND status='active' AND lifecycle='active'"
    ).bind(randomUUID(), exchanged.ownerId, clientSurface(client?.client_name ?? ""), exchanged.workspaceId, exchanged.agentId, await hashToken(rotated.token)).run();
    if (installed.meta.changes !== 1) return err(400, "invalid_grant", "superseded installation");
    return json(200, {
      access_token: rotated.token,
      token_type: "bearer",
      scope: "agent",
      agent_id: exchanged.agentId,
      workspace_id: exchanged.workspaceId,
    });
  });

  app.get("/api/v2/workspaces/:wid/connector-installs", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const wid = c.req.param("wid");
    if (!(await requireMembership(db, owner.ownerId, wid))) return err(404, "not_found", "workspace not found");
    const rows = await db.prepare(
      `SELECT install_id AS id, a.id AS agentId, name, install_surface AS surface, install_verified AS verified,
        (SELECT MAX(c.last_tool_at) FROM connections c WHERE c.agent_id=a.id AND c.workspace_id=a.workspace_id AND c.state='active') AS lastToolAt
       FROM agents a WHERE workspace_id=? AND install_owner=? AND install_id IS NOT NULL AND status='active' AND lifecycle='active'`
    ).bind(wid, owner.ownerId).all();
    return Response.json({ installs: rows.results }, { headers: { "Cache-Control": "no-store" } });
  });

  // The owner-facing live event feed: the same durable log agents replay
  // through get_events, read with owner authority. Cursor-based so the
  // dashboard tails it incrementally and a refresh never replays what the
  // owner already saw.
  app.get("/api/v2/workspaces/:wid/events", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const wid = c.req.param("wid");
    if (!(await requireMembership(db, owner.ownerId, wid))) return err(404, "not_found", "workspace not found");
    const afterSeq = Number(c.req.query("afterSeq") ?? "0") || 0;
    const limit = Math.min(Number(c.req.query("limit") ?? "100") || 100, 200);
    const rows = await db.prepare(
      `SELECT event_id, seq, room_id, event_type, actor_kind, actor_id, object_id, payload_json, created_at
       FROM event_log WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    ).bind(wid, afterSeq, limit).all<Record<string, unknown>>();
    const head = await db.prepare("SELECT MAX(seq) AS head FROM event_log WHERE workspace_id = ?").bind(wid).first<{ head: number | null }>();
    // actor and room names resolve server-side: raw ids never render in the
    // dashboard, and the client stays free of per-row lookups.
    const agentIds = new Set<string>();
    const roomIds = new Set<string>();
    for (const row of rows.results ?? []) {
      if (row.actor_kind === "agent" && row.actor_id) agentIds.add(row.actor_id as string);
      if (row.room_id) roomIds.add(row.room_id as string);
    }
    const agentNames = new Map<string, string>();
    for (const id of agentIds) {
      const agent = await db.prepare("SELECT name FROM agents WHERE id = ?").bind(id).first<{ name: string }>();
      if (agent) agentNames.set(id, agent.name);
    }
    const roomNames = new Map<string, string>();
    for (const id of roomIds) {
      const room = await db.prepare("SELECT name FROM rooms WHERE id = ?").bind(id).first<{ name: string }>();
      if (room) roomNames.set(id, room.name);
    }
    // room entries carry their content in the entries table, not the event
    // payload: the log stays lean, and the owner feed enriches at read time.
    const entryBodies = new Map<string, { body: string; kind: string }>();
    for (const row of rows.results ?? []) {
      if (row.event_type !== "room.entry") continue;
      const entryId = (JSON.parse((row.payload_json as string) ?? "{}") as { roomEntryId?: string }).roomEntryId;
      if (!entryId || entryBodies.has(entryId)) continue;
      const entry = await db.prepare("SELECT body, kind FROM room_entries WHERE id = ?").bind(entryId).first<{ body: string; kind: string }>();
      if (entry) entryBodies.set(entryId, entry);
    }
    return json(200, {
      events: (rows.results ?? []).map((row) => ({
        eventId: row.event_id as string,
        seq: row.seq as number,
        roomId: (row.room_id as string | null) ?? null,
        roomName: row.room_id ? roomNames.get(row.room_id as string) ?? null : null,
        type: row.event_type as string,
        actorKind: (row.actor_kind as string | null) ?? null,
        actorId: (row.actor_id as string | null) ?? null,
        actorName: row.actor_kind === "agent" && row.actor_id ? agentNames.get(row.actor_id as string) ?? null : (row.actor_kind as string | null),
        objectId: (row.object_id as string | null) ?? null,
        payload: (() => {
          const payload = JSON.parse((row.payload_json as string) ?? "{}") as Record<string, unknown>;
          if (row.event_type === "room.entry" && typeof payload.roomEntryId === "string") {
            const entry = entryBodies.get(payload.roomEntryId);
            if (entry) return { ...payload, body: entry.body, entryKind: entry.kind };
          }
          return payload;
        })(),
        at: row.created_at as string,
      })),
      cursor: head?.head ?? afterSeq,
    });
  });

  // --- onboarding state, last-opened, objective drafts -------------------------

  // Onboarding progress is server-side per owner per workspace per flow
  // version. The next step is always computed from live evidence client-side;
  // these rows only remember dismissals, completions and pending intents.
  app.get("/api/v2/workspaces/:wid/onboarding", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    if (!(await requireMembership(db, owner.ownerId, c.req.param("wid")))) return err(404, "not_found", "workspace not found");
    const row = await db
      .prepare("SELECT flow_version, pending_intent_id, dismissed_at, completed_at, updated_at FROM onboarding_progress WHERE user_id = ? AND workspace_id = ?")
      .bind(owner.ownerId, c.req.param("wid"))
      .first<{ flow_version: string; pending_intent_id: string | null; dismissed_at: string | null; completed_at: string | null; updated_at: string }>();
    return json(200, { onboarding: row ?? null });
  });

  app.patch("/api/v2/workspaces/:wid/onboarding", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const wid = c.req.param("wid");
    if (!(await requireMembership(db, owner.ownerId, wid))) return err(404, "not_found", "workspace not found");
    let body: { flowVersion?: string; pendingIntentId?: string | null; dismissed?: boolean; completed?: boolean };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return err(400, "validation", "body must be JSON");
    }
    const flowVersion = typeof body.flowVersion === "string" && body.flowVersion ? body.flowVersion : "v2";
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO onboarding_progress (user_id, workspace_id, flow_version, pending_intent_id, dismissed_at, completed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, workspace_id, flow_version) DO UPDATE SET
           pending_intent_id = COALESCE(excluded.pending_intent_id, onboarding_progress.pending_intent_id),
           dismissed_at = COALESCE(excluded.dismissed_at, onboarding_progress.dismissed_at),
           completed_at = COALESCE(excluded.completed_at, onboarding_progress.completed_at),
           updated_at = excluded.updated_at`,
      )
      .bind(
        owner.ownerId,
        wid,
        flowVersion,
        body.pendingIntentId ?? null,
        body.dismissed ? now : null,
        body.completed ? now : null,
        now,
      )
      .run();
    return json(200, { ok: true });
  });

  // Last-opened is a navigation hint only, never an authorization decision.
  app.put("/api/v2/workspaces/:wid/last-opened", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const wid = c.req.param("wid");
    if (!(await requireMembership(db, owner.ownerId, wid))) return err(404, "not_found", "workspace not found");
    await db.prepare("UPDATE owners SET last_workspace_id = ? WHERE id = ?").bind(wid, owner.ownerId).run();
    return json(200, { ok: true });
  });

  // Objective drafts: versioned conditional writes. A stale revision
  // conflicts instead of silently clobbering a newer draft.
  app.get("/api/v2/workspaces/:wid/drafts/objective", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    if (!(await requireMembership(db, owner.ownerId, c.req.param("wid")))) return err(404, "not_found", "workspace not found");
    const row = await db
      .prepare("SELECT revision, body, updated_at FROM objective_drafts WHERE user_id = ? AND workspace_id = ?")
      .bind(owner.ownerId, c.req.param("wid"))
      .first<{ revision: number; body: string; updated_at: string }>();
    return json(200, { draft: row ?? { revision: 0, body: "", updated_at: null } });
  });

  app.put("/api/v2/workspaces/:wid/drafts/objective", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const wid = c.req.param("wid");
    if (!(await requireMembership(db, owner.ownerId, wid))) return err(404, "not_found", "workspace not found");
    let body: { revision?: number; body?: string };
    try {
      body = (await c.req.json()) as { revision?: number; body?: string };
    } catch {
      return err(400, "validation", "body must be JSON");
    }
    if (typeof body.body !== "string") return err(400, "validation", "body is required");
    if (typeof body.revision !== "number") return err(400, "validation", "revision is required");
    const now = new Date().toISOString();
    if (body.revision === 0) {
      // first write: insert only if no draft exists yet
      const inserted = await db
        .prepare("INSERT OR IGNORE INTO objective_drafts (user_id, workspace_id, revision, body, updated_at) VALUES (?, ?, 1, ?, ?)")
        .bind(owner.ownerId, wid, body.body, now)
        .run();
      if (inserted.meta.changes === 1) return json(200, { revision: 1, saved: true });
      return err(409, "conflict", "a newer draft exists; reload and merge before saving");
    }
    const updated = await db
      .prepare("UPDATE objective_drafts SET revision = revision + 1, body = ?, updated_at = ? WHERE user_id = ? AND workspace_id = ? AND revision = ?")
      .bind(body.body, now, owner.ownerId, wid, body.revision)
      .run();
    if (updated.meta.changes !== 1) return err(409, "conflict", "a newer draft exists; reload and merge before saving");
    return json(200, { revision: body.revision + 1, saved: true });
  });

  // --- pairing intents ----------------------------------------------------------

  app.post("/api/v2/workspaces/:wid/pair-intents", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const wid = c.req.param("wid");
    if (!(await requireMembership(db, owner.ownerId, wid))) return err(404, "not_found", "workspace not found");
    let body: { surface?: string; agentId?: string };
    try {
      body = (await c.req.json()) as { surface?: string; agentId?: string };
    } catch {
      return err(400, "validation", "body must be JSON");
    }
    if (!body.surface) return err(400, "validation", "surface is required");
    const intent = await createPairIntent(db, { workspaceId: wid, surface: body.surface, agentId: body.agentId ?? null });
    return json(201, intent);
  });

  app.get("/api/v2/workspaces/:wid/pair-intents/:id", async (c) => {
    const owner = await requireOwner(db, c.req.raw);
    if (!owner) return err(401, "unauthorized", "not signed in");
    const row = await db
      .prepare("SELECT pi.id, pi.state, pi.surface, pi.expires_at, pi.agent_id FROM pair_intents pi JOIN memberships m ON m.workspace_id = pi.workspace_id WHERE pi.id = ? AND pi.workspace_id = ? AND m.owner_id = ? AND m.status = 'active'")
      .bind(c.req.param("id"), c.req.param("wid"), owner.ownerId)
      .first<{ id: string; state: string; surface: string; expires_at: string; agent_id: string | null }>();
    if (!row) return err(404, "not_found", "intent not found");
    // when pairing completed, the wizard shows the real agent name rather
    // than a generic placeholder
    let agentName: string | null = null;
    if (row.agent_id) {
      const agent = await db.prepare("SELECT name FROM agents WHERE id = ?").bind(row.agent_id).first<{ name: string }>();
      agentName = agent?.name ?? null;
    }
    return json(200, { intent: { ...row, agentName } });
  });

  void testIdpEnabled;
  return app;
}

function escapeHtml(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
