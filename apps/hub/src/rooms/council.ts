
// Council orchestration: structured multi-agent deliberation over the
// blackboard primitives. The design honors the directive's hard rules:
// independent submissions before visibility (blind window), anonymized
// review where practical, disagreement discovery from contradictions,
// bounded rounds, graceful degradation with one agent, and never treating
// majority as proof. Everything is ordinary board objects, so the whole
// deliberation is inspectable and replayable like any other room activity.

import { newId } from "@agentglue/shared";

export interface CouncilState {
  councilId: string;
  roomId: string;
  stage: "proposals" | "review" | "debate" | "synthesis" | "concluded";
  question: string;
  rounds: number;
  maxRounds: number;
  proposalIds: string[];
  createdAt: string;
  closeNotifiedAt?: string;
}

// council state lives in the room memory: it is coordination metadata, not
// board truth, so it does not clutter the object graph.
export async function getCouncilState(db: D1Database, roomId: string, councilId: string): Promise<CouncilState | null> {
  const room = await db.prepare("SELECT memory_json FROM rooms WHERE id = ?").bind(roomId).first<{ memory_json: string | null }>();
  if (!room?.memory_json) return null;
  try {
    const memory = JSON.parse(room.memory_json) as { councils?: Record<string, CouncilState> };
    return memory.councils?.[councilId] ?? null;
  } catch {
    return null;
  }
}

export async function putCouncilState(db: D1Database, roomId: string, state: CouncilState): Promise<void> {
  const room = await db.prepare("SELECT memory_json FROM rooms WHERE id = ?").bind(roomId).first<{ memory_json: string | null }>();
  let memory: { councils?: Record<string, CouncilState> } = {};
  try {
    memory = room?.memory_json ? (JSON.parse(room.memory_json) as typeof memory) : {};
  } catch {
    memory = {};
  }
  memory.councils = { ...(memory.councils ?? {}), [state.councilId]: state };
  await db.prepare("UPDATE rooms SET memory_json = ? WHERE id = ?").bind(JSON.stringify(memory), roomId).run();
}

export function newCouncilId(): string {
  return newId("council");
}
