// v2 owner-facing API. v1 routes stay untouched beside it. Everything under
// /api/v2/workspaces/:wid requires workspace authorization: for now the v1
// owner key (existing bearer keeps working), joined later by hosted owner
// sessions in ticket 04A. Responses are projections: no raw callback URLs,
// credentials, OAuth subjects or token material ever leave this layer.

import { Hono } from "hono";
import { z } from "zod";
import { HubError, type Store, type Workspace } from "@agentglue/shared";
import type { ConnectionStore } from "../connections/store.js";
import { workspaceConnectionStatus } from "../connections/status.js";
import { createProbe, projectProbe } from "../connections/probes.js";

function parseWith<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw HubError.validation(issues);
  }
  return parsed.data;
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw HubError.validation("request body must be valid JSON");
  }
}

export interface V2ApiDeps {
  store: Store;
  connections: ConnectionStore;
  requireOwnerWorkspace: (workspaceId: string, authorization: string | undefined) => Promise<Workspace>;
  insertTicket: (row: { hash: string; workspace_id: string; session_ref: string; expires_at: string }) => Promise<void>;
  missions?: import("../missions/reducer.js").MissionStore;
  routines?: import("../missions/routines.js").RoutineStore;
  memory?: import("../missions/routines.js").MemoryStore;
  db?: D1Database;
  bridgePair?: (input: { code: string; device: { hostname?: string; platform?: string } }) => Promise<{ ok: boolean; token?: string; agentId?: string; deviceId?: string; reason?: string }>;
  bridgeRevoke?: (input: { token: string; deviceId: string }) => Promise<{ ok: boolean; reason?: string }>;
}

const createProbeSchema = z
  .object({
    fromConnectionId: z.string().min(1),
    toConnectionId: z.string().min(1),
    direction: z.enum(["forward", "reverse"]).default("forward"),
  })
  .strict();

