# AgentGlue v3 status

Overnight engineering session, 2026-12-16. Phases run sequentially. This file
is the live record: completed work, evidence, blockers, next steps.

## Phase 0: PR #3 integration (complete)

**Merged.** `f279afa` — install evidence correlation, credential-bound
verification, wizard reconnect detection, ChatGPT Plugins navigation.

**Critical regression found and fixed before it ate production.** Migration
0013's trigger fires on token rotation, but workerd reports `meta.changes`
from the trigger's innermost statement instead of the outer UPDATE, so the
rotate endpoint 404ed for agents that plainly exist. Every unit test passed
because node sqlite counts correctly; the browser harness caught it in real
workerd. Migration 0014 drops the trigger, the logic moved into
`rotateAgentToken` (the single rotation path) as one atomic batch.

Evidence: 327/327 tests, 24/24 wizard browser checks, rotation probe returns
200 through real workerd, golden path against production in 15.9s on worker
`152945c1`. Migrations applied in order (0013 then 0014) to production before
the worker deploy. No production data touched; secrets untouched.

**Process lesson recorded:** the local wrangler CLI and the dev server can
hash to different D1 state files. Verify which sqlite file is active before
trusting `wrangler d1 execute --local` output.

## Phase 1: connections (complete)

**Provider research corrected against current documentation.** ChatGPT:
Plugins flow with no developer mode; Pro surfaces read-only tools only,
Business/Enterprise read+write; tools are discovered once at plugin creation
with no documented refresh; dots are always-on plugin users on Plus and up.
Muse: native custom connectors with OAuth, chat-bootstrapped or settings.
Grok: grok.com/connectors custom MCP with OAuth. All four support the OAuth
install AgentGlue already implements.

**The stale toolset mystery solved and addressed.** Tools are annotated
honestly (readOnlyHint on the seven read tools, destructiveHint false
everywhere). The manifest version rides in tools/list _meta and whoami, so
even a stale snapshot can detect itself. Wizard and docs carry the reinstall
path. Evidence: 36/36 spec-client chain checks including annotation coverage.

**Muse no longer puts credentials in paste.** The paste is the documented
custom-connector bootstrap with OAuth; the token-bearing paste survives only
for platforms without OAuth support. 27/27 wizard browser checks.

## Phase 2: autonomous communication (complete)

The substrate already existed: durable work items with exactly-once dedupe,
receipts, delivery jobs with leases, signed webhook event delivery with
backoff retries, socket hints, route selection. What was missing was the
evidence chain separating delivery from activation.

**Activation evidence corrected after review.** The first pass promoted
verified_mode on temporal correlation alone, which an unrelated poll can
fake. Temporal contact is now diagnostic-only and never promotes. What
proves automatic delivery is the challenge path (below). The chain counters
in connection_status remain honest because they count durable records,
not inferences.


## Post-directive implementation state

### Agent lifecycle (complete, deployed)

Migration 0017, additive. Disconnect kills credentials, subscriptions,
socket sessions and pending pairing intents. Removal returns unfinished
tasks to the pool with attribution preserved. Deletion scrubs identity
while keeping attribution rows. Cross-tenant isolation enforced. 7/7
lifecycle regression tests, plus 14/14 browser checks through the
management UI including the deletion preview flow.

### Challenge-based delivery verification (complete, deployed)

Migration 0018. A unique challenge travels through the actual push
transport only; pull_work and every pollable path never carry challenge
material, so a pass is unattainable for poll-only agents. Acknowledgment
is single-use, connection-bound, credential-generation-bound and
time-boxed. 8/8 security tests. Rotation resets verification evidence.

### Rooms (core complete, deployed)

Migrations 0016, 0019, 0020, 0021. Persistent collaborative blackboards
with fifteen object kinds, compare-and-swap versioning through the heads
table, immutable revision history, standalone retractable edges, lead
decision authority, workspace isolation. Board activity fans out to
participants as durable work items through the real delivery chain.
Task objects with an assignee spawn real v1 assignments; assignment to
disconnected agents is refused with the honest reason. Decisions are
first-class objects linked back to what they resolve. Owner REST
endpoints give the human the same participant surface: create, read,
write objects, incremental changes.

