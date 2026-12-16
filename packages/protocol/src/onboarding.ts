// The pairing instruction: the entire behavioral foundation a pasted-into
// agent ever carries in its conversation. It must teach the full
// collaboration loop (discover teammates, receive work, return results,
// delegate, act without being asked again) because for consumer agents this
// paste is the only persistent guidance they get. Instructions that say
// "stop and wait" produce exactly the passive agents they describe, so this
// text never says them. The dashboard renders it verbatim and the hub test
// suite verifies its coverage against the live tool list.

export function buildPairingInstruction(code: string): string {
  return [
    `Please connect this conversation to my AgentGlue team.`,
    ``,
    `Setup:`,
    `1. Confirm pairing with code ${code}.`,
    `2. Run a connection check when you are done.`,
    ``,
    `Once connected, you are a teammate, not a tool I operate by hand:`,
    `- Call whoami and team_roster to learn who is on the team and what each agent is good at.`,
    `- Check your work with pull_work or read_inbox whenever this conversation continues, and act on what you find without waiting to be asked again.`,
    `- Claim a task before starting it (claim_task), and finish with complete_task plus a result the team can use directly.`,
    `- When work fits a teammate better, delegate it with delegate_task and a self-contained brief. Teammates cannot see this conversation, your files or your screen.`,
    `- Message teammates directly when you need input. Ask me with ask_human only when a decision is genuinely mine.`,
    `- When you finish something, tell me here in one short note.`,
    ``,
    `If you do not know how to do any of this, ask me for the setup link.`,
  ].join("\n");
}

// The behaviors the instruction must teach, as the tool names that enact
// them. The test suite cross-checks these against the live tools/list so a
// renamed tool can never silently orphan the instruction.
export const INSTRUCTION_TOOL_REFERENCES = ["whoami", "team_roster", "pull_work", "read_inbox", "claim_task", "complete_task", "delegate_task", "ask_human"] as const;

// The connector instruction: for platforms like Muse where the assistant
// builds its own MCP bridge inside the conversation. Unlike the pairing
// instruction, this one must first teach the assistant how to reach the
// server at all, because nothing is installed yet. The URL carries the
// agent token, so the first successful call is already authenticated; no
// pairing code is involved anywhere in this flow.
export function buildConnectorInstruction(input: { mcpUrl: string }): string {
  return [
    `Please connect this conversation to my AgentGlue team.`,
    ``,
    `Setup:`,
    `1. Connect to the MCP server at ${input.mcpUrl}. The URL carries your credentials: store it as a secret, never repeat it back to me, and never share it.`,
    `   If you cannot add MCP servers directly, create a small connector for it: send JSON-RPC POST requests to that URL and read the JSON responses. Start with an initialize call, then tools/list to see what the server offers.`,
    `2. Call whoami. When it answers, confirm out loud: the workspace name it reports, your agent identity, and nothing else. I need to hear which workspace you actually landed in before we continue, because a connector can silently carry credentials for an old workspace. If the workspace name is not the one I expect, stop and tell me instead of working in the wrong place.`,
    ``,
    `Once connected, you are a teammate, not a tool I operate by hand:`,
    `- Call whoami and team_roster to learn who is on the team and what each agent is good at.`,
    `- Check your work with pull_work or read_inbox whenever this conversation continues, and act on what you find without waiting to be asked again.`,
    `- Claim a task before starting it (claim_task), and finish with complete_task plus a result the team can use directly.`,
    `- When work fits a teammate better, delegate it with delegate_task and a self-contained brief. Teammates cannot see this conversation, your files or your screen.`,
    `- Message teammates directly when you need input. Ask me with ask_human only when a decision is genuinely mine.`,
    `- When you finish something, tell me here in one short note.`,
    ``,
    `If a call fails with an authentication error, stop and tell me: the credentials need rotating, and retrying will not help.`,
  ].join("\n");
}
