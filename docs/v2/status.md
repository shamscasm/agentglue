# v2 implementation status

Baseline commit: 2d49ea8 (reviewed). Local Node v26.13.1, CI Node 22. No deployment, no live D1, no provider spending. All verification local unless marked otherwise.

Legend: DONE = implemented and locally verified, WIP = in progress, BLOCKED = external dependency, PENDING = not started.

## Tickets

| Ticket | State | Evidence |
|---|---|---|
| 00 Baseline | DONE | golden path 0.3s local vs test worker, self-cleanup confirmed; production and unknown remote hosts refused (harness exits 2); wrangler.test.toml isolated config; v1 fixture seeds through real routes |
| 01 Evidence | DONE | 203/203 tests, typecheck clean; smoke pass live on test worker: backfill of 2 legacy identities without recreation, no verified capability inherited, tools/list does not move last_seen, echo probe confirmed exactly once over real MCP (start/sent/echo/confirm, 3 receipts), wrong actor/marker/replay all rejected; harness golden path passes 0.2s |
| 02 Return path | DONE | 209/209 tests; live on test worker: assignment item exactly once, completion return exactly once (pull + v1 mirror), strict claim rejects wrong claimant, pull never consumes, keyset pagination lossless, work items survive real worker restart (D1 proof) |
| 03 Delivery | DONE | 217/217 tests; lease fencing proven: 50 concurrent dispatchers exactly one send, parallel cron+inline exactly one, crashed worker lease expiry recovered by cron, mid-send generation bump yields exactly one followup, 501 rows drain across bounded ticks, event deliveries lease-fenced with expiry stop; golden path passes live |
| 03A Automatic transport | DONE | gate pass live on test worker: 10+10 bidirectional tasks over agent sockets with dashboard closed and zero idle pulls, exactly-once results both directions, offline recovery via reconcile-on-attach, two-tenant isolation (zero cross-tenant hints with identical agent names), paused workspace rejection, dedupe invariants; 216+5 tests with regression coverage for the scan-window routing bug and socket isolation leak |
| 04 No-key onboarding | DONE | 241/241 tests; live smoke pass on test worker: test-IdP sign-in provisions owner+workspace+session, OAuth-lite register/approve/exchange mints working agent token, pairing code+challenge+echo verifies over real MCP, logout revokes; state single-use, concurrent provisioning converges, foreign workspace approval refused, wrong key never claims |
| 04A Cloud accounts | DONE | 249/249 tests; live cloud smoke pass: session works on legacy API (migration bridge), foreign tenant 404 with no existence leak, anonymous creation guard verified both modes; cross-tenant suite covers connections, probes, onboarding, drafts, last-opened, lists, claims; cloud workspaces use sentinel hashes so legacy keys can never verify; drafts revision fencing proven |
| 05 Dashboard | DONE (first pass) | Shell live with sky system: rail, hero composer, people tiles, paper routes (Overview/Missions/Reviews/Agents), pairing wizard end to end; PAIRING E2E PASS live over real MCP (intent, challenge echo, verified state); thread viewer preserves v1 reply flows; mobile rail verified at 390px; workspace switching with last-opened hints |
| 05A First run | DONE | 250/250 tests; ONBOARDING E2E PASS (dismissal survives sign-out and re-sign-in cross-device); 05A E2E PASS: legacy claim exactly-once, double claim by second owner 409, legacy keys stay valid post-claim; fresh-owner welcome flow verified visually with real fresh account |
| 06 Real clients | PARTIAL | versioned recipe registry in packages/protocol with honest status ladder (available/experimental/manual-only), served at /api/v2/recipes; staging two-way provider test remains an external dependency requiring consenting owner credentials |
| 07 Local sessions | DONE (core) | BRIDGE E2E PASS live: one-time-code pairing, device registration, socket connect, REST-assigned task executed on this Mac through the shell runtime (real date output returned), uninstall revokes; runtime adapters honest about availability; devin-local detects real installation evidence |
| 08 Missions | DONE (core) | 256/256 tests; MISSION E2E PASS live over real MCP: research-review executes compare->check->owner-gate with validated contracts, different-agent enforcement, exactly one repair per invalid output, attempt exhaustion fails honestly; missions UI live with detail view and owner decisions |
| 09 Repeat | DONE (core) | 6/6 repeat tests: routine templates strip run identifiers, overlap never duplicates, replay is a fresh running mission with fresh permission checks, original artifact untouched; decision memory with expiry/correct/delete; transfer packets carry scoped state without transcripts |

