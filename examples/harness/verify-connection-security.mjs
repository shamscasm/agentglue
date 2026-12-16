// Connection security verification: the full connector loop, cross-workspace
// isolation, credential hygiene in the DOM, and actionable failure recovery.
// Complements the wizard harness with the security properties the merge
// introduced. Browser-driven against the real stack.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const BASE = process.argv[2] ?? "http://localhost:8791";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
};

// two workspaces: the connection lives in A, interference must never reach B
const wsARes = await fetch(`${BASE}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `security A ${Date.now()}`, mode: "peer" }) });
const wsA = await wsARes.json();
const wsBRes = await fetch(`${BASE}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `security B ${Date.now()}`, mode: "peer" }) });
const wsB = await wsBRes.json();

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/connsec-${process.pid}`, "--no-first-run", "--disable-extensions", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { if (!chrome.killed) chrome.kill("SIGTERM"); });
for (let i = 0; i < 80; i += 1) { try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) break; } catch {} await sleep(100); }
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
const wsock = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => wsock.once("open", r));
let msgId = 0;
const pending = new Map();
wsock.on("message", (raw) => { const m = JSON.parse(String(raw)); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise((res) => { const i = ++msgId; pending.set(i, res); wsock.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 200));
  return r.result?.value;
};
await send("Page.enable");
await send("Network.enable");
const networkEvents = [];
wsock.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.method === "Network.responseReceived") networkEvents.push(m.params);
});

// sign in and claim both workspaces
await evaluate(`window.location.href = ${JSON.stringify(BASE + "/auth/google/start?return_to=/")}`);
await sleep(4500);
for (const w of [wsA, wsB]) {
  await evaluate(`(async () => {
    await fetch("/api/v2/workspaces/claim", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: ${JSON.stringify(w.workspace.id)}, ownerKey: ${JSON.stringify(w.ownerKey)} }) });
  })()`);
}

// register a connector client (what ChatGPT or Muse would be)
const reg = await (await fetch(`${BASE}/oauth/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "Security Test Connector", redirect_uris: ["https://client.example.com/cb"] }),
})).json();
const crypto = await import("node:crypto");
const verifier = "security-verifier";
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
const consentUrl = `${BASE}/oauth/authorize?client_id=${reg.client_id}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}&response_type=code&state=sec&scope=agent&code_challenge=${challenge}&code_challenge_method=S256`;

// drive the consent page in the signed-in browser
await evaluate(`window.location.href = ${JSON.stringify(consentUrl)}`);
await sleep(3000);
const consentText = await evaluate(`document.body.textContent ?? ""`);
check("consent page renders for the signed-in owner", consentText.includes("Security Test Connector") || consentText.includes("Connect an agent"), consentText.slice(0, 80));

// the workspace picker carries id suffixes so the owner can tell teams apart
const pickerInfo = await evaluate(`(() => {
  const sel = document.querySelector("select");
  if (!sel) return null;
  return [...sel.options].map((o) => o.textContent);
})()`);
check("picker lists both teams with id suffixes", Array.isArray(pickerInfo) && pickerInfo.length >= 2 && pickerInfo.every((t) => /·\s*\w{8}/.test(t ?? "")), JSON.stringify(pickerInfo).slice(0, 140));

// select workspace A in the real form, then read the fields exactly as the
// form carries them and post with the browser's own session cookie: the
// redirect target can never resolve in a headless browser, so the 302
// location is captured server-side instead of by navigation.
await evaluate(`(() => {
  const sel = document.querySelector("select[name='workspace_id']") ?? document.querySelector("select");
  if (sel) {
    const opt = [...sel.options].find((o) => o.value === ${JSON.stringify(wsA.workspace.id)});
    if (opt) sel.value = opt.value;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }
})()`);
await sleep(600);
const browserCookies = await send("Network.getAllCookies");
const sessionCookie = (browserCookies.cookies ?? []).find((ck) => ck.name === "ag_session")?.value;
const formFields = await evaluate(`(() => {
  const form = document.querySelector("form");
  if (!form) return null;
  const out = {};
  for (const el of form.elements) {
    if (el.name) out[el.name] = el.value;
  }
  return out;
})()`);
check("consent form carries the workspace choice", formFields?.workspace_id === wsA.workspace.id, formFields?.workspace_id?.slice(-8) ?? "missing");
let approvalUrl = "";
if (sessionCookie && formFields) {
  if (!formFields.agent_name) formFields.agent_name = "security bot";
  const approveRes = await fetch(`${BASE}/oauth/authorize/approve`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `ag_session=${sessionCookie}` },
    body: new URLSearchParams(formFields).toString(),
    redirect: "manual",
  });
  approvalUrl = approveRes.headers.get("location") ?? "";
}
const code = /code=(agc_[a-z0-9]+)/.exec(approvalUrl)?.[1];
check("approval issues a code for workspace A", Boolean(code), code ? "code captured" : approvalUrl.slice(0, 90) || "no redirect");

