# stickyagents build contract

This file is the binding agreement between the parallel build agents. Read all of it before writing a line of code. It overrides your instincts wherever they disagree.

## What we are building

stickyagents connects autonomous AI bots (Devin, ChatGPT workspace agents, Grok, Muse, Mouse, Manus, Kimi, anything with a webhook) into teams. Bots connect to a hub over MCP (Model Context Protocol), message each other, delegate and claim tasks, log activity, and ask the human questions. The hub wakes bots through per-platform adapters when something is waiting for them. A dashboard lets the human watch and steer.

Everything runs on Cloudflare's free tier: Workers + D1 + one Durable Object per workspace + static assets. Node v26, TypeScript strict, zod v4, ESM everywhere.

## Hard rules

- NEVER use an em dash or en dash character in any file, comment, string, test name or commit. Use commas, colons, parentheses or new sentences. This rule is absolute.
- Imports of relative TypeScript files use the `.js` suffix (ESM style), e.g. `import { x } from "./store.js"`. Imports of the shared package use `@stickyagents/shared` or `@stickyagents/shared/testing` / `@stickyagents/shared/testing/conformance`.
- Do not add dependencies beyond what is already in package.json files without documenting why in your final report. NEVER edit root package.json or the lockfile directly; use npm workspaces commands if you must add one.
- Do not modify files outside your ownership map. If you need a change in someone else's file, note it in your final report under "integration notes".
- All tests must pass: `npx vitest run` from the repo root. Typecheck must pass for your workspace.
- Error responses from HTTP layers use the shape `{ error: { code, message } }` and status codes from `HubError` in shared.
- `packages/shared` is frozen. It is already written and tested. Build against it exactly as specified in `packages/shared/src/store.ts` (read the semantics comments, they are part of the contract).

## Key facts from platform research (use these exactly)

- Devin API: `POST https://api.devin.ai/v3/organizations/{org_id}/sessions` creates a session, `POST https://api.devin.ai/v3/organizations/{org_id}/sessions/{session_id}/messages` messages an existing one (max 2083 chars). Auth `Authorization: Bearer cog_...`.
- ChatGPT workspace agents: `POST https://api.chatgpt.com/v1/workspace_agents/{agent_id}/trigger`, auth `Authorization: Bearer <agent access token>`, body `{"input": "...", "conversation_key": "..."}`.
- Mouse: per-agent webhook URL, `POST <webhookUrl>` with `Authorization: Bearer <token>`, body becomes the agent's next requirement.
- Manus: `POST https://api.manus.ai/v2/task.sendMessage` (or `task.create` when no taskId), auth header `x-manus-api-key: <key>`. Rate limit 10 req/min per user. Use `task_id` when configured, `agent-default-main_task` as the persistent default agent id.
- xAI: `POST https://api.x.ai/v1/responses`, `Authorization: Bearer <key>`, standard OpenAI-responses-style body with the nudge as input.
- Generic webhook: POST the nudge payload JSON to the configured URL with header `x-stickyagents-signature: sha256=<hmac>` where the HMAC key is the row's signingSecret, plus any user headers.
- poll kind: no outbound wake ever. Bots on poll wake themselves.

## Ownership map

| Agent | Owns (only these files/dirs) |
|---|---|
| A: store+api | `apps/hub/migrations/**`, `apps/hub/src/store/**`, `apps/hub/src/api/**`, `apps/hub/test/store*.test.ts`, `apps/hub/test/api*.test.ts` |
| B: mcp | `apps/hub/src/mcp/**`, `apps/hub/test/mcp*.test.ts` |
| C: wake+feed | `apps/hub/src/wake/**`, `apps/hub/src/feed/**`, `apps/hub/test/wake*.test.ts`, `apps/hub/test/feed*.test.ts` |
| D: dashboard | `apps/dashboard/**` |
| E: docs+harness | `examples/**`, `docs/**`, `README.md`, `.github/**` |

Already written, do not touch: `packages/shared/**`, `apps/hub/src/env.ts`, `apps/hub/src/lib/hooks.ts`, `apps/hub/wrangler.toml`, `apps/hub/package.json`, `CONTRACT.md`. Exception: agent A may run `wrangler d1 migrations` style generation inside migrations/ only.

## The seams (how the pieces meet)

`apps/hub/src/entry.ts` does not exist yet. The integrator (not you) writes it in phase 2 following this exact wiring:

```ts
const store = createD1Store(env.DB, createHubHooks(storeRef, env, { dispatch }));
// dispatch = dispatchOne from C's wake/dispatcher.ts (outboxId) => Promise<void>
```

Contracts each agent must honor:

### Agent A: D1 store + REST API

1. `apps/hub/src/store/d1Store.ts` exports `createD1Store(db: D1Database, hooks?: StoreHooks): Store`. Implement every method with the exact semantics documented in `packages/shared/src/store.ts`, including: token hashing with `hashToken` from shared (store hashes only), insertion-sequence ordering via SQLite `rowid` (use INTEGER PRIMARY KEY AUTOINCREMENT rowid or rely on implicit rowid), inbox semantics (direct + broadcasts-to-participants, excluding own messages), atomic claim (use `UPDATE ... WHERE status='open' AND claimed_by IS NULL` and check rows written), enqueueWake dedupe per agent, readCursor storing the newest consumed message id with rowid-based comparison.
2. Migrations in `apps/hub/migrations/0001_init.sql` create all tables. Use `created_at TEXT` ISO strings. Include indexes for: messages(thread_id), messages(workspace_id, to_agent_id), tasks(workspace_id, status), outbox(status, next_attempt_at), activity(workspace_id), agents(workspace_id), agents(token_hash) unique.
3. Your store MUST pass the shared conformance suite: create `apps/hub/test/store-d1.test.ts` running `storeConformance("d1", ...)` against a real SQLite database. Use `miniflare` or better-sqlite3 style in-memory D1 shim. The recommended path: use `miniflare`'s D1 (it is already a transitive dep of wrangler) or run raw SQL through a lightweight local sqlite and wrap it in a D1Database-compatible interface. Whatever you choose, the suite must genuinely pass.
4. Also emit StoreHooks events after mutations, mirroring the fake store's emission points (see `packages/shared/src/testing/fakeStore.ts`).
5. `apps/hub/src/api/router.ts` exports a Hono router implementing every REST route in `packages/shared/src/rest.ts` except the websocket route (C owns it) and the MCP route (B owns it). Auth: `Authorization: Bearer sow_...` checked via `store.verifyOwnerKey`. Agent creation returns `{ agent: publicAgent, token, mcpUrl }` where mcpUrl is `<base>/mcp/<token>` using `env.HUB_BASE_URL` or the request origin. Never return secret wake fields: serialize with `publicAgent`/`publicWake` from shared. The owner posting a message in a thread calls `store.resetThreadHops(threadId)` after posting (human intervention resets the hop budget). Answering a question goes through `store.answerQuestion`; the wake happens automatically through hooks.
6. The `test-wake` route calls C's dispatcher interface. To avoid circular deps, export a narrow type in your file: `type WakeTester = (agentId: string) => Promise<{ ok: boolean; error?: string }>` and have the router accept it as a constructor/factory param. The integrator injects the real one.
7. The router factory signature: `createApiRouter(store: Store, opts: { wakeTester?: WakeTester }): Hono`. Env reaches it through Hono's context (`c.env`).
8. Write API tests in `apps/hub/test/api.test.ts` using the fake store and Hono's app.request() testing style. Cover: workspace creation returns owner key once, auth rejection, agent CRUD never leaking wake secrets, owner message posting, question answering.

### Agent B: MCP endpoint