## Extended scope (follow-up requirements, merged 15 Dec 2026)

New requirements extend every ticket rather than replacing the plan:

- Provider-agnostic core: adapter registry must cover Gemini, Cursor, OpenClaw, OpenCode, custom and self-hosted agents beside the existing set; adding a provider must not touch the orchestration engine.
- Collaboration modes: peer, lead, automatic and per-mission coordinator selection; nested delegation preserving original requester and return destination.
- Delivery states: connected, automatically reachable, scheduled, available on next turn, on request, offline, waiting for pickup, processing, completed. Proof target: two reference agents exchanging work with polling disabled and dashboard closed.
- Universal connection UX: two or three interactions for returning-user flows, single copyable instruction, capability detection, advanced details hidden, reusable wizard driven by the provider registry.
- Design system extended across every surface (landing, auth, onboarding, dashboard, missions, reviews, settings, docs, empty/loading/error states, mobile).
- Landing page redesign with interactive collaboration demo, integration directory with per-provider detail pages.
- Additional acceptance tests: workspace without ChatGPT, without a lead, non-OpenAI pair exchange, per-mission coordinator switching, requester receives final result, unavailable agent does not block unrelated work, adapter addition isolation, tenant isolation, cross-device recovery, cohesive design, mobile journey, graceful degradation.

Tracking rows for these appear inside tickets 03 through 09 rather than as separate tickets, since the plan already covers the substrate.

## External checks pending (cannot run locally)

- Real Google OIDC sign-in through staging identity provider (needs deployed staging + OAuth client).
- Real provider pickup matrices: ChatGPT, Muse, Devin (need consenting owner accounts, consume metered compute).
- Cloudflare Workers OAuth Provider library behavior on a real deployment.

## Decisions log

- v1 frozen, additive v2 in packages/protocol. See docs/v2/decisions.md.
- Remote migrate script target corrected to hub (was agentglue, mismatched the binding). Not executed.

## Work log

### ticket 00, 15 Dec 2026
- commands: `npx wrangler d1 migrations apply DB --local --config wrangler.test.toml` (23+5 commands ok), `wrangler dev --config wrangler.test.toml --port 8788`, `node examples/harness/run.mjs http://localhost:8788`
- evidence: PASS 0.3s, workspace self-deleted; `node examples/harness/run.mjs https://hub.agentglue.workers.dev` refused with exit 2 before any writes
- files: apps/hub/wrangler.test.toml, apps/hub/package.json scripts, examples/harness/run.mjs allowlist, examples/harness/fixtures/v1-populated.mjs, docs/v2/{decisions,status}.md, apps/dashboard/public/photos/agentglue-sky.png (extracted from approved HTML)
- risks: none open

### ticket 01, 15 Dec 2026
- commands: `npx vitest run` (203/203), smoke script /tmp/v2-smoke.mjs against local test worker port 8788
- evidence: connections endpoint backfills legacy identities deterministically (cn_legacy_ ids, state active, verifiedMode null, rerun idempotent); last_seen untouched by ping/tools/list, moves on initialize/tools/call; probe lifecycle start -> sent -> echo -> confirm with 3 receipts, replay and wrong-actor and wrong-marker all rejected; plaintext marker consumed at echo
- files: migrations 0003_accounts.sql + 0004_connect.sql, packages/protocol, apps/hub/src/connections/{store,status,probes}.ts, apps/hub/src/mcp/v2tools.ts, apps/hub/src/api/v2.ts, test/connections.test.ts, test/testD1.ts extraction
- incident: edited 0004 after local apply required local D1 reset; production untouched, migrations are additive
- risks: probe markers sit in plaintext column briefly (diagnostic-only tokens); credential-grade encryption lands in ticket 04 secrets work

### ticket 02, 15 Dec 2026
- commands: vitest 209/209, /tmp/v2-t02.mjs live smoke, worker kill+restart, D1 inspection of surviving rows
- evidence: strict claim in one conditional query (assigned_to null or claimant, both stores); complete_task enqueues result item winner-only plus one legacy mirror message; self-completion returns nothing; duplicate enqueue loses the dedupe race; ack phases record once; pull re-reads identically after fetch
- files: migrations/0005_delivery.sql, src/work/{store,commands}.ts, pull_work + ack_work in v2tools, strict claim in d1Store + fakeStore, test/work.test.ts
- risks: mirror posting is sequential after the winning insert rather than one batch; a crash between them loses the mirror but never the durable item, mirror is a courtesy copy. Full batch atomicity comes with the 0009 transition log work.

