// Agent lifecycle operations. The invariant that matters: once an agent is
// disconnected, nothing anywhere in the system can reach it, route to it, or
// act as it. Every credential, subscription, pending authorization, socket
// session and wake route dies in the same operation. Removal adds task
// handling and roster semantics; deletion adds identity scrubbing.
// Attribution is never destroyed: entries, messages and completed work keep
// their authorship.

import { randomBytes } from "node:crypto";
import type { Store } from "@agentglue/shared";

export type LifecycleState = "active" | "paused" | "disconnected" | "removed";

export interface LifecycleResult {
  ok: boolean;
  state?: LifecycleState;
  error?: string;
  // what the operation touched, so the UI can explain exactly what happened
  effects: string[];
}

function unmatchableHash(): string {
  // revocation by destruction: the stored hash is overwritten with random
  // bytes that no presented token can ever match, because no token exists
  // that hashes to them. The old credential dies this instant, everywhere.
  return `revoked_${randomBytes(24).toString("hex")}`;
}

// The full invalidation pass, shared by disconnect, remove and delete.
// Ordered so the credential dies first: even if something later fails, no
// caller holding the old token can ever act again.
export async function invalidateAgentAccess(db: D1Database, agentId: string): Promise<string[]> {
  const effects: string[] = [];
  const now = new Date().toISOString();

  const cred = await db.prepare("UPDATE agents SET token_hash = ?, install_id = NULL, install_owner = NULL, install_surface = NULL, install_verified = 0 WHERE id = ?").bind(unmatchableHash(), agentId).run();
  if (cred.meta.changes === 1) effects.push("credentials revoked");

  // A code approved before disconnection must not mint a replacement key.
  await db.prepare("UPDATE oauth_codes SET consumed_at = ? WHERE agent_id = ? AND consumed_at IS NULL").bind(now, agentId).run();
  const subs = await db.prepare("DELETE FROM event_subscriptions WHERE agent_id = ?").bind(agentId).run();
  if ((subs.meta.changes ?? 0) > 0) effects.push(`${subs.meta.changes} event subscription(s) deleted`);

  const deliveries = await db
    .prepare("UPDATE event_deliveries SET status = 'failed', last_error = 'subscription disconnected' WHERE status = 'pending' AND subscription_id NOT IN (SELECT id FROM event_subscriptions)")
    .run();
  if ((deliveries.meta.changes ?? 0) > 0) effects.push(`${deliveries.meta.changes} pending event delivery(s) cancelled`);

  // outbox has no cancelled state; skipped is the honest record of a wake
  // that will never fire because its destination is gone.
  const outbox = await db.prepare("UPDATE outbox SET status = 'skipped' WHERE agent_id = ? AND status = 'pending'").bind(agentId).run();
  if ((outbox.meta.changes ?? 0) > 0) effects.push(`${outbox.meta.changes} wake(s) cancelled`);

  const conns = await db.prepare("UPDATE connections SET state = 'revoked', revoked_at = ? WHERE agent_id = ? AND state != 'revoked'").bind(now, agentId).run();
  if ((conns.meta.changes ?? 0) > 0) effects.push(`${conns.meta.changes} connection(s) revoked`);

  const jobs = await db
    .prepare("UPDATE delivery_jobs SET state = 'cancelled' WHERE state IN ('pending', 'leased') AND connection_id IN (SELECT id FROM connections WHERE agent_id = ?)")
    .bind(agentId)
    .run();
  if ((jobs.meta.changes ?? 0) > 0) effects.push(`${jobs.meta.changes} delivery job(s) cancelled`);

  const intents = await db.prepare("UPDATE pair_intents SET state = 'cancelled' WHERE agent_id = ? AND state IN ('pending', 'challenged')").bind(agentId).run();
  if ((intents.meta.changes ?? 0) > 0) effects.push(`${intents.meta.changes} pairing intent(s) cancelled`);

  // outstanding work items stay in the queue but can never be pulled by the
  // dead credential; expiry reclaims them. routing checks lifecycle before
  // enqueueing anything new, so nothing fresh arrives.
  return effects;
}

