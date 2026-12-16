// D1 access for the v2 connection tables (migration 0004). A connection is
// the durable record of how work reaches one agent identity. Agents remain
// the v1 service identities; connections describe transport and evidence.

import type { ConnectionState } from "@agentglue/protocol";

export interface ConnectionRow {
  id: string;
  workspace_id: string;
  agent_id: string;
  surface: string;
  label: string;
  provider_ref_hash: string | null;
  generation: number;
  state: ConnectionState;
  requested_mode: string;
  verified_mode: string | null;
  expected_seconds: number | null;
  last_tool_at: string | null;
  last_inbox_at: string | null;
  verified_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface PairIntentRow {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  surface: string;
  code_hash: string;
  state: "pending" | "challenged" | "verified" | "expired" | "cancelled";
  grant_id: string | null;
  challenge_hash: string | null;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

export interface ProbeRow {
  id: string;
  workspace_id: string;
  from_connection: string;
  to_connection: string;
  direction: string;
  marker_hash: string;
  marker_plain: string | null;
  phase: "requested" | "sent" | "echoed" | "confirmed" | "expired" | "failed";
  expires_at: string;
  receipt_json: string | null;
  created_at: string;
}

async function all<T>(db: D1Database, sql: string, params: unknown[]): Promise<T[]> {
  const result = await db
    .prepare(sql)
    .bind(...params)
    .all<T>();
  return result.results ?? [];
}

async function first<T>(db: D1Database, sql: string, params: unknown[]): Promise<T | null> {
  const row = await db
    .prepare(sql)
    .bind(...params)
    .first<T>();
  return row ?? null;
}

export function createConnectionStore(db: D1Database) {
  return {
    async listByWorkspace(workspaceId: string): Promise<ConnectionRow[]> {
      return all<ConnectionRow>(db, "SELECT * FROM connections WHERE workspace_id = ? ORDER BY created_at", [workspaceId]);
    },

    async listByAgent(agentId: string): Promise<ConnectionRow[]> {
      return all<ConnectionRow>(db, "SELECT * FROM connections WHERE agent_id = ? ORDER BY created_at", [agentId]);
    },

    async get(id: string): Promise<ConnectionRow | null> {
      return first<ConnectionRow>(db, "SELECT * FROM connections WHERE id = ?", [id]);
    },

    async insert(row: ConnectionRow): Promise<void> {
      await db
        .prepare(
          `INSERT INTO connections (id, workspace_id, agent_id, surface, label, provider_ref_hash, generation, state, requested_mode, verified_mode, expected_seconds, last_tool_at, last_inbox_at, verified_at, revoked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.id,
          row.workspace_id,
          row.agent_id,
          row.surface,
          row.label,
          row.provider_ref_hash,
          row.generation,
          row.state,
          row.requested_mode,
          row.verified_mode,
          row.expected_seconds,
          row.last_tool_at,
          row.last_inbox_at,
          row.verified_at,
          row.revoked_at,
          row.created_at,
        )
        .run();
    },

    async markToolUse(agentId: string, at: string, tokenHash?: string): Promise<void> {
      await db.prepare("UPDATE connections SET last_tool_at = ? WHERE agent_id = ? AND state != 'revoked' AND (? IS NULL OR EXISTS (SELECT 1 FROM agents WHERE id = connections.agent_id AND token_hash = ?))")
        .bind(at, agentId, tokenHash ?? null, tokenHash ?? null).run();
    },

    async markInboxCheck(agentId: string, at: string, tokenHash?: string): Promise<void> {
      await db
        .prepare("UPDATE connections SET last_tool_at = ?, last_inbox_at = ? WHERE agent_id = ? AND state != 'revoked' AND (? IS NULL OR EXISTS (SELECT 1 FROM agents WHERE id = connections.agent_id AND token_hash = ?))")
        .bind(at, at, agentId, tokenHash ?? null, tokenHash ?? null)
        .run();
    },

    // verified_mode only ever moves forward on observed evidence: the route
    // recorded here is the one that provably reached the agent unattended.
    // nothing downgrades it except credential rotation, which voids the proof.
    async markVerifiedMode(connectionId: string, mode: string): Promise<void> {
      await db.prepare("UPDATE connections SET verified_mode = ? WHERE id = ? AND state != 'revoked'").bind(mode, connectionId).run();
    },

    async getIntentByCodeHash(codeHash: string): Promise<PairIntentRow | null> {
      return first<PairIntentRow>(db, "SELECT * FROM pair_intents WHERE code_hash = ?", [codeHash]);
    },

    async getIntent(id: string): Promise<PairIntentRow | null> {
      return first<PairIntentRow>(db, "SELECT * FROM pair_intents WHERE id = ?", [id]);
    },

    async insertIntent(row: PairIntentRow): Promise<void> {
      await db
        .prepare(
          `INSERT INTO pair_intents (id, workspace_id, agent_id, surface, code_hash, state, grant_id, challenge_hash, expires_at, consumed_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(row.id, row.workspace_id, row.agent_id, row.surface, row.code_hash, row.state, row.grant_id, row.challenge_hash, row.expires_at, row.consumed_at, row.created_at)
        .run();
    },

    async updateIntent(id: string, patch: Partial<Pick<PairIntentRow, "state" | "grant_id" | "challenge_hash" | "consumed_at" | "agent_id">>): Promise<void> {
      const cols = Object.keys(patch) as (keyof typeof patch)[];
      if (cols.length === 0) return;
      const sql = `UPDATE pair_intents SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`;
      await db
        .prepare(sql)
        .bind(...cols.map((c) => patch[c] ?? null), id)
        .run();
    },

    async insertProbe(row: ProbeRow): Promise<void> {
      await db
        .prepare(
          `INSERT INTO probes (id, workspace_id, from_connection, to_connection, direction, marker_hash, marker_plain, phase, expires_at, receipt_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(row.id, row.workspace_id, row.from_connection, row.to_connection, row.direction, row.marker_hash, row.marker_plain ?? null, row.phase, row.expires_at, row.receipt_json, row.created_at)
        .run();
    },

    async getProbe(id: string): Promise<ProbeRow | null> {
      return first<ProbeRow>(db, "SELECT * FROM probes WHERE id = ?", [id]);
    },

    async updateProbePhase(id: string, phase: ProbeRow["phase"], receiptJson?: string): Promise<void> {
      if (receiptJson !== undefined) {
        await db.prepare("UPDATE probes SET phase = ?, receipt_json = ? WHERE id = ?").bind(phase, receiptJson, id).run();
      } else {
        await db.prepare("UPDATE probes SET phase = ? WHERE id = ?").bind(phase, id).run();
      }
    },

    async readProbeMarker(id: string): Promise<string | null> {
      const row = await first<{ marker_plain: string | null }>(db, "SELECT marker_plain FROM probes WHERE id = ?", [id]);
      return row?.marker_plain ?? null;
    },

    async clearProbeMarker(id: string): Promise<void> {
      await db.prepare("UPDATE probes SET marker_plain = NULL WHERE id = ?").bind(id).run();
    },

    // Legacy backfill: one deterministic legacy connection per existing agent.
    // Deterministic id means rerunning is idempotent. Historical last_seen is
    // copied as contact evidence only, never as verified capability.
    async backfillLegacyConnections(workspaceId: string): Promise<{ created: number; existing: number }> {
      const agents = await all<{ id: string; platform: string; created_at: string; last_seen_at: string | null }>(
        db,
        "SELECT id, platform, created_at, last_seen_at FROM agents WHERE workspace_id = ? AND COALESCE(lifecycle, 'active') NOT IN ('disconnected','removed')",
        [workspaceId],
      );
      let created = 0;
      let existing = 0;
      for (const agent of agents) {
        const id = `cn_legacy_${agent.id}`;
        const found = await this.get(id); // Retired ids remain retired.
        if (found) {
          existing += 1;
          continue;
        }
        await this.insert({
          id,
          workspace_id: workspaceId,
          agent_id: agent.id,
          surface: agent.platform,
          label: "legacy",
          provider_ref_hash: null,
          generation: 1,
          state: "active",
          requested_mode: "on_request",
          verified_mode: null,
          expected_seconds: null,
          last_tool_at: null,
          last_inbox_at: null,
          verified_at: null,
          revoked_at: null,
          created_at: agent.created_at,
        });
        await db.prepare("INSERT OR IGNORE INTO legacy_token_grants (agent_id, workspace_id, version, created_at) VALUES (?, ?, 1, ?)").bind(agent.id, workspaceId, agent.created_at).run();
        created += 1;
      }
      return { created, existing };
    },

    // Pairing: server-authoritative confirmation delegating to pair.ts. The
    // store owns the db handle, so the MCP tool layer reaches pairing
    // through here rather than growing its own database access.
    async beginPairing(input: { workspaceId: string; agentId: string; code: string }) {
      const { beginPairingConfirmation } = await import("./pair.js");
      return beginPairingConfirmation(db, input);
    },

    async finishPairing(input: { workspaceId: string; agentId: string; challengeId: string; echo: string }) {
      const { finishPairingConfirmation } = await import("./pair.js");
      return finishPairingConfirmation(db, input);
    },

    async activateConnectionForAgent(agentId: string, surface: string): Promise<void> {
      // Pairing verification upgrades the agent's provisional connection to
      // active. Legacy connections are already active, so this is a no-op
      // for them, which keeps the v1 path compatible.
      await db
        .prepare("UPDATE connections SET state = 'active', verified_at = ? WHERE agent_id = ? AND surface = ? AND state = 'provisional'")
        .bind(new Date().toISOString(), agentId, surface)
        .run();
    },
  };
}

export type ConnectionStore = ReturnType<typeof createConnectionStore>;