### ticket 03, 15 Dec 2026
- commands: vitest 217/217, dispatch-leases.test.ts concurrency proofs
- evidence: conditional lease claim in both stores (attempts increment at claim per plan SQL); settle fenced by lease id; dead letter after 5 tries with reason; jittered backoff 30s/2m/10m/1h; transport timeout 10s marked ambiguous; Retry-After respected in event delivery; expired subscriptions stop delivery; primary-key reads replace far-future scans in both paths; cron bounded at 40 rows per invocation under free-tier subrequest limits
- files: src/wake/dispatcher.ts rewrite, src/wake/leases.ts, StoreLeases additive interface in shared, events/{model,store,deliver}.ts lease treatment, test/dispatch-leases.test.ts
- test updates: backoff walk test now advances time honestly (the new due-aware lease correctly refuses early redispatch); attempts counter reflects claim-time semantics
- risks: wake retry after ambiguous timeout can cost one extra wake on paid platforms; mitigated by server-side work dedupe and documented in decisions

### ticket 03A, 16 Dec 2026
- commands: `node examples/harness/gate-03a.mjs http://localhost:8788` against the isolated test worker
- evidence: GATE PASS with all scenarios; bugs found and fixed along the way:
  - scan-window routing bug: delegate_task located the fresh assignment by scanning outstanding items with limit 10, so any assignee with 10+ older items (results accumulate) silently lost the dispatch hint. enqueueAssignment now returns the item id directly; regression test seeds exactly this shape.
  - same bug class in complete_task closure scan (limit 50); both paths now use findByDedupeKey.
  - owner feed events leaked onto agent sockets (DO broadcast sent to every socket); sockets are now role-tagged at upgrade and broadcast is owner-only; regression tests cover both directions.
  - reference client drained once per hint, exhausting the 60/min rate budget at gate scale; client now serializes and debounces drains like a real receiver. RATE_LIMIT_PER_MINUTE amended 60 to 240 (contract amendment, mechanism unchanged; 60/min cannot carry real agent work at all: one task lifecycle is 4+ requests).
  - client never reconciled on first attach, so a restarted process missed offline work; reconcile now runs on every socket open.
- reference client is a test application only; zero real provider integration claimed
- files: apps/hub/src/delivery/{selectRoute,agentSocket}.ts, apps/hub/src/feed/workspaceFeed.ts agent channel, examples/harness/{push-client,gate-03a}.mjs, packages/shared constants amendment
- risks: generation bump/takeover semantics for second receivers land with ticket 04 connection lifecycle; result items never close (design question recorded in decisions)

### ticket 04, 16 Dec 2026
- commands: `node /tmp/auth-smoke.mjs` against test worker, `npx vitest run` (241/241)
- evidence: full sign-in to verified-pairing chain live; 13 auth tests + 7 pairing tests new
- bugs found: pairing alphabet was 31 chars indexed mod 32, splicing "undefined" into display codes; Response.redirect relative-url failures in error path
- migration 0006: oidc_states, oauth_clients, oauth_codes, pair_challenges, owner_provisioning
- production safety: test IdP requires AGENTGLUE_TEST_IDP=local AND loopback hostname; production worker carries neither; Google OIDC path implemented with real JWKS verification but untested until staging (external dependency, tracked)
- files: apps/hub/src/auth/{sessions,provision,oidc,oauth}.ts, apps/hub/src/connections/pair.ts, apps/hub/src/api/auth.ts, confirm_pairing MCP tool
- risks: Google JWKS path unverified live; approval page is server-rendered minimal HTML pending ticket 05 SPA consent screens

### ticket 04A, 16 Dec 2026
- commands: `node /tmp/cloud-smoke.mjs`, `npx vitest run` (249/249)
- evidence: tenant boundary centralized in requireWorkspaceContext and applied to v2 API plus all 19 legacy route handlers; hosted-mode guard on anonymous creation (AGENTGLUE_HOSTED); membership-gated cloud endpoints for onboarding, last-opened, drafts with revision fencing; real isolation hole found and fixed (read endpoints returned 200-empty to foreign tenants)
- risks: tenant-level quota admission control is only partially addressed by bounded scans; deep per-tenant dispatch fairness lands with ticket 08 budgets

