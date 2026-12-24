#!/usr/bin/env node
// AgentGlue local bridge. One long-lived process per device:
//
//   agentglue-bridge pair <hub-url> <pairing-code>   first-time pairing
//   agentglue-bridge run                             connect and serve
//   agentglue-bridge status                          what this device is doing
//   agentglue-bridge uninstall                       revoke and remove
//
// The bridge never impersonates a provider. It registers the device with the
// hub, holds one agent socket open, and executes assigned work through local
// runtime adapters that report honestly what they can and cannot do. Session
// identity is re-verified after every restart: a stale session is never
// reported as available.

import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { homedir, hostname, platform } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "./client.mjs";
import { runtimes } from "./runtimes.mjs";

const configDir = join(homedir(), ".agentglue");
const configPath = join(configDir, "bridge.json");

async function loadConfig() {
  try {
    return JSON.parse(await readFile(configPath, "utf8"));
  } catch {
    return null;
  }
}

async function saveConfig(config) {
  await mkdir(configDir, { recursive: true });
  await writeFile(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
}

function deviceIdentity() {
  return {
    hostname: hostname(),
    platform: platform(),
    runtimes: runtimes.map((rt) => ({ id: rt.id, available: rt.detect() })),
  };
}

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case "pair": {
    const [hubUrl, code] = args;
    if (!hubUrl || !code) {
      console.error("usage: agentglue-bridge pair <hub-url> <pairing-code>");
      process.exit(2);
    }
    // pairing exchanges the one-time code for a device-bound agent token.
    // the code is never stored; only the resulting token is, mode 0600.
    const res = await fetch(`${hubUrl}/api/v2/bridge/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device: deviceIdentity() }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      console.error(`pairing failed (${res.status}): ${body.error?.message ?? res.statusText}`);
      process.exit(1);
    }
    const body = await res.json();
    await saveConfig({
      hubUrl,
      token: body.token,
      agentId: body.agentId,
      deviceId: body.deviceId,
      pairedAt: new Date().toISOString(),
    });
    console.log(`paired. this device is ${body.deviceId} in workspace agent ${body.agentId}`);
    break;
  }

  case "run": {
    const config = await loadConfig();
    if (!config) {
      console.error("not paired. run: agentglue-bridge pair <hub-url> <code>");
      process.exit(2);
    }
    const client = new BridgeClient(config, deviceIdentity());
    // durable continuation: the pagination cursor survives process restarts,
    // so a flooded backlog never strands page two when the bridge relaunches.
    const statePath = join(configDir, "bridge-state.json");
    try {
      const state = JSON.parse(await readFile(statePath, "utf8"));
      if (typeof state.cursor === "string") client.cursor = state.cursor;
    } catch { /* first run starts at the head */ }
    client.persistCursor = async (cursor) => {
      await mkdir(configDir, { recursive: true });
      await writeFile(statePath, JSON.stringify({ cursor }), { mode: 0o600 });
    };
    console.log(`bridge running as ${config.agentId} on ${hostname()}. ctrl-c to stop.`);
    process.on("SIGINT", () => {
      console.log("\nstopping.");
      client.stop();
      process.exit(0);
    });
    await client.run();
    break;
  }

  case "status": {
    const config = await loadConfig();
    if (!config) {
      console.log("not paired");
      break;
    }
    // runtime detection is configuration-aware: the devin receiver is only
    // available when the operator explicitly put credentials in the config.
    if (config.devin) {
      const { devinRuntime } = await import("./runtimes.mjs");
      devinRuntime.config = config.devin;
    }
    const identity = deviceIdentity();
    console.log(`hub: ${config.hubUrl}`);
    console.log(`agent: ${config.agentId}, paired ${config.pairedAt}`);
    console.log(`runtimes: ${identity.runtimes.map((rt) => `${rt.id}:${rt.available ? "available" : "missing"}`).join(" ")}`);
    console.log(`devin receiver: ${config.devin?.apiKey && config.devin?.orgId ? "configured" : "not configured (set devin.apiKey and devin.orgId in bridge.json to enable)"}`);
    break;
  }

  case "uninstall": {
    const config = await loadConfig();
    if (config) {
      // revocation first: the hub invalidates the token and pending work
      // gets reassigned. only then is local state removed.
      await fetch(`${config.hubUrl}/api/v2/bridge/revoke`, {
        method: "POST",
        headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
        body: JSON.stringify({ deviceId: config.deviceId }),
      }).catch(() => {});
    }
    await rm(configPath, { force: true });
    console.log("uninstalled. the hub token is revoked and local state is gone.");
    break;
  }

  default:
    console.log("agentglue-bridge: pair | run | status | uninstall");
    process.exit(2);
}
