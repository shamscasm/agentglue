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

  return app;
}
