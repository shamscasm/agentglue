// Workspace controls verification: archive and budget editing through the
// real dashboard menu in a real browser, proving the write path reaches the
// server (it silently 404ed in production until the routing fix).
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import WebSocket from "ws";

const base = process.argv[2] ?? "http://localhost:8791";
const outDir = "/tmp/controls-shots";
await mkdir(outDir, { recursive: true });
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// provision a workspace
const wsRes = await fetch(`${base}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `controls test ${Date.now()}`, mode: "peer" }) });
const ws = await wsRes.json();
const wsName = ws.workspace.name;

// browser setup
const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/controlsui-${process.pid}`, "--no-first-run", "--disable-extensions", "about:blank"], { stdio: "ignore" });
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
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }))?.result?.value;
async function shot(name) {
  const cap = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(`${outDir}/${name}.png`, Buffer.from(cap.data, "base64"));
}
await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

// sign in and claim
await send("Page.navigate", { url: `${base}/auth/google/start?return_to=/` });
await sleep(4500);
await evaluate(`(async () => {
  await fetch("/api/v2/workspaces/claim", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: ${JSON.stringify(ws.workspace.id)}, ownerKey: ${JSON.stringify(ws.ownerKey)} }) });
})()`);
await send("Page.navigate", { url: `${base}/w/${ws.workspace.id}` });
await sleep(2500);

// open the workspace menu
await evaluate(`[...document.querySelectorAll("button")].find((el) => el.getAttribute("aria-label") === "Your workspaces")?.click()`);
await sleep(1200);
await shot("01-menu");
const menuText = await evaluate(`document.querySelector(".v2-dialog")?.textContent ?? ""`);
check("menu shows the workspace", menuText.includes("controls test"));
check("archive control present", /Archive/.test(menuText));
check("budgets control present", menuText.includes("Budgets"));

// confirm() auto-accept for the archive flow
await evaluate(`window.confirm = () => true`);

// archive the workspace through the real control
await evaluate(`(() => {
  const dialog = document.querySelector(".v2-dialog");
  const row = [...dialog.querySelectorAll(".v2-tile-button")].find((t) => t.textContent?.includes(${JSON.stringify(wsName)}));
  row?.querySelector('button[aria-label^="Archive"]')?.click();
})()`);
await sleep(1600);

// verify server-side: the workspace is archived (the write path that used to 404)
const archivedRow = await fetch(`${base}/api/workspaces/${ws.workspace.id}`, { headers: { authorization: `Bearer ${ws.ownerKey}` } }).then((r) => r.json()).catch(() => null);
const isArchived = archivedRow?.workspace?.archived === true || archivedRow?.archived === true;
check("archive write reaches the server", isArchived, "previously dropped in production");

// archiving refreshes the shell, which closes the dialog; reopening is the
// natural user flow before the next control.
await evaluate(`[...document.querySelectorAll("button")].find((el) => el.getAttribute("aria-label") === "Your workspaces")?.click()`);
await sleep(1200);

// budget editing: open the editor, set values, save
await evaluate(`(() => {
  const dialog = document.querySelector(".v2-dialog");
  const row = [...dialog.querySelectorAll(".v2-tile-button")].find((t) => t.textContent?.includes(${JSON.stringify(wsName)}));
  [...(row?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.trim() === "Budgets")?.click();
})()`);
await sleep(800);
await shot("02-budget-editor");
const editorVisible = await evaluate(`Boolean(document.querySelector('[aria-label^="Budget controls"]'))`);
check("budget editor opens", editorVisible);

// fill in the fields: depth 3, per-day 42, runtime 6
await evaluate(`(() => {
  const set = (label, value) => {
    const input = document.querySelector(\`input[aria-label="\${label}"]\`);
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  set("Delegation depth ceiling", "3");
  set("Tasks per day (blank = unlimited)", "42");
  set("Task runtime hours (blank = unlimited)", "6");
})()`);
await sleep(300);
await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save budgets")?.click()`);
await sleep(1600);

// verify server-side persistence through the session payload
const sessionList = await evaluate(`(async () => {
  const res = await fetch("/api/v2/workspaces", { credentials: "include" });
  const body = await res.json();
  const w = body.workspaces.find((x) => x.id === ${JSON.stringify(ws.workspace.id)});
  return w ? { depth: w.maxDelegationDepth, perDay: w.maxTasksPerDay, runtime: w.maxTaskRuntimeHours, archived: w.archived } : null;
})()`);
check("delegation depth persists", sessionList?.depth === 3, `got ${sessionList?.depth}`);
check("daily volume ceiling persists", sessionList?.perDay === 42, `got ${sessionList?.perDay}`);
check("runtime ceiling persists", sessionList?.runtime === 6, `got ${sessionList?.runtime}`);
check("archived state visible in session", sessionList?.archived === true);

// unarchive through the control so the workspace is usable again; the
// budget save refreshed the shell too, so the dialog needs reopening.
await evaluate(`[...document.querySelectorAll("button")].find((el) => el.getAttribute("aria-label") === "Your workspaces")?.click()`);
await sleep(1200);
await evaluate(`(() => {
  const dialog = document.querySelector(".v2-dialog");
  const row = [...dialog.querySelectorAll(".v2-tile-button")].find((t) => t.textContent?.includes(${JSON.stringify(wsName)}));
  row?.querySelector('button[aria-label^="Unarchive"]')?.click();
})()`);
await sleep(1600);
const unarchivedList = await evaluate(`(async () => {
  const res = await fetch("/api/v2/workspaces", { credentials: "include" });
  const body = await res.json();
  return body.workspaces.find((x) => x.id === ${JSON.stringify(ws.workspace.id)})?.archived;
})()`);
check("unarchive reverses through the control", unarchivedList === false);
await shot("03-final");

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} workspace control checks passed`);
process.exit(passed === results.length ? 0 : 1);
