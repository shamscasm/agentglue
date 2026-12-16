// The mission reducer: pure, deterministic state advancement. Every mutation
// is a committed transition; nothing sleeps or loops. Steps materialize as
// ordinary v1 tasks so the claim, delivery and receipt machinery from
// tickets 02/03/03A carries execution unchanged.

import { randomBytes, createHash } from "node:crypto";
import type { Store } from "@agentglue/shared";
import { validatePlan, topoOrder, type PlanSpec, type PlanStepSpec, DEFAULT_LIMITS } from "./planner.js";
import { validateArtifact } from "./validator.js";
import { chooseAssignee, type Candidate } from "./router.js";

export interface MissionRow {
  id: string;
  workspace_id: string;
  thread_id: string | null;
  goal: string;
  origin_connection_id: string | null;
  status: string;
  revision: number;
  starter: string | null;
  limits_json: string;
  deadline: string | null;
  created_at: string;
  updated_at: string;
}

export interface StepRow {
  id: string;
  mission_id: string;
  revision: number;
  step_key: string;
  status: string;
  attempt: number;
  input_hash: string | null;
  agent_id: string | null;
  connection_id: string | null;
  lease_generation: number;
  lease_until: string | null;
  output_id: string | null;
  reason: string | null;
  spec_json: string;
  updated_at: string;
}

function now(): string {
  return new Date().toISOString();
}

function hashPayload(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}