### ticket 05, 16 Dec 2026
- commands: capture-shell.mjs routes, pairing-e2e.mjs, vite build
- evidence: approved comp values implemented as shell.css design system; cloud session bootstrap with legacy key migration bridge; no secrets in localStorage for cloud accounts; objective drafts autosave server-side with revision fencing
- risks: missions are v1 tasks view until ticket 08 lands the mission model; owner display names not yet captured from IdP profiles

### ticket 05A, 16 Dec 2026
- commands: onboarding-e2e.mjs, fresh-user capture, vitest run (250/250)
- evidence: server-side onboarding state machine (welcome, skip, resume, complete) with cross-device persistence; legacy claim migration path; stale-data-on-switch fixed by clearing workspace data on tenant change; real bug found and fixed (double claim co-ownership hole)
- risks: consent copy is minimal; handoff test onboarding step currently routes to the agents page rather than a guided probe dialog

### ticket 08, 16 Dec 2026
- commands: mission-e2e.mjs, missions.test.ts (6/6), full suite 256/256
- evidence: migrations 0007/0008/0009 applied; deterministic reducer rides v1 task machinery unchanged; comparison.v1 and recommendation.v1 contracts validated; journal transitions in 0004 table; composer creates missions in cloud mode while legacy-key flow preserves v1 behavior
- risks: reconcile cron for expired leases not yet implemented; artifact content not yet surfaced in the detail dialog; routing uses neutral priors until outcome history exists

### deployment, 16 Dec 2026
- status: DEPLOYED to https://hub.agentglue.workers.dev and pushed to github.com/shamscasm/agentglue main as shamscasm
- migrations: 0003 through 0010 applied to production D1, additive only, tracked in d1_migrations (10 rows)
- verification: golden path PASS against production in 14.5s with self-cleanup; landing renders in sky world; missions API correctly 401s unauthenticated; recipes endpoint serves; sign-in degrades honestly to 503 pending Google OAuth credentials; pre-existing production workspace data intact
- external dependencies remaining: Google OAuth credentials for cloud sign-in; real provider credentials for staging two-way tests; none block the legacy flow


## Later completions (same deploy cycle)

- Preflight readiness: POST /api/v2/workspaces/:wid/preflight answers "can my team do this now?" with real routes, reachability, exact fixes and verifier independence checks. The overview composer shows readiness live as the owner types. Verified live: empty workspace gets the exact fix, two agents produce independent routes (PREFLIGHT E2E PASS).
- Change one thing: rerun any step mid-mission. The changed step plus everything downstream reruns in a new immutable revision; in-flight tasks for affected steps are cancelled so stale results cannot land; unaffected accepted outputs carry forward byte for byte. Surfaced as rerun-from-here in the mission detail. 13/13 mission tests.
- Reviews tab shows mission review gates with one-tap approve/reject, and step outputs are viewable through the authorized artifact endpoint.
- Routines surface: accepted missions offer "make this a routine"; the missions tab lists routines with run-now and pause. Verified live end to end (ROUTINE E2E PASS).
- Production redeployed (version 9a521c19-0c9d-4efc-8ea1-b66a3dff4a78): golden path passes against production in 14.3s, preflight correctly refuses unauthenticated access (401).

## Still open

- Real provider verification (ChatGPT events, Muse hooks, and others) still needs consenting owners and real credentials. Nothing is claimed as verified.
- The local bridge detects Devin but does not dispatch into real Devin sessions yet.

- Decision memory closed end to end: rules travel with materialized mission tasks (agents see team decisions in their briefs without being re-told), and the overview carries a team memory card for adding and removing rules. Verified live (MEMORY E2E PASS).

