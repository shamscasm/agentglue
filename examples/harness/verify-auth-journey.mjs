// Full frontend-to-backend auth journey verification, driven through a real
// browser against the real worker. Landing -> Google sign-in -> auto-
// provisioned workspace -> sign-out -> sign-in again -> same workspace.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import WebSocket from "ws";

const base = process.argv[2] ?? "http://localhost:8788";
const outDir = "/tmp/auth-journey-shots";
await mkdir(outDir, { recursive: true });

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9700 + Math.floor(Math.random() * 200);
const chrome = spawn(chromePath, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/authjourney-${process.pid}`,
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
  once(method) {
    return new Promise((resolve) => {
      const listener = (params) => {
        this.listeners.set(method, (this.listeners.get(method) ?? []).filter((item) => item !== listener));
        resolve(params);
      };
      this.listeners.set(method, [...(this.listeners.get(method) ?? []), listener]);
    });
  }
  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "evaluation failed");
    return result.result?.value;
  }
}

await waitForDevtools();
const targetResponse = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent("about:blank")}`, { method: "PUT" });
const target = await targetResponse.json();
const cdp = new Cdp(target.webSocketDebuggerUrl);
await cdp.ready;
await cdp.send("Page.enable");
await cdp.send("Runtime.enable");

async function setViewport(width, height) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 700 });
}
async function goto(url) {
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.navigate", { url });
  await Promise.race([loaded, sleep(3000)]);
  await sleep(700);
}
async function shot(name) {
  const result = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(`${outDir}/${name}.png`, Buffer.from(result.data, "base64"));
  console.log(`shot: ${name}`);
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? ` (${detail})` : ""}`);
}

// --- 1. landing ---------------------------------------------------------
await setViewport(1440, 900);
await goto(`${base}/`);
await shot("01-landing-desktop");
const heroText = await cdp.evaluate(`document.querySelector(".lp-hero h1")?.textContent ?? ""`);
check("hero copy", /connect your ai bots in one go/i.test(heroText), heroText.slice(0, 60));
check("google cta present", await cdp.evaluate(`!!document.querySelector(".lp-btn-google")`));
check("logo in nav", await cdp.evaluate(`!!document.querySelector(".lp-nav-logo img")`));
check("about section present", await cdp.evaluate(`!!document.querySelector(".lp-about")`));
check("no legacy form on landing", await cdp.evaluate(`!document.querySelector("#signin-workspace")`));

// --- 2. click through google sign-in -------------------------------------
await cdp.evaluate(`document.querySelector(".lp-hero .lp-btn-google").click()`);
// the redirect chain: start -> test idp -> callback -> /w/:wid. poll the url.
let landed = "";
for (let i = 0; i < 30; i += 1) {
  landed = await cdp.evaluate(`location.pathname`);
  if (/^\/w\/ws_/.test(landed)) break;
  await sleep(400);
}
check("landed in workspace after sign-in", /^\/w\/ws_/.test(landed), landed);
await sleep(2200);
await shot("02-after-signin-shell");

const session = await cdp.evaluate(`fetch("/api/v2/session").then(r=>r.json())`);
check("session has user email", !!session?.user?.email, session?.user?.email ?? "none");
check("session has full name", !!session?.user?.fullName, session?.user?.fullName ?? "none");
check("session has workspaces", (session?.workspaces?.length ?? 0) === 1);
const firstWid = session?.workspaces?.[0]?.id;

// --- 3. logout, sign in again: same workspace, no duplicates -------------
await cdp.evaluate(`fetch("/api/v2/logout", { method: "POST" })`);
await goto(`${base}/`);
await cdp.evaluate(`document.querySelector(".lp-hero .lp-btn-google").click()`);
for (let i = 0; i < 30; i += 1) {
  const p = await cdp.evaluate(`location.pathname`);
  if (/^\/w\/ws_/.test(p)) break;
  await sleep(400);
}
await sleep(1500);
const session2 = await cdp.evaluate(`fetch("/api/v2/session").then(r=>r.json())`);
check("workspace restored on second sign-in", session2?.workspaces?.[0]?.id === firstWid, `${session2?.workspaces?.[0]?.id} vs ${firstWid}`);
check("no duplicate workspace created", (session2?.workspaces?.length ?? 0) === 1);

// --- 4. mobile -------------------------------------------------------------
await goto(`${base}/`);
await setViewport(390, 844);
await goto(`${base}/`);
await shot("03-landing-mobile");
check("no horizontal overflow on mobile", !(await cdp.evaluate(`document.documentElement.scrollWidth > window.innerWidth + 2`)));
await cdp.evaluate(`document.querySelector(".lp-about")?.scrollIntoView()`);
await sleep(700);
await shot("04-landing-mobile-about");
await cdp.evaluate(`document.querySelector("#integrations")?.scrollIntoView()`);
await sleep(700);
await shot("05-landing-mobile-integrations");

// --- 5. legacy access demoted but functional -------------------------------
// sign out first: a signed-in browser boots straight into the shell
await cdp.evaluate(`fetch("/api/v2/logout", { method: "POST" })`);
await setViewport(1440, 900);
await goto(`${base}/`);
const hasLegacyLink = await cdp.evaluate(`!!document.querySelector(".lp-footer-legacy")`);
check("advanced access link in footer", hasLegacyLink);
await cdp.evaluate(`document.querySelector(".lp-footer-legacy")?.click()`);
await sleep(900);
await shot("06-legacy-access");
check("legacy form reachable via advanced", await cdp.evaluate(`!!document.querySelector("#signin-workspace")`));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
cdp.ws.close();
chrome.kill("SIGTERM");
if (failed.length) process.exit(1);
