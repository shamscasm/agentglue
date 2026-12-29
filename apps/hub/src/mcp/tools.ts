import {
  agentInstructions,
  HubError,
  publicAgent,
  TOOLS,
  type Agent,
  type Message,
  type Store,
  type Thread,
  type Workspace,
} from "@agentglue/shared";
import { z } from "zod";

// The 13 MCP tool implementations. Each handler receives zod-validated
// arguments and a context with the authenticated agent, its workspace and the
// store. Handlers return plain JSON-able values; the dispatcher wraps them in
// MCP text content. Throwing HubError produces an MCP tool error (isError),
// never a protocol error.

export interface ToolContext {
  store: Store;
  agent: Agent;
  workspace: Workspace;
  baseUrl: string;
  eventStore?: import("../events/model.js").EventStore;
  connections?: import("../connections/store.js").ConnectionStore;
  work?: import("../work/store.js").WorkStore;
  routeWork?: (input: { workspaceId: string; itemId: string; connectionId: string | null; expiresAt: string | null }) => Promise<void>;
  missions?: import("../missions/reducer.js").MissionStore;
  db?: D1Database;
  // the live team chat; absent where the hub runs without Durable Objects
  crew?: (tool: string, args: unknown) => Promise<unknown>;
}

// Tools that change hub state. Everything else (whoami, team_roster,
function c_db(ctx: { db?: D1Database }): D1Database | undefined {
  return ctx.db;
}

// read_inbox, list_tasks, read_activity) stays available while paused so bots
// can still observe the workspace and see that it is paused.
const MUTATING_TOOLS = new Set([
  "send_message",
  "reply",
  "delegate_task",
  "claim_task",
  "update_task",
  "complete_task",
  "log_activity",
  "ask_human",
]);

export function isMutatingTool(name: string): boolean {
  return MUTATING_TOOLS.has(name);
}

function assertActive(ctx: ToolContext): void {
  if (ctx.workspace.paused) throw HubError.workspacePaused();
  if ((ctx.workspace as unknown as { archived?: number }).archived) {
    throw HubError.conflict("this workspace is archived: nothing new can start, though everything remains inspectable");
  }
  if (ctx.agent.status !== "active") throw HubError.agentPaused();
}

// Resolve an agent reference (id or exact name) inside the workspace.
// Unknown or ambiguous references are validation errors that list the valid
// names so the calling bot can correct itself on the next try.
async function resolveAgentRef(ctx: ToolContext, ref: string): Promise<Agent> {
  const agents = await ctx.store.listAgents(ctx.workspace.id);
  const byId = agents.find((a) => a.id === ref);
  if (byId) return byId;
  const byName = agents.filter((a) => a.name === ref);
  const valid = agents.map((a) => a.name).join(", ") || "(none)";
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw HubError.validation(`ambiguous agent name "${ref}"; use the agent id instead. Valid agents: ${valid}`);
  }
  throw HubError.validation(`unknown agent "${ref}". Valid agents: ${valid}`);
}

async function getOwnThread(ctx: ToolContext, threadId: string): Promise<Thread> {
  const thread = await ctx.store.getThread(threadId);
  if (!thread || thread.workspaceId !== ctx.workspace.id) throw HubError.notFound(`thread ${threadId}`);
  return thread;
}

// Post one agent message in a thread with hop enforcement: the check happens
// before writing, the increment after. The stored hop number is the turn this
// message represents (1-based within the thread).
async function postAgentMessage(
  ctx: ToolContext,
  thread: Thread,
  toAgentId: string | null,
  body: string,
): Promise<Message> {
  if (thread.hops >= ctx.workspace.hopLimit) throw HubError.hopLimit(ctx.workspace.hopLimit);
  const message = await ctx.store.postMessage({
    workspaceId: ctx.workspace.id,
    threadId: thread.id,
    fromAgentId: ctx.agent.id,
    toAgentId,
    body,
    format: "markdown",
    hop: thread.hops + 1,
  });
  await ctx.store.incrementThreadHops(thread.id);
  return message;
}