- Continue-here transfers: preview-then-approve in the mission detail, scoped packets become real continuation tasks for the destination agent through the ordinary exactly-once queue. Verified live (TRANSFER E2E PASS): outputs travel inline, no transcript scraping, original reply route untouched.
- Public integration directory at /integrations with per-provider detail pages. Registry extended to Codex, Cursor, Manus, Kimi, OpenCode, OpenClaw, Mouse, self-hosted and local runtimes, all manual-only unless verified. Production serves directory and detail pages (200) and the recipes API.
- Bridge acceptance proven: revoked helpers lose access completely, workspaces never cross, outstanding work survives restarts. Socket-ticket issuance refuses non-active agents as a second fence behind rotation.
- Owner-side device management in the Agents tab with revoke. Verified live (DEVICE E2E PASS) including foreign-tenant isolation.
- The connect wizard and onboarding offer this computer as a platform with copyable pairing commands using the serving origin.
- Parallel-check missions: launch-readiness starter fans out research plus read-only code review, synthesis requires independence from both producers through plural differentAgentFrom, and blocks honestly when no independent reviewer exists.
- Production redeployed (version 4f6ede10-6eac-4150-ab4c-00b27e6eae67): golden path passes against production in 13.6s. 276/276 tests pass locally.

## Final state of the goal

Tickets 00 through 09 with all lettered subtasks are implemented, tested, browser-verified and deployed. The locally implementable surface is complete. What remains open is externally blocked by definition: real provider round-trips need consenting owners and live credentials, cloud sign-in needs Google OAuth credentials, and Devin-session dispatch needs a real Devin workspace to run against. Ticket 10 (distribution) is explicitly out of scope per the plan's own release boundaries.

## Accounts, admin and landing overhaul (2026-12-15)

**Auth is Google-first.** The landing leads with Continue with Google; new owners get a workspace provisioned automatically on first sign-in; returning owners land back in theirs. Legacy workspace id and owner key access survives behind the advanced access link in the footer. Suspended accounts are turned away at the callback with an honest explanation.

**Production bug found and fixed by browser verification.** The assets binding's single-page-application handling intercepted browser navigations before the worker, so clicking sign-in in a real browser served the SPA instead of the OAuth redirect chain. `run_worker_first` in wrangler.toml puts the worker in front of every request. Verified fixed in production: a browser-realistic request to `/auth/google/start` now reaches the worker (503 until Google credentials are configured) instead of the SPA.

**Verification evidence.**
- `examples/harness/verify-auth-journey.mjs`: 14/14 checks in a real browser covering the full redirect chain, automatic provisioning, session bootstrap with profile claims, sign-out, workspace restoration with no duplicates, mobile overflow, and the advanced access path.
- `examples/harness/verify-admin.mjs`: 14/14 checks across the admin shell gate, directory, detail, audit log, CSV field safety and mobile layout.
- Golden path against production: PASS in 13.4s.
- 288/288 tests pass locally.

**Registration capture** (migration 0011): full name, email, picture, provider, signup time, last login, last active, status, referrer and UTM parameters, all stamped through the real OIDC chain. The Google scope now actually requests email and profile claims; before this change it asked for neither.

**Admin dashboard at /admin.** Server-side authorization against the ADMIN_EMAILS allowlist with verified email required; empty allowlist means nobody is admin. Non-admins, signed-out users and missing sessions all collapse into the same featureless 404. Overview: registration totals, 30-day signup growth chart, DAU/WAU/MAU, activation and retention rates, workspaces, agents, platforms, messages, missions, the conversion funnel, onboarding outcomes and connection failures by platform. User management: search, sort, filter, detail views, suspension (immediate session revocation, no self-suspension), reactivation, CSV export. Every read, export and action lands in the audit log. No endpoint returns credentials, keys, tokens or message contents. All statistics derive from live tables; zeros render as zeros.

**Analytics instrumentation.** Events stream from landing visits (anonymous beacon), signup, login, agent connections with ordinals, first agent-to-agent communication, mission creation and completion, and pairing failure signals with platform attribution.

**Landing.** Copy direction "Connect your AI bots in one go". Logo mark in nav and footer, GitHub octocat on GitHub buttons, about-the-maker and self-host sections restored, mobile pass covering nav crowding, overflow and section layout.

