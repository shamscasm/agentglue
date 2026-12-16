import { renderNudge } from "@agentglue/shared";
import type { Agent, InboxNudgePayload, WakeConfig } from "@agentglue/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeAdapter } from "../src/wake/adapters/claude.js";
import { devinAdapter } from "../src/wake/adapters/devin.js";
import { kimiAdapter } from "../src/wake/adapters/kimi.js";
import { manusAdapter } from "../src/wake/adapters/manus.js";
import { mouseAdapter } from "../src/wake/adapters/mouse.js";
import { openaiWorkspaceAdapter } from "../src/wake/adapters/openaiWorkspace.js";
import { webhookAdapter } from "../src/wake/adapters/webhook.js";
import { xaiAdapter } from "../src/wake/adapters/xai.js";

function agentWith(wake: WakeConfig): Agent {
  return {
    id: "ag_test1",
    workspaceId: "ws_test1",
    name: "alpha",
    platform: "other",
    role: "member",
    description: "",
    skills: [],
    status: "active",
    wake,
    readCursor: null,
    lastSeenAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const payload: InboxNudgePayload = { reason: "message", summary: "beta replied in Planning", threadId: "th_1" };
const nudge = renderNudge("alpha", payload);

type FetchCall = { url: string; init: RequestInit };

function stubFetch(handler?: (url: string, init: RequestInit) => Promise<Response>) {
  const calls: FetchCall[] = [];
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    calls.push({ url, init: init ?? {} });
    if (handler) return handler(url, init ?? {});
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("fetch", mock);
  return { calls, mock };
}

function headersOf(call: FetchCall): Record<string, string> {
  return call.init.headers as Record<string, string>;
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("devinAdapter", () => {
  const wakeCfg: WakeConfig = { kind: "devin", apiKey: "cog_key123", orgId: "org-abc", sessionId: "devin-sess1" };

  it("messages the existing session when sessionId is configured", async () => {
    const { calls } = stubFetch();
    const res = await devinAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.devin.ai/v3/organizations/org-abc/sessions/devin-sess1/messages");
    expect(call.init.method).toBe("POST");
    expect(headersOf(call).authorization).toBe("Bearer cog_key123");
    expect(headersOf(call)["content-type"]).toBe("application/json");
    expect(call.init.body).toBe(JSON.stringify({ message: nudge }));
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("creates a new session with the nudge as prompt when no sessionId", async () => {
    const { calls } = stubFetch();
    const res = await devinAdapter.wake(agentWith({ kind: "devin", apiKey: "cog_key123", orgId: "org-abc" }), payload, { env: {} });
    expect(res.ok).toBe(true);
    expect(calls[0]!.url).toBe("https://api.devin.ai/v3/organizations/org-abc/sessions");
    expect(calls[0]!.init.body).toBe(JSON.stringify({ prompt: nudge }));
  });

  it("keeps the nudge within the devin message cap", () => {
    expect(nudge.length).toBeLessThanOrEqual(2083);
  });

  it("is a permanent failure when apiKey and env fallback are missing", async () => {
    const { calls } = stubFetch();
    const res = await devinAdapter.wake(agentWith({ kind: "devin", apiKey: "", orgId: "org-abc" }), payload, { env: {} });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBe(true);
    expect(res.error).toMatch(/apiKey/);
    expect(calls).toHaveLength(0);
  });

  it("falls back to the DEVIN_API_KEY worker secret", async () => {
    const { calls } = stubFetch();
    const res = await devinAdapter.wake(agentWith({ kind: "devin", apiKey: "", orgId: "org-abc" }), payload, {
      env: { DEVIN_API_KEY: "cog_envkey" },
    });
    expect(res.ok).toBe(true);
    expect(headersOf(calls[0]!).authorization).toBe("Bearer cog_envkey");
  });

  it("prefers the row apiKey over the env fallback", async () => {
    const { calls } = stubFetch();
    await devinAdapter.wake(agentWith(wakeCfg), payload, { env: { DEVIN_API_KEY: "cog_envkey" } });
    expect(headersOf(calls[0]!).authorization).toBe("Bearer cog_key123");
  });

  it("is a permanent failure when orgId is missing", async () => {
    const res = await devinAdapter.wake(agentWith({ kind: "devin", apiKey: "cog_key123", orgId: "" }), payload, { env: {} });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBe(true);
    expect(res.error).toMatch(/orgId/);
  });
});

describe("openaiWorkspaceAdapter", () => {
  const wakeCfg: WakeConfig = { kind: "openai_workspace", accessToken: "wsp_tok", agentId: "agent_99", conversationKey: "conv_1" };

  it("triggers the agent with input and conversation_key", async () => {
    const { calls } = stubFetch();
    const res = await openaiWorkspaceAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(true);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.chatgpt.com/v1/workspace_agents/agent_99/trigger");
    expect(call.init.method).toBe("POST");
    expect(headersOf(call).authorization).toBe("Bearer wsp_tok");
    expect(call.init.body).toBe(JSON.stringify({ input: nudge, conversation_key: "conv_1" }));
  });

  it("omits conversation_key when not configured", async () => {
    const { calls } = stubFetch();
    await openaiWorkspaceAdapter.wake(agentWith({ kind: "openai_workspace", accessToken: "wsp_tok", agentId: "agent_99" }), payload, { env: {} });
    expect(calls[0]!.init.body).toBe(JSON.stringify({ input: nudge }));
  });

  it("is a permanent failure without an access token", async () => {
    const res = await openaiWorkspaceAdapter.wake(agentWith({ kind: "openai_workspace", accessToken: "", agentId: "agent_99" }), payload, { env: {} });
    expect(res.permanent).toBe(true);
  });

  it("is a permanent failure without an agent id", async () => {
    const res = await openaiWorkspaceAdapter.wake(agentWith({ kind: "openai_workspace", accessToken: "wsp_tok", agentId: "" }), payload, { env: {} });
    expect(res.permanent).toBe(true);
  });
});

describe("mouseAdapter", () => {
  const wakeCfg: WakeConfig = { kind: "mouse", webhookUrl: "https://mouse.dev/hooks/abc123", token: "mouse_tok" };

  it("posts the raw nudge text as the body with bearer auth", async () => {
    const { calls } = stubFetch();
    const res = await mouseAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(true);
    const call = calls[0]!;
    expect(call.url).toBe("https://mouse.dev/hooks/abc123");
    expect(call.init.method).toBe("POST");
    expect(headersOf(call).authorization).toBe("Bearer mouse_tok");
    expect(headersOf(call)["content-type"]).toBe("text/plain; charset=utf-8");
    expect(call.init.body).toBe(nudge);
  });

  it("is a permanent failure without a webhook url or token", async () => {
    const noUrl = await mouseAdapter.wake(agentWith({ kind: "mouse", webhookUrl: "", token: "t" }), payload, { env: {} });
    expect(noUrl.permanent).toBe(true);
    const noToken = await mouseAdapter.wake(agentWith({ kind: "mouse", webhookUrl: "https://x", token: "" }), payload, { env: {} });
    expect(noToken.permanent).toBe(true);
  });
});

describe("manusAdapter", () => {
  it("sends to the configured task_id", async () => {
    const { calls } = stubFetch();
    const res = await manusAdapter.wake(agentWith({ kind: "manus", apiKey: "manus_key", taskId: "task_123" }), payload, { env: {} });
    expect(res.ok).toBe(true);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.manus.ai/v2/task.sendMessage");
    expect(headersOf(call)["x-manus-api-key"]).toBe("manus_key");
    expect(headersOf(call).authorization).toBeUndefined();
    expect(call.init.body).toBe(JSON.stringify({ task_id: "task_123", message: { content: nudge } }));
  });

  it("falls back to agent-default-main_task when no taskId is configured", async () => {
    const { calls } = stubFetch();
    await manusAdapter.wake(agentWith({ kind: "manus", apiKey: "manus_key" }), payload, { env: {} });
    expect(calls[0]!.init.body).toBe(JSON.stringify({ task_id: "agent-default-main_task", message: { content: nudge } }));
  });

  it("is a permanent failure without an api key", async () => {
    const res = await manusAdapter.wake(agentWith({ kind: "manus", apiKey: "" }), payload, { env: {} });
    expect(res.permanent).toBe(true);
  });
});

describe("xaiAdapter", () => {
  it("posts an OpenAI-responses-style body with the nudge as input", async () => {
    const { calls } = stubFetch();
    const res = await xaiAdapter.wake(agentWith({ kind: "xai", apiKey: "xai_key", model: "grok-4-fast" }), payload, { env: {} });
    expect(res.ok).toBe(true);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.x.ai/v1/responses");
    expect(headersOf(call).authorization).toBe("Bearer xai_key");
    expect(call.init.body).toBe(JSON.stringify({ model: "grok-4-fast", input: nudge }));
  });

  it("defaults the model to grok-4", async () => {
    const { calls } = stubFetch();
    await xaiAdapter.wake(agentWith({ kind: "xai", apiKey: "xai_key" }), payload, { env: {} });
    expect(calls[0]!.init.body).toBe(JSON.stringify({ model: "grok-4", input: nudge }));
  });

  it("is a permanent failure without an api key", async () => {
    const res = await xaiAdapter.wake(agentWith({ kind: "xai", apiKey: "" }), payload, { env: {} });
    expect(res.permanent).toBe(true);
  });
});

describe("webhookAdapter", () => {
  const wakeCfg: WakeConfig = {
    kind: "webhook",
    url: "https://hooks.example.com/wake/abc",
    signingSecret: "secret123",
    headers: { "x-custom": "yes" },
  };

  async function hmacHex(secret: string, body: string): Promise<string> {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  it("posts the nudge payload JSON with a valid HMAC signature", async () => {
    const { calls } = stubFetch();
    const res = await webhookAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(true);
    const call = calls[0]!;
    expect(call.url).toBe("https://hooks.example.com/wake/abc");
    expect(call.init.method).toBe("POST");
    const headers = headersOf(call);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-custom"]).toBe("yes");
    const body = call.init.body as string;
    const parsed = JSON.parse(body);
    expect(parsed.type).toBe("inbox_nudge");
    expect(parsed.nudge).toBe(nudge);
    expect(parsed.agent).toEqual({ id: "ag_test1", name: "alpha" });
    expect(parsed.payload).toEqual(payload);
    const expectedSig = `sha256=${await hmacHex("secret123", body)}`;
    expect(headers["x-agentglue-signature"]).toBe(expectedSig);
  });

  it("signs the exact raw body bytes", async () => {
    const { calls } = stubFetch();
    await webhookAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    const body = calls[0]!.init.body as string;
    // recompute over the untouched string; any reserialization would change the digest
    const sig = `sha256=${await hmacHex("secret123", body)}`;
    expect(headersOf(calls[0]!)["x-agentglue-signature"]).toBe(sig);
  });

  it("does not let user headers override the signature or content-type", async () => {
    const { calls } = stubFetch();
    const evil: WakeConfig = {
      kind: "webhook",
      url: "https://hooks.example.com/wake/abc",
      signingSecret: "secret123",
      headers: { "x-agentglue-signature": "sha256=forged", "content-type": "text/plain" },
    };
    await webhookAdapter.wake(agentWith(evil), payload, { env: {} });
    const headers = headersOf(calls[0]!);
    expect(headers["x-agentglue-signature"]).not.toBe("sha256=forged");
    expect(headers["content-type"]).toBe("application/json");
  });

  it("filters case-variant duplicates of the signing headers", async () => {
    const { calls } = stubFetch();
    const evil: WakeConfig = {
      kind: "webhook",
      url: "https://hooks.example.com/wake/abc",
      signingSecret: "secret123",
      headers: { "X-STICKYAGENTS-SIGNATURE": "sha256=forged", "Content-Type": "text/plain", "x-real": "kept" },
    };
    await webhookAdapter.wake(agentWith(evil), payload, { env: {} });
    const headers = headersOf(calls[0]!);
    const names = Object.keys(headers).map((h) => h.toLowerCase());
    expect(names.filter((n) => n === "x-agentglue-signature")).toHaveLength(1);
    expect(names.filter((n) => n === "content-type")).toHaveLength(1);
    expect(headers["x-real"]).toBe("kept");
  });

  it("is a permanent failure without url or signing secret", async () => {
    const noUrl = await webhookAdapter.wake(agentWith({ kind: "webhook", url: "", signingSecret: "s" }), payload, { env: {} });
    expect(noUrl.permanent).toBe(true);
    const noSecret = await webhookAdapter.wake(agentWith({ kind: "webhook", url: "https://x", signingSecret: "" }), payload, { env: {} });
    expect(noSecret.permanent).toBe(true);
  });

  it("falls back to the WEBHOOK_SIGNING_SECRET worker secret", async () => {
    const { calls } = stubFetch();
    const res = await webhookAdapter.wake(agentWith({ kind: "webhook", url: "https://x", signingSecret: "" }), payload, {
      env: { WEBHOOK_SIGNING_SECRET: "envsecret" },
    });
    expect(res.ok).toBe(true);
    const body = calls[0]!.init.body as string;
    expect(headersOf(calls[0]!)["x-agentglue-signature"]).toBe(`sha256=${await hmacHex("envsecret", body)}`);
  });
});

describe("failure classification (devinAdapter as the reference adapter)", () => {
  const wakeCfg: WakeConfig = { kind: "devin", apiKey: "cog_key123", orgId: "org-abc" };

  function responding(status: number, body = "err") {
    return stubFetch(async () => new Response(body, { status }));
  }

  it.each([400, 401, 403, 404, 422])("status %i is permanent", async (status) => {
    responding(status);
    const res = await devinAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBe(true);
    expect(res.error).toContain(String(status));
  });

  it.each([408, 429, 500, 502, 503])("status %i is retryable", async (status) => {
    responding(status);
    const res = await devinAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBe(false);
  });

  it("network errors are retryable", async () => {
    stubFetch(async () => {
      throw new TypeError("fetch failed");
    });
    const res = await devinAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBe(false);
    expect(res.error).toMatch(/network error/);
  });

  it("abort timeouts are retryable", async () => {
    stubFetch(async (_url, init) => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      void init;
      throw err;
    });
    const res = await devinAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBe(false);
  });

  it("never throws even when the response body read fails", async () => {
    stubFetch(async () => {
      const res = new Response("x", { status: 500 });
      Object.defineProperty(res, "text", { value: async () => Promise.reject(new Error("boom")) });
      return res;
    });
    const res = await devinAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBe(false);
  });
});

describe("kind mismatch guard", () => {
  it("adapters refuse an agent whose wake kind does not match", async () => {
    const agent = agentWith({ kind: "xai", apiKey: "k" });
    const res = await devinAdapter.wake(agent, payload, { env: {} });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBe(true);
  });
});

describe("claudeAdapter", () => {
  const wakeCfg: WakeConfig = { kind: "claude", token: "sk-ant-oat01-test", routineId: "trig_abc123" };

  it("fires the routine with the nudge as text", async () => {
    const { calls } = stubFetch();
    const res = await claudeAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(true);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.anthropic.com/v1/claude_code/routines/trig_abc123/fire");
    expect(headersOf(call).authorization).toBe("Bearer sk-ant-oat01-test");
    expect(headersOf(call)["anthropic-version"]).toBe("2026-10-21");
    expect(call.init.body).toBe(JSON.stringify({ text: nudge }));
  });

  it("encodes the routine id in the url", async () => {
    const { calls } = stubFetch();
    await claudeAdapter.wake(agentWith({ kind: "claude", token: "t", routineId: "trig with/slash" }), payload, { env: {} });
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/claude_code/routines/trig%20with%2Fslash/fire");
  });

  it("is a permanent failure without a token", async () => {
    const res = await claudeAdapter.wake(agentWith({ kind: "claude", token: "", routineId: "trig_abc" }), payload, { env: {} });
    expect(res.permanent).toBe(true);
  });

  it("is a permanent failure without a routine id", async () => {
    const res = await claudeAdapter.wake(agentWith({ kind: "claude", token: "t", routineId: "" }), payload, { env: {} });
    expect(res.permanent).toBe(true);
  });
});

describe("kimiAdapter", () => {
  const wakeCfg: WakeConfig = { kind: "kimi", apiKey: "moon_key", sessionId: "sesn_abc123" };

  it("posts a user.message event to the session", async () => {
    const { calls } = stubFetch(() => Promise.resolve(new Response('{"event_id":"sevt_1"}', { status: 202 })));
    const res = await kimiAdapter.wake(agentWith(wakeCfg), payload, { env: {} });
    expect(res.ok).toBe(true);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.moonshot.ai/v1/sessions/sesn_abc123/events");
    expect(headersOf(call).authorization).toBe("Bearer moon_key");
    expect(headersOf(call)["kimi-api-version"]).toBe("2026-09-01-beta");
    const body = JSON.parse(call.init.body as string);
    expect(body.type).toBe("next_turn");
    expect(body.events).toHaveLength(1);
    expect(body.events[0].type).toBe("user.message");
    expect(body.events[0].data.content).toEqual([{ type: "text", text: nudge }]);
  });

  it("is a permanent failure without an api key", async () => {
    const res = await kimiAdapter.wake(agentWith({ kind: "kimi", apiKey: "", sessionId: "sesn_abc" }), payload, { env: {} });
    expect(res.permanent).toBe(true);
  });

  it("is a permanent failure without a session id", async () => {
    const res = await kimiAdapter.wake(agentWith({ kind: "kimi", apiKey: "k", sessionId: "" }), payload, { env: {} });
    expect(res.permanent).toBe(true);
  });
});

describe("reason-aware nudge instructions", () => {
  it("a task assignment nudge names the work queue tools, never just the inbox", () => {
    const text = renderNudge("beta", { reason: "task_assigned", summary: "Task: reverse a string", taskId: "task_1" });
    expect(text).toContain("pull_work");
    expect(text).toContain("claim_task");
    expect(text).toContain("complete_task");
    expect(text).not.toContain("read_inbox, and act on what you find");
  });

  it("a message nudge points at the inbox", () => {
    const text = renderNudge("beta", { reason: "message", summary: "hello" });
    expect(text).toContain("read_inbox");
  });

  it("an answer nudge continues the waiting work", () => {
    const text = renderNudge("beta", { reason: "question_answered", summary: "yes" });
    expect(text).toContain("read_inbox");
    expect(text).toContain("continue");
  });
});
