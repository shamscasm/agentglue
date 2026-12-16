// Agent lifecycle verification: drives the management surface in a real
// browser against the real worker. Proves delivery badges render honestly,
// the management actions execute real lifecycle transitions, deletion
// requires its two-step confirmation, and the delivery test reports the
// honest no_route answer for an agent without a live socket.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import WebSocket from "ws";

const base = process.argv[2] ?? "http://localhost:8791";
const outDir = "/tmp/lifecycle-shots";
await mkdir(outDir, { recursive: true });

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/lifetest-${process.pid}`,
  "--no-first-run", "--disable-extensions", "--hide-crash-restore-bubble", "about:blank",
], { stdio: "ignore" });
process.on("exit", () => { if (!chrome.killed) chrome.kill("SIGTERM"); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDevtools() {
  for (let i = 0; i < 80; i += 1) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) return; } catch {}
    await sleep(100);
  }
  throw new Error("no devtools");
}

class Cdp {
  constructor(url) {
    this.id = 0; this.pending = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((res, rej) => { this.ws.once("open", res); this.ws.once("error", rej); });
    this.ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(`eval failed: ${JSON.stringify(result.exceptionDetails).slice(0, 300)}`);
    return result.result?.value;
  }
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

await waitForDevtools();
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
const cdp = new Cdp(page.webSocketDebuggerUrl);
await cdp.send("Page.enable");
await cdp.send("Runtime.enable");
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });

async function shot(name) {
  const data = await cdp.send("Page.captureScreenshot", { format: "png" });
  await writeFile(`${outDir}/${name}.png`, Buffer.from(data.data, "base64"));
}
async function navigate(url) {
  await cdp.evaluate(`window.location.href = ${JSON.stringify(url)}`);
  await sleep(2400);
}

// sign in and create a fresh workspace with one agent directly through the api
await navigate(`${base}/auth/google/start?return_to=/`);
await sleep(3500);
const freshWid = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/v2/workspaces", {
    method: "POST", credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Lifecycle Test " + Date.now() }),
  });
  const body = await res.json();
  return body.workspace?.id ?? body.id ?? null;
})()`);
check("workspace created", Boolean(freshWid), freshWid ?? "none");

const agentId = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${freshWid}/agents", {
    method: "POST", credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Lifecycle Probe", platform: "devin", wake: { kind: "poll" } }),
  });
  const body = await res.json();
  return body.agent?.id ?? null;
})()`);
check("agent provisioned", Boolean(agentId), agentId ?? "none");

// the agents tab renders the card with an honest delivery badge. the shell
// uses internal tabs rather than routes, so we click the nav item.
await navigate(`${base}/w/${freshWid}`);
await sleep(2000);
await cdp.evaluate(`(() => {
  const nav = [...document.querySelectorAll("nav button, nav a, aside button, aside a, button, a")];
  nav.find((b) => b.textContent?.trim() === "Agents")?.click();
})()`);
await sleep(1500);
await shot("01-agents-list");
const badgeText = await cdp.evaluate(`document.querySelector(".v2-badge")?.textContent ?? ""`);
check("delivery badge renders an honest state", /Needs attention|On request|Unverified/.test(badgeText), badgeText);

// expand the card: the delivery section and manage section both render
await cdp.evaluate(`document.querySelector(".v2-card button")?.click()`);
await sleep(900);
await shot("02-card-expanded");
const cardText = await cdp.evaluate(`document.querySelector(".v2-card")?.textContent ?? ""`);
check("delivery section states the honest meaning", cardText.includes("Delivery:"), "");
check("no fabricated automatic claim for a poll agent", !/Live\b/.test(cardText.split("Manage")[0] ?? ""));
check("manage section offers the lifecycle actions", /Edit identity/.test(cardText) && /Test automatic delivery/.test(cardText) && /Pause/.test(cardText) && /Disconnect/.test(cardText) && /Remove/.test(cardText) && /Delete permanently/.test(cardText));

// test automatic delivery: no socket is live, so the honest answer is no_route
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll(".v2-card button")];
  buttons.find((b) => b.textContent?.includes("Test automatic delivery"))?.click();
})()`);
await sleep(2500);
await shot("03-delivery-test");
const deliveryText = await cdp.evaluate(`document.querySelector(".v2-card")?.textContent ?? ""`);
check("delivery test reports no automatic route honestly", /No automatic route is live/.test(deliveryText), "");

// pause the agent through the management menu
await cdp.evaluate(`window.confirm = () => true`);
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll(".v2-card button")];
  buttons.find((b) => b.textContent?.trim() === "Pause")?.click();
})()`);
await sleep(2500);
const afterPause = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${freshWid}/agents", { credentials: "include" });
  const agents = await res.json();
  return agents.find((a) => a.id === ${JSON.stringify(agentId)})?.detail?.lifecycle ?? "missing";
})()`);
check("pause transitions the lifecycle server-side", afterPause === "paused", afterPause);

