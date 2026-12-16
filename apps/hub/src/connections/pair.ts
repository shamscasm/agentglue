// Server-authoritative pairing. A pairing intent is a short-lived invitation
// the owner creates for one surface. The agent's client proves it can perform
// two authenticated round trips by answering a server challenge after quoting
// the display code. Neither the code alone, nor a clipboard copy, nor an
// initialize handshake ever verifies a connection.

import { createHash, randomBytes } from "node:crypto";

function hashCode(normalized: string): string {
  return createHash("sha256").update(`agpair:${normalized}`).digest("hex");
}

// 12 characters of unambiguous base32 (no 0/O/1/I), grouped in fours for
// humans. The normalized form strips dashes and case.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function newDisplayCode(): string {
  const bytes = randomBytes(12);
  let raw = "";
  // modulo the real alphabet length: indexing past the end would splice the
  // string "undefined" into display codes
  for (let i = 0; i < 12; i++) raw += ALPHABET[bytes[i]! % ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function normalizeCode(input: string): string {
  return input.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

export function hashDisplayCode(input: string): string {
  return hashCode(normalizeCode(input));
}

const INTENT_TTL_MS = 10 * 60 * 1000;
const CHALLENGE_TTL_MS = 90 * 1000;

export interface PairIntentRow {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  surface: string;
  code_hash: string;
  state: string;
  grant_id: string | null;
  challenge_hash: string | null;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

export async function createPairIntent(
  db: D1Database,
  input: { workspaceId: string; surface: string; agentId: string | null },
): Promise<{ intentId: string; code: string; expiresAt: string }> {
  const code = newDisplayCode();
  const id = `pi_${randomBytes(12).toString("hex")}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + INTENT_TTL_MS).toISOString();
  await db
    .prepare("INSERT INTO pair_intents (id, workspace_id, agent_id, surface, code_hash, state, grant_id, challenge_hash, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL, ?)")
    .bind(id, input.workspaceId, input.agentId, input.surface, hashDisplayCode(code), expiresAt, now.toISOString())
    .run();
  return { intentId: id, code, expiresAt };
}

// Connection failure telemetry: which integrations fail to connect is a
// product-health signal the admin overview reads. The event carries the
// surface (platform) when known and never carries the code or challenge.
async function emitPairingFailure(db: D1Database, workspaceId: string, surface: string | null, reason: string): Promise<void> {
  try {
    const { emitAnalytics } = await import("../auth/analytics.js");
    await emitAnalytics(db, { event: "connection_failed", workspaceId, meta: { platform: surface ?? "unknown", reason } });
  } catch {
    // telemetry never breaks pairing
  }
}

// Step one: the authenticated agent quotes the display code. Verifies the
// intent exists in the caller's own workspace, is pending and unexpired, and
// when the intent is bound to an identity, matches the caller. Returns a
// server challenge the caller must echo in a second authenticated call.
export async function beginPairingConfirmation(
  db: D1Database,
  input: { workspaceId: string; agentId: string; code: string },
): Promise<{ ok: true; challengeId: string; echo: string; expiresAt: string } | { ok: false; error: string }> {
  const now = new Date().toISOString();
  const intent = await db
    .prepare("SELECT * FROM pair_intents WHERE code_hash = ? AND workspace_id = ?")
    .bind(hashDisplayCode(input.code), input.workspaceId)
    .first<PairIntentRow>();
  // generic mismatch for foreign or unknown codes: no roster leaks
  if (!intent) return { ok: false, error: "this code does not match a pending connection here; check the team or start again" };
  if (intent.state !== "pending" && intent.state !== "challenged") return { ok: false, error: "this code was already used or cancelled; start again" };
  if (intent.expires_at <= now) {
    await db.prepare("UPDATE pair_intents SET state = 'expired' WHERE id = ? AND state IN ('pending', 'challenged')").bind(intent.id).run();
    await emitPairingFailure(db, input.workspaceId, intent.surface, "code_expired");
    return { ok: false, error: "this code expired; generate a fresh one" };
  }
  if (intent.agent_id && intent.agent_id !== input.agentId) {
    return { ok: false, error: "this code belongs to another connection; switch teams or start again" };
  }

  const challengeId = `pch_${randomBytes(12).toString("hex")}`;
  const echo = randomBytes(6).toString("base64url");
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();
  await db
    .prepare("INSERT INTO pair_challenges (id, intent_id, challenge_hash, grant_id, expires_at, consumed_at, created_at) VALUES (?, ?, ?, NULL, ?, NULL, ?)")
    .bind(challengeId, intent.id, hashCode(echo), expiresAt, now)
    .run();
  await db.prepare("UPDATE pair_intents SET state = 'challenged' WHERE id = ? AND state = 'pending'").bind(intent.id).run();
  return { ok: true, challengeId, echo, expiresAt };
}

// Step two: the caller echoes the challenge through a second authenticated
// call. Consumes exactly once, binds the intent to the agent and marks it
// verified. Replay returns failure rather than double-verifying.
export async function finishPairingConfirmation(
  db: D1Database,
  input: { workspaceId: string; agentId: string; challengeId: string; echo: string },
): Promise<{ ok: true; intentId: string; surface: string } | { ok: false; error: string }> {
  const now = new Date().toISOString();
  const consumed = await db
    .prepare(
      `UPDATE pair_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ? AND challenge_hash = ?
       AND intent_id IN (SELECT id FROM pair_intents WHERE workspace_id = ?)`,
    )
    .bind(now, input.challengeId, now, hashCode(input.echo), input.workspaceId)
    .run();
  if (consumed.meta.changes !== 1) {
    await emitPairingFailure(db, input.workspaceId, null, "challenge_mismatch");
    return { ok: false, error: "challenge expired, already used or mismatched; start the confirmation again" };
  }
  const challenge = await db.prepare("SELECT intent_id FROM pair_challenges WHERE id = ?").bind(input.challengeId).first<{ intent_id: string }>();
  if (!challenge) return { ok: false, error: "challenge unknown" };
  const bound = await db
    .prepare("UPDATE pair_intents SET state = 'verified', consumed_at = ?, agent_id = COALESCE(agent_id, ?) WHERE id = ? AND state IN ('challenged', 'pending') AND (agent_id IS NULL OR agent_id = ?)")
    .bind(now, input.agentId, challenge.intent_id, input.agentId)
    .run();
  if (bound.meta.changes !== 1) return { ok: false, error: "this code belongs to another connection; switch teams or start again" };
  const intent = await db.prepare("SELECT surface FROM pair_intents WHERE id = ?").bind(challenge.intent_id).first<{ surface: string }>();
  return { ok: true, intentId: challenge.intent_id, surface: intent?.surface ?? "unknown" };
}
