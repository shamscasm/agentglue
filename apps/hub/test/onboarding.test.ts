import { describe, expect, it } from "vitest";
import { buildPairingInstruction, INSTRUCTION_TOOL_REFERENCES } from "@agentglue/protocol";
import { TOOLS_LIST } from "../src/mcp/tools.js";

// The pairing instruction is the only persistent behavioral guidance a
// consumer agent carries, so it must teach the full collaboration loop.
// These tests pin that coverage and guarantee every tool the instruction
// references actually exists in the live tools/list: a renamed tool can
// never silently orphan the onboarding.

describe("pairing instruction", () => {
  const text = buildPairingInstruction("TESTCODE").toLowerCase();

  it("teaches teammate discovery", () => {
    expect(text).toContain("team_roster");
    expect(text).toContain("whoami");
  });

  it("teaches receiving work", () => {
    expect(text).toContain("pull_work");
    expect(text).toContain("read_inbox");
  });

  it("teaches returning results", () => {
    expect(text).toContain("complete_task");
    expect(text).toContain("claim_task");
  });

  it("teaches delegation with self-contained briefs", () => {
    expect(text).toContain("delegate_task");
    expect(text).toContain("brief");
  });

  it("teaches acting without repeated human instruction", () => {
    expect(text).toContain("without waiting to be asked");
    expect(text).toContain("whenever this conversation continues");
  });

  it("teaches escalation for genuinely human decisions", () => {
    expect(text).toContain("ask_human");
  });

  it("never teaches passivity", () => {
    expect(text).not.toContain("stop after");
    expect(text).not.toContain("wait for work");
    expect(text).not.toContain("then stop");
  });

  it("embeds the pairing code", () => {
    expect(buildPairingInstruction("XYZZY")).toContain("XYZZY");
  });

  it("every referenced tool exists in the live tools list", () => {
    const toolNames = new Set(TOOLS_LIST.map((t) => t.name));
    for (const reference of INSTRUCTION_TOOL_REFERENCES) {
      expect(toolNames.has(reference), `${reference} missing from tools/list`).toBe(true);
    }
  });
});

describe("teammate instructions coverage", () => {
  // the instructions are the only behavioral foundation most agents ever
  // carry. a renamed tool that silently orphans the instructions produces
  // agents who literally cannot do what the team expects, so every tool
  // name the text teaches must exist in the live surface, and the critical
  // collaboration behaviors must all be taught.
  it("every tool the instructions teach exists in the live surface", async () => {
    const { TEAMMATE_INSTRUCTIONS } = await import("@agentglue/protocol");
    const { ROOM_TOOLS } = await import("../src/mcp/roomtools.js");
    const toolNames = new Set([...TOOLS_LIST.map((t) => t.name), ...ROOM_TOOLS.map((t) => t.name)]);
    const mentioned = new Set<string>();
    for (const match of TEAMMATE_INSTRUCTIONS.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g)) {
      const name = match[1]!; if (name.includes("_") && /^[a-z0-9_]+$/.test(name)) mentioned.add(name);
    }
    const orphans = [...mentioned].filter((name) =>
      // filter to things that look like tool calls: snake_case verbs we teach
      /^(get|create|post|submit|close|open|review|record|update|link|unlink|join|list|volunteer|declare|assign|convene|synthesize|pull|read|claim|complete|delegate|ask|log|reply|whoami|team)_/.test(name) && !toolNames.has(name),
    );
    expect(orphans).toEqual([]);
  });

  it("teaches the full collaboration surface", async () => {
    const { TEAMMATE_INSTRUCTIONS } = await import("@agentglue/protocol");
    for (const tool of [
      "post_room_message", "get_room_conversation", "get_relevant_context",
      "declare_capabilities", "volunteer_for_task", "get_assignment_candidates",
      "convene_council", "submit_council_proposal", "review_council_proposal",
    ]) {
      expect(TEAMMATE_INSTRUCTIONS, `${tool} untaught`).toContain(tool);
    }
    // the honesty rules are behavioral, not just mechanical
    expect(TEAMMATE_INSTRUCTIONS).toContain("independence");
    expect(TEAMMATE_INSTRUCTIONS.toLowerCase()).toContain("majority agreement is not proof");
  });
});
