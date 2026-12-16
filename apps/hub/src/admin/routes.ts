// Admin HTTP surface. Every route runs requireAdmin first; non-admins get
// the same 404 a missing route would produce so the surface never leaks its
// existence. Reads are audited too: the audit log answers "who looked at
// whom", which is the whole point of having one.

import { Hono } from "hono";
import type { Env } from "../env.js";
import { sessionTokenFromRequest, verifyOwnerSession } from "../auth/sessions.js";
import { auditAdmin, funnelStats, listUsers, onboardingStats, overviewStats, requireAdmin, userDetail } from "./index.js";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function notFound(): Response {
  return json(404, { error: { code: "not_found", message: "Not found." } });
}

export interface AdminRouteDeps {
  db: D1Database;
}

export function createAdminRouter(deps: AdminRouteDeps): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const { db } = deps;

  // Authorization gate for every admin route. The order of checks matters:
  // no session, non-admin and unverified email all collapse into the same
  // 404, so probing can never distinguish them.
  app.use("*", async (c, next) => {
    const token = sessionTokenFromRequest(c.req.raw);
    if (!token) return notFound();
    const session = await verifyOwnerSession(db, token);
    if (!session) return notFound();
    const admin = await requireAdmin(db, c.env, session.ownerId);
    if (!admin) return notFound();
    c.set("admin" as never, admin as never);
    return next();
  });

  // The session-probing endpoint the /admin shell uses to decide whether to
  // render or redirect. Returns only the admin's own email.
  app.get("/session", async (c) => {
    const admin = c.get("admin" as never) as { ownerId: string; email: string };
    return json(200, { admin: { email: admin.email } });
  });

  app.get("/overview", async (c) => {
    const admin = c.get("admin" as never) as { ownerId: string };
    const url = new URL(c.req.url);
    const range = {
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
    };
    const stats = await overviewStats(db, range);
    const funnel = await funnelStats(db);
    const onboarding = await onboardingStats(db);
    await auditAdmin(db, { adminOwnerId: admin.ownerId, action: "overview.read" });
    return json(200, { stats, funnel, onboarding });
  });

  app.get("/users", async (c) => {
    const admin = c.get("admin" as never) as { ownerId: string };
    const url = new URL(c.req.url);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? "50") || 50, 200);
    const offset = Math.max(Number(url.searchParams.get("offset") ?? "0") || 0, 0);
    const result = await listUsers(db, {
      search: url.searchParams.get("search") ?? undefined,
      status: url.searchParams.get("status") ?? undefined,
      sort: url.searchParams.get("sort") ?? undefined,
      dir: url.searchParams.get("dir") === "asc" ? "asc" : "desc",
      limit,
      offset,
    });
    await auditAdmin(db, { adminOwnerId: admin.ownerId, action: "users.list", detail: { search: url.searchParams.get("search") ?? null } });
    return json(200, result);
  });

  app.get("/users/:id", async (c) => {
    const admin = c.get("admin" as never) as { ownerId: string };
    const detail = await userDetail(db, c.req.param("id"));
    if (!detail) return notFound();
    await auditAdmin(db, { adminOwnerId: admin.ownerId, action: "users.read", targetOwnerId: c.req.param("id") });
    return json(200, detail);
  });

  // CSV export of the directory: the same fields the table shows, never
  // credentials or content. Audited as an export since it leaves the system.
  app.get("/users.csv", async (c) => {
    const admin = c.get("admin" as never) as { ownerId: string };
    const { users } = await listUsers(db, { limit: 10000, offset: 0 });
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = "id,email,full_name,provider,created_at,last_login_at,last_active_at,status,workspace_count,agent_count";
    const lines = (users as Record<string, unknown>[]).map((u) =>
      [u.id, u.email, u.full_name, u.provider, u.created_at, u.last_login_at, u.last_active_at, u.status, u.workspace_count, u.agent_count].map(esc).join(","),
    );
    await auditAdmin(db, { adminOwnerId: admin.ownerId, action: "users.export_csv", detail: { rows: users.length } });
    return new Response([header, ...lines].join("\n"), {
      status: 200,
      headers: { "content-type": "text/csv", "content-disposition": "attachment; filename=agentglue-users.csv" },
    });
  });

  // Suspension: flips status, records the reason, and revokes every live
  // session so access dies immediately. An admin cannot suspend themselves;
  // losing access mid-incident is how lockouts happen.
  app.post("/users/:id/suspend", async (c) => {
    const admin = c.get("admin" as never) as { ownerId: string };
    const target = c.req.param("id");
    if (target === admin.ownerId) {
      return json(400, { error: { code: "self_suspension", message: "You cannot suspend your own account." } });
    }
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const owner = await db.prepare("SELECT id, status FROM owners WHERE id = ?").bind(target).first<{ id: string; status: string }>();
    if (!owner) return notFound();
    if (owner.status === "suspended") return json(200, { ok: true, already: true });
    const now = new Date().toISOString();
    await db.prepare("UPDATE owners SET status = 'suspended', suspended_at = ?, suspension_reason = ? WHERE id = ?").bind(now, (body.reason ?? "").slice(0, 500) || null, target).run();
    await db.prepare("UPDATE owner_sessions SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL").bind(now, target).run();
    await auditAdmin(db, { adminOwnerId: admin.ownerId, action: "users.suspend", targetOwnerId: target, detail: { reason: body.reason ?? null } });
    return json(200, { ok: true });
  });

  app.post("/users/:id/reactivate", async (c) => {
    const admin = c.get("admin" as never) as { ownerId: string };
    const target = c.req.param("id");
    const owner = await db.prepare("SELECT id, status FROM owners WHERE id = ?").bind(target).first<{ id: string; status: string }>();
    if (!owner) return notFound();
    if (owner.status !== "suspended") return json(200, { ok: true, already: true });
    await db.prepare("UPDATE owners SET status = 'active', suspended_at = NULL, suspension_reason = NULL WHERE id = ?").bind(target).run();
    await auditAdmin(db, { adminOwnerId: admin.ownerId, action: "users.reactivate", targetOwnerId: target });
    return json(200, { ok: true });
  });

  // The audit log itself, newest first. Only admins ever read it.
  app.get("/audit", async (c) => {
    const rows = await db
      .prepare(
        `SELECT a.id, a.action, a.created_at, a.detail_json, a.target_owner_id,
          admin.email as admin_email, target.email as target_email
         FROM admin_audit a
         LEFT JOIN owners admin ON admin.id = a.admin_owner_id
         LEFT JOIN owners target ON target.id = a.target_owner_id
         ORDER BY a.created_at DESC LIMIT 200`,
      )
      .all<Record<string, unknown>>();
    return json(200, {
      entries: (rows.results ?? []).map((r) => ({
        id: r.id,
        action: r.action,
        at: r.created_at,
        admin: r.admin_email ?? null,
        target: r.target_email ?? null,
        detail: r.detail_json ? JSON.parse(r.detail_json as string) : null,
      })),
    });
  });

  return app;
}
