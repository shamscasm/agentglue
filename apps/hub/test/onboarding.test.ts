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
