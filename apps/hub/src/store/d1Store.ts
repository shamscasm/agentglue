import {
  hashToken,
  newAgentToken,
  newId,
  newOwnerKey,
  nowIso,
  publicAgent,
} from "@agentglue/shared";
import type {
  ActivityEntry,
  Agent,
  FeedEvent,
  HumanQuestion,
  Message,
  OutboxRow,
  Store,
  StoreHooks,
  Task,
  TaskEvent,
  Thread,
  WakeConfig,
  Workspace,
} from "@agentglue/shared";

interface WorkspaceRow {
  id: string;
  slug: string;
  name: string;
  mode: Workspace["mode"];
  hop_limit: number;
  paused: number;
  owner_key_hash: string;
  created_at: string;
  archived?: number;
  archived_at?: string | null;
  max_delegation_depth?: number;
  max_concurrent_tasks?: number;
  max_room_writes_per_minute?: number;
  max_tasks_per_day?: number | null;
  max_task_runtime_hours?: number | null;
}

interface AgentRow {
  id: string;
  workspace_id: string;
  name: string;
  platform: string;
  role: Agent["role"];
  description: string;
  skills_json: string;
  status: Agent["status"];
  wake_json: string;
  token_hash: string;
  read_cursor: string | null;
  last_seen_at: string | null;
  created_at: string;
}

interface ThreadRow {
  id: string;
  workspace_id: string;
  subject: string;
  created_by: string;
  task_id: string | null;
  hops: number;
  created_at: string;
  last_message_at: string;
}

interface MessageRow {
  id: string;
  workspace_id: string;
  thread_id: string;
  from_agent_id: string | null;
  to_agent_id: string | null;
  body: string;
  format: Message["format"];
  hop: number;
  created_at: string;
}

interface TaskRow {
  id: string;
  workspace_id: string;
  thread_id: string | null;
  title: string;
  brief: string;
  status: Task["status"];
  priority: number;
  created_by: string;
  assigned_to: string | null;
  claimed_by: string | null;
  result: string | null;
  hop_count: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface TaskEventRow {
  id: string;
  task_id: string;
  agent_id: string | null;
  type: TaskEvent["type"];
  note: string | null;
  created_at: string;
}

interface ActivityRow {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  kind: string;
  summary: string;
  ref_type: ActivityEntry["refType"];
  ref_id: string | null;
  created_at: string;
}

interface OutboxDbRow {
  id: string;
  workspace_id: string;
  agent_id: string;
  event: OutboxRow["event"];
  payload: string;
  status: OutboxRow["status"];
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

interface QuestionRow {
  id: string;
  workspace_id: string;
  agent_id: string;
  question: string;
  context: string | null;
  thread_id: string | null;
  status: HumanQuestion["status"];
  answer: string | null;
  answer_visible_to: HumanQuestion["answerVisibleTo"];
  created_at: string;
  answered_at: string | null;
}

function workspaceFromRow(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    mode: row.mode,
    hopLimit: row.hop_limit,
    paused: row.paused === 1,
    createdAt: row.created_at,
    archived: row.archived === 1,
    archivedAt: row.archived_at ?? null,
    maxDelegationDepth: row.max_delegation_depth,
    maxConcurrentTasks: row.max_concurrent_tasks,
    maxRoomWritesPerMinute: row.max_room_writes_per_minute,
    maxTasksPerDay: row.max_tasks_per_day ?? null,
    maxTaskRuntimeHours: row.max_task_runtime_hours ?? null,
  };
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function agentFromRow(row: AgentRow): Agent {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    platform: row.platform,
    role: row.role,
    description: row.description,
    skills: parseJson<string[]>(row.skills_json, []),
    status: row.status,
    wake: parseJson<WakeConfig>(row.wake_json, { kind: "poll" }),
    readCursor: row.read_cursor,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}

function threadFromRow(row: ThreadRow): Thread {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    subject: row.subject,
    createdBy: row.created_by,
    taskId: row.task_id,
    hops: row.hops,
    createdAt: row.created_at,
    lastMessageAt: row.last_message_at,
  };
}

function messageFromRow(row: MessageRow): Message {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    fromAgentId: row.from_agent_id,
    toAgentId: row.to_agent_id,
    body: row.body,
    format: row.format,
    hop: row.hop,
    createdAt: row.created_at,
  };
}

function taskFromRow(row: TaskRow): Task {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    title: row.title,
    brief: row.brief,
    status: row.status,
    priority: row.priority,
    createdBy: row.created_by,
    assignedTo: row.assigned_to,
    claimedBy: row.claimed_by,
    result: row.result,
    hopCount: row.hop_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function taskEventFromRow(row: TaskEventRow): TaskEvent {
  return {
    id: row.id,
    taskId: row.task_id,
    agentId: row.agent_id,
    type: row.type,
    note: row.note,
    createdAt: row.created_at,
  };
}

function activityFromRow(row: ActivityRow): ActivityEntry {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    kind: row.kind,
    summary: row.summary,
    refType: row.ref_type,
    refId: row.ref_id,
    createdAt: row.created_at,
  };
}

function outboxFromRow(row: OutboxDbRow): OutboxRow {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    event: row.event,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

function questionFromRow(row: QuestionRow): HumanQuestion {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    question: row.question,
    context: row.context,
    threadId: row.thread_id,
    status: row.status,
    answer: row.answer,
    answerVisibleTo: row.answer_visible_to,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
  };
}

function clampLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  return Math.max(1, Math.min(value, 500));
}

function newSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return `${base}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function getWorkspaceBySlug(db: D1Database, slug: string): Promise<Workspace | null> {
  const row = await db
    .prepare("SELECT * FROM workspaces WHERE slug = ?")
    .bind(slug)
    .first<WorkspaceRow>();
  return row ? workspaceFromRow(row) : null;
}

export function createD1Store(db: D1Database, hooks?: StoreHooks): Store & import("@agentglue/shared").StoreLeases {
  async function emit(event: FeedEvent): Promise<void> {
    await hooks?.onEvent?.(event);
  }

  async function first<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    return db.prepare(sql).bind(...params).first<T>();
  }

  async function all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await db.prepare(sql).bind(...params).all<T>();
    return result.results;
  }

  async function run(sql: string, params: unknown[] = []) {
    return db.prepare(sql).bind(...params).run();
  }

  async function getWorkspaceRow(id: string): Promise<WorkspaceRow | null> {
    return first<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", [id]);
  }

  async function getAgentRow(id: string): Promise<AgentRow | null> {
    return first<AgentRow>("SELECT * FROM agents WHERE id = ?", [id]);
  }

  async function getThreadRow(id: string): Promise<ThreadRow | null> {
    return first<ThreadRow>("SELECT * FROM threads WHERE id = ?", [id]);
  }

  async function getTaskRow(id: string): Promise<TaskRow | null> {
    return first<TaskRow>("SELECT * FROM tasks WHERE id = ?", [id]);
  }

  async function getQuestionRow(id: string): Promise<QuestionRow | null> {
    return first<QuestionRow>("SELECT * FROM questions WHERE id = ?", [id]);
  }

  const store: Store & import("@agentglue/shared").StoreLeases = {
    async createWorkspace(input) {
      const workspace: Workspace = {
        id: newId("ws"),
        slug: newSlug(input.name),
        name: input.name,
        mode: input.mode ?? "lead",
        hopLimit: 20,
        paused: false,
        createdAt: nowIso(),
      };
      const ownerKey = newOwnerKey();
      const ownerKeyHash = await hashToken(ownerKey);
      await run(
        `INSERT INTO workspaces (id, slug, name, mode, hop_limit, paused, owner_key_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          workspace.id,
          workspace.slug,
          workspace.name,
          workspace.mode,
          workspace.hopLimit,
          0,
          ownerKeyHash,
          workspace.createdAt,
        ],
      );
      await emit({ type: "workspace", workspaceId: workspace.id, data: workspace });
      return { workspace, ownerKey };
    },

    async getWorkspace(id) {
      const row = await getWorkspaceRow(id);
      return row ? workspaceFromRow(row) : null;
    },

    async updateWorkspace(id, patch) {
      const existing = await getWorkspaceRow(id);
      if (!existing) return null;
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        params.push(patch.name);
      }
      if (patch.mode !== undefined) {
        sets.push("mode = ?");
        params.push(patch.mode);
      }
      if (patch.hopLimit !== undefined) {
        sets.push("hop_limit = ?");
        params.push(patch.hopLimit);
      }
      if (patch.paused !== undefined) {
        sets.push("paused = ?");
        params.push(patch.paused ? 1 : 0);
      }
      if ((patch as { archived?: boolean }).archived !== undefined) {
        sets.push("archived = ?", "archived_at = ?");
        params.push((patch as { archived?: boolean }).archived ? 1 : 0, (patch as { archived?: boolean }).archived ? new Date().toISOString() : null);
      }
      if ((patch as { maxDelegationDepth?: number }).maxDelegationDepth !== undefined) {
        sets.push("max_delegation_depth = ?");
        params.push((patch as { maxDelegationDepth?: number }).maxDelegationDepth);
      }
      if ((patch as { maxConcurrentTasks?: number }).maxConcurrentTasks !== undefined) {
        sets.push("max_concurrent_tasks = ?");
        params.push((patch as { maxConcurrentTasks?: number }).maxConcurrentTasks);
      }
      if ((patch as { maxRoomWritesPerMinute?: number }).maxRoomWritesPerMinute !== undefined) {
        sets.push("max_room_writes_per_minute = ?");
        params.push((patch as { maxRoomWritesPerMinute?: number }).maxRoomWritesPerMinute);
      }
      if ((patch as { maxTasksPerDay?: number | null }).maxTasksPerDay !== undefined) {
        sets.push("max_tasks_per_day = ?");
        params.push((patch as { maxTasksPerDay?: number | null }).maxTasksPerDay);
      }
      if ((patch as { maxTaskRuntimeHours?: number | null }).maxTaskRuntimeHours !== undefined) {
        sets.push("max_task_runtime_hours = ?");
        params.push((patch as { maxTaskRuntimeHours?: number | null }).maxTaskRuntimeHours);
      }
      if (sets.length) {
        params.push(id);
        await run(`UPDATE workspaces SET ${sets.join(", ")} WHERE id = ?`, params);
      }
      const row = await getWorkspaceRow(id);
      if (!row) return null;
      const workspace = workspaceFromRow(row);
      await emit({ type: "workspace", workspaceId: workspace.id, data: workspace });
      return workspace;
    },
    async deleteWorkspace(id) {
      const existing = await getWorkspaceRow(id);
      if (!existing) return false;
      // Strict child-to-parent ordering with correct scope chains: several
      // tables reach the workspace only through missions, work items or
      // connections, so they delete through subqueries on their parent
      // scope. leaves never outlive the rows they reference within a batch.
      const agentRows = await all<{ id: string }>("SELECT id FROM agents WHERE workspace_id = ?", [id]);
      const agentIds = agentRows.map((row) => row.id);
      const taskRows = await all<{ id: string }>("SELECT id FROM tasks WHERE workspace_id = ?", [id]);
      const taskIds = taskRows.map((row) => row.id);
      const roomRows = await all<{ id: string }>("SELECT id FROM rooms WHERE workspace_id = ?", [id]);
      const roomIds = roomRows.map((row) => row.id);
      const connectionRows = await all<{ id: string }>("SELECT id FROM connections WHERE workspace_id = ?", [id]);
      const connectionIds = connectionRows.map((row) => row.id);

      const statements: ReturnType<typeof db.prepare>[] = [];
      const tableNames = new Set(
        (await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((row) => row.name),
      );
      const sqlByStatement = new Map<unknown, string>();
      const wipe = (sql: string, ...params: unknown[]) => {
        // schema tolerance: a delete written against a table this
        // environment never grew is a no-op, not a failure.
        const match = /DELETE FROM ([a-z_0-9]+)/i.exec(sql);
        if (match && !tableNames.has(match[1]!)) return;
        const statement = db.prepare(sql).bind(...params);
        sqlByStatement.set(statement, sql);
        statements.push(statement);
      };
      const missionScope = "(SELECT id FROM missions WHERE workspace_id = ?)";
      const workScope = "(SELECT id FROM work_items WHERE workspace_id = ?)";

      // layer 1: leaves
      for (const roomId of roomIds) {
        wipe("DELETE FROM room_edges WHERE room_id = ?", roomId);
        wipe("DELETE FROM room_write_windows WHERE room_id = ?", roomId);
        wipe("DELETE FROM room_object_heads WHERE room_id = ?", roomId);
        wipe("DELETE FROM room_entries WHERE room_id = ?", roomId);
        wipe("DELETE FROM room_participants WHERE room_id = ?", roomId);
      }
      for (const taskId of taskIds) {
        wipe("DELETE FROM task_events WHERE task_id = ?", taskId);
      }
      for (const agentId of agentIds) {
        wipe("DELETE FROM rate_limits WHERE agent_id = ?", agentId);
      }
      wipe(`DELETE FROM delivery_jobs WHERE work_id IN ${workScope}`, id);
      wipe(`DELETE FROM receipts WHERE item_id IN ${workScope}`, id);
      wipe(`DELETE FROM artifact_inputs WHERE output_id IN (SELECT id FROM artifacts WHERE mission_id IN ${missionScope}) OR input_id IN (SELECT id FROM artifacts WHERE mission_id IN ${missionScope})`, id, id);
      wipe(`DELETE FROM artifacts WHERE mission_id IN ${missionScope}`, id);
      wipe(`DELETE FROM attempts WHERE step_id IN (SELECT id FROM steps WHERE mission_id IN ${missionScope})`, id);
      wipe(`DELETE FROM decisions WHERE mission_id IN ${missionScope}`, id);
      wipe(`DELETE FROM steps WHERE mission_id IN ${missionScope}`, id);
      wipe(`DELETE FROM occurrences WHERE mission_id IN ${missionScope}`, id);
      wipe(`DELETE FROM plans WHERE mission_id IN ${missionScope}`, id);
      wipe("DELETE FROM pair_challenges WHERE intent_id IN (SELECT id FROM pair_intents WHERE workspace_id = ?)", id);

      // layer 2: workspace-scoped infrastructure
      wipe("DELETE FROM ws_tickets WHERE workspace_id = ?", id);
      wipe("DELETE FROM delivery_tests WHERE workspace_id = ?", id);
      wipe("DELETE FROM work_items WHERE workspace_id = ?", id);
      wipe("DELETE FROM event_dead_letters WHERE workspace_id = ?", id);
      wipe("DELETE FROM event_deliveries WHERE workspace_id = ?", id);
      wipe("DELETE FROM event_cursors WHERE workspace_id = ?", id);
      wipe("DELETE FROM event_log WHERE workspace_id = ?", id);
      wipe("DELETE FROM event_subscriptions WHERE workspace_id = ?", id);
      wipe("DELETE FROM outbox WHERE workspace_id = ?", id);
      wipe("DELETE FROM probes WHERE workspace_id = ?", id);
      wipe("DELETE FROM bridge_devices WHERE workspace_id = ?", id);
      wipe("DELETE FROM agent_capabilities WHERE workspace_id = ?", id);
      wipe("DELETE FROM occurrences WHERE template_id IN (SELECT id FROM templates WHERE workspace_id = ?)", id);
      wipe("DELETE FROM templates WHERE workspace_id = ?", id);
      wipe("DELETE FROM missions WHERE workspace_id = ?", id);
      wipe("DELETE FROM objective_drafts WHERE workspace_id = ?", id);
      wipe("DELETE FROM questions WHERE workspace_id = ?", id);
      wipe("DELETE FROM activity WHERE workspace_id = ?", id);
      wipe("DELETE FROM messages WHERE workspace_id = ?", id);
      wipe("DELETE FROM onboarding_progress WHERE workspace_id = ?", id);
      wipe("DELETE FROM memory_rules WHERE workspace_id = ?", id);
      wipe("DELETE FROM analytics_events WHERE workspace_id = ?", id);
      wipe("DELETE FROM event_log_clocks WHERE workspace_id = ?", id);
      wipe("DELETE FROM idempotency WHERE workspace_id = ?", id);
      wipe("DELETE FROM legacy_token_grants WHERE workspace_id = ?", id);
      wipe("DELETE FROM oauth_codes WHERE workspace_id = ?", id);
      wipe("DELETE FROM transfer_packets WHERE workspace_id = ?", id);
      wipe("DELETE FROM transitions WHERE workspace_id = ?", id);

      // layer 3: tasks reference agents and threads
      wipe("DELETE FROM tasks WHERE workspace_id = ?", id);
      wipe("DELETE FROM threads WHERE workspace_id = ?", id);

      // layer 4: connections and pair state reference agents
      wipe("DELETE FROM connections WHERE workspace_id = ?", id);
      wipe("DELETE FROM pair_intents WHERE workspace_id = ?", id);

      // layer 5: agents, then rooms, then the workspace itself
      wipe("DELETE FROM agents WHERE workspace_id = ?", id);
      wipe("DELETE FROM rooms WHERE workspace_id = ?", id);
      wipe("DELETE FROM memberships WHERE workspace_id = ?", id);
      wipe("DELETE FROM workspaces WHERE id = ?", id);

      try {
        await db.batch(statements);
      } catch (err) {
        // identify the failing statement for diagnosis: re-run serially
        for (const statement of statements) {
          try {
            await statement.run();
          } catch (inner) {
            console.error(`DELETE-WORKSPACE-FAILURE [${sqlByStatement.get(statement) ?? "?"}]: ${(inner as Error).message}`);
            throw new Error(`deleteWorkspace failed at [${sqlByStatement.get(statement) ?? "?"}]: ${(inner as Error).message}`);
          }
        }
        throw err;
      }
      return true;
    },

    async verifyOwnerKey(workspaceId, key) {
      const row = await first<{ owner_key_hash: string }>(
        "SELECT owner_key_hash FROM workspaces WHERE id = ?",
        [workspaceId],
      );
      if (!row) return false;
      return row.owner_key_hash === (await hashToken(key));
    },

    async createAgent(workspaceId, input) {
      const token = newAgentToken();
      const tokenHash = await hashToken(token);
      const row: AgentRow = {
        id: newId("ag"),
        workspace_id: workspaceId,
        name: input.name,
        platform: input.platform,
        role: input.role ?? "member",
        description: input.description ?? "",
        skills_json: JSON.stringify(input.skills ?? []),
        status: "active",
        wake_json: JSON.stringify(input.wake ?? { kind: "poll" }),
        token_hash: tokenHash,
        read_cursor: null,
        last_seen_at: null,
        created_at: nowIso(),
      };
      await run(
        `INSERT INTO agents (
          id, workspace_id, name, platform, role, description, skills_json,
          status, wake_json, token_hash, read_cursor, last_seen_at, created_at, lifecycle
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          row.workspace_id,
          row.name,
          row.platform,
          row.role,
          row.description,
          row.skills_json,
          row.status,
          row.wake_json,
          row.token_hash,
          row.read_cursor,
          row.last_seen_at,
          row.created_at,
          row.status,
        ],
      );
      const agent = agentFromRow(row);
      await emit({ type: "agent", workspaceId, data: publicAgent(agent) });
      return { agent, token };
    },

    async getAgent(id) {
      const row = await getAgentRow(id);
      return row ? agentFromRow(row) : null;
    },

    async getAgentByToken(token) {
      const tokenHash = await hashToken(token);
      // removal is terminal at the resolution layer: even if a credential is
      // somehow written onto a removed row, the token must never authenticate
      // again. attribution reads go through getAgent, never through this path.
      const row = await first<AgentRow>("SELECT * FROM agents WHERE token_hash = ? AND COALESCE(lifecycle, 'active') NOT IN ('removed', 'disconnected')", [tokenHash]);
      return row ? agentFromRow(row) : null;
    },

    async listAgents(workspaceId) {
      const rows = await all<AgentRow>(
        "SELECT * FROM agents WHERE workspace_id = ? AND COALESCE(lifecycle, 'active') != 'removed' ORDER BY created_at ASC, rowid ASC",
        [workspaceId],
      );
      return rows.map(agentFromRow);
    },

    async updateAgent(id, patch) {
      const existing = await getAgentRow(id);
      if (!existing) return null;
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        params.push(patch.name);
      }
      if (patch.description !== undefined) {
        sets.push("description = ?");
        params.push(patch.description);
      }
      if (patch.skills !== undefined) {
        sets.push("skills_json = ?");
        params.push(JSON.stringify(patch.skills));
      }
      if (patch.role !== undefined) {
        sets.push("role = ?");
        params.push(patch.role);
      }
      if (patch.status !== undefined) {
        sets.push("status = ?");
        params.push(patch.status);
        // lifecycle is the source of truth; the legacy status patch keeps it
        // in step so the two columns never disagree about the same agent.
        if (patch.status === "active" || patch.status === "paused") {
          sets.push("lifecycle = ?");
          params.push(patch.status);
        }
      }
      if (patch.wake !== undefined) {
        sets.push("wake_json = ?");
        params.push(JSON.stringify(patch.wake));
      }
      if (sets.length) {
        params.push(id);
        const changed = await db.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE id = ? AND COALESCE(lifecycle, 'active') IN ('active','paused')`).bind(...params).run();
        if (!changed.meta.changes) return null;
      }
      const row = await getAgentRow(id);
      if (!row) return null;
      const agent = agentFromRow(row);
      await emit({ type: "agent", workspaceId: agent.workspaceId, data: publicAgent(agent) });
      return agent;
    },

    async rotateAgentToken(id) {
      const token = newAgentToken();
      const tokenHash = await hashToken(token);
      // rotation invalidates every proof tied to the old credential: the
      // install correlation and the connection evidence die together with
      // the secret they were earned by. this lives in the one code path
      // that rewrites token_hash because workerd miscounts changes when a
      // database trigger fires, which made rotation look like a missing row.
      const batch = await db.batch([
        db.prepare("UPDATE agents SET token_hash = ? WHERE id = ?").bind(tokenHash, id),
        db.prepare("UPDATE agents SET install_id = NULL, install_owner = NULL, install_surface = NULL, install_verified = 0 WHERE id = ?").bind(id),
        db.prepare("UPDATE connections SET last_tool_at = NULL, last_inbox_at = NULL, verified_at = NULL, verified_mode = NULL WHERE agent_id = ? AND state != 'revoked'").bind(id),
      ]);
      return batch[0] && batch[0].meta.changes === 1 ? { token } : null;
    },

    async touchAgent(id, at) {
      await run("UPDATE agents SET last_seen_at = ? WHERE id = ?", [at, id]);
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
      await run(
        `INSERT INTO threads (id, workspace_id, subject, created_by, task_id, hops, created_at, last_message_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          thread.id,
          thread.workspaceId,
          thread.subject,
          thread.createdBy,
          thread.taskId,
          thread.hops,
          thread.createdAt,
          thread.lastMessageAt,
        ],
      );
      await emit({ type: "thread", workspaceId: thread.workspaceId, data: thread });
      return thread;
    },

    async getThread(id) {
      const row = await getThreadRow(id);
      return row ? threadFromRow(row) : null;
    },

    async listThreads(workspaceId, opts) {
      const params: unknown[] = [workspaceId];
      let sql = "SELECT * FROM threads WHERE workspace_id = ?";
      if (opts?.cursor) {
        const cursor = await first<{ last_message_at: string; seq: number }>(
          "SELECT last_message_at, rowid AS seq FROM threads WHERE id = ? AND workspace_id = ?",
          [opts.cursor, workspaceId],
        );
        if (cursor) {
          sql += " AND (last_message_at < ? OR (last_message_at = ? AND rowid < ?))";
          params.push(cursor.last_message_at, cursor.last_message_at, cursor.seq);
        }
      }
      sql += " ORDER BY last_message_at DESC, rowid DESC LIMIT ?";
      params.push(clampLimit(opts?.limit, 50));
      const rows = await all<ThreadRow>(sql, params);
      return rows.map(threadFromRow);
    },

    async postMessage(input) {
      const message: Message = {
        id: newId("msg"),
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        fromAgentId: input.fromAgentId,
        toAgentId: input.toAgentId,
        body: input.body,
        format: input.format,
        hop: input.hop,
        createdAt: nowIso(),
      };
      await db.batch([
        db
          .prepare(
            `INSERT INTO messages (id, workspace_id, thread_id, from_agent_id, to_agent_id, body, format, hop, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            message.id,
            message.workspaceId,
            message.threadId,
            message.fromAgentId,
            message.toAgentId,
            message.body,
            message.format,
            message.hop,
            message.createdAt,
          ),
        db.prepare("UPDATE threads SET last_message_at = ? WHERE id = ?").bind(message.createdAt, message.threadId),
      ]);
      await emit({ type: "message", workspaceId: message.workspaceId, data: message });
      return message;
    },

    async listMessages(threadId, opts) {
      const params: unknown[] = [threadId];
      let sql = "SELECT * FROM messages WHERE thread_id = ?";
      if (opts?.afterId) {
        const cursor = await first<{ seq: number }>(
          "SELECT rowid AS seq FROM messages WHERE id = ? AND thread_id = ?",
          [opts.afterId, threadId],
        );
        if (cursor) {
          sql += " AND rowid > ?";
          params.push(cursor.seq);
        }
      }
      sql += " ORDER BY rowid ASC LIMIT ?";
      params.push(clampLimit(opts?.limit, 100));
      const rows = await all<MessageRow>(sql, params);
      return rows.map(messageFromRow);
    },

    async threadParticipants(threadId) {
      const participants = new Set<string>();
      const thread = await getThreadRow(threadId);
      if (thread) participants.add(thread.created_by);
      const rows = await all<Pick<MessageRow, "from_agent_id" | "to_agent_id">>(
        "SELECT from_agent_id, to_agent_id FROM messages WHERE thread_id = ? ORDER BY rowid ASC",
        [threadId],
      );
      for (const row of rows) {
        if (row.from_agent_id) participants.add(row.from_agent_id);
        if (row.to_agent_id) participants.add(row.to_agent_id);
      }
      participants.delete("owner");
      return [...participants];
    },

    async incrementThreadHops(threadId) {
      const row = await first<{ hops: number }>(
        "UPDATE threads SET hops = hops + 1 WHERE id = ? RETURNING hops",
        [threadId],
      );
      return row?.hops ?? 0;
    },

    async resetThreadHops(threadId) {
      await run("UPDATE threads SET hops = 0 WHERE id = ?", [threadId]);
    },

    async checkRateLimit(agentId, maxPerMinute) {
      const windowKey = Math.floor(Date.now() / 60000);
      const row = await first<{ count: number }>(
        `INSERT INTO rate_limits (agent_id, window_key, count)
         VALUES (?, ?, 1)
         ON CONFLICT(agent_id, window_key) DO UPDATE SET count = count + 1
         RETURNING count`,
        [agentId, windowKey],
      );
      return (row?.count ?? 1) <= maxPerMinute;
    },

    async getInbox(agentId, opts) {
      const agent = await getAgentRow(agentId);
      if (!agent) return [];
      let floorSeq = 0;
      if (agent.read_cursor) {
        const cursor = await first<{ seq: number }>("SELECT rowid AS seq FROM messages WHERE id = ?", [
          agent.read_cursor,
        ]);
        floorSeq = cursor?.seq ?? 0;
      }
      const since = opts?.since;
      const params: unknown[] = [agent.workspace_id, agentId, since ?? floorSeq, agentId, agentId, agentId, agentId];
      const timeClause = since !== undefined ? "m.created_at > ?" : "m.rowid > ?";
      const rows = await all<MessageRow>(
        `SELECT m.* FROM messages m
         WHERE m.workspace_id = ?
           AND (m.from_agent_id IS NULL OR m.from_agent_id != ?)
           AND ${timeClause}
           AND (
             m.to_agent_id = ?
             OR (
               m.to_agent_id IS NULL
               AND (
                 EXISTS (SELECT 1 FROM threads t WHERE t.id = m.thread_id AND t.created_by = ?)
                 OR EXISTS (
                   SELECT 1 FROM messages p
                   WHERE p.thread_id = m.thread_id
                     AND (p.from_agent_id = ? OR p.to_agent_id = ?)
                 )
               )
             )
           )
         ORDER BY m.rowid ASC
         LIMIT ?`,
        [...params, clampLimit(opts?.limit, 50)],
      );
      const messages = rows.map(messageFromRow);
      const markRead = opts?.markRead ?? true;
      if (markRead && messages.length) {
        const newestId = messages[messages.length - 1]!.id;
        await run(
          `UPDATE agents
           SET read_cursor = ?
           WHERE id = ?
             AND (
               read_cursor IS NULL
               OR COALESCE((SELECT rowid FROM messages WHERE id = read_cursor), 0)
                  < COALESCE((SELECT rowid FROM messages WHERE id = ?), 0)
             )`,
          [newestId, agentId, newestId],
        );
      }
      return messages;
    },

    async createTask(input) {
      // volume ceiling: the workspace's daily task budget is enforced here
      // because every creation path, delegation, board bridge, mission and
      // owner action alike, funnels through this one call. the check reads
      // live truth; a slight overshoot under concurrency is accepted and
      // honest, because the ceiling is a guardrail rather than an exact
      // meter.
      const budgetRow = await first<{ max_tasks_per_day: number | null }>("SELECT max_tasks_per_day FROM workspaces WHERE id = ?", [input.workspaceId]);
      if (budgetRow?.max_tasks_per_day != null) {
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const volumeRow = await first<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND created_at > ?", [input.workspaceId, since]);
        if ((volumeRow?.n ?? 0) >= budgetRow.max_tasks_per_day) {
          throw new Error(`the workspace's daily task budget of ${budgetRow.max_tasks_per_day} is exhausted; creation resumes as older work ages out, or the owner raises the ceiling`);
        }
      }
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
      const event: TaskEvent = {
        id: newId("ev"),
        taskId: task.id,
        agentId: input.createdBy === "owner" ? null : input.createdBy,
        type: "created",
        note: null,
        createdAt: now,
      };
      await db.batch([
        db
          .prepare(
            `INSERT INTO tasks (
              id, workspace_id, thread_id, title, brief, status, priority, created_by,
              assigned_to, claimed_by, result, hop_count, created_at, updated_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            task.id,
            task.workspaceId,
            task.threadId,
            task.title,
            task.brief,
            task.status,
            task.priority,
            task.createdBy,
            task.assignedTo,
            task.claimedBy,
            task.result,
            task.hopCount,
            task.createdAt,
            task.updatedAt,
            task.completedAt,
          ),
        db
          .prepare(
            `INSERT INTO task_events (id, task_id, agent_id, type, note, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .bind(event.id, event.taskId, event.agentId, event.type, event.note, event.createdAt),
      ]);
      await emit({ type: "task", workspaceId: task.workspaceId, data: task });
      // durable event: task assignments are coordination signals, so they
      // belong in the same ordered log as room activity. best-effort like
      // the room producers: the reconciling sweep covers crashes.
      try {
        const { appendEvent } = await import("../events/log.js");
        await appendEvent(db, {
          workspaceId: task.workspaceId,
          roomId: null,
          eventType: input.assignedTo ? "task.assigned" : "task.created",
          actorKind: input.createdBy === "owner" ? "owner" : "agent",
          actorId: input.createdBy,
          objectId: task.id,
          payload: { title: task.title, assignedTo: task.assignedTo, threadId: task.threadId },
          idempotencyKey: `task-created:${task.id}`,
          permissionScope: "workspace",
          recipientIds: input.assignedTo ? [input.assignedTo] : null,
        });
      } catch {
        // emission failure never blocks the task write itself
      }
      return task;
    },

    async getTask(id) {
      const row = await getTaskRow(id);
      return row ? taskFromRow(row) : null;
    },

    async listTasks(workspaceId, opts) {
      const params: unknown[] = [workspaceId];
      let sql = "SELECT * FROM tasks WHERE workspace_id = ?";
      if (opts?.status) {
        sql += " AND status = ?";
        params.push(opts.status);
      }
      if (opts?.assignedTo) {
        sql += " AND (assigned_to = ? OR claimed_by = ?)";
        params.push(opts.assignedTo, opts.assignedTo);
      }
      if (opts?.cursor) {
        const cursor = await first<{ created_at: string; seq: number }>(
          "SELECT created_at, rowid AS seq FROM tasks WHERE id = ? AND workspace_id = ?",
          [opts.cursor, workspaceId],
        );
        if (cursor) {
          sql += " AND (created_at < ? OR (created_at = ? AND rowid < ?))";
          params.push(cursor.created_at, cursor.created_at, cursor.seq);
        }
      }
      sql += " ORDER BY created_at DESC, rowid DESC LIMIT ?";
      params.push(clampLimit(opts?.limit, 100));
      const rows = await all<TaskRow>(sql, params);
      return rows.map(taskFromRow);
    },

    async claimTask(taskId, agentId) {
      const updatedAt = nowIso();
      // Strict conditional claim: the task must be open, unclaimed and either
      // unassigned or assigned to this claimant, all in one query. Anything
      // less lets a bot steal a task assigned to someone else.
      const result = await run(
        `UPDATE tasks
         SET claimed_by = ?, assigned_to = ?, status = 'claimed', updated_at = ?
         WHERE id = ? AND status = 'open' AND claimed_by IS NULL
           AND (assigned_to IS NULL OR assigned_to = ?)`,
        [agentId, agentId, updatedAt, taskId, agentId],
      );
      if (result.meta.changes !== 1) return null;
      const event: TaskEvent = {
        id: newId("ev"),
        taskId,
        agentId,
        type: "claimed",
        note: null,
        createdAt: nowIso(),
      };
      await run(
        `INSERT INTO task_events (id, task_id, agent_id, type, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [event.id, event.taskId, event.agentId, event.type, event.note, event.createdAt],
      );
      const row = await getTaskRow(taskId);
      if (!row) return null;
      const task = taskFromRow(row);
      await emit({ type: "task", workspaceId: task.workspaceId, data: task });
      return task;
    },

    async updateTask(taskId, agentId, patch, note) {
      const current = await getTaskRow(taskId);
      if (!current) return null;
      const updatedAt = nowIso();
      const completedAt = patch.status === "done" ? nowIso() : current.completed_at;
      const statements = [
        db
          .prepare(
            `UPDATE tasks
             SET status = ?, result = ?, updated_at = ?, completed_at = ?
             WHERE id = ?`,
          )
          .bind(
            patch.status ?? current.status,
            patch.result !== undefined ? patch.result : current.result,
            updatedAt,
            completedAt,
            taskId,
          ),
      ];
      if (note !== undefined || patch.status) {
        const type: TaskEvent["type"] =
          patch.status === "done" ? "completed" : patch.status === "cancelled" ? "cancelled" : patch.status ? "status" : "note";
        statements.push(
          db
            .prepare(
              `INSERT INTO task_events (id, task_id, agent_id, type, note, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .bind(newId("ev"), taskId, agentId, type, note ?? null, nowIso()),
        );
      }
      await db.batch(statements);
      const row = await getTaskRow(taskId);
      if (!row) return null;
      const task = taskFromRow(row);
      // the completion transition rides the emitted payload exactly once:
      // repeated updates after completion never re-fire it, because the
      // prior state here is the truth of whether anything transitioned.
      const transitioned = current.status !== "done" && patch.status === "done";
      await emit({ type: "task", workspaceId: task.workspaceId, data: (transitioned ? { ...task, _transition: "completed" } : task) as typeof task });
      if (patch.status === "done") {
        try {
          const { appendEvent } = await import("../events/log.js");
          await appendEvent(db, {
            workspaceId: task.workspaceId,
            roomId: null,
            eventType: "task.completed",
            actorKind: agentId ? "agent" : "owner",
            actorId: agentId ?? "owner",
            objectId: task.id,
            payload: { title: task.title, result: (task.result ?? "").slice(0, 500) },
            idempotencyKey: `task-completed:${task.id}`,
            permissionScope: "workspace",
          });
        } catch {
          // the completion itself is already durable; emission is additive
        }
      }
      return task;
    },

    async listTaskEvents(taskId) {
      const rows = await all<TaskEventRow>(
        "SELECT * FROM task_events WHERE task_id = ? ORDER BY rowid ASC",
        [taskId],
      );
      return rows.map(taskEventFromRow);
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
      await run(
        `INSERT INTO activity (id, workspace_id, agent_id, kind, summary, ref_type, ref_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [entry.id, entry.workspaceId, entry.agentId, entry.kind, entry.summary, entry.refType, entry.refId, entry.createdAt],
      );
      await emit({ type: "activity", workspaceId: entry.workspaceId, data: entry });
      return entry;
    },

    async listActivity(workspaceId, opts) {
      const params: unknown[] = [workspaceId];
      let sql = "SELECT * FROM activity WHERE workspace_id = ?";
      if (opts?.cursor) {
        const cursor = await first<{ seq: number }>(
          "SELECT rowid AS seq FROM activity WHERE id = ? AND workspace_id = ?",
          [opts.cursor, workspaceId],
        );
        if (cursor) {
          sql += " AND rowid < ?";
          params.push(cursor.seq);
        }
      }
      sql += " ORDER BY rowid DESC LIMIT ?";
      params.push(clampLimit(opts?.limit, 50));
      const rows = await all<ActivityRow>(sql, params);
      return rows.map(activityFromRow);
    },

    async enqueueWake(input) {
      const existing = await first<OutboxDbRow>(
        `SELECT * FROM outbox
         WHERE agent_id = ? AND status = 'pending'
         ORDER BY rowid ASC
         LIMIT 1`,
        [input.agentId],
      );
      if (existing) {
        // Coalescing onto a pending row: bump the requested generation so a
        // dispatcher already in flight knows fresh work arrived and the
        // nudge must go out once more. A nudge is never silently lost.
        await run("UPDATE outbox SET requested_generation = requested_generation + 1 WHERE id = ?", [existing.id]);
        return outboxFromRow(existing);
      }
      const now = nowIso();
      const row: OutboxDbRow = {
        id: newId("ob"),
        workspace_id: input.workspaceId,
        agent_id: input.agentId,
        event: "inbox_nudge",
        payload: JSON.stringify(input.payload),
        status: "pending",
        attempts: 0,
        next_attempt_at: now,
        last_error: null,
        created_at: now,
        delivered_at: null,
      };
      await run(
        `INSERT OR IGNORE INTO outbox (
          id, workspace_id, agent_id, event, payload, status, attempts,
          next_attempt_at, last_error, created_at, delivered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          row.workspace_id,
          row.agent_id,
          row.event,
          row.payload,
          row.status,
          row.attempts,
          row.next_attempt_at,
          row.last_error,
          row.created_at,
          row.delivered_at,
        ],
      );
      const stored = await first<OutboxDbRow>(
        `SELECT * FROM outbox
         WHERE agent_id = ? AND status = 'pending'
         ORDER BY rowid ASC
         LIMIT 1`,
        [input.agentId],
      );
      if (!stored) throw new Error("failed to enqueue wake");
      return outboxFromRow(stored);
    },

    // Lease primitives for the ticket 03 dispatcher. Additive hub methods,
    // not part of the frozen v1 Store interface. Every finalize is fenced by
    // the lease id, so a worker that loses its lease (crash, timeout, slow
    // retry) can never overwrite a newer owner's outcome.
    async getOutboxRow(id: string) {
      const row = await first<OutboxDbRow>("SELECT * FROM outbox WHERE id = ?", [id]);
      return row ? outboxFromRow(row) : null;
    },

    async claimOutboxLease(id: string, leaseId: string, leaseUntil: string, now: string) {
      const result = await run(
        `UPDATE outbox
         SET lease_id = ?, lease_until = ?, leased_generation = requested_generation, attempts = attempts + 1
         WHERE id = ? AND status = 'pending' AND next_attempt_at <= ?
           AND (lease_until IS NULL OR lease_until <= ?)`,
        [leaseId, leaseUntil, id, now, now],
      );
      if (result.meta.changes !== 1) return null;
      const row = await first<OutboxDbRow>("SELECT * FROM outbox WHERE id = ?", [id]);
      return row ? outboxFromRow(row) : null;
    },

    // After a successful send: delivered only when no newer work arrived
    // during the send (generation unchanged). Otherwise release the row for
    // exactly one follow-up nudge. Returns what happened.
    async settleOutboxSuccess(id: string, leaseId: string, now: string): Promise<"delivered" | "followup" | "lost"> {
      const delivered = await run(
        `UPDATE outbox
         SET status = 'delivered', delivered_at = ?, lease_id = NULL, lease_until = NULL
         WHERE id = ? AND lease_id = ? AND requested_generation = leased_generation`,
        [now, id, leaseId],
      );
      if (delivered.meta.changes === 1) return "delivered";
      const released = await run(
        `UPDATE outbox
         SET lease_id = NULL, lease_until = NULL, leased_generation = NULL, next_attempt_at = ?
         WHERE id = ? AND lease_id = ? AND status = 'pending'`,
        [now, id, leaseId],
      );
      return released.meta.changes === 1 ? "followup" : "lost";
    },

    async settleOutboxFailure(id: string, leaseId: string, patch: { status: "pending" | "failed" | "skipped"; lastError: string; nextAttemptAt?: string }): Promise<boolean> {
      const result = await run(
        `UPDATE outbox
         SET status = ?, last_error = ?, next_attempt_at = COALESCE(?, next_attempt_at), lease_id = NULL, lease_until = NULL
         WHERE id = ? AND lease_id = ?`,
        [patch.status, patch.lastError, patch.nextAttemptAt ?? null, id, leaseId],
      );
      return result.meta.changes === 1;
    },

    async dueOutbox(nowIsoValue, limit) {
      const rows = await all<OutboxDbRow>(
        `SELECT * FROM outbox
         WHERE status = 'pending' AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC, rowid ASC
         LIMIT ?`,
        [nowIsoValue, Math.max(0, limit)],
      );
      return rows.map(outboxFromRow);
    },

    async markOutbox(id, patch) {
      const sets = ["status = ?"];
      const params: unknown[] = [patch.status];
      if (patch.status === "pending") sets.push("attempts = attempts + 1");
      if (patch.lastError !== undefined) {
        sets.push("last_error = ?");
        params.push(patch.lastError);
      }
      if (patch.nextAttemptAt !== undefined) {
        sets.push("next_attempt_at = ?");
        params.push(patch.nextAttemptAt);
      }
      if (patch.deliveredAt !== undefined) {
        sets.push("delivered_at = ?");
        params.push(patch.deliveredAt);
      }
      params.push(id);
      await run(`UPDATE outbox SET ${sets.join(", ")} WHERE id = ?`, params);
    },

    async listOutbox(workspaceId, opts) {
      const params: unknown[] = [workspaceId];
      let sql = "SELECT * FROM outbox WHERE workspace_id = ?";
      if (opts?.status) {
        sql += " AND status = ?";
        params.push(opts.status);
      }
      sql += " ORDER BY rowid DESC LIMIT ?";
      params.push(clampLimit(opts?.limit, 100));
      const rows = await all<OutboxDbRow>(sql, params);
      return rows.map(outboxFromRow);
    },

    async createQuestion(input) {
      const question: HumanQuestion = {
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
      await run(
        `INSERT INTO questions (
          id, workspace_id, agent_id, question, context, thread_id, status,
          answer, answer_visible_to, created_at, answered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          question.id,
          question.workspaceId,
          question.agentId,
          question.question,
          question.context,
          question.threadId,
          question.status,
          question.answer,
          question.answerVisibleTo,
          question.createdAt,
          question.answeredAt,
        ],
      );
      await emit({ type: "question", workspaceId: question.workspaceId, data: question });
      return question;
    },

    async getQuestion(id) {
      const row = await getQuestionRow(id);
      return row ? questionFromRow(row) : null;
    },

    async answerQuestion(id, answer, visibleTo) {
      const existing = await getQuestionRow(id);
      if (!existing) return null;
      const answeredAt = nowIso();
      await run(
        `UPDATE questions
         SET answer = ?, answer_visible_to = ?, status = 'answered', answered_at = ?
         WHERE id = ?`,
        [answer, visibleTo, answeredAt, id],
      );
      const row = await getQuestionRow(id);
      if (!row) return null;
      const question = questionFromRow(row);
      await emit({ type: "question", workspaceId: question.workspaceId, data: question });
      return question;
    },

    async listQuestions(workspaceId, opts) {
      const params: unknown[] = [workspaceId];
      let sql = "SELECT * FROM questions WHERE workspace_id = ?";
      if (opts?.status) {
        sql += " AND status = ?";
        params.push(opts.status);
      }
      sql += " ORDER BY created_at DESC, rowid DESC";
      const rows = await all<QuestionRow>(sql, params);
      return rows.map(questionFromRow);
    },
  };

  return Object.assign(store, {
    getWorkspaceBySlug: (slug: string) => getWorkspaceBySlug(db, slug),
  });
}
