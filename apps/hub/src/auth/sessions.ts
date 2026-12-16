// Owner sessions: browser sign-in state for humans. Only hashes are stored.
// Sliding expiry with an absolute cap; revocation is immediate and scoped.

import { createHash, randomBytes } from "node:crypto";

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(`agoses:${token}`).digest("hex");
}

export function newSessionToken(): string {
  return `ags_${randomBytes(24).toString("hex")}`;
}

const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // sliding, two weeks
const SESSION_ABSOLUTE_MS = 90 * 24 * 60 * 60 * 1000; // absolute cap, ninety days

export interface OwnerSessionRow {
  hash: string;
  owner_id: string;
  created_at: string;
  expires_at: string;
  absolute_expires_at: string;
  last_used_at: string;
  revoked_at: string | null;
}

export async function createOwnerSession(db: D1Database, ownerId: string): Promise<{ token: string; expiresAt: string }> {
  const token = newSessionToken();
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
  await db
    .prepare("INSERT INTO owner_sessions (hash, owner_id, created_at, expires_at, absolute_expires_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)")
    .bind(hashSessionToken(token), ownerId, new Date(now).toISOString(), expiresAt, new Date(now + SESSION_ABSOLUTE_MS).toISOString(), new Date(now).toISOString())
    .run();
  return { token, expiresAt };
}

// Verify a session token and slide its expiry forward. Returns null for
// unknown, revoked or expired sessions. The slide is cheap enough to run on
// every authenticated call and keeps active users signed in while inactive
// sessions die on schedule.
export async function verifyOwnerSession(db: D1Database, token: string): Promise<{ ownerId: string; sessionHash: string } | null> {
  const hash = hashSessionToken(token);
  const now = new Date().toISOString();
  const row = await db
    .prepare("SELECT * FROM owner_sessions WHERE hash = ? AND revoked_at IS NULL AND expires_at > ? AND absolute_expires_at > ?")
    .bind(hash, now, now)
    .first<OwnerSessionRow>();
  if (!row) return null;
  // suspended owners lose access immediately, even with a live session
  const owner = await db.prepare("SELECT status FROM owners WHERE id = ?").bind(row.owner_id).first<{ status: string }>();
  if (!owner || owner.status !== "active") return null;
  const slideTo = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await db.prepare("UPDATE owner_sessions SET expires_at = ?, last_used_at = ? WHERE hash = ?").bind(slideTo, now, hash).run();
  return { ownerId: row.owner_id, sessionHash: hash };
}

export async function revokeOwnerSession(db: D1Database, sessionHash: string): Promise<void> {
  await db.prepare("UPDATE owner_sessions SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL").bind(new Date().toISOString(), sessionHash).run();
}

export async function revokeAllOwnerSessions(db: D1Database, ownerId: string): Promise<void> {
  await db.prepare("UPDATE owner_sessions SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL").bind(new Date().toISOString(), ownerId).run();
}

// Extract the session token from the request cookie header. The cookie is
// HttpOnly and SameSite=Lax; the dashboard never reads it from JavaScript.
export function sessionTokenFromRequest(request: Request): string | null {
  const cookie = request.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "ag_session") return rest.join("=") || null;
  }
  return null;
}

export function sessionCookie(token: string, expiresAt: string, secure: boolean): string {
  const parts = [`ag_session=${token}`, "Path=/", "HttpOnly", "SameSite=Lax", `Expires=${new Date(expiresAt).toUTCString()}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(): string {
  return "ag_session=; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT";
}