async function emitLifecycle(db: D1Database, agentId: string, eventType: string): Promise<void> {
  // lifecycle transitions are coordination signals: teammates allocating
  // work need the durable record that an agent left or returned, in the
  // same ordered sequence as everything else.
  try {
    const agent = await db.prepare("SELECT workspace_id FROM agents WHERE id = ?").bind(agentId).first<{ workspace_id: string }>();
    if (!agent) return;
    const { appendEvent } = await import("../events/log.js");
    await appendEvent(db, {
      workspaceId: agent.workspace_id,
      roomId: null,
      eventType,
      actorKind: "owner",
      actorId: "owner",
      objectId: agentId,
      payload: { agentId },
      idempotencyKey: `lifecycle:${eventType}:${agentId}:${Date.now()}`,
      permissionScope: "workspace",
    });
  } catch {
    // the transition itself is durable; emission never blocks it
  }
}

export async function disconnectAgent(db: D1Database, agentId: string): Promise<LifecycleResult> {
  const agent = await db.prepare("SELECT lifecycle FROM agents WHERE id = ?").bind(agentId).first<{ lifecycle: string }>();
  if (!agent) return { ok: false, error: "agent not found", effects: [] };
  if (agent.lifecycle === "removed") return { ok: false, error: "a removed agent cannot be disconnected; it is already fully inactive", effects: [] };
  const effects = await invalidateAgentAccess(db, agentId);
  await db.prepare("UPDATE agents SET lifecycle = 'disconnected', status = 'paused' WHERE id = ?").bind(agentId).run();
  effects.push("agent marked disconnected");
  await emitLifecycle(db, agentId, "agent.disconnected");
  return { ok: true, state: "disconnected", effects };
}

export async function pauseAgent(db: D1Database, agentId: string): Promise<LifecycleResult> {
  const result = await db.prepare("UPDATE agents SET lifecycle = 'paused', status = 'paused' WHERE id = ? AND lifecycle = 'active'").bind(agentId).run();
  if (result.meta.changes !== 1) return { ok: false, error: "only an active agent can be paused", effects: [] };
  return { ok: true, state: "paused", effects: ["agent paused; credentials stay valid but the hub refuses mutating work"] };
}

export async function resumeAgent(db: D1Database, agentId: string): Promise<LifecycleResult> {
  const result = await db.prepare("UPDATE agents SET lifecycle = 'active', status = 'active' WHERE id = ? AND lifecycle = 'paused'").bind(agentId).run();
  if (result.meta.changes !== 1) return { ok: false, error: "only a paused agent can resume; a disconnected agent needs reconnection instead", effects: [] };
  return { ok: true, state: "active", effects: ["agent active again"] };
}

export async function removeAgent(db: D1Database, store: Store, agentId: string): Promise<LifecycleResult> {
  const agent = await db.prepare("SELECT lifecycle, workspace_id FROM agents WHERE id = ?").bind(agentId).first<{ lifecycle: string; workspace_id: string }>();
  if (!agent) return { ok: false, error: "agent not found", effects: [] };
  if (agent.lifecycle === "removed") return { ok: true, state: "removed", effects: ["already removed"] };
  const effects = await invalidateAgentAccess(db, agentId);

  // unfinished tasks return to the open pool with an audit note, so the owner
  // reviews what was in flight instead of it silently dying with the agent.
  const tasks = await db.prepare("SELECT id, title FROM tasks WHERE assigned_to = ? AND status NOT IN ('done', 'cancelled')").bind(agentId).all<{ id: string; title: string }>();
  for (const task of tasks.results ?? []) {
    await db.prepare("UPDATE tasks SET assigned_to = NULL, status = 'open' WHERE id = ?").bind(task.id).run();
    await store.logActivity({
      workspaceId: agent.workspace_id,
      agentId: null,
      kind: "status",
      summary: `task returned to the pool: the assigned agent was removed from the workspace`,
      refType: "task",
      refId: task.id,
    });
  }
  if ((tasks.results ?? []).length > 0) effects.push(`${tasks.results!.length} unfinished task(s) returned to the open pool for owner review`);

  await db.prepare("UPDATE agents SET lifecycle = 'removed', status = 'paused' WHERE id = ?").bind(agentId).run();
  await emitLifecycle(db, agentId, "agent.removed");
  effects.push("agent removed from the workspace; historical attribution preserved");
  return { ok: true, state: "removed", effects };
}

