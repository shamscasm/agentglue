import { hashToken } from "@agentglue/shared";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// End-to-end test of the WorkspaceFeed Durable Object inside real workerd
// (miniflare, a transitive dependency of wrangler, used here for tests only).
// This covers what plain Node cannot: the 101 websocket upgrade, the hello
// frame, the 4401 close on bad owner keys, hibernation-api broadcast and the
// D1-backed key lookup. The worker under test is esbuilt from the real
// src/feed/workspaceFeed.ts, not a copy of it.

const here = path.dirname(fileURLToPath(import.meta.url));
const workspaceFeedEntry = path.resolve(here, "../src/feed/workspaceFeed.ts");

const GOOD_KEY = "ago_integrationgood";
const OTHER_KEY = "ago_integrationother";
const WS_ID = "wsint1";

interface WsProbe {
  ws: InstanceType<typeof WebSocket>;
  messages: string[];
  closes: { code: number; reason: string }[];
  opened: boolean;
}

function connect(url: string): WsProbe {
  const probe: WsProbe = { ws: null as never, messages: [], closes: [], opened: false };
  const ws = new WebSocket(url);
  probe.ws = ws;
  ws.addEventListener("open", () => {
    probe.opened = true;
  });
  ws.addEventListener("message", (event) => {
    probe.messages.push(String(event.data));
  });
  ws.addEventListener("close", (event) => {
    probe.closes.push({ code: event.code, reason: event.reason });
  });
  return probe;
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("WorkspaceFeed in workerd", () => {
  let mf: Miniflare;
  let base: URL;
  let tmp: string;

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "agentglue-feed-"));

    const entry = path.join(tmp, "entry.mjs");
    writeFileSync(
      entry,
      [
        `import { WorkspaceFeed } from ${JSON.stringify(workspaceFeedEntry)};`,
        "export { WorkspaceFeed };",
        "export default {",
        "  async fetch(request, env) {",
        `    const id = env.WORKSPACE_FEED.idFromName(${JSON.stringify(WS_ID)});`,
        "    const stub = env.WORKSPACE_FEED.get(id);",
        "    return stub.fetch(request);",
        "  },",
        "};",
        "",
      ].join("\n"),
    );

    const outfile = path.join(tmp, "worker.mjs");
    await build({
      entryPoints: [entry],
      outfile,
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      logLevel: "silent",
      // workerd provides node: builtins under nodejs_compat; bundling them
      // would both fail and shadow the real implementations
      external: ["node:*"],
    });

    // miniflare v5 takes the tool-builder config shape: an explicit worker
    // manifest, export declarations and typed env bindings.
    const bundled = readFileSync(outfile, "utf8");
    mf = new Miniflare({
      workers: [
        {
          config: {
            name: "feedtest",
            compatibilityDate: "2026-12-01",
            compatibilityFlags: ["nodejs_compat"],
            manifest: {
              mainModule: "worker.mjs",
              modulesRoot: tmp,
              modules: {
                "worker.mjs": { type: "esm", contents: bundled },
              },
            },
            exports: {
              WorkspaceFeed: { type: "durable-object", storage: "sqlite" },
            },
            env: {
              DB: { type: "d1", id: "integration-d1" },
              WORKSPACE_FEED: { type: "durable-object", worker: "feedtest", exportName: "WorkspaceFeed" },
            },
          },
        },
      ],
    } as never);
    base = await mf.ready;

    const db = await mf.getD1Database("DB");
    await db.exec("CREATE TABLE workspaces (id TEXT PRIMARY KEY, owner_key_hash TEXT NOT NULL)");
    await db
      .prepare("INSERT INTO workspaces (id, owner_key_hash) VALUES (?1, ?2), (?3, ?4)")
      .bind(WS_ID, await hashToken(GOOD_KEY), "wsother", await hashToken(OTHER_KEY))
      .run();
  }, 60_000);

  afterAll(async () => {
    await mf?.dispose();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  function wsUrl(key: string): string {
    const u = new URL(`/ws?key=${encodeURIComponent(key)}`, base);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    return u.href;
  }

  it("closes sockets with code 4401 on a bad owner key", async () => {
    const probe = connect(wsUrl("ago_wrong"));
    await waitFor(() => probe.closes.length > 0, "close frame");
    expect(probe.closes[0]!.code).toBe(4401);
    expect(probe.messages).toHaveLength(0);
  }, 20_000);

  it("closes sockets with code 4401 when the key owns a different workspace", async () => {
    const probe = connect(wsUrl(OTHER_KEY));
    await waitFor(() => probe.closes.length > 0, "close frame");
    expect(probe.closes[0]!.code).toBe(4401);
  }, 20_000);

  it("sends a hello frame on connect with a valid owner key", async () => {
    const probe = connect(wsUrl(GOOD_KEY));
    await waitFor(() => probe.messages.length > 0, "hello frame");
    expect(JSON.parse(probe.messages[0]!)).toEqual({ type: "hello" });
    probe.ws.close();
  }, 20_000);

  it("broadcasts published feed events to connected sockets verbatim", async () => {
    const probe = connect(wsUrl(GOOD_KEY));
    await waitFor(() => probe.messages.length > 0, "hello frame");
    expect(probe.messages).toHaveLength(1); // only the hello so far

    const event = {
      type: "activity",
      workspaceId: WS_ID,
      data: {
        id: "act_1",
        workspaceId: WS_ID,
        agentId: "ag_1",
        kind: "test",
        summary: "integration broadcast",
        refType: null,
        refId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    };
    const body = JSON.stringify(event);
    const res = await mf.dispatchFetch(new URL("/publish", base).href, { method: "POST", body });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; delivered: number };
    expect(json.delivered).toBeGreaterThanOrEqual(1);

    await waitFor(() => probe.messages.length >= 2, "broadcast frame");
    expect(probe.messages[1]).toBe(body);
    probe.ws.close();
  }, 20_000);

  it("rejects invalid publish bodies over HTTP too", async () => {
    const res = await mf.dispatchFetch(new URL("/publish", base).href, { method: "POST", body: "junk{" });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("validation");
  }, 20_000);
});
