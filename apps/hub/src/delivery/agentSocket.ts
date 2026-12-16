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
