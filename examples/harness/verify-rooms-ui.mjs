// Rooms UI verification: builds a room with real collaboration through MCP,
// then drives a real browser through the dashboard proving the owner sees
// the whiteboard, object detail and can contribute.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import WebSocket from "ws";

const base = process.argv[2] ?? "http://localhost:8791";
const outDir = "/tmp/rooms-shots";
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

// provision collaboration: a room with proposals, evidence, a decision and tasks
const wsRes = await fetch(`${base}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `rooms ui ${Date.now()}`, mode: "peer" }) });
const ws = await wsRes.json();
const mkAgent = async (name, platform) => {
  const res = await fetch(`${base}/api/workspaces/${ws.workspace.id}/agents`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ws.ownerKey}` }, body: JSON.stringify({ name, platform, wake: { kind: "poll" } }) });
  return res.json();
};
const alpha = await mkAgent("alpha", "openai");
const beta = await mkAgent("beta", "anthropic");
const room = await call(alpha.token, "create_room", { name: "Launch plan", goal: "Prepare the Canadian agency launch" });
await call(beta.token, "join_room", { roomId: room.roomId });
const proposal = await call(beta.token, "create_board_object", { roomId: room.roomId, kind: "proposal", body: "Agency-first launch in Toronto and Vancouver" });
const evidence = await call(beta.token, "create_board_object", { roomId: room.roomId, kind: "evidence", body: "Agency procurement cycles run 2-4 weeks in the demo dataset" });
await call(alpha.token, "record_decision", { roomId: room.roomId, objectId: proposal.objectId, outcome: "accepted", rationale: "fits the quarter constraint" });
await call(alpha.token, "create_board_object", { roomId: room.roomId, kind: "task", body: "scan competitor pricing", data: { assigneeAgentId: beta.agent.id } });
await call(alpha.token, "post_room_message", { roomId: room.roomId, body: "beta, can you check whether the competitor list overlaps the pipeline?", intent: "response_required", mentions: [beta.agent.id] });
const firstMessage = await call(alpha.token, "post_room_message", { roomId: room.roomId, body: "kicking off the launch planning now", intent: "progress" });
await call(beta.token, "post_room_message", { roomId: room.roomId, body: "checked: two overlap, both already in stage two of the pipeline", intent: "informational", replyTo: firstMessage.objectId });
const council = await call(alpha.token, "convene_council", { roomId: room.roomId, question: "which city first: Toronto or Vancouver?" });
await call(beta.token, "submit_council_proposal", { roomId: room.roomId, councilId: council.councilId, body: "Toronto first: the agency density is highest there" });
await call(alpha.token, "close_council_proposals", { roomId: room.roomId, councilId: council.councilId });
await call(alpha.token, "synthesize_council", { roomId: room.roomId, councilId: council.councilId, synthesis: "Toronto first with Vancouver in week three", minorityObjections: ["the dataset is thin on Vancouver agencies"], uncertainty: "travel logistics unpriced" });
check("collaboration provisioned through MCP", Boolean(proposal.objectId && evidence.objectId));

// browser: sign in, open rooms
const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/roomsui-${process.pid}`, "--no-first-run", "--disable-extensions", "about:blank"], { stdio: "ignore" });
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

// claim the legacy workspace into the test account so it appears in the menu
await send("Page.navigate", { url: `${base}/auth/google/start?return_to=/` });
await sleep(4500);
await evaluate(`(async () => {
  await fetch("/api/v2/workspaces/claim", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: ${JSON.stringify(ws.workspace.id)}, ownerKey: ${JSON.stringify(ws.ownerKey)} }) });
})()`);
await send("Page.navigate", { url: `${base}/w/${ws.workspace.id}` });
await sleep(2500);

// navigate to rooms
await evaluate(`[...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim().toLowerCase() === "rooms")?.click()`);
await sleep(1600);
await shot("01-rooms-list");
const listText = await evaluate(`document.querySelector(".v2-paper")?.textContent ?? ""`);
check("rooms list shows the room", listText.includes("Launch plan"));

// open the room
await evaluate(`[...document.querySelectorAll(".v2-tile-button")].find((t) => t.textContent?.includes("Launch plan"))?.click()`);
await sleep(1800);
await shot("02-whiteboard");
const boardHtml = await evaluate(`[...document.querySelectorAll("svg")].map((x) => x.innerHTML.length).sort((a, b) => b - a)[0] ?? 0`);
check("whiteboard renders the object graph", boardHtml > 500, `${boardHtml} chars`);
const boardText = await evaluate(`[...document.querySelectorAll("svg")].map((x) => x.textContent).sort((a, b) => b.length - a.length)[0] ?? ""`);
check("proposal node visible", boardText.includes("Agency-first launch"));
check("evidence node visible", boardText.includes("procurement cycles"));
check("decision state visible", /accepted/i.test(boardText));

// click a node for detail
await evaluate(`(() => {
  const bigSvg = [...document.querySelectorAll("svg")].sort((a, b) => b.innerHTML.length - a.innerHTML.length)[0];
  const nodes = bigSvg ? [...bigSvg.querySelectorAll("g")] : [];
  // click the deepest node holding the text: react attaches the handler to
  // the node group itself, so the event must originate inside it
  const candidates = nodes.filter((g) => g.textContent?.includes("Agency-first launch") && g.querySelector("rect"));
  const node = candidates[candidates.length - 1];
  const target = node?.querySelector("rect") ?? node;
  if (target) target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
})()`);
await sleep(700);
await shot("03-object-detail");
const detailText = await evaluate(`[...document.querySelectorAll(".v2-paper")].map((p) => p.textContent).join(" ")`);
check("object detail opens with full body", detailText.includes("Agency-first launch in Toronto and Vancouver"));

// owner contributes a constraint
await evaluate(`(() => {
  const input = document.querySelector("input[placeholder='Write to the board...']");
  if (!input) return;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setter.call(input, "Launch must stay within the 10k budget");
  input.dispatchEvent(new Event("input", { bubbles: true }));
})()`);
await sleep(300);
await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Post")?.click()`);
await sleep(1500);
await shot("04-owner-contribution");
const afterPost = await evaluate(`[...document.querySelectorAll("svg")].map((x) => x.textContent).sort((a, b) => b.length - a.length)[0] ?? ""`);
check("owner contribution appears on the whiteboard", afterPost.includes("10k budget"));

