// Minimal JSON-RPC 2.0 plumbing for the MCP endpoint.
//
// Hand-rolled on purpose. The alternatives were investigated and rejected:
// - agents@0.36.2 McpAgent is Durable-Object based (stateful sessions over
//   websocket hibernation) and is marked deprecated/feature-frozen. The
//   stateless helper it recommends (createStatelessMcpHandler) imports
//   @modelcontextprotocol/server, which is not installed, so it cannot even
//   be imported without adding dependencies.
// - @modelcontextprotocol/sdk@1.32.2 WebStandardStreamableHTTPServerTransport
//   does run stateless (verified against the installed package), but it forces
//   behaviors the contract forbids or does not want: it advertises
//   capabilities {tools: {listChanged: true}} instead of {tools: {}}, decorates
//   tool listings with experimental execution fields, requires building an
//   McpServer plus transport plus 13 tool registrations per request inside a
//   10ms CPU budget, and enforces its own strictness (Accept headers, ajv
//   result validation) that we cannot tune.
//
// The MCP surface we need is five methods (initialize, notifications/initialized,
//   ping, tools/list, tools/call), so a small exact implementation wins.

export type JsonRpcId = string | number | null;

export interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const SERVER_ERROR = -32000;

export function rpcResult(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcError {
  const error: JsonRpcError["error"] = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

export function isValidId(id: unknown): id is JsonRpcId {
  return typeof id === "string" || typeof id === "number" || id === null;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// The hub-wide HTTP error shape from CONTRACT.md: { error: { code, message } }.
export function httpError(status: number, code: string, message: string): Response {
  return jsonResponse({ error: { code, message } }, status);
}
