// Connection contracts: how one agent identity is reached. Distinguish
// configuration, verified capability and current availability. A connection
// label like "automatic" requires trigger plus observed unattended pickup.

import { z } from "zod";

export const deliveryMode = z.enum(["automatic", "waiting_pickup", "next_turn", "scheduled", "on_request"]);
export type DeliveryMode = z.infer<typeof deliveryMode>;

export const connectionState = z.enum(["provisional", "active", "repair", "revoked"]);
export type ConnectionState = z.infer<typeof connectionState>;

export const connectionProjection = z.object({
  id: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  surface: z.string(),
  label: z.string(),
  state: connectionState,
  requestedMode: z.string(),
  verifiedMode: deliveryMode.nullable(),
  expectedSeconds: z.number().int().nullable(),
  lastToolAt: z.string().nullable(),
  lastInboxAt: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  generation: z.number().int(),
  repair: z.string().nullable(),
  evidence: z
    .object({
      label: z.string(),
      detail: z.string(),
      freshness: z.string().nullable(),
      verification: z.enum(["verified", "unverified"]),
      reachability: z.enum(["automatic", "manual", "unknown"]),
    })
    .optional(),
});
export type ConnectionProjection = z.infer<typeof connectionProjection>;

// The pairing display code: 12 unambiguous base32 characters grouped in
// fours. No owner keys, bot credentials or OAuth codes ever appear in
// pairing material.
export const PAIRING_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIRING_CODE_LENGTH = 12;
export const PAIRING_TTL_SECONDS = 600;
export const PAIRING_CHALLENGE_TTL_SECONDS = 90;

export const pairingIntentProjection = z.object({
  intentId: z.string(),
  code: z.string(),
  surface: z.string(),
  publicPrompt: z.string(),
  expiresAt: z.string(),
  state: z.enum(["pending", "challenged", "verified", "expired", "cancelled"]),
  connectionId: z.string().nullable(),
  nextAction: z.string(),
});
export type PairingIntentProjection = z.infer<typeof pairingIntentProjection>;

export const probePhase = z.enum(["requested", "sent", "echoed", "confirmed", "expired", "failed"]);
export type ProbePhase = z.infer<typeof probePhase>;

export const probeProjection = z.object({
  probeId: z.string(),
  phase: probePhase,
  deadline: z.string(),
  nextAction: z.string(),
  receipts: z.array(
    z.object({
      phase: z.string(),
      at: z.string(),
      actor: z.string(),
    }),
  ),
  mode: z.enum(["manual", "automatic", "unknown"]),
});
export type ProbeProjection = z.infer<typeof probeProjection>;
