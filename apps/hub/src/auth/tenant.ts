// Tenant middleware. One function decides who may act inside a workspace:
// a signed-in owner with an active membership, or the legacy workspace key
// for self-hosted and unmigrated rows. Everything else gets the same
// featureless denial: no authentication at all is 401, and authenticated
// callers without membership see 404 exactly as if the workspace did not
// exist, so foreign resources are indistinguishable from missing ones.

import { HubError, type Store, type Workspace } from "@agentglue/shared";
import { sessionTokenFromRequest, verifyOwnerSession } from "./sessions.js";

export type ActorKind = "owner_session" | "legacy_key";

export interface WorkspaceContext {
  workspace: Workspace;
  actor: { kind: ActorKind; ownerId: string | null };
}

export async function requireWorkspaceContext(
  db: D1Database,
  store: Store,
  request: Request,
  workspaceId: string,
): Promise<WorkspaceContext> {
  const workspace = await store.getWorkspace(workspaceId);

  // session path: verified owner plus active membership
  const token = sessionTokenFromRequest(request);
  if (token) {
    const session = await verifyOwnerSession(db, token);
    if (session) {
      if (!workspace) throw HubError.notFound("workspace");
      const membership = await db
        .prepare("SELECT 1 as ok FROM memberships WHERE owner_id = ? AND workspace_id = ? AND status = 'active'")
        .bind(session.ownerId, workspaceId)
        .first();
      // distinct 404: members of other tenants cannot tell this workspace
      // exists at all
      if (!membership) throw HubError.notFound("workspace");
      return { workspace, actor: { kind: "owner_session", ownerId: session.ownerId } };
    }
  }

  // legacy key path: unmigrated and self-hosted rows
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const key = match?.[1]?.trim();
  if (key) {
    if (!workspace) throw HubError.notFound("workspace");
    if (await store.verifyOwnerKey(workspaceId, key)) {
      return { workspace, actor: { kind: "legacy_key", ownerId: null } };
    }
    // a wrong key proves nothing about the workspace either way
    throw HubError.unauthorized();
  }

  throw HubError.unauthorized();
}
