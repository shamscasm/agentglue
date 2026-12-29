import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Every route declared in a router file must be reachable through entry.ts.
// Twice now a route's tests passed against the isolated router while
// production never mounted the path: the v2 workspace PATCH and the setup
// intents endpoint. This test is the permanent guard: it parses route
// declarations out of the routers and mount declarations out of entry.ts
// and fails on anything declared but unreachable.

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(join(here, "../src", rel), "utf8");

function declaredRoutes(file: string): Array<{ method: string; path: string }> {
  const content = src(file);
  const routes: Array<{ method: string; path: string }> = [];
  const pattern = /app\.(get|post|patch|put|delete|all)\(\s*"([^"]+)"/g;
  let match;
  while ((match = pattern.exec(content)) !== null) {
    routes.push({ method: match[1]!, path: match[2]! });
  }
  return routes;
}

function mounts(): Array<{ path: string; handler: string }> {
  const content = src("entry.ts");
  const found: Array<{ path: string; handler: string }> = [];
  const pattern = /app\.(?:all|get|post|use)\(\s*"([^"]+)"\s*,\s*([A-Za-z0-9]+)/g;
  let match;
  while ((match = pattern.exec(content)) !== null) {
    found.push({ path: match[1]!, handler: match[2]! });
  }
  return found;
}

// a declared path is reachable when some mount for the SAME handler covers
// it: exact match, parametric equality, or a wildcard mount whose prefix the
// path shares. the handler matters because entry.ts falls through to catch-
// alls: a session-auth route structurally covered by the v2 catch-all would
// reach the wrong handler and 404 in production while passing a naive test.
function covered(declared: string, mountList: Array<{ path: string; handler: string }>, handler: string): boolean {
  const segments = (p: string) => p.split("/").filter(Boolean);
  const structurallyEqual = (a: string, b: string) => {
    const as = segments(a);
    const bs = segments(b);
    if (as.length !== bs.length) return false;
    return as.every((seg, i) => seg.startsWith(":") || bs[i]!.startsWith(":") || seg === bs[i]);
  };
  for (const mount of mountList) {
    if (mount.handler !== handler) continue;
    if (structurallyEqual(mount.path, declared)) return true;
    if (!mount.path.includes("*")) continue;
    const mountParts = segments(mount.path.replace(/\/\*$/, ""));
    const declParts = segments(declared);
    if (declParts.length < mountParts.length) continue;
    let matches = true;
    for (let i = 0; i < mountParts.length; i += 1) {
      const mp = mountParts[i]!;
      if (mp.startsWith(":")) continue;
      if (mp !== declParts[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

describe("route mount coverage", () => {
  it("every auth.ts route is reachable through entry.ts", () => {
    const mountList = mounts();
    const orphans: string[] = [];
    for (const route of declaredRoutes("api/auth.ts")) {
      if (!covered(route.path, mountList, "authHandler")) orphans.push(`${route.method.toUpperCase()} ${route.path}`);
    }
    expect(orphans).toEqual([]);
  });

  it("every v2.ts route is reachable through entry.ts", () => {
    const mountList = mounts();
    const orphans: string[] = [];
    for (const route of declaredRoutes("api/v2.ts")) {
      // v2 routes are written relative to /api/v2 after the prefix strip
      const full = `/api/v2${route.path}`;
      if (!covered(full, mountList, "v2ApiHandler")) orphans.push(`${route.method.toUpperCase()} ${full}`);
    }
    expect(orphans).toEqual([]);
  });

  it("every crew route is reachable through entry.ts", () => {
    const mountList = mounts();
    const orphans = declaredRoutes("crew/routes.ts").filter((route) => !covered(route.path, mountList, "crewHandler")).map((route) => `${route.method.toUpperCase()} ${route.path}`);
    expect(orphans).toEqual([]);
  });
});
