// Diagnostic handoff probes: the only permitted payload is an echo of a
// short random challenge. A probe qualifies both directions of a pair when
// the genuine identities carry it. A server-authored simulation cannot
// satisfy the test because advancing requires the authenticated parties.

import { createHash, randomBytes } from "node:crypto";
import type { ProbeProjection } from "@agentglue/protocol";
import type { ConnectionStore, ProbeRow } from "./store.js";

export const PROBE_TTL_SECONDS = 120;

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

export function hashMarker(marker: string): string {
  return createHash("sha256").update(marker).digest("hex");
}

function nowPlus(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

// The plaintext marker is stored only until the echo completes: it is a
// low-value diagnostic token (it grants nothing and proves only that the
// echo path works), disclosed exactly once to the authenticated initiator
// and cleared on echo. Credential-grade pairing codes follow the stricter
// encrypted-copy pattern in ticket 04.
export async function createProbe(connections: ConnectionStore, workspaceId: string, fromConnection: string, toConnection: string): Promise<{ probe: ProbeRow; marker: string }> {
  const marker = `agp-${randomBytes(6).toString("hex")}`;
  const probe: ProbeRow = {
    id: newId("probe"),
    workspace_id: workspaceId,
    from_connection: fromConnection,
    to_connection: toConnection,
    direction: "forward",
    marker_hash: hashMarker(marker),
    marker_plain: marker,
    phase: "requested",
    expires_at: nowPlus(PROBE_TTL_SECONDS),
    receipt_json: JSON.stringify({ receipts: [] }),
    created_at: new Date().toISOString(),
  };
  await connections.insertProbe(probe);
  return { probe, marker };
}

interface Receipt {
  phase: string;
  at: string;
  actor: string;
}

function readReceipts(row: ProbeRow): Receipt[] {
  if (!row.receipt_json) return [];
  try {
    return (JSON.parse(row.receipt_json) as { receipts?: Receipt[] }).receipts ?? [];
  } catch {
    return [];
  }
}

// Advance a probe one phase. Only the expected party can advance: the
// sender confirms dispatch, the recipient echoes with the marker, the
// sender confirms retrieval. Each transition is validated against the
// current phase, the expiry and the actor's connection.
export async function advanceProbe(
  connections: ConnectionStore,
  probeId: string,
  actor: { connectionId: string; agentId: string },
  input: { phase: "sent" | "echoed" | "confirmed"; marker?: string },
): Promise<{ ok: boolean; error?: string; row?: ProbeRow }> {
  const row = await connections.getProbe(probeId);
  if (!row) return { ok: false, error: "unknown probe" };
  if (row.expires_at < new Date().toISOString() && !["confirmed", "expired", "failed"].includes(row.phase)) {
    await connections.updateProbePhase(row.id, "expired");
    return { ok: false, error: "probe expired" };
  }
  if (["expired", "failed", "confirmed"].includes(row.phase)) return { ok: false, error: `probe already ${row.phase}` };

  const receipts = readReceipts(row);
  const record = async (phase: ProbeRow["phase"]) => {
    receipts.push({ phase, at: new Date().toISOString(), actor: actor.connectionId });
    await connections.updateProbePhase(row.id, phase, JSON.stringify({ receipts }));
    return { ok: true as const, row: { ...row, phase, receipt_json: JSON.stringify({ receipts }) } };
  };

  if (input.phase === "sent") {
    if (actor.connectionId !== row.from_connection) return { ok: false, error: "only the initiating connection reports dispatch" };
    if (row.phase !== "requested") return { ok: false, error: "dispatch already reported" };
    return record("sent");
  }
  if (input.phase === "echoed") {
    if (actor.connectionId !== row.to_connection) return { ok: false, error: "only the target connection can echo" };
    if (row.phase !== "sent") return { ok: false, error: "cannot echo before dispatch" };
    if (!input.marker || hashMarker(input.marker) !== row.marker_hash) return { ok: false, error: "marker mismatch" };
    await connections.clearProbeMarker(row.id);
    return record("echoed");
  }
  // confirmed
  if (actor.connectionId !== row.from_connection) return { ok: false, error: "only the initiating connection confirms retrieval" };
  if (row.phase !== "echoed") return { ok: false, error: "cannot confirm before echo" };
  return record("confirmed");
}

export function projectProbe(row: ProbeRow): ProbeProjection {
  const receipts = readReceipts(row);
  const next =
    row.phase === "requested"
      ? "Send the echo request to the target"
      : row.phase === "sent"
        ? "Waiting for the target to echo"
        : row.phase === "echoed"
          ? "Confirm retrieval to finish"
          : row.phase === "confirmed"
            ? "Probe complete"
            : "Probe closed";
  return {
    probeId: row.id,
    phase: row.phase,
    deadline: row.expires_at,
    nextAction: next,
    receipts,
    // Manual versus automatic evidence is separated in ticket 06; until a
    // route proves unattended pickup, evidence is manual or unknown.
    mode: "unknown",
  };
}