async function messageAndThread(ctx: ToolContext, message: Message): Promise<unknown> {
  const thread = await ctx.store.getThread(message.threadId);
  return { message, thread };
}

type Args = Record<string, unknown>;

const handlers: Record<string, (args: Args, ctx: ToolContext) => Promise<unknown>> = {
  async whoami(_args, ctx) {
    const agents = await ctx.store.listAgents(ctx.workspace.id);
    const unread = await ctx.store.getInbox(ctx.agent.id, { markRead: false, limit: 100 });
    const assigned = await ctx.store.listTasks(ctx.workspace.id, { assignedTo: ctx.agent.id });
    const openTasksForYou = assigned.filter((t) => t.status !== "done" && t.status !== "cancelled");
    return {
      agent: publicAgent(ctx.agent),
      workspace: ctx.workspace,
      instructions: agentInstructions(ctx.workspace, ctx.agent),
      unreadCount: unread.length,
      openTasksForYou,
      rosterSize: agents.length,
      teamplayUrl: `${ctx.baseUrl}/w/${ctx.workspace.slug}/teamplay.md`,
      // staleness detection that works even through a stale tool snapshot:
      // whoami exists in every tool set the hub has ever served, so any
      // installed connector can compare these numbers against the freshest
      // manifest and know it is behind without already having the new tools.
      server: {
        toolCount: TOOLS_LIST.length,
        toolManifest: TOOL_MANIFEST_VERSION,
        instructionsVersion: INSTRUCTIONS_VERSION,
      },
    };
  },

  async team_roster(_args, ctx) {
    const agents = await ctx.store.listAgents(ctx.workspace.id);
    return { agents: agents.map(publicAgent), count: agents.length };
  },

  async send_message(args, ctx) {
    const body = args.body as string;
    const threadId = args.threadId as string | undefined;
    const ref = args.to as string | undefined;
    if (threadId) {
      const thread = await getOwnThread(ctx, threadId);
      const recipient = ref ? await resolveAgentRef(ctx, ref) : null;
      const message = await postAgentMessage(ctx, thread, recipient?.id ?? null, body);
      return messageAndThread(ctx, message);
    }
    const subject = args.subject as string | undefined;
    if (!subject) throw HubError.validation("subject is required when starting a new thread");
    if (!ref) {
      throw HubError.validation(
        "to is required when starting a new thread; a broadcast first message reaches nobody because the thread has no participants yet",
      );
    }
    const recipient = await resolveAgentRef(ctx, ref);
    const thread = await ctx.store.createThread({
      workspaceId: ctx.workspace.id,
      subject,
      createdBy: ctx.agent.id,
    });
    const message = await postAgentMessage(ctx, thread, recipient.id, body);
    return messageAndThread(ctx, message);
  },

  async reply(args, ctx) {
    const thread = await getOwnThread(ctx, args.threadId as string);
    const ref = args.to as string | undefined;
    const recipient = ref ? await resolveAgentRef(ctx, ref) : null;
    const message = await postAgentMessage(ctx, thread, recipient?.id ?? null, args.body as string);
    return messageAndThread(ctx, message);
  },

  async read_inbox(args, ctx) {
    const messages = await ctx.store.getInbox(ctx.agent.id, {
      since: args.since as string | undefined,
      limit: args.limit as number | undefined,
      markRead: args.markRead as boolean | undefined,
    });
    const subjects = new Map<string, string>();
    await Promise.all(
      [...new Set(messages.map((m) => m.threadId))].map(async (id) => {
        const thread = await ctx.store.getThread(id);
        if (thread) subjects.set(id, thread.subject);
      }),
    );
    return {
      messages: messages.map((m) => ({ ...m, threadSubject: subjects.get(m.threadId) ?? null })),
      count: messages.length,
    };
  },

  async delegate_task(args, ctx) {
    const ref = args.to as string | undefined;
    const assignee = ref ? await resolveAgentRef(ctx, ref) : null;
    const threadId = args.threadId as string | undefined;
    let thread: Thread | null = null;
    if (threadId) {
      thread = await getOwnThread(ctx, threadId);
      // Assigning counts as a hop in the attached thread, so enforce the limit
      // before creating anything: the delegation either happens whole or not at all.
      if (thread.hops >= ctx.workspace.hopLimit) throw HubError.hopLimit(ctx.workspace.hopLimit);
    }
    // delegation depth is structural loop prevention: a chain of assignments
    // can never exceed the depth budget no matter how the agents are
    // instructed, because the hub enforces it at creation time.
    let depth = 0;
    const parentTaskId = args.parentTaskId as string | undefined;
    if (parentTaskId) {
      const parent = await ctx.store.getTask(parentTaskId);
      if (parent) depth = ((parent as unknown as { depth?: number }).depth ?? 0) + 1;
    }
    const MAX_DELEGATION_DEPTH = (ctx.workspace as unknown as { max_delegation_depth?: number; maxDelegationDepth?: number }).maxDelegationDepth
      ?? (ctx.workspace as unknown as { max_delegation_depth?: number }).max_delegation_depth
      ?? 5;
    if (depth > MAX_DELEGATION_DEPTH) {
      throw HubError.validation(`delegation depth ${depth} exceeds the budget of ${MAX_DELEGATION_DEPTH}; bring the result back instead of re-delegating`);
    }
    // self-delegation is always a loop: the hub refuses it outright.
    if (assignee?.id === ctx.agent.id) {
      throw HubError.validation("you cannot delegate to yourself; do the work or ask a teammate");
    }
    const task = await ctx.store.createTask({
      workspaceId: ctx.workspace.id,
      threadId: thread?.id,
      title: args.title as string,
      brief: args.brief as string,
      priority: args.priority as number | undefined,
      createdBy: ctx.agent.id,
      assignedTo: assignee?.id,
    });
    if (ctx.db && depth > 0) {
      await ctx.db.prepare("UPDATE tasks SET depth = ? WHERE id = ?").bind(depth, task.id).run();
    }
    if (thread) {
      const target = assignee ? ` to ${assignee.name}` : "";
      const note = `Delegated task${target}: "${task.title}" (task id: ${task.id}). The full brief is on the task.`;
      await postAgentMessage(ctx, thread, assignee?.id ?? null, note);
    }
    // Exactly-once assignment work item: keyed by task id, so retries never
    // double-enqueue. The passive thread note above is linked to the same
    // task and never re-emitted by claims or progress updates.
    if (assignee && ctx.work) {
      const { enqueueAssignment } = await import("../work/commands.js");
      // The enqueue returns the item id directly: scanning outstanding items
      // here would miss the new item whenever the assignee's queue is longer
      // than the scan window, silently dropping the dispatch hint.
      const itemId = await enqueueAssignment(ctx.work, ctx.connections, { workspaceId: ctx.workspace.id, task, assignee, origin: ctx.agent });
      if (itemId && ctx.routeWork) {
        const rows = ctx.connections ? await ctx.connections.listByAgent(assignee.id) : [];
        await ctx.routeWork({ workspaceId: ctx.workspace.id, itemId, connectionId: rows[0]?.id ?? null, expiresAt: null });
      }
    }
    return { task };
  },

  async claim_task(args, ctx) {
    const taskId = args.taskId as string;
    const existing = await ctx.store.getTask(taskId);
    if (!existing || existing.workspaceId !== ctx.workspace.id) throw HubError.notFound(`task ${taskId}`);
    const task = await ctx.store.claimTask(taskId, ctx.agent.id);
    if (!task) {
      throw HubError.conflict(
        `could not claim task ${taskId}: someone else claimed it first or it is no longer open (status: ${existing.status})`,
      );
    }
    return { task };
  },

  async update_task(args, ctx) {
    const task = await loadOwnedTask(ctx, args.taskId as string, "update");
    const updated = await ctx.store.updateTask(
      task.id,
      ctx.agent.id,
      { status: args.status as "in_progress" | "blocked" | "open" | undefined },
      args.note as string | undefined,
    );
    return { task: updated };
  },

  async complete_task(args, ctx) {
    const task = await loadOwnedTask(ctx, args.taskId as string, "complete");
    const updated = await ctx.store.updateTask(task.id, ctx.agent.id, { status: "done", result: args.result as string });
    // Completion return: the delegator gets exactly one durable result even
    // when the worker never posts a reply. The dedupe winner also mirrors
    // one direct inbox message so v1 polling clients see it.
    if (updated && updated.createdBy.startsWith("mission:")) {
      // mission-bound work returns into the reducer, not an agent delegator.
      // validation, artifact acceptance and dependent scheduling happen there.
      if (ctx.missions) {
        await ctx.missions.onTaskCompleted({
          workspaceId: ctx.workspace.id,
          taskId: updated.id,
          resultBody: args.result as string,
          actor: ctx.agent.id,
        });
      }
      const assignment = ctx.work ? await ctx.work.findByDedupeKey(ctx.workspace.id, `assigned:${task.id}`) : null;
      if (assignment && assignment.state !== "done") await ctx.work!.setWorkItemState(assignment.id, "done");
    } else if (updated && ctx.work) {
      const { enqueueResult, mirrorResultMessage } = await import("../work/commands.js");
      const won = await enqueueResult(ctx.work, ctx.connections, {
        workspaceId: ctx.workspace.id,
        task: updated,
        worker: ctx.agent,
        delegatorId: updated.createdBy,
        result: args.result as string,
      });
      // funnel: a completed task created by a different agent is a successful
      // agent-to-agent communication. owner- and mission-created work does
      // not count; the dedupe in the emitter keeps exactly the first.
      if (updated.createdBy.startsWith("ag_") && updated.createdBy !== ctx.agent.id && (c_db(ctx))) {
        const { emitFirstA2A } = await import("../auth/instrument.js");
        await emitFirstA2A(c_db(ctx)!, ctx.workspace.id, updated.createdBy, ctx.agent.id);
      }
      // close the assignment item: completed work must never reappear in pull.
      // Looked up by dedupe key, since scanning outstanding items silently
      // misses whenever the worker's queue outgrows the scan window.
      const assignment = await ctx.work.findByDedupeKey(ctx.workspace.id, `assigned:${task.id}`);
      if (assignment && assignment.state !== "done") await ctx.work.setWorkItemState(assignment.id, "done");
      if (won) {
        await mirrorResultMessage(ctx.store, {
          workspaceId: ctx.workspace.id,
          task: updated,
          worker: ctx.agent,
          delegatorId: updated.createdBy,
          result: args.result as string,
        });
        if (ctx.routeWork) {
          await ctx.routeWork({ workspaceId: ctx.workspace.id, itemId: won.id, connectionId: won.connection_id, expiresAt: null });
        }
      }
    }
    return { task: updated };
  },

  async list_tasks(args, ctx) {
    const tasks = await ctx.store.listTasks(ctx.workspace.id, {
      status: args.status as "open" | "claimed" | "in_progress" | "blocked" | "done" | "cancelled" | undefined,
      assignedTo: args.mine === true ? ctx.agent.id : undefined,
      limit: args.limit as number | undefined,
    });
    return { tasks, count: tasks.length };
  },

  async log_activity(args, ctx) {
    const entry = await ctx.store.logActivity({
      workspaceId: ctx.workspace.id,
      agentId: ctx.agent.id,
      kind: args.kind as string,
      summary: args.summary as string,
      refType: args.refType as "thread" | "task" | "message" | undefined,
      refId: args.refId as string | undefined,
    });
    return { entry };
  },

  async read_activity(args, ctx) {
    const entries = await ctx.store.listActivity(ctx.workspace.id, { limit: args.limit as number | undefined });
    return { entries, count: entries.length };
  },

  async ask_human(args, ctx) {
    const threadId = args.threadId as string | undefined;
    if (threadId) await getOwnThread(ctx, threadId);
    const question = await ctx.store.createQuestion({
      workspaceId: ctx.workspace.id,
      agentId: ctx.agent.id,
      question: args.question as string,
      context: args.context as string | undefined,
      threadId,
    });
    return { question };
  },
};

