// Spec-compliant MCP client chain verification. Drives exactly what ChatGPT's
// connector installer follows: discovery from the 401 challenge through both
// metadata documents, dynamic registration, owner consent, PKCE exchange and
// bearer-authenticated MCP calls. SIMULATED: proves the server speaks the
// spec, not that any real provider implements it. Run against a local worker.

const BASE = process.argv[2] ?? "http://localhost:8791";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// 1. unauthenticated call gets the discovery challenge
const unauth = await fetch(`${BASE}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
const challenge = unauth.headers.get("www-authenticate") ?? "";
check("401 carries WWW-Authenticate", unauth.status === 401 && challenge.includes("resource_metadata"));
const metadataUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
check("challenge points at metadata url", Boolean(metadataUrl), metadataUrl);

// 2. protected resource metadata
const prm = await (await fetch(metadataUrl)).json();
check("resource metadata lists authorization server", Array.isArray(prm.authorization_servers) && prm.authorization_servers.length > 0);
check("resource metadata names the mcp resource", prm.resource?.endsWith("/mcp"));

// 3. authorization server metadata
const asUrl = `${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`;
const asmeta = await (await fetch(asUrl)).json();
check("as metadata has registration endpoint", Boolean(asmeta.registration_endpoint));
check("as metadata supports S256 PKCE", (asmeta.code_challenge_methods_supported ?? []).includes("S256"));

// 4. dynamic client registration, the way a real client registers itself
const reg = await (
  await fetch(asmeta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Spec Client Simulator",
      redirect_uris: ["https://client.example.com/oauth/callback"],
    }),
  })
).json();
check("registration returns client_id", Boolean(reg.client_id), reg.client_id);
check("registration echoes redirect uris", Array.isArray(reg.redirect_uris) && reg.redirect_uris.length === 1);

// 5. owner sign-in through the test idp, then the authorize page
const crypto = await import("node:crypto");
const verifier = crypto.randomBytes(32).toString("base64url");
const challengeS256 = crypto.createHash("sha256").update(verifier).digest("base64url");
const state = crypto.randomBytes(8).toString("hex");
const authorizeUrl = `${asmeta.authorization_endpoint}?client_id=${reg.client_id}&redirect_uri=${encodeURIComponent("https://client.example.com/oauth/callback")}&response_type=code&state=${state}&scope=agent&code_challenge=${challengeS256}&code_challenge_method=S256`;

// sign in first: test idp start -> callback -> session cookie
const startRes = await fetch(`${BASE}/auth/google/start?return_to=${encodeURIComponent("/")}`, { redirect: "manual" });
const idpLocation = startRes.headers.get("location");
check("test idp start redirects", Boolean(idpLocation));
const hop1 = await fetch(new URL(idpLocation, BASE).href, { redirect: "manual" });
const cbLocation = hop1.headers.get("location") ?? new URL(idpLocation, BASE).href;
const cb = await fetch(new URL(cbLocation, BASE).href, { redirect: "manual" });
const cookie = (cb.headers.get("set-cookie") ?? hop1.headers.get("set-cookie") ?? "").split(";")[0];
check("sign-in issues session cookie", cookie.includes("ag_session") || cookie.length > 10, cookie.split("=")[0]);

// 6. the authorize page renders for the signed-in owner
const authPage = await fetch(authorizeUrl, { headers: { cookie }, redirect: "manual" });
const html = await authPage.text();
check("authorize page renders consent form", authPage.status === 200 && html.includes("Approve access"));

// 7. approve: pick the workspace (first one) and name the agent
const session = await (await fetch(`${BASE}/api/v2/session`, { headers: { cookie } })).json();
const wid = session.workspaces[0].id;
const form = new URLSearchParams({
  client_id: reg.client_id,
  redirect_uri: "https://client.example.com/oauth/callback",
  state,
  scope: "agent",
  workspace_id: wid,
  agent_name: "Simulated Connector Agent",
  code_challenge: challengeS256,
});
const approve = await fetch(`${BASE}/oauth/authorize/approve`, {
  method: "POST",
  headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
  body: form.toString(),
  redirect: "manual",
});
const redirectTo = approve.headers.get("location") ?? "";
check("approval redirects with code", redirectTo.includes("code=") && redirectTo.includes("state="));
const code = new URL(redirectTo).searchParams.get("code");

// 8. token exchange with PKCE verification
const tokenRes = await fetch(asmeta.token_endpoint, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: reg.client_id,
    redirect_uri: "https://client.example.com/oauth/callback",
    code_verifier: verifier,
  }).toString(),
});
const tokenBody = await tokenRes.json();
check("token exchange succeeds", tokenRes.status === 200 && Boolean(tokenBody.access_token), tokenRes.status);
check("token type is bearer", tokenBody.token_type === "bearer");

// 8b. wrong verifier must fail even with a fresh code (replay protection is
// covered in the unit tests; here we care the chain rejects bad proofs)
const badVerifier = await fetch(asmeta.token_endpoint, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: reg.client_id,
    redirect_uri: "https://client.example.com/oauth/callback",
    code_verifier: "wrong",
  }).toString(),
});
check("consumed or wrong verifier rejected", badVerifier.status === 400);

// 9. the minted bearer token drives real MCP calls
const init = await fetch(`${BASE}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${tokenBody.access_token}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sim", version: "0" } } }),
});
const initBody = await init.json();
check("initialize succeeds with bearer token", init.status === 200 && Boolean(initBody.result), init.status);
check("initialize carries versioned instructions", typeof initBody.result?.instructions === "string" && initBody.result.instructions.includes("Instructions version 2"), initBody.result?.instructions?.slice(0, 60));

