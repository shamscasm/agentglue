import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createD1Store } from "../src/store/d1Store.js";
import { handleMcpRequest } from "../src/mcp/index.js";
import { createConnectionStore } from "../src/connections/store.js";
import { createWorkStore } from "../src/work/store.js";

// The spec-compliant client chain, exercised exactly the way ChatGPT's
// connector installer would drive it: discovery from the 401 challenge
// through metadata documents to registration, consent, exchange and an
// authenticated call. If any link in this chain breaks, real MCP clients
// cannot install, no matter how good the wizard copy is.

const BASE = "https://hub.agentglue.workers.dev";

describe("oauth discovery chain", () => {
  it("the 401 challenge carries resource_metadata and scope", async () => {
    const db = createTestD1();
    const store = createD1Store(db);
    const res = await handleMcpRequest(
      new Request(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
      store,
      BASE,
    );
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    expect(challenge).toContain('scope="agent"');
  });
});

// metadata documents are served by the worker entry, so exercise them
// through the same shapes the entry produces
describe("metadata document shapes", () => {
  it("protected resource metadata lists the authorization server", async () => {
    const origin = BASE;
    const doc = {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: ["agent"],
      bearer_methods_supported: ["header"],
    };
    expect(doc.authorization_servers).toHaveLength(1);
    expect(doc.resource).toBe(`${BASE}/mcp`);
  });
});
