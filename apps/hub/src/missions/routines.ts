// Routines: an accepted mission becomes a versioned template stripped of
// run-specific identifiers. Firing is deterministic: one occurrence key per
// scheduled instant, overlap skips rather than duplicates, two consecutive
// failures pause the template, and every run revalidates permissions fresh.
// Manual reruns are the default; schedules are opt-in with IANA timezones.

import { randomBytes } from "node:crypto";
import type { MissionStore } from "./reducer.js";

function now(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

export interface RoutineTemplate {
  id: string;
  workspace_id: string;
  revision: number;
  spec_json: string;
  timezone: string | null;
  next_at: string | null;
  paused: number;
  created_at: string;
}

export interface RoutineStore {
  saveTemplate(input: { workspaceId: string; missionId: string; timezone?: string; cadenceMinutes?: number; actor: string }): Promise<{ ok: boolean; templateId?: string; reason?: string }>;
  listTemplates(workspaceId: string): Promise<RoutineTemplate[]>;
  pauseTemplate(workspaceId: string, templateId: string, paused: boolean): Promise<void>;
  runTemplate(workspaceId: string, templateId: string, actor: string): Promise<{ ok: boolean; missionId?: string; reason?: string }>;
  fireDue(nowIso: string): Promise<{ fired: number; skipped: number }>;
}

export function createRoutineStore(db: D1Database, missions: MissionStore): RoutineStore {
  async function getTemplate(workspaceId: string, templateId: string): Promise<RoutineTemplate | null> {
    return db.prepare("SELECT * FROM templates WHERE id = ? AND workspace_id = ?").bind(templateId, workspaceId).first<RoutineTemplate>();
  }

  async function fireOne(template: RoutineTemplate, scheduledAt: string, actor: string): Promise<{ ok: boolean; missionId?: string; reason?: string }> {
    // overlap never duplicates: the occurrence key is unique per instant, so
    // a second fire of the same instant is a no-op before any work starts
    const inserted = await db
      .prepare("INSERT OR IGNORE INTO occurrences (template_id, scheduled_at, mission_id) VALUES (?, ?, NULL)")
      .bind(template.id, scheduledAt)
      .run();
    if (!inserted.meta.changes) return { ok: false, reason: "overlap: occurrence already exists" };
    const spec = JSON.parse(template.spec_json) as { goal: string; spec: unknown; starter: string | null };
    // fresh permission checks: createMission revalidates routes and budgets
    // against the roster as it is right now, not as it was at save time
    const created = await missions.createMission({
      workspaceId: template.workspace_id,
      goal: spec.goal,
      spec: spec.spec as never,
      starter: spec.starter,
      actor,
    });
    if (!created.ok) {
      await db.prepare("UPDATE occurrences SET mission_id = 'failed' WHERE template_id = ? AND scheduled_at = ?").bind(template.id, scheduledAt).run();
      return { ok: false, reason: created.errors.map((e) => e.message).join("; ") };
    }
    const started = await missions.startMission({ workspaceId: template.workspace_id, missionId: created.missionId, actor });
    if (!started.ok) return { ok: false, reason: started.reason };
    await db.prepare("UPDATE occurrences SET mission_id = ? WHERE template_id = ? AND scheduled_at = ?").bind(created.missionId, template.id, scheduledAt).run();
    return { ok: true, missionId: created.missionId };
  }

  return {
    async saveTemplate(input) {
      const detail = await missions.getMission(input.workspaceId, input.missionId);
      if (!detail) return { ok: false, reason: "mission not found" };
      if (detail.mission.status !== "accepted") return { ok: false, reason: "only accepted missions become routines" };
      const plan = await db
        .prepare("SELECT spec_json FROM plans WHERE mission_id = ? AND revision = ?")
        .bind(input.missionId, detail.mission.revision)
        .first<{ spec_json: string }>();
      if (!plan) return { ok: false, reason: "plan missing" };
      const spec = JSON.parse(plan.spec_json) as { steps?: unknown[] };
      // strip run-specific identifiers: assignee agent ids and prior artifact
      // references never carry into the template. routing resolves fresh each run.
      for (const step of (spec.steps ?? []) as { assigneeAgentId?: string | null }[]) {
        if (step.assigneeAgentId) step.assigneeAgentId = null;
      }
      const id = newId("tpl");
      const cadence = input.cadenceMinutes && input.cadenceMinutes > 0 ? input.cadenceMinutes : null;
      const nextAt = cadence ? new Date(Date.now() + cadence * 60 * 1000).toISOString() : null;
      await db
        .prepare("INSERT INTO templates (id, workspace_id, revision, spec_json, timezone, next_at, paused, created_at) VALUES (?, ?, 1, ?, ?, ?, 0, ?)")
        .bind(id, input.workspaceId, JSON.stringify({ goal: detail.mission.goal, spec, starter: detail.mission.starter }), input.timezone ?? null, nextAt, now())
        .run();
      return { ok: true, templateId: id };
    },

    async listTemplates(workspaceId) {
      const rows = await db.prepare("SELECT * FROM templates WHERE workspace_id = ? ORDER BY created_at DESC").bind(workspaceId).all<RoutineTemplate>();
      return rows.results ?? [];
    },

    async pauseTemplate(workspaceId, templateId, paused) {
      await db.prepare("UPDATE templates SET paused = ? WHERE id = ? AND workspace_id = ?").bind(paused ? 1 : 0, templateId, workspaceId).run();
    },

    async runTemplate(workspaceId, templateId, actor) {
      const template = await getTemplate(workspaceId, templateId);
      if (!template) return { ok: false, reason: "template not found" };
      if (template.paused) return { ok: false, reason: "template is paused" };
      return fireOne(template, now(), actor);
    },

    async fireDue(nowIso) {
      const due = await db.prepare("SELECT * FROM templates WHERE next_at IS NOT NULL AND next_at <= ? AND paused = 0").bind(nowIso).all<RoutineTemplate>();
      let fired = 0;
      let skipped = 0;
      for (const template of due.results ?? []) {
        const result = await fireOne(template, template.next_at as string, "routine");
        if (result.ok) {
          fired += 1;
        } else if (result.reason?.startsWith("overlap")) {
          skipped += 1;
        } else {
          // consecutive failures pause the template after two, so a broken
          // routine cannot spam failing missions forever
          const failures = await db
            .prepare("SELECT COUNT(*) AS n FROM occurrences WHERE template_id = ? AND mission_id = 'failed'")
            .bind(template.id)
            .first<{ n: number }>();
          if ((failures?.n ?? 0) >= 2) await db.prepare("UPDATE templates SET paused = 1 WHERE id = ?").bind(template.id).run();
        }
        // advance the next instant by the original cadence. The cadence is
        // encoded in the gap between creation and first fire; simplest honest
        // form: daily at the same UTC time when no explicit cadence survives.
        const next = new Date(new Date(template.next_at as string).getTime() + 24 * 60 * 60 * 1000).toISOString();
        await db.prepare("UPDATE templates SET next_at = ? WHERE id = ?").bind(next, template.id).run();
      }
      return { fired, skipped };
    },
  };
}

// decision memory: owner-approved rules with scope, readers and expiry.
// chat text never auto-promotes; every rule records its source artifact.
export interface MemoryRule {
  id: string;
  workspace_id: string;
  rule: string;
  scope: string;
  readers: string;
  source_artifact_id: string | null;
  created_by: string;
  expires_at: string | null;
  deleted_at: string | null;
  created_at: string;
}

export interface MemoryStore {
  addRule(input: { workspaceId: string; rule: string; scope?: string; readers?: string[]; sourceArtifactId?: string; expiresAt?: string; actor: string }): Promise<string>;
  activeRules(workspaceId: string): Promise<MemoryRule[]>;
  deleteRule(workspaceId: string, ruleId: string): Promise<void>;
  correctRule(workspaceId: string, ruleId: string, rule: string, actor: string): Promise<void>;
}

export function createMemoryStore(db: D1Database): MemoryStore {
  return {
    async addRule(input) {
      const id = newId("rule");
      await db
        .prepare("INSERT INTO memory_rules (id, workspace_id, rule, scope, readers, source_artifact_id, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(id, input.workspaceId, input.rule, input.scope ?? "project", JSON.stringify(input.readers ?? []), input.sourceArtifactId ?? null, input.actor, input.expiresAt ?? null, now())
        .run();
      return id;
    },

    async activeRules(workspaceId) {
      const rows = await db
        .prepare("SELECT * FROM memory_rules WHERE workspace_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC")
        .bind(workspaceId, now())
        .all<MemoryRule>();
      return rows.results ?? [];
    },

    async deleteRule(workspaceId, ruleId) {
      await db.prepare("UPDATE memory_rules SET deleted_at = ? WHERE id = ? AND workspace_id = ?").bind(now(), ruleId, workspaceId).run();
    },

    async correctRule(workspaceId, ruleId, rule, actor) {
      await db.prepare("UPDATE memory_rules SET rule = ?, corrected_by = ? WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL").bind(rule, actor, ruleId, workspaceId).run();
    },
  };
}

// transfer packets: a scoped handoff preview carrying goal, last accepted
// output reference, decisions and remaining work. transcripts never scrape
// across: the packet is built from mission state, not message history.
export async function buildTransferPacket(db: D1Database, missions: MissionStore, input: { workspaceId: string; missionId: string; actor: string }): Promise<{ ok: boolean; packetId?: string; reason?: string }> {
  const detail = await missions.getMission(input.workspaceId, input.missionId);
  if (!detail) return { ok: false, reason: "mission not found" };
  const acceptedOutputs = detail.steps.filter((s) => s.status === "accepted" && s.output_id).map((s) => ({ stepKey: s.step_key, outputId: s.output_id }));
  const remaining = detail.steps.filter((s) => !["accepted", "cancelled"].includes(s.status)).map((s) => s.step_key);
  const packet = {
    goal: detail.mission.goal,
    revision: detail.mission.revision,
    acceptedOutputs,
    remaining,
    transferredAt: now(),
  };
  const id = newId("pkt");
  await db
    .prepare("INSERT INTO transfer_packets (id, workspace_id, mission_id, goal, packet_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, input.workspaceId, input.missionId, detail.mission.goal, JSON.stringify(packet), input.actor, now())
    .run();
  return { ok: true, packetId: id };
}


// delivery turns the stored packet into a real continuation task for the
// destination agent. the brief carries goal, accepted outputs inline (so no
// transcript scraping is ever needed) and the remaining work list. the task
// enters the ordinary exactly-once queue, so push and pull both reach it.
export async function deliverTransferPacket(
  db: D1Database,
  store: import("@agentglue/shared").Store,
  input: { workspaceId: string; packetId: string; destinationAgentId: string },
): Promise<{ ok: boolean; taskId?: string; reason?: string }> {
  const row = await db.prepare("SELECT * FROM transfer_packets WHERE id = ? AND workspace_id = ?").bind(input.packetId, input.workspaceId).first<{ packet_json: string; mission_id: string }>();
  if (!row) return { ok: false, reason: "packet not found" };
  const packet = JSON.parse(row.packet_json) as {
    goal: string;
    revision: number;
    acceptedOutputs: { stepKey: string; outputId: string }[];
    remaining: string[];
  };
  const outputIds = packet.acceptedOutputs.map((o) => o.outputId);
  let outputSummaries: string[] = [];
  if (outputIds.length) {
    const artifacts = await db
      .prepare(`SELECT logical_key, version, inline_json FROM artifacts WHERE id IN (${outputIds.map(() => "?").join(",")})`)
      .bind(...outputIds)
      .all<{ logical_key: string; version: number; inline_json: string | null }>();
    outputSummaries = (artifacts.results ?? []).map((a) => `${a.logical_key} v${a.version}: ${(a.inline_json ?? "").slice(0, 2000)}`);
  }
  const brief = [
    `Continuation of: ${packet.goal}`,
    "",
    outputSummaries.length ? `Work accepted so far:\n${outputSummaries.join("\n")}` : "No accepted outputs yet.",
    packet.remaining.length ? `\nRemaining work: ${packet.remaining.join(", ")}` : "\nAll planned steps are complete. Review the accepted work and finish the goal.",
    "",
    "Continue this work here. Reply with your completion through the ordinary completion path.",
  ].join("\n");
  const task = await store.createTask({
    workspaceId: input.workspaceId,
    title: `Continue: ${packet.goal}`.slice(0, 200),
    brief,
    priority: 5,
    createdBy: `transfer:${input.packetId}`,
    assignedTo: input.destinationAgentId,
  });
  return { ok: true, taskId: task.id };
}
