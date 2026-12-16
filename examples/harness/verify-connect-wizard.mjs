// Connect wizard verification: drives the rearchitected flows in a real
// browser against the real worker. Proves the connector guide renders honest
// steps, the conversation flow provisions an agent and the paste carries
// credentials, and the Agents badge flips from Unverified to Verified only
// after a real authenticated round trip.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import WebSocket from "ws";

const base = process.argv[2] ?? "http://localhost:8791";
const outDir = "/tmp/wizard-shots";
await mkdir(outDir, { recursive: true });

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/wizardtest-${process.pid}`,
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
    this.id = 0; this.pending = new Map(); this.listeners = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((res, rej) => { this.ws.once("open", res); this.ws.once("error", rej); });
    this.ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
        return;
      }
      for (const listener of this.listeners.get(m.method) ?? []) listener(m.params);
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

// sign in through the test idp chain
await navigate(`${base}/auth/google/start?return_to=/`);
for (let hop = 0; hop < 4; hop += 1) {
  const url = await cdp.evaluate("window.location.href");
  if (url.includes("/auth/test-idp/authorize") || url.includes("/auth/google/callback")) {
    await sleep(1500);
    continue;
  }
  break;
}
await sleep(2000);
const landedUrl = await cdp.evaluate("window.location.href");
check("signed in and landed in the shell", !landedUrl.includes("/auth/"), landedUrl.slice(0, 60));

// a fresh workspace per run makes the journey deterministic: onboarding
// tiles always show for a workspace with no agents, regardless of what
// earlier runs left behind
const freshWid = await cdp.evaluate(`(async () => {
  const res = await fetch("/api/v2/workspaces", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Wizard Test " + Date.now() }),
  });
  const body = await res.json();
  return body.workspace?.id ?? body.id ?? null;
})()`);
check("fresh workspace created for the run", Boolean(freshWid), freshWid ?? "none");
if (freshWid) {
  await navigate(base + "/w/" + freshWid);
  await sleep(1500);
}

// the onboarding platform picker is itself the wizard entry for a fresh
// workspace; clicking a tile opens the wizard with that platform preset.
// for the choose-phase checks we need the wizard's own choose screen, so
// open any tile then go back.
await sleep(1500);
await cdp.evaluate(`(() => {
  const tiles = [...document.querySelectorAll(".v2-tile-button")];
  tiles.find((t) => t.textContent?.includes("ChatGPT"))?.click();
})()`);
await sleep(1200);
await shot("01-wizard-open");
const wizardOpen = await cdp.evaluate(`Boolean(document.querySelector("dialog[open]"))`);
check("wizard opens from the platform picker", wizardOpen);

// the preset opened the chatgpt connector guide directly
await shot("02-chatgpt-guide");
const guideText = await cdp.evaluate(`document.querySelector("dialog[open]")?.textContent ?? ""`);
check("guide shows copyable connector url", guideText.includes("/mcp"), "");
check("guide never claims a prompt installs anything", !/paste this|paste the prompt|copy this instruction/i.test(guideText));
check("ChatGPT setup uses Plugins and gives a real verification step", /Plugins/.test(guideText) && /whoami/.test(guideText));
check("guide links directly to ChatGPT Plugins", await cdp.evaluate(`!!document.querySelector('dialog[open] a[href="https://chatgpt.com/plugins"]')`));
check("guide states what is needed instead of promising", /needs you to open|approved|waiting/i.test(guideText));
const copyUrlShown = await cdp.evaluate(`(() => {
  const code = document.querySelector("dialog[open] code");
  return code?.textContent ?? "";
})()`);
check("the copyable url is the plain mcp endpoint", copyUrlShown.endsWith("/mcp"), copyUrlShown.slice(-30));

// back to the wizard's own choose screen for the remaining platforms
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll("dialog[open] button")];
  buttons.find((b) => b.textContent?.trim() === "Back")?.click();
})()`);
await sleep(700);
const chatgptTile = await cdp.evaluate(`(() => {
  const tiles = [...document.querySelectorAll("dialog[open] .v2-tile-button")];
  const tile = tiles.find((t) => t.textContent?.includes("ChatGPT"));
  return tile?.textContent ?? "";
})()`);
check("chatgpt tile describes install not pasting", /install|connector|sign in/i.test(chatgptTile), chatgptTile.slice(0, 70));
await shot("01b-wizard-choose");

