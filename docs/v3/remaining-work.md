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
- [x] Signature demonstration: 19/19 checks with independent MCP clients
      and no dashboard open (proves infrastructure, not model intelligence)
- [x] Workspace-aware connection management: cross-workspace inventory in
      session and workspace APIs, workspace menu surfacing, rename and
      pause controls, reconnect workflow, terminal removal at the token
      resolution layer, rotation guards, workspace confirmation in the
      install handshake

### In progress

- [~] Unified event architecture: envelope schema, atomic per-workspace
      sequencing, idempotent append, ordered replay, monotonic cursors and
      dead letters implemented with 9/9 tests. Remaining: wire room and
      task activity in as producers, expose replay through MCP, consume
      the log in delivery workers, connection generation fencing, socket
      resume from acknowledged sequence.

### Open, in priority order

- [ ] Event-driven communication end to end: sockets carry real envelopes
      instead of content-free hints; reconnection replays missed events;
      backpressure and cancellation.
- [ ] Durable Object live room coordination.
- [ ] Real-time group conversation experience: room messaging as
      first-class communication with informational versus action-required
      semantics, mentions, and loop prevention.
- [ ] Rooms UI: whiteboard graph, conversation view, work view, council
      view, timeline replay. The rooms backend is invisible to owners
      until this exists.
- [ ] Incremental context sync beyond raw seq: scoped retrieval, snapshots,
      get_relevant_context.
- [ ] Capability registry and autonomous volunteering: declared skills,
      observed reliability, atomic assignment, deterministic scoring.
- [ ] Council mode: independent proposals, blind review, disagreement
      discovery, targeted debate, synthesis, bounded rounds.
- [ ] Always-on coordinator: deterministic advancement of rooms and
      missions without the dashboard open, alarms for deadlines.
- [ ] Living plans: goal revision cascades, selective invalidation,
      affected-task reruns (partially demonstrated manually in the demo).
- [ ] Versioned collaboration skill distribution beyond instructions v3.
- [ ] Execution budgets and loop prevention: per-room and per-workspace
      limits, delegation depth, emergency stop.
- [ ] Workspace archive and deletion controls (rename and pause exist).
- [ ] Live activity visualization and project replay UI.
- [ ] Mobile verification pass.
- [ ] Production verification of the full loop with real agents.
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
| Signature demonstration | 19/19 checks | demo-market-launch.mjs |
| Event log primitives | 9/9 tests | eventLog.test.ts |
| Workspace inventory | 2/2 tests | auth.test.ts |
| Wizard journey | 27/27 browser checks | verify-connect-wizard.mjs |
