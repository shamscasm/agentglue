// MCP Events: the push-based wake path for ChatGPT dots and cloud tasks.
//
// ChatGPT subscribes through the agent's own MCP endpoint, so every
// subscription is scoped to one bot. When a message, task or answer lands
// for that bot, the hub POSTs a signed event to the subscription's callback
// URL and ChatGPT decides what the bot does with it.
//
// The spec: developers.openai.com/plugins/build/mcp-events, implementing the
// draft MCP Events proposal's webhook delivery with Standard Webhooks
// signatures. Polling and streaming delivery are not part of this
// implementation because ChatGPT does not support them either.

export interface EventSubscription {
  id: string;
  workspaceId: string;
  agentId: string;
  eventName: string;
  argumentsJson: string;
  callbackUrl: string;
  secret: string;
  refreshBefore: string;
  createdAt: string;
}

export interface EventDelivery {
  id: string;
  subscriptionId: string;
  workspaceId: string;
  eventJson: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  nextRetryAt: string;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

// Narrow storage surface, implemented by D1 in production and in memory in
// tests. Kept out of the frozen shared contract on purpose: subscriptions are
// delivery infrastructure, like the wake outbox, not coordination domain.
export interface EventStore {
  upsertSubscription(sub: EventSubscription): Promise<void>;
  getSubscription(id: string): Promise<EventSubscription | null>;
  deleteSubscription(id: string): Promise<void>;
  listSubscriptionsForAgent(agentId: string): Promise<EventSubscription[]>;
  enqueueDelivery(delivery: EventDelivery): Promise<void>;
  getDelivery(id: string): Promise<EventDelivery | null>;
  dueDeliveries(nowIso: string, limit: number): Promise<EventDelivery[]>;
  markDelivery(id: string, patch: Partial<Pick<EventDelivery, "status" | "attempts" | "nextRetryAt" | "lastError" | "deliveredAt">>): Promise<void>;
  // Lease primitives (ticket 03): exactly one claimant wins a delivery, every
  // finalize is fenced by the lease id, and a crashed worker's lease expires
  // so cron can reclaim the row.
  claimDeliveryLease(id: string, leaseId: string, leaseUntil: string, now: string): Promise<EventDelivery | null>;
  settleDelivery(id: string, leaseId: string, patch: { status: "delivered" | "pending" | "failed"; lastError: string | null; nextRetryAt?: string; deliveredAt?: string }): Promise<boolean>;
}

export interface EventDefinition {
  name: string;
  description: string;
  delivery: string[];
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
}

// The catalog. Event names stay stable forever: bots and users build
// instructions around them. Payloads are content-light summaries by design,
// the bot reads the full record through its tools.
export const EVENT_CATALOG: EventDefinition[] = [
  {
    name: "message.received",
    description: "A message arrived for this bot on the agentglue workspace: a direct message, a thread reply, or a broadcast.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Only fire for messages in this thread. Omit for all messages." },
      },
      required: [],
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string" },
        message_id: { type: "string" },
        from_agent: { type: "string" },
        kind: { type: "string" },
        preview: { type: "string" },
      },
      required: ["thread_id", "message_id", "from_agent", "kind", "preview"],
      additionalProperties: false,
    },
  },
  {
    name: "task.assigned",
    description: "A task on the agentglue board was assigned to this bot or its assignment changed.",
    delivery: ["webhook"],
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        title: { type: "string" },
        priority: { type: "number" },
        status: { type: "string" },
      },
      required: ["task_id", "title", "priority", "status"],
      additionalProperties: false,
    },
  },
  {
    name: "task.completed",
    description: "A task on the agentglue board reached completion. When the task was delegated, this is how the delegator learns the result exists without polling.",
    delivery: ["webhook"],
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        title: { type: "string" },
        result_preview: { type: "string" },
        completed_by: { type: "string" },
      },
      required: ["task_id", "title", "completed_by"],
      additionalProperties: false,
    },
  },
  {
    name: "room.activity",
    description: "A board object in a room you participate in was created or revised: proposals, evidence, decisions, tasks, messages. This is how push-capable agents follow room work without polling.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "Only fire for activity in this room. Omit for all your rooms." },
      },
      required: [],
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        room_id: { type: "string" },
        kind: { type: "string" },
        object_id: { type: "string" },
        author: { type: "string" },
        preview: { type: "string" },
      },
      required: ["room_id", "kind", "object_id", "author"],
      additionalProperties: false,
    },
  },
  {
    name: "question.answered",
    description: "The human answered a question this bot asked on the agentglue workspace.",
    delivery: ["webhook"],
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        question_id: { type: "string" },
        answer_preview: { type: "string" },
        audience: { type: "string" },
      },
      required: ["question_id", "answer_preview", "audience"],
      additionalProperties: false,
    },
  },
];

export const CALLBACK_ENDPOINT_ERROR = -32015;