// claude deep link check: the link must point at the real claude.ai prefill
await cdp.evaluate(`(() => {
  const tiles = [...document.querySelectorAll("dialog[open] .v2-tile-button")];
  tiles.find((t) => t.textContent?.includes("Claude"))?.click();
})()`);
await sleep(900);
const claudeLink = await cdp.evaluate(`document.querySelector("dialog[open] a.v2-primary")?.href ?? ""`);
check("claude deep link is the real prefill url", claudeLink.startsWith("https://claude.ai/customize/connectors") && claudeLink.includes("connectorUrl="), claudeLink.slice(0, 80));

// muse is a connector flow now: the paste bootstraps oauth, never credentials
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll("dialog[open] button")];
  buttons.find((b) => b.textContent?.trim() === "Back")?.click();
})()`);
await sleep(600);
await cdp.evaluate(`(() => {
  const tiles = [...document.querySelectorAll("dialog[open] .v2-tile-button")];
  tiles.find((t) => t.textContent?.includes("Muse"))?.click();
})()`);
await sleep(1400);
await shot("03-muse-guide");
const museText = await cdp.evaluate(`document.querySelector("dialog[open]")?.textContent ?? ""`);
check("muse flow describes the oauth connector install", /connector/i.test(museText) && /oauth/i.test(museText));
const musePrompt = await cdp.evaluate(`document.querySelector("dialog[open] .v2-promptbox pre")?.textContent ?? ""`);
check("muse paste carries no credentials", !musePrompt.includes("agt_") && !/token/i.test(musePrompt));
check("muse paste is the documented custom connector format", musePrompt.includes("Create a Custom Connector") && musePrompt.includes("Auth: OAuth"));
check("muse paste points at the server url", musePrompt.includes("/mcp"));

// conversational platforms without oauth still provision through the wizard
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll("dialog[open] button")];
  buttons.find((b) => b.textContent?.trim() === "Back")?.click();
})()`);
await sleep(600);
await cdp.evaluate(`(() => {
  const tiles = [...document.querySelectorAll("dialog[open] .v2-tile-button")];
  tiles.find((t) => t.textContent?.includes("Devin"))?.click();
})()`);
await sleep(1400);
const secureSetup = await cdp.evaluate(`(async () => {
  const dialog = document.querySelector("dialog[open]");
  const url = "/api/workspaces/" + window.location.pathname.split("/")[2] + "/agents";
  const before = await (await fetch(url)).json();
  const button = [...dialog.querySelectorAll("button")].find(b => b.textContent === "Create private message");
  if (!button) return {};
  let copied = "";
  const clip = navigator.clipboard;
  const original = Object.getOwnPropertyDescriptor(clip, "writeText");
  Object.defineProperty(clip, "writeText", { configurable: true, value: async text => { copied = text; } });
  try {
    button.click();
    for (let i = 0; i < 50 && !dialog.textContent.includes("Copy the message"); i++) await new Promise(r => setTimeout(r, 100));
    [...dialog.querySelectorAll("button")].find(b => b.textContent === "Copy the message")?.click();
    const after = await (await fetch(url)).json();
    return {
      prepared: !before.some(a => a.platform === "devin") && after.length === before.length + 1,
      masked: !dialog.innerHTML.includes("/mcp/agt_") && dialog.textContent.includes("private access key"),
      valid: copied.includes("/mcp/agt_") && copied.includes("team_roster") && copied.includes("pull_work")
    };
  } finally {
    if (original) Object.defineProperty(clip, "writeText", original);
    else delete clip.writeText;
  }
})()`);
check("only deliberate creation provisions a Devin agent", secureSetup.prepared === true);
check("private credentials stay out of the rendered dialog", secureSetup.masked === true);
check("clipboard contains the private setup and team instructions", secureSetup.valid === true);

// close the wizard and inspect the agents page for the provisioned muse agent
await cdp.evaluate(`(() => {
  const buttons = [...document.querySelectorAll("dialog[open] button")];
  buttons.find((b) => /close/i.test(b.textContent ?? ""))?.click();
})()`);
await sleep(800);

// the badge honesty test needs the agents view; find the provisioned agent
const agentsRes = await cdp.evaluate(`(async () => {
  const wid = window.location.pathname.match(/^\\/w\\/([^/]+)/)?.[1];
  const agents = await (await fetch("/api/workspaces/" + wid + "/agents", { credentials: "include" })).json();
  const muse = agents.find((a) => a.platform === "devin");
  const conns = await (await fetch("/api/v2/workspaces/" + wid + "/connections", { credentials: "include" })).json();
  return { wid, museAgent: muse ?? null, connections: conns.connections ?? [] };
})()`);
check("conversational agent was provisioned by the wizard", Boolean(agentsRes.museAgent), agentsRes.museAgent?.name ?? "none");
const museConn = agentsRes.connections.find((c) => c.agentId === agentsRes.museAgent?.id);
check("provisioned agent reads unverified before any round trip", museConn?.evidence?.verification === "unverified", museConn?.evidence?.label ?? "no evidence");
check("evidence label never claims connection", !/^connected$/i.test(museConn?.evidence?.label ?? ""));