async function journal(db: D1Database, workspaceId: string, entityId: string, kind: string, actor: string, operationId?: string): Promise<void> {
  await db
    .prepare("INSERT INTO transitions (workspace_id, entity_id, kind, actor, operation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(workspaceId, entityId, kind, actor, operationId ?? `op_${randomBytes(8).toString("hex")}`, now())
    .run();
}

export interface MissionStore {
  createMission(input: {
    workspaceId: string;
    goal: string;
    spec: PlanSpec;
    starter: string | null;
    originConnectionId?: string | null;
    actor: string;
  }): Promise<{ ok: true; missionId: string } | { ok: false; errors: { field: string; message: string }[] }>;

  startMission(input: { workspaceId: string; missionId: string; actor: string }): Promise<{ ok: boolean; reason?: string }>;

  // called when a v1 task completes; returns true when the task belonged to a mission
  onTaskCompleted(input: { workspaceId: string; taskId: string; resultBody: string; actor: string }): Promise<boolean>;

  ownerDecision(input: {
    workspaceId: string;
    missionId: string;
    stepKey: string;
    approved: boolean;
    actor: string;
    note?: string;
  }): Promise<{ ok: boolean; reason?: string }>;

  getMission(workspaceId: string, missionId: string): Promise<{ mission: MissionRow; steps: (StepRow & { spec: PlanStepSpec })[] } | null>;

  listMissions(workspaceId: string): Promise<MissionRow[]>;

  // "change one thing": a new immutable revision where the changed step and
  // everything downstream of it reruns, and unaffected accepted outputs are
  // reused exactly as they were. prior revisions stay readable forever.
  rerunMission(input: { workspaceId: string; missionId: string; changedStepKey?: string; actor: string }): Promise<{ ok: boolean; reason?: string; reused?: number; rerunning?: number }>;
}

export function createMissionStore(db: D1Database, store: Store): MissionStore {
  async function loadCandidates(workspaceId: string): Promise<Candidate[]> {
    const agents = await store.listAgents(workspaceId);
    const connections = await db
      .prepare("SELECT agent_id, state, generation FROM connections WHERE workspace_id = ?")
      .bind(workspaceId)
      .all<{ agent_id: string; state: string; generation: number }>();
    const byAgent = new Map((connections.results ?? []).map((c) => [c.agent_id, c]));
    return agents
      .filter((a) => a.workspaceId === workspaceId)
      .map((agent) => {
        const conn = byAgent.get(agent.id);
        return {
          agentId: agent.id,
          name: agent.name,
          platform: agent.platform,
          state: conn?.state ?? "legacy",
          automatic: false,
          evidenceFreshness: null,
          capabilities: [] as string[],
          activeWorkload: 0,
        };
      });
  }

  async function materializeReadySteps(workspaceId: string, missionId: string, actor: string): Promise<void> {
    const mission = await db.prepare("SELECT * FROM missions WHERE id = ? AND workspace_id = ?").bind(missionId, workspaceId).first<MissionRow>();
    if (!mission || mission.status === "cancelled" || mission.status === "failed" || mission.status === "accepted") return;
    const steps = await db.prepare("SELECT * FROM steps WHERE mission_id = ? AND revision = ?").bind(missionId, mission.revision).all<StepRow>();
    const rows = steps.results ?? [];
    const byKey = new Map(rows.map((r) => [r.step_key, r]));
    const candidates = await loadCandidates(workspaceId);

    for (const row of rows) {
      if (row.status !== "waiting") continue;
      const spec = JSON.parse(row.spec_json) as PlanStepSpec;
      const deps = spec.dependsOn.map((key) => byKey.get(key)).filter(Boolean) as StepRow[];
      const allAccepted = deps.every((dep) => dep.status === "accepted" || dep.status === "submitted");
      if (!allAccepted) continue;

      if (spec.policy === "owner_review") {
        // human gate: no task materializes; the mission waits for a decision
        await db.prepare("UPDATE steps SET status = 'awaiting_review', updated_at = ? WHERE id = ?").bind(now(), row.id).run();
        await db.prepare("UPDATE missions SET status = 'awaiting_review', updated_at = ? WHERE id = ?").bind(now(), missionId).run();
        await journal(db, workspaceId, missionId, "mission.awaiting_review", actor);
        continue;
      }

      // route: exclude the agent that produced a differentAgentFrom step
      const excluded = new Set<string>();
      for (const ref of [spec.differentAgentFrom ?? []].flat()) {
        const source = byKey.get(ref);
        if (source?.agent_id) excluded.add(source.agent_id);
      }
      const choice = chooseAssignee(candidates, spec, excluded);
      if (!choice.agentId) {
        await db.prepare("UPDATE steps SET status = 'blocked', reason = ?, updated_at = ? WHERE id = ?").bind(choice.reason, now(), row.id).run();
        await journal(db, workspaceId, row.id, "step.blocked", actor);
        continue;
      }

      // materialize one v1 task for this attempt; the existing claim and
      // delivery machinery owns pickup, leases and result return from here
      const attempt = row.attempt + 1;
      const inputArtifactIds = deps.map((dep) => dep.output_id).filter(Boolean) as string[];
      let inputBrief = spec.title;
      if (inputArtifactIds.length) {
        const inputs = await db
          .prepare(`SELECT logical_key, version, inline_json FROM artifacts WHERE id IN (${inputArtifactIds.map(() => "?").join(",")})`)
          .bind(...inputArtifactIds)
          .all<{ logical_key: string; version: number; inline_json: string | null }>();
        const summaries = (inputs.results ?? []).map((a) => `${a.logical_key} v${a.version}: ${spec.contract === "text.v1" ? a.inline_json : (a.inline_json ?? "").slice(0, 2000)}`);
        inputBrief = `${spec.title}\n\nInputs from earlier steps:\n${summaries.join("\n")}`;
        if (spec.contract) {
          inputBrief += `\n\nRespond with a JSON object satisfying the ${spec.contract} contract.`;
        }
      } else if (spec.contract) {
        inputBrief = `${spec.title}\n\nRespond with a JSON object satisfying the ${spec.contract} contract.`;
      }

      if (spec.contract === "text.v1") {
        inputBrief = `[AgentGlue text.v1] Submit complete_task with result encoded as {"text":"your answer"}.\n${inputBrief}`;
      }

      // decision memory: active owner-approved rules travel with the work so
      // every agent honors past decisions without being re-told. rules are
      // additive guidance, never execution logic.
      const memoryRows = await db
        .prepare("SELECT rule FROM memory_rules WHERE workspace_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 8")
        .bind(workspaceId, now())
        .all<{ rule: string }>();
      const rules = (memoryRows.results ?? []).map((r) => r.rule);
      if (rules.length) {
        inputBrief += `\n\nTeam decisions to honor:\n${rules.map((r) => `- ${r}`).join("\n")}`;
      }

      const task = await store.createTask({
        workspaceId,
        title: spec.title.slice(0, 200),
        brief: inputBrief,
        priority: 5,
        createdBy: `mission:${missionId}`,
        assignedTo: choice.agentId,
      });
      await db
        .prepare("UPDATE steps SET status = 'assigned', attempt = ?, agent_id = ?, updated_at = ? WHERE id = ? AND status = 'waiting'")
        .bind(attempt, choice.agentId, now(), row.id)
        .run();
      await db.prepare("INSERT INTO attempts (step_id, number, task_id, state, started_at) VALUES (?, ?, ?, 'assigned', ?)").bind(row.id, attempt, task.id, now()).run();
      await journal(db, workspaceId, row.id, "step.assigned", actor);
      if (mission.status !== "running") {
        await db.prepare("UPDATE missions SET status = 'running', updated_at = ? WHERE id = ?").bind(now(), missionId).run();
      }
    }
  }

  return {
    async createMission(input) {
      const validation = validatePlan(input.spec);
      if (!validation.ok) return { ok: false, errors: validation.errors };
      const missionId = `mi_${randomBytes(12).toString("hex")}`;
      const specJson = JSON.stringify(input.spec);
      const createdAt = now();
      await db
        .prepare("INSERT INTO missions (id, workspace_id, thread_id, goal, origin_connection_id, status, revision, starter, limits_json, deadline, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, 'proposed', 1, ?, ?, NULL, ?, ?)")
        .bind(missionId, input.workspaceId, input.spec.goal, input.originConnectionId ?? null, input.starter ?? null, JSON.stringify(input.spec.limits ?? DEFAULT_LIMITS), createdAt, createdAt)
        .run();
      await db
        .prepare("INSERT INTO plans (mission_id, revision, spec_json, spec_hash, created_at) VALUES (?, 1, ?, ?, ?)")
        .bind(missionId, specJson, hashPayload(specJson), createdAt)
        .run();
      // persist steps and edges in topological order
      const order = topoOrder(input.spec);
      const stepIds = new Map<string, string>();
      for (const key of order) {
        const spec = input.spec.steps.find((s) => s.key === key)!;
        const stepId = `st_${randomBytes(12).toString("hex")}`;
        stepIds.set(key, stepId);
        await db
          .prepare("INSERT INTO steps (id, mission_id, revision, step_key, status, attempt, spec_json, updated_at) VALUES (?, ?, 1, ?, 'waiting', 0, ?, ?)")
          .bind(stepId, missionId, key, JSON.stringify(spec), createdAt)
          .run();
      }
      for (const spec of input.spec.steps) {
        for (const dep of spec.dependsOn) {
          await db.prepare("INSERT INTO edges (parent_id, child_id) VALUES (?, ?)").bind(stepIds.get(dep)!, stepIds.get(spec.key)!).run();
        }
      }
      await journal(db, input.workspaceId, missionId, "mission.created", input.actor);
      return { ok: true, missionId };
    },

    async startMission(input) {
      const mission = await db.prepare("SELECT * FROM missions WHERE id = ? AND workspace_id = ?").bind(input.missionId, input.workspaceId).first<MissionRow>();
      if (!mission) return { ok: false, reason: "mission not found" };
      if (mission.status !== "proposed" && mission.status !== "draft" && mission.status !== "blocked") {
        return { ok: false, reason: `cannot start a mission in ${mission.status}` };
      }
      await db.prepare("UPDATE missions SET status = 'ready', updated_at = ? WHERE id = ?").bind(now(), input.missionId).run();
      await journal(db, input.workspaceId, input.missionId, "mission.started", input.actor);
      await materializeReadySteps(input.workspaceId, input.missionId, input.actor);
      return { ok: true };
    },

    async onTaskCompleted(input) {
      const attempt = await db.prepare("SELECT * FROM attempts WHERE task_id = ?").bind(input.taskId).first<{ step_id: string; number: number; state: string }>();
      if (!attempt) return false;
      if (attempt.state === "accepted" || attempt.state === "cancelled" || attempt.state === "expired") return true; // late result: archive only
      const step = await db.prepare("SELECT * FROM steps WHERE id = ?").bind(attempt.step_id).first<StepRow>();
      if (!step) return true;
      const mission = await db.prepare("SELECT * FROM missions WHERE id = ?").bind(step.mission_id).first<MissionRow>();
      if (!mission) return true;
      const spec = JSON.parse(step.spec_json) as PlanStepSpec;

      // validate the submitted output against the declared contract
      let payload: unknown = null;
      try {
        payload = JSON.parse(input.resultBody);
      } catch {
        const fenced = input.resultBody.match(/```(?:json)?\s*([\s\S]*?)```/);
        if (fenced) {
          try {
            payload = JSON.parse(fenced[1]!);
          } catch {
            payload = null;
          }
        }
      }
      const validation = validateArtifact(spec.contract, payload);

      if (!validation.ok) {
        // one targeted repair request within budget: reassign the same step
        const limits = JSON.parse(mission.limits_json) as { maxAttemptsPerStep: number };
        if (step.attempt < limits.maxAttemptsPerStep) {
          await db.prepare("UPDATE attempts SET state = 'failed', ended_at = ? WHERE step_id = ? AND number = ?").bind(now(), attempt.step_id, attempt.number).run();
          await db
            .prepare("UPDATE steps SET status = 'waiting', reason = ?, lease_generation = lease_generation + 1, updated_at = ? WHERE id = ?")
            .bind(`repair: ${validation.reason}`, now(), step.id)
            .run();
          await journal(db, input.workspaceId, step.id, "step.repair_requested", input.actor);
          await materializeReadySteps(input.workspaceId, mission.id, input.actor);
        } else {
          await db.prepare("UPDATE attempts SET state = 'failed', ended_at = ? WHERE step_id = ? AND number = ?").bind(now(), attempt.step_id, attempt.number).run();
          await db.prepare("UPDATE steps SET status = 'failed', reason = ?, updated_at = ? WHERE id = ?").bind(validation.reason ?? "validation failed", now(), step.id).run();
          await db.prepare("UPDATE missions SET status = 'failed', updated_at = ? WHERE id = ?").bind(now(), mission.id).run();
          await journal(db, input.workspaceId, step.id, "step.failed", input.actor);
        }
        return true;
      }

      // accept the artifact as a new immutable version of its logical key
      const artifactId = `ar_${randomBytes(12).toString("hex")}`;
      const latest = await db
        .prepare("SELECT MAX(version) as v FROM artifacts WHERE mission_id = ? AND logical_key = ?")
        .bind(mission.id, spec.output)
        .first<{ v: number | null }>();
      const version = (latest?.v ?? 0) + 1;
      const inline = JSON.stringify(payload);
      await db
        .prepare("INSERT INTO artifacts (id, mission_id, step_id, logical_key, version, content_type, digest, inline_json, producer_id, created_at) VALUES (?, ?, ?, ?, ?, 'application/json', ?, ?, ?, ?)")
        .bind(artifactId, mission.id, step.id, spec.output, version, hashPayload(inline), inline.slice(0, 32768), step.agent_id, now())
        .run();
      await db.prepare("UPDATE attempts SET state = 'accepted', ended_at = ? WHERE step_id = ? AND number = ?").bind(now(), attempt.step_id, attempt.number).run();
      await db.prepare("UPDATE steps SET status = 'accepted', output_id = ?, updated_at = ? WHERE id = ?").bind(artifactId, now(), step.id).run();
      await journal(db, input.workspaceId, step.id, "step.accepted", input.actor);

      // mission completes when every step is accepted or the review gate is the only remainder
      await materializeReadySteps(input.workspaceId, mission.id, input.actor);
      const remaining = await db
        .prepare("SELECT COUNT(*) as n FROM steps WHERE mission_id = ? AND revision = ? AND status NOT IN ('accepted', 'submitted', 'cancelled', 'superseded')")
        .bind(mission.id, mission.revision)
        .first<{ n: number }>();
      const reviewGate = await db
        .prepare("SELECT COUNT(*) as n FROM steps WHERE mission_id = ? AND revision = ? AND status = 'awaiting_review'")
        .bind(mission.id, mission.revision)
        .first<{ n: number }>();
      if ((remaining?.n ?? 0) === 0) {
        await db.prepare("UPDATE missions SET status = 'accepted', updated_at = ? WHERE id = ?").bind(now(), mission.id).run();
        await journal(db, input.workspaceId, mission.id, "mission.accepted", input.actor);
        const { emitMissionEvent } = await import("../auth/instrument.js");
        await emitMissionEvent(db, input.workspaceId, "mission_completed");
      } else if ((reviewGate?.n ?? 0) > 0) {
        await db.prepare("UPDATE missions SET status = 'awaiting_review', updated_at = ? WHERE id = ?").bind(now(), mission.id).run();
      }
      return true;
    },

    async ownerDecision(input) {
      const mission = await db.prepare("SELECT * FROM missions WHERE id = ? AND workspace_id = ?").bind(input.missionId, input.workspaceId).first<MissionRow>();
      if (!mission) return { ok: false, reason: "mission not found" };
      const step = await db
        .prepare("SELECT * FROM steps WHERE mission_id = ? AND step_key = ? AND revision = ?")
        .bind(input.missionId, input.stepKey, mission.revision)
        .first<StepRow>();
      if (!step) return { ok: false, reason: "step not found" };
      if (step.status !== "awaiting_review") return { ok: false, reason: `step is ${step.status}, not awaiting review` };
      if (input.approved) {
        const artifactId = `ar_${randomBytes(12).toString("hex")}`;
        const inline = JSON.stringify({ decision: "approved", note: input.note ?? null, at: now() });
        await db
          .prepare("INSERT INTO artifacts (id, mission_id, step_id, logical_key, version, content_type, digest, inline_json, producer_id, created_at) VALUES (?, ?, ?, 'decision.v1', 1, 'application/json', ?, ?, 'owner', ?)")
          .bind(artifactId, mission.id, step.id, hashPayload(inline), inline, now())
          .run();
        await db.prepare("UPDATE steps SET status = 'accepted', output_id = ?, updated_at = ? WHERE id = ?").bind(artifactId, now(), step.id).run();
        await journal(db, input.workspaceId, step.id, "step.owner_approved", input.actor);
        await db.prepare("UPDATE missions SET status = 'accepted', updated_at = ? WHERE id = ?").bind(now(), mission.id).run();
        await journal(db, input.workspaceId, mission.id, "mission.accepted", input.actor);
        const { emitMissionEvent } = await import("../auth/instrument.js");
        await emitMissionEvent(db, input.workspaceId, "mission_completed");
      } else {
        await db.prepare("UPDATE steps SET status = 'failed', reason = ?, updated_at = ? WHERE id = ?").bind(input.note ?? "rejected by owner", now(), step.id).run();
        await db.prepare("UPDATE missions SET status = 'failed', updated_at = ? WHERE id = ?").bind(now(), mission.id).run();
        await journal(db, input.workspaceId, mission.id, "mission.rejected", input.actor);
      }
      return { ok: true };
    },

    async getMission(workspaceId, missionId) {
      const mission = await db.prepare("SELECT * FROM missions WHERE id = ? AND workspace_id = ?").bind(missionId, workspaceId).first<MissionRow>();
      if (!mission) return null;
      const steps = await db.prepare("SELECT * FROM steps WHERE mission_id = ? AND revision = ? ORDER BY step_key ASC").bind(missionId, mission.revision).all<StepRow>();
      return {
        mission,
        steps: (steps.results ?? []).map((row) => ({ ...row, spec: JSON.parse(row.spec_json) as PlanStepSpec })),
      };
    },

    async listMissions(workspaceId) {
      const rows = await db.prepare("SELECT * FROM missions WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100").bind(workspaceId).all<MissionRow>();
      return rows.results ?? [];
    },

    async rerunMission(input) {
      const mission = await db.prepare("SELECT * FROM missions WHERE id = ? AND workspace_id = ?").bind(input.missionId, input.workspaceId).first<MissionRow>();
      if (!mission) return { ok: false, reason: "mission not found" };
      // mid-run reruns are the spec scenario: the owner rejects one row while
      // later work is still going. in-flight tasks for affected steps get
      // cancelled honestly below; unaffected work is never interrupted.
      const rows = await db.prepare("SELECT * FROM steps WHERE mission_id = ? AND revision = ?").bind(mission.id, mission.revision).all<StepRow>();
      const steps = rows.results ?? [];
      if (steps.length === 0) return { ok: false, reason: "this mission has no steps" };

      // staleness traversal: the changed step plus everything downstream of
      // it through recorded edges reruns; the rest is reused byte for byte
      const specs = steps.map((row) => ({ key: row.step_key, spec: JSON.parse(row.spec_json) as PlanStepSpec, row }));
      const downstream = new Set<string>();
      if (input.changedStepKey) {
        if (!specs.some((sp) => sp.key === input.changedStepKey)) return { ok: false, reason: `no step named ${input.changedStepKey}` };
        downstream.add(input.changedStepKey);
        let grew = true;
        while (grew) {
          grew = false;
          for (const sp of specs) {
            if (downstream.has(sp.key)) continue;
            if ((sp.spec.dependsOn ?? []).some((dep) => downstream.has(dep))) {
              downstream.add(sp.key);
              grew = true;
            }
          }
        }
      } else {
        // no specific change: everything reruns, nothing is reused
        for (const sp of specs) downstream.add(sp.key);
      }

      const newRevision = mission.revision + 1;
      const nowIso = now();
      const stepIds = new Map<string, string>();
      let reused = 0;
      for (const sp of specs) {
        const stepId = `st_${randomBytes(12).toString("hex")}`;
        stepIds.set(sp.key, stepId);
        const stale = downstream.has(sp.key);
        const carryAccepted = !stale && sp.row.status === "accepted";
        if (carryAccepted) reused += 1;
        await db
          .prepare("INSERT INTO steps (id, mission_id, revision, step_key, status, attempt, spec_json, output_id, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(
            stepId,
            mission.id,
            newRevision,
            sp.key,
            carryAccepted ? "accepted" : "waiting",
            0,
            sp.row.spec_json,
            carryAccepted ? sp.row.output_id : null,
            stale ? `rerun: ${input.changedStepKey ?? "full"} changed` : null,
            nowIso,
          )
          .run();
      }
      // copy the edge structure onto the new revision's step ids
      const oldIds = new Map(specs.map((sp) => [sp.row.id, sp.key]));
      const edgeRows = await db
        .prepare(`SELECT parent_id, child_id FROM edges WHERE parent_id IN (${specs.map(() => "?").join(",")})`)
        .bind(...specs.map((sp) => sp.row.id))
        .all<{ parent_id: string; child_id: string }>();
      for (const edge of edgeRows.results ?? []) {
        const parentKey = oldIds.get(edge.parent_id);
        const childKey = oldIds.get(edge.child_id);
        if (parentKey && childKey) {
          await db.prepare("INSERT INTO edges (parent_id, child_id) VALUES (?, ?)").bind(stepIds.get(parentKey)!, stepIds.get(childKey)!).run();
        }
      }
      // cancel in-flight tasks for affected steps only. a cancelled task can
      // never be completed, so a stale result from the old revision cannot
      // land in the new one.
      const affectedKeys = [...downstream];
      for (const sp of specs) {
        if (!affectedKeys.includes(sp.key)) continue;
        const attempts = await db.prepare("SELECT task_id FROM attempts WHERE step_id = ? AND task_id IS NOT NULL").bind(sp.row.id).all<{ task_id: string }>();
        for (const attempt of attempts.results ?? []) {
          await db
            .prepare("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ? AND status NOT IN ('done', 'cancelled')")
            .bind(nowIso, attempt.task_id)
            .run();
        }
      }
      // supersede the old revision's unfinished steps so stale tasks never land
      await db
        .prepare("UPDATE steps SET status = 'superseded', updated_at = ? WHERE mission_id = ? AND revision = ? AND status NOT IN ('accepted', 'cancelled')")
        .bind(nowIso, mission.id, mission.revision)
        .run();
      await db.prepare("UPDATE missions SET revision = ?, status = 'running', updated_at = ? WHERE id = ?").bind(newRevision, nowIso, mission.id).run();
      await journal(db, input.workspaceId, mission.id, "mission.rerun", input.actor);
      await materializeReadySteps(input.workspaceId, mission.id, input.actor);
      return { ok: true, reused, rerunning: downstream.size };
    },
  };
}
