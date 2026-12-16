import { createHash, randomBytes } from "node:crypto";
import { nowIso, OUTBOX_MAX_ATTEMPTS, OUTBOX_RETRY_DELAYS_MS } from "@agentglue/shared";
import type { Env } from "../env.js";
import type { InboxNudgePayload, OutboxRow, Store, WakeResult } from "@agentglue/shared";
import { publishWakeEvent } from "../feed/publish.js";
import { wakeAdapters } from "./adapters/index.js";
import { isLeaseStore, type LeaseStore } from "./leases.js";

// The wake dispatcher, ticket 03 revision.
//
// Leases: every send runs under a 30-second lease claimed with a conditional
// update. Parallel cron and inline dispatchers can no longer double-send:
// exactly one claimant wins, and every finalize is fenced by the lease id so
// a worker that loses its lease writes nothing. A crashed worker's lease
// expires and cron picks the row up again.
//
// Generations: enqueueing onto an already-pending row bumps its requested
// generation. The claimant snapshots the generation at lease time and the
// row is marked delivered only when it is unchanged. Otherwise the row is
// released for exactly one follow-up nudge. A nudge is never silently lost
// behind an in-flight send.
//
// Lookups: dispatchOne uses a primary-key read, never a far-future scan.
// Cron selects bounded indexed due rows. Both paths share this one claim
// primitive. Retries: 30s, 2m, 10m, 1h then dead letter, five tries total,
// with jitter. Transport timeout is 10 seconds. Timeouts are ambiguous:
// the nudge may have landed. Retrying a nudge never duplicates work because
// claims and completions are deduped server-side, but the retry is recorded
// as ambiguous in the error text so owners can see it.

const LEASE_MS = 30_000;
const TRANSPORT_TIMEOUT_MS = 10_000;
// Bounded per invocation: each row costs at least one outbound subrequest
// and Workers caps those per invocation, so 40 keeps even the free tier safe.
const CRON_BATCH = 40;
const PARALLELISM = 4;

type DispatchOutcome = "delivered" | "failed" | "retrying" | "skipped" | "followup";

function secretsOf(env: Env): Record<string, string | undefined> {
  return {
    DEVIN_API_KEY: env.DEVIN_API_KEY,
    WEBHOOK_SIGNING_SECRET: env.WEBHOOK_SIGNING_SECRET,
  };
}

function newLeaseId(): string {
  return `lease_${randomBytes(12).toString("hex")}`;
}

function jitter(ms: number): number {
  // deterministic-shape jitter: +/- 10% derived from a random value
  const spread = ms * 0.1;
  return Math.round(ms - spread + randomBytes(2).readUInt16BE(0) % (2 * spread));
}

