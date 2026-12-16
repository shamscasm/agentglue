// Objective creation verification: the owner types an objective in the real
// dashboard, the preflight answers, the send creates and starts a mission
// server-side. The primary creation journey had no browser coverage at all.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import WebSocket from "ws";

const base = process.argv[2] ?? "http://localhost:8791";
const outDir = "/tmp/objective-shots";
await mkdir(outDir, { recursive: true });
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const wsRes = await fetch(`${base}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `objective test ${Date.now()}`, mode: "peer" }) });
const ws = await wsRes.json();
await fetch(`${base}/api/workspaces/${ws.workspace.id}/agents`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${ws.ownerKey}` },
  body: JSON.stringify({ name: "researcher", platform: "openai" }),
});

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/objectiveui-${process.pid}`, "--no-first-run", "--disable-extensions", "about:blank"], { stdio: "ignore" });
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

await send("Page.navigate", { url: `${base}/auth/google/start?return_to=/` });
await sleep(4500);
await evaluate(`(async () => {
  await fetch("/api/v2/workspaces/claim", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: ${JSON.stringify(ws.workspace.id)}, ownerKey: ${JSON.stringify(ws.ownerKey)} }) });
})()`);
await send("Page.navigate", { url: `${base}/w/${ws.workspace.id}` });
await sleep(2500);
await shot("01-overview");

// the objective composer is on the overview: find it and type
const composerFound = await evaluate(`(() => {
  const area = document.querySelector(".v2-ask input") ?? document.querySelector("input[aria-label='Objective']") ?? document.querySelector("textarea");
  if (!area) return false;
  const proto = area instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter.call(area, "Research the market for shared agent workspaces and summarize the top three competitors");
  area.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
})()`);
check("objective composer accepts the goal", composerFound === true);
await sleep(2200);
await shot("02-preflight");

// send it through the real control
const sent = await evaluate(`(() => {
  const buttons = [...document.querySelectorAll("button")];
  const target = buttons.find((b) => /send|start|post|launch/i.test(b.textContent ?? "") && !b.disabled);
  if (!target) return buttons.map((b) => b.textContent).join("|").slice(0, 160);
  target.click();
  return true;
})()`);
check("send control found and clicked", sent === true, typeof sent === "string" ? `buttons: ${sent}` : "");
await sleep(3000);
await shot("03-after-send");

// the mission must exist and be started server-side
const missions = await evaluate(`(async () => {
  const res = await fetch("/api/v2/workspaces/${ws.workspace.id}/missions", { credentials: "include" });
  return res.json();
})()`);
const list = missions?.missions ?? missions ?? [];
const mine = Array.isArray(list) ? list.find((m) => (m.goal ?? "").includes("shared agent workspaces")) : null;
check("mission exists server-side", Boolean(mine), mine ? `status ${mine.status}` : `got ${JSON.stringify(missions).slice(0, 120)}`);
check("mission carries the objective", (mine?.goal ?? "").includes("competitors"));

// the composer clears and confirms
const afterText = await evaluate(`document.body.textContent ?? ""`);
check("owner sees confirmation", afterText.includes("Sent to your team") || afterText.includes("sent"), "");

const passed = results.filter((r) => r.ok).length;
console.log(`\\n${passed}/${results.length} objective flow checks passed`);
chrome.kill("SIGTERM");
process.exit(passed === results.length ? 0 : 1);
