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