// resume restores active state
await navigate(`${base}/w/${freshWid}`);
await sleep(2000);
await cdp.evaluate(`(() => {
  const nav = [...document.querySelectorAll("button, a")];
  nav.find((b) => b.textContent?.trim() === "Agents")?.click();
})()`);
await sleep(1500);
await cdp.evaluate(`document.querySelector(".v2-card button")?.click()`);
await sleep(800);
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll(".v2-card button")];
  buttons.find((b) => b.textContent?.trim() === "Resume")?.click();
})()`);
await sleep(2500);
const afterResume = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${freshWid}/agents", { credentials: "include" });
  const agents = await res.json();
  return agents.find((a) => a.id === ${JSON.stringify(agentId)})?.detail?.lifecycle ?? "missing";
})()`);
check("resume restores active lifecycle", afterResume === "active", afterResume);


// the remove path on a second agent: terminal, tasks return, row departs
const secondAgent = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${freshWid}/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ name: "remove-me", platform: "openai" }),
  });
  const body = await res.json();
  return body.agent?.id ?? body.id;
})()`);
await sleep(500);
const removeResult = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${freshWid}/agents/" + ${JSON.stringify(secondAgent)} + "/remove", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: "{}",
  });
  return { status: res.status, body: await res.json().catch(() => null) };
})()`);
check("remove transitions the lifecycle server-side", removeResult.status === 200 && removeResult.body?.state === "removed", JSON.stringify(removeResult).slice(0, 140));

// disconnect invalidates everything and the badge shows it. the confirm
// override is re-applied because the resume step re-navigated the page,
// which resets window state.
await cdp.evaluate(`window.confirm = () => true`);
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll(".v2-card button")];
  buttons.find((b) => b.textContent?.trim() === "Disconnect")?.click();
})()`);
await sleep(2500);
const afterDisconnect = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${freshWid}/agents", { credentials: "include" });
  const agents = await res.json();
  const a = agents.find((x) => x.id === ${JSON.stringify(agentId)});
  return { lifecycle: a?.detail?.lifecycle, mode: a?.detail?.delivery?.mode };
})()`);
check("disconnect kills the lifecycle server-side", afterDisconnect?.lifecycle === "disconnected", JSON.stringify(afterDisconnect));
check("disconnected agent reads offline", afterDisconnect?.mode === "offline", afterDisconnect?.mode ?? "none");
await cdp.evaluate(`(() => {
  const nav = [...document.querySelectorAll("button, a")];
  nav.find((b) => b.textContent?.trim() === "Agents")?.click();
})()`);
await sleep(1500);
await shot("04-after-disconnect");

// deletion requires the two-step confirmation: first click shows the preview.
// the card may already be open from the disconnect step, so only expand it
// when the manage section is absent.
await cdp.evaluate(`(() => {
  const card = document.querySelector(".v2-card");
  if (card && !/Delete permanently/.test(card.textContent ?? "")) {
    card.querySelector("button")?.click();
  }
})()`);
await sleep(800);
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll(".v2-card button")];
  buttons.find((b) => b.textContent?.includes("Delete permanently"))?.click();
})()`);
await sleep(1200);
await shot("05-delete-preview");
const previewText = await cdp.evaluate(`document.querySelector(".v2-card")?.textContent ?? ""`);
check("deletion shows the affected-data preview before confirming", /Destroyed:/.test(previewText) && /Preserved:/.test(previewText));
const stillThere = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${freshWid}/agents", { credentials: "include" });
  const agents = await res.json();
  return agents.some((a) => a.id === ${JSON.stringify(agentId)});
})()`);
check("the preview click alone deletes nothing", stillThere === true);

// confirming scrubs the identity
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll(".v2-card button")];
  buttons.find((b) => b.textContent?.includes("Confirm permanent deletion"))?.click();
})()`);
await sleep(2500);
const afterDelete = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/workspaces/${freshWid}/agents", { credentials: "include" });
  const agents = await res.json();
  const id = ${JSON.stringify(agentId)};
  const { connections } = await (await fetch("/api/v2/workspaces/${freshWid}/connections", {credentials: "include"})).json();
  return res.ok && !agents.some(a => a.id === id) && !connections.some(c => c.agentId === id)
    && !document.querySelector('[data-agent-id="' + id + '"]');
})()`);
check("confirmed deletion removes the card and its routes", afterDelete === true);
await navigate(`${base}/w/${freshWid}`);
await sleep(2200);
await cdp.evaluate(`[...document.querySelectorAll("button,a")].find(b => b.textContent.trim() === "Agents")?.click()`);
await sleep(1200);
check("the roster remains empty after reload", await cdp.evaluate(`document.body.textContent.includes("No agents yet.")`));

// the roster itself must lose the row: a tombstone in the management list
// is what made deletion look like it did nothing.
await sleep(1500);
const rosterStillThere = await cdp.evaluate(`[...document.querySelectorAll(".v2-card")].some((card) => card.textContent?.includes("Former agent"))`);
check("deleted agent leaves the management roster", !rosterStillThere);

const passed = results.filter((r) => r.ok).length;
console.log(`\\n${passed}/${results.length} lifecycle checks passed`);
chrome.kill("SIGTERM");
process.exit(passed === results.length ? 0 : 1);
