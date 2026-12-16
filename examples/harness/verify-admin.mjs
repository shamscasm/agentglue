// Admin dashboard verification: sign in through the real OIDC chain, promote
// the account's email to the allowlisted admin address (exactly what a real
// Google admin account will look like), then exercise every admin surface.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import WebSocket from "ws";

const base = "http://localhost:8788";
const outDir = "/tmp/auth-journey-shots";
await mkdir(outDir, { recursive: true });

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/adminshell-${process.pid}`,
  "--no-first-run", "--disable-extensions", "about:blank",
], { stdio: "ignore" });
process.on("exit", () => { if (!chrome.killed) chrome.kill("SIGTERM"); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 80; i += 1) { try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) break; } catch {} await sleep(100); }
const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent("about:blank")}`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.once("open", r));
let id = 0; const pending = new Map();
ws.on("message", (raw) => { const m = JSON.parse(String(raw)); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.value;
await send("Page.enable");
async function shot(name) {
  const r = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(`${outDir}/${name}.png`, Buffer.from(r.data, "base64"));
  console.log(`shot: ${name}`);
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? ` (${detail})` : ""}`);
}

// attribution is a creation-time fact by design, so the test owner must not
// exist yet: delete any previous run's owner rows and let signup happen
// fresh. this is the disposable local database, never production.
{
  const { execSync: resetExec } = await import("node:child_process");
  resetExec(`cd /Users/shams/Documents/agentglue/apps/hub && npx wrangler d1 execute hub --local --command "DELETE FROM owner_sessions; DELETE FROM admin_audit; DELETE FROM memberships; DELETE FROM owner_provisioning; DELETE FROM analytics_events; DELETE FROM oidc_states; DELETE FROM owners"`, { stdio: "pipe" });
}

// sign in through the real user path: land first (the beacon fires and the
// visitor id is stored), then click the actual google button so the vid
// param rides the oidc state. this is what makes attribution verifiable.
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: `${base}/` });
await sleep(2600);
const visitorId = await evaluate(`localStorage.getItem("agentglue.visitor") || "unset"`);
console.log(`visitor id in storage: ${visitorId === "unset" ? "unset" : "set"}`);
await evaluate(`[...document.querySelectorAll("a, button")].find(el => /continue with google/i.test(el.textContent))?.click()`);
await sleep(5000);
const path = await evaluate("location.pathname");
check("signed in through google chain", /^\/w\/ws_/.test(path), path);

// attribution: the owner row must carry the same visitor id the browser stored
if (visitorId !== "unset") {
  const { execSync: execSync2 } = await import("node:child_process");
  const out = execSync2(`cd /Users/shams/Documents/agentglue/apps/hub && npx wrangler d1 execute hub --local --command "SELECT visitor_id FROM owners ORDER BY created_at DESC LIMIT 1"`, { stdio: "pipe" }).toString();
  check("signup attributed to the landing visitor", out.includes(visitorId), visitorId.slice(0, 12));
}

// promote this account's email to the admin allowlist address in the database
// (in production the admin signs in with Google and the email arrives verified)
const { execSync } = await import("node:child_process");
execSync(`cd /Users/shams/Documents/agentglue/apps/hub && npx wrangler d1 execute hub --local --command "UPDATE owners SET email = 'admin@test.local' WHERE email = 'test-owner@test.local'"`, { stdio: "pipe" });

// non-admin gate first: hit /api/admin/overview without admin email was 404 before update
// now visit /admin
await send("Page.navigate", { url: `${base}/admin` });
await sleep(2600);
await shot("a1-admin-overview");
const onAdmin = await evaluate(`location.pathname`);
check("admin shell renders", await evaluate(`!!document.querySelector(".adm-top")`), onAdmin);
const statText = await evaluate(`document.body.innerText`);
check("total users stat present", /total users/i.test(statText));
check("growth chart svg present", await evaluate(`!!document.querySelector(".adm-chart")`));
check("funnel present", await evaluate(`!!document.querySelector(".adm-funnel")`));
check("no fabricated big numbers", !(await evaluate(`document.body.innerText.includes("1,000,000")`)));
check("funnel shows visitor linkage note", await evaluate(`document.body.innerText.includes("linked to a signup")`));
check("connection rate separate from activation", await evaluate(`document.body.innerText.includes("Connection rate")`));
check("date filter presets render", await evaluate(`document.querySelectorAll(".adm-datebtn").length === 4`));
await evaluate(`[...document.querySelectorAll(".adm-datebtn")].find(b => b.textContent === "7 days")?.click()`);
await sleep(1500);
check("7-day window narrows the chart heading", await evaluate(`document.body.innerText.includes("7 days")`));
await evaluate(`[...document.querySelectorAll(".adm-datebtn")].find(b => b.textContent === "Custom")?.click()`);
await sleep(800);
check("custom date inputs appear", await evaluate(`document.querySelectorAll(".adm-datebar-custom input[type=date]").length === 2`));
await evaluate(`[...document.querySelectorAll(".adm-datebtn")].find(b => b.textContent === "30 days")?.click()`);
await sleep(1200);
await shot("a1b-admin-datefilter");

// users tab
await evaluate(`[...document.querySelectorAll(".adm-tab")].find(t => t.textContent === "Users")?.click()`);
await sleep(1200);
await shot("a2-admin-users");
check("user table renders", await evaluate(`!!document.querySelector(".adm-table")`));
check("admin user row present", await evaluate(`document.body.innerText.includes("admin@test.local")`));

// user detail
await evaluate(`document.querySelector(".adm-row")?.click()`);
await sleep(1400);
await shot("a3-admin-user-detail");
check("detail shows account card", await evaluate(`document.body.innerText.includes("Account")`));
check("detail shows workspaces", await evaluate(`document.body.innerText.includes("Workspaces")`));
const detailText = await evaluate(`document.body.innerText`);
check("no credentials in detail", !/ago_|owner_key|token|secret/i.test(detailText), "");

// audit tab
await evaluate(`document.querySelector(".adm-back")?.click()`);
await sleep(600);
await evaluate(`[...document.querySelectorAll(".adm-tab")].find(t => t.textContent === "Audit log")?.click()`);
await sleep(1200);
await shot("a4-admin-audit");
check("audit entries visible", await evaluate(`document.body.innerText.includes("Viewed")`));

// non-admin sees not-found: sign out, sign back in as a different subject is
// not possible through the browser default, so probe the API honestly
await evaluate(`fetch("/api/v2/logout", { method: "POST" })`);
const probe = await evaluate(`fetch("/api/admin/overview").then(r => r.status)`);
check("signed-out probe is 404", probe === 404, `got ${probe}`);

// mobile pass
await send("Page.navigate", { url: `${base}/auth/google/start?return_to=%2F` });
await sleep(4000);
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send("Page.navigate", { url: `${base}/admin` });
await sleep(2400);
await shot("a5-admin-mobile");
check("no horizontal overflow on mobile admin", !(await evaluate(`document.documentElement.scrollWidth > window.innerWidth + 30`)));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} admin checks passed`);
chrome.kill("SIGTERM");
if (failed.length) process.exit(1);
