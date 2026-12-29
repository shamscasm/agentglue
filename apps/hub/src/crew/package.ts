import type { Env } from "../env.js";

// The connector, served by the hub it talks to. npx keeps whatever it once
// got from a URL, so the URL carries a fingerprint of the contents: a new
// release is a new URL. In the path, because an unquoted ? fails in zsh.

const ASSET = "/agentglue.tgz";

// The asset binding answers unknown paths with the web app. npm would keep
// that page as if it were the package, so it has to become a real 404.
async function find(env: Env, origin: string, method: "GET" | "HEAD"): Promise<Response | null> {
  if (!env.ASSETS) return null;
  const found = await env.ASSETS.fetch(new Request(`${origin}${ASSET}`, { method }));
  return found.ok && !found.headers.get("content-type")?.includes("text/html") ? found : null;
}

export async function connectorUrl(env: Env, base: string): Promise<string> {
  const found = await find(env, base, "HEAD").catch(() => null);
  const mark = found?.headers.get("etag")?.replace(/[^a-z0-9]/gi, "").slice(0, 10);
  return mark ? `${base}/get/${mark}${ASSET}` : `${base}${ASSET}`;
}

export async function serveConnector(env: Env, url: string): Promise<Response> {
  const found = await find(env, new URL(url).origin, "GET");
  if (!found) return new Response("This hub was built without the connector. Run: npm run build -w @agentglue/dashboard\n", { status: 404 });
  return new Response(found.body, { headers: { "content-type": "application/gzip", "cache-control": "no-cache" } });
}
