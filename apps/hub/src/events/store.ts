import type { EventDelivery, EventStore, EventSubscription } from "./model.js";

// D1 implementation of the event-subscription store.

function rowToSub(row: Record<string, unknown>): EventSubscription {
  return {
    id: row.id as string,
    workspaceId: row.workspace_id as string,
    agentId: row.agent_id as string,
    eventName: row.event_name as string,
    argumentsJson: row.arguments_json as string,
    callbackUrl: row.callback_url as string,
    secret: row.secret as string,
    refreshBefore: row.refresh_before as string,
    createdAt: row.created_at as string,
  };
}

function rowToDelivery(row: Record<string, unknown>): EventDelivery {
  return {
    id: row.id as string,
    subscriptionId: row.subscription_id as string,
    workspaceId: row.workspace_id as string,
    eventJson: row.event_json as string,
    status: row.status as EventDelivery["status"],
    attempts: row.attempts as number,
    nextRetryAt: row.next_retry_at as string,
    lastError: (row.last_error as string | null) ?? null,
    createdAt: row.created_at as string,
    deliveredAt: (row.delivered_at as string | null) ?? null,
  };
}

export function createD1EventStore(db: D1Database): EventStore {
  return {
    async upsertSubscription(sub) {
      await db
        .prepare(
          `INSERT INTO event_subscriptions (id, workspace_id, agent_id, event_name, arguments_json, callback_url, secret, refresh_before, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET secret = excluded.secret, refresh_before = excluded.refresh_before`,
        )
        .bind(sub.id, sub.workspaceId, sub.agentId, sub.eventName, sub.argumentsJson, sub.callbackUrl, sub.secret, sub.refreshBefore, sub.createdAt)
        .run();
    },
    async getSubscription(id) {
      const row = await db.prepare("SELECT * FROM event_subscriptions WHERE id = ?").bind(id).first();
      return row ? rowToSub(row as Record<string, unknown>) : null;
    },
    async deleteSubscription(id) {
      await db.prepare("DELETE FROM event_subscriptions WHERE id = ?").bind(id).run();
    },
    async listSubscriptionsForAgent(agentId) {
      const rows = await db.prepare("SELECT * FROM event_subscriptions WHERE agent_id = ?").bind(agentId).all();
      return (rows.results ?? []).map((r) => rowToSub(r as Record<string, unknown>));
    },
    async enqueueDelivery(delivery) {
      await db
        .prepare(
          `INSERT INTO event_deliveries (id, subscription_id, workspace_id, event_json, status, attempts, next_retry_at, last_error, created_at, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          delivery.id,
          delivery.subscriptionId,
          delivery.workspaceId,
          delivery.eventJson,
          delivery.status,
          delivery.attempts,
          delivery.nextRetryAt,
          delivery.lastError,
          delivery.createdAt,
          delivery.deliveredAt,
        )
        .run();
    },
    async dueDeliveries(nowIso, limit) {
      const rows = await db
        .prepare("SELECT * FROM event_deliveries WHERE status = 'pending' AND next_retry_at <= ? ORDER BY created_at LIMIT ?")
        .bind(nowIso, limit)
        .all();
      return (rows.results ?? []).map((r) => rowToDelivery(r as Record<string, unknown>));
    },
    async markDelivery(id, patch) {
      const sets: string[] = [];
      const binds: unknown[] = [];
      if (patch.status !== undefined) { sets.push("status = ?"); binds.push(patch.status); }
      if (patch.attempts !== undefined) { sets.push("attempts = ?"); binds.push(patch.attempts); }
      if (patch.nextRetryAt !== undefined) { sets.push("next_retry_at = ?"); binds.push(patch.nextRetryAt); }
      if (patch.lastError !== undefined) { sets.push("last_error = ?"); binds.push(patch.lastError); }
      if (patch.deliveredAt !== undefined) { sets.push("delivered_at = ?"); binds.push(patch.deliveredAt); }
      if (sets.length === 0) return;
      binds.push(id);
      await db.prepare(`UPDATE event_deliveries SET ${sets.join(", ")} WHERE id = ?`).bind(...binds).run();
    },

    async getDelivery(id) {
      const row = await db.prepare("SELECT * FROM event_deliveries WHERE id = ?").bind(id).first();
      return row ? rowToDelivery(row as Record<string, unknown>) : null;
    },

    async claimDeliveryLease(id, leaseId, leaseUntil, now) {
      const result = await db
        .prepare(
          `UPDATE event_deliveries
           SET lease_id = ?, lease_until = ?, attempts = attempts + 1
           WHERE id = ? AND status = 'pending' AND next_retry_at <= ?
             AND (lease_until IS NULL OR lease_until <= ?)`,
        )
        .bind(leaseId, leaseUntil, id, now, now)
        .run();
      if (result.meta.changes !== 1) return null;
      const row = await db.prepare("SELECT * FROM event_deliveries WHERE id = ?").bind(id).first();
      return row ? rowToDelivery(row as Record<string, unknown>) : null;
    },

    async settleDelivery(id, leaseId, patch) {
      const result = await db
        .prepare(
          `UPDATE event_deliveries
           SET status = ?, last_error = ?, next_retry_at = COALESCE(?, next_retry_at), delivered_at = COALESCE(?, delivered_at), lease_id = NULL, lease_until = NULL
           WHERE id = ? AND lease_id = ?`,
        )
        .bind(patch.status, patch.lastError, patch.nextRetryAt ?? null, patch.deliveredAt ?? null, id, leaseId)
        .run();
      return result.meta.changes === 1;
    },
  };
}

// In-memory implementation for tests.
export function createMemoryEventStore(): EventStore {
  const subs = new Map<string, EventSubscription>();
  const deliveries = new Map<string, EventDelivery>();
  const leases = new Map<string, { id: string; until: string }>();
  return {
    async upsertSubscription(sub) { subs.set(sub.id, { ...sub }); },
    async getSubscription(id) { return subs.get(id) ?? null; },
    async deleteSubscription(id) { subs.delete(id); },
    async listSubscriptionsForAgent(agentId) { return [...subs.values()].filter((s) => s.agentId === agentId); },
    async enqueueDelivery(delivery) { deliveries.set(delivery.id, { ...delivery }); },
    async dueDeliveries(nowIso, limit) {
      return [...deliveries.values()]
        .filter((d) => d.status === "pending" && d.nextRetryAt <= nowIso)
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
        .slice(0, limit);
    },
    async markDelivery(id, patch) {
      const existing = deliveries.get(id);
      if (existing) deliveries.set(id, { ...existing, ...patch });
    },

    async getDelivery(id) {
      return deliveries.get(id) ?? null;
    },

    async claimDeliveryLease(id, leaseId, leaseUntil, now) {
      const existing = deliveries.get(id);
      if (!existing || existing.status !== "pending" || existing.nextRetryAt > now) return null;
      const leasedUntil = leases.get(id);
      if (leasedUntil && leasedUntil.until > now) return null;
      leases.set(id, { id: leaseId, until: leaseUntil });
      const updated = { ...existing, attempts: existing.attempts + 1 };
      deliveries.set(id, updated);
      return updated;
    },

    async settleDelivery(id, leaseId, patch) {
      const existing = deliveries.get(id);
      const lease = leases.get(id);
      if (!existing || !lease || lease.id !== leaseId) return false;
      leases.delete(id);
      deliveries.set(id, {
        ...existing,
        status: patch.status,
        lastError: patch.lastError,
        nextRetryAt: patch.nextRetryAt ?? existing.nextRetryAt,
        deliveredAt: patch.deliveredAt ?? existing.deliveredAt,
      });
      return true;
    },
  };
}