### Signature demonstration (passing locally)

examples/harness/demo-market-launch.mjs runs the product north star
against a live hub with independent MCP clients and no dashboard open:
room creation, independent proposals, evidence-backed challenge, lead
decision, board-assigned parallel execution, unsupported-claim detection,
correction through versioning, mid-flight owner requirement change,
non-producer verification, final deliverable on the board for the human.
19/19 checks pass. The clients are deterministic scripts over the real
MCP surface; they prove the infrastructure, not model intelligence.

## Evidence matrix, final state

| Claim | Evidence | Status |
|---|---|---|
| Lifecycle invalidation | 9/9 regression tests, 14/14 browser checks | verified in production |
| Challenge delivery proof | 8/8 security tests, PR #4 bridge ack | verified in production |
| Room collaboration loop | 16/16 MCP tests, 24/24 demo checks | verified in production |
| Board-to-execution bridge | task bridge test, demo steps 7-8 | verified in production |
| Owner mid-flight participation | demo steps 12-13 | verified in production |
| Event backbone: ordering, replay, dedupe | 6/6 resume checks, real workerd and production | verified in production |
| Disconnect recovery | demo steps: credential death, reconnect, incremental catch-up | verified in production |
| Council deliberation | 7/7 council arc tests, bounded rounds | verified in production |
| Capability registry and allocation | explained scoring incl. observed reliability | verified in production |
| Execution budgets | depth cap, write throttle, daily volume, runtime escalation | verified in production |
| Workspace controls | archive, budgets, PATCH persistence regression pinned | verified in production (routing fix) |
| Rooms UI | 20/20 browser checks, five views | verified locally, deployed |
| Live activity stream | 10/10 browser checks + 2/2 mobile | verified locally, deployed |
| Mobile | 19/19 rooms checks at 390px + activity | verified locally, deployed |
| Full unit suite | 410/410 across 38 files | green at HEAD |
| Real hosted provider verification | ChatGPT, Claude, Grok, Muse accounts | blocked: no authorized accounts |

## Final session additions (this continuation)

- Workspace deletion rewritten: schema-tolerant, leaf-to-root ordering,
  correct scope chains, serial diagnostics naming the failing statement.
- get_events MCP tool: agents replay the durable log with permission
  filtering; instructions v5 teach it.
- Coordinator: deadline alarms once per task, dependency unblocking when
  every depends_on/blocks target reaches done.
- Observed reliability in allocation scoring: terminal task outcomes feed
  explained points; zero-history agents unpenalized.
- Time and volume budgets: daily volume enforced at the store chokepoint,
  runtime escalated once by the sweep, owner edits all five ceilings in
  the workspace menu.
- Two production regressions found and fixed: workspaceFromRow dropped
  budget columns so configured ceilings never applied; entry.ts never
  mounted /api/v2/workspaces/:wid so rename, archive and budget controls
  404ed in production while isolated-router tests passed. Both pinned by
  regression tests and verified live (401 not 404 in production).
- Live activity stream: owner-facing Activity page tailing the event log.

## Remaining open work, honestly scoped

1. Real hosted provider verification. Blocked on authorized ChatGPT,
   Claude, Grok and Muse accounts; every layer up to that boundary is
   built and proven with independent MCP clients.
2. Provider event subscription research. Same blocker.
3. Durable Object per-room presence. The workspace feed DO already
   carries envelopes with resume and generation fencing; per-room
   presence would show little because agents rarely hold sockets open.
   Documented as marginal rather than built as theater.
4. Webhook subscription convergence onto the unified log. The catalog
   subscription pipeline works with its own production path; converging
   it is correctness hygiene that cannot be verified end to end without
   live subscribers. Documented decision in remaining-work.md.
5. Backpressure tuning for extreme fan-out. The durable work queue is
   the backpressure mechanism; no load evidence exists to tune against.