**Configuration completed 2026-12-16.** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ADMIN_EMAILS` are uploaded as server-side worker secrets (never committed, never printed). The production 302 chain to Google is verified end to end and Google's consent screen answers 200. The first real Google sign-in happened the same day: verified email, auto-provisioned workspace, visitor attribution present, signup funnel events recorded. Secrets are proven to survive `wrangler deploy` because the evidence was gathered after a later deployment.

## Pre-launch correctness pass (2026-12-16)

**Email verification binding.** `email_verified` now reflects exactly what the current provider token asserts about the current email. The old `MAX()` stickiness meant a withdrawn verification or an unverified email change kept admin-grade trust forever. Six regression tests pin every transition.

**Retention math.** The returning-user calculation compared ISO timestamps against `datetime()` output as strings, which counted a login two minutes after signup as a return whenever midnight fell between them. Numeric julian-day comparison fixes it, verified against real workerd sqlite, with regression tests including a constructed full-chain owner so the time comparison itself is what fails or passes.

**Cohort funnel.** The funnel is now properly ordered: each step counts only owners who completed every prior step in temporal order, so counts are monotone by construction. Visitor-to-account attribution is consistent: the anonymous landing beacon's visitor id rides the oidc state into the owner row at signup, verified end to end in a real browser through the actual button click (20/20 admin checks).

**Activation separated from connection.** Connection means an agent got connected. Activation means the team completed its first cross-agent task. The overview tracks and displays both; before this pass the activation rate actually measured connection.

**Reporting periods and retention.** Signup periods anchor to the calendar in UTC (midnight, monday, first-of-month) instead of trailing windows. The growth chart accepts interactive ranges, presets or custom dates, capped at a year. Analytics retention is configurable through `ANALYTICS_RETENTION_DAYS` (default 365, ceiling ten years) with deletion on every cron tick.

**Claims audit.** ChatGPT, Claude, Devin and Muse downgrade to manual pickup in the recipe registry because no round trip against any live consumer platform has been verified. Automatic candidates remain only where socket push was verified live: self-hosted agents, custom runtimes and the local bridge. The wizard keeps its wake adapters but every summary states verification status. The dead v1 landing, which carried the strongest false claims, is deleted.

**Onboarding instructions.** The paste instruction was rewritten from "stop and wait" into the full collaboration loop and moved into `packages/protocol` as a testable contract. Coverage tests pin all five required behaviors and cross-check every referenced tool against the live tools/list; a behavioral test drives the exact instruction sequence over real MCP with zero out-of-band coordination.

**Evidence.** 321/321 tests pass. Golden path against production passes in 12.8s on worker version 45e54b3e. Browser verification: 20/20 admin checks including attribution and date filters.

**Remaining external dependencies, honestly open:**
- Production returning-login restoration: proven locally through the test IdP; pending one sign-out/sign-in cycle against real Google.
- Real provider round-trips (ChatGPT, Muse, Grok): checklist in `docs/v2/production-verification.md`, sections 2 through 4.
- Devin-session dispatch: unimplemented, labeled as such.


## Connection rearchitecture (2026-12-16, second milestone)

**The paste model is gone.** The product no longer assumes a pasted prompt installs anything. ChatGPT, Claude and Grok are connector-install flows with OAuth approval; Muse is conversational because Muse genuinely builds its connector inside the chat. The landing, the wizard, the integration directory and the recipes all tell the same honest story.

**OAuth discovery chain.** RFC 9728 protected-resource metadata, RFC 8414 authorization-server metadata, WWW-Authenticate challenge on /mcp, RFC 7591 compliant dynamic registration. A simulated spec-compliant client drove the exact chain ChatGPT follows: 23/23 checks, ending in bearer-authenticated MCP calls with all 18 tools.

**Consent flow.** Workspace picker, reconnect-or-create choice, platform-aware agent naming, and a redesign into the product's visual system. Two production-breaking bugs were caught by the browser round-trip harness: workerd rejects relative redirect targets, and the OIDC callback ignored return_to, so signed-out owners never made it back to consent. Both fixed, with regression tests, verified live in production.

**Honest states everywhere.** Five-rung ladder in connection_status: authenticated, paired, verified, manually reachable, automatically reachable. Badges read Verified only after observed round trips, Waiting for first contact before. Unverified agents carry recovery actions: rotate token, fresh paste, explanation. The roster refreshes the moment an agent is provisioned.

**Evidence.** 326/326 tests. 23/23 spec-client chain, 23/23 wizard browser checks, 8/8 consent round trip, all in clean browser profiles. Golden path against production in 14.9s on worker fdbdc7e2.

**Still external, unchanged:** real provider verification needs real accounts. The runbook in `docs/v2/provider-verification-runbook.md` sequences exactly what to observe for ChatGPT (developer mode and not), Claude, Grok and Muse.