// Permanent deletion. Requires explicit confirmation at the API layer; this
// function assumes the decision is made. Identity fields are scrubbed so no
// personal or provider-identifying detail survives, while the row itself
// stays so historical attribution never dangles.
// Reconnection is the only way back from disconnection: fresh credentials
// plus reactivation in one operation, so there is no state where a valid
// token exists on an inactive agent. Removed agents never come back; a
// removed identity is terminal by design.
export async function reconnectAgent(db: D1Database, store: Store, agentId: string): Promise<LifecycleResult & { token?: string }> {
  const agent = await db.prepare("SELECT lifecycle FROM agents WHERE id = ?").bind(agentId).first<{ lifecycle: string }>();
  if (!agent) return { ok: false, error: "agent not found", effects: [] };
  if (agent.lifecycle === "removed") return { ok: false, error: "a removed agent cannot reconnect; create a new agent identity instead", effects: [] };
  if (agent.lifecycle !== "disconnected") return { ok: false, error: `only a disconnected agent needs reconnection; this agent is ${agent.lifecycle}`, effects: [] };
  const rotated = await store.rotateAgentToken(agentId);
  if (!rotated) return { ok: false, error: "credential rotation failed", effects: [] };
  // Never revive a revoked connection. Old tickets and jobs refer to its id.
  // Allocate a new, empty evidence record when a legacy record already exists.
  const [activated] = await db.batch([
    db.prepare("UPDATE agents SET lifecycle = 'active', status = 'active' WHERE id = ? AND lifecycle = 'disconnected'").bind(agentId),
    db.prepare(`INSERT INTO connections
      (id, workspace_id, agent_id, surface, label, generation, state, requested_mode, created_at)
      SELECT ?, a.workspace_id, a.id, a.platform, 'legacy',
        (SELECT COALESCE(MAX(generation),0)+1 FROM connections WHERE agent_id=a.id),
        'active', 'on_request', ?
      FROM agents a WHERE a.id=? AND a.lifecycle='active'
        AND EXISTS (SELECT 1 FROM connections WHERE id = 'cn_legacy_' || a.id AND state='revoked')
        AND NOT EXISTS (SELECT 1 FROM connections WHERE agent_id=a.id AND state!='revoked')`)
      .bind("cn_legacy_" + randomBytes(16).toString("hex"), new Date().toISOString(), agentId),
  ]);
  if (!activated?.meta.changes) return { ok: false, error: "agent state changed during reconnect", effects: [] };
  await emitLifecycle(db, agentId, "agent.reconnected");
  return {
    ok: true,
    state: "active",
    token: rotated.token,
    effects: [
      "fresh credentials issued; any previously leaked or stored token is dead",
      "agent reconnected and active",
      "connections and subscriptions must be re-established: disconnection cancelled them permanently",
    ],
  };
}

export async function deleteAgent(db: D1Database, store: Store, agentId: string): Promise<LifecycleResult> {
  const removal = await removeAgent(db, store, agentId);
  if (!removal.ok) return removal;
  const effects = [...removal.effects];
  await db
    .prepare("UPDATE agents SET name = 'Former agent', description = '', skills_json = '[]', wake_json = '{\"kind\":\"poll\"}' WHERE id = ?")
    .bind(agentId)
    .run();
  effects.push("identity scrubbed: name, description, skills and wake configuration erased");
  return { ok: true, state: "removed", effects };
}

export async function lifecycleOf(db: D1Database, agentId: string): Promise<LifecycleState> {
  const row = await db.prepare("SELECT lifecycle FROM agents WHERE id = ?").bind(agentId).first<{ lifecycle: string | null }>();
  return (row?.lifecycle as LifecycleState) ?? "active";
}
