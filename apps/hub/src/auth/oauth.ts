// OAuth-lite: the authorization server MCP clients use to obtain scoped
// agent tokens. A completely new agent has no credentials, so its client
// registers itself, opens the authorization page, the signed-in owner
// approves a workspace and the client exchanges the resulting code for an
// agent access token. A pairing code alone never grants anything; this flow
// is what grants it.

import { createHash, randomBytes } from "node:crypto";

function hashSecret(value: string): string {
  return createHash("sha256").update(`agoat:${value}`).digest("hex");
}

export function newOAuthCode(): string {
  return `agc_${randomBytes(24).toString("hex")}`;
}

const CODE_TTL_MS = 90 * 1000;

// --- dynamic client registration (minimal RFC 7591) -------------------------

export async function registerClient(db: D1Database, input: { clientName?: string; redirectUris?: string[] }): Promise<{ client_id: string; client_name: string; redirect_uris: string[] }> {
  const id = `agcli_${randomBytes(12).toString("hex")}`;
  const redirectUris = (input.redirectUris ?? []).filter((u) => {
    try {
      const url = new URL(u);
      // loopback or https only, never plaintext remote redirects
      return url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
    } catch {
      return false;
    }
  });
  await db
    .prepare("INSERT INTO oauth_clients (id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, input.clientName ?? "", JSON.stringify(redirectUris), new Date().toISOString())
    .run();
  return { client_id: id, client_name: input.clientName ?? "", redirect_uris: redirectUris };
}

// --- authorization ------------------------------------------------------------

export interface AuthorizationRequest {
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  codeChallenge?: string;
}

export function parseAuthorizeRequest(url: URL): AuthorizationRequest | { error: string } {
  const clientId = url.searchParams.get("client_id") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const state = url.searchParams.get("state") ?? "";
  const responseType = url.searchParams.get("response_type") ?? "";
  const scope = url.searchParams.get("scope") ?? "agent";
  const codeChallenge = url.searchParams.get("code_challenge") ?? undefined;
  if (!clientId) return { error: "missing client_id" };
  if (responseType !== "code") return { error: "unsupported response_type" };
  if (!redirectUri) return { error: "missing redirect_uri" };
  return { clientId, redirectUri, state, scope, codeChallenge };
}

export async function validateClientRedirect(db: D1Database, clientId: string, redirectUri: string): Promise<boolean> {
  const row = await db.prepare("SELECT redirect_uris_json FROM oauth_clients WHERE id = ?").bind(clientId).first<{ redirect_uris_json: string }>();
  if (!row) return false;
  try {
    const uris = JSON.parse(row.redirect_uris_json) as string[];
    // exact match only; no prefix matching, no wildcards
    return uris.includes(redirectUri);
  } catch {
    return false;
  }
}

// Issue the authorization code after explicit owner approval. The agent row
// is created at this point: the approval is the moment the owner grants a
// new identity into the workspace.
export async function issueCode(
  db: D1Database,
  input: { clientId: string; ownerId: string; workspaceId: string; agentId: string | null; scopes: string[]; redirectUri: string; codeChallenge?: string },
): Promise<string> {
  const code = newOAuthCode();
  const now = new Date();
  await db
    .prepare(
      "INSERT INTO oauth_codes (hash, client_id, owner_id, workspace_id, agent_id, scopes_json, redirect_uri, code_challenge, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
    )
    .bind(hashSecret(code), input.clientId, input.ownerId, input.workspaceId, input.agentId, JSON.stringify(input.scopes), input.redirectUri, input.codeChallenge ?? null, new Date(now.getTime() + CODE_TTL_MS).toISOString(), now.toISOString())
    .run();
  return code;
}

// Exchange a code for the agent grant. Returns the binding details so the
// caller can mint the agent token in the store layer. Consumed codes, wrong
// clients, wrong redirect URIs and expired codes all fail with the same
// generic error so nothing about the code's shape leaks.
export async function exchangeCode(
  db: D1Database,
  input: { code: string; clientId: string; redirectUri: string; codeVerifier?: string },
): Promise<{ workspaceId: string; agentId: string | null; scopes: string[]; ownerId: string } | null> {
  const now = new Date().toISOString();
  const consumed = await db
    .prepare("UPDATE oauth_codes SET consumed_at = ? WHERE hash = ? AND consumed_at IS NULL AND expires_at > ? AND client_id = ? AND redirect_uri = ?")
    .bind(now, hashSecret(input.code), now, input.clientId, input.redirectUri)
    .run();
  if (consumed.meta.changes !== 1) return null;
  const row = await db
    .prepare("SELECT workspace_id, agent_id, scopes_json, owner_id, code_challenge FROM oauth_codes WHERE hash = ?")
    .bind(hashSecret(input.code))
    .first<{ workspace_id: string; agent_id: string | null; scopes_json: string; owner_id: string; code_challenge: string | null }>();
  if (!row) return null;
  // PKCE: when the code was issued with a challenge the exchange must prove
  // the verifier. S256 only; plain is rejected.
  if (row.code_challenge) {
    if (!input.codeVerifier) return null;
    const verifierHash = createHash("sha256").update(input.codeVerifier).digest("base64url");
    if (verifierHash !== row.code_challenge) return null;
  }
  let scopes: string[] = [];
  try {
    scopes = JSON.parse(row.scopes_json) as string[];
  } catch {
    scopes = [];
  }
  return { workspaceId: row.workspace_id, agentId: row.agent_id, scopes, ownerId: row.owner_id };
}