export function createV2Api(deps: V2ApiDeps) {
  const app = new Hono();

  app.onError((error) => {
    if (!(error instanceof HubError)) console.error("v2 internal error:", error instanceof Error ? error.message : String(error), error instanceof Error ? error.stack : "");
    const err = error instanceof HubError ? error : new HubError("internal", "internal error", 500);
    return new Response(JSON.stringify({ error: { code: err.code, message: err.message } }), {
      status: err.status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  });

  async function ownerWorkspace(c: { req: { param: (k: string) => string; header: (k: string) => string | undefined } }): Promise<Workspace> {
    const wid = c.req.param("wid");
    return deps.requireOwnerWorkspace(wid, c.req.header("authorization"));
  }

  // Read-only connection status: who exists, how work reaches them, on what
  // evidence. Triggers the one-time deterministic legacy backfill, so
  // existing identities appear without recreation.
  app.get("/workspaces/:wid/connections", async (c) => {
    const workspace = await ownerWorkspace(c);
    const projections = await workspaceConnectionStatus(deps.store, deps.connections, workspace.id);
    return c.json({ connections: projections });
  });

  app.post("/workspaces/:wid/probes", async (c) => {
    const workspace = await ownerWorkspace(c);
    const input = parseWith(createProbeSchema, await readJson(c.req.raw));
    const rows = await deps.connections.listByWorkspace(workspace.id);
    const from = rows.find((r) => r.id === input.fromConnectionId);
    const to = rows.find((r) => r.id === input.toConnectionId);
    if (!from || !to) throw HubError.validation("both connections must belong to this workspace");
    if (from.id === to.id) throw HubError.validation("a probe needs two distinct connections");
    const { probe } = await createProbe(deps.connections, workspace.id, from.id, to.id);
    return c.json({ probeId: probe.id, deadline: probe.expires_at, nextAction: "Have the initiator call test_handoff with phase start" }, 202);
  });

  // Agent-facing: issue a single-use 30-second socket ticket. The agent
  // authenticates with its own bearer token, never the owner key. Only the
  // ticket hash is stored, bound to workspace, connection and generation.
  app.post("/agent/socket-ticket", async (c) => {
    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const token = match?.[1]?.trim();
    if (!token) throw HubError.unauthorized();
    const agent = await deps.store.getAgentByToken(token);
    if (!agent) throw HubError.unauthorized();
    // a paused or revoked helper must not mint fresh socket tickets even if
    // its credential somehow still resolves; rotation is the primary kill
    // switch and this is the second fence.
    if (agent.status !== "active") throw HubError.agentPaused();
    // the lazy backfill guarantees every agent has a connection row, created
    // agents included, without recreating identities
    await deps.connections.backfillLegacyConnections(agent.workspaceId);
    const connections = await deps.connections.listByAgent(agent.id);
    const connection = connections.find((row) => row.state !== "revoked") ?? connections[0];
    if (!connection) throw HubError.validation("this agent has no connection record yet");

    const { newTicket, hashTicket } = await import("../delivery/agentSocket.js");
    const ticket = newTicket();
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    await deps.insertTicket({
      hash: hashTicket(ticket),
      workspace_id: agent.workspaceId,
      session_ref: `agent:${agent.id}:conn:${connection.id}:gen:${connection.generation}`,
      expires_at: expiresAt,
    });
    return c.json({ ticket, expiresAt, socketUrl: `/agent/v1?ticket=${ticket}` }, 201);
  });

  app.get("/workspaces/:wid/probes/:id", async (c) => {
    const workspace = await ownerWorkspace(c);
    const row = await deps.connections.getProbe(c.req.param("id"));
    if (!row || row.workspace_id !== workspace.id) throw HubError.notFound("probe");
    return c.json(projectProbe(row));
  });

  
  // --- missions ---------------------------------------------------------------

  const createMissionSchema = z
    .object({
      goal: z.string().min(1).max(2000),
      starter: z.enum(["draft-review", "ask-return", "research-review", "build-check", "launch-readiness"]).optional(),
      assigneeAgentId: z.string().optional(),
      reviewerAgentId: z.string().optional(),
    })
    .strict();

  app.post("/workspaces/:wid/missions", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.missions) throw new HubError("internal", "missions are not enabled on this hub", 503);
    const input = parseWith(createMissionSchema, await readJson(c.req.raw));
    if (input.starter === "draft-review") {
      const active = new Set((await deps.store.listAgents(workspace.id)).filter((agent) => agent.status === "active").map((agent) => agent.id));
      if (!input.assigneeAgentId || !input.reviewerAgentId || input.assigneeAgentId === input.reviewerAgentId ||
          !active.has(input.assigneeAgentId) || !active.has(input.reviewerAgentId)) {
        throw HubError.validation("Choose two different active agents from this workspace.");
      }
    }
    const { starterPlan } = await import("../missions/planner.js");
    const spec = starterPlan(input.starter ?? "research-review", {
      goal: input.goal,
      assigneeAgentId: input.assigneeAgentId ?? null,
      reviewerAgentId: input.reviewerAgentId ?? null,
    });
    const created = await deps.missions.createMission({
      workspaceId: workspace.id,
      goal: input.goal,
      spec,
      starter: input.starter ?? "research-review",
      actor: "owner",
    });
    if (!created.ok) throw HubError.validation(created.errors.map((e) => `${e.field}: ${e.message}`).join("; "));
    const { emitMissionEvent } = await import("../auth/instrument.js");
    await emitMissionEvent(deps.db!, workspace.id, "mission_created");
    return c.json({ mission: { id: created.missionId, status: "proposed" }, planPreview: spec }, 201);
  });

  app.get("/workspaces/:wid/missions", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.missions) throw new HubError("internal", "missions are not enabled on this hub", 503);
    const rows = await deps.missions.listMissions(workspace.id);
    return c.json({
      missions: rows.map((row) => ({
        id: row.id,
        goal: row.goal,
        status: row.status,
        revision: row.revision,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    });
  });

  app.get("/workspaces/:wid/missions/:mid", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.missions) throw new HubError("internal", "missions are not enabled on this hub", 503);
    const detail = await deps.missions.getMission(workspace.id, c.req.param("mid"));
    if (!detail) throw HubError.notFound("mission");
    return c.json({
      mission: {
        id: detail.mission.id,
        goal: detail.mission.goal,
        status: detail.mission.status,
        revision: detail.mission.revision,
        createdAt: detail.mission.created_at,
        updatedAt: detail.mission.updated_at,
      },
      steps: detail.steps.map((step) => ({
        key: step.step_key,
        title: step.spec.title,
        status: step.status,
        attempt: step.attempt,
        policy: step.spec.policy,
        output: step.spec.output,
        reason: step.reason,
        outputId: step.output_id,
      })),
    });
  });

  app.post("/workspaces/:wid/missions/:mid/start", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.missions) throw new HubError("internal", "missions are not enabled on this hub", 503);
    const result = await deps.missions.startMission({ workspaceId: workspace.id, missionId: c.req.param("mid"), actor: "owner" });
    if (!result.ok) throw new HubError("conflict", result.reason ?? "cannot start", 409);
    return c.json({ ok: true });
  });

  app.post("/workspaces/:wid/missions/:mid/rerun", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.missions) throw new HubError("internal", "missions are not enabled on this hub", 503);
    const body = await readJson(c.req.raw).catch(() => ({}));
    const stepKey = typeof (body as { stepKey?: string })?.stepKey === "string" ? (body as { stepKey: string }).stepKey : undefined;
    const result = await deps.missions.rerunMission({ workspaceId: workspace.id, missionId: c.req.param("mid"), changedStepKey: stepKey, actor: "owner" });
    if (!result.ok) throw new HubError("conflict", result.reason ?? "rerun failed", 409);
    return c.json({ ok: true, reused: result.reused ?? 0, rerunning: result.rerunning ?? 0 });
  });

  const decisionSchema = z
    .object({
      stepKey: z.string().min(1),
      approved: z.boolean(),
      note: z.string().max(2000).optional(),
    })
    .strict();

  app.post("/workspaces/:wid/missions/:mid/decisions", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.missions) throw new HubError("internal", "missions are not enabled on this hub", 503);
    const input = parseWith(decisionSchema, await readJson(c.req.raw));
    const result = await deps.missions.ownerDecision({
      workspaceId: workspace.id,
      missionId: c.req.param("mid"),
      stepKey: input.stepKey,
      approved: input.approved,
      note: input.note,
      actor: "owner",
    });
    if (!result.ok) throw new HubError("conflict", result.reason ?? "decision failed", 409);
    return c.json({ ok: true });
  });

  
  // --- routines, memory, transfer (ticket 09) ----------------------------------

  app.post("/workspaces/:wid/missions/:mid/template", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.routines) throw new HubError("internal", "routines are not enabled on this hub", 503);
    const body = await readJson(c.req.raw).catch(() => ({}));
    const input = (body ?? {}) as { timezone?: string; cadenceMinutes?: number };
    const result = await deps.routines.saveTemplate({
      workspaceId: workspace.id,
      missionId: c.req.param("mid"),
      timezone: typeof input.timezone === "string" ? input.timezone : undefined,
      cadenceMinutes: typeof input.cadenceMinutes === "number" ? input.cadenceMinutes : undefined,
      actor: "owner",
    });
    if (!result.ok) throw new HubError("conflict", result.reason ?? "cannot save template", 409);
    return c.json({ templateId: result.templateId }, 201);
  });

  app.get("/workspaces/:wid/routines", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.routines) throw new HubError("internal", "routines are not enabled on this hub", 503);
    const rows = await deps.routines.listTemplates(workspace.id);
    return c.json({
      routines: rows.map((row) => {
        const spec = JSON.parse(row.spec_json) as { goal: string };
        return { id: row.id, goal: spec.goal, nextAt: row.next_at, paused: row.paused === 1, createdAt: row.created_at };
      }),
    });
  });

  app.post("/workspaces/:wid/routines/:tid/run", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.routines) throw new HubError("internal", "routines are not enabled on this hub", 503);
    const result = await deps.routines.runTemplate(workspace.id, c.req.param("tid"), "owner");
    if (!result.ok) throw new HubError("conflict", result.reason ?? "cannot run", 409);
    return c.json({ missionId: result.missionId }, 201);
  });

  app.post("/workspaces/:wid/routines/:tid/pause", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.routines) throw new HubError("internal", "routines are not enabled on this hub", 503);
    const body = await readJson(c.req.raw).catch(() => ({}));
    const paused = typeof (body as { paused?: boolean })?.paused === "boolean" ? (body as { paused: boolean }).paused : true;
    await deps.routines.pauseTemplate(workspace.id, c.req.param("tid"), paused);
    return c.json({ ok: true });
  });

  app.get("/workspaces/:wid/memory", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.memory) throw new HubError("internal", "memory is not enabled on this hub", 503);
    const rows = await deps.memory.activeRules(workspace.id);
    return c.json({
      rules: rows.map((row) => ({ id: row.id, rule: row.rule, scope: row.scope, expiresAt: row.expires_at, createdAt: row.created_at })),
    });
  });

  const memorySchema = z.object({ rule: z.string().min(1).max(1000), scope: z.string().max(120).optional(), expiresAt: z.string().optional() }).strict();
  app.post("/workspaces/:wid/memory", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.memory) throw new HubError("internal", "memory is not enabled on this hub", 503);
    const input = parseWith(memorySchema, await readJson(c.req.raw));
    const id = await deps.memory.addRule({ workspaceId: workspace.id, rule: input.rule, scope: input.scope, expiresAt: input.expiresAt, actor: "owner" });
    return c.json({ id }, 201);
  });

  app.delete("/workspaces/:wid/memory/:rid", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.memory) throw new HubError("internal", "memory is not enabled on this hub", 503);
    await deps.memory.deleteRule(workspace.id, c.req.param("rid"));
    return c.json({ ok: true });
  });

  // preview comes first: the owner sees goal, accepted outputs and remaining
  // work before anything moves. approval is the POST with a destination.
  app.get("/workspaces/:wid/missions/:mid/transfer", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.missions) throw new HubError("internal", "missions are not enabled on this hub", 503);
    const detail = await deps.missions.getMission(workspace.id, c.req.param("mid"));
    if (!detail) throw new HubError("not_found", "mission not found", 404);
    const accepted = detail.steps.filter((s) => s.status === "accepted" && s.output_id);
    const remaining = detail.steps.filter((s) => !["accepted", "cancelled"].includes(s.status)).map((s) => s.step_key);
    return c.json({
      goal: detail.mission.goal,
      acceptedOutputs: accepted.map((s) => ({ stepKey: s.step_key, outputId: s.output_id })),
      remaining,
    });
  });

  const transferSchema = z.object({ destinationAgentId: z.string().min(1) }).strict();
  app.post("/workspaces/:wid/missions/:mid/transfer", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.missions) throw new HubError("internal", "missions are not enabled on this hub", 503);
    const input = parseWith(transferSchema, await readJson(c.req.raw));
    const destination = await deps.store.getAgent(input.destinationAgentId);
    if (!destination || destination.workspaceId !== workspace.id) throw new HubError("not_found", "destination agent not found in this workspace", 404);
    const { buildTransferPacket, deliverTransferPacket } = await import("../missions/routines.js");
    const result = await buildTransferPacket(deps.db!, deps.missions, { workspaceId: workspace.id, missionId: c.req.param("mid"), actor: "owner" });
    if (!result.ok) throw new HubError("conflict", result.reason ?? "cannot transfer", 409);
    // the packet becomes real work for the destination agent: scoped context
    // as a brief, claimable through the ordinary exactly-once path. the
    // original reply route is untouched until the owner changes it.
    const delivered = await deliverTransferPacket(deps.db!, deps.store, {
      workspaceId: workspace.id,
      packetId: result.packetId!,
      destinationAgentId: input.destinationAgentId,
    });
    if (!delivered.ok) throw new HubError("conflict", delivered.reason ?? "delivery failed", 409);
    return c.json({ packetId: result.packetId, taskId: delivered.taskId }, 201);
  });

  
  // landing beacon: anonymous, no cookies, no IPs. the visitor id is a
  // random localStorage token the browser mints; the hub never sees who the
  // person is unless they later sign up, and even then the events stay
  // unlinked by design. funnel attribution uses aggregate counts only.
  app.post("/analytics/landing", async (c) => {
    const body = (await readJson(c.req.raw).catch(() => ({}))) as { visitorId?: string; ref?: string; utm?: Record<string, string> };
    const visitorId = typeof body.visitorId === "string" && body.visitorId.length <= 64 ? body.visitorId : null;
    if (!visitorId) return c.json({ ok: true });
    const utm: Record<string, string> = {};
    for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]) {
      const value = body.utm?.[key];
      if (typeof value === "string" && value.length <= 200) utm[key] = value;
    }
    if (!deps.db) return c.json({ ok: true });
    const { emitAnalytics } = await import("../auth/analytics.js");
    await emitAnalytics(deps.db, {
      event: "landing_visit",
      visitorId,
      meta: { ref: typeof body.ref === "string" ? body.ref.slice(0, 500) : null, utm: Object.keys(utm).length ? utm : null },
    });
    return c.json({ ok: true });
  });

  // public recipe registry: what each platform integration honestly supports
  app.get("/recipes", async (c) => {
    const { RECIPES } = await import("@agentglue/protocol");
    return c.json({ recipes: RECIPES });
  });

  
  // --- bridge devices (ticket 07) ----------------------------------------------

  // the pairing code exchange for local devices. one-time codes only; the
  // response token is device-bound and revocable.
  app.post("/bridge/pair", async (c) => {
    const body = (await readJson(c.req.raw).catch(() => null)) as { code?: string; device?: { hostname?: string; platform?: string } } | null;
    if (!body?.code) throw HubError.validation("pairing code required");
    if (!deps.bridgePair) throw new HubError("internal", "bridge pairing is not enabled on this hub", 503);
    const result = await deps.bridgePair({ code: body.code, device: body.device ?? {} });
    if (!result.ok) throw new HubError("unauthorized", result.reason ?? "pairing failed", 401);
    return c.json({ token: result.token, agentId: result.agentId, deviceId: result.deviceId }, 201);
  });

  // owner-side device management: devices are the owner's to see and revoke.
  // revoke uses the same enforcement as device-initiated uninstall: rotation
  // plus pause, immediate and irreversible for that credential.
  app.get("/workspaces/:wid/devices", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.db) throw new HubError("internal", "devices are not enabled on this hub", 503);
    const rows = await deps.db
      .prepare("SELECT d.id, d.agent_id, d.identity_json, d.created_at, d.revoked_at, a.name FROM bridge_devices d JOIN agents a ON a.id = d.agent_id WHERE d.workspace_id = ? ORDER BY d.created_at DESC")
      .bind(workspace.id)
      .all<{ id: string; agent_id: string; identity_json: string; created_at: string; revoked_at: string | null; name: string }>();
    return c.json({
      devices: (rows.results ?? []).map((row) => {
        let hostname = row.name;
        try {
          const identity = JSON.parse(row.identity_json) as { hostname?: string };
          if (identity.hostname) hostname = identity.hostname;
        } catch {
          // identity is best-effort metadata
        }
        return { id: row.id, agentId: row.agent_id, hostname, pairedAt: row.created_at, revokedAt: row.revoked_at };
      }),
    });
  });

  app.post("/workspaces/:wid/devices/:did/revoke", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.db) throw new HubError("internal", "devices are not enabled on this hub", 503);
    const device = await deps.db.prepare("SELECT * FROM bridge_devices WHERE id = ? AND workspace_id = ?").bind(c.req.param("did"), workspace.id).first<{ id: string; agent_id: string; revoked_at: string | null }>();
    if (!device) throw HubError.notFound("device");
    if (!device.revoked_at) {
      await deps.db.prepare("UPDATE bridge_devices SET revoked_at = ? WHERE id = ?").bind(new Date().toISOString(), device.id).run();
      if (deps.store.rotateAgentToken) await deps.store.rotateAgentToken(device.agent_id).catch(() => null);
      await deps.store.updateAgent(device.agent_id, { status: "paused" });
    }
    return c.json({ ok: true });
  });

  app.post("/bridge/revoke", async (c) => {
    if (!deps.bridgeRevoke) throw new HubError("internal", "bridge revoke is not enabled on this hub", 503);
    const auth = c.req.header("authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const body = (await readJson(c.req.raw).catch(() => ({}))) as { deviceId?: string };
    const result = await deps.bridgeRevoke({ token, deviceId: body.deviceId ?? "" });
    if (!result.ok) throw new HubError("unauthorized", result.reason ?? "revoke failed", 401);
    return c.json({ ok: true });
  });

  
  // artifact read: the owner sees the validated output content that agents
  // produced. explicit version ids only, never guessed latest.
  app.get("/workspaces/:wid/artifacts/:aid", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.db) throw new HubError("internal", "artifacts are not enabled on this hub", 503);
    const row = await deps.db
      .prepare("SELECT a.id, a.logical_key, a.version, a.content_type, a.inline_json, a.created_at, a.mission_id FROM artifacts a JOIN missions m ON m.id = a.mission_id WHERE a.id = ? AND m.workspace_id = ?")
      .bind(c.req.param("aid"), workspace.id)
      .first<{ id: string; logical_key: string; version: number; content_type: string; inline_json: string | null; created_at: string; mission_id: string }>();
    if (!row) throw HubError.notFound("artifact");
    return c.json({
      artifact: {
        id: row.id,
        logicalKey: row.logical_key,
        version: row.version,
        contentType: row.content_type,
        content: row.inline_json ? JSON.parse(row.inline_json) : null,
        createdAt: row.created_at,
        missionId: row.mission_id,
      },
    });
  });

  
  const preflightSchema = createMissionSchema;
  app.post("/workspaces/:wid/preflight", async (c) => {
    const workspace = await ownerWorkspace(c);
    if (!deps.db) throw new HubError("internal", "preflight is not enabled on this hub", 503);
    const input = parseWith(preflightSchema, await readJson(c.req.raw));
    const { starterPlan } = await import("../missions/planner.js");
    const { preflightMission } = await import("../missions/preflight.js");
    const spec = starterPlan(input.starter ?? "research-review", input);
    const result = await preflightMission(deps.db, deps.store, { workspaceId: workspace.id, spec });
    return c.json(result);
  });

  return app;
}
