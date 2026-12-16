// Activation correlation: the difference between "the transport accepted
// the event" and "the agent actually woke up". A delivered job proves the
// first; only an authenticated action by the agent, observed afterwards
// inside the correlation window, is evidence of the second. The correlation
// is recorded with its exact nature so the product can say precisely what
// was seen, and reachability upgrades carry the route that earned them.
//
// Honesty boundary: correlation is inference. An agent that polls every
// minute will correlate with any delivery by coincidence, so the evidence
// label always states the window and never claims intent. What it does
// prove is unattended reachability in practice: no human needed to be in
// the loop for the agent to act within minutes of the delivery landing.

import type { ConnectionStore } from "../connections/store.js";

export const ACTIVATION_CORRELATION_MINUTES = 15;

export interface ActivationRecord {
  kind: "delivery_job" | "event_delivery";
  id: string;
  route: string;
  correlationMinutes: number;
}

// Find delivered-but-unactivated jobs for this agent's connections where the
// delivery preceded the contact, mark them activated, and upgrade the
// connection's verified mode when the route is an automatic one. Returns the
// correlations recorded, so callers can log or surface them.
export async function correlateActivations(
  db: D1Database,
  connections: ConnectionStore | undefined,
  input: { agentId: string; contactAt: string },
): Promise<ActivationRecord[]> {
  const windowStart = new Date(new Date(input.contactAt).getTime() - ACTIVATION_CORRELATION_MINUTES * 60_000).toISOString();
  const recorded: ActivationRecord[] = [];

  // delivery jobs: socket/wake pushes tied to work items
  const jobs = await db
    .prepare(
      `SELECT dj.id, dj.route, dj.connection_id FROM delivery_jobs dj
       JOIN connections c ON c.id = dj.connection_id
       WHERE c.agent_id = ? AND dj.state = 'delivered' AND dj.activated_at IS NULL
         AND dj.created_at >= ? AND dj.created_at <= ?`,
    )
    .bind(input.agentId, windowStart, input.contactAt)
    .all<{ id: string; route: string; connection_id: string }>();
  for (const job of jobs.results ?? []) {
    await db.prepare("UPDATE delivery_jobs SET activated_at = ? WHERE id = ? AND activated_at IS NULL").bind(input.contactAt, job.id).run();
    recorded.push({ kind: "delivery_job", id: job.id, route: job.route, correlationMinutes: ACTIVATION_CORRELATION_MINUTES });
    if (connections && job.route !== "poll") {
      await connections.markVerifiedMode(job.connection_id, job.route);
    }
  }

  // event deliveries: webhook pushes through MCP event subscriptions
  const events = await db
    .prepare(
      `SELECT ed.id, es.agent_id, es.id AS subscription_id FROM event_deliveries ed
       JOIN event_subscriptions es ON es.id = ed.subscription_id
       WHERE es.agent_id = ? AND ed.status = 'delivered' AND ed.activated_at IS NULL
         AND ed.created_at >= ? AND ed.created_at <= ?`,
    )
    .bind(input.agentId, windowStart, input.contactAt)
    .all<{ id: string }>();
  for (const event of events.results ?? []) {
    await db.prepare("UPDATE event_deliveries SET activated_at = ? WHERE id = ? AND activated_at IS NULL").bind(input.contactAt, event.id).run();
    recorded.push({ kind: "event_delivery", id: event.id, route: "webhook", correlationMinutes: ACTIVATION_CORRELATION_MINUTES });
    if (connections) {
      const conn = await db.prepare("SELECT id FROM connections WHERE agent_id = ? AND state != 'revoked' ORDER BY created_at DESC LIMIT 1").bind(input.agentId).first<{ id: string }>();
      if (conn) await connections.markVerifiedMode(conn.id, "webhook");
    }
  }

  return recorded;
}
