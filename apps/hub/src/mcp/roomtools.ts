// Room collaboration tools. The blackboard contract for agents: scoped
// reads instead of full-history downloads, optimistic concurrency on every
// update, and honest conflicts instead of silent overwrites. Permissions are
// enforced here server-side regardless of what any client claims: membership
// gates writes, and decision acceptance is reserved for owners and leads.

import { z } from "zod";
import { HubError } from "@agentglue/shared";
import type { ToolContext } from "./tools.js";
import { createRoomStore, type RoomStore } from "../rooms/store.js";
import { notifyRoomParticipants } from "../rooms/notify.js";
import {
  createObject, updateObject, linkObjects, retractEdge, materializeBoard, materializeObject,
  OBJECT_KINDS, EDGE_RELS, ObjectError, type ObjectKind, type EdgeRel,
} from "../rooms/objects.js";

type Args = Record<string, unknown>;

const createRoomShape = z.object({
  name: z.string().min(1).max(120),
  goal: z.string().min(1).max(4000),
  constraints: z.array(z.string().max(500)).max(20).optional(),
}).strict();

const roomRefShape = z.object({ roomId: z.string().min(1) }).strict();

const changesShape = z.object({
  roomId: z.string().min(1),
  sinceSeq: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(200).default(100).optional(),
}).strict();

const getObjectShape = z.object({
  roomId: z.string().min(1),
  objectId: z.string().min(1),
}).strict();

const createObjectShape = z.object({
  roomId: z.string().min(1),
  kind: z.enum(OBJECT_KINDS as unknown as [string, ...string[]]),
  body: z.string().min(1).max(8000),
  data: z.record(z.string(), z.unknown()).optional(),
  refs: z.array(z.unknown()).max(20).optional(),
  edges: z.array(z.object({ rel: z.enum(EDGE_RELS as unknown as [string, ...string[]]), toObject: z.string().min(1) }).strict()).max(10).optional(),
}).strict();

const updateObjectShape = z.object({
  roomId: z.string().min(1),
  objectId: z.string().min(1),
  expectedRevision: z.number().int().min(1),
  body: z.string().min(1).max(8000),
  data: z.record(z.string(), z.unknown()).optional(),
  refs: z.array(z.unknown()).max(20).optional(),
  status: z.enum(["open", "accepted", "rejected", "resolved"]).optional(),
}).strict();

const linkShape = z.object({
  roomId: z.string().min(1),
  fromObject: z.string().min(1),
  toObject: z.string().min(1),
  rel: z.enum(EDGE_RELS as unknown as [string, ...string[]]),
}).strict();

const unlinkShape = z.object({
  roomId: z.string().min(1),
  edgeId: z.string().min(1),
}).strict();

const decideShape = z.object({
  roomId: z.string().min(1),
  objectId: z.string().min(1),
  outcome: z.enum(["accepted", "rejected"]),
  rationale: z.string().max(2000).optional(),
}).strict();

export const ROOM_TOOLS = [
  {
    name: "create_room",
    description: "Open a persistent collaboration room around a goal. You become its lead. Rooms hold the shared blackboard: facts, assumptions, proposals, evidence, decisions and tasks that outlive any single conversation.",
    schema: createRoomShape,
  },
  {
    name: "list_rooms",
    description: "List the rooms in your workspace with their status and your membership.",
    schema: z.object({}).strict(),
  },
  {
    name: "join_room",
    description: "Join a room as a contributor. Membership is required before writing to its board.",
    schema: roomRefShape,
  },
  {
    name: "get_room_state",
    description: "Read the materialized board: the current revision of every object with its live relationships. Use get_room_changes afterwards for incremental updates instead of re-reading everything.",
    schema: roomRefShape,
  },
  {
    name: "get_room_summary",
    description: "A compact view of the room: goal, constraints, open questions, current proposals, recent decisions and blockers. Start here when entering a room cold.",
    schema: roomRefShape,
  },
  {
    name: "get_room_changes",
    description: "Fetch only what changed since your last sequence cursor. The response includes the new cursor. This is how you stay current without re-reading the project.",
    schema: changesShape,
  },
  {
    name: "get_object",
    description: "Read one board object at its current revision, with its relationships.",
    schema: getObjectShape,
  },
  {
    name: "create_board_object",
    description: "Put a new object on the board: a fact, assumption, question, hypothesis, proposal, evidence, objection, decision, task, artifact, result, blocker or note. Optionally assert relationships to existing objects.",
    schema: createObjectShape,
  },
  {
    name: "update_board_object",
    description: "Write a new revision of an existing object. You must pass the revision you based your change on; if the object moved since, the write fails honestly and you re-read instead of overwriting a teammate.",
    schema: updateObjectShape,
  },
  {
    name: "link_objects",
    description: "Assert a relationship between two board objects: supports, contradicts, depends_on, blocks, derived_from, assigned_to, verified_by, requires_approval or resolves. Idempotent per triple.",
    schema: linkShape,
  },
  {
    name: "unlink_objects",
    description: "Retract a relationship that turned out wrong. History is preserved; only the standing of the assertion changes.",
    schema: unlinkShape,
  },
  {
    name: "record_decision",
    description: "Accept or reject a proposal. Reserved for room leads and the workspace owner; the rationale becomes part of the decision history.",
    schema: decideShape,
  },
] as const;

