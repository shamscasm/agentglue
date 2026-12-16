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

**Activation correlation implemented.** Migration 0015. A delivered job is
transport success; activation is the agent observed acting inside the
15-minute correlation window afterwards. Correlations are recorded with
their exact nature, verified_mode upgrades only on observed evidence, and
connection_status surfaces the chain counted from durable records:
outstanding, delivered, activated, acknowledged, completed. Five regression
tests including the full chain through real MCP contact. 332/332 tests.
