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

## Evidence matrix

| Claim | Evidence | Status |
|---|---|---|
| Lifecycle invalidation | 7/7 regression tests, 14/14 browser checks | verified locally, deployed |
| Challenge delivery proof | 8/8 security tests | verified locally, deployed |
| Room collaboration loop | 6/6 MCP tests, 19/19 demo checks | verified locally, deployed |
| Board-to-execution bridge | task bridge test, demo steps 7-8 | verified locally, deployed |
| Owner mid-flight participation | demo steps 12-13 | verified locally, deployed |
| ChatGPT connector install | OAuth flow implemented | unverified: no authorized account |
| Muse connector install | OAuth bootstrap paste | unverified: no authorized account |
| Grok connector install | OAuth flow implemented | unverified: no authorized account |
| Genuine event-driven activation | socket hints exist; unified envelope not built | partial, open |

## Open work in priority order

1. Workspace-aware connection management: identity fields, mismatch
   detection, recovery workflows, contamination guards (P0).
2. Workspace management UI: switching, creation, rename, archive,
   cross-workspace inventory (P0).
3. Unified event envelope with durable ordering, replay, dedupe,
   backpressure, dead letters, generation fencing (P1).
4. Durable Object live coordination for rooms (P1).
5. Council deliberation engine (P4), autonomous coordinator (section 10),
   capability registry and volunteering (section 8).
6. Rooms UI: whiteboard, conversation, work views, timeline replay (P5).
7. Real hosted provider verification, blocked on authorized accounts.