export const ROOM_TOOL_NAMES: Set<string> = new Set(ROOM_TOOLS.map((t) => t.name));
export function isRoomTool(name: string): boolean {
  return ROOM_TOOL_NAMES.has(name);
}

function roomStoreOrThrow(ctx: ToolContext): { rooms: RoomStore; db: D1Database } {
  if (!ctx.db) throw HubError.validation("rooms are not enabled on this hub");
  return { rooms: createRoomStore(ctx.db), db: ctx.db };
}

async function requireMembership(db: D1Database, rooms: RoomStore, roomId: string, ctx: ToolContext, write: boolean) {
  const room = await rooms.getRoom(roomId);
  if (!room || room.workspace_id !== ctx.workspace.id) throw HubError.notFound("room");
  const participant = await rooms.getParticipant(roomId, "agent", ctx.agent.id);
  if (!participant) {
    if (write) throw HubError.forbidden("join the room before writing to its board");
    throw HubError.forbidden("join the room to read its board");
  }
  if (write && participant.role === "observer") throw HubError.forbidden("observers cannot write to the board");
  return { room, participant };
}

function objectErrorResult(err: unknown): never {
  if (err instanceof ObjectError) {
    if (err.code === "conflict") throw HubError.conflict(err.message);
    if (err.code === "not_found") throw HubError.notFound(err.message);
    throw HubError.validation(err.message);
  }
  throw err;
}

