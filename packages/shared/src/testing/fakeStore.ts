import { hashToken, newAgentToken, newId, newOwnerKey, nowIso } from "../ids.js";
import type { Store, StoreHooks } from "../store.js";
import { publicAgent } from "../types.js";
import type {
  ActivityEntry,
  Agent,
  FeedEvent,
  HumanQuestion,
  Message,
  OutboxRow,
  OutboxStatus,
  Task,
  TaskEvent,
  TaskStatus,
  Thread,
  Workspace,
} from "../types.js";

interface WorkspaceRow extends Workspace {
  ownerKeyHash: string;
}

interface AgentRow extends Omit<Agent, "skills" | "wake"> {
  tokenHash: string;
  skillsJson: string;
  wakeJson: string;
}

function isAgentRow(a: Agent | AgentRow): a is AgentRow {
  return "tokenHash" in a;
}

function materialize(row: AgentRow): Agent {
  const { tokenHash: _th, skillsJson, wakeJson, ...rest } = row;
  return { ...rest, skills: JSON.parse(skillsJson), wake: JSON.parse(wakeJson) };
}

// In-memory Store implementing the exact contract semantics in store.ts.
// Used by MCP tests, wake tests, the dashboard mock server and the example harness.
export function createFakeStore(hooks?: StoreHooks): Store & import("../store.js").StoreLeases {
  const workspaces = new Map<string, WorkspaceRow>();
  const agents = new Map<string, AgentRow>();
  const threads = new Map<string, Thread>();
  const messages = new Map<string, Message>();
  const tasks = new Map<string, Task>();
  const taskEvents = new Map<string, TaskEvent>();
  const activity = new Map<string, ActivityEntry>();
  const outbox = new Map<string, OutboxRow>();
  const leaseState = new Map<string, { id: string; until: string; generation: number }>();
  const generationState = new Map<string, number>();
  const questions = new Map<string, HumanQuestion>();
  let clock = 0;
  const msgSeq = new Map<string, number>();
  const insertSeq = new Map<string, number>();
  const rateWindows = new Map<string, number>();

  function threadMessages(threadId: string): Message[] {
    return [...messages.values()]
      .filter((m) => m.threadId === threadId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  function participants(threadId: string): string[] {
    const set = new Set<string>();
    const t = threads.get(threadId);
    if (t) set.add(t.createdBy);
    for (const m of threadMessages(threadId)) {
      if (m.fromAgentId) set.add(m.fromAgentId);
      if (m.toAgentId) set.add(m.toAgentId);
    }
    set.delete("owner");
    return [...set];
  }

  function afterCursor<T extends { id: string }>(items: T[], cursor?: string): T[] {
    if (!cursor) return items;
    const idx = items.findIndex((i) => i.id === cursor);
    return idx === -1 ? items : items.slice(idx + 1);
  }

  function clampLimit(n: number | undefined, def: number): number {
    if (n === undefined) return def;
    return Math.max(1, Math.min(n, 500));
  }

  async function emit(event: FeedEvent): Promise<void> {
    await hooks?.onEvent?.(event);
  }

  const store: Store & import("../store.js").StoreLeases = {
    async createWorkspace(input) {
      const workspace: WorkspaceRow = {
        id: newId("ws"),
        slug: input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) + "-" + Math.random().toString(36).slice(2, 8),
        name: input.name,
        mode: input.mode ?? "lead",
        hopLimit: 20,
        paused: false,
        createdAt: nowIso(),
        ownerKeyHash: "",
      };
      const ownerKey = newOwnerKey();
      workspace.ownerKeyHash = await hashToken(ownerKey);
      workspaces.set(workspace.id, workspace);
      const { ownerKeyHash: _h, ...pub } = workspace;
      await emit({ type: "workspace", workspaceId: workspace.id, data: pub });
      return { workspace: pub, ownerKey };
    },

    async getWorkspace(id) {
      const w = workspaces.get(id);
      if (!w) return null;
      const { ownerKeyHash: _h, ...pub } = w;
      return pub;
    },

    async updateWorkspace(id, patch) {
      const w = workspaces.get(id);
      if (!w) return null;
      Object.assign(w, patch);
      const { ownerKeyHash: _h, ...pub } = w;
      await emit({ type: "workspace", workspaceId: w.id, data: pub });
      return pub;
    },

    async verifyOwnerKey(workspaceId, key) {
      const w = workspaces.get(workspaceId);
      if (!w) return false;
      return w.ownerKeyHash === (await hashToken(key));
    },

    async deleteWorkspace(id) {
      if (!workspaces.has(id)) return false;
      workspaces.delete(id);
      const goneAgents = new Set<string>();
      for (const [agentId, row] of agents) {
        if (row.workspaceId === id) {
          goneAgents.add(agentId);
          agents.delete(agentId);
        }
      }
      for (const [threadId, row] of [...threads]) if (row.workspaceId === id) threads.delete(threadId);
      for (const [messageId, row] of [...messages]) if (row.workspaceId === id) messages.delete(messageId);
      const goneTasks = new Set<string>();
      for (const [taskId, row] of [...tasks]) {
        if (row.workspaceId === id) {
          goneTasks.add(taskId);
          tasks.delete(taskId);
        }
      }
      for (const [eventId, row] of [...taskEvents]) if (goneTasks.has(row.taskId)) taskEvents.delete(eventId);
      for (const [activityId, row] of [...activity]) if (row.workspaceId === id) activity.delete(activityId);
      for (const [outboxId, row] of [...outbox]) if (row.workspaceId === id) outbox.delete(outboxId);
      for (const [questionId, row] of [...questions]) if (row.workspaceId === id) questions.delete(questionId);
      for (const key of [...rateWindows.keys()]) {
        if (goneAgents.has(key.slice(0, key.lastIndexOf(":")))) rateWindows.delete(key);
      }
      return true;
    },

    async createAgent(workspaceId, input) {
      const token = newAgentToken();
      const row: AgentRow = {
        id: newId("ag"),
        workspaceId,
        name: input.name,
        platform: input.platform,
        role: input.role ?? "member",
        description: input.description ?? "",
        skillsJson: JSON.stringify(input.skills ?? []),
        status: "active",
        wakeJson: JSON.stringify(input.wake ?? { kind: "poll" }),
        readCursor: null,
        lastSeenAt: null,
        createdAt: nowIso(),
        tokenHash: await hashToken(token),
      };
      agents.set(row.id, row);
      const agent = materialize(row);
      await emit({ type: "agent", workspaceId, data: publicAgent(agent) });
      return { agent, token };
    },

    async getAgent(id) {
      const row = agents.get(id);
      return row ? materialize(row) : null;
    },

    async getAgentByToken(token) {
      const hash = await hashToken(token);
      for (const row of agents.values()) {
        if (row.tokenHash === hash) return materialize(row);
      }
      return null;
    },

    async listAgents(workspaceId) {
      return [...agents.values()]
        .filter((a) => a.workspaceId === workspaceId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(materialize);
    },

    async updateAgent(id, patch) {
      const row = agents.get(id);
      if (!row) return null;
      if (patch.name !== undefined) row.name = patch.name;
      if (patch.description !== undefined) row.description = patch.description;
      if (patch.skills !== undefined) row.skillsJson = JSON.stringify(patch.skills);
      if (patch.role !== undefined) row.role = patch.role;
      if (patch.status !== undefined) row.status = patch.status;
      if (patch.wake !== undefined) row.wakeJson = JSON.stringify(patch.wake);
      const agent = materialize(row);
      await emit({ type: "agent", workspaceId: row.workspaceId, data: publicAgent(agent) });
      return agent;
    },

    async rotateAgentToken(id) {
      const row = agents.get(id);
      if (!row) return null;
      const token = newAgentToken();
      row.tokenHash = await hashToken(token);
      return { token };
    },

    async touchAgent(id, at) {
      const row = agents.get(id);
      if (row) row.lastSeenAt = at;
    },

    async createThread(input) {
      const now = nowIso();
      const thread: Thread = {
        id: newId("th"),
        workspaceId: input.workspaceId,
        subject: input.subject,
        createdBy: input.createdBy,
        taskId: input.taskId ?? null,
        hops: 0,
        createdAt: now,
        lastMessageAt: now,
      };
      threads.set(thread.id, thread);
      await emit({ type: "thread", workspaceId: thread.workspaceId, data: thread });
      return thread;
    },

    async getThread(id) {
      return threads.get(id) ?? null;
    },

    async listThreads(workspaceId, opts) {
      const all = [...threads.values()]
        .filter((t) => t.workspaceId === workspaceId)
        .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt) || b.id.localeCompare(a.id));
      return afterCursor(all, opts?.cursor).slice(0, clampLimit(opts?.limit, 50));
    },

    async postMessage(input) {
      const msg: Message = { id: newId("msg"), ...input, createdAt: nowIso() };
      messages.set(msg.id, msg);
      msgSeq.set(msg.id, ++clock);
      const t = threads.get(input.threadId);
      if (t) t.lastMessageAt = msg.createdAt;
      await emit({ type: "message", workspaceId: msg.workspaceId, data: msg });
      return msg;
    },

    async listMessages(threadId, opts) {
      let all = threadMessages(threadId);
      if (opts?.afterId) {
        const idx = all.findIndex((m) => m.id === opts.afterId);
        all = idx === -1 ? all : all.slice(idx + 1);
      }
      return all.slice(0, clampLimit(opts?.limit, 100));
    },

    async threadParticipants(threadId) {
      return participants(threadId);
    },

    async incrementThreadHops(threadId) {
      const t = threads.get(threadId);
      if (!t) return 0;
      t.hops += 1;
      return t.hops;
    },

    async resetThreadHops(threadId) {
      const t = threads.get(threadId);
      if (t) t.hops = 0;
    },

    async checkRateLimit(agentId, maxPerMinute) {
      const minute = Math.floor(Date.now() / 60000);
      const key = `${agentId}:${minute}`;
      const count = (rateWindows.get(key) ?? 0) + 1;
      rateWindows.set(key, count);
      return count <= maxPerMinute;
    },

    async getInbox(agentId, opts) {
      const me = agents.get(agentId);
      if (!me) return [];
      // readCursor stores the id of the newest consumed message; ordering is the
      // insertion sequence so same-millisecond messages are never skipped.
      const floorSeq = me.readCursor ? (msgSeq.get(me.readCursor) ?? 0) : 0;
      const since = opts?.since;
      const mine = [...messages.values()]
        .filter((m) => {
          if (m.workspaceId !== me.workspaceId) return false;
          if (m.fromAgentId === agentId) return false;
          if (since) {
            if (m.createdAt <= since) return false;
          } else if ((msgSeq.get(m.id) ?? 0) <= floorSeq) {
            return false;
          }
          if (m.toAgentId === agentId) return true;
          if (m.toAgentId === null) return participants(m.threadId).includes(agentId);
          return false;
        })
        .sort((a, b) => (msgSeq.get(a.id) ?? 0) - (msgSeq.get(b.id) ?? 0))
        .slice(0, clampLimit(opts?.limit, 50));
      const markRead = opts?.markRead ?? true;
      if (markRead && mine.length) {
        me.readCursor = mine[mine.length - 1]!.id;
      }
      return mine;
    },

    async createTask(input) {
      const now = nowIso();
      const task: Task = {
        id: newId("task"),
        workspaceId: input.workspaceId,
        threadId: input.threadId ?? null,
        title: input.title,
        brief: input.brief,
        status: "open",
        priority: input.priority ?? 3,
        createdBy: input.createdBy,
        assignedTo: input.assignedTo ?? null,
        claimedBy: null,
        result: null,
        hopCount: 0,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      tasks.set(task.id, task);
      const createdEv: TaskEvent = {
        id: newId("ev"),
        taskId: task.id,
        agentId: input.createdBy === "owner" ? null : input.createdBy,
        type: "created",
        note: null,
        createdAt: now,
      };
      insertSeq.set(createdEv.id, ++clock);
      taskEvents.set(createdEv.id, createdEv);
      await emit({ type: "task", workspaceId: task.workspaceId, data: task });
      return task;
    },

    async getTask(id) {
      return tasks.get(id) ?? null;
    },

    async listTasks(workspaceId, opts) {
      let all = [...tasks.values()].filter((t) => t.workspaceId === workspaceId);
      if (opts?.status) all = all.filter((t) => t.status === opts.status);
      if (opts?.assignedTo) all = all.filter((t) => t.assignedTo === opts.assignedTo || t.claimedBy === opts.assignedTo);
      all.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      return afterCursor(all, opts?.cursor).slice(0, clampLimit(opts?.limit, 100));
    },

    // Lease primitives mirroring the D1 store semantics for dispatcher tests.
    async getOutboxRow(id: string) {
      return outbox.get(id) ?? null;
    },
    async claimOutboxLease(id: string, leaseId: string, leaseUntil: string, now: string) {
      const row = outbox.get(id);
      if (!row || row.status !== "pending" || row.nextAttemptAt > now) return null;
      const lease = leaseState.get(id);
      if (lease?.until && lease.until > now) return null;
      row.attempts += 1;
      leaseState.set(id, { id: leaseId, until: leaseUntil, generation: generationState.get(id) ?? 1 });
      return row;
    },
    async settleOutboxSuccess(id: string, leaseId: string, now: string) {
      const row = outbox.get(id);
      const lease = leaseState.get(id);
      if (!row || !lease || lease.id !== leaseId) return "lost" as const;
      if ((generationState.get(id) ?? 1) === lease.generation) {
        row.status = "delivered";
        row.deliveredAt = now;
        leaseState.delete(id);
        return "delivered" as const;
      }
      row.nextAttemptAt = now;
      leaseState.delete(id);
      return "followup" as const;
    },
    async settleOutboxFailure(id: string, leaseId: string, patch: { status: "pending" | "failed" | "skipped"; lastError: string; nextAttemptAt?: string }) {
      const row = outbox.get(id);
      const lease = leaseState.get(id);
      if (!row || !lease || lease.id !== leaseId) return false;
      row.status = patch.status;
      row.lastError = patch.lastError;
      if (patch.nextAttemptAt) row.nextAttemptAt = patch.nextAttemptAt;
      leaseState.delete(id);
      return true;
    },

    async claimTask(taskId, agentId) {
      const task = tasks.get(taskId);
      if (!task || task.status !== "open" || task.claimedBy !== null) return null;
      if (task.assignedTo !== null && task.assignedTo !== agentId) return null;
      task.claimedBy = agentId;
      task.assignedTo = agentId;
      task.status = "claimed";
      task.updatedAt = nowIso();
      const ev: TaskEvent = { id: newId("ev"), taskId, agentId, type: "claimed", note: null, createdAt: nowIso() };
      insertSeq.set(ev.id, ++clock);
      taskEvents.set(ev.id, ev);
      await emit({ type: "task", workspaceId: task.workspaceId, data: task });
      return task;
    },

    async updateTask(taskId, agentId, patch, note) {
      const task = tasks.get(taskId);
      if (!task) return null;
      if (patch.status) task.status = patch.status;
      if (patch.result !== undefined) task.result = patch.result;
      if (patch.status === "done") task.completedAt = nowIso();
      task.updatedAt = nowIso();
      if (note !== undefined || patch.status) {
        const type: TaskEvent["type"] =
          patch.status === "done" ? "completed" : patch.status === "cancelled" ? "cancelled" : patch.status ? "status" : "note";
        const ev: TaskEvent = { id: newId("ev"), taskId, agentId, type, note: note ?? null, createdAt: nowIso() };
        insertSeq.set(ev.id, ++clock);
        taskEvents.set(ev.id, ev);
      }
      await emit({ type: "task", workspaceId: task.workspaceId, data: task });
      return task;
    },

    async listTaskEvents(taskId) {
      return [...taskEvents.values()]
        .filter((e) => e.taskId === taskId)
        .sort((a, b) => (insertSeq.get(a.id) ?? 0) - (insertSeq.get(b.id) ?? 0));
    },

    async logActivity(input) {
      const entry: ActivityEntry = {
        id: newId("act"),
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        kind: input.kind,
        summary: input.summary,
        refType: input.refType ?? null,
        refId: input.refId ?? null,
        createdAt: nowIso(),
      };
      insertSeq.set(entry.id, ++clock);
      activity.set(entry.id, entry);
      await emit({ type: "activity", workspaceId: entry.workspaceId, data: entry });
      return entry;
    },

    async listActivity(workspaceId, opts) {
      const all = [...activity.values()]
        .filter((a) => a.workspaceId === workspaceId)
        .sort((a, b) => (insertSeq.get(b.id) ?? 0) - (insertSeq.get(a.id) ?? 0));
      return afterCursor(all, opts?.cursor).slice(0, clampLimit(opts?.limit, 50));
    },

    async enqueueWake(input) {
      for (const existing of outbox.values()) {
        if (existing.agentId === input.agentId && existing.status === "pending") {
          generationState.set(existing.id, (generationState.get(existing.id) ?? 1) + 1);
          return existing;
        }
      }
      const row: OutboxRow = {
        id: newId("ob"),
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        event: "inbox_nudge",
        payload: JSON.stringify(input.payload),
        status: "pending",
        attempts: 0,
        nextAttemptAt: nowIso(),
        lastError: null,
        createdAt: nowIso(),
        deliveredAt: null,
      };
      outbox.set(row.id, row);
      generationState.set(row.id, 1);
      return row;
    },

    async dueOutbox(now, limit) {
      return [...outbox.values()]
        .filter((o) => o.status === "pending" && o.nextAttemptAt <= now)
        .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt))
        .slice(0, limit);
    },

    async markOutbox(id, patch) {
      const row = outbox.get(id);
      if (!row) return;
      row.status = patch.status;
      if (patch.lastError !== undefined) row.lastError = patch.lastError;
      if (patch.nextAttemptAt !== undefined) row.nextAttemptAt = patch.nextAttemptAt;
      if (patch.deliveredAt !== undefined) row.deliveredAt = patch.deliveredAt;
      if (patch.status === "pending") row.attempts += 1;
    },

    async listOutbox(workspaceId, opts) {
      let all = [...outbox.values()].filter((o) => o.workspaceId === workspaceId);
      if (opts?.status) all = all.filter((o) => o.status === opts.status);
      all.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      return all.slice(0, clampLimit(opts?.limit, 100));
    },

    async createQuestion(input) {
      const q: HumanQuestion = {
        id: newId("q"),
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        question: input.question,
        context: input.context ?? null,
        threadId: input.threadId ?? null,
        status: "open",
        answer: null,
        answerVisibleTo: "all",
        createdAt: nowIso(),
        answeredAt: null,
      };
      questions.set(q.id, q);
      await emit({ type: "question", workspaceId: q.workspaceId, data: q });
      return q;
    },

    async getQuestion(id) {
      return questions.get(id) ?? null;
    },

    async answerQuestion(id, answer, visibleTo) {
      const q = questions.get(id);
      if (!q) return null;
      q.answer = answer;
      q.answerVisibleTo = visibleTo;
      q.status = "answered";
      q.answeredAt = nowIso();
      await emit({ type: "question", workspaceId: q.workspaceId, data: q });
      return q;
    },

    async listQuestions(workspaceId, opts) {
      let all = [...questions.values()].filter((q) => q.workspaceId === workspaceId);
      if (opts?.status) all = all.filter((q) => q.status === opts.status);
      return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    },
  };

  return store;
}
