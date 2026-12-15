import { nowIso, OUTBOX_MAX_ATTEMPTS, OUTBOX_RETRY_DELAYS_MS } from "@stickyagents/shared";
import type { Env } from "../env.js";
import type { InboxNudgePayload, OutboxRow, Store, WakeResult } from "@stickyagents/shared";
import { publishWakeEvent } from "../feed/publish.js";
import { wakeAdapters } from "./adapters/index.js";

// The wake dispatcher. Hooks enqueue one coalesced outbox row per agent and
// call dispatchOne fire-and-forget for immediate delivery; the cron trigger
// calls flushOutbox every minute to pick up retries and anything the inline
// dispatch missed.
//
// Retry model (constants from shared):
//   OUTBOX_RETRY_DELAYS_MS = [30s, 2m, 10m, 1h], OUTBOX_MAX_ATTEMPTS = 5.
//   The store counts attempts: row.attempts increments every time the row is
//   re-marked pending. When a retryable failure occurs on a row whose current
//   count is n, the attempt that just failed was attempt n+1 and the retry is
//   scheduled OUTBOX_RETRY_DELAYS_MS[n] later. The fifth failure goes straight
//   to failed, which exactly uses up the backoff table: 30s, 2m, 10m, 1h,
//   then give up. Permanent failures (bad config, 4xx) never retry.

// Used to locate a single row inside dispatchOne. The Store interface has no
// getOutbox(id); since ordering and filtering are string comparisons on ISO
// timestamps, scanning dueOutbox at a far-future horizon returns every pending
// row in every workspace. Terminal rows (delivered/failed/skipped) never
// appear, which also makes redispatches idempotent. See integration notes.
const FAR_FUTURE_ISO = "9999-12-31T23:59:59.999Z";
const OUTBOX_SCAN_LIMIT = 500;

type DispatchOutcome = "delivered" | "failed" | "retrying" | "skipped";

function secretsOf(env: Env): Record<string, string | undefined> {
  return {
    DEVIN_API_KEY: env.DEVIN_API_KEY,
    WEBHOOK_SIGNING_SECRET: env.WEBHOOK_SIGNING_SECRET,
  };
}

async function findPendingRow(store: Store, outboxId: string): Promise<OutboxRow | null> {
  const rows = await store.dueOutbox(FAR_FUTURE_ISO, OUTBOX_SCAN_LIMIT);
  return rows.find((r) => r.id === outboxId) ?? null;
}

async function dispatchRow(store: Store, env: Env, row: OutboxRow): Promise<DispatchOutcome> {
  const publish = (status: Parameters<typeof publishWakeEvent>[3], error?: string) =>
    publishWakeEvent(env, row.workspaceId, row.agentId, status, error);

  const agent = await store.getAgent(row.agentId);
  if (!agent) {
    const error = "agent no longer exists";
    await store.markOutbox(row.id, { status: "failed", lastError: error });
    await publish("failed", error);
    return "failed";
  }

  // A paused agent is never woken. The row is terminal (skipped): hooks do not
  // enqueue new rows while the agent is paused, and the next event after it
  // resumes creates a fresh one.
  if (agent.status !== "active") {
    const note = `agent is ${agent.status}`;
    await store.markOutbox(row.id, { status: "skipped", lastError: note });
    await publish("skipped", note);
    return "skipped";
  }

  const adapter = wakeAdapters[agent.wake.kind as keyof typeof wakeAdapters];
  if (!adapter) {
    // poll kind bots wake themselves; a row for one should never exist, but
    // if one is enqueued anyway there is nothing outbound to do with it.
    const note = `wake kind ${agent.wake.kind} has no outbound adapter`;
    await store.markOutbox(row.id, { status: "skipped", lastError: note });
    await publish("skipped", note);
    return "skipped";
  }

  let payload: InboxNudgePayload;
  try {
    payload = JSON.parse(row.payload) as InboxNudgePayload;
  } catch {
    const error = "outbox payload is not valid JSON";
    await store.markOutbox(row.id, { status: "failed", lastError: error });
    await publish("failed", error);
    return "failed";
  }

  let result: WakeResult;
  try {
    result = await adapter.wake(agent, payload, { env: secretsOf(env) });
  } catch (err) {
    // adapters are contractually non-throwing; treat a violation as retryable
    result = { ok: false, error: `adapter threw: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (result.ok) {
    await store.markOutbox(row.id, { status: "delivered", deliveredAt: nowIso() });
    await publish("delivered");
    return "delivered";
  }

  const error = result.error ?? "unknown wake error";

  if (result.permanent) {
    await store.markOutbox(row.id, { status: "failed", lastError: error });
    await publish("failed", error);
    return "failed";
  }

  const attemptThatFailed = row.attempts + 1;
  if (attemptThatFailed >= OUTBOX_MAX_ATTEMPTS) {
    await store.markOutbox(row.id, { status: "failed", lastError: error });
    await publish("failed", error);
    return "failed";
  }

  const delay = OUTBOX_RETRY_DELAYS_MS[row.attempts] ?? OUTBOX_RETRY_DELAYS_MS[OUTBOX_RETRY_DELAYS_MS.length - 1]!;
  const nextAttemptAt = new Date(Date.now() + delay).toISOString();
  await store.markOutbox(row.id, { status: "pending", lastError: error, nextAttemptAt });
  await publish("pending", error);
  return "retrying";
}

// Deliver one outbox row right now. No-ops when the row does not exist or is
// already terminal, so duplicate inline dispatches are harmless.
export async function dispatchOne(store: Store, env: Env, outboxId: string): Promise<void> {
  try {
    const row = await findPendingRow(store, outboxId);
    if (!row) return;
    await dispatchRow(store, env, row);
  } catch {
    // delivery is best-effort here; cron retries whatever this misses
  }
}

// Cron entrypoint: deliver everything due, oldest first, up to limit rows.
export async function flushOutbox(
  store: Store,
  env: Env,
  limit: number,
): Promise<{ attempted: number; delivered: number; failed: number }> {
  const rows = await store.dueOutbox(nowIso(), limit);
  let attempted = 0;
  let delivered = 0;
  let failed = 0;
  for (const row of rows) {
    attempted += 1;
    try {
      const outcome = await dispatchRow(store, env, row);
      if (outcome === "delivered") delivered += 1;
      if (outcome === "failed") failed += 1;
    } catch {
      // a crashing row must not stop the flush; cron will pick it up again
    }
  }
  return { attempted, delivered, failed };
}
