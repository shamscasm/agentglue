// Independent MCP agent client. Speaks the real protocol over HTTP against
// a live hub: initialize, tools/list, tools/call. No shortcuts, no test
// backdoors: everything this client does is exactly what a provider-hosted
// agent could do through the same endpoint.

export class McpAgentClient {
  constructor(baseUrl, token, { name = "client" } = {}) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.name = name;
    this.rpcId = 0;
    this.instructionsVersion = null;
    this.manifestVersion = null;
    this.tools = [];
    this.log = [];
  }

  async initialize() {
    const result = await this.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: this.name, version: "1.0.0" },
    });
    this.instructions = result.instructions ?? null;
    const list = await this.rpc("tools/list", {});
    this.tools = (list.tools ?? []).map((t) => t.name);
    this.manifestVersion = list._meta?.toolManifest ?? null;
    return result;
  }

  async rpc(method, params) {
    this.rpcId += 1;
    const res = await fetch(`${this.baseUrl}/mcp/${this.token}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: this.rpcId, method, params }),
    });
    if (!res.ok) throw new Error(`${this.name}: HTTP ${res.status} for ${method}`);
    const body = await res.json();
    if (body.error) throw new Error(`${this.name}: rpc error ${body.error.code}: ${body.error.message}`);
    return body.result;
  }

  async call(tool, args = {}) {
    const result = await this.rpc("tools/call", { name: tool, arguments: args });
    const text = result.content?.[0]?.text ?? "";
    if (result.isError) {
      const err = new Error(`${this.name}: ${tool} failed: ${text.slice(0, 200)}`);
      err.toolError = text;
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  }

  trace(action, data = {}) {
    this.log.push({ at: new Date().toISOString(), agent: this.name, action, ...data });
  }
}
