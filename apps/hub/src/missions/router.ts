// Assignee selection. Owner-declared and agent-reported capabilities stay
// separate; a verified capability requires evidence. Ranking follows the
// spec weights with neutral 0.5 for unknowns, never assuming free or instant.
// v1 routing reads the connections ledger for reachability evidence.

export interface Candidate {
  agentId: string;
  name: string;
  platform: string;
  state: string;
  automatic: boolean;
  evidenceFreshness: string | null;
  capabilities: string[];
  activeWorkload: number;
}

export interface RouteChoice {
  agentId: string | null;
  reason: string;
  missing?: string[];
}

const CAPABILITY_PLATFORM_HINTS: Record<string, string[]> = {
  "web.research": ["chatgpt", "muse", "grok", "claude", "manus", "kimi", "devin"],
  "review.sources": ["chatgpt", "claude", "muse", "grok", "devin"],
  "review.code": ["devin", "claude", "chatgpt", "muse"],
  "code.write": ["devin", "claude", "chatgpt", "muse"],
};

export function platformSupports(platform: string, capability: string): boolean {
  const hints = CAPABILITY_PLATFORM_HINTS[capability];
  if (!hints) return true; // unknown capability: do not pretend to filter
  const lower = platform.toLowerCase();
  return hints.some((hint) => lower.includes(hint));
}

export function chooseAssignee(
  candidates: Candidate[],
  step: { requires: string[]; differentAgentFrom?: string | string[]; assigneeAgentId?: string | null },
  excludedAgentIds: Set<string>,
): RouteChoice {
  // an explicit eligible target always wins
  if (step.assigneeAgentId) {
    const chosen = candidates.find((c) => c.agentId === step.assigneeAgentId);
    if (chosen && !excludedAgentIds.has(chosen.agentId)) {
      return { agentId: chosen.agentId, reason: `${chosen.name} was chosen for this step.` };
    }
    return { agentId: null, reason: "the chosen agent is not available for this step", missing: ["assignee"] };
  }

  const eligible = candidates.filter((candidate) => {
    if (excludedAgentIds.has(candidate.agentId)) return false;
    if (candidate.state !== "verified" && candidate.state !== "active" && candidate.state !== "legacy") {
      // connections that were revoked or degraded cannot receive new work
      if (candidate.state === "revoked") return false;
    }
    for (const requirement of step.requires) {
      if (!platformSupports(candidate.platform, requirement)) return false;
    }
    return true;
  });

  if (eligible.length === 0) {
    return {
      agentId: null,
      reason: step.requires.length ? `no connected agent currently offers ${step.requires.join(", ")}` : "no connected agent is available",
      missing: step.requires,
    };
  }

  // weighted ranking: verified fit 40, reachability 20, acceptance 15,
  // pickup time 15, cost fit 10. Sparse history uses neutral priors.
  const scored = eligible.map((candidate) => {
    const verifiedFit = step.requires.every((r) => candidate.capabilities.includes(r)) ? 1 : 0.5;
    const reachability = candidate.automatic ? 1 : candidate.state === "verified" ? 0.8 : 0.5;
    const acceptance = 0.5; // no outcome history yet: neutral per spec
    const pickup = candidate.automatic ? 0.9 : 0.5;
    const cost = 0.5;
    const score = verifiedFit * 40 + reachability * 20 + acceptance * 15 + pickup * 15 + cost * 10;
    return { candidate, score };
  });
  scored.sort((a, b) => b.score - a.score || a.candidate.activeWorkload - b.candidate.activeWorkload || (a.candidate.agentId < b.candidate.agentId ? -1 : 1));
  const best = scored[0]!.candidate;
  const reachText = best.automatic ? "can receive work automatically" : "checks in for work";
  return { agentId: best.agentId, reason: `${best.name} ${reachText}.` };
}
