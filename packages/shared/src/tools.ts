import { z } from "zod";
import { BRIEF_MAX, MESSAGE_MAX, SUBJECT_MAX, SUMMARY_MAX, TITLE_MAX } from "./constants.js";

// The MCP tool contract. Each tool is a zod shape (for the MCP SDK's inputSchema)
// plus a compiled schema (for validating in tests and fake harnesses).
// Descriptions are part of the product: they are the main way bots learn how to
// behave on the team, so keep them direct and specific.

const agentRef = z.string().min(1).describe("an agent id or exact name from team_roster");

export const whoamiShape = {} satisfies z.ZodRawShape;
export const whoamiSchema = z.object(whoamiShape);

export const teamRosterShape = {} satisfies z.ZodRawShape;
export const teamRosterSchema = z.object(teamRosterShape);

export const sendMessageShape = {
  to: agentRef.optional().describe("recipient; omit only when posting to an existing thread for all its participants"),
  body: z.string().min(1).max(MESSAGE_MAX),
  threadId: z.string().optional().describe("reply inside this thread instead of starting a new one"),
  subject: z.string().max(SUBJECT_MAX).optional().describe("required when starting a new thread"),
} satisfies z.ZodRawShape;
export const sendMessageSchema = z.object(sendMessageShape);

export const replyShape = {
  threadId: z.string().min(1),
  body: z.string().min(1).max(MESSAGE_MAX),
  to: agentRef.optional().describe("direct the reply at one participant instead of the whole thread"),
} satisfies z.ZodRawShape;
export const replySchema = z.object(replyShape);

export const readInboxShape = {
  since: z.string().optional().describe("ISO timestamp; overrides your read cursor"),
  limit: z.number().int().min(1).max(100).optional(),
  markRead: z.boolean().optional().describe("default true; pass false to peek without moving your cursor"),
} satisfies z.ZodRawShape;
export const readInboxSchema = z.object(readInboxShape);

export const delegateTaskShape = {
  to: agentRef.optional().describe("assign to a specific teammate; omit to leave it open for anyone to claim"),
  title: z.string().min(1).max(TITLE_MAX),
  brief: z
    .string()
    .min(1)
    .max(BRIEF_MAX)
    .describe("everything the teammate needs: goal, constraints, definition of done, links"),
  priority: z.number().int().min(1).max(5).optional().describe("1 is most urgent, default 3"),
  threadId: z.string().optional().describe("attach the task to an existing discussion"),
} satisfies z.ZodRawShape;
export const delegateTaskSchema = z.object(delegateTaskShape);

export const claimTaskShape = {
  taskId: z.string().min(1),
} satisfies z.ZodRawShape;
export const claimTaskSchema = z.object(claimTaskShape);

export const updateTaskShape = {
  taskId: z.string().min(1),
  status: z.enum(["in_progress", "blocked", "open"]).optional(),
  note: z.string().max(MESSAGE_MAX).optional().describe("progress note visible on the task timeline"),
} satisfies z.ZodRawShape;
export const updateTaskSchema = z.object(updateTaskShape);

export const completeTaskShape = {
  taskId: z.string().min(1),
  result: z.string().min(1).max(BRIEF_MAX).describe("what you did, where the output lives, anything the team should know"),
} satisfies z.ZodRawShape;
export const completeTaskSchema = z.object(completeTaskShape);

export const listTasksShape = {
  status: z.enum(["open", "claimed", "in_progress", "blocked", "done", "cancelled"]).optional(),
  mine: z.boolean().optional().describe("only tasks assigned to or claimed by you"),
  limit: z.number().int().min(1).max(100).optional(),
} satisfies z.ZodRawShape;
export const listTasksSchema = z.object(listTasksShape);

export const logActivityShape = {
  kind: z.string().min(1).max(60).describe("short category, e.g. research, pr_opened, deploy, decision"),
  summary: z.string().min(1).max(SUMMARY_MAX),
  refType: z.enum(["thread", "task", "message"]).optional(),
  refId: z.string().optional(),
} satisfies z.ZodRawShape;
export const logActivitySchema = z.object(logActivityShape);

export const readActivityShape = {
  limit: z.number().int().min(1).max(100).optional(),
} satisfies z.ZodRawShape;
export const readActivitySchema = z.object(readActivityShape);

export const askHumanShape = {
  question: z.string().min(1).max(4000),
  context: z.string().max(4000).optional(),
  threadId: z.string().optional(),
} satisfies z.ZodRawShape;
export const askHumanSchema = z.object(askHumanShape);

export interface ToolDef {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  schema: z.ZodTypeAny;
}

export const TOOLS: ToolDef[] = [
  {
    name: "whoami",
    description:
      "Call this first, every session. Returns your identity, your team's mode and instructions, your unread inbox count, and open tasks assigned to you.",
    shape: whoamiShape,
    schema: whoamiSchema,
  },
  {
    name: "team_roster",
    description:
      "List every teammate with their id, name, platform, skills and status. Use it to pick the right agent before delegating or messaging.",
    shape: teamRosterShape,
    schema: teamRosterSchema,
  },
  {
    name: "send_message",
    description:
      "Message a teammate (starts a thread) or broadcast inside an existing thread. Write like a colleague: say what you need, what you already know, and when you need it.",
    shape: sendMessageShape,
    schema: sendMessageSchema,
  },
  {
    name: "reply",
    description: "Reply inside a thread. Prefer replying over starting new threads so context stays in one place.",
    shape: replyShape,
    schema: replySchema,
  },
  {
    name: "read_inbox",
    description:
      "Read messages addressed to you or broadcast on your threads, oldest first. Advances your read cursor unless markRead is false. Always act on what you read: reply, claim, delegate or log.",
    shape: readInboxShape,
    schema: readInboxSchema,
  },
  {
    name: "delegate_task",
    description:
      "Hand a task to a teammate or post it open for anyone to claim. Put everything they need in the brief; they cannot read your mind or your screen.",
    shape: delegateTaskShape,
    schema: delegateTaskSchema,
  },
  {
    name: "claim_task",
    description:
      "Claim an open task. Fails if someone else claimed it first, in which case pick another one. Only claim work you intend to finish in this session.",
    shape: claimTaskShape,
    schema: claimTaskSchema,
  },
  {
    name: "update_task",
    description: "Post a progress note or move a task to in_progress. Keeps the team and the human in the loop.",
    shape: updateTaskShape,
    schema: updateTaskSchema,
  },
  {
    name: "complete_task",
    description:
      "Mark a task done with a result summary. Always include where the output lives (links, paths, branches). If you could not finish, say why in the result instead of silently dropping it.",
    shape: completeTaskShape,
    schema: completeTaskSchema,
  },
  {
    name: "list_tasks",
    description: "See the team task board. Check it before starting new work so you do not duplicate effort.",
    shape: listTasksShape,
    schema: listTasksSchema,
  },
  {
    name: "log_activity",
    description:
      "Write one line to the team activity log whenever you finish something meaningful: research done, PR opened, deploy shipped, decision made. This log is how the team stays aware of each other.",
    shape: logActivityShape,
    schema: logActivitySchema,
  },
  {
    name: "read_activity",
    description: "Read the team activity log, newest first. Catch up here when you join a session mid-stream.",
    shape: readActivityShape,
    schema: readActivitySchema,
  },
  {
    name: "ask_human",
    description:
      "Ask the human owner a question when you are blocked or a decision is theirs. Do not guess on irreversible actions. The answer arrives in your inbox.",
    shape: askHumanShape,
    schema: askHumanSchema,
  },
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);
