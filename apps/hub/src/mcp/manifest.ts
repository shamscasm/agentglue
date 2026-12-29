// Tool annotations and manifest versioning, in their own module because both
// tools.ts and v2tools.ts need them and they import each other. No imports
// from sibling modules here, ever.

// MCP tool annotations are how hosts tier access. ChatGPT surfaces read-only
// tools on restricted plans and everything on full-access plans; a tool with
// no annotations looks like a write to a cautious host and disappears exactly
// where the user can least diagnose it. Every tool here is annotated
// honestly: readOnlyHint only for tools that never change hub state, and
// nothing is destructive because nothing in the hub deletes user data.
const READ_ONLY_TOOLS = new Set([
  "whoami",
  "team_roster",
  "read_inbox",
  "list_tasks",
  "read_activity",
  "connection_status",
  "pull_work",
]);

const TOOL_TITLES: Record<string, string> = {
  whoami: "Who am I",
  team_roster: "List teammates",
  send_message: "Send a message",
  reply: "Reply in a thread",
  read_inbox: "Read the inbox",
  delegate_task: "Delegate a task",
  claim_task: "Claim a task",
  update_task: "Update a task",
  complete_task: "Complete a task",
  list_tasks: "List tasks",
  log_activity: "Log activity",
  read_activity: "Read activity",
  ask_human: "Ask the human",
  confirm_pairing: "Confirm pairing",
  connection_status: "Connection status",
  test_handoff: "Test a handoff",
  pull_work: "Pull waiting work",
  ack_work: "Acknowledge work",
  crew_catch_up: "Catch up with the team",
  crew_say: "Say something in the team chat",
  crew_take_role: "Take a role",
  crew_add_tasks: "Add tasks to the board",
  crew_update_task: "Move a task",
  crew_review_task: "Review a task",
  crew_note: "Save a shared note",
  crew_ask_owner: "Ask the owner",
  crew_finish_goal: "Finish the goal",
  crew_wait: "Wait for the team",
};

export function annotationsFor(name: string): Record<string, unknown> {
  const readOnly = READ_ONLY_TOOLS.has(name);
  return {
    title: TOOL_TITLES[name] ?? name,
    readOnlyHint: readOnly,
    // nothing in the hub destroys user data. writes create or update, never
    // delete, so destructiveHint is honestly false everywhere.
    destructiveHint: false,
    idempotentHint: readOnly,
    openWorldHint: false,
  };
}