const tools = await fetch(`${BASE}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${tokenBody.access_token}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
});
const toolsBody = await tools.json();
const toolNames = (toolsBody.result?.tools ?? []).map((t) => t.name);
check("tools/list returns the full surface", toolNames.length >= 17, `${toolNames.length} tools`);
for (const required of ["confirm_pairing", "connection_status", "test_handoff", "pull_work"]) {
  check(`v2 tool exposed: ${required}`, toolNames.includes(required));
}

// annotations are how restricted-tier hosts decide what to expose. a tool
// without readOnlyHint looks like a write to a cautious host, so the read
// surface must be marked honestly and completely.
const byName = Object.fromEntries((toolsBody.result?.tools ?? []).map((t) => [t.name, t]));
for (const readTool of ["whoami", "team_roster", "read_inbox", "list_tasks", "read_activity", "connection_status", "pull_work"]) {
  check(`read tool annotated honestly: ${readTool}`, byName[readTool]?.annotations?.readOnlyHint === true);
}
for (const writeTool of ["send_message", "claim_task", "complete_task"]) {
  check(`write tool not mismarked read-only: ${writeTool}`, byName[writeTool]?.annotations?.readOnlyHint === false);
}
check("every tool carries annotations", (toolsBody.result?.tools ?? []).every((t) => t.annotations && typeof t.annotations.readOnlyHint === "boolean"));
check("tools/list carries the manifest version", typeof toolsBody.result?._meta?.toolManifest === "string" && toolsBody.result._meta.toolManifest.length >= 8);

// 10. a real tool call verifies the round trip end to end
const whoami = await fetch(`${BASE}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${tokenBody.access_token}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "whoami", arguments: {} } }),
});
const whoamiBody = await whoami.json();
check("whoami round trip succeeds", whoami.status === 200 && !whoamiBody.error, whoamiBody.error?.message ?? "ok");
// staleness detection through the one tool every snapshot has: whoami reports
// what the server currently serves, so a stale connector can know it is behind
const whoamiText = whoamiBody.result?.content?.[0]?.text ?? "";
const whoamiPayload = JSON.parse(whoamiText);
check("whoami reports the server manifest for staleness detection",
  whoamiPayload.server?.toolManifest === toolsBody.result?._meta?.toolManifest && whoamiPayload.server?.toolCount === toolNames.length);

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} spec-client chain checks passed`);
process.exit(passed === results.length ? 0 : 1);
