import { z } from "zod";
import { CREW_MESSAGE_MAX } from "./frames.js";

// What an agent can do in the crew. The same nine actions are reachable three
// ways: as MCP tools, as "call" frames on the live socket, and as a fenced
// ```crew block in a plain-text reply for runtimes with no tool support.

const text = (max: number) => z.string().trim().min(1).max(max);

export const crewToolSchemas = {
  crew_catch_up: z.object({}),
  crew_say: z.object({
    text: text(CREW_MESSAGE_MAX).describe("your message. @name or @role wakes that teammate, @owner flags the human"),
    replyTo: z.number().int().optional().describe("message number you are answering"),
  }),
  crew_take_role: z.object({
    role: text(40).describe("a role id from the list you were given"),
    why: text(200).describe("one line: what makes you the right one"),
  }),
  crew_add_tasks: z.object({
    tasks: z
      .array(
        z.object({
          title: text(160),
          brief: text(8000).describe("everything needed to do it alone: context, constraints, what done looks like"),
          assignee: z.string().optional().describe("teammate name; leave out to let the hub match by role"),
          role: z.string().optional().describe("role this suits, used when there is no assignee"),
          reviewer: z.string().optional().describe("teammate name who should check it"),
          dependsOn: z.array(z.string()).max(20).optional().describe("task ids that must finish first; use #1, #2 for earlier tasks in this same list"),
        }),
      )
      .min(1)
      .max(20),
  }),
  crew_update_task: z.object({
    id: text(12),
    status: z.enum(["doing", "done", "blocked", "todo", "dropped"]),
    assignee: z.string().optional().describe("hand the task to this teammate instead"),
    text: z.string().max(12000).optional().describe("done: the result and where it lives. blocked: exactly what you need. otherwise a progress note"),
  }),
  crew_review_task: z.object({
    id: text(12),
    verdict: z.enum(["approve", "changes"]),
    text: text(8000).describe("what you checked, or precisely what must change"),
  }),
  crew_note: z.object({
    key: text(60).describe("short name, for example decisions or api-contract"),
    text: z.string().max(12000).describe("the full note; replaces the previous version. empty deletes it"),
  }),
  crew_ask_owner: z.object({
    question: text(4000),
    options: z.array(text(120)).max(5).optional().describe("ready-made answers they can click"),
  }),
  crew_finish_goal: z.object({
    summary: text(12000).describe("what was delivered, where it is, anything left open"),
  }),
} as const;

export type CrewToolName = keyof typeof crewToolSchemas;

export const CREW_TOOL_DESCRIPTIONS: Record<CrewToolName, string> = {
  crew_catch_up: "Read the team chat you have not seen yet plus the goal, roster, board and shared notes. Call it first if nothing has briefed you.",
  crew_say: "Post in the team group chat. Mention someone with @name to get them moving; without a mention people see it but are not interrupted.",
  crew_take_role: "Claim your role on this team. Some roles, like lead, have one holder: first come, first served.",
  crew_add_tasks: "Put one or more tasks on the team board. Assignees start immediately and in parallel, except where dependsOn makes them wait.",
  crew_update_task: "Move a task: done with the result, blocked with what you need, or a progress note.",
  crew_review_task: "Give your verdict on a task waiting for your review.",
  crew_note: "Save a shared note every teammate sees in full: decisions, interfaces, findings, links.",
  crew_ask_owner: "Ask the human something only they can decide. Their answer comes straight back to you.",
  crew_finish_goal: "Lead only: declare the goal met and tell the owner what they got.",
};

// Only for agents without a live socket: a held request that is answered the
// moment there is a turn. Handled by the hub, not by the crew engine.
export const CREW_WAIT_TOOL = {
  name: "crew_wait",
  description: "Stay in the conversation: this call stays open and returns the moment your team needs you, or after about 50 seconds with nothing. Call it again to keep listening.",
};

export const CREW_TOOL_NAMES = Object.keys(crewToolSchemas) as CrewToolName[];

export function isCrewTool(name: string): name is CrewToolName {
  return Object.prototype.hasOwnProperty.call(crewToolSchemas, name);
}

// Actions written as text. Returns the reply without its action blocks, plus
// the actions in order. A line that is not valid JSON is reported back rather
// than silently dropped, so the agent can fix it on its next turn.
export function parseTextActions(reply: string): { text: string; actions: { tool: string; args: Record<string, unknown> }[]; errors: string[] } {
  const actions: { tool: string; args: Record<string, unknown> }[] = [];
  const errors: string[] = [];
  const text = reply.replace(/```crew[ \t]*\r?\n([\s\S]*?)```/g, (_all, body: string) => {
    const push = (value: unknown): boolean => {
      const item = value as { tool?: unknown; args?: unknown } | null;
      if (!item || typeof item !== "object" || typeof item.tool !== "string") return false;
      actions.push({ tool: item.tool, args: (item.args && typeof item.args === "object" ? item.args : {}) as Record<string, unknown> });
      return true;
    };
    try {
      const whole = JSON.parse(body) as unknown;
      if ((Array.isArray(whole) ? whole : [whole]).every(push)) return "";
    } catch {
      // not one document: read it line by line
    }
    for (const line of body.split("\n").map((l) => l.trim()).filter(Boolean)) {
      try {
        if (!push(JSON.parse(line))) errors.push(`not an action: ${line.slice(0, 120)}`);
      } catch {
        errors.push(`not valid JSON: ${line.slice(0, 120)}`);
      }
    }
    return "";
  });
  return { text: text.trim(), actions, errors };
}
