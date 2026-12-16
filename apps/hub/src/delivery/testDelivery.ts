// Challenge-based delivery verification. A random challenge is pushed through
// the exact transport under test: a live agent socket frame or a webhook
// delivery. The plaintext never persists and never appears in any API or
// pollable path, so the only way an agent can echo it is by actually
// receiving the push. A correct echo through the bound connection promotes
// that connection's verified mode; anything else proves nothing.

import { createHash, randomBytes } from "node:crypto";

export function hashChallenge(challenge: string): string {
  return createHash("sha256").update(`agdlv:${challenge}`).digest("hex");
}

export function newChallenge(): string {
  return `agc-${randomBytes(12).toString("hex")}`;
}

export function newTestId(): string {
  return `dt_${randomBytes(12).toString("hex")}`;
}

export const DELIVERY_TEST_TTL_SECONDS = 180;

export interface DeliveryTestRow {
  id: string;
  workspace_id: string;
  agent_id: string;
  connection_id: string;
  route: string;
  challenge_hash: string;
  state: "created" | "pushed" | "acknowledged" | "expired" | "failed" | "no_route";
  created_at: string;
  pushed_at: string | null;
  acknowledged_at: string | null;
  expires_at: string;
  error: string | null;
  stages_json: string;
}

export interface StageTimings {
  createdToPushedMs?: number;
  pushedToAckMs?: number;
  totalMs?: number;
}

export function computeStages(row: DeliveryTestRow): StageTimings {
  const created = Date.parse(row.created_at);
  const stages: StageTimings = {};
  if (row.pushed_at) {
    stages.createdToPushedMs = Date.parse(row.pushed_at) - created;
    if (row.acknowledged_at) {
      stages.pushedToAckMs = Date.parse(row.acknowledged_at) - Date.parse(row.pushed_at);
      stages.totalMs = Date.parse(row.acknowledged_at) - created;
    }
  }
  return stages;
}

// The frame pushed through a live socket. Unlike regular work hints this
// frame carries content deliberately: the challenge is the payload, because
// the test exists to prove the transport can deliver content unattended.
export function testFrame(input: { testId: string; challenge: string }): string {
  return JSON.stringify({ v: 1, type: "delivery.test", testId: input.testId, challenge: input.challenge });
}

// Acknowledge a test: the agent presents the plaintext challenge it received.
// Every binding is checked: the challenge matches an unexpired test, the
// authenticated agent is the tested agent, the connection is still live and
// the test has not already been consumed. Returns the updated row or an
// error reason. Single use is enforced by the state transition.
export async function acknowledgeDeliveryTest(
  db: D1Database,
  input: { agentId: string; challenge: string },
): Promise<{ ok: boolean; error?: string; row?: DeliveryTestRow }> {
  const hash = hashChallenge(input.challenge);
  const row = await db.prepare("SELECT * FROM delivery_tests WHERE challenge_hash = ?").bind(hash).first<DeliveryTestRow>();
  if (!row) return { ok: false, error: "unknown challenge" };
  if (row.agent_id !== input.agentId) return { ok: false, error: "this challenge was not issued to you" };
  const now = new Date().toISOString();
  if (row.expires_at < now) {
    if (row.state !== "acknowledged") await db.prepare("UPDATE delivery_tests SET state = 'expired' WHERE id = ? AND state != 'acknowledged'").bind(row.id).run();
    return { ok: false, error: "the challenge has expired" };
  }
  if (row.state === "acknowledged") return { ok: false, error: "challenge already consumed" };
  if (row.state !== "pushed") return { ok: false, error: `challenge was never delivered (state: ${row.state})` };
  const connection = await db.prepare("SELECT id FROM connections WHERE id = ? AND state != 'revoked'").bind(row.connection_id).first();
  if (!connection) return { ok: false, error: "the tested connection no longer exists" };
  // the compare-and-swap makes the acknowledgment single use even under
  // concurrent echoes: only the first transition out of pushed lands.
  const result = await db
    .prepare("UPDATE delivery_tests SET state = 'acknowledged', acknowledged_at = ? WHERE id = ? AND state = 'pushed'")
    .bind(now, row.id)
    .run();
  if (result.meta.changes !== 1) return { ok: false, error: "challenge already consumed" };
  await db.prepare("UPDATE connections SET verified_mode = ?, verified_at = ? WHERE id = ? AND state != 'revoked'").bind(row.route, now, row.connection_id).run();
  const updated = await db.prepare("SELECT * FROM delivery_tests WHERE id = ?").bind(row.id).first<DeliveryTestRow>();
  return { ok: true, row: updated ?? { ...row, state: "acknowledged", acknowledged_at: now } };
}

export function projectDeliveryTest(row: DeliveryTestRow): Record<string, unknown> {
  return {
    id: row.id,
    route: row.route,
    state: row.state,
    createdAt: row.created_at,
    pushedAt: row.pushed_at,
    acknowledgedAt: row.acknowledged_at,
    expiresAt: row.expires_at,
    error: row.error,
    stages: computeStages(row),
  };
}
