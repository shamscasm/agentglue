// Populated v1 fixture: builds a realistic pre-v2 workspace through the real
// application routes (never direct SQL), so migration and compatibility tests
// exercise the shapes production actually contains. Usage:
//   node examples/harness/fixtures/v1-populated.mjs <baseUrl>
// Prints a JSON object with ids and secrets needed by later assertions.
// The fixture is throwaway test data on local/test workers only.

const baseUrl = (process.argv[2] || "http://localhost:8788").replace(/\/+$/, "");
const host = new URL(baseUrl).host;
if (!/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/.test(host) && !host.endsWith(".localhost")) {
  console.error(`refusing to seed fixture on non-local host ${host}`);
  process.exit(2);
}

async function rest(method, path, { ownerKey, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (ownerKey) headers.authorization = `Bearer ${ownerKey}`;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try { json = text === "" ? undefined : JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${JSON.stringify(json).slice(0, 200)}`);
  return json;
}

async function rpc(mcpUrl, method, params, id) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: id ?? 1, method, params }),
  });
  const text = await res.text();
  let body;
  try {
    if (text.includes("\ndata:") || text.startsWith("event:")) {
      const line = text.split("\n").find((l) => l.startsWith("data:"));
      body = line ? JSON.parse(line.slice(5)) : null;
    } else body = text ? JSON.parse(text) : null;
  } catch { throw new Error(`rpc ${method} parse failure: ${text.slice(0, 150)}`); }
  if (body?.error) throw new Error(`rpc ${method} error: ${body.error.message}`);
  return body?.result;
}

const stamp = Date.now().toString(36);
const ws = await rest("POST", "/api/workspaces", { body: { name: `v1-fixture-${stamp}`, mode: "lead" } });
const ownerKey = ws.ownerKey;
const wid = ws.workspace.id;

const mkAgent = async (name, platform, role) => {
  const r = await rest("POST", `/api/workspaces/${wid}/agents`, {
    ownerKey,
    body: { name, platform, role, wake: { kind: "poll" } },
  });
  return r.mcpUrl ? { ...r.agent, mcpUrl: r.mcpUrl } : { ...r.agent, mcpUrl: r.agent?.mcpUrl };
};
const lead = await mkAgent("fixturelead", "openai", "lead");
const member = await mkAgent("fixturemember", "muse", "member");

// drive real MCP traffic so threads, tasks, activity and cursors exist
for (const url of [lead.mcpUrl, member.mcpUrl]) {
  await rpc(url, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "0" } });
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
}
const tool = (url, name, args) => rpc(url, "tools/call", { name, arguments: args }, Math.floor(Math.random() * 1e9));
const msg = await tool(lead.mcpUrl, "send_message", { to: "fixturemember", subject: "fixture thread", body: "historical kickoff" });
const delegation = await tool(lead.mcpUrl, "delegate_task", { to: "fixturemember", title: "fixture historical task", brief: "completed before migration" });
await tool(member.mcpUrl, "read_inbox", {});
await tool(member.mcpUrl, "claim_task", { taskId: delegation.structuredContent?.task?.id ?? delegation.content?.[0]?.text?.match(/task_[a-f0-9]+/)?.[0] });
const taskId = delegation.structuredContent?.task?.id;
if (taskId) {
  try { await tool(member.mcpUrl, "claim_task", { taskId }); } catch {}
  try { await tool(member.mcpUrl, "complete_task", { taskId, summary: "fixture done" }); } catch {}
}
await tool(lead.mcpUrl, "log_activity", { kind: "note", summary: "fixture activity entry" });

const out = {
  workspaceId: wid,
  ownerKey,
  slug: ws.workspace.slug,
  lead: { id: lead.id, name: "fixturelead", mcpUrl: lead.mcpUrl },
  member: { id: member.id, name: "fixturemember", mcpUrl: member.mcpUrl },
  seededAt: new Date().toISOString(),
};
console.log(JSON.stringify(out, null, 2));
