// Agent socket tickets and hint frames. A ticket is a single-use, 30-second,
// grant-bound proof that lets one agent attach one socket to its workspace
// feed object. Only hashes are stored. The frame an attached socket receives
// carries no content, only opaque references: the client fetches real work
// through pull_work with its own credentials.

import { createHash, randomBytes } from "node:crypto";

export function hashTicket(ticket: string): string {
  return createHash("sha256").update(`agtkt:${ticket}`).digest("hex");
}

export function newTicket(): string {
  return `skt_${randomBytes(24).toString("hex")}`;
}

export interface HintFrame {
  v: 1;
  type: "work.available";
  itemId: string;
  connectionId: string;
  generation: number;
  expiresAt: string | null;
}

export function hintFrame(input: { itemId: string; connectionId: string; generation: number; expiresAt: string | null }): string {
  const frame: HintFrame = {
    v: 1,
    type: "work.available",
    itemId: input.itemId,
    connectionId: input.connectionId,
    generation: input.generation,
    expiresAt: input.expiresAt,
  };
  return JSON.stringify(frame);
}

// Frame v2: the activation envelope. v1 told the client only that something
// exists, which forced a poll to find out what. v2 carries enough to decide:
// what kind of work, from whom, in which room, with what urgency. The
// payload itself stays a reference because the socket and pull_work share
// the same credential scope, so nothing here widens access; it widens the
// client's ability to act without a round trip.
export interface ActivationFrame {
  v: 2;
  type: "work.available";
  itemId: string;
  connectionId: string;
  generation: number;
  expiresAt: string | null;
  kind: string;
  refId: string;
  originId: string | null;
  priority: number;
  roomId: string | null;
  summary: string | null;
  seq: number | null;
}

export function activationFrame(input: {
  itemId: string;
  connectionId: string;
  generation: number;
  expiresAt: string | null;
  kind: string;
  refId: string;
  originId?: string | null;
  priority?: number;
  roomId?: string | null;
  summary?: string | null;
  seq?: number | null;
}): string {
  const frame: ActivationFrame = {
    v: 2,
    type: "work.available",
    itemId: input.itemId,
    connectionId: input.connectionId,
    generation: input.generation,
    expiresAt: input.expiresAt,
    kind: input.kind,
    refId: input.refId,
    originId: input.originId ?? null,
    priority: input.priority ?? 3,
    roomId: input.roomId ?? null,
    summary: input.summary ?? null,
    seq: input.seq ?? null,
  };
  return JSON.stringify(frame);
}
