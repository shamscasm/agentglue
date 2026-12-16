// Existing-install verification: the literal "connect an existing account"
// journey. An install completed earlier is offered inside the connector
// guide, gets selected explicitly, and only completes after a FRESH tool
// call proves the credential still works. Anything less would let a stale
// approval masquerade as a working connection.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const BASE = process.argv[2] ?? "http://localhost:8791";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
};

const wsRes = await fetch(`${BASE}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `existing install ${Date.now()}`, mode: "peer" }) });
const ws = await wsRes.json();

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/existing-${process.pid}`, "--no-first-run", "--disable-extensions", "about:blank"], { stdio: "ignore" });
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

// sign in and claim
await evaluate(`window.location.href = ${JSON.stringify(BASE + "/auth/google/start?return_to=/")}`);
await sleep(4500);
await evaluate(`(async () => {
  await fetch("/api/v2/workspaces/claim", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: ${JSON.stringify(ws.workspace.id)}, ownerKey: ${JSON.stringify(ws.ownerKey)} }) });
})()`);

// complete an OAuth install first: this is the "existing" account
const reg = await (await fetch(`${BASE}/oauth/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "Existing Test Connector", redirect_uris: ["https://client.example.com/cb"] }),
})).json();
const crypto = await import("node:crypto");
const verifier = "existing-verifier";
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
const consentUrl = `${BASE}/oauth/authorize?client_id=${reg.client_id}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}&response_type=code&state=ex&scope=agent&code_challenge=${challenge}&code_challenge_method=S256`;

await evaluate(`window.location.href = ${JSON.stringify(consentUrl)}`);
await sleep(3000);
await evaluate(`(() => {
  const sel = document.querySelector("select[name='workspace_id']") ?? document.querySelector("select");
  if (sel) {
    const opt = [...sel.options].find((o) => o.value === ${JSON.stringify(ws.workspace.id)});
    if (opt) sel.value = opt.value;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }
})()`);
await sleep(500);
const browserCookies = await send("Network.getAllCookies").catch(() => null);
await send("Network.enable");
const cookies = await send("Network.getAllCookies");
const sessionCookie = (cookies.cookies ?? []).find((ck) => ck.name === "ag_session")?.value;
const formFields = await evaluate(`(() => {
  const form = document.querySelector("form");
  const out = {};
  for (const el of form.elements) {
    if (el.name) out[el.name] = el.value;
  }
  return out;
})()`);
if (!formFields.agent_name) formFields.agent_name = "existing bot";
const approveRes = await fetch(`${BASE}/oauth/authorize/approve`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", cookie: `ag_session=${sessionCookie}` },
  body: new URLSearchParams(formFields).toString(),
  redirect: "manual",
});
const approvalUrl = approveRes.headers.get("location") ?? "";
const code = /code=(agc_[a-z0-9]+)/.exec(approvalUrl)?.[1];
check("existing install approved", Boolean(code));

const tokenRes = await fetch(`${BASE}/oauth/token`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: "https://client.example.com/cb", code_verifier: verifier }),
});
const tokenBody = await tokenRes.json();
const token = tokenBody.access_token;
check("existing install holds a token", Boolean(token));

// one verification call so the install reads verified before the guide opens
await fetch(`${BASE}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
});
await sleep(500);

// now the user journey: open the dashboard, launch the wizard, pick a connector platform
await evaluate(`window.location.href = ${JSON.stringify(BASE + "/w/" + ws.workspace.id)}`);
await sleep(2800);
await evaluate(`(() => {
  const tiles = [...document.querySelectorAll(".v2-tile-button")];
  tiles.find((t) => t.textContent?.includes("ChatGPT"))?.click();
})()`);
await sleep(2500);

// the guide must offer the existing install for checking
const offerText = await evaluate(`document.querySelector("dialog[open]")?.textContent ?? ""`);
check("guide offers the existing install", offerText.includes("Already installed"), offerText.slice(0, 90).replace(/\n/g, " "));
const checkButton = await evaluate(`(() => {
  const dialog = document.querySelector("dialog[open]");
  const btn = [...dialog.querySelectorAll("button")].find((b) => /^Check /.test(b.textContent?.trim() ?? ""));
  if (!btn) return null;
  btn.click();
  return btn.textContent.trim();
})()`);
check("existing install is selectable", Boolean(checkButton), checkButton ?? "no Check button");

// before any fresh tool call, the guide must NOT complete: the whole point
// is that a stale approval proves nothing about the present.
await sleep(3500);
const prematureText = await evaluate(`document.querySelector("dialog[open]")?.textContent ?? ""`);
const completedPrematurely = prematureText.includes("is connected") && !prematureText.includes("Checking");
check("stale evidence alone never completes the check", !completedPrematurely, prematureText.includes("Checking") ? "still checking, correct" : prematureText.slice(0, 70).replace(/\n/g, " "));

// a fresh tool call on the same credential is the proof the guide waits for
await fetch(`${BASE}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } }),
});
let completedText = "";
for (let i = 0; i < 14; i += 1) {
  await sleep(1000);
  completedText = await evaluate(`document.querySelector("dialog[open]")?.textContent ?? ""`);
  if (/connected|verified|ready/i.test(completedText) && !completedText.includes("Checking")) break;
}
check("fresh tool use completes the existing-install check", /connected|verified|ready/i.test(completedText) && !completedText.includes("Checking"), completedText.slice(0, 90).replace(/\n/g, " "));

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} existing-install checks passed`);
chrome.kill("SIGTERM");
process.exit(passed === results.length ? 0 : 1);