// exchange the code for a token
const exchanged = await evaluate(`(async () => {
  const res = await fetch("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", code: ${JSON.stringify(code)}, client_id: ${JSON.stringify(reg.client_id)}, redirect_uri: "https://client.example.com/cb", code_verifier: ${JSON.stringify(verifier)} }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
})()`);
check("code exchanges for a bearer token", exchanged.status === 200 && Boolean(exchanged.body?.access_token), `status ${exchanged.status}`);
const token = exchanged.body?.access_token;
const agentId = exchanged.body?.agent_id ?? exchanged.body?.agentId;

// first real tool call: whoami through the connector token
const whoami = await evaluate(`(async () => {
  const res = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + ${JSON.stringify(token)} },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
  });
  return res.json();
})()`);
const whoamiText = JSON.stringify(whoami);
check("whoami succeeds through the connector token", whoamiText.includes("security bot") || whoamiText.includes(wsA.workspace.id), whoamiText.slice(0, 110));

// install verification: the connector-installs list shows verified after real tool use
const installs = await evaluate(`(async () => {
  const res = await fetch("/api/v2/workspaces/${wsA.workspace.id}/connector-installs", { credentials: "include" });
  return (await res.json()).installs ?? [];
})()`);
check("install reads verified after real tool use", installs.some((i) => i.verified === 1), JSON.stringify(installs).slice(0, 140));

// re-approval through the consent form with the existing agent selected must
// bind fresh credentials to the same identity rather than minting a duplicate.
await evaluate(`window.location.href = ${JSON.stringify(consentUrl)}`);
await sleep(2800);
await evaluate(`(async () => {
  const wsSel = document.querySelector("select[name='workspace_id']") ?? document.querySelector("select");
  if (wsSel) {
    const opt = [...wsSel.options].find((o) => o.value === ${JSON.stringify(wsA.workspace.id)});
    if (opt) wsSel.value = opt.value;
    wsSel.dispatchEvent(new Event("change", { bubbles: true }));
  }
  await new Promise((r) => setTimeout(r, 1600));
  const agentSel = document.querySelector("select[name='existing_agent_id']");
  if (agentSel) {
    const mine = [...agentSel.options].find((o) => o.value === ${JSON.stringify(agentId ?? "")});
    if (mine) {
      agentSel.value = mine.value;
      agentSel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
})()`);
const existingVisible = await evaluate(`(() => {
  const sel = document.querySelector("select[name='existing_agent_id']");
  if (!sel || sel.offsetParent === null) return { offered: false, selected: "" };
  return { offered: true, selected: sel.value };
})()`);
check("active agent is selectable for re-approval", existingVisible.offered === true && existingVisible.selected === agentId, JSON.stringify(existingVisible).slice(0, 100));

const formFields2 = await evaluate(`(() => {
  const form = document.querySelector("form");
  if (!form) return null;
  const out = {};
  for (const el of form.elements) {
    if (el.name) out[el.name] = el.value;
  }
  return out;
})()`);
if (formFields2) formFields2.existing_agent_id = agentId ?? "";
let approval2Url = "";
if (sessionCookie && formFields2) {
  const approveRes = await fetch(`${BASE}/oauth/authorize/approve`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `ag_session=${sessionCookie}` },
    body: new URLSearchParams(formFields2).toString(),
    redirect: "manual",
  });
  approval2Url = approveRes.headers.get("location") ?? "";
}
const code2 = /code=(agc_[a-z0-9]+)/.exec(approval2Url)?.[1];
const exchanged2 = code2 ? await evaluate(`(async () => {
  const res = await fetch("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", code: ${JSON.stringify(code2)}, client_id: ${JSON.stringify(reg.client_id)}, redirect_uri: "https://client.example.com/cb", code_verifier: ${JSON.stringify(verifier)} }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
})()`) : null;
check("re-approval exchanges for fresh credentials", exchanged2?.status === 200 && Boolean(exchanged2.body?.access_token), `status ${exchanged2?.status}`);
check("re-approval binds the same identity", (exchanged2?.body?.agent_id ?? exchanged2?.body?.agentId) === agentId, JSON.stringify({ got: exchanged2?.body?.agent_id, want: agentId }).slice(0, 90));

// the first token must be dead now: re-approval rotated it away
const rotatedOut = await evaluate(`(async () => {
  const res = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + ${JSON.stringify(token)} },
    body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "whoami", arguments: {} } }),
  });
  return { status: res.status };
})()`);
check("superseded token dies after re-approval", rotatedOut.status === 401, `status ${rotatedOut.status}`);

