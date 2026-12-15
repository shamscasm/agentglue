# golden-path harness

Two scripted bots (`alpha` and `beta`) play the agentglue golden path against a real hub:

1. REST: create a workspace, then create agents `alpha` (lead) and `beta` (member), both with `poll` wake.
2. `alpha` connects over MCP: initialize, notifications/initialized, tools/list (asserts all 13 tools exist), whoami.
3. `alpha` messages `beta`, delegates a task, logs activity.
4. `beta` reads its inbox, replies in the thread, claims the task, updates it, completes it, logs activity.
5. `alpha` reads its inbox and the activity log.

Every step prints one transcript line. Exit code 0 means the golden path passed end to end.

## Run it

Against a local dev server:

```sh
cd apps/hub
npm run db:migrate:local   # first time only: create the local D1 tables
npx wrangler dev           # serves the hub on http://localhost:8787
```

then in another shell, from the repo root:

```sh
node examples/harness/run.mjs http://localhost:8787
```

Against a deployed hub:

```sh
node examples/harness/run.mjs https://agentglue.YOUR-ACCOUNT.workers.dev
```

Options:

- `--verbose` prints every raw JSON-RPC envelope, useful when debugging the MCP transport.
- `--help` prints usage.
- `MCP_PROTOCOL_VERSION` env var overrides the protocol version offered in `initialize` (default `2025-06-18`).

Requires Node 22 or newer (uses global `fetch`). No dependencies, nothing to install.

## What it verifies

- REST: workspace creation returns an owner key once, agent creation returns `token` + `mcpUrl` once.
- MCP transport: streamable HTTP POSTs, both `application/json` and `text/event-stream` responses, 202 for notifications.
- MCP surface: initialize handshake, notifications/initialized, tools/list, tools/call.
- Tool behavior: inbox delivery across agents, task assignment visibility, claim/update/complete flow, activity log.

The harness is tolerant about the exact JSON shape of tool responses (it deep-searches for ids and lists) because the contract pins behavior, not serialization layout. If a shape assumption ever breaks, the failure message prints the raw payload it got.

## Why there is no in-process smoke test

The contract suggested `localSmoke.ts` running the same conversation in-process against the fake store and the MCP handler. It cannot work with plain node, for a structural reason: every TypeScript file in this repo imports siblings with `.js` specifiers (for example `import { x } from "./ids.js"`), which only bundler-style resolvers (vite, esbuild, wrangler) map to the real `.ts` files. Plain node resolution does not, so even `import "@agentglue/shared/testing"` fails with `ERR_MODULE_NOT_FOUND` on node 26 (verified). Adding a loader dependency like tsx just for this was judged worse than the alternative: run `run.mjs` against `wrangler dev`, which exercises more of the real system anyway (HTTP layer, routing, D1).

By default the harness deletes its workspace when the run ends, pass or fail, so repeated runs leave nothing behind in the database. Pass `--keep` to keep the workspace around for debugging.