// now drive a real authenticated round trip with the provisioned token and
// watch the evidence flip. the token is not exposed to the ui, so extract
// it from a fresh provisioning call for verification purposes only.
const roundTrip = await cdp.evaluate(`(async () => {
  const created = await (await fetch("/api/workspaces/" + ${JSON.stringify(agentsRes.wid)} + "/agents", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Verification Probe", platform: "other", wake: { kind: "poll" } }),
  })).json();
  const call = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + created.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
  });
  const body = await call.json();
  const conns = await (await fetch("/api/v2/workspaces/" + ${JSON.stringify(agentsRes.wid)} + "/connections", { credentials: "include" })).json();
  const mine = (conns.connections ?? []).find((c) => c.agentId === created.agent.id);
  return { callOk: call.status === 200 && !body.error, evidence: mine?.evidence ?? null };
})()`);
check("real round trip succeeds with provisioned token", roundTrip.callOk);
check("evidence flips to verified after the round trip", roundTrip.evidence?.verification === "verified", roundTrip.evidence?.label ?? "none");
check("reachability reads manual after tool use", roundTrip.evidence?.reachability === "manual", roundTrip.evidence?.reachability ?? "none");

// the unverified agent card must offer recovery, not just a state label
const recoveryCheck = await cdp.evaluate(`(async () => {
  // close any dialog still open, then open the agents view via the sidebar nav
  document.querySelector("dialog[open]")?.close();
  await new Promise((r) => setTimeout(r, 500));
  const links = [...document.querySelectorAll("a, button")];
  const agentsNav = links.find((el) => (el.textContent ?? "").trim().toLowerCase() === "agents");
  agentsNav?.click();
  await new Promise((r) => setTimeout(r, 1600));
  // expand the never-connected agent card. the honest badge for an agent
  // whose credentials were never used is Needs attention, not Unverified:
  // the vocabulary changed when delivery states became evidence-backed.
  const cards = [...document.querySelectorAll(".v2-card")];
  for (const card of cards) {
    if (card.textContent?.includes("Devin") && /Needs attention|Unverified/.test(card.textContent ?? "")) {
      card.querySelector("button")?.click();
      await new Promise((r) => setTimeout(r, 700));
      break;
    }
  }
  const expanded = [...document.querySelectorAll(".v2-card")].find((c) => c.textContent?.includes("Not verified yet"));
  if (!expanded) return { found: false };
  // rotate for a fresh paste
  const rotateBtn = [...expanded.querySelectorAll("button")].find((b) => /rotate credentials/i.test(b.textContent ?? ""));
  rotateBtn?.click();
  await new Promise((r) => setTimeout(r, 1500));
  const pasteBox = expanded.querySelector(".v2-promptbox pre")?.textContent ?? "";
  return {
    found: true,
    explainsUnverified: /never used|stalled/i.test(expanded.textContent ?? ""),
    rotationProducesPaste: !pasteBox && !expanded.innerHTML.includes("/mcp/agt_") && expanded.textContent.includes("Copy the fresh paste"),
    debugSample: (expanded.textContent ?? "").slice(0, 200),
  };
})()`);
await shot("04-agents-recovery");
check("unverified agent card offers recovery", recoveryCheck.found === true);
check("recovery explains the state honestly", recoveryCheck.explainsUnverified === true);
check("rotation offers a private copy without displaying credentials", recoveryCheck.rotationProducesPaste === true);

// clean up the probe agent so the roster stays honest
await cdp.evaluate(`(async () => {
  const agents = await (await fetch("/api/workspaces/" + ${JSON.stringify(agentsRes.wid)} + "/agents", { credentials: "include" })).json();
  const probe = agents.find((a) => a.name === "Verification Probe");
  if (probe) {
    await fetch("/api/workspaces/" + ${JSON.stringify(agentsRes.wid)} + "/agents/" + probe.id, { method: "DELETE", credentials: "include" }).catch(() => {});
  }
})()`);

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} wizard verification checks passed`);
process.exit(passed === results.length ? 0 : 1);
