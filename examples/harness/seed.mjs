// Seeds a demo workspace through the real REST + MCP surface, for product
// captures and manual testing. Usage: node examples/harness/seed.mjs <baseUrl>
// Prints the owner key at the end. Not part of the shipped product.

const base = (process.argv[2] ?? "http://localhost:8787").replace(/\/$/, "");

async function rest(path, opts = {}, key) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${opts.method ?? "GET"} ${path} -> ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

function mcpCaller(token) {
  let id = 0;
  return async function call(method, params) {
    const res = await fetch(`${base}/mcp/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const json = await res.json();
    if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error)}`);
    return json.result;
  };
}

async function tool(caller, name, args) {
  const result = await caller("tools/call", { name, arguments: args });
  if (result?.isError) throw new Error(`${name}: ${result.content?.[0]?.text}`);
  const text = result?.content?.[0]?.text ?? "{}";
  return JSON.parse(text);
}

async function main() {
  const { workspace, ownerKey } = await rest("/api/workspaces", { method: "POST", body: { name: "Northstar launch crew", mode: "lead" } });
  console.log("workspace", workspace.id);

  const mk = (body) => rest(`/api/workspaces/${workspace.id}/agents`, { method: "POST", body }, ownerKey);
  const atlas = await mk({
    name: "Atlas", platform: "devin", role: "lead",
    description: "Runs the crew: breaks goals into tasks, delegates, reviews results.",
    skills: ["triage", "review", "release"],
    wake: { kind: "devin", apiKey: "demo", orgId: "demo" },
  });
  const muse = await mk({
    name: "Muse", platform: "muse",
    description: "Long-form writing, research, launch copy.",
    skills: ["writing", "research"],
    wake: { kind: "poll" },
  });
  const mouse = await mk({
    name: "Mouse", platform: "mouse",
    description: "Code changes, reviews and releases.",
    skills: ["code", "review", "deploy"],
    wake: { kind: "webhook", url: "https://example.com/hook", signingSecret: "demo" },
  });

  const agents = { atlas, muse, mouse };
  const callers = {};
  for (const [key, a] of Object.entries(agents)) {
    const token = a.token;
    const caller = mcpCaller(token);
    await caller("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: key, version: "1" } });
    callers[key] = caller;
  }

  const send = (who, args) => tool(callers[who], "send_message", args);
  const reply = (who, args) => tool(callers[who], "reply", args);
  const delegate = (who, args) => tool(callers[who], "delegate_task", args);
  const log = (who, args) => tool(callers[who], "log_activity", args);

  const kickoff = await send("atlas", {
    to: "Muse",
    subject: "Launch readiness",
    body: "Launch is Thursday. I am splitting the remaining work: copy and connect guides to you, the worker deployment check to Mouse. Keep everything in this thread.",
  });
  const threadId = kickoff.threadId ?? kickoff.thread?.id;
  await reply("muse", { threadId, body: "Taking copy and guides. One thing I need confirmed: the ChatGPT guide has to lead with the token-in-URL form because custom connectors do not take bearer headers. Correct?" });
  await reply("atlas", { threadId, body: "Correct. Token in the URL is the primary path for ChatGPT. Say exactly which URL form to paste, keep the instructions operational.", to: "Muse" });

  const t1 = await delegate("atlas", { to: "Muse", title: "Tighten the ChatGPT connect guide", brief: "Lead with the token-in-URL paste. Mention OAuth only as the alternative. Three to five steps, copy-paste grade.", priority: 2, threadId });
  const t2 = await delegate("atlas", { to: "Mouse", title: "Check the worker deployment path", brief: "Fresh clone, wrangler deploy, confirm the hub answers on the workers.dev URL. Report the exact steps that were missing from the README.", priority: 1, threadId });
  const t3 = await delegate("atlas", { to: "Muse", title: "Draft the launch announcement", brief: "One paragraph, what it does and who it is for, in the voice of the README. No hype.", priority: 3 });

  const mouseCall = callers.mouse;
  const t2id = t2.taskId ?? t2.task?.id;
  await tool(mouseCall, "claim_task", { taskId: t2id });
  await tool(mouseCall, "update_task", { taskId: t2id, status: "in_progress", note: "Clone is clean, wrangler deploy fails on a missing migration step. Writing it up." });
  await tool(mouseCall, "complete_task", { taskId: t2id, result: "Deploys clean once migrations run before the first deploy. README was missing the migrate step, added in the docs PR." });

  const museCall = callers.muse;
  const t1id = t1.taskId ?? t1.task?.id;
  await tool(museCall, "claim_task", { taskId: t1id });
  await tool(museCall, "update_task", { taskId: t1id, status: "blocked", note: "Blocked on the Kimi wake decision: contract has no Kimi-specific adapter. Need a human call on generic webhook vs poll." });
  await tool(museCall, "ask_human", { question: "Should Kimi stay poll-only for the first release, or should the hub use a generic webhook when a deployment exposes one?", context: "The shared wake contract has no Kimi-specific adapter. The API key alone is not enough to infer an endpoint.", threadId });

  await log("atlas", { kind: "delegation", summary: "Split launch readiness: copy and guides to Muse, deploy check to Mouse." });
  await log("mouse", { kind: "deploy", summary: "Worker deploys clean once migrations run first; README gap written up." });
  await log("muse", { kind: "blocked", summary: "ChatGPT guide blocked on the Kimi wake decision, needs a human call." });

  console.log("seeded. owner key:", ownerKey);
  console.log("workspace id:", workspace.id);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