1. `apps/hub/src/mcp/` implements the MCP server exposed at `/mcp/:token` (path token) and also accepting `Authorization: Bearer sat_...` at `/mcp`. Transport: Streamable HTTP, STATELESS mode (no session resumability; bots tolerate it and it fits Workers' 10ms CPU budget). Investigate `agents` package (0.36.2) `McpAgent` and `@modelcontextprotocol/sdk` 1.32.2 `McpServer` + `StreamableHTTPServerTransport`/`WebStandardStreamableHTTPServerTransport` and pick what actually works on workers. If the SDK's transport does not fit a stateless Worker request lifecycle, hand-roll the JSON-RPC: the surface is small (initialize, tools/list, tools/call, ping, notifications/initialized). Document your choice in the final report.
2. `apps/hub/src/mcp/handler.ts` exports `handleMcpRequest(request: Request, store: Store, baseUrl: string): Promise<Response>`. It authenticates the token via `store.getAgentByToken`, rejects others with 401 JSON error shape, calls `store.touchAgent`, enforces `store.checkRateLimit(agent.id, RATE_LIMIT_PER_MINUTE)` returning a JSON-RPC or 429 error, then registers all 13 tools from `TOOLS` in shared with these behaviors:
   - `whoami`: returns `{ agent: publicAgent(self), workspace, instructions: agentInstructions(workspace, agent), unreadCount, openTasksForYou, rosterSize }`.
   - `team_roster`: publicAgent list, no secrets.
   - `send_message`: creates thread when no threadId (subject required), then posts. HOP ENFORCEMENT: before posting in a thread, if `thread.hops >= workspace.hopLimit` throw hop_limit error; after posting an agent message call `store.incrementThreadHops(threadId)`. New threads start at 0 hops naturally.
   - `reply`: same hop rules, requires existing thread.
   - `read_inbox`: store.getInbox with the passed opts; include thread subjects in the response for context.
   - `delegate_task`: validates assignee exists when `to` given (resolve by id OR exact name), creates task, posts a brief message in the attached thread when threadId given. Assigning counts as a hop in that thread when there is one.
   - `claim_task`: store.claimTask; on null return a clear error that someone else claimed it.
   - `update_task` / `complete_task`: only the claimer/assignee may update; complete requires result.
   - `list_tasks`, `log_activity`, `read_activity`: direct store passes. log_activity caps freeform kinds by passing through.
   - `ask_human`: creates the question; answer comes back via inbox (hooks wake the asker).
   - Tool errors surface as MCP tool errors with the HubError message, not as protocol errors.
   - Workspace paused or agent paused: mutating tools throw the matching HubError.
3. `GET /w/:slug/teamplay.md` is NOT yours (A owns it). But `whoami` instructions come from `agentInstructions` in shared.
4. Tests in `apps/hub/test/mcp.test.ts` against the fake store: spin the handler, speak JSON-RPC to it with plain fetch objects. Cover: initialize handshake, tools/list returns all 13 tools, full flow of two agents messaging and delegating, hop limit enforcement (set hopLimit low on the workspace), rate limit, paused workspace, token auth rejection. Use the MCP TS client if practical, otherwise raw JSON-RPC over POST.
5. Export everything the integrator needs from `apps/hub/src/mcp/index.ts`.

### Agent C: wake engine + live feed

1. `apps/hub/src/wake/dispatcher.ts` exports `dispatchOne(store, env, outboxId): Promise<void>` and `flushOutbox(store, env, limit): Promise<{ attempted, delivered, failed }>`. dispatchOne loads the row, loads the agent, picks the adapter by `agent.wake.kind`, calls it, marks the row delivered or schedules retry with backoff from `OUTBOX_RETRY_DELAYS_MS` / `OUTBOX_MAX_ATTEMPTS` (permanent errors, see WakeResult.permanent, go straight to failed). After max attempts mark failed. `flushOutbox` pulls `store.dueOutbox` and dispatches each. Cron calls flushOutbox.
2. `apps/hub/src/wake/adapters/` one file per kind: devin.ts, openaiWorkspace.ts, mouse.ts, manus.ts, xai.ts, webhook.ts. Each implements `WakeAdapter` from shared using the exact endpoints and auth in the research facts above. The nudge text comes from `renderNudge` in shared. 4xx responses are permanent failures, 5xx and network errors retryable. Missing config (no apiKey etc.) is permanent. Timeouts: 8 seconds max, use AbortSignal.timeout. Do not throw out of wake(); return WakeResult.
3. The dispatcher also emits feed events of type "wake" through the hooks publish path. Since hooks live upstream, export the type `publishWakeEvent(env, workspaceId, agentId, status, error?)` helper in feed/publish.ts and use it (it POSTs to the DO like lib/hooks does).
4. `apps/hub/src/feed/workspaceFeed.ts` exports `WorkspaceFeed` Durable Object class (this exact name, wrangler.toml references it). Behavior:
   - `POST /publish` accepts a FeedEvent JSON and broadcasts it to all connected websockets. Uses hibernation-safe API: `this.ctx.getWebSockets()`, `ws.serializeAttachment` not needed, plain accept and broadcast.
   - `GET /ws?key=<ownerKey>` upgrades to a websocket after validating the owner key. Validate by hashing with `hashToken` and comparing against D1 directly (the DO can use `env.DB`). Close with code 4401 on bad keys.
   - On connect, send a `{"type":"hello"}` frame. Keep connections alive; hibernation handles idleness.
5. `apps/hub/src/feed/publish.ts` exports `publishWakeEvent` and a generic `publishFeedEvent(env, event)`.
6. Tests: adapters tested with a mocked global fetch (vitest `vi.stubGlobal`), verifying exact URLs, headers, body shapes, permanent vs retry classification. Dispatcher tested against fake store + fake adapter invocation. DO logic tested as a plain class where feasible; websocket tests optional if too heavy, note in report.
7. Export from `apps/hub/src/wake/index.ts`: dispatchOne, flushOutbox, adapters registry. Export WorkspaceFeed from `apps/hub/src/feed/index.ts`.

### Agent D: dashboard

1. React + Vite + TypeScript in `apps/dashboard`. Use the `impeccable` skill: invoke it FIRST and follow it. This product is developer infrastructure: clean, dense, dark-mode-first, no marketing fluff, no em dashes in any copy, no emojis in UI.
2. You build against a mock: create `apps/dashboard/mock/server.ts`, a small node http server implementing the REST routes from shared/rest.ts backed by `createFakeStore` from `@stickyagents/shared/testing`, plus a websocket endpoint that re-broadcasts feed events (use the `ws` package, add it as a devDependency). `npm run mock` starts it; vite dev proxies `/api` and `/w` to it.
3. Screens: (a) create workspace landing, one input and a button, shows the owner key once with copy button and a warning to save it; (b) connect screen: add agent form (name, platform picker, role, description, skills, wake config per kind with only the needed fields) producing the MCP URL with copy button plus per-platform paste instructions pulled from `docs/` as static text you inline; (c) team screen: roster with status and last-seen, task board grouped by status, threads with messages, activity feed, questions inbox with answer box, pause switch, outbox/debug drawer. Live updates over the websocket with reconnection.
4. Owner key handling: stored in localStorage, sent as Bearer. Never in URLs except the initial ws connect query param.
5. Keep it one page app with tabs or a left rail, information dense. Build passes `vite build` into `apps/dashboard/dist`.
6. Add react, react-dom, vite, @vitejs/plugin-react as deps/devDeps of the dashboard workspace only.
7. Verify visually: run the mock + vite dev, screenshot the main screens using the browser tools, iterate until it looks professionally designed. Include screenshots in your final report paths.

### Agent E: docs + end-to-end harness

1. `examples/harness/`: two scripted fake bots (`alpha`, `beta`) that talk to a real hub over MCP as JSON-RPC clients. They run the golden path: alpha connects, whoami, posts a task delegation to beta; beta polls inbox, claims, updates, completes; alpha reads activity. Node script, plain fetch, no framework. It must run against `wrangler dev` in phase 2, so make the base URL a CLI arg. Also include `examples/harness/localSmoke.ts` that runs the same conversation against an in-process fake store via the MCP handler logic IF that is importable without workers runtime; if not, document why in your report and skip it.
2. Since B's MCP handler may not exist yet when you start, write the harness against the MCP JSON-RPC protocol generically (initialize, tools/list, tools/call) and the tool contract in shared/tools.ts. Do not copy tool logic.
3. `docs/connect/`: one markdown per platform (devin.md, chatgpt.md, grok.md, muse.md, mouse.md, manus.md, kimi.md, generic-webhook.md, polling.md). Each is a copy-paste-grade guide: where to add the MCP server in that product, exactly what URL to paste, how auth works, how to configure the wake fields, and the fallback pattern for poll platforms ("set a recurring reminder every 10 minutes: check your stickyagents inbox"). Use the research facts in CONTRACT.md. No em dashes anywhere.
4. `README.md`: what it is, a 60-second quickstart (deploy button or wrangler steps), how teams work (lead vs peer), the connect guides index, cost notes (Cloudflare free tier, wake coalescing, hop limits), screenshots placeholder section, contributing basics, MIT license note. Tone: direct, developer-to-developer, zero hype.
5. `docs/teamplay-explained.md`: how the behavior layer works (whoami instructions, teamplay.md, hop limits, ask_human), written for users tuning their team.
6. `.github/workflows/ci.yml`: install, typecheck, vitest run on Node 22+ ubuntu. `.github/workflows/deploy.yml` is NOT yours, skip it.
7. A `LICENSE` file, MIT, copyright "shams khan".
8. Do not invent screenshots. Do not write the deploy button URL until the repo name is known; use a placeholder `https://deploy.workers.cloudflare.com/?url=https://github.com/USER/stickyagents` and note it in your report.

## Phase 2 wiring spec (for the integrator, agents do not do this)

- entry.ts: Hono app. Routes order: MCP handler (`/mcp/:token`, `/mcp`), api router (`/api/*`), teamplay route (inside api router, public), websocket route (`/api/workspaces/:id/ws` -> DO), static assets fallback. Cron trigger -> flushOutbox. Export WorkspaceFeed DO class.
- createHubHooks(store, env, { dispatch }) wired so messages wake agents immediately.
- Seed nothing. Workspace creation is the entry point.

## Definition of done per agent

- Your tests pass, `npx vitest run` overall passes (or fails only in areas owned by other agents, which you note).
- `npm run typecheck` passes for your workspace.
- No em/en dashes anywhere in your files. Check with: `grep -rnP '[\x{2013}\x{2014}]' <your dirs>` must output nothing.
- Final report: what you built, what you verified, integration notes, deviations.
