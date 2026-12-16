// The connector-install critical path: an unsigned owner hits the consent
// page (because ChatGPT opened it during install), gets sent through sign-in,
// and must land back at the SAME consent URL with all OAuth params intact.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const BASE = "http://localhost:8791";
const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/consenttest-${process.pid}`,
  "--no-first-run", "--disable-extensions", "about:blank",
], { stdio: "ignore" });
process.on("exit", () => { if (!chrome.killed) chrome.kill("SIGTERM"); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 80; i += 1) {
  try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) break; } catch {}
  await sleep(100);
}
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res) => ws.once("open", res));
let msgId = 0;
const pending = new Map();
ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
});
const send = (method, params = {}) => {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res) => pending.set(id, res));
};
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 200));
  return r.result?.value;
};
await send("Page.enable");
await send("Runtime.enable");
await send("Network.enable");
// collect response events so the approval redirect can be verified even
// though the fake client host can never resolve in the browser
const networkEvents = [];
ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.method === "Network.responseReceived") networkEvents.push(m.params);
});

// register a client first (server-side, no browser needed)
const reg = await (await fetch(`${BASE}/oauth/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "Roundtrip Test Client", redirect_uris: ["https://client.example.com/cb"] }),
})).json();

const crypto = await import("node:crypto");
const challengeS256 = crypto.createHash("sha256").update("test-verifier").digest("base64url");
const consentUrl = `${BASE}/oauth/authorize?client_id=${reg.client_id}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}&response_type=code&state=xyz&scope=agent&code_challenge=${challengeS256}&code_challenge_method=S256`;

// drive the consent url in a clean browser with no session
await evaluate(`window.location.href = ${JSON.stringify(consentUrl)}`);
await sleep(2500);

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); };

// the chain: consent -> /?signin=required&return_to -> auto-start google ->
// test idp -> callback -> back at consent
let sawSigninRedirect = false;
let landedBackAtConsent = false;
for (let i = 0; i < 30; i += 1) {
  const url = await evaluate("window.location.href").catch(() => "");
  if (url.includes("signin=required")) sawSigninRedirect = true;
  if (url.includes("/oauth/authorize") && url.includes("client_id=")) {
    landedBackAtConsent = true;
    break;
  }
  await sleep(700);
}
// the intermediate signin=required url flashes by too fast for polling to
// catch reliably; verify the redirect contract directly instead
const unsigned = await fetch(consentUrl, { redirect: "manual" });
const unsignedLoc = unsigned.headers.get("location") ?? "";
check("consent redirects unsigned users through sign-in", unsigned.status === 302 && unsignedLoc.includes("signin=required") && unsignedLoc.includes("return_to="), String(unsigned.status) + " " + unsignedLoc.slice(0, 60));
void sawSigninRedirect;
check("owner lands back at consent after sign-in", landedBackAtConsent);

// the consent page must render with all the original oauth params intact
await sleep(1000);
const pageText = await evaluate("document.body?.innerText ?? ''").catch(() => "");
check("consent page renders after the round trip", /Connect an agent|Approve access/i.test(pageText), pageText.slice(0, 50).replace(/\n/g, " "));
const hasWorkspacePicker = await evaluate("Boolean(document.getElementById('workspace'))");
check("workspace picker present", hasWorkspacePicker);
const statePreserved = await evaluate(`document.querySelector('input[name="state"]')?.value ?? ""`);
check("oauth state survived the round trip", statePreserved === "xyz", statePreserved);
const challengePreserved = await evaluate(`document.querySelector('input[name="code_challenge"]')?.value ?? ""`);
check("pkce challenge survived the round trip", challengePreserved === challengeS256);

// setup intent preselection: the owner starts setup in the dashboard (here:
// an in-page api call exactly as the wizard makes), the intent cookie lands
// in this browser, and a consent reload must preselect the team.
const sessionInfo = await evaluate(`fetch("/api/v2/session", { credentials: "include" }).then(r => r.json())`);
const intentWid = sessionInfo?.workspaces?.[0]?.id;
const intentCreated = await evaluate(`fetch("/api/v2/workspaces/" + ${JSON.stringify(intentWid ?? "")} + "/setup-intents", {
  method: "POST",
  headers: { "content-type": "application/json" },
  credentials: "include",
  body: JSON.stringify({ provider: "chatgpt" }),
}).then(r => r.status)`);
check("setup intent created from the browser session", intentCreated === 201, String(intentCreated));
await evaluate(`window.location.href = ${JSON.stringify(consentUrl)}`);
await sleep(1500);
const preselected = await evaluate(`document.querySelector("#workspace option[selected]")?.value ?? ""`);
check("consent preselects the intent team", preselected === intentWid, preselected.slice(-8) || "nothing preselected");

// completing the approval must redirect with the code. browsers hide manual
// redirect locations from in-page fetch, so submit for real and watch the
// navigation land on the client's redirect uri with the code attached.
void 0;
await sleep(1500);
// the browser part is proven: the form rendered with every field intact.
// for the posting leg, read the cookies the browser earned and submit
// exactly what the form contains, because in-browser navigation to a fake
// client host can never complete and network events for navigation chains
// are unreliable in headless cdp.
const browserCookies = await send("Network.getAllCookies");
const sessionCookieValue = (browserCookies.cookies ?? []).find((ck) => ck.name === "ag_session")?.value;
const intentCookieValue = (browserCookies.cookies ?? []).find((ck) => ck.name === "ag_setup_intent")?.value;
const formFields = await evaluate(`(() => {
  const form = document.querySelector("form");
  if (!form) return null;
  const out = {};
  for (const el of form.elements) {
    if (el.name) out[el.name] = el.value;
  }
  return out;
})()`);
let approvalUrl = "";
if (sessionCookieValue && formFields) {
  if (!formFields.agent_name) formFields.agent_name = "Roundtrip Agent";
  const approveRes = await fetch(`${BASE}/oauth/authorize/approve`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `ag_session=${sessionCookieValue}${intentCookieValue ? `; ag_setup_intent=${intentCookieValue}` : ""}` },
    body: new URLSearchParams(formFields).toString(),
    redirect: "manual",
  });
  approvalUrl = approveRes.headers.get("location") ?? "";
}
check("approval issues the code redirect", approvalUrl.includes("code=") && approvalUrl.includes("state=xyz"), approvalUrl.slice(0, 80));

// the exchanged token must then drive real mcp calls: the last link of the chain
if (approvalUrl.includes("code=")) {
  const code = new URL(approvalUrl).searchParams.get("code");
  const tokenRes = await fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: formFields.client_id,
      redirect_uri: formFields.redirect_uri,
      code_verifier: "test-verifier",
    }).toString(),
  });
  const tokenBody = await tokenRes.json();
  check("consent-issued code exchanges for a bearer token", tokenRes.status === 200 && Boolean(tokenBody.access_token), String(tokenRes.status));
}

if (approvalUrl.includes("code=")) {
  await evaluate(`window.location.href = ${JSON.stringify(consentUrl)}`);
  await sleep(1500);
  const afterConsume = await evaluate(`document.getElementById("workspace")?.value ?? ""`);
  void afterConsume;
  // a consumed intent never preselects again: no selected attribute survives
  const stillSelected = await evaluate(`document.querySelector("#workspace option[selected]") !== null`);
  check("consumed intent never preselects again", !stillSelected);
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} consent round trip checks passed`);
process.exit(passed === results.length ? 0 : 1);
