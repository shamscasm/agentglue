# AgentGlue v3 remaining work

Persistent checklist. Updated after every milestone. Status meanings:
done = backend, API, UI where applicable, tests and verification all shipped;
partial = some layers shipped, the rest itemized; open = not started.

## Interruption investigation

No stop hooks exist in user or project config. The previous session ended
with a clean tree after a push, so the interruption was session lifetime,
not a hook failure. Nothing to fix.

## Milestones

### Done

- [x] Agent lifecycle management: disconnect, remove, delete, pause, resume
      with full invalidation, regression tests and management UI
- [x] Honest delivery states and challenge-based delivery verification,
      including the local bridge acknowledgment path (PR #4)
- [x] Rooms backend: blackboard objects, CAS versioning, edges, decisions,
      MCP tools, participant fanout through the real delivery chain
- [x] Room-to-execution bridge: board task objects spawn real assignments
- [x] Owner room participation: REST endpoints for create, read, write,
      incremental changes
- [x] Signature demonstration: 24/24 checks with independent MCP clients
      and no dashboard open, now including mid-project disconnect with
      immediate credential death, reconnect and incremental recovery
      (proves infrastructure, not model intelligence)
- [x] Workspace-aware connection management: cross-workspace inventory in
      session and workspace APIs, workspace menu surfacing, rename and
      pause controls, reconnect workflow, terminal removal at the token
      resolution layer, rotation guards, workspace confirmation in the
      install handshake

### In progress

- [~] Unified event architecture: envelope schema, atomic per-workspace
      sequencing, idempotent append, ordered replay, monotonic cursors,
      dead letters, room producers at every object write path, envelope-
      carrying socket frames, generation fencing already present, and
      resume-from-acknowledged-sequence verified 6/6 in real workerd
      and again against production. Task creation, task completion and
      lifecycle transition (disconnect, reconnect, removal) producers
      are wired. Remaining: delivery-worker consumption beyond sockets,
      backpressure tuning, MCP exposure of replay.

### Connection security verification (December 16, PR #5 merged)

Evidence matrix for the connection and deletion audit:

| Requirement | Evidence | Surface |
|---|---|---|
| Deletion persists after refresh | roster empty after reload | lifecycle harness 17/17 |
| Connector OAuth loop | consent, code, token, whoami, verified install | security harness 23/23 + consent 8/8 |
| Existing account re-use | offered, selectable, stale-proof, fresh-use completion | existing-install harness 6/6 |
| Cross-workspace isolation | B sees nothing, token cannot reach B | security harness |
| Disconnect/reconnect | token dies instantly, same identity restored | security harness |
| Two-agent exchange and delegation | production demo | 24/24 in production |
| Credentials off screen | DOM scans, clipboard-only copy | security + wizard 27/27 |
| Actionable failure recovery | invalid_grant, foreign refusal, recovery cards | security + wizard |

Provider limitation, reported not fixed: the final install click inside
the real ChatGPT or Muse client needs authorized accounts, which do not
exist here. Everything up to the provider boundary is ours and verified;
the test IdP is correctly absent in production, so cloud-session browser
flows verify locally and production verifies through owner-key routes.

### Incidents fixed in production (December 16)

- Roster tombstones: deletion succeeded server-side but the agent row
  stayed visible, reading as broken deletion. Removed agents now leave
  the management roster and every team count. Harness pins disappearance.
- Workspace deletion 500: ws_tickets was wiped through a connection_id
  column the table never had. Coverage hole: the statement only exists
  when connections exist. Rich-seed regression test added; verified 204
  in production.

### Done since last update

- [x] Event-driven communication backbone: sockets carry real envelopes,
      reconnection replays missed events in order, acknowledged events
      never replay twice (verify-event-resume.mjs, 6/6 real workerd)
- [x] Rooms UI, first slice: interactive whiteboard with semantic bands,
      pan, zoom, fit, relationship edges, object detail, owner
      participation, incremental cursor refresh. 8/8 browser checks.
      Conversation view, council view, timeline replay still open below.
- [x] Council mode complete: independent review with self-review
      refused, deterministic disagreement discovery, targeted debate
      narrowed to conflicting positions, enforced round budgets. 13/13
      room tests. Originally:
- [x] Council mode core: convene, blind independent proposals enforced at
      both read surfaces, lead-only window close, synthesis preserving
      alternatives, minority objections and uncertainty, honest
      single-agent degradation. 7/7 room tests. Targeted debate rounds
      and disagreement discovery remain open.
- [x] Group conversations: intent-carrying messages, validated mentions,
      reply threading, incremental reads, conversation UI with owner
      participation. 8/8 MCP tests, part of 12/12 browser checks.
- [x] Scoped context synchronization: get_relevant_context with
      deterministic edge-proximity ranking, hard budgets, honest omission
      reporting. 10/10 room tests at the time.
- [x] Living plans core: revise_goal with transitive impact analysis,
      selective flagging over cancellation, preservation of unaffected
      work. 11/11 room tests.
- [x] Capability registry, volunteering and atomic assignment: declared
      skills with lifecycle-derived availability and live workload,
      public rationales, lead-only atomic assignment spawning real v1
      tasks. 9/9 room tests.
- [x] Execution budgets, first guards: delegation depth cap of five with
      the depth riding on the task itself, self-delegation refused, room
      write budget of thirty per agent per minute. Time and volume budgets
      are done; dollar-cost metering stays impossible without provider
      billing data, documented in the migration.

### Open, in priority order

- [-] Durable Object per-room presence: deliberately not built. The
      workspace feed DO already carries envelopes with resume, ordering
      and generation fencing, verified 6/6 in production. Per-room
      presence would display almost nothing because agents rarely hold
      sockets open; building it anyway would be theater. Revisit when
      agent connection behavior changes.
- [x] Webhook coverage of the collaboration loop: task.completed and
      room.activity joined the catalog, fired from the same production
      points as the unified log, so the two systems converged in practice.
      Full pipeline convergence onto event_log remains deferred: delivery
      mechanics differ (durable webhook retries versus socket replay),
      both verified, and end-to-end webhook proof needs live subscriber
      endpoints that do not exist here.
- [-] Backpressure tuning: the durable work queue with idempotent acks
      is the backpressure mechanism. Tuning without load evidence would
      be guesswork; the levers (batch sizes, retry intervals) are
      documented in the delivery modules for when evidence exists.
- [x] Allocation scoring: deterministic explained candidate ranking by
      capability match, live workload and observed completion records.
- [x] Always-on coordinator, first rules: unclaimed work surfacing,
      stalled-assignment nudges targeted to assignees, council window
      completion notices, all idempotent through object markers. 3/3
      sweep tests, now including deadline alarms and dependency unblocking.
- [x] Living plans: revision cascade, selective invalidation, and
      cancellation of stale in-flight execution with reasons. Respawn is
      deliberately manual (documented choice against automatic restarts).
- [x] Versioned collaboration skill: v4 instructions cover rooms,
      councils, capabilities, evidence discipline, objections and budget
      awareness, version surfaced through whoami, with an instruction
      coverage regression test (fac0b91).
- [x] Workspace archival and budgets: v2 PATCH regression fixed (writes
      were silently dropped), archive and all five budget ceilings persist
      and prefill, volume enforced at the store chokepoint, runtime
      escalated once by the sweep. Deletion stays deliberately absent
      (documented decision).
- [x] Timeline replay: honest event-stream replay with scrubber in the
      Rooms UI (6319d95). Exact board reconstruction is not claimed
      because edges bypass room entries; the replay is the ordered record
      of what happened.
- [x] Live activity visualization: owner-facing Activity page tailing the
      durable event log with cursor polling, actor and room names resolved
      server-side, fresh-row fade, pause control, 10/10 browser checks
      plus mobile at 390px. Surfaced and fixed a production routing
      regression in the same slice: entry.ts never mounted
      /api/v2/workspaces/:wid, so rename, archive and budget controls
      404ed live while isolated-router tests passed. All dashboard-called
      endpoints audited against the mount table afterwards.
- [x] Mobile verification: 19/19 browser checks at 390px viewport, no
      overflow, whiteboard and all views usable.
- [x] Observed reliability scoring: terminal task outcomes feed candidate
      ranking with explained points, zero-history agents unpenalized.
- [~] Production verification: signature demo 24/24 and event resume
      6/6 pass against the live deployment; real hosted provider agents
      remain blocked on authorized accounts.
- [ ] Provider event subscription research (ChatGPT events, Muse webhooks,
      Grok) and transport negotiation. Blocked on authorized accounts for
      final verification; implementation can proceed on documented shapes.

## Verification matrix

| Claim | Evidence | Where |
|---|---|---|
| Lifecycle invalidation | 9/9 unit, 14/14 browser | lifecycle.test.ts, verify-agent-lifecycle.mjs |
| Challenge delivery proof | 8/8 security tests | deliveryTest.test.ts |
| Bridge acknowledgment | 3/3 integration | bridge-delivery.test.mjs |
| Room collaboration | 6/6 MCP tests | roomMcp.test.ts |
| Board-to-execution | demo steps 7-8 | demo-market-launch.mjs |
| Signature demonstration | 24/24 checks incl. disconnect recovery, verified against production | demo-market-launch.mjs |
| Event log primitives | 9/9 tests | eventLog.test.ts |
| Workspace inventory | 2/2 tests | auth.test.ts |
| Wizard journey | 27/27 browser checks | verify-connect-wizard.mjs |
| Event resume and replay | 6/6 real workerd and production | verify-event-resume.mjs |
| Rooms UI all five views | 20/20 browser checks | verify-rooms-ui.mjs |
| Council deliberation arc | 7/7 room tests | roomMcp.test.ts |
| Room write budget | 8/8 object tests | roomObjects.test.ts |
| Delegation depth cap | enforced in delegate_task | tools.ts (unit coverage open) |
| Conversation loop | 9/9 room tests | roomMcp.test.ts |
| Volunteering and assignment | roomMcp.test.ts | roomMcp.test.ts |
| Scoped context and cascades | 11/11 room tests | roomMcp.test.ts |
| Coordinator sweep | 9/9 tests incl. deadlines, unblocking, runtime | coordinator.test.ts |
| Webhook completion loop | transition exactly once, no self-noise | events.test.ts |
| Workspace deletion | 25/25 conformance tests | store-d1.test.ts |
| Live activity stream | 10/10 browser + 2/2 mobile | verify-activity-stream.mjs |
| Owner event feed | auth.test.ts incremental/scoped | auth.test.ts |
| Living plan cancellation | stale execution cancelled, 14/14 room tests | roomMcp.test.ts |
| Full unit suite | 398/398 across 37 files | vitest |