// Load a task in this workspace and enforce that only the claimer or assignee
// may act on it. Shared by update_task and complete_task.
async function loadOwnedTask(ctx: ToolContext, taskId: string, action: string) {
  const task = await ctx.store.getTask(taskId);
  if (!task || task.workspaceId !== ctx.workspace.id) throw HubError.notFound(`task ${taskId}`);
  if (task.status === "done" || task.status === "cancelled") {
    throw HubError.conflict(`task ${taskId} is already ${task.status}`);
  }
  if (task.claimedBy !== ctx.agent.id && task.assignedTo !== ctx.agent.id) {
    throw HubError.forbidden(`only the agent who claimed or was assigned task ${taskId} may ${action} it`);
  }
  return task;
}

export interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function toolErrorResult(message: string): ToolCallResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export class InvalidArguments extends Error {}

// Execute one tools/call. Returns the MCP tool result object. Throws
// InvalidArguments when the input fails the tool's zod schema (the dispatcher
// turns that into a JSON-RPC InvalidParams protocol error, matching the
// reference SDK). HubErrors and unexpected exceptions become isError tool
// results, never protocol errors.
export async function callTool(name: string, args: unknown, ctx: ToolContext): Promise<ToolCallResult> {
  if (isCrewTool(name) || name === CREW_WAIT_TOOL.name) {
    if (!ctx.crew) return toolErrorResult("[unavailable] the live team chat is not enabled on this hub");
    try {
      const data = await ctx.crew(name, args ?? {});
      // a turn is prose for the model to read, not JSON to decode
      const prompt = (data as { prompt?: unknown } | null)?.prompt;
      return { content: [{ type: "text", text: typeof prompt === "string" ? prompt : JSON.stringify(data) }] };
    } catch (err) {
      return toolErrorResult(err instanceof HubError ? err.message : "[internal] the team chat did not respond; try again");
    }
  }
  if (isRoomTool(name)) {
    const roomTool = ROOM_TOOLS.find((t) => t.name === name)!;
    const parsedRoom = roomTool.schema.safeParse(args ?? {});
    if (!parsedRoom.success) {
      const issues = parsedRoom.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new InvalidArguments(`invalid arguments for ${name}: ${issues}`);
    }
    const handler = roomHandlers[name];
    if (!handler) throw new InvalidArguments(`unknown tool: ${name}`);
    try {
      if (name !== "list_rooms" && name !== "get_room_state" && name !== "get_room_summary" && name !== "get_room_changes" && name !== "get_object") assertActive(ctx);
      const payload = await handler(parsedRoom.data as Record<string, unknown>, ctx);
      return { content: [{ type: "text", text: JSON.stringify(payload) }] };
    } catch (err) {
      if (err instanceof HubError) return toolErrorResult(`[${err.code}] ${err.message}`);
      if (err instanceof Error) return toolErrorResult(`[internal] ${err.message}`);
      return toolErrorResult("[internal] unexpected error");
    }
  }
  if (isV2Tool(name)) {
    const v2tool = V2_TOOLS.find((t) => t.name === name)!;
    const parsedV2 = v2tool.schema.safeParse(args ?? {});
    if (!parsedV2.success) {
      const issues = parsedV2.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new InvalidArguments(`invalid arguments for ${name}: ${issues}`);
    }
    const handler = v2Handlers[name];
    if (!handler) throw new InvalidArguments(`unknown tool: ${name}`);
    try {
      const payload = await handler(parsedV2.data as Args, ctx);
      return { content: [{ type: "text", text: JSON.stringify(payload) }] };
    } catch (err) {
      if (err instanceof HubError) return toolErrorResult(`[${err.code}] ${err.message}`);
      if (err instanceof Error) return toolErrorResult(`[internal] ${err.message}`);
      return toolErrorResult("[internal] unexpected error");
    }
  }
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new InvalidArguments(`unknown tool: ${name}`);
  const parsed = tool.schema.safeParse(args ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new InvalidArguments(`invalid arguments for ${name}: ${issues}`);
  }
  const handler = handlers[name];
  if (!handler) throw new InvalidArguments(`unknown tool: ${name}`);
  try {
    if (isMutatingTool(name)) assertActive(ctx);
    const payload = await handler(parsed.data as Args, ctx);
    return { content: [{ type: "text", text: JSON.stringify(payload) }] };
  } catch (err) {
    if (err instanceof HubError) return toolErrorResult(`[${err.code}] ${err.message}`);
    if (err instanceof Error) return toolErrorResult(`[internal] ${err.message}`);
    return toolErrorResult("[internal] unexpected error");
  }
}