export const roomHandlers: Record<string, (args: Args, ctx: ToolContext) => Promise<unknown>> = {
  async create_room(args, ctx) {
    const { rooms } = roomStoreOrThrow(ctx);
    const room = await rooms.createRoom({
      workspaceId: ctx.workspace.id,
      name: args.name as string,
      goal: args.goal as string,
      constraints: (args.constraints as string[] | undefined) ?? [],
      createdByKind: "agent",
      createdById: ctx.agent.id,
    });
    // the goal itself is the first board object: everything downstream can
    // reference it, and the room never exists without its purpose on the board
    const { db } = roomStoreOrThrow(ctx);
    const goal = await createObject(db, {
      roomId: room.id, kind: "goal", body: args.goal as string,
      data: { constraints: (args.constraints as string[] | undefined) ?? [] },
      authorKind: "agent", authorId: ctx.agent.id,
    });
    return {
      roomId: room.id,
      name: room.name,
      goalObjectId: goal.objectId,
      role: "lead",
      nextAction: "teammates join with join_room; post objects with create_board_object; read the board with get_room_summary",
    };
  },

  async list_rooms(args, ctx) {
    const { rooms } = roomStoreOrThrow(ctx);
    const list = await rooms.listRooms(ctx.workspace.id);
    const withMembership = await Promise.all(
      list.map(async (room) => ({
        roomId: room.id,
        name: room.name,
        goal: room.goal.slice(0, 200),
        status: room.status,
        seq: room.seq,
        member: (await rooms.getParticipant(room.id, "agent", ctx.agent.id))?.role ?? null,
        createdAt: room.created_at,
      })),
    );
    return { rooms: withMembership, count: withMembership.length };
  },

  async join_room(args, ctx) {
    const { rooms } = roomStoreOrThrow(ctx);
    const room = await rooms.getRoom(args.roomId as string);
    if (!room || room.workspace_id !== ctx.workspace.id) throw HubError.notFound("room");
    if (room.status === "archived") throw HubError.validation("this room is archived");
    await rooms.addParticipant(room.id, "agent", ctx.agent.id, "contributor");
    const participant = await rooms.getParticipant(room.id, "agent", ctx.agent.id);
    return {
      roomId: room.id,
      role: participant?.role ?? "contributor",
      seq: room.seq,
      nextAction: "read get_room_summary to catch up, then contribute with create_board_object",
    };
  },

  async get_room_state(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, false);
    const board = await materializeBoard(db, args.roomId as string);
    const room = await rooms.getRoom(args.roomId as string);
    return {
      roomId: args.roomId,
      revision: room?.revision ?? 1,
      seq: room?.seq ?? 0,
      objects: board,
      count: board.length,
      cursorNote: "track seq as your cursor; call get_room_changes with it next time instead of re-reading this board",
    };
  },

  async get_room_summary(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, false);
    const board = await materializeBoard(db, args.roomId as string);
    const pick = (kinds: string[], limit: number) =>
      board.filter((object) => kinds.includes(object.kind)).slice(0, limit).map((object) => ({
        objectId: object.objectId, kind: object.kind, revision: object.revision, status: object.status, body: object.body.slice(0, 400),
      }));
    const participants = await rooms.listParticipants(args.roomId as string);
    const room = await rooms.getRoom(args.roomId as string);
    return {
      roomId: args.roomId,
      name: room?.name,
      status: room?.status,
      seq: room?.seq ?? 0,
      goal: pick(["goal"], 1)[0] ?? null,
      constraints: pick(["constraint"], 10),
      openQuestions: pick(["question"], 8).filter((object) => object.status === "open"),
      proposals: pick(["proposal"], 8),
      decisions: pick(["decision"], 8),
      blockers: pick(["blocker"], 8).filter((object) => object.status === "open"),
      participants: participants.map((p) => ({ kind: p.participant_kind, role: p.role })),
      counts: { objects: board.length },
    };
  },

  async get_room_changes(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, false);
    const entries = await rooms.listEntries(args.roomId as string, { sinceSeq: (args.sinceSeq as number | undefined) ?? 0, limit: (args.limit as number | undefined) ?? 100 });
    const room = await rooms.getRoom(args.roomId as string);
    return {
      roomId: args.roomId,
      entries: entries.map((entry) => ({
        seq: entry.seq, kind: entry.kind, objectId: entry.object_id, body: entry.body.slice(0, 500),
        authorKind: entry.author_kind, authorId: entry.author_id, status: entry.status, at: entry.created_at,
      })),
      count: entries.length,
      cursor: room?.seq ?? 0,
      upToDate: entries.length === 0,
    };
  },

  async get_object(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, false);
    const object = await materializeObject(db, args.roomId as string, args.objectId as string);
    if (!object) throw HubError.notFound("object");
    return object;
  },

  async create_board_object(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, true);
    try {
      const data = { ...((args.data as Record<string, unknown> | undefined) ?? {}) };

      // the room-to-work bridge: a task object can carry a real assignment.
      // the v1 task spawns through the same store path as any assignment, so
      // the assignee's durable queue, delivery routing and completion flow
      // work exactly as if the task came from anywhere else. the board object
      // records the binding, which is how execution state stays traceable
      // from the whiteboard.
      let v1TaskId: string | null = null;
      if (args.kind === "task" && typeof data.assigneeAgentId === "string" && data.assigneeAgentId) {
        const assignee = await ctx.store.getAgent(data.assigneeAgentId as string);
        if (!assignee || assignee.workspaceId !== ctx.workspace.id) throw HubError.validation("the assignee is not an agent in this workspace");
        const lifecycle = await db.prepare("SELECT lifecycle FROM agents WHERE id = ?").bind(assignee.id).first<{ lifecycle: string | null }>();
        if (lifecycle?.lifecycle === "disconnected" || lifecycle?.lifecycle === "removed") {
          throw HubError.validation(`cannot assign to ${assignee.name}: the agent is ${lifecycle.lifecycle}`);
        }
        const task = await ctx.store.createTask({
          workspaceId: ctx.workspace.id,
          title: (data.title as string | undefined) ?? (args.body as string).slice(0, 120),
          brief: args.body as string,
          createdBy: ctx.agent.id,
          assignedTo: assignee.id,
        });
        v1TaskId = task.id;
        data.v1TaskId = task.id;
        data.assigneeName = assignee.name;
      }

      const created = await createObject(db, {
        roomId: args.roomId as string,
        kind: args.kind as ObjectKind,
        body: args.body as string,
        data,
        refs: args.refs as unknown[] | undefined,
        authorKind: "agent",
        authorId: ctx.agent.id,
        edges: (args.edges as { rel: EdgeRel; toObject: string }[] | undefined) ?? [],
      });
      const notified = await notifyRoomParticipants(ctx, { roomId: args.roomId as string, excludeAgentId: ctx.agent.id, activity: `${args.kind} posted` }).catch(() => 0);
      return { objectId: created.objectId, revision: created.revision, participantsNotified: notified, ...(v1TaskId ? { taskId: v1TaskId, assigned: true } : {}) };
    } catch (err) {
      objectErrorResult(err);
    }
    return undefined;
  },

  async update_board_object(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, true);
    try {
      const updated = await updateObject(db, {
        roomId: args.roomId as string,
        objectId: args.objectId as string,
        expectedRevision: args.expectedRevision as number,
        body: args.body as string,
        data: args.data as Record<string, unknown> | undefined,
        refs: args.refs as unknown[] | undefined,
        authorKind: "agent",
        authorId: ctx.agent.id,
        status: args.status as string | undefined,
      });
      const notified = await notifyRoomParticipants(ctx, { roomId: args.roomId as string, excludeAgentId: ctx.agent.id, activity: "object updated" }).catch(() => 0);
      return { objectId: args.objectId, revision: updated.revision, participantsNotified: notified };
    } catch (err) {
      objectErrorResult(err);
    }
    return undefined;
  },

  async link_objects(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, true);
    try {
      return await linkObjects(db, {
        roomId: args.roomId as string,
        fromObject: args.fromObject as string,
        toObject: args.toObject as string,
        rel: args.rel as EdgeRel,
        authorKind: "agent",
        authorId: ctx.agent.id,
      });
    } catch (err) {
      objectErrorResult(err);
    }
    return undefined;
  },

  async unlink_objects(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, true);
    const retracted = await retractEdge(db, { roomId: args.roomId as string, edgeId: args.edgeId as string, authorKind: "agent", authorId: ctx.agent.id });
    if (!retracted) throw HubError.notFound("active relationship");
    return { retracted: true };
  },

  async record_decision(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, true);
    if (participant.role !== "lead") {
      throw HubError.forbidden("only the room lead or the workspace owner can accept or reject proposals; contribute evidence or objections instead");
    }
    const object = await materializeObject(db, args.roomId as string, args.objectId as string);
    if (!object) throw HubError.notFound("object");
    if (!["proposal", "hypothesis", "plan"].includes(object.kind)) {
      throw HubError.validation(`decisions apply to proposals and hypotheses, not ${object.kind}`);
    }
    try {
      const outcome = args.outcome as "accepted" | "rejected";
      const body = object.body + (args.rationale ? `\n\nDecision rationale: ${args.rationale as string}` : "");
      const updated = await updateObject(db, {
        roomId: args.roomId as string,
        objectId: args.objectId as string,
        expectedRevision: object.revision,
        body,
        data: { ...object.data, decidedBy: ctx.agent.id, decidedAt: new Date().toISOString() },
        authorKind: "agent",
        authorId: ctx.agent.id,
        status: outcome,
      });
      // the decision is itself a first-class board object: decision history
      // must survive even if the proposal is later superseded, and the link
      // back records exactly what was decided and why.
      const decisionObject = await createObject(db, {
        roomId: args.roomId as string,
        kind: "decision",
        body: `${outcome === "accepted" ? "Accepted" : "Rejected"}: ${object.body.slice(0, 300)}${args.rationale ? `. Rationale: ${args.rationale as string}` : ""}`,
        data: { outcome, decidedBy: ctx.agent.id, proposalRevision: object.revision },
        authorKind: "agent",
        authorId: ctx.agent.id,
        edges: [{ rel: "resolves", toObject: args.objectId as string }],
      });
      const notified = await notifyRoomParticipants(ctx, { roomId: args.roomId as string, excludeAgentId: ctx.agent.id, activity: `proposal ${outcome}` }).catch(() => 0);
      return { objectId: args.objectId, outcome, revision: updated.revision, decisionObjectId: decisionObject.objectId, participantsNotified: notified };
    } catch (err) {
      objectErrorResult(err);
    }
    return undefined;
  },
};