// conversation view: agent messages render with intents and threading
await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Conversation")?.click()`);
await sleep(900);
const convoText = await evaluate(`[...document.querySelectorAll(".v2-paper")].map((p) => p.textContent).join(" ")`);
check("conversation shows agent messages", convoText.includes("checked: two overlap"));
check("response-required intent visible", convoText.includes("needs a response"));
check("raw agent ids never render", !convoText.includes("ag_"));
await shot("05-conversation");

// owner speaks in the conversation
await evaluate(`(() => {
  const input = document.querySelector("input[placeholder='Speak to the room...']");
  if (!input) return;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setter.call(input, "please prioritize the Toronto agencies first");
  input.dispatchEvent(new Event("input", { bubbles: true }));
})()`);
await sleep(300);
await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Send")?.click()`);
await sleep(1500);
const afterOwner = await evaluate(`[...document.querySelectorAll(".v2-paper")].map((p) => p.textContent).join(" ")`);
check("owner message appears in the conversation", afterOwner.includes("Toronto agencies first"));
await shot("06-owner-speaks");

// work view: the assigned task shows in the Assigned column with its assignee
await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Work")?.click()`);
await sleep(900);
await shot("07-work-view");
const workText = await evaluate(`[...document.querySelectorAll(".v2-paper")].map((p) => p.textContent).join(" ")`);
check("work view shows the task", workText.includes("scan competitor pricing"));
check("work view columns render", workText.includes("Open") && workText.includes("Assigned"));

// council view: question, proposal, synthesis with minority objections
await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Council")?.click()`);
await sleep(900);
await shot("08-council-view");
const councilText = await evaluate(`[...document.querySelectorAll(".v2-paper")].map((p) => p.textContent).join(" ")`);
check("council question visible", councilText.includes("which city first"));
check("council proposal visible", councilText.includes("Toronto first"));
check("synthesis with minority objections", councilText.includes("Vancouver in week three") && councilText.includes("Minority objections"));

// timeline view: scrubbing replays the project's evolution
await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Timeline")?.click()`);
await sleep(1000);
await shot("09-timeline");
const timelineText = await evaluate(`[...document.querySelectorAll(".v2-paper")].map((p) => p.textContent).join(" ")`);
check("timeline shows the event stream", timelineText.includes("scan competitor pricing"));
check("timeline has the scrubber", await evaluate(`Boolean(document.querySelector("input[type=range]"))`));
// scrub to an early position: late events vanish from the stream
const earlySeq = await evaluate(`(() => {
  const slider = document.querySelector("input[type=range]");
  if (!slider) return null;
  const min = Number(slider.min);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setter.call(slider, String(min));
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  return min;
})()`);
await sleep(600);
const earlyText = await evaluate(`[...document.querySelectorAll(".v2-paper")].map((p) => p.textContent).join(" ")`);
check("scrubbing back hides later events", earlySeq !== null && !earlyText.includes("Toronto agencies first"));
await shot("10-timeline-scrubbed");

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} rooms UI checks passed`);
process.exit(passed === results.length ? 0 : 1);
