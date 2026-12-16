// D1 access for the v2 delivery substrate: work items, receipts and
// delivery jobs. Work items are the durable exactly-once record of work
// owed to a recipient; the unique (workspace, recipient, dedupe_key) index
// is what makes completion return exactly once even when completion and
// reply race or retry.

import { randomBytes } from "node:crypto";

export interface WorkItemRow {
  id: string;
  workspace_id: string;
  recipient_id: string;
  connection_id: string | null;
  origin_id: string | null;
  origin_connection_id: string | null;
  thread_id: string | null;
  ref_kind: string;
  ref_id: string;
  event_kind: string;
  payload_ref: string | null;
  dedupe_key: string;
  state: string;
  created_at: string;
  expires_at: string | null;
}

export interface ReceiptRow {
  item_id: string;
  connection_id: string;
  phase: string;
  at: string;
  proof_ref: string | null;
}

export interface DeliveryJobRow {
  id: string;
  work_id: string;
  connection_id: string;
  route: string;
  state: string;
  attempts: number;
  next_at: string;
  lease_id: string | null;
  lease_until: string | null;
  last_error_code: string | null;
  created_at: string;
}

export function newWorkId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

function first<T>(db: D1Database, sql: string, params: unknown[]): Promise<T | null> {
  return db
    .prepare(sql)
    .bind(...params)
    .first<T>();
}

function all<T>(db: D1Database, sql: string, params: unknown[]): Promise<T[]> {
  return db
    .prepare(sql)
    .bind(...params)
    .all<T>()
    .then((r) => r.results ?? []);
}

export interface WorkStore {
  insertWorkItem(row: WorkItemRow): Promise<boolean>;
  getWorkItem(id: string): Promise<WorkItemRow | null>;
  findByDedupeKey(workspaceId: string, dedupeKey: string): Promise<WorkItemRow | null>;
  listOutstanding(recipientId: string, after: { createdAt: string; id: string } | null, limit: number): Promise<WorkItemRow[]>;
  setWorkItemState(id: string, state: string): Promise<void>;
  insertReceipt(row: ReceiptRow): Promise<boolean>;
  listReceipts(itemId: string): Promise<ReceiptRow[]>;
  insertDeliveryJob(row: DeliveryJobRow): Promise<boolean>;
  listDeliveryJobsForWork(workId: string): Promise<DeliveryJobRow[]>;
}

export function createWorkStore(db: D1Database): WorkStore {
  return {
    // Returns true when this insert won the dedupe race. The winner is the
    // exactly-once writer: callers use it to decide whether mirrors (legacy
    // inbox messages, dispatch intents) should be created.
    async insertWorkItem(row) {
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO work_items
           (id, workspace_id, recipient_id, connection_id, origin_id, origin_connection_id, thread_id, ref_kind, ref_id, event_kind, payload_ref, dedupe_key, state, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.id,
          row.workspace_id,
          row.recipient_id,
          row.connection_id,
          row.origin_id,
          row.origin_connection_id,
          row.thread_id,
          row.ref_kind,
          row.ref_id,
          row.event_kind,
          row.payload_ref,
          row.dedupe_key,
          row.state,
          row.created_at,
          row.expires_at,
        )
        .run();
      return result.meta.changes === 1;
    },

    async getWorkItem(id) {
      return first<WorkItemRow>(db, "SELECT * FROM work_items WHERE id = ?", [id]);
    },

    async findByDedupeKey(workspaceId, dedupeKey) {
      return first<WorkItemRow>(db, "SELECT * FROM work_items WHERE workspace_id = ? AND dedupe_key = ?", [workspaceId, dedupeKey]);
    },

    // Keyset pagination over (created_at, id): stable under concurrent
    // inserts and safe to re-read after a client restart, since pull never
    // consumes.
    async listOutstanding(recipientId, after, limit) {
      if (after) {
        return all<WorkItemRow>(
          db,
          `SELECT * FROM work_items
           WHERE recipient_id = ? AND state IN ('outstanding', 'acknowledged')
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC LIMIT ?`,
          [recipientId, after.createdAt, after.createdAt, after.id, limit],
        );
      }
      return all<WorkItemRow>(
        db,
        `SELECT * FROM work_items
         WHERE recipient_id = ? AND state IN ('outstanding', 'acknowledged')
         ORDER BY created_at ASC, id ASC LIMIT ?`,
        [recipientId, limit],
      );
    },

    async setWorkItemState(id, state) {
      await db.prepare("UPDATE work_items SET state = ? WHERE id = ?").bind(state, id).run();
    },

    async insertReceipt(row) {
      const result = await db
        .prepare("INSERT OR IGNORE INTO receipts (item_id, connection_id, phase, at, proof_ref) VALUES (?, ?, ?, ?, ?)")
        .bind(row.item_id, row.connection_id, row.phase, row.at, row.proof_ref)
        .run();
      return result.meta.changes === 1;
    },

    async listReceipts(itemId) {
      return all<ReceiptRow>(db, "SELECT * FROM receipts WHERE item_id = ? ORDER BY at ASC", [itemId]);
    },

    async insertDeliveryJob(row) {
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO delivery_jobs
           (id, work_id, connection_id, route, state, attempts, next_at, lease_id, lease_until, last_error_code, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(row.id, row.work_id, row.connection_id, row.route, row.state, row.attempts, row.next_at, row.lease_id, row.lease_until, row.last_error_code, row.created_at)
        .run();
      return result.meta.changes === 1;
    },

    async listDeliveryJobsForWork(workId) {
      return all<DeliveryJobRow>(db, "SELECT * FROM delivery_jobs WHERE work_id = ?", [workId]);
    },
  };
}
