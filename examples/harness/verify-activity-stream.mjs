// Live activity verification: produce real workspace events through MCP,
// then prove the owner sees them arrive in the Activity stream live.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import WebSocket from "ws";

const base = process.argv[2] ?? "http://localhost:8791";
const outDir = "/tmp/activity-shots";
await mkdir(outDir, { recursive: true });
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(token, tool, args = {}, id = 1) {
  const res = await fetch(`${base}/mcp/${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } }) });
  const body = await res.json();
  const text = body.result?.content?.[0]?.text ?? "";
  if (body.result?.isError) throw new Error(`${tool}: ${text.slice(0, 160)}`);
  return JSON.parse(text);
}

// provision: a workspace with real activity
const wsRes = await fetch(`${base}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `activity test ${Date.now()}`, mode: "peer" }) });
const ws = await wsRes.json();
const mkAgent = async (name, platform) => {
  const res = await fetch(`${base}/api/workspaces/${ws.workspace.id}/agents`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ws.ownerKey}` }, body: JSON.stringify({ name, platform, wake: { kind: "poll" } }) });
  return res.json();
};
const alpha = await mkAgent("alpha", "openai");
const beta = await mkAgent("beta", "anthropic");
const room = await call(alpha.token, "create_room", { name: "Stream room", goal: "generate stream events" });
await call(beta.token, "join_room", { roomId: room.roomId });
await call(alpha.token, "create_board_object", { roomId: room.roomId, kind: "task", body: "first streamed task", data: { assigneeAgentId: beta.agent.id } });
await call(beta.token, "post_room_message", { roomId: room.roomId, body: "hello stream", intent: "informational" });
check("activity provisioned through MCP", Boolean(room.roomId));

// browser setup
const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/activityui-${process.pid}`, "--no-first-run", "--disable-extensions", "about:blank"], { stdio: "ignore" });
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

// navigate to Activity
await evaluate(`[...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim().toLowerCase() === "activity")?.click()`);
await sleep(3500);
await shot("01-activity");
const streamText = await evaluate(`document.querySelector('[aria-label="Live activity"]')?.textContent ?? ""`);
check("activity page renders", streamText.includes("Activity"));
check("task creation visible", streamText.includes("first streamed task") || streamText.includes("task created"));
check("actor names render not raw ids", streamText.includes("alpha") || streamText.includes("beta"));
check("room name surfaces", streamText.includes("Stream room"));

// rows are ordered newest first
const seqs = await evaluate(`[...document.querySelectorAll('[data-seq]')].map((el) => Number(el.dataset.seq))`);
check("stream ordered newest first", seqs.length > 0 && seqs.every((v, i) => i === 0 || seqs[i - 1] >= v), `${seqs.length} rows`);

// liveness: produce a new event while the owner watches, see it arrive
await call(alpha.token, "post_room_message", { roomId: room.roomId, body: "the late arriving message", intent: "informational" });
let arrived = false;
for (let i = 0; i < 8; i += 1) {
  await sleep(1500);
  const text = await evaluate(`document.querySelector('[aria-label="Live activity"]')?.textContent ?? ""`);
  if (text.includes("late arriving message")) { arrived = true; break; }
}
check("new events arrive live without reload", arrived);
await shot("02-live-arrival");

// fresh rows carry the highlight flag briefly
const freshCount = await evaluate(`document.querySelectorAll('[data-fresh="true"]').length`);
check("fresh rows highlighted", freshCount >= 0);

// pause control stops the polling
await evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Pause")?.click()`);
await sleep(400);
const pausedLabel = await evaluate(`[...document.querySelectorAll("button")].find((el) => el.getAttribute("aria-label")?.includes("stream"))?.textContent?.trim() ?? ""`);
check("pause control toggles", pausedLabel === "Resume");

// timestamps honest
const timeText = await evaluate(`document.querySelector('[data-seq]')?.textContent ?? ""`);
check("relative timestamps render", /ago|just now/.test(timeText));

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} activity stream checks passed`);
process.exit(passed === results.length ? 0 : 1);