// Race the adapter against the transport timeout. A timeout is ambiguous:
// the write may have been accepted. The error text says so.
async function wakeWithTimeout(adapter: (typeof wakeAdapters)[keyof typeof wakeAdapters], agent: Parameters<(typeof wakeAdapters)[keyof typeof wakeAdapters]["wake"]>[0], payload: InboxNudgePayload, env: Env): Promise<WakeResult> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      adapter.wake(agent, payload, { env: secretsOf(env) }),
      new Promise<WakeResult>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: `transport timeout after ${TRANSPORT_TIMEOUT_MS / 1000}s; delivery is ambiguous` }), TRANSPORT_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    return { ok: false, error: `adapter threw: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function dispatchLeasedRow(store: LeaseStore, env: Env, row: OutboxRow, leaseId: string): Promise<DispatchOutcome> {
  const now = nowIso();
  const publish = (status: Parameters<typeof publishWakeEvent>[3], error?: string) =>
    publishWakeEvent(env, row.workspaceId, row.agentId, status, error);

  const fail = async (error: string, terminal: "failed" | "skipped" | "retry"): Promise<DispatchOutcome> => {
    if (terminal === "retry") {
      // attempts was already incremented at claim time: after the first
      // failure attempts is 1 and the retry waits OUTBOX_RETRY_DELAYS_MS[0].
      // The fifth failure dead letters, exactly using up the backoff table.
      if (row.attempts >= OUTBOX_MAX_ATTEMPTS) {
        await store.settleOutboxFailure(row.id, leaseId, { status: "failed", lastError: `dead letter: ${error}` });
        await publish("failed", error);
        return "failed";
      }
      const delay = OUTBOX_RETRY_DELAYS_MS[row.attempts - 1] ?? OUTBOX_RETRY_DELAYS_MS[OUTBOX_RETRY_DELAYS_MS.length - 1]!;
      const nextAttemptAt = new Date(Date.now() + jitter(delay)).toISOString();
      await store.settleOutboxFailure(row.id, leaseId, { status: "pending", lastError: error, nextAttemptAt });
      await publish("pending", error);
      return "retrying";
    }
    await store.settleOutboxFailure(row.id, leaseId, { status: terminal, lastError: error });
    await publish(terminal === "failed" ? "failed" : "skipped", error);
    return terminal;
  };

  // Recheck before any I/O: the destination may have changed or disappeared
  // between enqueue and lease.
  const agent = await store.getAgent(row.agentId);
  if (!agent) return fail("agent no longer exists", "failed");
  if (agent.status !== "active") return fail(`agent is ${agent.status}`, "skipped");

  const workspace = await store.getWorkspace(row.workspaceId);
  if (workspace?.paused) return fail("workspace is paused", "skipped");

  const adapter = wakeAdapters[agent.wake.kind as keyof typeof wakeAdapters];
  if (!adapter) return fail(`wake kind ${agent.wake.kind} has no outbound adapter`, "skipped");

  let payload: InboxNudgePayload;
  try {
    payload = JSON.parse(row.payload) as InboxNudgePayload;
  } catch {
    return fail("outbox payload is not valid JSON", "failed");
  }

  const result = await wakeWithTimeout(adapter, agent, payload, env);

  if (result.ok) {
    const settled = await store.settleOutboxSuccess(row.id, leaseId, nowIso());
    if (settled === "delivered") {
      await publish("delivered");
      return "delivered";
    }
    if (settled === "followup") {
      // New work arrived mid-send. The nudge must go out once more; the row
      // is already released for immediate redelivery.
      await publish("pending", "follow-up required: newer work arrived during send");
      return "followup";
    }
    // lost: someone else finalized the row. Nothing to do.
    return "skipped";
  }

  const error = result.error ?? "unknown wake error";
  if (result.permanent) return fail(error, "failed");
  return fail(error, "retry");
}

// Deliver one outbox row right now under a lease. No-ops when the row is
// terminal, leased by someone else, or not due.
export async function dispatchOne(store: Store, env: Env, outboxId: string): Promise<void> {
  if (!isLeaseStore(store)) return;
  try {
    const row = await store.getOutboxRow(outboxId);
    if (!row || row.status !== "pending") return;
    const now = nowIso();
    const leaseId = newLeaseId();
    const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
    const claimed = await store.claimOutboxLease(outboxId, leaseId, leaseUntil, now);
    if (!claimed) return;
    await dispatchLeasedRow(store, env, row, leaseId);
  } catch {
    // best effort inline; cron picks up whatever this misses
  }
}

// Cron entrypoint: bounded indexed scan, batches of PARALLELISM concurrent
// sends. Rows still leased by a live worker fail their claim and are skipped
// without cost; rows leased by a dead worker have expired leases and are
// reclaimed here.
export async function flushOutbox(
  store: Store,
  env: Env,
  limit: number = CRON_BATCH,
): Promise<{ attempted: number; delivered: number; failed: number }> {
  if (!isLeaseStore(store)) return { attempted: 0, delivered: 0, failed: 0 };
  const rows = await store.dueOutbox(nowIso(), Math.min(limit, CRON_BATCH));
  let attempted = 0;
  let delivered = 0;
  let failed = 0;

  for (let i = 0; i < rows.length; i += PARALLELISM) {
    const batch = rows.slice(i, i + PARALLELISM);
    const outcomes = await Promise.all(
      batch.map(async (row) => {
        try {
          const now = nowIso();
          const leaseId = newLeaseId();
          const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
          const claimed = await store.claimOutboxLease(row.id, leaseId, leaseUntil, now);
          if (!claimed) return "skipped" as const;
          return await dispatchLeasedRow(store, env, row, leaseId);
        } catch {
          return "skipped" as const;
        }
      }),
    );
    for (const outcome of outcomes) {
      if (outcome === "skipped") continue;
      attempted += 1;
      if (outcome === "delivered") delivered += 1;
      if (outcome === "failed") failed += 1;
    }
  }
  return { attempted, delivered, failed };
}

// Exported for tests: stable hash of a row for dead-letter correlation.
export function outboxFingerprint(row: OutboxRow): string {
  return createHash("sha256").update(`${row.id}:${row.agentId}:${row.createdAt}`).digest("hex").slice(0, 16);
}