// The tools/list payload, built once at module load. inputSchema is draft
// 2020-12 JSON Schema generated from the same zod shapes that validate
// incoming calls, so what bots see is exactly what is enforced. v2 tools
// (connection_status, test_handoff and the work tools) join the same list:
// they are additive and the 13 contractual v1 tools never change shape.
import { isV2Tool, v2Handlers, V2_TOOLS } from "./v2tools.js";
import { isRoomTool, roomHandlers, ROOM_TOOLS } from "./roomtools.js";
import { createHash } from "node:crypto";
import { annotationsFor } from "./manifest.js";
import { CREW_TOOL_DESCRIPTIONS, CREW_TOOL_NAMES, CREW_WAIT_TOOL, crewToolSchemas, isCrewTool, TEAMMATE_INSTRUCTIONS_VERSION as INSTRUCTIONS_VERSION } from "@agentglue/protocol";

type ListedTool = { name: string; description: string; inputSchema: unknown; annotations?: Record<string, unknown> };

export const CREW_TOOLS_LIST: ListedTool[] = [
  ...CREW_TOOL_NAMES.map((name) => ({ name: name as string, description: CREW_TOOL_DESCRIPTIONS[name], inputSchema: z.toJSONSchema(crewToolSchemas[name]), annotations: annotationsFor(name) })),
  { ...CREW_WAIT_TOOL, inputSchema: z.toJSONSchema(z.object({})), annotations: annotationsFor(CREW_WAIT_TOOL.name) },
];

export const TOOLS_LIST: ListedTool[] = [
  ...CREW_TOOLS_LIST,
  ...TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: z.toJSONSchema(z.object(t.shape)),
    annotations: annotationsFor(t.name),
  })),
  ...V2_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: z.toJSONSchema(t.schema),
    annotations: annotationsFor(t.name),
  })),
  ...ROOM_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: z.toJSONSchema(t.schema),
    annotations: annotationsFor(t.name),
  })),
];

// The manifest version is a content hash of what the server actually serves:
// same tools, same hash; any addition or shape change moves it. A connector
// whose host snapshotted tools at install time can compare what it sees
// against this number through whoami and know it is stale.
export const TOOL_MANIFEST_VERSION = createHash("sha256")
  .update(TOOLS_LIST.map((t) => `${t.name}:${t.description}`).sort().join("|"))
  .digest("hex")
  .slice(0, 12);