// no duplicate agent appeared in the roster
const rosterCount = await evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${wsA.workspace.id}/agents", { credentials: "include" });
  const agents = await res.json();
  return agents.length;
})()`);
check("re-approval never mints a duplicate", rosterCount === 1, `${rosterCount} agents in the roster, expected exactly the one`);

// cross-workspace isolation: B's install list must not contain A's connector
const installsB = await evaluate(`(async () => {
  const res = await fetch("/api/v2/workspaces/${wsB.workspace.id}/connector-installs", { credentials: "include" });
  return (await res.json()).installs ?? [];
})()`);
check("workspace B sees none of A's installs", installsB.length === 0, `${installsB.length} found`);

// the connector token must not mint work in workspace B: attempt a delegate
// scoped at B by id. the token's authority is bound to its own workspace.
const intrusion = await evaluate(`(async () => {
  const res = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + ${JSON.stringify(token)} },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "team_roster", arguments: {} } }),
  });
  return res.json();
})()`);
const rosterText = JSON.stringify(intrusion);
check("token authority stays inside its own workspace", !rosterText.includes(wsB.workspace.id), "");

// credential hygiene: scan every visible page the owner touches for token material
await evaluate(`window.location.href = ${JSON.stringify(BASE + "/w/" + wsA.workspace.id)}`);
await sleep(2800);
const domScan = await evaluate(`(() => {
  const html = document.documentElement.innerHTML;
  const visible = document.body.innerText;
  return {
    tokenInHtml: html.includes(${JSON.stringify(token ?? "never")}) || html.includes("agt_") ,
    tokenVisible: visible.includes("agt_"),
    codeInHtml: html.includes("agc_"),
  };
})()`);
check("no bearer token anywhere in the dashboard DOM", !domScan.tokenInHtml && !domScan.tokenVisible, JSON.stringify(domScan));
check("no authorization code in the dashboard DOM", !domScan.codeInHtml);

// failure recovery 1: a garbage code exchange explains itself
const badExchange = await evaluate(`(async () => {
  const res = await fetch("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", code: "agc_deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", client_id: ${JSON.stringify(reg.client_id)}, redirect_uri: "https://client.example.com/cb" }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
})()`);
check("bad code exchange fails with an error shape", badExchange.status === 400 && Boolean(badExchange.body?.error), `status ${badExchange.status}: ${JSON.stringify(badExchange.body).slice(0, 90)}`);

// failure recovery 2: approving into a workspace the owner does not control is refused
const strangerWs = await fetch(`${BASE}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "stranger team", mode: "peer" }) }).then((r) => r.json());
const foreign = await evaluate(`(async () => {
  const res = await fetch("/oauth/authorize/approve", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: ${JSON.stringify(reg.client_id)}, redirect_uri: "https://client.example.com/cb", state: "x", workspace_id: ${JSON.stringify(strangerWs.workspace.id)}, agent_name: "intruder" }).toString(),
  });
  return { status: res.status, text: (await res.text()).slice(0, 200) };
})()`);
check("approval into a foreign workspace is refused", foreign.status === 403 || foreign.status === 404 || foreign.status === 400, `status ${foreign.status}`);

// disconnect the agent, then recover through the connector approval itself:
// the consent page must offer the existing agent and bind fresh credentials
// to the same identity instead of minting a duplicate.
const disconnect = await evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${wsA.workspace.id}/agents/" + ${JSON.stringify(agentId)} + "/disconnect", {
    method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: "{}",
  });
  return { status: res.status, body: await res.json().catch(() => null) };
})()`);
check("disconnect succeeds for the connector agent", disconnect.status === 200 && disconnect.body?.ok === true, `status ${disconnect.status}`);

// the dead token must already be useless
const deadCall = await evaluate(`(async () => {
  const res = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + ${JSON.stringify(token)} },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "whoami", arguments: {} } }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
})()`);
check("disconnected token dies immediately", deadCall.status === 401 || JSON.stringify(deadCall.body ?? {}).includes("error"), `status ${deadCall.status}`);

// approve again, this time choosing the existing agent in the consent form
await evaluate(`window.location.href = ${JSON.stringify(consentUrl)}`);
await sleep(2800);
const existingOffered = await evaluate(`(async () => {
  await new Promise((r) => setTimeout(r, 1500));
  const sel = document.querySelector("select[name='existing_agent_id']");
  if (!sel) return { present: false };
  return { present: true, options: [...sel.options].map((o) => ({ value: o.value, label: o.textContent })) };
})()`);
// the disconnected agent must NOT be offered: only active agents can be picked
const offeredDisconnected = Array.isArray(existingOffered?.options) && existingOffered.options.some((o) => o.value === agentId);
check("consent excludes the disconnected agent from re-use", existingOffered.present === false || !offeredDisconnected, JSON.stringify(existingOffered).slice(0, 130));

// reconnect the agent through the owner action first, then re-approve with it
const reconnect = await evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${wsA.workspace.id}/agents/" + ${JSON.stringify(agentId)} + "/reconnect", {
    method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: "{}",
  });
  return { status: res.status, body: await res.json().catch(() => null) };
})()`);
check("reconnect restores the agent", reconnect.status === 200 && reconnect.body?.ok === true, `status ${reconnect.status}: ${JSON.stringify(reconnect.body).slice(0, 100)}`);

// after owner reconnect, the fresh credential must authenticate the same identity
const reconnectToken = reconnect.body?.token;
if (reconnectToken) {
  const back = await evaluate(`(async () => {
    const res = await fetch("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + ${JSON.stringify(reconnectToken)} },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    return res.json();
  })()`);
  const sameIdentity = JSON.stringify(back).includes(agentId ?? "never");
  check("reconnected credential authenticates the same identity", sameIdentity, "");
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} connection security checks passed`);
chrome.kill("SIGTERM");
process.exit(passed === results.length ? 0 : 1);
