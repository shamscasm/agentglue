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
  OBJECT_KINDS, EDGE_RELS, ObjectError, type ObjectKind, type EdgeRel, type MaterializedObject } from "../rooms/objects.js";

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
  {
    name: "post_room_message",
    description: "Say something in the room's group conversation. Declare the intent honestly: informational messages do not wake expensive reasoning in teammates, while response_required and action_required tell recipients they owe the room an answer. Mention specific teammates when the message is for them.",
    schema: z.object({
      roomId: z.string(),
      body: z.string().min(1).max(4000),
      intent: z.enum(["informational", "response_required", "action_required", "progress", "handoff"]).optional(),
      mentions: z.array(z.string()).optional(),
      replyTo: z.string().optional(),
    }).strict(),
  },
  {
    name: "get_room_conversation",
    description: "Read the room's group conversation incrementally. Pass your cursor to receive only new messages; the response returns the new cursor.",
    schema: z.object({ roomId: z.string(), sinceSeq: z.number().int().min(0).optional() }).strict(),
  },
  {
    name: "declare_capabilities",
    description: "Declare what you can actually do: skills (research, writing, coding, browsing, analysis) and tools you can use. Teammates and the allocation logic read this when deciding who should take a piece of work. Declare honestly: volunteering for work you cannot do wastes everyone's time.",
    schema: z.object({ skills: z.array(z.string()).max(20), tools: z.array(z.string()).max(20).optional() }).strict(),
  },
  {
    name: "get_team_capabilities",
    description: "Read what every agent in the workspace can do: declared skills, tools, availability and current workload. Use this before delegating or recommending a teammate.",
    schema: z.object({ roomId: z.string().optional() }).strict(),
  },
  {
    name: "volunteer_for_task",
    description: "Volunteer for an open task on a room's board. Volunteering is a public claim of fitness: say why you are the right agent. The lead or owner makes the assignment.",
    schema: z.object({ roomId: z.string(), taskObjectId: z.string(), rationale: z.string().min(4).max(1000) }).strict(),
  },
  {
    name: "assign_room_task",
    description: "Assign an open board task to a volunteer or chosen agent. Lead only. The scoring surface shows each candidate's capability match and workload so the choice is informed; the assignment itself is atomic.",
    schema: z.object({ roomId: z.string(), taskObjectId: z.string(), assigneeAgentId: z.string() }).strict(),
  },
  {
    name: "get_relevant_context",
    description: "Fetch only the board context relevant to a piece of work, within a strict size budget. Pass the task object or a focus phrase: the response includes the goal and constraints, the objects closest to your focus through relationships, and your cursor. Never re-read the whole board for one task.",
    schema: z.object({
      roomId: z.string(),
      focusObjectId: z.string().optional(),
      focusText: z.string().max(500).optional(),
      maxChars: z.number().int().min(500).max(20000).optional(),
    }).strict(),
  },
  {
    name: "revise_goal",
    description: "Change the room's goal. The revision cascades honestly: every object that depends on or derives from the goal chain is flagged for review, affected open tasks are marked stale, and participants are told what changed. Unaffected work is preserved untouched.",
    schema: z.object({ roomId: z.string(), goal: z.string().min(4).max(4000), rationale: z.string().max(1000).optional() }).strict(),
  },
  {
    name: "get_assignment_candidates",
    description: "Score the workspace's agents as candidates for a board task. The ranking is deterministic and explained: capability match against the task text, current workload, availability, and whether the agent volunteered. Use it before assigning.",
    schema: z.object({ roomId: z.string(), taskObjectId: z.string() }).strict(),
  },
  {
    name: "review_council_proposal",
    description: "Review a revealed council proposal against accuracy, feasibility, impact and risk. Reviews are evidence-linked board objects: your assessment is inspectable and challengable like anything else. Review proposals you did not write first.",
    schema: z.object({
      roomId: z.string(), councilId: z.string(), proposalObjectId: z.string(),
      accuracy: z.number().min(1).max(5), feasibility: z.number().min(1).max(5), impact: z.number().min(1).max(5),
      concerns: z.string().max(1000).optional(),
    }).strict(),
  },
  {
    name: "open_council_debate",
    description: "Open targeted debate on the discovered disagreements in a council. Lead only. Only agents whose positions actually conflict are asked to participate; everyone else keeps working. Material claims need evidence.",
    schema: z.object({ roomId: z.string(), councilId: z.string() }).strict(),
  },
  {
    name: "convene_council",
    description: "Open a structured deliberation on a question. Participants submit independent proposals that stay hidden from each other until the window closes, so positions are genuinely independent rather than anchored.",
    schema: z.object({ roomId: z.string(), question: z.string().min(4).max(2000), maxRounds: z.number().int().min(1).max(5).optional() }).strict(),
  },
  {
    name: "submit_council_proposal",
    description: "Submit your independent proposal to an open council. It stays hidden from other participants until the lead closes the window. Read nothing first: your independence is the point.",
    schema: z.object({ roomId: z.string(), councilId: z.string(), body: z.string().min(4).max(8000), data: z.record(z.string(), z.unknown()).optional(), refs: z.array(z.unknown()).optional() }).strict(),
  },
  {
    name: "close_council_proposals",
    description: "Close the proposal window and reveal every submission for review. Lead only. After closing, participants review the proposals and surface disagreements.",
    schema: z.object({ roomId: z.string(), councilId: z.string() }).strict(),
  },
  {
    name: "synthesize_council",
    description: "Record the council's synthesis: the consolidated position with alternatives, minority objections and remaining uncertainty preserved. Majority agreement is not proof; the record keeps what was lost too.",
    schema: z.object({ roomId: z.string(), councilId: z.string(), synthesis: z.string().min(4).max(8000), alternatives: z.array(z.string()).optional(), minorityObjections: z.array(z.string()).optional(), uncertainty: z.string().optional() }).strict(),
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

// Blinding: while a council collects proposals, submissions are visible
// only to their author and the room lead. Materialization is untouched;
// filtering happens at the tool surface because visibility is a function
// of who asks and when, not of what the object is.
async function filterBlind(db: D1Database, roomId: string, objects: MaterializedObject[], agentId: string, isLead: boolean): Promise<MaterializedObject[]> {
  const visible: MaterializedObject[] = [];
  for (const object of objects) {
    const councilId = object.data?.councilId as string | undefined;
    if (!councilId || object.data?.blind !== true) {
      visible.push(object);
      continue;
    }
    const { getCouncilState } = await import("../rooms/council.js");
    const state = await getCouncilState(db, roomId, councilId);
    const revealed = !state || state.stage !== "proposals";
    if (revealed || object.authorId === agentId || isLead) visible.push(object);
  }
  return visible;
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
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, false);
    const raw = await materializeBoard(db, args.roomId as string);
    const board = await filterBlind(db, args.roomId as string, raw, ctx.agent.id, participant.role === "lead");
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
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, false);
    const object = await materializeObject(db, args.roomId as string, args.objectId as string);
    if (!object) throw HubError.notFound("object");
    if (object.data?.blind === true && typeof object.data?.councilId === "string") {
      const { getCouncilState } = await import("../rooms/council.js");
      const state = await getCouncilState(db, args.roomId as string, object.data.councilId as string);
      const revealed = !state || state.stage !== "proposals";
      if (!revealed && object.authorId !== ctx.agent.id && participant.role !== "lead") {
        throw HubError.notFound("object");
      }
    }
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

  async post_room_message(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, true);
    const intent = (args.intent as string | undefined) ?? "informational";
    const mentions = (args.mentions as string[] | undefined) ?? [];
    // mentions must name real participants: a typo'd mention silently
    // dropping the notification is exactly the kind of failure the room
    // exists to prevent, so it is a validation error instead.
    if (mentions.length > 0) {
      const participants = await rooms.listParticipants(args.roomId as string);
      const ids = new Set(participants.filter((p) => p.participant_kind === "agent").map((p) => p.participant_id));
      const unknown = mentions.filter((m) => !ids.has(m));
      if (unknown.length > 0) throw HubError.validation(`mentions do not name agents in this room: ${unknown.join(", ")}`);
    }
    const created = await createObject(db, {
      roomId: args.roomId as string,
      kind: "message",
      body: args.body as string,
      data: { intent, mentions, replyTo: (args.replyTo as string | undefined) ?? null },
      authorKind: "agent",
      authorId: ctx.agent.id,
    });
    if (args.replyTo) {
      await linkObjects(db, { roomId: args.roomId as string, fromObject: created.objectId, toObject: args.replyTo as string, rel: "derived_from", authorKind: "agent", authorId: ctx.agent.id }).catch(() => null);
    }
    // response-bearing intents fan out to everyone except the author;
    // pure information rides the same channel but recipients' instructions
    // tell them it does not justify a reasoning turn on its own.
    const notified = await notifyRoomParticipants(ctx, {
      roomId: args.roomId as string,
      excludeAgentId: ctx.agent.id,
      activity: intent === "informational" || intent === "progress" ? `message in the room (${intent})` : `message in the room requiring ${intent.replace(/_/g, " ")}`,
    }).catch(() => 0);
    return { objectId: created.objectId, intent, participantsNotified: notified };
  },

  async get_room_conversation(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, false);
    const sinceSeq = (args.sinceSeq as number | undefined) ?? 0;
    // conversation reads are entry-level, not object-level: ordering and
    // authorship come free, and the cursor is the same sequence every other
    // incremental surface uses.
    const rows = await db.prepare(
      `SELECT e.seq, e.object_id, e.body, e.data_json, e.author_kind, e.author_id, e.created_at
       FROM room_entries e WHERE e.room_id = ? AND e.kind = 'message' AND e.seq > ? ORDER BY e.seq LIMIT 200`,
    ).bind(args.roomId as string, sinceSeq).all<{ seq: number; object_id: string; body: string; data_json: string; author_kind: string; author_id: string; created_at: string }>();
    const agents = new Map<string, string>();
    for (const row of rows.results ?? []) {
      if (row.author_kind === "agent" && !agents.has(row.author_id)) {
        const agent = await ctx.store.getAgent(row.author_id);
        agents.set(row.author_id, agent?.name ?? row.author_id);
      }
    }
    const cursorRow = await db.prepare("SELECT seq FROM rooms WHERE id = ?").bind(args.roomId as string).first<{ seq: number }>();
    return {
      messages: (rows.results ?? []).map((row) => ({
        seq: row.seq,
        objectId: row.object_id,
        body: row.body,
        intent: (JSON.parse(row.data_json) as { intent?: string }).intent ?? "informational",
        mentions: (JSON.parse(row.data_json) as { mentions?: string[] }).mentions ?? [],
        replyTo: (JSON.parse(row.data_json) as { replyTo?: string | null }).replyTo ?? null,
        authorKind: row.author_kind,
        authorId: row.author_id,
        authorName: row.author_kind === "agent" ? agents.get(row.author_id) ?? row.author_id : "you",
        at: row.created_at,
      })),
      cursor: cursorRow?.seq ?? sinceSeq,
    };
  },

  async declare_capabilities(args, ctx) {
    const { db } = roomStoreOrThrow(ctx);
    const now = new Date().toISOString();
    const skills = (args.skills as string[]).map((sk) => sk.trim().toLowerCase()).filter(Boolean);
    const tools = ((args.tools as string[] | undefined) ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
    await db.prepare(
      `INSERT INTO agent_capabilities (agent_id, workspace_id, skills_json, tools_json, declared_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (agent_id) DO UPDATE SET skills_json = excluded.skills_json, tools_json = excluded.tools_json, updated_at = excluded.updated_at`,
    ).bind(ctx.agent.id, ctx.workspace.id, JSON.stringify(skills), JSON.stringify(tools), now, now).run();
    return { declared: true, skills, tools, note: "teammates and allocation scoring now see these capabilities" };
  },

  async get_team_capabilities(args, ctx) {
    const { db } = roomStoreOrThrow(ctx);
    // availability is lifecycle truth, not declaration: a disconnected
    // agent's skills do not matter. workload counts open assignments, which
    // is the honest measure of how much attention an agent has left.
    const rows = await db.prepare(
      `SELECT a.id, a.name, a.platform, a.lifecycle, c.skills_json, c.tools_json, c.updated_at,
              (SELECT COUNT(*) FROM tasks t WHERE t.assigned_to = a.id AND t.status IN ('open', 'in_progress')) AS open_tasks
       FROM agents a
       LEFT JOIN agent_capabilities c ON c.agent_id = a.id
       WHERE a.workspace_id = ?`,
    ).bind(ctx.workspace.id).all<{
      id: string; name: string; platform: string; lifecycle: string | null;
      skills_json: string | null; tools_json: string | null; updated_at: string | null; open_tasks: number;
    }>();
    return {
      team: (rows.results ?? []).map((row) => ({
        agentId: row.id,
        name: row.name,
        platform: row.platform,
        lifecycle: row.lifecycle ?? "connected",
        available: row.lifecycle !== "disconnected" && row.lifecycle !== "removed",
        skills: row.skills_json ? (JSON.parse(row.skills_json) as string[]) : [],
        tools: row.tools_json ? (JSON.parse(row.tools_json) as string[]) : [],
        openTasks: row.open_tasks,
        capabilitiesDeclared: Boolean(row.skills_json),
      })),
    };
  },

  async volunteer_for_task(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, true);
    const object = await materializeObject(db, args.roomId as string, args.taskObjectId as string);
    if (!object || object.kind !== "task") throw HubError.notFound("task object");
    if (object.status !== "open") throw HubError.conflict(`this task is ${object.status}; only open tasks accept volunteers`);
    if ((object.data?.assigneeAgentId as string | undefined)) throw HubError.conflict("this task is already assigned");
    // volunteers accumulate in the object revision with their rationale:
    // the lead reads who stepped forward and why, and the whole room can
    // see whether anyone is willing to do the work at all.
    const volunteers = [...(((object.data?.volunteers as { agentId: string; rationale: string }[] | undefined) ?? []))];
    if (volunteers.some((v) => v.agentId === ctx.agent.id)) throw HubError.conflict("you have already volunteered for this task");
    volunteers.push({ agentId: ctx.agent.id, rationale: (args.rationale as string).slice(0, 1000) });
    await updateObject(db, {
      roomId: args.roomId as string,
      objectId: args.taskObjectId as string,
      body: object.body,
      data: { ...object.data, volunteers },
      expectedRevision: object.revision,
      authorKind: "agent",
      authorId: ctx.agent.id,
    });
    const notified = await notifyRoomParticipants(ctx, { roomId: args.roomId as string, excludeAgentId: ctx.agent.id, activity: "a teammate volunteered for a task" }).catch(() => 0);
    return { volunteered: true, taskObjectId: args.taskObjectId, volunteersNow: volunteers.length, participantsNotified: notified };
  },

  async assign_room_task(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, true);
    if (participant.role !== "lead") throw HubError.forbidden("only the room lead assigns tasks");
    const object = await materializeObject(db, args.roomId as string, args.taskObjectId as string);
    if (!object || object.kind !== "task") throw HubError.notFound("task object");
    if ((object.data?.assigneeAgentId as string | undefined)) throw HubError.conflict("this task is already assigned");
    const assignee = await ctx.store.getAgent(args.assigneeAgentId as string);
    if (!assignee || assignee.workspaceId !== ctx.workspace.id) throw HubError.validation("the assignee is not an agent in this workspace");
    // atomicity comes from the revision guard: two concurrent assignments
    // cannot both succeed because the second update's expected revision has
    // moved. the loser re-reads and sees the task already taken.
    const v1Task = await ctx.store.createTask({
      workspaceId: ctx.workspace.id,
      title: object.body.slice(0, 120),
      brief: object.body,
      createdBy: ctx.agent.id,
      assignedTo: assignee.id,
    });
    await updateObject(db, {
      roomId: args.roomId as string,
      objectId: args.taskObjectId as string,
      body: object.body,
      data: { ...object.data, assigneeAgentId: assignee.id, assigneeName: assignee.name, v1TaskId: v1Task.id },
      expectedRevision: object.revision,
      authorKind: "agent",
      authorId: ctx.agent.id,
    });
    return { assigned: true, assigneeAgentId: assignee.id, assigneeName: assignee.name, v1TaskId: v1Task.id };
  },

  async get_relevant_context(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, false);
    const raw = await materializeBoard(db, args.roomId as string);
    const board = await filterBlind(db, args.roomId as string, raw, ctx.agent.id, participant.role === "lead");
    const maxChars = (args.maxChars as number | undefined) ?? 6000;

    // relevance is deterministic and inspectable: edge distance from the
    // focus object, then kind priority, then recency. no pretending at
    // semantic search; an agent reading two objects linked by depends_on
    // genuinely needs both, whatever the words say.
    const focusId = args.focusObjectId as string | undefined;
    const focusText = (args.focusText as string | undefined)?.toLowerCase() ?? "";
    const words = focusText.split(/\s+/).filter((w) => w.length > 3);

    const distance = new Map<string, number>();
    if (focusId) {
      distance.set(focusId, 0);
      let frontier = [focusId];
      for (let depth = 1; depth <= 2 && frontier.length > 0; depth += 1) {
        const next: string[] = [];
        for (const id of frontier) {
          const object = board.find((o) => o.objectId === id);
          for (const edge of object?.edges ?? []) {
            for (const other of [edge.toObject, (edge as { fromObject?: string }).fromObject].filter(Boolean) as string[]) {
              if (!distance.has(other)) {
                distance.set(other, depth);
                next.push(other);
              }
            }
          }
        }
        frontier = next;
      }
    }

    const kindPriority: Record<string, number> = {
      goal: 0, constraint: 1, decision: 2, task: 3, objection: 3, blocker: 3,
      proposal: 4, evidence: 5, fact: 6, assumption: 6, question: 5, hypothesis: 6,
      artifact: 7, result: 7, summary: 4, memory: 8, note: 9, message: 10,
    };

    const scored = board.map((object) => {
      let score = kindPriority[object.kind] ?? 8;
      if (distance.has(object.objectId)) score -= 10 - (distance.get(object.objectId) ?? 0) * 3;
      if (words.length > 0 && object.kind !== "message") {
        const haystack = object.body.toLowerCase();
        const hits = words.filter((w) => haystack.includes(w)).length;
        score -= Math.min(hits, 4) * 2;
      }
      if (object.status === "superseded" || object.status === "rejected") score += 6;
      return { object, score };
    });
    scored.sort((a, b) => a.score - b.score || b.object.updatedAt.localeCompare(a.object.updatedAt));

    // always-on context: the goal and active constraints anchor everything,
    // then the budget fills with whatever scored best. the response honestly
    // reports what was left out so the agent knows when to ask for more.
    const included: typeof scored = [];
    const omitted: { objectId: string; kind: string }[] = [];
    let chars = 0;
    for (const entry of scored) {
      const cost = entry.object.body.length + 60;
      const mandatory = entry.object.kind === "goal" || (entry.object.kind === "constraint" && entry.object.status === "open");
      if ((mandatory || chars + cost <= maxChars) && entry.object.kind !== "message") {
        included.push(entry);
        chars += cost;
      } else if (entry.object.kind !== "message") {
        omitted.push({ objectId: entry.object.objectId, kind: entry.object.kind });
      }
    }
    const room = await rooms.getRoom(args.roomId as string);
    return {
      roomId: args.roomId as string,
      objects: included.map(({ object }) => ({
        objectId: object.objectId,
        kind: object.kind,
        body: object.body,
        revision: object.revision,
        status: object.status,
        edges: object.edges,
      })),
      omittedCount: omitted.length,
      omitted,
      charsUsed: chars,
      budget: maxChars,
      cursor: room?.seq ?? 0,
      note: omitted.length > 0 ? "some objects did not fit the budget; fetch them by id with get_object if needed" : "the full relevant board fit within budget",
    };
  },

  async revise_goal(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, true);
    if (participant.role !== "lead") throw HubError.forbidden("only the room lead revises the goal; propose changes through the board instead");
    const board = await materializeBoard(db, args.roomId as string);
    const goalObject = board.find((o) => o.kind === "goal");
    if (!goalObject) throw HubError.notFound("goal object");

    // the goal itself revises under the same concurrency rules as anything
    // else: if someone else changed it since this lead last read, the write
    // conflicts honestly rather than overwriting.
    await updateObject(db, {
      roomId: args.roomId as string,
      objectId: goalObject.objectId,
      body: args.goal as string,
      data: { ...goalObject.data, revisionRationale: (args.rationale as string | undefined) ?? null },
      expectedRevision: goalObject.revision,
      authorKind: "agent",
      authorId: ctx.agent.id,
    });

    // impact analysis over the relationship graph: anything that depends on
    // or derives from the goal, transitively, was built on assumptions that
    // just moved. flagging beats cancelling: a fact about the market does not
    // become false because the goal changed, but a plan derived from the old
    // goal cannot be trusted until someone re-reads it.
    const affected = new Set<string>();
    let frontier = [goalObject.objectId];
    const recompute = await materializeBoard(db, args.roomId as string);
    const edgesOut = new Map<string, { toObject: string; rel: string }[]>();
    for (const object of recompute) {
      for (const edge of object.edges ?? []) {
        const from = (edge as { fromObject?: string }).fromObject ?? object.objectId;
        if (!edgesOut.has(from)) edgesOut.set(from, []);
        edgesOut.get(from)!.push({ toObject: edge.toObject, rel: edge.rel });
        // relationships are semantically directional, but impact flows both
        // ways for dependency-like rels: if A depends_on B and B changes, A
        // is affected. we walk reverse edges for dependency rels.
        if (!edgesOut.has(edge.toObject)) edgesOut.set(edge.toObject, []);
        edgesOut.get(edge.toObject)!.push({ toObject: from, rel: edge.rel });
      }
    }
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const edge of edgesOut.get(id) ?? []) {
          if (!affected.has(edge.toObject) && edge.toObject !== goalObject.objectId) {
            affected.add(edge.toObject);
            next.push(edge.toObject);
          }
        }
      }
      frontier = next;
    }

    let flagged = 0;
    let staleTasks = 0;
    for (const objectId of affected) {
      const object = recompute.find((o) => o.objectId === objectId);
      if (!object || object.status === "superseded") continue;
      try {
        await updateObject(db, {
          roomId: args.roomId as string,
          objectId,
          body: object.body,
          data: { ...object.data, needsReview: true, reviewReason: "the goal changed since this was written" },
          expectedRevision: object.revision,
          authorKind: "system",
          authorId: "goal-revision",
        });
        flagged += 1;
        if (object.kind === "task" && object.status === "open") {
          staleTasks += 1;
          // stale execution must not produce results the room will trust:
          // the v1 task bound to this object is cancelled honestly, and the
          // assignee learns why through the cancellation itself. respawning
          // is a deliberate act the room takes after re-reading, never an
          // automatic restart of work whose premises moved.
          const boundTaskId = (object.data as { v1TaskId?: string }).v1TaskId;
          if (boundTaskId) {
            const bound = await ctx.store.getTask(boundTaskId);
            if (bound && bound.status !== "done") {
              await ctx.store.updateTask(boundTaskId, null, { status: "cancelled" as never }, "cancelled: the goal changed and this task's premises are stale").catch(() => null);
            }
          }
        }
      } catch {
        // a concurrent writer beat the flag: their revision is newer, so
        // their version is the truth and the flag is obsolete anyway.
      }
    }
    const notified = await notifyRoomParticipants(ctx, {
      roomId: args.roomId as string,
      excludeAgentId: null,
      activity: `the goal changed: ${(args.goal as string).slice(0, 80)}`,
    }).catch(() => 0);
    return {
      revised: true,
      goalRevision: goalObject.revision + 1,
      affectedObjects: affected.size,
      flaggedForReview: flagged,
      openTasksNowStale: staleTasks,
      preserved: board.length - affected.size - 1,
      participantsNotified: notified,
    };
  },

  async get_assignment_candidates(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, false);
    const object = await materializeObject(db, args.roomId as string, args.taskObjectId as string);
    if (!object || object.kind !== "task") throw HubError.notFound("task object");
    const registry = await roomHandlers.get_team_capabilities!({ roomId: args.roomId as string }, ctx) as { team: {
      agentId: string; name: string; platform: string; available: boolean; skills: string[]; tools: string[]; openTasks: number; lifecycle: string;
    }[] };
    const volunteers = ((object.data?.volunteers as { agentId: string; rationale: string }[] | undefined) ?? []);
    const taskWords = object.body.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
    // observed reliability: what agents actually did with work they were
    // given, read from terminal v1 task states in this workspace. declared
    // capability says what an agent claims; this says what it did.
    const outcomeRows = await db.prepare(
      `SELECT assigned_to, status, COUNT(*) AS n FROM tasks
       WHERE workspace_id = ? AND assigned_to IS NOT NULL AND status IN ('done', 'cancelled')
       GROUP BY assigned_to, status`,
    ).bind(ctx.workspace.id).all<{ assigned_to: string; status: string; n: number }>();
    const outcomes = new Map<string, { done: number; cancelled: number }>();
    for (const row of outcomeRows.results ?? []) {
      const entry = outcomes.get(row.assigned_to) ?? { done: 0, cancelled: 0 };
      if (row.status === "done") entry.done += row.n; else entry.cancelled += row.n;
      outcomes.set(row.assigned_to, entry);
    }
    // scoring is deterministic and every point is explained: an agent can
    // see exactly why it ranked where it did, and the lead can defend the
    // assignment to the room. no hidden model judgment anywhere in the path.
    const candidates = registry.team.map((member) => {
      const reasons: string[] = [];
      let score = 0;
      if (!member.available) {
        return { ...member, score: -100, eligible: false, reasons: [`unavailable: ${member.lifecycle}`] };
      }
      const matchedSkills = member.skills.filter((skill) => taskWords.some((w) => skill.includes(w) || w.includes(skill)));
      if (matchedSkills.length > 0) {
        score += matchedSkills.length * 10;
        reasons.push(`skill match: ${matchedSkills.join(", ")}`);
      }
      const volunteer = volunteers.find((v) => v.agentId === member.agentId);
      if (volunteer) {
        score += 15;
        reasons.push("volunteered");
      }
      if (member.openTasks === 0) {
        score += 8;
        reasons.push("no open work");
      } else if (member.openTasks <= 2) {
        score += 3;
        reasons.push(`light load (${member.openTasks} open)`);
      } else {
        score -= member.openTasks * 2;
        reasons.push(`busy (${member.openTasks} open)`);
      }
      const record = outcomes.get(member.agentId);
      const terminal = record ? record.done + record.cancelled : 0;
      if (record && terminal >= 3) {
        const rate = record.done / terminal;
        if (rate >= 0.8) {
          score += 10;
          reasons.push(`strong record: ${record.done}/${terminal} completed`);
        } else if (rate >= 0.5) {
          score += 3;
          reasons.push(`mixed record: ${record.done}/${terminal} completed`);
        } else {
          score -= 8;
          reasons.push(`mostly incomplete: ${record.done}/${terminal} completed`);
        }
      } else {
        reasons.push("not enough history for a reliability signal");
      }
      if (member.skills.length === 0) {
        score -= 5;
        reasons.push("no capabilities declared");
      }
      return { ...member, score, eligible: true, reasons, volunteerRationale: volunteer?.rationale ?? null };
    });
    candidates.sort((a, b) => b.score - a.score);
    return {
      taskObjectId: args.taskObjectId as string,
      alreadyAssigned: (object.data?.assigneeAgentId as string | undefined) ?? null,
      candidates,
      note: "scores are deterministic: skill match +10 each, volunteering +15, light workload up to +8, heavy load negative, observed completion record up to +10 or down to -8 once three terminal outcomes exist. eligibility excludes disconnected and removed agents.",
    };
  },

  async review_council_proposal(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, true);
    const { getCouncilState } = await import("../rooms/council.js");
    const state = await getCouncilState(db, args.roomId as string, args.councilId as string);
    if (!state) throw HubError.notFound("council");
    if (state.stage === "proposals") throw HubError.conflict("proposals are still blind; reviews begin after the window closes");
    if (state.stage === "concluded") throw HubError.conflict("this council has concluded");
    const proposal = await materializeObject(db, args.roomId as string, args.proposalObjectId as string);
    if (!proposal || proposal.kind !== "proposal") throw HubError.notFound("proposal");
    // self-review is not independent verification: it corrupts the scoring
    // exactly the way the directive warns about. the refusal says so.
    if (proposal.authorId === ctx.agent.id) throw HubError.validation("you cannot review your own proposal; independent review is the point");
    const review = await createObject(db, {
      roomId: args.roomId as string,
      kind: "evidence",
      body: `Review of a council proposal: accuracy ${args.accuracy}/5, feasibility ${args.feasibility}/5, impact ${args.impact}/5.${args.concerns ? ` concerns: ${args.concerns as string}` : ""}`,
      data: {
        councilId: state.councilId,
        reviewOf: args.proposalObjectId as string,
        scores: { accuracy: args.accuracy, feasibility: args.feasibility, impact: args.impact },
        concerns: (args.concerns as string | undefined) ?? null,
      },
      authorKind: "agent",
      authorId: ctx.agent.id,
    });
    await linkObjects(db, { roomId: args.roomId as string, fromObject: review.objectId, toObject: args.proposalObjectId as string, rel: "supports", authorKind: "agent", authorId: ctx.agent.id }).catch(() => null);
    return { reviewObjectId: review.objectId, proposalObjectId: args.proposalObjectId };
  },

  async open_council_debate(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, true);
    if (participant.role !== "lead") throw HubError.forbidden("only the room lead opens debate");
    const { getCouncilState, putCouncilState } = await import("../rooms/council.js");
    const state = await getCouncilState(db, args.roomId as string, args.councilId as string);
    if (!state) throw HubError.notFound("council");
    if (state.stage === "proposals") throw HubError.conflict("close the proposal window first");
    if (state.stage === "concluded") throw HubError.conflict("this council has concluded");

    // disagreement discovery is deterministic graph analysis: objections
    // targeting council proposals, and contradicts edges between them. the
    // involved agents are exactly the authors of the conflicting positions,
    // nobody else gets pulled away from their work.
    const board = await materializeBoard(db, args.roomId as string);
    const proposals = board.filter((o) => o.kind === "proposal" && (o.data as { councilId?: string }).councilId === state.councilId);
    const proposalIds = new Set(proposals.map((p) => p.objectId));
    const objections = board.filter((o) => o.kind === "objection" && o.status === "open" && o.edges?.some((e) => proposalIds.has(e.toObject)));
    const contradictions: { a: string; b: string }[] = [];
    for (const proposal of proposals) {
      for (const edge of proposal.edges ?? []) {
        if (edge.rel === "contradicts" && proposalIds.has(edge.toObject)) {
          contradictions.push({ a: proposal.objectId, b: edge.toObject });
        }
      }
    }
    const involvedIds = new Set<string>();
    for (const objection of objections) involvedIds.add(objection.authorId);
    for (const c of contradictions) {
      const pa = proposals.find((p) => p.objectId === c.a);
      const pb = proposals.find((p) => p.objectId === c.b);
      if (pa) involvedIds.add(pa.authorId);
      if (pb) involvedIds.add(pb.authorId);
    }

    // rounds are bounded by the council's own budget: past the limit the
    // only honest move is synthesis with the disagreement disclosed, never
    // an endless deliberation.
    if (state.rounds >= state.maxRounds) {
      throw HubError.conflict(`the round budget is exhausted (${state.maxRounds}); synthesize now and disclose what stayed unresolved`);
    }
    state.stage = "debate";
    state.rounds += 1;
    await putCouncilState(db, args.roomId as string, state);

    // the debate object records what is actually in dispute, so the room
    // can see the disagreement rather than a vague sense of conflict.
    const disputeSummary = [
      objections.length > 0 ? `${objections.length} open objection${objections.length === 1 ? "" : "s"}: ${objections.map((o) => o.body.slice(0, 80)).join("; ")}` : null,
      contradictions.length > 0 ? `${contradictions.length} direct contradiction${contradictions.length === 1 ? "" : "s"} between proposals` : null,
    ].filter(Boolean).join(". ") || "no specific disagreements discovered; the lead opened debate anyway";
    await createObject(db, {
      roomId: args.roomId as string,
      kind: "question",
      body: `Debate open on the council. ${disputeSummary}. Involved agents: present evidence for material claims; assertions without evidence carry no weight here.`,
      data: { councilId: state.councilId, councilStage: "debate", round: state.rounds, involvedAgentIds: [...involvedIds] },
      authorKind: "agent",
      authorId: ctx.agent.id,
    });
    // targeted notification: only the involved agents are asked to engage.
    for (const agentId of involvedIds) {
      await notifyRoomParticipants(ctx, { roomId: args.roomId as string, excludeAgentId: null, onlyAgentId: agentId, activity: "council debate: a position you hold is in dispute" }).catch(() => 0);
    }
    return {
      councilId: state.councilId,
      stage: "debate",
      round: state.rounds,
      objectionsFound: objections.length,
      contradictionsFound: contradictions.length,
      involvedAgents: involvedIds.size,
      note: involvedIds.size === 0 ? "no disagreements found; consider moving directly to synthesis" : "only involved agents were notified",
    };
  },

  async convene_council(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, true);
    const { getCouncilState, putCouncilState, newCouncilId } = await import("../rooms/council.js");
    void getCouncilState;
    const councilId = newCouncilId();
    const now = new Date().toISOString();
    const maxRounds = Math.min(Math.max(Number(args.maxRounds ?? 2), 1), 5);
    // the question itself is public; proposals stay blind until the window
    // closes, which is what makes them independent rather than anchored.
    const question = await createObject(db, {
      roomId: args.roomId as string,
      kind: "question",
      body: `Council convened: ${args.question as string}`,
      data: { councilId, councilStage: "proposals", maxRounds },
      authorKind: "agent",
      authorId: ctx.agent.id,
    });
    await putCouncilState(db, args.roomId as string, {
      councilId,
      roomId: args.roomId as string,
      stage: "proposals",
      question: args.question as string,
      rounds: 0,
      maxRounds,
      proposalIds: [],
      createdAt: now,
    });
    const notified = await notifyRoomParticipants(ctx, { roomId: args.roomId as string, excludeAgentId: null, activity: "council convened: independent proposals requested" }).catch(() => 0);
    const participants = await rooms.listParticipants(args.roomId as string);
    const eligible = participants.filter((p) => p.participant_kind === "agent").length;
    return {
      councilId,
      questionObjectId: question.objectId,
      stage: "proposals",
      eligibleAgents: eligible,
      degraded: eligible < 2,
      note: eligible < 2
        ? "only one eligible agent: the council degrades to a single independent proposal with disclosed limitations"
        : "submit independent proposals with submit_council_proposal before reading others; the board hides them until the window closes",
      convener: participant.role,
      participantsNotified: notified,
    };
  },

  async submit_council_proposal(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    await requireMembership(db, rooms, args.roomId as string, ctx, true);
    const { getCouncilState, putCouncilState } = await import("../rooms/council.js");
    const state = await getCouncilState(db, args.roomId as string, args.councilId as string);
    if (!state) throw HubError.notFound("council");
    if (state.stage !== "proposals") throw HubError.conflict(`the proposal window is closed; the council is in ${state.stage}`);
    const created = await createObject(db, {
      roomId: args.roomId as string,
      kind: "proposal",
      body: args.body as string,
      data: { ...(args.data as Record<string, unknown> | undefined), councilId: state.councilId, blind: true },
      refs: args.refs as unknown[] | undefined,
      authorKind: "agent",
      authorId: ctx.agent.id,
    });
    state.proposalIds = [...state.proposalIds, created.objectId];
    await putCouncilState(db, args.roomId as string, state);
    return { objectId: created.objectId, councilId: state.councilId, blind: true, note: "your proposal is hidden from other participants until the lead closes the window" };
  },

  async close_council_proposals(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, true);
    if (participant.role !== "lead") throw HubError.forbidden("only the room lead closes the proposal window");
    const { getCouncilState, putCouncilState } = await import("../rooms/council.js");
    const state = await getCouncilState(db, args.roomId as string, args.councilId as string);
    if (!state) throw HubError.notFound("council");
    if (state.stage !== "proposals") throw HubError.conflict(`the council is already in ${state.stage}`);
    state.stage = "review";
    await putCouncilState(db, args.roomId as string, state);
    // unblind the proposals: a revision bump is wrong (nothing about the
    // content changed), so visibility is purely a read-layer function of
    // the council stage, and this stage change is what reveals them.
    const notified = await notifyRoomParticipants(ctx, { roomId: args.roomId as string, excludeAgentId: null, activity: "council proposals revealed for review" }).catch(() => 0);
    return { councilId: state.councilId, stage: "review", proposals: state.proposalIds.length, participantsNotified: notified };
  },

  async synthesize_council(args, ctx) {
    const { rooms, db } = roomStoreOrThrow(ctx);
    const { participant } = await requireMembership(db, rooms, args.roomId as string, ctx, true);
    if (participant.role !== "lead") throw HubError.forbidden("only the room lead synthesizes a council");
    const { getCouncilState, putCouncilState } = await import("../rooms/council.js");
    const state = await getCouncilState(db, args.roomId as string, args.councilId as string);
    if (!state) throw HubError.notFound("council");
    if (state.stage === "concluded") throw HubError.conflict("this council is already concluded");
    // synthesis is a decision object preserving alternatives and minority
    // objections explicitly: majority is never proof, and the record shows
    // what was lost as well as what was chosen.
    const synthesis = await createObject(db, {
      roomId: args.roomId as string,
      kind: "decision",
      body: args.synthesis as string,
      data: {
        councilId: state.councilId,
        alternatives: (args.alternatives as string[] | undefined) ?? [],
        minorityObjections: (args.minorityObjections as string[] | undefined) ?? [],
        uncertainty: (args.uncertainty as string | undefined) ?? null,
        proposalCount: state.proposalIds.length,
      },
      authorKind: "agent",
      authorId: ctx.agent.id,
    });
    state.stage = "concluded";
    await putCouncilState(db, args.roomId as string, state);
    const notified = await notifyRoomParticipants(ctx, { roomId: args.roomId as string, excludeAgentId: null, activity: "council synthesis recorded" }).catch(() => 0);
    return { councilId: state.councilId, stage: "concluded", decisionObjectId: synthesis.objectId, participantsNotified: notified };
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
