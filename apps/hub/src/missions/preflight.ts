// Preflight: answers "can my team do this now?" without sending any work.
// Every blocker comes with the one fix that clears it. Nothing here simulates
// progress: reachability reflects the connection evidence the hub actually
// has, and missing capability says so plainly.

import type { Store } from "@agentglue/shared";
import { validatePlan, type PlanSpec, type PlanStepSpec } from "./planner.js";
import { chooseAssignee, type Candidate } from "./router.js";

async function loadPreflightCandidates(db: D1Database, store: Store, workspaceId: string): Promise<Candidate[]> {
  const agents = await store.listAgents(workspaceId);
  const connections = await db
    .prepare("SELECT agent_id, state FROM connections WHERE workspace_id = ?")
    .bind(workspaceId)
    .all<{ agent_id: string; state: string }>();
  const byAgent = new Map((connections.results ?? []).map((c) => [c.agent_id, c]));
  return agents
    .filter((a) => a.workspaceId === workspaceId)
    .map((agent) => ({
      agentId: agent.id,
      name: agent.name,
      platform: agent.platform,
      state: agent.status !== "active" ? "paused" : (byAgent.get(agent.id)?.state ?? "legacy"),
      automatic: false,
      evidenceFreshness: null,
      capabilities: [] as string[],
      activeWorkload: 0,
    }));
}

export interface PreflightBlocker {
  step: string | null;
  problem: string;
  fix: string;
}

export interface PreflightResult {
  ready: boolean;
  blockers: PreflightBlocker[];
  routes: { step: string; agent: string | null; agentName: string | null; reachability: string }[];
}

export async function preflightMission(db: D1Database, store: Store, input: { workspaceId: string; spec: PlanSpec }): Promise<PreflightResult> {
  const blockers: PreflightBlocker[] = [];
  const routes: PreflightResult["routes"] = [];

  const validation = validatePlan(input.spec);
  if (!validation.ok) {
    for (const error of validation.errors) {
      blockers.push({ step: error.field.startsWith("steps") ? error.field : null, problem: error.message, fix: "adjust the plan before sending" });
    }
    return { ready: false, blockers, routes };
  }

  const agents = await store.listAgents(input.workspaceId);
  const active = agents.filter((a) => a.status === "active");
  if (active.length === 0) {
    blockers.push({ step: null, problem: "no agents connected to this workspace", fix: "connect your first agent from the Agents tab" });
    return { ready: false, blockers, routes };
  }

  // contact honesty: an agent that exists in the roster but has never been
  // seen and has no live connection will never drain the work. assignment
  // is structurally possible, so this is a warning-shaped blocker rather
  // than a hard stop, but the owner must hear it before the green light.
  const anyContact = active.some((a) => a.lastSeenAt);
  if (!anyContact) {
    const liveConns = await db
      .prepare("SELECT 1 AS ok FROM connections WHERE workspace_id = ? AND state != 'revoked' LIMIT 1")
      .bind(input.workspaceId)
      .first();
    if (!liveConns) {
      blockers.push({
        step: null,
        problem: "no agent has made contact yet, so work would wait in the queue",
        fix: "finish the install steps in the Agents tab so an agent can pick work up",
      });
    }
  }

  const candidates = await loadPreflightCandidates(db, store, input.workspaceId);
  const excluded = new Set<string>();
  for (const step of input.spec.steps) {
    if (step.policy === "owner_review") {
      routes.push({ step: step.key, agent: null, agentName: "you", reachability: "owner review" });
      continue;
    }
    // verifier independence: a step that must differ from an earlier one
    // excludes that agent during preflight exactly as execution would
    if (step.differentAgentFrom) {
      const earlier = routes.find((r) => r.step === step.differentAgentFrom);
      if (earlier?.agent) excluded.add(earlier.agent);
    }
    const choice = chooseAssignee(candidates, { requires: step.requires ?? [], differentAgentFrom: step.differentAgentFrom, assigneeAgentId: step.assigneeAgentId }, excluded);
    if (!choice.agentId) {
      blockers.push({
        step: step.key,
        problem: choice.reason,
        fix: step.requires?.length
          ? "connect an agent with the missing capability, or simplify the goal"
          : "connect an agent that can do this kind of work",
      });
      routes.push({ step: step.key, agent: null, agentName: null, reachability: "no route" });
      continue;
    }
    const chosen = candidates.find((c) => c.agentId === choice.agentId);
    routes.push({ step: step.key, agent: choice.agentId, agentName: chosen?.name ?? null, reachability: chosen?.state === "verified" ? "verified" : "available" });
    excluded.delete(choice.agentId);
  }

  // independent verification honesty: research-review needs two distinct agents
  const executors = new Set(routes.filter((r) => r.agent).map((r) => r.agent));
  const execSteps = input.spec.steps.filter((s: PlanStepSpec) => s.policy !== "owner_review");
  if (execSteps.length > 1 && executors.size < 2) {
    blockers.push({
      step: null,
      problem: "independent verification needs two different agents, and only one is available",
      fix: "connect a second agent so work can be checked independently",
    });
  }

  return { ready: blockers.length === 0, blockers, routes };
}
