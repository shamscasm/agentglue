// First-login provisioning. A verified sign-in resolves or creates the owner
// identity and exactly one default workspace with its owner membership,
// atomically enough that concurrent callbacks cannot create two defaults.

import { randomBytes } from "node:crypto";

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

export interface ProvisionResult {
  ownerId: string;
  workspaceId: string;
  createdWorkspace: boolean;
}

// Resolve the owner by verified issuer and subject, creating the row on
// first sight. INSERT OR IGNORE plus a follow-up select means concurrent
// first logins converge on the same identity row.
export interface OwnerProfile {
  issuer: string;
  subject: string;
  email?: string;
  emailVerified?: boolean;
  fullName?: string;
  picture?: string;
}

// Resolve the owner by verified issuer and subject, creating the row on
// first sight. Profile claims come from the verified identity token and are
// refreshed on every login, so a name or picture change at the provider
// propagates. Attribution is written only at creation: later logins never
// overwrite where the owner originally came from.
export async function resolveOwner(
  db: D1Database,
  input: OwnerProfile,
  attribution?: { referrer: string | null; utmJson: string | null; visitorId?: string | null },
): Promise<{ ownerId: string; created: boolean }> {
  const now = new Date().toISOString();
  const existing = await db.prepare("SELECT id FROM owners WHERE issuer = ? AND subject = ?").bind(input.issuer, input.subject).first<{ id: string }>();
  if (existing) {
    // Verification belongs to the email, not the account. The flag is exactly
    // what the current verified token asserts about the current provider
    // email: a changed email inherits nothing, a withdrawn verification
    // clears immediately, and an absent email claim leaves both untouched.
    // Admin authorization depends on this never being sticky.
    if (input.email !== undefined) {
      await db
        .prepare("UPDATE owners SET email = ?, full_name = COALESCE(?, full_name), picture = COALESCE(?, picture), email_verified = ?, last_login_at = ?, last_active_at = ? WHERE id = ?")
        .bind(input.email ?? null, input.fullName ?? null, input.picture ?? null, input.emailVerified === true ? 1 : 0, now, now, existing.id)
        .run();
    } else {
      await db
        .prepare("UPDATE owners SET full_name = COALESCE(?, full_name), picture = COALESCE(?, picture), last_login_at = ?, last_active_at = ? WHERE id = ?")
        .bind(input.fullName ?? null, input.picture ?? null, now, now, existing.id)
        .run();
    }
    return { ownerId: existing.id, created: false };
  }
  const id = newId("ow");
  const provider = input.issuer.includes("google") ? "google" : input.issuer.includes("test-idp") ? "test" : input.issuer;
  await db
    .prepare(
      "INSERT OR IGNORE INTO owners (id, issuer, subject, created_at, last_workspace_id, email, full_name, picture, email_verified, provider, last_login_at, last_active_at, status, referrer, utm_json, visitor_id) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)",
    )
    .bind(
      id,
      input.issuer,
      input.subject,
      now,
      input.email ?? null,
      input.fullName ?? null,
      input.picture ?? null,
      input.emailVerified ? 1 : 0,
      provider,
      now,
      now,
      attribution?.referrer ?? null,
      attribution?.utmJson ?? null,
      attribution?.visitorId ?? null,
    )
    .run();
  const row = await db.prepare("SELECT id FROM owners WHERE issuer = ? AND subject = ?").bind(input.issuer, input.subject).first<{ id: string }>();
  if (!row) throw new Error("owner provisioning failed");
  return { ownerId: row.id, created: true };
}

// Ensure the owner has a default workspace. The single-winner gate is an
// INSERT OR IGNORE into a keyed provisioning row: exactly one concurrent
// caller wins the right to create the workspace. Losers wait briefly for the
// winner's membership to appear, then read it. A deleted workspace is never
// silently recreated: the gate row persists, so later logins simply find no
// membership and provision nothing automatically.
export async function ensureDefaultWorkspace(
  db: D1Database,
  ownerId: string,
  createWorkspace: (input: { name: string; mode: "peer" }) => Promise<{ id: string }>,
): Promise<{ workspaceId: string; createdWorkspace: boolean } | null> {
  const membership = await db.prepare("SELECT workspace_id FROM memberships WHERE owner_id = ? AND status = 'active' ORDER BY created_at ASC LIMIT 1").bind(ownerId).first<{ workspace_id: string }>();
  if (membership) return { workspaceId: membership.workspace_id, createdWorkspace: false };

  // provisioning gate: keyed to the owner, inserted once ever
  const gate = await db.prepare("INSERT OR IGNORE INTO owner_provisioning (owner_id, created_at) VALUES (?, ?)").bind(ownerId, new Date().toISOString()).run();

  if (gate.meta.changes === 1) {
    // this caller won the right to create the default workspace
    const workspace = await createWorkspace({ name: "My team", mode: "peer" });
    await db
      .prepare("INSERT OR IGNORE INTO memberships (owner_id, workspace_id, role, status, version, created_at) VALUES (?, ?, 'owner', 'active', 1, ?)")
      .bind(ownerId, workspace.id, new Date().toISOString())
      .run();
    return { workspaceId: workspace.id, createdWorkspace: true };
  }

  // another concurrent login is creating it: wait briefly for the membership
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((r) => setTimeout(r, 100));
    const retry = await db.prepare("SELECT workspace_id FROM memberships WHERE owner_id = ? AND status = 'active' ORDER BY created_at ASC LIMIT 1").bind(ownerId).first<{ workspace_id: string }>();
    if (retry) return { workspaceId: retry.workspace_id, createdWorkspace: false };
  }
  return null;
}
